import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { AllowlistConfig } from "../src/planner/allowlist.js";
import type { PlannerToolDescriptor } from "../src/planner/schema.js";

import {
  type PlannerExecutor,
  type PlannerExecutorInput,
  type PlannerExecutorResult,
  runPlanner,
  stubPlannerExecutor,
} from "../src/planner/executor.js";
import { buildPlannerPrompt } from "../src/planner/prompt.js";
import { buildNovaMcpServer } from "../src/server.js";

// Pins how runPlanner composes allowlist, prompt, executor and the
// post-validation gate, and how nova.operator.plan maps a run onto its
// envelope and audit record.

function tool(name: string, tier: PlannerToolDescriptor["tier"] = "read"): PlannerToolDescriptor {
  return { name, description: `${name} description`, inputSchema: { type: "object" }, tier };
}

const catalog: PlannerToolDescriptor[] = [
  tool("nova.ops.overview"),
  tool("llamactl.infra.uninstall", "mutation-dry-run-safe"),
  tool("other.tool"),
  tool("llamactl.node.wipe", "mutation-destructive"),
  tool("llamactl.catalog.list"),
];

function recording(
  result: PlannerExecutorResult,
  name = "rec",
): { calls: PlannerExecutorInput[]; executor: PlannerExecutor } {
  const calls: PlannerExecutorInput[] = [];
  const executor: PlannerExecutor = {
    name,
    generate(input) {
      calls.push(input);
      return Promise.resolve(result);
    },
  };
  return { calls, executor };
}

function step(toolName: string): {
  tool: string;
  args: Record<string, unknown>;
  annotation: string;
} {
  return { tool: toolName, args: {}, annotation: `call ${toolName}` };
}

describe("runPlanner — what the executor receives", () => {
  test("the executor sees the allowlist-filtered catalog in input order and the prompt built from it", async () => {
    const { calls, executor } = recording({
      ok: true,
      rawPlan: { steps: [step("nova.ops.overview")], reasoning: "r" },
    });
    await runPlanner({
      goal: "  inspect the fleet  ",
      context: "  two nodes  ",
      tools: catalog,
      executor,
    });
    expect(calls).toHaveLength(1);
    const input = calls[0]!;
    expect(input.tools.map((t) => t.name)).toEqual(["nova.ops.overview", "llamactl.catalog.list"]);
    const expected = buildPlannerPrompt({
      tools: input.tools,
      context: "  two nodes  ",
      goal: "inspect the fleet",
    });
    expect(input.systemMessage).toBe(expected.systemMessage);
    expect(input.userMessage).toBe(expected.userMessage);
    expect(input.submitPlanFunction).toEqual(expected.submitPlanFunction);
    expect(input.systemMessage).not.toContain("other.tool");
    expect(input.userMessage).toContain("two nodes");
  });

  test("an explicit allowlist replaces DEFAULT_ALLOWLIST rather than adding to it", async () => {
    const allowlist: AllowlistConfig = { allow: ["other.*"], deny: [] };
    const { calls, executor } = recording({
      ok: true,
      rawPlan: { steps: [step("other.tool")], reasoning: "r" },
    });
    const result = await runPlanner({
      goal: "g",
      context: "",
      tools: catalog,
      allowlist,
      executor,
    });
    expect(calls[0]!.tools.map((t) => t.name)).toEqual(["other.tool"]);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.toolsAvailable).toEqual(["other.tool"]);
  });

  test("an allowlist with allowDestructive exposes a destructive tool the default hides", async () => {
    const { calls, executor } = recording({
      ok: true,
      rawPlan: { steps: [step("llamactl.node.wipe")], reasoning: "r" },
    });
    const result = await runPlanner({
      goal: "g",
      context: "",
      tools: catalog,
      allowlist: { allow: ["llamactl.node.*"], deny: [], allowDestructive: true },
      executor,
    });
    expect(calls[0]!.tools.map((t) => t.name)).toEqual(["llamactl.node.wipe"]);
    expect(result.ok).toBe(true);
  });
});

describe("runPlanner — result shapes", () => {
  test("ok returns the schema-parsed plan with defaults applied and unknown keys stripped", async () => {
    const rawPlan = {
      steps: [{ tool: "nova.ops.overview", annotation: "look", extra: 1 }],
      reasoning: "r",
      extraTop: true,
    };
    const { executor } = recording({ ok: true, rawPlan }, "named");
    const result = await runPlanner({ goal: "g", context: "", tools: catalog, executor });
    expect(result).toEqual({
      ok: true,
      plan: {
        steps: [{ tool: "nova.ops.overview", args: {}, annotation: "look" }],
        reasoning: "r",
        requiresConfirmation: true,
      },
      executor: "named",
      toolsAvailable: ["nova.ops.overview", "llamactl.catalog.list"],
    });
  });

  test("executor-failed joins the executor reason and message and carries no rawPlan", async () => {
    const { executor } = recording(
      { ok: false, reason: "parse-failed", message: "bad json" },
      "flaky",
    );
    const result = await runPlanner({ goal: "g", context: "", tools: catalog, executor });
    expect(result).toEqual({
      ok: false,
      reason: "executor-failed",
      message: "parse-failed: bad json",
      executor: "flaky",
    });
  });

  test("plan-shape-invalid lists every issue as dotted path and message joined by '; '", async () => {
    const rawPlan = { steps: [{ tool: "", annotation: "a" }, { tool: "x" }], reasoning: "" };
    const { executor } = recording({ ok: true, rawPlan });
    const result = await runPlanner({ goal: "g", context: "", tools: catalog, executor });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("plan-shape-invalid");
    expect(result.rawPlan).toBe(rawPlan);
    const parts = result.message.split("; ");
    expect(parts.map((p) => p.slice(0, p.indexOf(": ")))).toEqual([
      "steps.0.tool",
      "steps.1.annotation",
      "reasoning",
    ]);
    for (const p of parts) expect(p.slice(p.indexOf(": ") + 2).length).toBeGreaterThan(0);
  });

  test("a non-object raw plan reports its issue with an empty path", async () => {
    const { executor } = recording({ ok: true, rawPlan: "nope" });
    const result = await runPlanner({ goal: "g", context: "", tools: catalog, executor });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("plan-shape-invalid");
    expect(result.message.startsWith(": ")).toBe(true);
    expect(result.rawPlan).toBe("nope");
  });

  test("disallowed-tool lists each offending tool once in first-seen order and keeps the raw plan", async () => {
    const rawPlan = {
      steps: [
        step("b.tool"),
        step("nova.ops.overview"),
        step("a.tool"),
        step("b.tool"),
        step("other.tool"),
      ],
      reasoning: "r",
    };
    const { executor } = recording({ ok: true, rawPlan }, "x");
    const result = await runPlanner({ goal: "g", context: "", tools: catalog, executor });
    expect(result).toEqual({
      ok: false,
      reason: "disallowed-tool",
      message:
        "plan references tool(s) outside the allowlisted catalog: b.tool, a.tool, other.tool",
      executor: "x",
      rawPlan,
      disallowedTools: ["b.tool", "a.tool", "other.tool"],
    });
    if (result.ok) return;
    expect(result.rawPlan).toBe(rawPlan);
  });
});

describe("runPlanner — trace passthrough", () => {
  const trace = { model: "m", tokens: 3 };
  const cases: { name: string; result: PlannerExecutorResult; reason?: string }[] = [
    {
      name: "ok",
      result: { ok: true, rawPlan: { steps: [step("nova.ops.overview")], reasoning: "r" } },
    },
    {
      name: "executor-failed",
      result: { ok: false, reason: "model-error", message: "m" },
      reason: "executor-failed",
    },
    { name: "plan-shape-invalid", result: { ok: true, rawPlan: {} }, reason: "plan-shape-invalid" },
    {
      name: "disallowed-tool",
      result: { ok: true, rawPlan: { steps: [step("zzz")], reasoning: "r" } },
      reason: "disallowed-tool",
    },
  ];

  for (const c of cases) {
    test(`${c.name} carries the executor trace when one is returned`, async () => {
      const { executor } = recording({ ...c.result, trace });
      const result = await runPlanner({ goal: "g", context: "", tools: catalog, executor });
      expect(result.ok).toBe(c.reason === undefined);
      if (!result.ok) expect(result.reason).toBe(c.reason as typeof result.reason);
      expect(result.trace).toEqual(trace);
    });

    test(`${c.name} omits the trace key when the executor returns none`, async () => {
      const { executor } = recording(c.result);
      const result = await runPlanner({ goal: "g", context: "", tools: catalog, executor });
      expect(Object.hasOwn(result, "trace")).toBe(false);
    });
  }

  test("empty-goal never carries a trace or an executor name", async () => {
    const { calls, executor } = recording({ ok: true, rawPlan: {}, trace });
    const result = await runPlanner({ goal: "\n\t ", context: "", tools: catalog, executor });
    expect(result).toEqual({
      ok: false,
      reason: "empty-goal",
      message: "operator goal must be a non-empty string",
    });
    expect(calls).toHaveLength(0);
  });
});

describe("stubPlannerExecutor", () => {
  function input(tools: PlannerToolDescriptor[]): PlannerExecutorInput {
    return {
      systemMessage: "s",
      userMessage: "u",
      submitPlanFunction: { name: "submit_plan", description: "d", parameters: {} },
      tools,
    };
  }

  const rows: { tools: PlannerToolDescriptor[]; first: string; suffix: string }[] = [
    { tools: [], first: "nova.ops.overview", suffix: "(0 tools in the allowlist)" },
    { tools: [tool("a.one")], first: "a.one", suffix: "(1 tool in the allowlist)" },
    { tools: [tool("b.one"), tool("b.two")], first: "b.one", suffix: "(2 tools in the allowlist)" },
  ];

  for (const row of rows) {
    test(`with ${String(row.tools.length)} tool(s) it plans one call to ${row.first}`, async () => {
      const res = await stubPlannerExecutor.generate(input(row.tools));
      expect(res.ok).toBe(true);
      if (!res.ok) return;
      const plan = res.rawPlan as {
        steps: { tool: string; args: unknown; annotation: string }[];
        reasoning: string;
        requiresConfirmation: boolean;
      };
      expect(plan.steps).toHaveLength(1);
      expect(plan.steps[0]!.tool).toBe(row.first);
      expect(plan.steps[0]!.args).toEqual({});
      expect(plan.requiresConfirmation).toBe(false);
      expect(plan.reasoning).toStartWith(
        `stub planner acknowledging goal; returning a single ${row.first} call. `,
      );
      expect(plan.reasoning).toEndWith(row.suffix);
      expect(res.trace).toEqual({ executor: "stub", toolCount: row.tools.length });
    });
  }
});

let auditDir = "";
let runtimeDir = "";
const originalEnv = { ...process.env };

function resetEnv(extra: Record<string, string>): void {
  for (const k of Object.keys(process.env)) Reflect.deleteProperty(process.env, k);
  Object.assign(process.env, originalEnv, extra);
}

function auditLines(): Record<string, unknown>[] {
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- test-owned tempdir from mkdtempSync in beforeEach; read-only existence probe
  if (!existsSync(auditDir)) return [];
  const out: Record<string, unknown>[] = [];
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- same test-owned tempdir; read-only directory listing
  for (const f of readdirSync(auditDir).filter((name) => name.startsWith("nova-"))) {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- audit file under the test-owned tempdir; read-only load
    for (const line of readFileSync(join(auditDir, f), "utf8").trim().split("\n")) {
      if (line) out.push(JSON.parse(line) as Record<string, unknown>);
    }
  }
  return out;
}

async function callPlan(
  serverOpts: Parameters<typeof buildNovaMcpServer>[0],
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const server = buildNovaMcpServer(serverOpts);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "test-client", version: "0.0.0" });
  await client.connect(clientTransport);
  const result = await client.callTool({ name: "nova.operator.plan", arguments: args });
  await client.close();
  const content = (result as { content?: { text?: string }[] }).content ?? [];
  return JSON.parse(content[0]?.text ?? "null") as Record<string, unknown>;
}

describe("nova.operator.plan — envelope and audit", () => {
  beforeEach(() => {
    runtimeDir = mkdtempSync(join(tmpdir(), "nova-plan-comp-rt-"));
    auditDir = mkdtempSync(join(tmpdir(), "nova-plan-comp-audit-"));
    resetEnv({ DEV_STORAGE: runtimeDir, LLAMACTL_MCP_AUDIT_DIR: auditDir });
  });
  afterEach(() => {
    resetEnv({});
    rmSync(runtimeDir, { recursive: true, force: true });
    rmSync(auditDir, { recursive: true, force: true });
  });

  test("ok envelope carries exactly ok, executor, toolsAvailable and plan, never the trace", async () => {
    const { executor } = recording(
      {
        ok: true,
        rawPlan: { steps: [step("nova.ops.overview")], reasoning: "r" },
        trace: { t: 1 },
      },
      "e",
    );
    const body = await callPlan(
      { plannerTools: catalog, plannerExecutor: executor },
      { goal: "g", context: "ctx" },
    );
    expect(body).toEqual({
      ok: true,
      executor: "e",
      toolsAvailable: ["nova.ops.overview", "llamactl.catalog.list"],
      plan: {
        steps: [{ tool: "nova.ops.overview", args: {}, annotation: "call nova.ops.overview" }],
        reasoning: "r",
        requiresConfirmation: true,
      },
    });
  });

  test("a failure envelope drops disallowedTools and trace and keeps the raw plan", async () => {
    const rawPlan = { steps: [step("zzz")], reasoning: "r" };
    const { executor } = recording({ ok: true, rawPlan, trace: { t: 1 } }, "e");
    const body = await callPlan(
      { plannerTools: catalog, plannerExecutor: executor },
      { goal: "g" },
    );
    expect(body).toEqual({
      ok: false,
      reason: "disallowed-tool",
      message: "plan references tool(s) outside the allowlisted catalog: zzz",
      executor: "e",
      rawPlan,
    });
  });

  test("executor-failed reports a null rawPlan in the envelope", async () => {
    const { executor } = recording({ ok: false, reason: "no-tool-call", message: "text" }, "e");
    const body = await callPlan({ plannerExecutor: executor }, { goal: "g" });
    expect(body).toEqual({
      ok: false,
      reason: "executor-failed",
      message: "no-tool-call: text",
      executor: "e",
      rawPlan: null,
    });
  });

  test("empty-goal reports null executor and rawPlan in the envelope and the audit", async () => {
    const body = await callPlan({}, { goal: "   ", context: "abc" });
    expect(body).toEqual({
      ok: false,
      reason: "empty-goal",
      message: "operator goal must be a non-empty string",
      executor: null,
      rawPlan: null,
    });
    const audits = auditLines().filter((a) => a["tool"] === "nova.operator.plan");
    expect(audits).toHaveLength(1);
    expect(audits[0]!["input"]).toEqual({ goal: "   ", contextLen: 3 });
    expect(audits[0]!["result"]).toEqual({
      outcome: "failed",
      reason: "empty-goal",
      executor: null,
    });
  });

  test("the audit input records the untrimmed goal and a context length of 0 when context is omitted", async () => {
    const { executor } = recording(
      { ok: true, rawPlan: { steps: [step("nova.ops.overview")], reasoning: "r" } },
      "e",
    );
    await callPlan({ plannerTools: catalog, plannerExecutor: executor }, { goal: " g " });
    const audits = auditLines().filter((a) => a["tool"] === "nova.operator.plan");
    expect(audits).toHaveLength(1);
    expect(audits[0]!["server"]).toBe("nova");
    expect(audits[0]!["input"]).toEqual({ goal: " g ", contextLen: 0 });
    expect(audits[0]!["result"]).toEqual({ outcome: "ok", executor: "e", stepCount: 1 });
  });

  test("the context argument reaches the executor's user message", async () => {
    const { calls, executor } = recording({ ok: false, reason: "model-error", message: "m" });
    await callPlan({ plannerExecutor: executor }, { goal: "g", context: "node-a healthy" });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.userMessage).toContain("node-a healthy");
  });

  test("the plannerAllowlist server option is forwarded to runPlanner", async () => {
    const { calls, executor } = recording({
      ok: true,
      rawPlan: { steps: [step("other.tool")], reasoning: "r" },
    });
    const body = await callPlan(
      {
        plannerTools: catalog,
        plannerExecutor: executor,
        plannerAllowlist: { allow: ["other.tool"], deny: [] },
      },
      { goal: "g" },
    );
    expect(calls[0]!.tools.map((t) => t.name)).toEqual(["other.tool"]);
    expect(body["ok"]).toBe(true);
    expect(body["toolsAvailable"]).toEqual(["other.tool"]);
  });
});
