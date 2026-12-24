import { describe, expect, test } from "bun:test";
import { PassThrough } from "node:stream";

import * as lib from "../src/index.ts";
import { catchRejection } from "./helpers.ts";

/**
 * Pins how StdioAcpClient in `src/stdio-acp-client.ts` routes JSON-RPC
 * traffic: the outbound request and notification frames, responses matched to
 * pending requests by id (error responses become AcpResponseError), inbound
 * requests with no handler or a handler that throws a coded error, the log
 * line when an answer cannot be written, inbound messages that count as
 * notifications, the input lines the newline reader skips without a log, and
 * content-length frames that arrive split, batched, with a lowercase header or
 * with an oversized header. Both pipes are in-process PassThrough streams; a
 * skipped input is shown by a later frame on the same pipe being handled,
 * never by a sleep.
 */

interface LogCall {
  level: "warn" | "error";
  message: string;
  fields: Record<string, unknown> | undefined;
}

interface Harness {
  client: lib.StdioAcpClient;
  stdin: PassThrough;
  stdout: PassThrough;
  logs: LogCall[];
  /** Resolves with the next logger call. */
  nextLog: () => Promise<LogCall>;
  /** Raw bytes written by the client so far. */
  written: () => string;
}

function makeHarness(framing: "newline" | "content-length" = "newline"): Harness {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const logs: LogCall[] = [];
  const waiters: ((call: LogCall) => void)[] = [];
  const record = (call: LogCall): void => {
    logs.push(call);
    waiters.shift()?.(call);
  };
  let out = "";
  stdin.on("data", (chunk: Buffer) => {
    out += chunk.toString("utf8");
  });
  const client = new lib.StdioAcpClient({
    stdin,
    stdout,
    framing,
    logger: {
      warn: (message, fields): void => {
        record({ level: "warn", message, fields });
      },
      error: (message, fields): void => {
        record({ level: "error", message, fields });
      },
    },
  });
  return {
    client,
    stdin,
    stdout,
    logs,
    nextLog: () =>
      new Promise<LogCall>((resolve) => {
        waiters.push(resolve);
      }),
    written: () => out,
  };
}

function sendLine(h: Harness, message: unknown): void {
  h.stdout.write(`${JSON.stringify(message)}\n`);
}

function frame(body: string): string {
  return `Content-Length: ${String(Buffer.byteLength(body, "utf8"))}\r\n\r\n${body}`;
}

/** Resolves with the next newline-framed message the client writes. */
function nextLine(stream: PassThrough): Promise<Record<string, unknown>> {
  return new Promise((resolve) => {
    let buf = "";
    const onData = (chunk: Buffer): void => {
      buf += chunk.toString("utf8");
      const idx = buf.indexOf("\n");
      if (idx === -1) return;
      stream.off("data", onData);
      resolve(JSON.parse(buf.slice(0, idx)) as Record<string, unknown>);
    };
    stream.on("data", onData);
  });
}

describe("StdioAcpClient outbound frames", () => {
  test("requests carry jsonrpc, method, params and ids counting up from 1; notifications carry no id", async () => {
    const h = makeHarness();
    const first = nextLine(h.stdin);
    void h.client.request("initialize", { a: 1 });
    expect(await first).toEqual({ jsonrpc: "2.0", method: "initialize", params: { a: 1 }, id: 1 });

    const second = nextLine(h.stdin);
    void h.client.request("session/new");
    expect(await second).toEqual({ jsonrpc: "2.0", method: "session/new", id: 2 });

    const third = nextLine(h.stdin);
    h.client.notify("session/cancel", { sessionId: "s" });
    expect(await third).toEqual({
      jsonrpc: "2.0",
      method: "session/cancel",
      params: { sessionId: "s" },
    });
    expect(h.client.pendingRequestCount).toBe(2);
  });

  test("a content-length frame declares the UTF-8 byte length of its body", () => {
    const h = makeHarness("content-length");
    h.client.notify("x/note", { text: "héllo ✓" });
    const body = JSON.stringify({ jsonrpc: "2.0", method: "x/note", params: { text: "héllo ✓" } });
    expect(Buffer.byteLength(body, "utf8")).toBeGreaterThan(body.length);
    expect(h.written()).toBe(frame(body));
  });
});

describe("StdioAcpClient response routing", () => {
  test("responses arriving out of order each settle the request with the same id", async () => {
    const h = makeHarness();
    const one = h.client.request("a");
    const two = h.client.request("b");
    sendLine(h, { jsonrpc: "2.0", id: 2, result: { from: "b" } });
    sendLine(h, { jsonrpc: "2.0", id: 1, result: 0 });
    expect(await two).toEqual({ from: "b" });
    expect(await one).toBe(0);
    expect(h.client.pendingRequestCount).toBe(0);
  });

  test("an error response rejects with AcpResponseError carrying message, code and data", async () => {
    const h = makeHarness();
    const pending = h.client.request("session/prompt");
    sendLine(h, {
      jsonrpc: "2.0",
      id: 1,
      result: "ignored",
      error: { code: -32602, message: "bad params", data: { field: "prompt" } },
    });
    const err = await catchRejection(pending);
    expect(err).toBeInstanceOf(lib.AcpResponseError);
    const responseError = err as lib.AcpResponseError;
    expect(responseError.name).toBe("AcpResponseError");
    expect(responseError.message).toBe("stdio-acp-client: bad params (code: -32602)");
    expect(responseError.code).toBe(-32602);
    expect(responseError.data).toEqual({ field: "prompt" });
    expect(h.client.pendingRequestCount).toBe(0);
  });

  test("a response for an unknown id, or a string id for a numeric request, is ignored", async () => {
    const h = makeHarness();
    const pending = h.client.request("a");
    sendLine(h, { jsonrpc: "2.0", id: 99, result: "stray" });
    sendLine(h, { jsonrpc: "2.0", id: "1", result: "string id" });
    sendLine(h, { jsonrpc: "2.0", id: 1, result: "real" });
    expect(await pending).toBe("real");
    expect(h.client.pendingRequestCount).toBe(0);
    expect(h.logs).toEqual([]);
    expect(h.client.isTransportOpen()).toBe(true);
  });
});

describe("StdioAcpClient inbound requests", () => {
  test("a method with no handler is answered -32601 under the request's own id", async () => {
    const h = makeHarness();
    const answer = nextLine(h.stdin);
    sendLine(h, { jsonrpc: "2.0", id: "req-7", method: "fs/unknown", params: {} });
    expect(await answer).toEqual({
      jsonrpc: "2.0",
      id: "req-7",
      error: { code: -32601, message: "method not found: fs/unknown" },
    });
    expect(h.logs).toEqual([]);
  });

  test("a handler error with a numeric code is answered with that code and logged by class", async () => {
    const h = makeHarness();
    class PermissionDenied extends Error {
      readonly code = -32001;
      constructor() {
        super("denied: secret-path");
        this.name = "PermissionDenied";
      }
    }
    h.client.onRequest("fs/read", () => {
      throw new PermissionDenied();
    });
    const answer = nextLine(h.stdin);
    sendLine(h, { jsonrpc: "2.0", id: 3, method: "fs/read", params: {} });
    expect(await answer).toEqual({
      jsonrpc: "2.0",
      id: 3,
      error: { code: -32001, message: "stdio-acp-client: request handler failed" },
    });
    expect(h.logs).toEqual([
      {
        level: "warn",
        message: "stdio-acp-client: wrote JSON-RPC error frame",
        fields: { method: "fs/read", code: -32001, errClass: "PermissionDenied" },
      },
    ]);
  });

  test("a non-numeric code, and a thrown non-Error, are answered -32000", async () => {
    const h = makeHarness();
    h.client.onRequest("x/string-code", () => {
      throw Object.assign(new Error("x"), { code: "EACCES" });
    });
    h.client.onRequest("x/rejects", () => Promise.reject(new Error("plain")));
    h.client.onRequest("x/throws-value", () => {
      // eslint-disable-next-line @typescript-eslint/only-throw-error -- the client must cope with a host handler throwing a non-Error.
      throw "not an error";
    });

    for (const [id, method] of [
      [1, "x/string-code"],
      [2, "x/rejects"],
      [3, "x/throws-value"],
    ] as const) {
      const answer = nextLine(h.stdin);
      sendLine(h, { jsonrpc: "2.0", id, method });
      expect(await answer).toEqual({
        jsonrpc: "2.0",
        id,
        error: { code: -32000, message: "stdio-acp-client: request handler failed" },
      });
    }
    expect(h.logs.map((l) => l.fields)).toEqual([
      { method: "x/string-code", code: -32000, errClass: "Error" },
      { method: "x/rejects", code: -32000, errClass: "Error" },
      { method: "x/throws-value", code: -32000, errClass: "Error" },
    ]);
  });

  test("a method-not-found answer that cannot be written is logged by method and class", async () => {
    const h = makeHarness();
    h.stdin.write = (): boolean => {
      throw new TypeError("stdin gone");
    };
    const logged = h.nextLog();
    sendLine(h, { jsonrpc: "2.0", id: 4, method: "x/missing" });
    expect(await logged).toEqual({
      level: "warn",
      message: "stdio-acp-client: inbound request handling failed",
      fields: { method: "x/missing", errClass: "TypeError" },
    });
    expect(h.logs).toHaveLength(1);
  });
});

describe("StdioAcpClient inbound notifications", () => {
  test("a method with a null or absent id is a notification and is never answered", async () => {
    const h = makeHarness();
    const seen: unknown[] = [];
    const twice = new Promise<void>((resolve) => {
      h.client.on("session/update", (params) => {
        seen.push(params);
        if (seen.length === 2) resolve();
      });
    });
    h.client.onRequest("session/update", () => "must not answer");
    sendLine(h, { jsonrpc: "2.0", id: null, method: "session/update", params: { n: 1 } });
    sendLine(h, { jsonrpc: "2.0", method: "session/update", params: { n: 2 } });
    await twice;
    expect(seen).toEqual([{ n: 1 }, { n: 2 }]);
    expect(h.written()).toBe("");
  });

  test("a notification with no handler is dropped without a log", async () => {
    const h = makeHarness();
    const pending = h.client.request("a");
    sendLine(h, { jsonrpc: "2.0", method: "nobody/listens", params: {} });
    sendLine(h, { jsonrpc: "2.0", id: 1, result: "after" });
    expect(await pending).toBe("after");
    expect(h.logs).toEqual([]);
  });
});

describe("StdioAcpClient newline reader", () => {
  test("blank lines and lines that start with neither { nor [ are skipped without a log", async () => {
    const h = makeHarness();
    const pending = h.client.request("a");
    h.stdout.write('\n   \nstarting agent v1.2\n42\n"text"\nnull\n');
    sendLine(h, { jsonrpc: "2.0", id: 1, result: "ok" });
    expect(await pending).toBe("ok");
    expect(h.logs).toEqual([]);
  });

  test("a JSON array line, and a message with neither id nor method, are dropped without a log", async () => {
    const h = makeHarness();
    const pending = h.client.request("a");
    h.stdout.write('[{"jsonrpc":"2.0","id":1,"result":"batched"}]\n');
    sendLine(h, { jsonrpc: "2.0", result: "no id" });
    sendLine(h, { jsonrpc: "2.0", id: 1, result: "single" });
    expect(await pending).toBe("single");
    expect(h.logs).toEqual([]);
  });

  test("surrounding whitespace and a CRLF line ending are trimmed before parsing", async () => {
    const h = makeHarness();
    const pending = h.client.request("a");
    h.stdout.write(`  \t${JSON.stringify({ jsonrpc: "2.0", id: 1, result: "crlf" })}  \r\n`);
    expect(await pending).toBe("crlf");
  });

  test("a line that looks like JSON but does not parse is logged by class and size only", async () => {
    const h = makeHarness();
    const logged = h.nextLog();
    h.stdout.write('{"jsonrpc":"2.0", oops}\n');
    expect(await logged).toEqual({
      level: "error",
      message: "stdio-acp-client: failed to parse JSON-RPC message",
      fields: { errClass: "SyntaxError", lineBytes: 23 },
    });
    expect(h.client.isTransportOpen()).toBe(true);
  });
});

describe("StdioAcpClient content-length reader", () => {
  test("two frames in one chunk are both handled, in order", async () => {
    const h = makeHarness("content-length");
    const one = h.client.request("a");
    const two = h.client.request("b");
    h.stdout.write(
      frame(JSON.stringify({ jsonrpc: "2.0", id: 1, result: "first" })) +
        frame(JSON.stringify({ jsonrpc: "2.0", id: 2, result: "second" })),
    );
    expect(await one).toBe("first");
    expect(await two).toBe("second");
  });

  test("a frame with a multi-byte body delivered one byte per chunk is reassembled", async () => {
    const h = makeHarness("content-length");
    const pending = h.client.request("a");
    const bytes = Buffer.from(frame(JSON.stringify({ jsonrpc: "2.0", id: 1, result: "ünï ✓" })));
    for (const byte of bytes) {
      h.stdout.write(Buffer.from([byte]));
    }
    expect(await pending).toBe("ünï ✓");
  });

  test("a lowercase header name and extra header lines are accepted", async () => {
    const h = makeHarness("content-length");
    const pending = h.client.request("a");
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, result: "lower" });
    h.stdout.write(
      `content-type: application/vscode-jsonrpc\r\ncontent-length: ${String(body.length)}\r\n\r\n${body}`,
    );
    expect(await pending).toBe("lower");
  });

  test("a whitespace-only body is skipped without a log and the next frame is read", async () => {
    const h = makeHarness("content-length");
    const pending = h.client.request("a");
    h.stdout.write(
      frame("  \n ") + frame(JSON.stringify({ jsonrpc: "2.0", id: 1, result: "next" })),
    );
    expect(await pending).toBe("next");
    expect(h.logs).toEqual([]);
  });

  test("a header longer than 8192 bytes without a terminator breaks framing and rejects pending requests", async () => {
    const h = makeHarness("content-length");
    const pending = h.client.request("a");
    h.stdout.write("X".repeat(8192));
    expect(h.logs).toEqual([]);
    expect(h.client.isTransportOpen()).toBe(true);
    h.stdout.write("X");
    const err = await catchRejection(pending);
    expect(err).toBeInstanceOf(lib.AcpTransportClosedError);
    expect((err as Error).message).toBe(
      "stdio-acp-client: framing fault — header exceeds 8192 bytes without terminator",
    );
    expect(h.logs.map((l) => `${l.level} ${l.message}`)).toEqual([
      "warn stdio-acp-client: framing fault — header exceeds 8192 bytes without terminator; closing transport",
    ]);
  });
});
