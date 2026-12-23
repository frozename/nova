import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { join } from "node:path";

import type { NovaMcpConfigV1 } from "../src/facade/config.js";

import { bootAll, bootDownstream, closeAll, type Downstream } from "../src/facade/downstream.js";

/**
 * Pins the transports bootDownstream and bootAll in `src/facade/downstream.ts`
 * build from a spec, which facade-downstream.test.ts cannot reach through the
 * in-memory seam: an http spec with a token sends `Authorization: Bearer` on
 * every request and one without sends none; a stdio child inherits the
 * facade's whole environment with `spec.env` winning on a shared key; and
 * bootAll keeps the survivors in config order while writing one stderr line
 * per failed downstream. HTTP downstreams are port-0 fixture servers on
 * 127.0.0.1; the stdio downstream is a fixture MCP server run by the same Bun
 * binary. No real downstreams, no network beyond loopback.
 */

const ENV_ECHO_FIXTURE = join(import.meta.dir, "fixtures", "env-echo-server.ts");

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

interface McpHttpFixture {
  url: string;
  /** The Authorization header of every request the fixture received, in order. */
  authorization: (string | null)[];
}

async function startMcpHttpFixture(): Promise<McpHttpFixture> {
  const mcp = new McpServer({ name: "http-fixture", version: "0.0.0" });
  mcp.registerTool("http.ping", { description: "replies pong", inputSchema: {} }, () => ({
    content: [{ type: "text" as const, text: "pong" }],
  }));
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: (): string => "fixture-session",
    enableJsonResponse: true,
  });
  await mcp.connect(transport);
  const authorization: (string | null)[] = [];
  const http = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (req) => {
      authorization.push(req.headers.get("authorization"));
      // 405 tells the client this server offers no standalone SSE stream, so no
      // request outlives the test.
      if (req.method === "GET") return new Response(null, { status: 405 });
      return await transport.handleRequest(req);
    },
  });
  cleanups.push(async () => {
    await mcp.close();
    await http.stop(true);
  });
  return { url: `http://127.0.0.1:${String(http.port)}/mcp`, authorization };
}

function startRefusingHttpFixture(): string {
  const http = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response("fixture-refused", { status: 500 }),
  });
  cleanups.push(async () => {
    await http.stop(true);
  });
  return `http://127.0.0.1:${String(http.port)}/mcp`;
}

function track(downstreams: Downstream[]): Downstream[] {
  cleanups.push(async () => {
    await closeAll(downstreams);
  });
  return downstreams;
}

async function callText(
  downstream: Downstream,
  name: string,
  args: Record<string, unknown>,
): Promise<string | undefined> {
  const res = await downstream.client.callTool({ name, arguments: args });
  const content = (res as { content?: { type: string; text?: string }[] }).content ?? [];
  return content[0]?.text;
}

describe("facade/downstream bootDownstream over http", () => {
  test("a token is sent as a bearer header on every request", async () => {
    const fixture = await startMcpHttpFixture();
    const [downstream] = track([
      await bootDownstream({
        name: "with-token",
        transport: "http",
        url: fixture.url,
        token: "fixture-token",
      }),
    ]);

    expect(downstream?.name).toBe("with-token");
    expect(await callText(downstream!, "http.ping", {})).toBe("pong");
    expect(fixture.authorization.length).toBeGreaterThanOrEqual(3);
    expect(new Set(fixture.authorization)).toEqual(new Set(["Bearer fixture-token"]));
  });

  test("without a token no Authorization header is sent", async () => {
    const fixture = await startMcpHttpFixture();
    const [downstream] = track([
      await bootDownstream({ name: "no-token", transport: "http", url: fixture.url }),
    ]);

    expect(await callText(downstream!, "http.ping", {})).toBe("pong");
    expect(fixture.authorization.length).toBeGreaterThanOrEqual(3);
    expect(new Set(fixture.authorization)).toEqual(new Set([null]));
  });
});

describe("facade/downstream bootDownstream over stdio", () => {
  test("the child inherits the facade environment and spec.env wins on a shared key", async () => {
    process.env["NOVA_DOWNSTREAM_TEST_INHERITED"] = "from-facade";
    process.env["NOVA_DOWNSTREAM_TEST_SHARED"] = "from-facade";
    cleanups.push(() => {
      delete process.env["NOVA_DOWNSTREAM_TEST_INHERITED"];
      delete process.env["NOVA_DOWNSTREAM_TEST_SHARED"];
      return Promise.resolve();
    });
    const [downstream] = track([
      await bootDownstream({
        name: "env-echo",
        transport: "stdio",
        command: process.execPath,
        args: [ENV_ECHO_FIXTURE],
        env: {
          NOVA_DOWNSTREAM_TEST_SHARED: "from-spec",
          NOVA_DOWNSTREAM_TEST_SPEC_ONLY: "spec-only",
        },
      }),
    ]);

    expect(downstream?.name).toBe("env-echo");
    expect(await callText(downstream!, "env.get", { key: "NOVA_DOWNSTREAM_TEST_INHERITED" })).toBe(
      "from-facade",
    );
    expect(await callText(downstream!, "env.get", { key: "NOVA_DOWNSTREAM_TEST_SHARED" })).toBe(
      "from-spec",
    );
    expect(await callText(downstream!, "env.get", { key: "NOVA_DOWNSTREAM_TEST_SPEC_ONLY" })).toBe(
      "spec-only",
    );
  });
});

describe("facade/downstream bootAll with real transports", () => {
  test("keeps survivors in config order and logs one stderr line per failed downstream", async () => {
    const first = await startMcpHttpFixture();
    const last = await startMcpHttpFixture();
    const config: NovaMcpConfigV1 = {
      version: 1,
      downstreams: [
        { name: "first", transport: "http", url: first.url },
        {
          name: "missing-binary",
          transport: "stdio",
          command: "nova-mcp-test-no-such-binary",
          args: [],
        },
        { name: "http-500", transport: "http", url: startRefusingHttpFixture() },
        { name: "last", transport: "http", url: last.url },
      ],
    };

    const stderrSpy = spyOn(process.stderr, "write").mockImplementation(() => true);
    let booted: Downstream[];
    let lines: string[];
    try {
      booted = track(await bootAll(config));
      lines = stderrSpy.mock.calls
        .map((call) => String(call[0]))
        .filter((line) => line.startsWith("nova-mcp: downstream "));
    } finally {
      stderrSpy.mockRestore();
    }

    expect(booted.map((d) => d.name)).toEqual(["first", "last"]);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(/^nova-mcp: downstream "missing-binary" failed to connect: .+\n$/s);
    expect(lines[1]).toMatch(/^nova-mcp: downstream "http-500" failed to connect: .+\n$/s);
    expect(await callText(booted[1]!, "http.ping", {})).toBe("pong");
  });
});
