import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { afterEach, describe, expect, test } from "bun:test";

import type { DownstreamSpec } from "../src/facade/config.js";

import { bootDownstream } from "../src/facade/downstream.js";

/**
 * Pins what an HTTP downstream with a bearer token does when its URL
 * answers with a redirect. The SDK's client transport follows a redirect
 * only while it stays on the endpoint's origin, and it can do so only
 * because the facade's bearer `fetch` hands the transport's `redirect`
 * option through unchanged; dropping it would let the runtime `fetch`
 * follow any redirect on its own, to any host.
 */

const TOKEN = "fixture-token";

type FixtureServer = ReturnType<typeof Bun.serve>;
const servers: FixtureServer[] = [];

function serve(handler: (req: Request) => Promise<Response> | Response): FixtureServer {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: handler });
  servers.push(server);
  return server;
}

function httpSpec(url: URL): DownstreamSpec {
  return { name: "redirecting", transport: "http", url: url.href, token: TOKEN };
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => s.stop(true)));
});

describe("facade/downstream HTTP redirects", () => {
  test("follows a redirect within the origin and sends the token to the target", async () => {
    const mcp = new McpServer({ name: "fixture", version: "0.0.0" });
    mcp.registerTool("fixture.ping", { description: "answers pong" }, () => ({
      content: [{ type: "text" as const, text: "pong" }],
    }));
    const transport = new WebStandardStreamableHTTPServerTransport({
      enableJsonResponse: true,
      sessionIdGenerator: (): string => crypto.randomUUID(),
    });
    await mcp.connect(transport);
    const server = serve((req) => {
      if (new URL(req.url).pathname === "/old") {
        return new Response(null, { headers: { location: "/mcp" }, status: 307 });
      }
      if (req.headers.get("authorization") !== `Bearer ${TOKEN}`) {
        return new Response("unauthorized", { status: 401 });
      }
      // No standalone SSE stream: the fixture has no notifications to push.
      if (req.method === "GET") return new Response(null, { status: 405 });
      return transport.handleRequest(req);
    });

    const downstream = await bootDownstream(httpSpec(new URL("/old", server.url)));
    try {
      const listed = await downstream.client.listTools();
      expect(listed.tools.map((t) => t.name)).toEqual(["fixture.ping"]);
    } finally {
      await downstream.close();
      await mcp.close();
    }
  });

  test("refuses a redirect to another origin without sending it any request", async () => {
    const reached: (null | string)[] = [];
    const other = serve((req) => {
      reached.push(req.headers.get("authorization"));
      return new Response("not an MCP endpoint", { status: 404 });
    });
    const entry = serve(
      () =>
        new Response(null, {
          headers: { location: new URL("/mcp", other.url).href },
          status: 307,
        }),
    );

    let failure: unknown;
    try {
      const downstream = await bootDownstream(httpSpec(new URL("/mcp", entry.url)));
      await downstream.close();
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toContain("not followed");
    expect(reached).toEqual([]);
  });
});
