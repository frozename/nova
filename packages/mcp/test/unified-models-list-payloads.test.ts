import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { describe, expect, test } from "bun:test";

import { bootDownstreamWithTransport, type Downstream } from "../src/facade/downstream.js";
import { registerUnifiedTools } from "../src/tools/unified.js";

/**
 * Pins how nova.models.list reads each downstream's raw tool result:
 * which result shapes count as a failed source, and which payload
 * entries each normalizer keeps. Every downstream is a real McpServer
 * over an InMemoryTransport pair whose single tool returns a canned
 * CallToolResult verbatim.
 */

const TOOL_OF = {
  llamactl: "llamactl.catalog.list",
  sirius: "sirius.models.list",
  embersynth: "embersynth.synthetic.list",
} as const;

type Source = keyof typeof TOOL_OF;

interface ModelEntry {
  id: string;
  provenance: Source;
  details: unknown;
  alsoAvailableIn?: string[];
}

interface ListBody {
  models: ModelEntry[];
  partial?: { failed: string[]; errors: Record<string, string> };
}

function jsonResult(payload: unknown): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(payload) }] };
}

async function rawDownstream(
  name: string,
  toolName: string,
  result: CallToolResult,
): Promise<Downstream> {
  const server = new McpServer({ name: `fake-${name}`, version: "0.0.0" });
  server.registerTool(toolName, { description: `fake ${toolName}` }, () => result);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  return await bootDownstreamWithTransport(
    { name, transport: "stdio", command: "unused-in-test", args: [] },
    clientSide,
  );
}

async function listWith(
  results: Partial<Record<string, CallToolResult>>,
  toolNames: Partial<Record<string, string>> = {},
): Promise<ListBody> {
  const downstreams: Downstream[] = [];
  for (const [name, result] of Object.entries(results)) {
    if (result === undefined) continue;
    const toolName = toolNames[name] ?? TOOL_OF[name as Source];
    downstreams.push(await rawDownstream(name, toolName, result));
  }
  return await listWithDownstreams(downstreams);
}

async function listWithDownstreams(downstreams: Downstream[]): Promise<ListBody> {
  const upstream = new McpServer({ name: "up", version: "0.0.0" });
  registerUnifiedTools(upstream, downstreams);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await upstream.connect(serverSide);
  const client = new Client({ name: "test-client", version: "0.0.0" });
  await client.connect(clientSide);
  try {
    const raw = (await client.callTool({
      name: "nova.models.list",
      arguments: {},
    })) as CallToolResult;
    expect(raw.isError).not.toBe(true);
    const first = raw.content[0];
    if (first?.type !== "text") throw new Error("nova.models.list returned no text block");
    return JSON.parse(first.text) as ListBody;
  } finally {
    await client.close();
    for (const d of downstreams) await d.close();
  }
}

describe("nova.models.list — result shapes that fail a source", () => {
  test("an empty content array fails the source as unparseable", async () => {
    const body = await listWith({ sirius: { content: [] } });
    expect(body).toEqual({
      models: [],
      partial: { failed: ["sirius"], errors: { sirius: "could not parse downstream response" } },
    });
  });

  test("a first block that is not text fails the source as unparseable", async () => {
    const body = await listWith({
      llamactl: {
        content: [
          { type: "image", data: "AAAA", mimeType: "image/png" },
          { type: "text", text: JSON.stringify([{ rel: "never/read.gguf" }]) },
        ],
      },
    });
    expect(body).toEqual({
      models: [],
      partial: {
        failed: ["llamactl"],
        errors: { llamactl: "could not parse downstream response" },
      },
    });
  });

  test("a non-text first block fails the source even when it carries a JSON string `text`", async () => {
    // The SDK client strips `text` from non-text blocks, so this result is
    // handed over by a stub client that returns it verbatim. Only the
    // block-type check, not the string check, can reject it.
    const raw = {
      content: [
        {
          type: "image",
          data: "AAAA",
          mimeType: "image/png",
          text: JSON.stringify([{ rel: "never/parsed.gguf" }]),
        },
      ],
    };
    const stub: Downstream = {
      name: "llamactl",
      client: { callTool: () => Promise.resolve(raw) } as unknown as Client,
      close: () => Promise.resolve(),
    };
    const body = await listWithDownstreams([stub]);
    expect(body).toEqual({
      models: [],
      partial: {
        failed: ["llamactl"],
        errors: { llamactl: "could not parse downstream response" },
      },
    });
  });

  test("a text block that is not JSON fails the source as unparseable", async () => {
    const body = await listWith({
      embersynth: { content: [{ type: "text", text: "syntheticModels: {}" }] },
    });
    expect(body.partial).toEqual({
      failed: ["embersynth"],
      errors: { embersynth: "could not parse downstream response" },
    });
  });

  test("isError with a text block reports that text, even when it is valid JSON", async () => {
    const body = await listWith({
      sirius: {
        isError: true,
        content: [{ type: "text", text: JSON.stringify({ data: [{ id: "hidden" }] }) }],
      },
    });
    expect(body).toEqual({
      models: [],
      partial: { failed: ["sirius"], errors: { sirius: '{"data":[{"id":"hidden"}]}' } },
    });
  });

  test("isError without a leading text block reports a generic message", async () => {
    const body = await listWith({
      llamactl: {
        isError: true,
        content: [{ type: "image", data: "AAAA", mimeType: "image/png" }],
      },
      embersynth: { isError: true, content: [] },
    });
    expect(body.models).toEqual([]);
    expect(body.partial?.failed.sort()).toEqual(["embersynth", "llamactl"]);
    expect(body.partial?.errors).toEqual({
      llamactl: "downstream returned isError",
      embersynth: "downstream returned isError",
    });
  });

  test("a sirius ok:false envelope with an empty error string reports the HTTP status", async () => {
    const body = await listWith({
      sirius: jsonResult({ ok: false, status: 502, error: "" }),
    });
    expect(body.partial?.errors).toEqual({ sirius: "sirius /v1/models returned HTTP 502" });
  });

  test("a JSON null payload is not a failure and yields no entries", async () => {
    const body = await listWith({
      llamactl: jsonResult(null),
      sirius: jsonResult(null),
      embersynth: jsonResult(null),
    });
    expect(body).toEqual({ models: [] });
  });
});

describe("nova.models.list — llamactl entries", () => {
  test("prefers a string rel, falls back to a string id, and skips everything else", async () => {
    const body = await listWith({
      llamactl: jsonResult([
        { rel: "org/rel.gguf", id: "ignored-id" },
        { id: "only-id" },
        { rel: 7, id: "numeric-rel-falls-back" },
        { rel: 7, id: 8 },
        {},
        null,
        "bare-string",
        42,
      ]),
    });
    expect(body.partial).toBeUndefined();
    expect(body.models).toEqual([
      {
        id: "org/rel.gguf",
        provenance: "llamactl",
        details: { rel: "org/rel.gguf", id: "ignored-id" },
      },
      { id: "only-id", provenance: "llamactl", details: { id: "only-id" } },
      {
        id: "numeric-rel-falls-back",
        provenance: "llamactl",
        details: { rel: 7, id: "numeric-rel-falls-back" },
      },
    ]);
  });

  test("a payload that is not an array yields no entries and no failure", async () => {
    const body = await listWith({ llamactl: jsonResult({ models: [{ rel: "a.gguf" }] }) });
    expect(body).toEqual({ models: [] });
  });
});

describe("nova.models.list — sirius entries", () => {
  test("a bare {data} body without an envelope lists its models", async () => {
    const body = await listWith({
      sirius: jsonResult({ object: "list", data: [{ id: "bare-model", owned_by: "x" }] }),
    });
    expect(body).toEqual({
      models: [
        { id: "bare-model", provenance: "sirius", details: { id: "bare-model", owned_by: "x" } },
      ],
    });
  });

  test("an envelope body without data falls back to a top-level data array", async () => {
    const body = await listWith({
      sirius: jsonResult({ status: 200, body: { object: "list" }, data: [{ id: "top-level" }] }),
    });
    expect(body.models.map((m) => m.id)).toEqual(["top-level"]);
  });

  test("an envelope body's data wins over a top-level data array", async () => {
    const body = await listWith({
      sirius: jsonResult({ body: { data: [{ id: "from-body" }] }, data: [{ id: "from-top" }] }),
    });
    expect(body.models.map((m) => m.id)).toEqual(["from-body"]);
  });

  test("a body that is not an object is ignored in favour of the top-level record", async () => {
    const body = await listWith({
      sirius: jsonResult({ status: 200, body: "not json", data: [{ id: "top-level" }] }),
    });
    expect(body.models.map((m) => m.id)).toEqual(["top-level"]);
  });

  test("skips entries without a non-empty string id", async () => {
    const body = await listWith({
      sirius: jsonResult({
        body: { data: [{ id: "kept" }, { id: "" }, { id: 5 }, {}, null, "loose-string"] },
      }),
    });
    expect(body.partial).toBeUndefined();
    expect(body.models.map((m) => m.id)).toEqual(["kept"]);
  });

  test("an array or a data field that is not an array yields no entries and no failure", async () => {
    const asArray = await listWith({ sirius: jsonResult([{ id: "in-an-array" }]) });
    expect(asArray).toEqual({ models: [] });
    const dataObject = await listWith({ sirius: jsonResult({ data: { id: "not-a-list" } }) });
    expect(dataObject).toEqual({ models: [] });
  });
});

describe("nova.models.list — embersynth entries", () => {
  test("each syntheticModels key becomes an entry carrying its name and profile", async () => {
    const body = await listWith({
      embersynth: jsonResult({
        syntheticModels: { "fusion-auto": "auto", "fusion-deep": { profile: "deep" } },
      }),
    });
    expect(body).toEqual({
      models: [
        {
          id: "fusion-auto",
          provenance: "embersynth",
          details: { name: "fusion-auto", profile: "auto" },
        },
        {
          id: "fusion-deep",
          provenance: "embersynth",
          details: { name: "fusion-deep", profile: { profile: "deep" } },
        },
      ],
    });
  });

  test("a missing or non-object syntheticModels yields no entries and no failure", async () => {
    const missing = await listWith({ embersynth: jsonResult({ count: 0 }) });
    expect(missing).toEqual({ models: [] });
    const scalar = await listWith({ embersynth: jsonResult({ syntheticModels: "auto" }) });
    expect(scalar).toEqual({ models: [] });
  });
});

describe("nova.models.list — merge order and downstream selection", () => {
  test("models are listed in llamactl, sirius, embersynth order, each in payload order", async () => {
    const body = await listWith({
      embersynth: jsonResult({ syntheticModels: { "e-2": "p", "shared-all": "p", "e-1": "p" } }),
      sirius: jsonResult({ data: [{ id: "s-2" }, { id: "shared-all" }, { id: "s-1" }] }),
      llamactl: jsonResult([{ rel: "l-2" }, { rel: "shared-all" }, { rel: "l-1" }]),
    });
    expect(body.models.map((m) => m.id)).toEqual([
      "l-2",
      "shared-all",
      "l-1",
      "s-2",
      "s-1",
      "e-2",
      "e-1",
    ]);
    const shared = body.models.find((m) => m.id === "shared-all");
    expect(shared?.provenance).toBe("llamactl");
    expect(shared?.alsoAvailableIn).toEqual(["sirius", "embersynth"]);
  });

  test("an id shared by sirius and embersynth only is claimed by sirius", async () => {
    const body = await listWith({
      embersynth: jsonResult({ syntheticModels: { shared: "p" } }),
      sirius: jsonResult({ data: [{ id: "shared" }] }),
    });
    expect(body.models).toEqual([
      {
        id: "shared",
        provenance: "sirius",
        details: { id: "shared" },
        alsoAvailableIn: ["embersynth"],
      },
    ]);
  });

  test("a downstream with any other name contributes nothing to the list", async () => {
    const body = await listWith(
      {
        "unknown-downstream": jsonResult([{ rel: "should-not-appear" }]),
        llamactl: jsonResult([{ rel: "listed.gguf" }]),
      },
      { "unknown-downstream": "llamactl.catalog.list" },
    );
    expect(body).toEqual({
      models: [{ id: "listed.gguf", provenance: "llamactl", details: { rel: "listed.gguf" } }],
    });
  });

  test("no configured downstreams yields an empty list with no partial key", async () => {
    const body = await listWith({});
    expect(body).toEqual({ models: [] });
  });
});
