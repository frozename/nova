import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { defaultUsageDir, usageProviderSlug } from "./usage.js";

/**
 * Batch reader for the JSONL usage sink written by `appendUsage()`.
 *
 * Scans `<dir>/*.jsonl`, parses each line as JSON, and returns the
 * records that fall inside an optional time window. Malformed lines
 * are dropped silently — torn writes at the tail of a file can't
 * corrupt the rest of the dataset, and a single bad line should
 * never kill the whole aggregation.
 *
 * Consumers:
 *   - `nova.ops.cost.snapshot` aggregates by provider/model.
 *   - `sirius.usage.recent` returns the raw slice (later slice).
 *   - `llamactl usage reprice` will replay these records joined
 *     against an updated pricing YAML (N.3.4).
 */

export interface UsageReadOptions {
  /** Override usage dir; defaults to `defaultUsageDir()`. */
  dir?: string;
  /** Inclusive lower bound on record ts (ISO). A value `Date.parse`
   *  cannot read throws a `RangeError`; an empty string means no bound. */
  since?: string;
  /** Exclusive upper bound on record ts (ISO). A value `Date.parse`
   *  cannot read throws a `RangeError`; an empty string means no bound. */
  until?: string;
  /** Restrict to a single provider: only files named with
   *  `usageProviderSlug(provider)` are read (speeds up large usage
   *  directories), and records whose own string `provider` field
   *  differs are dropped, since distinct providers can share a slug. */
  provider?: string;
}

export interface UsageReadResult {
  records: Record<string, unknown>[];
  /** Files that were read. Useful for surfacing "we scanned N files"
   *  in the snapshot output. */
  filesScanned: string[];
  /** Count of lines that failed JSON.parse — diagnostic only, not
   *  an error. */
  malformedLines: number;
}

interface ParsedFilename {
  provider: string;
  date: string;
  dayStartMs: number;
}

function parseFilename(name: string): ParsedFilename | null {
  // `<provider>-YYYY-MM-DD.jsonl` — provider may contain letters /
  // digits / dot / underscore / hyphen. Match greedily on the
  // trailing date so providers with hyphens (e.g. `openai-compat`)
  // still split cleanly.
  const m = /^(.+)-(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(name);
  const provider = m?.[1];
  const date = m?.[2];
  if (provider === undefined || date === undefined) return null;
  // Date.parse gives NaN for an out-of-range month (2026-99-99) but rolls an
  // out-of-range day over (2026-02-30 becomes 03-02), so only a date that
  // round-trips names a real day the window check can trust.
  const dayStartMs = Date.parse(`${date}T00:00:00Z`);
  if (Number.isNaN(dayStartMs) || new Date(dayStartMs).toISOString().slice(0, 10) !== date) {
    return null;
  }
  return { provider, date, dayStartMs };
}

interface TimeWindow {
  sinceMs: number;
  untilMs: number;
}

/**
 * Decide whether a file can be skipped without reading it: wrong
 * extension, non-conforming filename (including an impossible date),
 * provider mismatch, or a day that falls entirely outside the
 * requested window. Returns the parsed filename when the file should
 * be read, else `null`.
 */
function shouldReadFile(
  name: string,
  opts: UsageReadOptions,
  window: TimeWindow,
): ParsedFilename | null {
  if (!name.endsWith(".jsonl")) return null;
  const parsed = parseFilename(name);
  if (!parsed) return null;
  if (opts.provider && parsed.provider !== usageProviderSlug(opts.provider)) return null;
  // Skip files whose date is strictly before `since`'s day or
  // strictly after `until`'s day. Cheap pre-filter — saves reading
  // entire files that can't contain matching records.
  const dayEndMs = parsed.dayStartMs + 86400_000;
  if (dayEndMs <= window.sinceMs) return null;
  if (parsed.dayStartMs >= window.untilMs) return null;
  return parsed;
}

/** An absent or empty bound is open; any other value must parse. */
function parseBound(option: "since" | "until", value: string | undefined, open: number): number {
  if (!value) return open;
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) {
    throw new RangeError(`readUsage: ${option} is not a parseable date: ${JSON.stringify(value)}`);
  }
  return ms;
}

/** True when a record's `ts` (if any) falls inside [since, until). */
function inWindow(rec: Record<string, unknown>, window: TimeWindow): boolean {
  const ts = rec["ts"];
  if (typeof ts !== "string") return true;
  const ms = Date.parse(ts);
  if (Number.isNaN(ms)) return true;
  return ms >= window.sinceMs && ms < window.untilMs;
}

/**
 * False only when a provider filter is set and the record's own string
 * `provider` differs from it. Records without a string `provider` are kept.
 */
function matchesProvider(rec: Record<string, unknown>, provider: string | undefined): boolean {
  if (!provider) return true;
  const own = rec["provider"];
  return typeof own !== "string" || own === provider;
}

/** Parse one file's body line-by-line into `result`, counting torn writes. */
function collectFromBody(
  body: string,
  window: TimeWindow,
  provider: string | undefined,
  result: UsageReadResult,
): void {
  for (const line of body.split("\n")) {
    if (!line) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      result.malformedLines++;
      continue;
    }
    // A torn or non-record line (array / scalar / null) is malformed for our
    // purposes — validate the shape rather than casting JSON.parse's `any`.
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      result.malformedLines++;
      continue;
    }
    const rec = parsed as Record<string, unknown>;
    if (inWindow(rec, window) && matchesProvider(rec, provider)) result.records.push(rec);
  }
}

export function readUsage(opts: UsageReadOptions = {}): UsageReadResult {
  const window: TimeWindow = {
    sinceMs: parseBound("since", opts.since, -Infinity),
    untilMs: parseBound("until", opts.until, Infinity),
  };
  const dir = opts.dir ?? defaultUsageDir();
  const result: UsageReadResult = { records: [], filesScanned: [], malformedLines: 0 };
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- usage dir is an internal path (defaultUsageDir or test-injected), not user request input.
  if (!existsSync(dir)) return result;
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- same internal usage dir as the existsSync above.
  for (const name of readdirSync(dir).sort()) {
    if (!shouldReadFile(name, opts, window)) continue;
    const path = join(dir, name);
    result.filesScanned.push(path);
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- path is join(internal usage dir, name) where name came from readdirSync of that dir; not attacker-controlled.
    const body = readFileSync(path, "utf8");
    collectFromBody(body, window, opts.provider, result);
  }
  return result;
}
