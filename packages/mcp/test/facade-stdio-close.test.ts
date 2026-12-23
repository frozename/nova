import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  ReadBuffer,
  STDIO_DEFAULT_MAX_BUFFER_SIZE,
} from "@modelcontextprotocol/sdk/shared/stdio.js";
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  bootDownstream,
  bootDownstreamWithTransport,
  type Downstream,
} from "../src/facade/downstream.js";

/**
 * Pins what nova-mcp writes to stderr when a stdio transport closes without
 * the facade asking. The SDK's stdio transports close themselves when the
 * peer sends more than their read-buffer limit without a newline; the facade
 * keeps that default and reports the close as one line that names the
 * downstream (or its own server transport) and the cause, never the request,
 * as soon as the overflow is seen rather than when the transport has closed.
 * A downstream that exits on its own gets the same line without a cause,
 * even when the SDK reported an error quoting a line it sent before exiting;
 * a downstream the facade closes gets none. Downstreams are a fixture MCP server
 * run by the same Bun binary, or an in-memory pair standing in for a stdio
 * transport whose close never comes; the server-side case spawns
 * bin/nova-mcp.ts with a temp HOME and no facade config.
 */

const FIXTURE = join(import.meta.dir, "fixtures", "stdio-close-server.ts");
const BIN = join(import.meta.dir, "..", "bin", "nova-mcp.ts");
const OVERFLOW = `ReadBuffer exceeded maximum size of ${String(STDIO_DEFAULT_MAX_BUFFER_SIZE)} bytes`;
// An identifier, so a JSON.parse error that quotes it quotes all of it.
const MARKER = "requestContentMarker";

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** Captures the facade's stderr lines from now until the end of the test. */
function captureStderr(): string[] {
  const lines: string[] = [];
  const spy = spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
    lines.push(String(chunk));
    return true;
  });
  cleanups.push(() => {
    spy.mockRestore();
  });
  return lines;
}

async function bootFixture(name: string): Promise<Downstream> {
  const downstream = await bootDownstream({
    name,
    transport: "stdio",
    command: process.execPath,
    args: [FIXTURE],
  });
  cleanups.push(async () => {
    await downstream.close();
  });
  return downstream;
}

function downstreamLines(lines: string[]): string[] {
  return lines.filter((line) => line.startsWith("nova-mcp: downstream "));
}

/** The error a stdio transport's read buffer throws when a chunk overflows it. */
function readBufferOverflow(): Error {
  const buffer = new ReadBuffer();
  try {
    buffer.append(Buffer.alloc(STDIO_DEFAULT_MAX_BUFFER_SIZE + 1));
  } catch (error) {
    if (error instanceof Error) return error;
  }
  throw new Error("ReadBuffer accepted a chunk over its maximum size");
}

describe("facade/downstream stdio close reporting", () => {
  test("a downstream that overflows the read buffer is reported by name and cause", async () => {
    const lines = captureStderr();
    const downstream = await bootFixture("flooder");

    const failure: unknown = await downstream.client
      .callTool({ name: "close.flood", arguments: { marker: MARKER } })
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toContain("Connection closed");
    expect(downstreamLines(lines)).toEqual([
      `nova-mcp: downstream "flooder" closed (${OVERFLOW}); its tools fail until nova-mcp restarts\n`,
    ]);
    expect(lines.join("")).not.toContain(MARKER);
  });

  test("a downstream that exits on its own is reported by name without a cause", async () => {
    const lines = captureStderr();
    const downstream = await bootFixture("quitter");

    const failure: unknown = await downstream.client
      .callTool({ name: "close.quit", arguments: {} })
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toContain("Connection closed");
    expect(downstreamLines(lines)).toEqual([
      `nova-mcp: downstream "quitter" closed; its tools fail until nova-mcp restarts\n`,
    ]);
  });

  test("an overflow is reported once, when it is seen, though the transport never closes", async () => {
    const lines = captureStderr();
    const server = new McpServer({ name: "never-closes", version: "0.0.0" });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    const downstream = await bootDownstreamWithTransport(
      { name: "wrapped", transport: "stdio", command: "unused-in-test", args: [] },
      clientSide,
    );
    cleanups.push(async () => {
      await downstream.close();
      await server.close();
    });
    const line = `nova-mcp: downstream "wrapped" closed (${OVERFLOW}); its tools fail until nova-mcp restarts\n`;

    // What StdioClientTransport does with each chunk that overflows its read
    // buffer: onerror at once, and onclose only when the child's stdio has
    // closed, which a wrapper that does not exec its server may never do.
    clientSide.onerror?.(readBufferOverflow());
    expect(downstreamLines(lines)).toEqual([line]);
    clientSide.onerror?.(readBufferOverflow());
    expect(downstreamLines(lines)).toEqual([line]);

    await clientSide.close();
    expect(downstreamLines(lines)).toEqual([line]);
  });

  test.each(["unknown-id", "malformed"] as const)(
    "a downstream that sends a %s line quoting content and exits is reported without it",
    async (shape) => {
      const lines = captureStderr();
      const downstream = await bootFixture("leaker");

      const failure: unknown = await downstream.client
        .callTool({ name: "close.leak", arguments: { marker: MARKER, shape } })
        .catch((error: unknown) => error);

      expect(failure).toBeInstanceOf(Error);
      expect((failure as Error).message).toContain("Connection closed");
      expect(downstreamLines(lines)).toEqual([
        `nova-mcp: downstream "leaker" closed; its tools fail until nova-mcp restarts\n`,
      ]);
      expect(lines.join("")).not.toContain(MARKER);
    },
  );

  test("closing a downstream from the facade writes no line", async () => {
    const lines = captureStderr();
    const downstream = await bootFixture("closed-by-facade");
    expect(await downstream.client.callTool({ name: "close.ping", arguments: {} })).toMatchObject({
      content: [{ text: "pong" }],
    });

    await downstream.close();

    expect(downstreamLines(lines)).toEqual([]);
  });
});

/** Accumulates a child's output and resolves once it matches a pattern. */
function watchOutput(stream: ReadableStream<Uint8Array>): {
  waitFor(pattern: RegExp): Promise<string>;
} {
  let text = "";
  let ended = false;
  const waiters: (() => void)[] = [];
  const wake = (): void => {
    for (const waiter of waiters.splice(0)) waiter();
  };
  void (async (): Promise<void> => {
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
      wake();
    }
    ended = true;
    wake();
  })();
  return {
    async waitFor(pattern: RegExp): Promise<string> {
      while (!pattern.test(text)) {
        if (ended) throw new Error(`output ended before ${String(pattern)}:\n${text}`);
        await new Promise<void>((resolve) => waiters.push(resolve));
      }
      return text;
    },
  };
}

describe("nova-mcp stdio server close reporting", () => {
  test("a request larger than the read buffer closes the server transport with one stderr line", async () => {
    const home = mkdtempSync(join(tmpdir(), "nova-mcp-stdio-close-"));
    cleanups.push(() => {
      rmSync(home, { recursive: true, force: true });
    });
    const child = Bun.spawn([process.execPath, BIN], {
      env: {
        PATH: process.env["PATH"] ?? "",
        HOME: home,
        NOVA_MCP_CONFIG: join(home, "absent.yaml"),
      },
      stdin: "pipe",
      stdout: "ignore",
      stderr: "pipe",
    });
    cleanups.push(async () => {
      child.kill();
      await child.exited;
    });
    const stderr = watchOutput(child.stderr);
    await stderr.waitFor(/^nova-mcp: ready \(stdio\)$/m);

    const request = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "nova.ops.overview",
        arguments: { marker: MARKER, pad: "x".repeat(STDIO_DEFAULT_MAX_BUFFER_SIZE) },
      },
    });
    void child.stdin.write(request);
    await child.stdin.flush();

    const text = await stderr.waitFor(/^nova-mcp: stdio server transport closed\b.*$/m);
    expect(text.split("\n").filter((line) => line.includes("stdio server transport"))).toEqual([
      `nova-mcp: stdio server transport closed (${OVERFLOW}); nova-mcp reads no further requests`,
    ]);
    expect(text).not.toContain(MARKER);
  });
});
