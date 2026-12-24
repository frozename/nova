import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import * as lib from "../src/index.ts";
import { catchRejection, cleanupDir, hostEnv, makeTmpDir } from "./helpers.ts";

/**
 * Pins the stderr tail and spawn-failure surfacing of startStdioAcpServer in
 * `src/stdio-acp-server.ts`: the rolling tail drops whole old chunks and trims
 * the oldest kept one from its front, so it always holds the newest
 * `stderrTailBytes` bytes; a zero budget keeps
 * nothing while the host sink still sees every chunk, a throwing sink leaves
 * the tail intact, and a missing executable resolves the handle with a
 * `null` exit, the spawn error and one logger.error call. Children are plain
 * `sh` scripts; the multi-chunk one writes its next chunk only after the test
 * writes a line to its stdin, so chunk order is driven by the test, never by
 * a sleep. An already-aborted signal spawns nothing, so the start rejects for
 * the missing child stdio.
 */

let dir = "";

beforeEach(() => {
  dir = makeTmpDir("acp-server");
});
afterEach(() => {
  cleanupDir(dir);
});

interface StderrWatch {
  onStderrChunk: (chunk: string) => void;
  text: () => string;
  /** Resolves once the stderr seen so far has at least `bytes` bytes. */
  reach: (bytes: number) => Promise<void>;
}

function watchStderr(): StderrWatch {
  let seen = "";
  const waiters: { bytes: number; resolve: () => void }[] = [];
  const settle = (): void => {
    for (let i = waiters.length - 1; i >= 0; i--) {
      const w = waiters[i];
      if (w !== undefined && Buffer.byteLength(seen) >= w.bytes) {
        waiters.splice(i, 1);
        w.resolve();
      }
    }
  };
  return {
    onStderrChunk: (chunk): void => {
      seen += chunk;
      settle();
    },
    text: () => seen,
    reach: (bytes) =>
      new Promise<void>((resolve) => {
        waiters.push({ bytes, resolve });
        settle();
      }),
  };
}

async function start(
  script: string,
  extra: Partial<lib.StdioAcpServerOptions> = {},
): Promise<lib.StdioAcpHandle> {
  const handle = await lib.startStdioAcpServer({
    command: "sh",
    args: ["-c", script],
    cwd: dir,
    env: hostEnv(dir),
    signal: new AbortController().signal,
    cancelGraceMs: 200,
    stderrTailBytes: 8,
    ...extra,
  });
  // No test reads the raw stdout; drain it so a paused pipe never holds back the exit.
  handle.stdout.resume();
  return handle;
}

describe("startStdioAcpServer stderr tail", () => {
  test("drops whole old chunks and trims the front of the oldest kept chunk to the budget", async () => {
    const stderr = watchStderr();
    const handle = await start(
      "printf AAAA >&2; read a; printf 0123456789 >&2; read b; printf CC >&2",
      { onStderrChunk: stderr.onStderrChunk },
    );

    await stderr.reach(4);
    expect(handle.getStderrTail()).toBe("AAAA");

    handle.stdin.write("\n");
    await stderr.reach(14);
    expect(handle.getStderrTail()).toBe("23456789");

    handle.stdin.write("\n");
    expect(await handle.exited).toBe(0);
    expect(handle.getStderrTail()).toBe("456789CC");
    expect(stderr.text()).toBe("AAAA0123456789CC");
  });

  test("a zero budget keeps no tail while the host sink still sees every chunk", async () => {
    const stderr = watchStderr();
    const handle = await start("printf zero-budget-marker >&2", {
      stderrTailBytes: 0,
      onStderrChunk: stderr.onStderrChunk,
    });

    expect(await handle.exited).toBe(0);
    expect(stderr.text()).toBe("zero-budget-marker");
    expect(handle.getStderrTail()).toBe("");
  });

  test("a throwing host sink leaves the tail and the exit intact", async () => {
    let calls = 0;
    const handle = await start("printf sink-throws >&2; exit 3", {
      stderrTailBytes: 64,
      onStderrChunk: () => {
        calls++;
        throw new Error("host sink failure");
      },
    });

    expect(await handle.exited).toBe(3);
    expect(calls).toBeGreaterThanOrEqual(1);
    expect(handle.getStderrTail()).toBe("sink-throws");
  });
});

describe("startStdioAcpServer spawn failure", () => {
  test("a missing executable resolves with a null exit, the spawn error and one log", async () => {
    const command = "nova-exec-primitives-test-no-such-binary";
    const errors: { message: string; fields: Record<string, unknown> | undefined }[] = [];
    const handle = await lib.startStdioAcpServer({
      command,
      args: [],
      cwd: dir,
      env: hostEnv(dir),
      signal: new AbortController().signal,
      cancelGraceMs: 200,
      stderrTailBytes: 64,
      logger: {
        error: (message, fields) => {
          errors.push({ message, fields });
        },
      },
    });

    expect(await handle.exited).toBeNull();
    const spawnError = handle.getSpawnError();
    expect(spawnError).toBeInstanceOf(Error);
    expect((spawnError as NodeJS.ErrnoException).code).toBe("ENOENT");
    expect(handle.pid).toBeUndefined();
    expect(handle.getStderrTail()).toBe("");
    expect(errors).toEqual([
      {
        message: "stdio-acp-server: spawn error",
        fields: { command, message: spawnError?.message },
      },
    ]);
  });
});

describe("startStdioAcpServer with an already-aborted signal", () => {
  test("rejects because no child stdio exists, and logs nothing", async () => {
    const ac = new AbortController();
    ac.abort();
    const logged: string[] = [];
    const err = await catchRejection(
      lib.startStdioAcpServer({
        command: "sh",
        args: ["-c", "exit 0"],
        cwd: dir,
        env: hostEnv(dir),
        signal: ac.signal,
        cancelGraceMs: 200,
        stderrTailBytes: 64,
        logger: {
          warn: (message) => {
            logged.push(message);
          },
          error: (message) => {
            logged.push(message);
          },
        },
      }),
    );

    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe("stdio-acp-server: child stdio not piped");
    expect(logged).toEqual([]);
  });
});
