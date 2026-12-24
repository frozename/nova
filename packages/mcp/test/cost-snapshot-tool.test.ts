import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { buildNovaMcpServer } from "../src/server.js";

/**
 * Pins how the nova.ops.cost.snapshot tool maps its inputs onto
 * computeCostSnapshot and what it audits: `disablePricing` wins over
 * `pricingDir`, an explicit `pricingDir` replaces the env default, the
 * audit input carries nulls for omitted fields, and the audit result
 * carries the snapshot totals. Usage records sit an hour in the past
 * so they fall inside any window the tool samples from its own clock.
 */

let usageDir = "";
let pricingDir = "";
let envPricingDir = "";
let auditDir = "";
const originalEnv = { ...process.env };

const OPENAI_PRICING = `provider: openai\nmodels:\n  gpt-4o:\n    prompt_per_1k_tokens_usd: 0.0025\n    completion_per_1k_tokens_usd: 0.010\n`;

beforeEach(() => {
  usageDir = mkdtempSync(join(tmpdir(), "nova-cost-tool-usage-"));
  pricingDir = mkdtempSync(join(tmpdir(), "nova-cost-tool-pricing-"));
  envPricingDir = mkdtempSync(join(tmpdir(), "nova-cost-tool-env-pricing-"));
  auditDir = mkdtempSync(join(tmpdir(), "nova-cost-tool-audit-"));
  for (const k of Object.keys(process.env)) Reflect.deleteProperty(process.env, k);
  Object.assign(process.env, originalEnv, {
    LLAMACTL_MCP_AUDIT_DIR: auditDir,
    LLAMACTL_PRICING_DIR: envPricingDir,
    LLAMACTL_USAGE_DIR: usageDir,
  });

  const ts = new Date(Date.now() - 3_600_000).toISOString();
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- file under the test-owned mkdtempSync tempdir; writing canned usage JSONL
  writeFileSync(
    join(usageDir, `openai-${ts.slice(0, 10)}.jsonl`),
    JSON.stringify({
      ts,
      provider: "openai",
      model: "gpt-4o",
      kind: "chat",
      prompt_tokens: 2000,
      completion_tokens: 1000,
      total_tokens: 3000,
      latency_ms: 50,
    }) + "\n",
  );
});

afterEach(() => {
  for (const k of Object.keys(process.env)) Reflect.deleteProperty(process.env, k);
  Object.assign(process.env, originalEnv);
  for (const d of [usageDir, pricingDir, envPricingDir, auditDir]) {
    rmSync(d, { recursive: true, force: true });
  }
});

function writePricing(dir: string): void {
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- file under a test-owned mkdtempSync tempdir; writing canned pricing YAML
  writeFileSync(join(dir, "openai.yaml"), OPENAI_PRICING);
}

async function connected(): Promise<Client> {
  const server = buildNovaMcpServer();
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "test-client", version: "0.0.0" });
  await client.connect(clientTransport);
  return client;
}

function textOf(result: unknown): string {
  const content = (result as { content?: { type: string; text: string }[] }).content ?? [];
  return content[0]?.text ?? "";
}

interface Snapshot {
  windowSince: string;
  windowUntil: string;
  totalRequests: number;
  totalTokens: number;
  totalEstimatedCostUsd?: number;
  recordsMissingPricing: number;
  pricingFilesLoaded: number;
}

async function snapshot(args: Record<string, unknown>): Promise<Snapshot> {
  const client = await connected();
  const result = await client.callTool({ name: "nova.ops.cost.snapshot", arguments: args });
  return JSON.parse(textOf(result)) as Snapshot;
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

describe("nova.ops.cost.snapshot pricing inputs", () => {
  test("with no pricing input the env pricing dir is used", async () => {
    writePricing(envPricingDir);

    const snap = await snapshot({});

    expect(snap.totalRequests).toBe(1);
    expect(snap.pricingFilesLoaded).toBe(1);
    expect(snap.totalEstimatedCostUsd).toBeCloseTo(0.015, 10);
  });

  test("an explicit pricingDir replaces the env pricing dir", async () => {
    writePricing(pricingDir);

    const snap = await snapshot({ pricingDir });

    expect(snap.pricingFilesLoaded).toBe(1);
    expect(snap.totalEstimatedCostUsd).toBeCloseTo(0.015, 10);
    expect(snap.recordsMissingPricing).toBe(0);
  });

  test("an explicit pricingDir with no files leaves the cost blank even when the env dir has pricing", async () => {
    writePricing(envPricingDir);

    const snap = await snapshot({ pricingDir });

    expect(snap.pricingFilesLoaded).toBe(0);
    expect(snap.totalEstimatedCostUsd).toBeUndefined();
    expect(snap.recordsMissingPricing).toBe(1);
  });

  test("disablePricing skips pricing even when pricingDir is also given", async () => {
    writePricing(pricingDir);
    writePricing(envPricingDir);

    const snap = await snapshot({ pricingDir, disablePricing: true });

    expect(snap.totalRequests).toBe(1);
    expect(snap.totalTokens).toBe(3000);
    expect(snap.pricingFilesLoaded).toBe(0);
    expect(snap.totalEstimatedCostUsd).toBeUndefined();
  });

  test("disablePricing false behaves like an omitted flag", async () => {
    writePricing(pricingDir);

    const snap = await snapshot({ pricingDir, disablePricing: false });

    expect(snap.pricingFilesLoaded).toBe(1);
    expect(snap.totalEstimatedCostUsd).toBeCloseTo(0.015, 10);
  });

  test("an explicit dir replaces the env usage dir", async () => {
    const emptyUsage = mkdtempSync(join(tmpdir(), "nova-cost-tool-empty-"));
    try {
      const snap = await snapshot({ dir: emptyUsage });
      expect(snap.totalRequests).toBe(0);
    } finally {
      rmSync(emptyUsage, { recursive: true, force: true });
    }
  });
});

describe("nova.ops.cost.snapshot audit and window", () => {
  test("the audit input fills omitted fields with null and false and applies the 7-day default", async () => {
    await snapshot({});

    const audits = auditLines();
    expect(audits).toHaveLength(1);
    expect(audits[0]!["tool"]).toBe("nova.ops.cost.snapshot");
    expect(audits[0]!["input"]).toEqual({
      days: 7,
      dir: null,
      pricingDir: null,
      disablePricing: false,
    });
  });

  test("the audit input records a pricingDir given alongside disablePricing", async () => {
    await snapshot({ days: 30, dir: usageDir, pricingDir, disablePricing: true });

    expect(auditLines()[0]!["input"]).toEqual({
      days: 30,
      dir: usageDir,
      pricingDir,
      disablePricing: true,
    });
  });

  test("the audit result carries the snapshot totals, with a null cost when nothing was priced", async () => {
    await snapshot({ disablePricing: true });
    writePricing(envPricingDir);
    await snapshot({});

    const results = auditLines().map((a) => a["result"]);
    expect(results).toHaveLength(2);
    expect(results[0]).toEqual({
      filesScanned: 1,
      totalRequests: 1,
      totalTokens: 3000,
      totalEstimatedCostUsd: null,
      pricingFilesLoaded: 0,
    });
    const priced = results[1] as Record<string, unknown>;
    expect(priced["pricingFilesLoaded"]).toBe(1);
    expect(priced["totalEstimatedCostUsd"] as number).toBeCloseTo(0.015, 10);
  });

  test("days sets the window length", async () => {
    const snap = await snapshot({ days: 3 });

    const spanMs = Date.parse(snap.windowUntil) - Date.parse(snap.windowSince);
    expect(spanMs).toBe(3 * 86_400_000);
  });

  test.each([0, -1, 2.5, 91])("days %p is refused before any audit", async (days) => {
    const client = await connected();

    const result = (await client.callTool({
      name: "nova.ops.cost.snapshot",
      arguments: { days },
    })) as { isError?: boolean };

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("days");
    expect(auditLines()).toEqual([]);
  });
});
