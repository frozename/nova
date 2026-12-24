import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stringify as stringifyYaml } from "yaml";

import { buildNovaMcpServer } from "../src/server.js";

/**
 * Pins how nova.ops.healthcheck picks its probe targets from the
 * kubeconfig and sirius providers YAMLs, how each probe outcome is
 * reported, and which path overrides and timeouts it accepts. The
 * global fetch is swapped for an in-process fake per test, so no
 * request leaves the process; DEV_STORAGE points the config root at a
 * per-test tempdir.
 */

interface FetchCall {
  url: string;
  signal: AbortSignal | undefined;
}

type FakeFetch = (url: string, signal: AbortSignal | undefined) => Promise<Response>;

let runtimeDir = "";
let auditDir = "";
let calls: FetchCall[] = [];
let respond: FakeFetch = () => Promise.resolve(new Response("ok", { status: 200 }));
const originalEnv = { ...process.env };
const originalFetch = globalThis.fetch;

beforeEach(() => {
  runtimeDir = mkdtempSync(join(tmpdir(), "nova-mcp-health-"));
  auditDir = mkdtempSync(join(tmpdir(), "nova-mcp-health-audit-"));
  for (const k of Object.keys(process.env)) Reflect.deleteProperty(process.env, k);
  Object.assign(process.env, originalEnv, {
    DEV_STORAGE: runtimeDir,
    LLAMACTL_MCP_AUDIT_DIR: auditDir,
  });
  for (const k of ["LLAMACTL_CONFIG", "LLAMACTL_PROVIDERS_FILE"]) {
    Reflect.deleteProperty(process.env, k);
  }
  calls = [];
  respond = (): Promise<Response> => Promise.resolve(new Response("ok", { status: 200 }));
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const signal = init?.signal ?? undefined;
    calls.push({ url, signal });
    return respond(url, signal);
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  for (const k of Object.keys(process.env)) Reflect.deleteProperty(process.env, k);
  Object.assign(process.env, originalEnv);
  rmSync(runtimeDir, { recursive: true, force: true });
  rmSync(auditDir, { recursive: true, force: true });
});

function writeYaml(path: string, doc: unknown): void {
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- test fixture path under the mkdtempSync tempdir
  writeFileSync(path, stringifyYaml(doc));
}

function writeKubeconfig(nodes: unknown[], path = join(runtimeDir, "config")): void {
  writeYaml(path, {
    currentContext: "default",
    contexts: [{ name: "default", cluster: "home" }],
    clusters: [
      {
        name: "other",
        nodes: [
          { name: "other-gw", kind: "gateway", cloud: { provider: "x", baseUrl: "http://other/" } },
        ],
      },
      { name: "home", nodes },
    ],
  });
}

function writeProviders(
  providers: unknown[],
  path = join(runtimeDir, "sirius-providers.yaml"),
): void {
  writeYaml(path, { providers });
}

async function connected(): Promise<Client> {
  const server = buildNovaMcpServer();
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "test-client", version: "0.0.0" });
  await client.connect(clientTransport);
  return client;
}

interface Probe {
  name: string;
  kind?: string;
  baseUrl: string;
  ok: boolean;
  status: number;
  error?: string;
}

interface Report {
  timeoutMs: number;
  gateways: Probe[];
  siriusProviders: Probe[];
}

function textOf(result: unknown): string {
  const content = (result as { content?: { type: string; text: string }[] }).content ?? [];
  return content[0]?.text ?? "";
}

async function healthcheck(args: Record<string, unknown> = {}): Promise<Report> {
  const client = await connected();
  const result = await client.callTool({ name: "nova.ops.healthcheck", arguments: args });
  return JSON.parse(textOf(result)) as Report;
}

function auditLines(): Record<string, unknown>[] {
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- test-owned tempdir from mkdtempSync in beforeEach; read-only existence probe
  if (!existsSync(auditDir)) return [];
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- same test-owned tempdir; read-only directory listing
  const files = readdirSync(auditDir).filter((f) => f.startsWith("nova-"));
  const out: Record<string, unknown>[] = [];
  for (const f of files) {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- audit file under the test-owned tempdir; read-only load
    const body = readFileSync(join(auditDir, f), "utf8");
    for (const line of body.trim().split("\n")) {
      if (line) out.push(JSON.parse(line) as Record<string, unknown>);
    }
  }
  return out;
}

describe("nova.ops.healthcheck probe targets", () => {
  test("probes only the current cluster's gateways that carry a non-empty cloud baseUrl", async () => {
    writeKubeconfig([
      { name: "agent-a", endpoint: "https://agent-a:7843" },
      { name: "agent-with-cloud", kind: "agent", cloud: { provider: "x", baseUrl: "http://a/" } },
      { name: "gw-kind", kind: "gateway", cloud: { provider: "sirius", baseUrl: "http://gw/v1" } },
      { name: "gw-cloud-kind", kind: "cloud", cloud: { provider: "y", baseUrl: "http://cloud/" } },
      { name: "gw-inferred", cloud: { provider: "z", baseUrl: "http://inferred" } },
      { name: "gw-no-cloud", kind: "gateway" },
      { name: "gw-empty-url", kind: "gateway", cloud: { provider: "e", baseUrl: "" } },
      {
        name: "provider-with-cloud",
        kind: "provider",
        cloud: { provider: "p", baseUrl: "http://p/" },
      },
    ]);

    const report = await healthcheck();

    expect(report.gateways.map((g) => [g.name, g.baseUrl])).toEqual([
      ["gw-kind", "http://gw/v1"],
      ["gw-cloud-kind", "http://cloud/"],
      ["gw-inferred", "http://inferred"],
    ]);
    expect(calls.map((c) => c.url)).toEqual(["http://gw/v1", "http://cloud/", "http://inferred"]);
    expect(report.siriusProviders).toEqual([]);
  });

  test("probes sirius providers in file order and skips a missing, empty or non-string baseUrl", async () => {
    writeProviders([
      { name: "openai", kind: "openai", baseUrl: "https://api.example/v1" },
      { name: "no-url", kind: "openai" },
      { name: "empty-url", kind: "openai", baseUrl: "" },
      { name: "numeric-url", kind: "openai", baseUrl: 42 },
      { name: "local", kind: "openai-compatible", baseUrl: "http://local:8080/v1" },
    ]);

    const report = await healthcheck();

    expect(report.gateways).toEqual([]);
    expect(report.siriusProviders).toEqual([
      {
        name: "openai",
        kind: "openai",
        baseUrl: "https://api.example/v1",
        ok: true,
        status: 200,
      },
      {
        name: "local",
        kind: "openai-compatible",
        baseUrl: "http://local:8080/v1",
        ok: true,
        status: 200,
      },
    ]);
    expect(calls.map((c) => c.url)).toEqual(["https://api.example/v1", "http://local:8080/v1"]);
  });

  test("missing files, a missing current context and malformed YAML all probe nothing", async () => {
    expect(await healthcheck()).toEqual({ timeoutMs: 1500, gateways: [], siriusProviders: [] });

    writeYaml(join(runtimeDir, "config"), {
      currentContext: "absent",
      contexts: [{ name: "default", cluster: "home" }],
      clusters: [
        {
          name: "home",
          nodes: [{ name: "gw", kind: "gateway", cloud: { provider: "s", baseUrl: "http://gw/" } }],
        },
      ],
    });
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- test fixture path under the mkdtempSync tempdir
    writeFileSync(join(runtimeDir, "sirius-providers.yaml"), "providers: [unclosed\n");
    expect(await healthcheck()).toEqual({ timeoutMs: 1500, gateways: [], siriusProviders: [] });
    expect(calls).toEqual([]);
  });
});

describe("nova.ops.healthcheck probe outcomes", () => {
  test("a non-OK status is reported with that status and no error field", async () => {
    writeProviders([
      { name: "down", kind: "openai", baseUrl: "http://down/" },
      { name: "missing", kind: "openai", baseUrl: "http://missing/" },
    ]);
    respond = (url): Promise<Response> =>
      Promise.resolve(new Response("nope", { status: url.includes("down") ? 503 : 404 }));

    const report = await healthcheck();

    expect(report.siriusProviders).toEqual([
      { name: "down", kind: "openai", baseUrl: "http://down/", ok: false, status: 503 },
      { name: "missing", kind: "openai", baseUrl: "http://missing/", ok: false, status: 404 },
    ]);
  });

  test("a fetch that rejects is reported as status 0 with the error message", async () => {
    writeKubeconfig([
      { name: "gw", kind: "gateway", cloud: { provider: "s", baseUrl: "http://gw/" } },
    ]);
    respond = (): Promise<Response> => Promise.reject(new Error("connect ECONNREFUSED"));

    const report = await healthcheck();

    expect(report.gateways).toEqual([
      { name: "gw", baseUrl: "http://gw/", ok: false, status: 0, error: "connect ECONNREFUSED" },
    ]);
  });

  test("one failing probe does not affect the others", async () => {
    writeKubeconfig([
      { name: "gw-bad", kind: "gateway", cloud: { provider: "s", baseUrl: "http://bad/" } },
      { name: "gw-good", kind: "gateway", cloud: { provider: "s", baseUrl: "http://good/" } },
    ]);
    writeProviders([{ name: "p", kind: "openai", baseUrl: "http://bad/p" }]);
    respond = (url): Promise<Response> =>
      url.startsWith("http://bad/")
        ? Promise.reject(new Error("boom"))
        : Promise.resolve(new Response("", { status: 204 }));

    const report = await healthcheck();

    expect(report.gateways.map((g) => [g.name, g.ok, g.status])).toEqual([
      ["gw-bad", false, 0],
      ["gw-good", true, 204],
    ]);
    expect(report.siriusProviders.map((p) => [p.name, p.ok, p.status, p.error])).toEqual([
      ["p", false, 0, "boom"],
    ]);
  });

  test("a probe that outlives timeoutMs is aborted and reported as failed", async () => {
    writeProviders([{ name: "slow", kind: "openai", baseUrl: "http://slow/" }]);
    respond = (_url, signal): Promise<Response> =>
      new Promise<Response>((_resolve, reject) => {
        signal?.addEventListener("abort", () => {
          reject(new Error("probe aborted"));
        });
      });

    const report = await healthcheck({ timeoutMs: 1 });

    expect(report.timeoutMs).toBe(1);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.signal?.aborted).toBe(true);
    expect(report.siriusProviders).toEqual([
      {
        name: "slow",
        kind: "openai",
        baseUrl: "http://slow/",
        ok: false,
        status: 0,
        error: "probe aborted",
      },
    ]);
  });

  test("a probe that answers in time leaves its signal unaborted", async () => {
    writeProviders([{ name: "fast", kind: "openai", baseUrl: "http://fast/" }]);

    const report = await healthcheck({ timeoutMs: 30000 });

    expect(report.timeoutMs).toBe(30000);
    expect(report.siriusProviders[0]!.ok).toBe(true);
    expect(calls[0]!.signal).toBeInstanceOf(AbortSignal);
    expect(calls[0]!.signal?.aborted).toBe(false);
  });
});

describe("nova.ops.healthcheck inputs", () => {
  test("relative overrides inside the config root are read instead of the defaults", async () => {
    writeKubeconfig([
      { name: "gw-default", kind: "gateway", cloud: { provider: "s", baseUrl: "http://default/" } },
    ]);
    writeProviders([{ name: "p-default", kind: "openai", baseUrl: "http://p-default/" }]);
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- subdirectory of the mkdtempSync tempdir
    mkdirSync(join(runtimeDir, "alt"));
    writeKubeconfig(
      [{ name: "gw-alt", kind: "gateway", cloud: { provider: "s", baseUrl: "http://alt/" } }],
      join(runtimeDir, "alt", "config"),
    );
    writeProviders(
      [{ name: "p-alt", kind: "openai", baseUrl: "http://p-alt/" }],
      join(runtimeDir, "alt", "providers.yaml"),
    );

    const report = await healthcheck({
      kubeconfigPath: "alt/config",
      siriusProvidersPath: "alt/providers.yaml",
    });

    expect(report.gateways.map((g) => g.name)).toEqual(["gw-alt"]);
    expect(report.siriusProviders.map((p) => p.name)).toEqual(["p-alt"]);
  });

  test("overrides that leave the config root fall back to the default paths", async () => {
    writeKubeconfig([
      { name: "gw-default", kind: "gateway", cloud: { provider: "s", baseUrl: "http://default/" } },
    ]);
    writeProviders([{ name: "p-default", kind: "openai", baseUrl: "http://p-default/" }]);
    const outside = mkdtempSync(join(tmpdir(), "nova-mcp-health-outside-"));
    try {
      writeKubeconfig(
        [{ name: "gw-outside", kind: "gateway", cloud: { provider: "s", baseUrl: "http://o/" } }],
        join(outside, "config"),
      );
      writeProviders(
        [{ name: "p-outside", kind: "openai", baseUrl: "http://p-o/" }],
        join(outside, "providers.yaml"),
      );

      const report = await healthcheck({
        kubeconfigPath: join(outside, "config"),
        siriusProvidersPath: "../providers.yaml",
      });

      expect(report.gateways.map((g) => g.name)).toEqual(["gw-default"]);
      expect(report.siriusProviders.map((p) => p.name)).toEqual(["p-default"]);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test("the audit record carries the input with the default timeout applied", async () => {
    await healthcheck({ siriusProvidersPath: "missing.yaml" });

    const audits = auditLines();
    expect(audits).toHaveLength(1);
    expect(audits[0]!["tool"]).toBe("nova.ops.healthcheck");
    expect(audits[0]!["input"]).toEqual({ siriusProvidersPath: "missing.yaml", timeoutMs: 1500 });
  });

  test.each([0, -5, 1.5, 30001])(
    "timeoutMs %p is refused before any probe or audit",
    async (timeoutMs) => {
      writeProviders([{ name: "p", kind: "openai", baseUrl: "http://p/" }]);
      const client = await connected();

      const result = (await client.callTool({
        name: "nova.ops.healthcheck",
        arguments: { timeoutMs },
      })) as { isError?: boolean };

      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain("timeoutMs");
      expect(calls).toEqual([]);
      expect(auditLines()).toEqual([]);
    },
  );
});
