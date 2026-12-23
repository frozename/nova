import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

// Stdio MCP server for facade-downstream-boot.test.ts: `env.get` reports the
// value this process sees for one environment variable.
const server = new McpServer({ name: "env-echo", version: "0.0.0" });
server.registerTool(
  "env.get",
  {
    description: "returns the value of one environment variable",
    inputSchema: { key: z.string() },
  },
  ({ key }) => ({ content: [{ type: "text" as const, text: process.env[key] ?? "<unset>" }] }),
);
await server.connect(new StdioServerTransport());
