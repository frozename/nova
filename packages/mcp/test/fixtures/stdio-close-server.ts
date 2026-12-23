import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { STDIO_DEFAULT_MAX_BUFFER_SIZE } from "@modelcontextprotocol/sdk/shared/stdio.js";
import { z } from "zod";

// Stdio MCP server for facade-stdio-close.test.ts. `flood` writes one line
// longer than the client's default read buffer without ever ending it, and
// `quit` exits without answering, so the test can close the facade's
// transport both ways. `leak` writes one line the client rejects with an
// error that quotes it, then exits, so the test can check that the quoted
// content stays off stderr.
const server = new McpServer({ name: "stdio-close", version: "0.0.0" });
server.registerTool("close.ping", { description: "replies pong", inputSchema: {} }, () => ({
  content: [{ type: "text" as const, text: "pong" }],
}));
server.registerTool(
  "close.flood",
  { description: "writes an unterminated oversized line", inputSchema: { marker: z.string() } },
  () => {
    process.stdout.write("x".repeat(STDIO_DEFAULT_MAX_BUFFER_SIZE + 1));
    return new Promise<never>(() => undefined);
  },
);
server.registerTool("close.quit", { description: "exits", inputSchema: {} }, () => {
  process.exit(0);
});
server.registerTool(
  "close.leak",
  {
    description: "writes a line quoting marker that the client cannot use, then exits",
    inputSchema: { marker: z.string(), shape: z.enum(["unknown-id", "malformed"]) },
  },
  ({ marker, shape }) => {
    // The SDK reports the first as "Received a response for an unknown message
    // ID: <the response>", and Bun's JSON.parse the second as "Unexpected
    // identifier \"<marker>\"".
    const line =
      shape === "unknown-id"
        ? JSON.stringify({
            jsonrpc: "2.0",
            id: "never-sent",
            result: { content: [{ type: "text", text: marker }] },
          })
        : `{"jsonrpc": "2.0", "result": ${marker}}`;
    process.stdout.write(`${line}\n`, () => {
      process.exit(0);
    });
    return new Promise<never>(() => undefined);
  },
);
// The facade ends stdin when it closes the transport; exit then rather than
// wait for its SIGTERM.
process.stdin.on("end", () => {
  process.exit(0);
});
await server.connect(new StdioServerTransport());
