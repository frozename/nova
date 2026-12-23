import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

import {
  computeCost,
  defaultPricingDir,
  estimateCostUsd,
  findModelPricing,
  loadPricing,
} from "../src/pricing.js";

let dir = "";

function writeFile(name: string, body: string): void {
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- writes into the test's own mkdtempSync temp dir; name is a test literal.
  writeFileSync(join(dir, name), body);
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "nova-pricing-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("loadPricing", () => {
  test("returns empty result when dir does not exist", () => {
    const { catalog, filesLoaded, malformedFiles } = loadPricing({
      dir: join(dir, "nope"),
    });
    expect(catalog.size).toBe(0);
    expect(filesLoaded).toEqual([]);
    expect(malformedFiles).toEqual([]);
  });

  test("loads validated YAML files into the catalog keyed by provider", () => {
    writeFile(
      "openai.yaml",
      `provider: openai
models:
  gpt-4o-mini:
    prompt_per_1k_tokens_usd: 0.00015
    completion_per_1k_tokens_usd: 0.0006
  gpt-4o:
    prompt_per_1k_tokens_usd: 0.0025
    completion_per_1k_tokens_usd: 0.010
`,
    );
    writeFile(
      "anthropic.yml",
      `provider: anthropic
models:
  claude-opus:
    prompt_per_1k_tokens_usd: 0.015
    completion_per_1k_tokens_usd: 0.075
`,
    );
    const { catalog, filesLoaded } = loadPricing({ dir });
    expect(catalog.size).toBe(2);
    expect(catalog.get("openai")!.models["gpt-4o"]!.prompt_per_1k_tokens_usd).toBe(0.0025);
    expect(catalog.get("anthropic")!.models["claude-opus"]!.completion_per_1k_tokens_usd).toBe(
      0.075,
    );
    expect(filesLoaded).toHaveLength(2);
  });

  test("skips malformed YAML files (counted, not thrown)", () => {
    writeFile(
      "openai.yaml",
      "provider: openai\nmodels:\n  gpt-4o-mini:\n    prompt_per_1k_tokens_usd: 0.00015\n    completion_per_1k_tokens_usd: 0.0006\n",
    );
    writeFile("broken.yaml", "provider: [\n  not: yaml\n");
    writeFile("missing-fields.yaml", "provider: together\nmodels: {}\n");
    const { catalog, malformedFiles, filesLoaded } = loadPricing({ dir });
    // openai and together load (together has an empty models map — valid).
    expect(catalog.has("openai")).toBe(true);
    expect(catalog.has("together")).toBe(true);
    expect(filesLoaded).toHaveLength(2);
    expect(malformedFiles).toHaveLength(1);
    expect(malformedFiles[0]!.path).toContain("broken.yaml");
  });

  test("ignores non-YAML files", () => {
    writeFile("notes.md", "# pricing notes");
    writeFile("openai.yaml", "provider: openai\nmodels: {}\n");
    const { filesLoaded } = loadPricing({ dir });
    expect(filesLoaded).toHaveLength(1);
  });

  test("later file wins on duplicate provider slug", () => {
    writeFile(
      "a-openai.yaml",
      `provider: openai\nmodels:\n  x:\n    prompt_per_1k_tokens_usd: 1\n    completion_per_1k_tokens_usd: 1\n`,
    );
    writeFile(
      "b-openai.yaml",
      `provider: openai\nmodels:\n  x:\n    prompt_per_1k_tokens_usd: 9\n    completion_per_1k_tokens_usd: 9\n`,
    );
    const { catalog } = loadPricing({ dir });
    // readdir is sorted alphabetically, so b-openai.yaml loads last
    // and overwrites the a-openai entry.
    expect(catalog.get("openai")!.models["x"]!.prompt_per_1k_tokens_usd).toBe(9);
  });
});

describe("loadPricing malformed-file reporting", () => {
  test("a schema failure lists each issue as a dotted path and message, joined by '; '", () => {
    writeFile(
      "openai.yaml",
      "provider: openai\nmodels:\n  gpt-4o:\n    prompt_per_1k_tokens_usd: -1\n",
    );
    const { catalog, filesLoaded, malformedFiles } = loadPricing({ dir });
    expect(catalog.size).toBe(0);
    expect(filesLoaded).toEqual([]);
    expect(malformedFiles).toHaveLength(1);
    expect(malformedFiles[0]!.path).toBe(join(dir, "openai.yaml"));
    const issues = malformedFiles[0]!.message.split("; ");
    expect(issues.map((issue) => issue.slice(0, issue.indexOf(": ")))).toEqual([
      "models.gpt-4o.prompt_per_1k_tokens_usd",
      "models.gpt-4o.completion_per_1k_tokens_usd",
    ]);
    for (const issue of issues) {
      expect(issue.slice(issue.indexOf(": ") + 2).length).toBeGreaterThan(0);
    }
  });

  test("a YAML syntax error is reported with a 'YAML parse: ' prefix", () => {
    writeFile("broken.yaml", "provider: [\n  not: yaml\n");
    const { malformedFiles } = loadPricing({ dir });
    expect(malformedFiles).toHaveLength(1);
    expect(malformedFiles[0]!.path).toBe(join(dir, "broken.yaml"));
    expect(malformedFiles[0]!.message).toStartWith("YAML parse: ");
  });

  test("an entry that cannot be read is reported and the scan continues", () => {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- creates a directory inside the test's own mkdtempSync temp dir.
    mkdirSync(join(dir, "a-directory.yaml"));
    writeFile("openai.yaml", "provider: openai\nmodels: {}\n");
    const { catalog, filesLoaded, malformedFiles } = loadPricing({ dir });
    expect([...catalog.keys()]).toEqual(["openai"]);
    expect(filesLoaded).toEqual([join(dir, "openai.yaml")]);
    expect(malformedFiles).toHaveLength(1);
    expect(malformedFiles[0]!.path).toBe(join(dir, "a-directory.yaml"));
    expect(malformedFiles[0]!.message).toContain("EISDIR");
    expect(malformedFiles[0]!.message).not.toStartWith("YAML parse: ");
  });

  test("filesLoaded and malformedFiles hold full paths in file-name order", () => {
    writeFile("c.yaml", "provider: c\nmodels: {}\n");
    writeFile("a.yml", "provider: a\nmodels: {}\n");
    writeFile("d.yaml", "provider: [\n");
    writeFile("b.yaml", "models: {}\n");
    writeFile("e.json", "{}");
    const { filesLoaded, malformedFiles } = loadPricing({ dir });
    expect(filesLoaded).toEqual([join(dir, "a.yml"), join(dir, "c.yaml")]);
    expect(malformedFiles.map((m) => m.path)).toEqual([join(dir, "b.yaml"), join(dir, "d.yaml")]);
  });
});

describe("computeCost", () => {
  test("linear in both token streams", () => {
    const cost = computeCost(
      { prompt_per_1k_tokens_usd: 0.001, completion_per_1k_tokens_usd: 0.002 },
      1000,
      500,
    );
    // 1000/1000 * 0.001 + 500/1000 * 0.002 = 0.001 + 0.001 = 0.002
    expect(cost).toBeCloseTo(0.002, 10);
  });

  test("zero tokens = zero cost", () => {
    expect(
      computeCost({ prompt_per_1k_tokens_usd: 0.5, completion_per_1k_tokens_usd: 0.5 }, 0, 0),
    ).toBe(0);
  });

  test("zero completion rate (embedding case)", () => {
    const cost = computeCost(
      { prompt_per_1k_tokens_usd: 0.00002, completion_per_1k_tokens_usd: 0 },
      100_000,
      0,
    );
    expect(cost).toBeCloseTo(100 * 0.00002, 10);
  });
});

describe("estimateCostUsd", () => {
  test("returns undefined when provider missing", () => {
    const cost = estimateCostUsd(
      {
        provider: "openai",
        model: "gpt-4o",
        kind: "chat",
        prompt_tokens: 10,
        completion_tokens: 5,
      },
      new Map(),
    );
    expect(cost).toBeUndefined();
  });

  test("returns undefined when model missing from provider catalog", () => {
    writeFile(
      "openai.yaml",
      `provider: openai\nmodels:\n  gpt-4o:\n    prompt_per_1k_tokens_usd: 0.0025\n    completion_per_1k_tokens_usd: 0.010\n`,
    );
    const { catalog } = loadPricing({ dir });
    const cost = estimateCostUsd(
      {
        provider: "openai",
        model: "gpt-2-preview",
        kind: "chat",
        prompt_tokens: 10,
        completion_tokens: 5,
      },
      catalog,
    );
    expect(cost).toBeUndefined();
  });

  test("returns the joined cost when pricing is present", () => {
    writeFile(
      "openai.yaml",
      `provider: openai\nmodels:\n  gpt-4o:\n    prompt_per_1k_tokens_usd: 0.0025\n    completion_per_1k_tokens_usd: 0.010\n`,
    );
    const { catalog } = loadPricing({ dir });
    const cost = estimateCostUsd(
      {
        provider: "openai",
        model: "gpt-4o",
        kind: "chat",
        prompt_tokens: 2000,
        completion_tokens: 1000,
      },
      catalog,
    );
    // 2*0.0025 + 1*0.010 = 0.005 + 0.010 = 0.015
    expect(cost).toBeCloseTo(0.015, 10);
  });
});

describe("findModelPricing", () => {
  test("returns rate entry + parent provider when both exist", () => {
    writeFile(
      "openai.yaml",
      `provider: openai\nmodels:\n  gpt-4o:\n    prompt_per_1k_tokens_usd: 0.0025\n    completion_per_1k_tokens_usd: 0.010\n`,
    );
    const { catalog } = loadPricing({ dir });
    const found = findModelPricing("openai", "gpt-4o", catalog);
    expect(found).toBeDefined();
    expect(found!.provider.provider).toBe("openai");
    expect(found!.model.prompt_per_1k_tokens_usd).toBe(0.0025);
  });

  test("returns undefined when nothing matches", () => {
    expect(findModelPricing("openai", "x", new Map())).toBeUndefined();
  });
});

describe("defaultPricingDir", () => {
  const homeDefault = join(homedir(), ".llamactl", "pricing");

  test("LLAMACTL_PRICING_DIR wins over DEV_STORAGE", () => {
    expect(defaultPricingDir({ LLAMACTL_PRICING_DIR: "/explicit", DEV_STORAGE: "/dev" })).toBe(
      "/explicit",
    );
  });

  test("LLAMACTL_PRICING_DIR is trimmed", () => {
    expect(defaultPricingDir({ LLAMACTL_PRICING_DIR: "  /explicit  " })).toBe("/explicit");
  });

  test("a blank LLAMACTL_PRICING_DIR falls through to DEV_STORAGE/pricing", () => {
    expect(defaultPricingDir({ LLAMACTL_PRICING_DIR: "   ", DEV_STORAGE: "/dev" })).toBe(
      join("/dev", "pricing"),
    );
  });

  test("DEV_STORAGE is trimmed before pricing is appended", () => {
    expect(defaultPricingDir({ DEV_STORAGE: "  /dev  " })).toBe(join("/dev", "pricing"));
  });

  test("a blank or missing DEV_STORAGE falls back to ~/.llamactl/pricing", () => {
    expect(defaultPricingDir({ DEV_STORAGE: "   " })).toBe(homeDefault);
    expect(defaultPricingDir({})).toBe(homeDefault);
  });
});
