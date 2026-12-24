import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { cleanupDir, makeTmpDir } from "./helpers.ts";

/**
 * Pins the command-line entry of `scripts/release-check.ts`: the tag comes
 * from the first argument, else from $RELEASE_TAG; a refusal prints one
 * `release-check:` line per problem on stderr and exits 1 with nothing on
 * stdout; a pass prints one ok line on stdout and exits 0. The script reads
 * the manifest next to its own directory, so each test runs a copy of it
 * beside a manifest the test writes.
 */

const SCRIPT_SOURCE = join(dirname(import.meta.dir), "scripts", "release-check.ts");

let dir = "";

beforeEach(() => {
  dir = makeTmpDir("release-check");
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- The copy lives in the test's own temporary directory.
  mkdirSync(join(dir, "scripts"));
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- The source is fixed relative to this test file and the copy lives in the test's own temporary directory.
  writeFileSync(join(dir, "scripts", "release-check.ts"), readFileSync(SCRIPT_SOURCE, "utf8"));
});
afterEach(() => {
  cleanupDir(dir);
});

function writeManifest(manifest: Record<string, unknown>): void {
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- The manifest lives in the test's own temporary directory.
  writeFileSync(join(dir, "package.json"), JSON.stringify(manifest));
}

function runCheck(
  args: string[],
  releaseTag?: string,
): { exitCode: number; stdout: string; stderr: string } {
  const { RELEASE_TAG: _inherited, ...env } = process.env;
  const result = Bun.spawnSync({
    cmd: [process.execPath, join(dir, "scripts", "release-check.ts"), ...args],
    cwd: dir,
    env: releaseTag === undefined ? env : { ...env, RELEASE_TAG: releaseTag },
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    exitCode: result.exitCode,
    stdout: new TextDecoder().decode(result.stdout),
    stderr: new TextDecoder().decode(result.stderr),
  };
}

const publishable = {
  name: "@novaproto/exec-primitives",
  version: "1.2.3",
  publishConfig: { access: "public" },
};

describe("release-check command line", () => {
  test("a matching tag argument on a publishable manifest prints one ok line and exits 0", () => {
    writeManifest(publishable);
    expect(runCheck(["exec-primitives-v1.2.3"])).toEqual({
      exitCode: 0,
      stdout:
        "release-check: ok, @novaproto/exec-primitives@1.2.3 from tag exec-primitives-v1.2.3\n",
      stderr: "",
    });
  });

  test("without an argument the tag is read from RELEASE_TAG", () => {
    writeManifest(publishable);
    expect(runCheck([], "exec-primitives-v1.2.3")).toEqual({
      exitCode: 0,
      stdout:
        "release-check: ok, @novaproto/exec-primitives@1.2.3 from tag exec-primitives-v1.2.3\n",
      stderr: "",
    });
  });

  test("the tag argument wins over RELEASE_TAG", () => {
    writeManifest(publishable);
    const result = runCheck(["exec-primitives-v9.9.9"], "exec-primitives-v1.2.3");
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe(
      'release-check: tag version "9.9.9" does not equal manifest version "1.2.3"\n',
    );
  });

  test("with neither an argument nor RELEASE_TAG the check refuses for a missing tag", () => {
    writeManifest(publishable);
    expect(runCheck([])).toEqual({
      exitCode: 1,
      stdout: "",
      stderr: "release-check: no release tag given\n",
    });
  });

  test("every problem is printed on its own stderr line, in order, and nothing on stdout", () => {
    writeManifest({ name: "other", version: "1.2.3", private: true });
    expect(runCheck(["v1.2.3"])).toEqual({
      exitCode: 1,
      stdout: "",
      stderr: [
        'release-check: tag "v1.2.3" does not match exec-primitives-v<version>',
        'release-check: manifest name is "other", expected "@novaproto/exec-primitives"',
        'release-check: manifest still has a "private" field; the release commit must remove it',
        'release-check: manifest publishConfig.access must be "public"',
        "",
      ].join("\n"),
    });
  });
});
