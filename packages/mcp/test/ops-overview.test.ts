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
 * Pins how nova.ops.overview normalizes the three operator YAMLs:
 * node kind classification, context/cluster selection, null and label
 * defaults, malformed files, and which path overrides are honoured.
 * DEV_STORAGE points the config root at a per-test tempdir.
 */

let runtimeDir = "";
let auditDir = "";
const originalEnv = { ...process.env };

beforeEach(() => {
  runtimeDir = mkdtempSync(join(tmpdir(), "nova-mcp-overview-"));
  auditDir = mkdtempSync(join(tmpdir(), "nova-mcp-overview-audit-"));
  for (const k of Object.keys(process.env)) Reflect.deleteProperty(process.env, k);
  Object.assign(process.env, originalEnv, {
    DEV_STORAGE: runtimeDir,
    LLAMACTL_MCP_AUDIT_DIR: auditDir,
  });
  for (const k of ["LLAMACTL_CONFIG", "LLAMACTL_PROVIDERS_FILE", "LLAMACTL_EMBERSYNTH_CONFIG"]) {
    Reflect.deleteProperty(process.env, k);
  }
});

afterEach(() => {
  for (const k of Object.keys(process.env)) Reflect.deleteProperty(process.env, k);
  Object.assign(process.env, originalEnv);
  rmSync(runtimeDir, { recursive: true, force: true });
  rmSync(auditDir, { recursive: true, force: true });
});

function writeFixture(path: string, body: string): void {
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- test fixture path under the mkdtempSync tempdir
  writeFileSync(path, body);
}

function writeKubeconfig(path: string, doc: unknown): void {
  writeFixture(path, stringifyYaml(doc));
}

function kubeconfigWithNodes(nodes: unknown[]): unknown {
  return {
    currentContext: "default",
    contexts: [{ name: "default", cluster: "home" }],
    clusters: [
      { name: "other", nodes: [{ name: "never-listed" }] },
      { name: "home", nodes },
    ],
  };
}

interface Overview {
  paths: {
    kubeconfig: string | null;
    siriusProviders: string | null;
    embersynthConfig: string | null;
  };
  context: string | null;
  cluster: string | null;
  agents: { name: string; endpoint: string | null }[];
  gateways: { name: string; provider: string | null; baseUrl: string | null }[];
  siriusProviders: {
    name: string;
    kind: string;
    baseUrl: string | null;
    displayName: string | null;
  }[];
  embersynthProfiles: { id: string; label: string }[];
  syntheticModels: Record<string, unknown>;
}

async function overview(args: Record<string, unknown> = {}): Promise<Overview> {
  const server = buildNovaMcpServer();
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "test-client", version: "0.0.0" });
  await client.connect(clientTransport);
  try {
    const result = (await client.callTool({ name: "nova.ops.overview", arguments: args })) as {
      isError?: boolean;
      content: { type: string; text: string }[];
    };
    expect(result.isError).not.toBe(true);
    return JSON.parse(result.content[0]?.text ?? "") as Overview;
  } finally {
    await client.close();
  }
}

function auditLines(): Record<string, unknown>[] {
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- test-owned tempdir; read-only existence probe
  if (!existsSync(auditDir)) return [];
  const out: Record<string, unknown>[] = [];
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- same test-owned tempdir; read-only listing
  for (const f of readdirSync(auditDir).filter((name) => name.startsWith("nova-"))) {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- audit file under the test-owned tempdir
    for (const line of readFileSync(join(auditDir, f), "utf8").trim().split("\n")) {
      if (line) out.push(JSON.parse(line) as Record<string, unknown>);
    }
  }
  return out;
}

describe("nova.ops.overview — node classification", () => {
  test("splits the current cluster's nodes into agents and gateways and drops providers", async () => {
    const gatewayCloud = { provider: "sirius", baseUrl: "http://gw.invalid/v1" };
    writeKubeconfig(
      join(runtimeDir, "config"),
      kubeconfigWithNodes([
        { name: "agent-implicit", endpoint: "inproc://local" },
        { name: "agent-explicit-over-cloud", kind: "agent", cloud: gatewayCloud },
        { name: "gateway-explicit", kind: "gateway", cloud: gatewayCloud },
        { name: "gateway-cloud-kind", kind: "cloud", cloud: { provider: "openai", baseUrl: "u" } },
        { name: "gateway-implicit", cloud: { provider: "anthropic", baseUrl: "v" } },
        { name: "gateway-bare", kind: "gateway" },
        { name: "gateway-cloud-kind-bare", kind: "cloud" },
        { name: "provider-explicit", kind: "provider" },
        { name: "provider-implicit", provider: { gateway: "g", providerName: "p" } },
        {
          name: "provider-field-over-cloud",
          provider: { gateway: "g", providerName: "p" },
          cloud: gatewayCloud,
        },
        { name: "unknown-kind", kind: "mystery", cloud: gatewayCloud },
      ]),
    );

    const view = await overview();
    expect(view.context).toBe("default");
    expect(view.cluster).toBe("home");
    expect(view.agents).toEqual([
      { name: "agent-implicit", endpoint: "inproc://local" },
      { name: "agent-explicit-over-cloud", endpoint: null },
    ]);
    expect(view.gateways).toEqual([
      { name: "gateway-explicit", provider: "sirius", baseUrl: "http://gw.invalid/v1" },
      { name: "gateway-cloud-kind", provider: "openai", baseUrl: "u" },
      { name: "gateway-implicit", provider: "anthropic", baseUrl: "v" },
      { name: "gateway-bare", provider: null, baseUrl: null },
      { name: "gateway-cloud-kind-bare", provider: null, baseUrl: null },
      { name: "unknown-kind", provider: "sirius", baseUrl: "http://gw.invalid/v1" },
    ]);
  });

  test("a currentContext with no matching context yields no context, cluster or nodes", async () => {
    writeKubeconfig(join(runtimeDir, "config"), {
      currentContext: "missing",
      contexts: [{ name: "default", cluster: "home" }],
      clusters: [{ name: "home", nodes: [{ name: "local" }] }],
    });
    const view = await overview();
    expect(view.context).toBeNull();
    expect(view.cluster).toBeNull();
    expect(view.agents).toEqual([]);
    expect(view.gateways).toEqual([]);
  });

  test("a context naming a missing cluster keeps the context and lists no nodes", async () => {
    writeKubeconfig(join(runtimeDir, "config"), {
      currentContext: "default",
      contexts: [{ name: "default", cluster: "gone" }],
      clusters: [{ name: "home", nodes: [{ name: "local" }] }],
    });
    const view = await overview();
    expect(view.context).toBe("default");
    expect(view.cluster).toBeNull();
    expect(view.agents).toEqual([]);
  });

  test("a cluster without nodes yields empty agents and gateways", async () => {
    writeKubeconfig(join(runtimeDir, "config"), {
      currentContext: "default",
      contexts: [{ name: "default", cluster: "home" }],
      clusters: [{ name: "home" }],
    });
    const view = await overview();
    expect(view.cluster).toBe("home");
    expect(view.agents).toEqual([]);
    expect(view.gateways).toEqual([]);
  });
});

describe("nova.ops.overview — sirius and embersynth defaults", () => {
  test("provider baseUrl and displayName default to null and other fields are dropped", async () => {
    writeFixture(
      join(runtimeDir, "sirius-providers.yaml"),
      stringifyYaml({
        providers: [
          { name: "bare", kind: "openai", apiKeyRef: "env:SECRET_REF" },
          { name: "full", kind: "anthropic", baseUrl: "http://p.invalid", displayName: "Full" },
        ],
      }),
    );
    const view = await overview();
    expect(view.siriusProviders).toEqual([
      { name: "bare", kind: "openai", baseUrl: null, displayName: null },
      { name: "full", kind: "anthropic", baseUrl: "http://p.invalid", displayName: "Full" },
    ]);
  });

  test("a profile without a label is labelled with its id; syntheticModels pass through", async () => {
    writeFixture(
      join(runtimeDir, "embersynth.yaml"),
      stringifyYaml({
        profiles: [{ id: "auto" }, { id: "deep", label: "Deep thinking" }],
        syntheticModels: { "fusion-auto": "auto", "fusion-deep": "deep" },
        nodes: [{ id: "n1" }],
      }),
    );
    const view = await overview();
    expect(view.embersynthProfiles).toEqual([
      { id: "auto", label: "auto" },
      { id: "deep", label: "Deep thinking" },
    ]);
    expect(view.syntheticModels).toEqual({ "fusion-auto": "auto", "fusion-deep": "deep" });
  });
});

describe("nova.ops.overview — files and paths", () => {
  test("malformed YAML yields the same empty sections as a missing file while its path is still reported", async () => {
    const kube = join(runtimeDir, "config");
    const sirius = join(runtimeDir, "sirius-providers.yaml");
    const emb = join(runtimeDir, "embersynth.yaml");
    for (const p of [kube, sirius, emb]) writeFixture(p, "key: [unclosed\n  - : :\n");

    const view = await overview();
    expect(view.paths).toEqual({
      kubeconfig: kube,
      siriusProviders: sirius,
      embersynthConfig: emb,
    });
    expect(view.context).toBeNull();
    expect(view.cluster).toBeNull();
    expect(view.agents).toEqual([]);
    expect(view.gateways).toEqual([]);
    expect(view.siriusProviders).toEqual([]);
    expect(view.embersynthProfiles).toEqual([]);
    expect(view.syntheticModels).toEqual({});
  });

  test("a relative override inside the config root is read instead of the default", async () => {
    writeKubeconfig(join(runtimeDir, "config"), kubeconfigWithNodes([{ name: "from-default" }]));
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- subdirectory of the mkdtempSync tempdir
    mkdirSync(join(runtimeDir, "alt"));
    const alt = join(runtimeDir, "alt", "kube.yaml");
    writeKubeconfig(alt, kubeconfigWithNodes([{ name: "from-override" }]));

    const view = await overview({ kubeconfigPath: "alt/kube.yaml" });
    expect(view.paths.kubeconfig).toBe(alt);
    expect(view.agents.map((a) => a.name)).toEqual(["from-override"]);
  });

  test("an absolute override inside the config root is honoured", async () => {
    const alt = join(runtimeDir, "providers-alt.yaml");
    writeFixture(alt, stringifyYaml({ providers: [{ name: "alt", kind: "openai" }] }));
    const view = await overview({ siriusProvidersPath: alt });
    expect(view.paths.siriusProviders).toBe(alt);
    expect(view.siriusProviders.map((p) => p.name)).toEqual(["alt"]);
  });

  test("an absolute override outside the config root falls back to the default path", async () => {
    const outsideDir = mkdtempSync(join(tmpdir(), "nova-mcp-overview-outside-"));
    try {
      const outside = join(outsideDir, "embersynth.yaml");
      writeFixture(outside, stringifyYaml({ profiles: [{ id: "leaked" }] }));
      const fallback = join(runtimeDir, "embersynth.yaml");
      writeFixture(fallback, stringifyYaml({ profiles: [{ id: "trusted" }] }));

      const view = await overview({ embersynthConfigPath: outside });
      expect(view.paths.embersynthConfig).toBe(fallback);
      expect(view.embersynthProfiles.map((p) => p.id)).toEqual(["trusted"]);
    } finally {
      rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  test("an override naming the config root's parent falls back to the default path", async () => {
    const view = await overview({ kubeconfigPath: ".." });
    expect(view.paths.kubeconfig).toBeNull();
    expect(view.context).toBeNull();
  });

  test("the audit record carries the call's input as given", async () => {
    const args = { kubeconfigPath: "../escape", siriusProvidersPath: "alt.yaml" };
    await overview(args);
    const audits = auditLines();
    expect(audits).toHaveLength(1);
    expect(audits[0]?.["tool"]).toBe("nova.ops.overview");
    expect(audits[0]?.["input"]).toEqual(args);
  });
});
