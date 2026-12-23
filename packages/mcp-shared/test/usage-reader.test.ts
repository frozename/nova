import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { readUsage } from "../src/usage-reader.js";
import { appendUsage } from "../src/usage.js";

let dir = "";

function write(name: string, lines: (Record<string, unknown> | string)[]): void {
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- writes into the test's own mkdtempSync temp dir; name is a test literal.
  writeFileSync(
    join(dir, name),
    lines.map((l) => (typeof l === "string" ? l : JSON.stringify(l))).join("\n") + "\n",
  );
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "nova-usage-read-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("readUsage", () => {
  test("returns empty result when the dir does not exist", () => {
    const res = readUsage({ dir: join(dir, "does-not-exist") });
    expect(res.records).toEqual([]);
    expect(res.filesScanned).toEqual([]);
    expect(res.malformedLines).toBe(0);
  });

  test("aggregates records across multiple files sorted by filename", () => {
    write("openai-2026-04-17.jsonl", [
      { ts: "2026-04-17T10:00:00Z", provider: "openai", model: "gpt-4o-mini", total_tokens: 10 },
      { ts: "2026-04-17T11:00:00Z", provider: "openai", model: "gpt-4o", total_tokens: 20 },
    ]);
    write("anthropic-2026-04-17.jsonl", [
      { ts: "2026-04-17T12:00:00Z", provider: "anthropic", model: "claude-opus", total_tokens: 30 },
    ]);
    const res = readUsage({ dir });
    expect(res.records).toHaveLength(3);
    expect(res.filesScanned).toHaveLength(2);
    // Alphabetical file order: anthropic before openai.
    expect(res.filesScanned[0]).toContain("anthropic-");
  });

  test("time window excludes records outside [since, until)", () => {
    write("openai-2026-04-17.jsonl", [
      { ts: "2026-04-17T08:00:00Z", provider: "openai", model: "m", total_tokens: 1 },
      { ts: "2026-04-17T12:00:00Z", provider: "openai", model: "m", total_tokens: 2 },
      { ts: "2026-04-17T16:00:00Z", provider: "openai", model: "m", total_tokens: 3 },
    ]);
    const res = readUsage({
      dir,
      since: "2026-04-17T10:00:00Z",
      until: "2026-04-17T14:00:00Z",
    });
    expect(res.records.map((r) => r["total_tokens"])).toEqual([2]);
  });

  test("provider filter skips files with non-matching prefix", () => {
    write("openai-2026-04-17.jsonl", [{ provider: "openai", model: "m", total_tokens: 1 }]);
    write("anthropic-2026-04-17.jsonl", [{ provider: "anthropic", model: "m", total_tokens: 2 }]);
    const res = readUsage({ dir, provider: "openai" });
    expect(res.filesScanned).toHaveLength(1);
    expect(res.filesScanned[0]).toContain("openai-");
    expect(res.records).toHaveLength(1);
  });

  test("day-boundary pre-filter skips files entirely outside the window", () => {
    write("openai-2026-04-15.jsonl", [
      { ts: "2026-04-15T10:00:00Z", provider: "openai", model: "m" },
    ]);
    write("openai-2026-04-17.jsonl", [
      { ts: "2026-04-17T10:00:00Z", provider: "openai", model: "m" },
    ]);
    const res = readUsage({
      dir,
      since: "2026-04-17T00:00:00Z",
      until: "2026-04-18T00:00:00Z",
    });
    expect(res.filesScanned).toHaveLength(1);
    expect(res.records).toHaveLength(1);
  });

  test("malformed JSON lines are dropped silently + counted", () => {
    write("openai-2026-04-17.jsonl", [
      { provider: "openai", model: "m", total_tokens: 1 },
      "{not json",
      { provider: "openai", model: "m", total_tokens: 2 },
      "",
      "broken }",
    ]);
    const res = readUsage({ dir });
    expect(res.records).toHaveLength(2);
    expect(res.malformedLines).toBe(2);
  });

  test("non-.jsonl files and non-conforming filenames are skipped", () => {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- writes into the test's own temp dir.
    writeFileSync(join(dir, "README.md"), "hello");
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- writes into the test's own temp dir.
    writeFileSync(join(dir, "openai.jsonl"), "{}"); // no date suffix
    write("openai-2026-04-17.jsonl", [{ provider: "openai", model: "m" }]);
    const res = readUsage({ dir });
    expect(res.filesScanned).toHaveLength(1);
  });
});

describe("readUsage window bounds", () => {
  test("a since that does not parse is rejected with a RangeError naming it", () => {
    write("openai-2026-04-17.jsonl", [{ ts: "2026-04-17T10:00:00Z", n: 1 }]);
    expect(() => readUsage({ dir, since: "yesterday" })).toThrow(RangeError);
    expect(() => readUsage({ dir, since: "yesterday" })).toThrow(
      'readUsage: since is not a parseable date: "yesterday"',
    );
  });

  test("an until that does not parse is rejected with a RangeError naming it", () => {
    write("openai-2026-04-17.jsonl", [{ ts: "2026-04-17T10:00:00Z", n: 1 }]);
    expect(() => readUsage({ dir, until: "tomorrow" })).toThrow(RangeError);
    expect(() => readUsage({ dir, until: "tomorrow" })).toThrow(
      'readUsage: until is not a parseable date: "tomorrow"',
    );
  });

  test("an unparseable bound is rejected even when the usage dir does not exist", () => {
    expect(() => readUsage({ dir: join(dir, "does-not-exist"), since: "soon" })).toThrow(
      RangeError,
    );
  });

  test("an empty since or until still means no bound on that side", () => {
    write("openai-2026-04-17.jsonl", [{ ts: "2026-04-17T10:00:00Z", n: 1 }]);
    expect(readUsage({ dir, since: "", until: "" }).records.map((r) => r["n"])).toEqual([1]);
  });
});

describe("readUsage file-name dates", () => {
  test("a file name with an impossible date is skipped, with or without a window", () => {
    write("openai-2026-99-99.jsonl", [{ n: 99 }]);
    write("openai-2026-02-30.jsonl", [{ n: 30 }]);
    write("openai-2026-02-29.jsonl", [{ n: 29 }]);
    write("openai-2026-04-17.jsonl", [{ n: 17 }]);
    const unbounded = readUsage({ dir });
    expect(unbounded.filesScanned).toEqual([join(dir, "openai-2026-04-17.jsonl")]);
    expect(unbounded.records.map((r) => r["n"])).toEqual([17]);
    // Date.parse rolls 2026-02-29 and 2026-02-30 over into this window.
    const windowed = readUsage({
      dir,
      since: "2026-03-01T00:00:00Z",
      until: "2026-03-03T00:00:00Z",
    });
    expect(windowed.filesScanned).toEqual([]);
    expect(windowed.records).toEqual([]);
  });

  test("a real leap day is still read", () => {
    write("openai-2028-02-29.jsonl", [{ n: 29 }]);
    const res = readUsage({ dir, since: "2028-02-29T00:00:00Z", until: "2028-03-01T00:00:00Z" });
    expect(res.filesScanned).toEqual([join(dir, "openai-2028-02-29.jsonl")]);
    expect(res.records.map((r) => r["n"])).toEqual([29]);
  });
});

describe("readUsage provider filter with sanitized provider names (#36)", () => {
  const fixedNow = (): Date => new Date("2026-04-17T10:00:00Z");

  test("a provider that appendUsage had to sanitize round-trips through the filter", () => {
    appendUsage({
      dir,
      now: fixedNow,
      record: { provider: "openrouter:free", model: "m", total_tokens: 1 },
    });
    const res = readUsage({ dir, provider: "openrouter:free" });
    expect(res.filesScanned).toEqual([join(dir, "openrouter_free-2026-04-17.jsonl")]);
    expect(res.records.map((r) => r["provider"])).toEqual(["openrouter:free"]);
  });

  test("providers that share a slug do not leak into each other's filter", () => {
    appendUsage({ dir, now: fixedNow, record: { provider: "a/b", model: "m", total_tokens: 1 } });
    appendUsage({ dir, now: fixedNow, record: { provider: "a_b", model: "m", total_tokens: 2 } });
    const underscore = readUsage({ dir, provider: "a_b" });
    expect(underscore.records.map((r) => r["provider"])).toEqual(["a_b"]);
    const slash = readUsage({ dir, provider: "a/b" });
    expect(slash.records.map((r) => r["provider"])).toEqual(["a/b"]);
  });

  test("the record-level filter drops other providers and keeps provider-less records", () => {
    write("openai-2026-04-17.jsonl", [
      { provider: "openai", total_tokens: 1 },
      { total_tokens: 2 },
      { provider: 7, total_tokens: 3 },
      { provider: "anthropic", total_tokens: 4 },
    ]);
    const res = readUsage({ dir, provider: "openai" });
    expect(res.records.map((r) => r["total_tokens"])).toEqual([1, 2, 3]);
  });
});

describe("readUsage line shape and window edges", () => {
  test("JSON lines that parse to a non-object are counted as malformed and dropped", () => {
    write("openai-2026-04-17.jsonl", [
      "[1,2]",
      "42",
      '"text"',
      "null",
      "true",
      { provider: "openai", total_tokens: 1 },
    ]);
    const res = readUsage({ dir });
    expect(res.records).toEqual([{ provider: "openai", total_tokens: 1 }]);
    expect(res.malformedLines).toBe(5);
  });

  test("a record without a string ts, or with an unparseable ts, is kept whatever the window", () => {
    write("openai-2026-04-17.jsonl", [
      { ts: "2026-04-17T12:00:00Z", n: 1 },
      { n: 2 },
      { ts: 1_776_420_000_000, n: 3 },
      { ts: "not a date", n: 4 },
    ]);
    const res = readUsage({
      dir,
      since: "2026-04-17T13:00:00Z",
      until: "2026-04-17T14:00:00Z",
    });
    expect(res.records.map((r) => r["n"])).toEqual([2, 3, 4]);
  });

  test("since is inclusive and until is exclusive at the exact millisecond", () => {
    write("openai-2026-04-17.jsonl", [
      { ts: "2026-04-17T09:59:59.999Z", n: 1 },
      { ts: "2026-04-17T10:00:00.000Z", n: 2 },
      { ts: "2026-04-17T11:59:59.999Z", n: 3 },
      { ts: "2026-04-17T12:00:00.000Z", n: 4 },
    ]);
    const res = readUsage({
      dir,
      since: "2026-04-17T10:00:00.000Z",
      until: "2026-04-17T12:00:00.000Z",
    });
    expect(res.records.map((r) => r["n"])).toEqual([2, 3]);
  });

  test("the day pre-filter skips the day ending at since and the day starting at until", () => {
    write("openai-2026-04-16.jsonl", [{ n: 16 }]);
    write("openai-2026-04-17.jsonl", [{ n: 17 }]);
    write("openai-2026-04-18.jsonl", [{ n: 18 }]);
    const res = readUsage({
      dir,
      since: "2026-04-17T00:00:00Z",
      until: "2026-04-18T00:00:00Z",
    });
    expect(res.filesScanned).toEqual([join(dir, "openai-2026-04-17.jsonl")]);
    expect(res.records.map((r) => r["n"])).toEqual([17]);
  });

  test("a day that only partly overlaps the window is still read", () => {
    write("openai-2026-04-17.jsonl", [{ n: 17 }]);
    const res = readUsage({
      dir,
      since: "2026-04-17T23:59:59.999Z",
      until: "2026-04-18T00:00:00Z",
    });
    expect(res.filesScanned).toEqual([join(dir, "openai-2026-04-17.jsonl")]);
  });

  test("a hyphenated provider is split from the trailing date, so a shorter prefix does not match it", () => {
    write("openai-compat-2026-04-17.jsonl", [{ provider: "openai-compat", n: 1 }]);
    write("openai-2026-04-17.jsonl", [{ provider: "openai", n: 2 }]);
    const compat = readUsage({ dir, provider: "openai-compat" });
    expect(compat.filesScanned).toEqual([join(dir, "openai-compat-2026-04-17.jsonl")]);
    expect(compat.records.map((r) => r["n"])).toEqual([1]);
    const plain = readUsage({ dir, provider: "openai" });
    expect(plain.filesScanned).toEqual([join(dir, "openai-2026-04-17.jsonl")]);
    expect(plain.records.map((r) => r["n"])).toEqual([2]);
  });

  test("records come back in file-name order, then line order within a file", () => {
    write("zeta-2026-04-17.jsonl", [{ n: 3 }]);
    write("alpha-2026-04-18.jsonl", [{ n: 2 }]);
    write("alpha-2026-04-17.jsonl", [{ n: 0 }, { n: 1 }]);
    const res = readUsage({ dir });
    expect(res.records.map((r) => r["n"])).toEqual([0, 1, 2, 3]);
  });
});
