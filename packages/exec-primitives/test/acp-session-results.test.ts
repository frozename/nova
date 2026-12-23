import { describe, expect, test } from "bun:test";

import * as lib from "../src/index.ts";
import { catchRejection } from "./helpers.ts";

/**
 * Pins how initializeAcpSession shapes what the agent returns and what it
 * sends, against an in-process stub client: the result fields and their
 * fallbacks, the request params, which session/new failures trigger the
 * auth retry, and the rejections for an unusable client, an empty
 * sessionId, a non-Error rejection and an abort mid-request.
 */

type BootstrapOpts = Parameters<typeof lib.initializeAcpSession>[0];

interface Call {
  method: string;
  params: unknown;
}

type Answer = (method: string, params: unknown) => Promise<unknown>;

const CLIENT_INFO = { name: "stub-host", version: "1.0.0" };
const CLIENT_CAPABILITIES = { fs: { readTextFile: false } };

function stubClient(answer: Answer): { client: lib.AcpSessionClient; calls: Call[] } {
  const calls: Call[] = [];
  return {
    calls,
    client: {
      request: (method: string, params?: unknown): Promise<unknown> => {
        calls.push({ method, params });
        return answer(method, params);
      },
    },
  };
}

function okAnswer(initResult: unknown, newResult: unknown = { sessionId: "s-1" }): Answer {
  return (method) => Promise.resolve(method === "initialize" ? initResult : newResult);
}

function opts(client: lib.AcpSessionClient, overrides: Partial<BootstrapOpts> = {}): BootstrapOpts {
  return {
    client,
    clientInfo: CLIENT_INFO,
    clientCapabilities: CLIENT_CAPABILITIES,
    protocolVersion: 1,
    cwd: "/stub/cwd",
    bootDeadlineMs: 5_000,
    signal: new AbortController().signal,
    selectAuthMethod: () => "env",
    ...overrides,
  };
}

function neverSettle(): void {
  // Intentionally never resolves or rejects.
}

describe("initializeAcpSession client guard", () => {
  test("a client without a request method throws HostInputError(client)", async () => {
    for (const client of [null, {}, { request: "initialize" }]) {
      const err = await catchRejection(
        lib.initializeAcpSession(opts(client as unknown as lib.AcpSessionClient)),
      );
      expect(err).toBeInstanceOf(lib.HostInputError);
      expect((err as lib.HostInputError).field).toBe("client");
    }
  });

  // A function is the only refused client that still carries a working
  // request method, so it is the case that shows nothing is sent first.
  test("a function carrying a request method throws HostInputError(client) before any request", async () => {
    const recorded = stubClient(okAnswer({}));
    const callable = Object.assign(() => undefined, { request: recorded.client.request });
    const err = await catchRejection(lib.initializeAcpSession(opts(callable)));
    expect(err).toBeInstanceOf(lib.HostInputError);
    expect((err as lib.HostInputError).field).toBe("client");
    expect(recorded.calls).toEqual([]);
  });
});

describe("initializeAcpSession result shaping", () => {
  test("returns the sessionId with the agent's capabilities, auth methods and protocol version", async () => {
    const { client } = stubClient(
      okAnswer(
        {
          agentCapabilities: { loadSession: true },
          authMethods: [{ id: "a" }],
          protocolVersion: 3,
        },
        { sessionId: "s-42" },
      ),
    );
    expect(await lib.initializeAcpSession(opts(client))).toEqual({
      sessionId: "s-42",
      agentCapabilities: { loadSession: true },
      authMethods: [{ id: "a" }],
      protocolVersion: 3,
    });
  });

  test("a non-array authMethods becomes [] and a non-number protocolVersion falls back to the host's", async () => {
    const { client } = stubClient(okAnswer({ authMethods: { id: "a" }, protocolVersion: "2" }));
    const session = await lib.initializeAcpSession(opts(client, { protocolVersion: 5 }));
    expect(session).toEqual({
      sessionId: "s-1",
      agentCapabilities: undefined,
      authMethods: [],
      protocolVersion: 5,
    });
  });

  test("the auth selector receives the normalised authMethods, not the raw value", async () => {
    let sessionNewCount = 0;
    const { client, calls } = stubClient((method) => {
      if (method === "initialize") {
        return Promise.resolve({ authMethods: "env" });
      }
      if (method === "session/new" && sessionNewCount++ === 0) {
        return Promise.reject(new lib.AcpResponseError("authentication required", -32000));
      }
      return Promise.resolve(method === "session/new" ? { sessionId: "s-1" } : null);
    });
    const seen: unknown[] = [];
    await lib.initializeAcpSession(
      opts(client, {
        selectAuthMethod: (authMethods) => {
          seen.push(authMethods);
          return "env";
        },
      }),
    );
    expect(seen).toEqual([[]]);
    expect(calls.map((c) => c.method)).toEqual([
      "initialize",
      "session/new",
      "authenticate",
      "session/new",
    ]);
  });

  test("session/new without a non-empty string sessionId rejects the bootstrap", async () => {
    for (const newResult of [{}, { sessionId: "" }, { sessionId: 7 }, null, "s-1"]) {
      const { client } = stubClient(okAnswer({}, newResult));
      const err = await catchRejection(lib.initializeAcpSession(opts(client)));
      expect((err as Error).message).toBe("acp-session: session/new returned no sessionId");
    }
  });
});

describe("initializeAcpSession request params", () => {
  test("initialize, session/new and authenticate carry the host values and default mcpServers to []", async () => {
    let sessionNewCount = 0;
    const { client, calls } = stubClient((method) => {
      if (method === "session/new" && sessionNewCount++ === 0) {
        return Promise.reject(new lib.AcpResponseError("authentication required", -32000));
      }
      return Promise.resolve(method === "session/new" ? { sessionId: "s-1" } : {});
    });
    await lib.initializeAcpSession(opts(client, { protocolVersion: 2 }));
    expect(calls).toEqual([
      {
        method: "initialize",
        params: {
          protocolVersion: 2,
          clientCapabilities: CLIENT_CAPABILITIES,
          clientInfo: CLIENT_INFO,
        },
      },
      { method: "session/new", params: { cwd: "/stub/cwd", mcpServers: [] } },
      { method: "authenticate", params: { methodId: "env" } },
      { method: "session/new", params: { cwd: "/stub/cwd", mcpServers: [] } },
    ]);
  });

  test("supplied mcpServers pass through to session/new verbatim", async () => {
    const mcpServers = [{ name: "tools", command: "tools-mcp", args: [], env: [] }];
    const { client, calls } = stubClient(okAnswer({}));
    await lib.initializeAcpSession(opts(client, { mcpServers }));
    expect(calls[1]).toEqual({ method: "session/new", params: { cwd: "/stub/cwd", mcpServers } });
  });
});

describe("initializeAcpSession failure paths", () => {
  test("a session/new error that is not an AUTH_REQUIRED AcpResponseError is rethrown without the selector", async () => {
    const failures = [
      new lib.AcpResponseError("internal error", -32603),
      Object.assign(new Error("looks like auth"), { code: -32000 }),
    ];
    for (const failure of failures) {
      const { client, calls } = stubClient((method) =>
        method === "initialize" ? Promise.resolve({}) : Promise.reject(failure),
      );
      let selectorCalls = 0;
      const err = await catchRejection(
        lib.initializeAcpSession(
          opts(client, {
            selectAuthMethod: () => {
              selectorCalls++;
              return "env";
            },
          }),
        ),
      );
      expect(err).toBe(failure);
      expect(selectorCalls).toBe(0);
      expect(calls.map((c) => c.method)).toEqual(["initialize", "session/new"]);
    }
  });

  test("an empty-string or undefined auth method id rejects like a null one", async () => {
    for (const methodId of ["", undefined]) {
      const { client, calls } = stubClient((method) =>
        method === "initialize"
          ? Promise.resolve({ authMethods: [] })
          : Promise.reject(new lib.AcpResponseError("authentication required", -32000)),
      );
      const err = await catchRejection(
        lib.initializeAcpSession(opts(client, { selectAuthMethod: () => methodId })),
      );
      expect((err as Error).message).toBe(
        "acp-session: authentication required and no auth method selected",
      );
      expect(calls.map((c) => c.method)).toEqual(["initialize", "session/new"]);
    }
  });

  test("a non-Error rejection from the client surfaces as an Error carrying its text", async () => {
    const { client } = stubClient(
      // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- the case under test is a client that rejects with a bare string.
      () => Promise.reject("agent crashed"),
    );
    const err = await catchRejection(lib.initializeAcpSession(opts(client)));
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe("agent crashed");
  });

  test("an abort while initialize is in flight rejects with bootstrap aborted and sends nothing more", async () => {
    let markSent: () => void = neverSettle;
    const sent = new Promise<void>((resolve) => {
      markSent = resolve;
    });
    const { client, calls } = stubClient(() => {
      markSent();
      return new Promise<unknown>(neverSettle);
    });
    const controller = new AbortController();
    const bootstrap = lib.initializeAcpSession(opts(client, { signal: controller.signal }));
    await sent;
    controller.abort();
    const err = await catchRejection(bootstrap);
    expect((err as Error).message).toBe("acp-session: bootstrap aborted");
    expect(calls.map((c) => c.method)).toEqual(["initialize"]);
  });
});
