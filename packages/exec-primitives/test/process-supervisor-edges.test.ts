import { describe, expect, test } from "bun:test";

import * as lib from "../src/index.ts";
import { cleanupDir, hostEnv, makeTmpDir } from "./helpers.ts";

/**
 * Pins three edges of superviseProcess in `src/process-supervisor.ts`: a
 * throwing `onLine` callback is reported through `logger.warn` with only the
 * stream and error class while every later line is still delivered; the
 * `stderrTailBytes` budget keeps the newest stderr bytes across chunks; and
 * an `error` on a child stdio stream is absorbed by the persistent listener
 * and reported without its message. Multi-chunk children write their next
 * chunk only after the test writes a line to their stdin, so chunk order is
 * driven by the test, never by a sleep.
 */

interface Warning {
  message: string;
  fields: Record<string, unknown> | undefined;
}

function recordingLogger(): { logger: lib.ExecLogger; warnings: Warning[] } {
  const warnings: Warning[] = [];
  return {
    warnings,
    logger: {
      warn: (message, fields): void => {
        warnings.push({ message, fields });
      },
    },
  };
}

function baseOptions(dir: string, script: string): lib.SuperviseOptions {
  return {
    command: "sh",
    args: ["-c", script],
    cwd: dir,
    env: hostEnv(dir),
    signal: new AbortController().signal,
    cancelGraceMs: 200,
    watchdogMs: 10_000,
  };
}

describe("superviseProcess onLine callback faults", () => {
  test("a throwing onLine still receives every later line and each throw is warned with its class only", async () => {
    const dir = makeTmpDir("line-throws");
    const { logger, warnings } = recordingLogger();
    const lines: string[] = [];
    const throws: unknown[] = [
      new Error("secret-one"),
      "secret-two",
      new TypeError("secret-three"),
    ];
    try {
      const exit = await lib.superviseProcess({
        ...baseOptions(dir, "printf 'one\\ntwo\\nthree'"),
        stdin: "ignore",
        logger,
        onLine: (line) => {
          lines.push(line);
          throw throws[lines.length - 1];
        },
      }).exit;
      expect(exit.outcome).toBe("exited");
      expect(exit.code).toBe(0);
      expect(lines).toEqual(["one", "two", "three"]);
      expect(warnings).toEqual([
        {
          message: "process-supervisor: line callback threw",
          fields: { stream: "stdout", errClass: "Error" },
        },
        {
          message: "process-supervisor: line callback threw",
          fields: { stream: "stdout", errClass: "string" },
        },
        {
          message: "process-supervisor: line callback threw",
          fields: { stream: "stdout", errClass: "TypeError" },
        },
      ]);
    } finally {
      cleanupDir(dir);
    }
  });

  test("a throwing onLine on stderr is warned with the stderr stream", async () => {
    const dir = makeTmpDir("line-throws-stderr");
    const { logger, warnings } = recordingLogger();
    try {
      const exit = await lib.superviseProcess({
        ...baseOptions(dir, "printf 'err-line\\n' 1>&2"),
        stdin: "ignore",
        logger,
        onLine: () => {
          throw new RangeError("secret");
        },
      }).exit;
      expect(exit.outcome).toBe("exited");
      expect(warnings).toEqual([
        {
          message: "process-supervisor: line callback threw",
          fields: { stream: "stderr", errClass: "RangeError" },
        },
      ]);
    } finally {
      cleanupDir(dir);
    }
  });
});

describe("superviseProcess stderrTailBytes", () => {
  test("a single chunk longer than the budget keeps its newest bytes and counts every byte", async () => {
    const dir = makeTmpDir("tail-trim");
    try {
      const exit = await lib.superviseProcess({
        ...baseOptions(dir, "printf '0123456789abcdefghij' 1>&2"),
        stdin: "ignore",
        stderrTailBytes: 8,
      }).exit;
      expect(exit.outcome).toBe("exited");
      expect(exit.stderrTail).toBe("cdefghij");
      expect(exit.stderrBytes).toBe(20);
    } finally {
      cleanupDir(dir);
    }
  });

  test("the tail spans chunks: the older chunk is trimmed from its front", async () => {
    const dir = makeTmpDir("tail-chunks");
    let released = false;
    try {
      const proc: lib.SupervisedProcess = lib.superviseProcess({
        ...baseOptions(dir, "printf 'AAAA' 1>&2; read -r reply; printf 'BBBBBB' 1>&2"),
        stderrTailBytes: 8,
        onStderrChunk: () => {
          if (!released) {
            released = true;
            proc.stdin?.write("go\n");
          }
        },
      });
      const exit = await proc.exit;
      expect(exit.outcome).toBe("exited");
      expect(exit.stderrTail).toBe("AABBBBBB");
      expect(exit.stderrBytes).toBe(10);
    } finally {
      cleanupDir(dir);
    }
  });

  test("a budget equal to the stderr length keeps all of it and a zero budget keeps none", async () => {
    const dir = makeTmpDir("tail-bounds");
    try {
      const exact = await lib.superviseProcess({
        ...baseOptions(dir, "printf 'exact' 1>&2"),
        stdin: "ignore",
        stderrTailBytes: 5,
      }).exit;
      expect(exact.stderrTail).toBe("exact");
      const none = await lib.superviseProcess({
        ...baseOptions(dir, "printf 'dropped' 1>&2"),
        stdin: "ignore",
        stderrTailBytes: 0,
      }).exit;
      expect(none.stderrTail).toBe("");
      expect(none.stderrBytes).toBe(7);
    } finally {
      cleanupDir(dir);
    }
  });
});

describe("superviseProcess child stdio stream errors", () => {
  test("an error on either raw stdio stream is absorbed and warned without its message", async () => {
    const dir = makeTmpDir("stream-error");
    const { logger, warnings } = recordingLogger();
    try {
      const proc = lib.superviseProcess({
        ...baseOptions(dir, "exit 0"),
        stdin: "ignore",
        stdoutMode: "raw",
        stderrMode: "raw",
        logger,
      });
      expect(() => proc.stdout?.emit("error", new RangeError("secret-out"))).not.toThrow();
      expect(() => proc.stderr?.emit("error", new TypeError("secret-err"))).not.toThrow();
      proc.stdout?.resume();
      proc.stderr?.resume();
      const exit = await proc.exit;
      expect(exit.outcome).toBe("exited");
      expect(warnings).toEqual([
        {
          message: "process-supervisor: child stdio stream error",
          fields: { stream: "stdout", errClass: "RangeError" },
        },
        {
          message: "process-supervisor: child stdio stream error",
          fields: { stream: "stderr", errClass: "TypeError" },
        },
      ]);
    } finally {
      cleanupDir(dir);
    }
  });
});
