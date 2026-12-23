import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";

import type { OpenAICompatOptions } from "../src/providers/openai-compat.js";

import { createOpenAICompatProvider } from "../src/providers/openai-compat.js";

/**
 * Pins the non-streaming REST surface of the OpenAI-compatible adapter
 * that the streaming suites never reach: non-OK upstream statuses on
 * createResponse / createEmbeddings / listModels, the health-state
 * classification of a non-OK probe, listModels field defaults, and the
 * request body each call actually puts on the wire. The upstream is an
 * in-process fake `fetch`, so nothing leaves the process.
 */

const FROZEN_ISO = "2026-04-17T10:00:00.000Z";
const FROZEN_EPOCH_SECONDS = 1_776_420_000;

interface SeenRequest {
  url: string;
  method: string | undefined;
  body: unknown;
}

function fakeUpstream(respond: () => Response): {
  fetch: NonNullable<OpenAICompatOptions["fetch"]>;
  seen: SeenRequest[];
} {
  const seen: SeenRequest[] = [];
  const fetch = Object.assign(
    (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const raw = init?.body;
      const body: unknown = typeof raw === "string" ? JSON.parse(raw) : undefined;
      seen.push({
        url: input instanceof Request ? input.url : input.toString(),
        method: init?.method,
        body,
      });
      return Promise.resolve(respond());
    },
    { preconnect: (): undefined => undefined },
  );
  return { fetch, seen };
}

function failingUpstream(message: string): NonNullable<OpenAICompatOptions["fetch"]> {
  return Object.assign(() => Promise.reject(new Error(message)), {
    preconnect: (): undefined => undefined,
  });
}

function provider(
  fetch: NonNullable<OpenAICompatOptions["fetch"]>,
  extra: Partial<OpenAICompatOptions> = {},
): ReturnType<typeof createOpenAICompatProvider> {
  return createOpenAICompatProvider({
    name: "fixture",
    baseUrl: "http://fixture.invalid/v1",
    apiKey: "k",
    fetch,
    ...extra,
  });
}

function usageSpies(): {
  calls: string[];
  options: Pick<OpenAICompatOptions, "onUsage" | "onUsageObservation">;
} {
  const calls: string[] = [];
  return {
    calls,
    options: {
      onUsage: (): void => {
        calls.push("onUsage");
      },
      onUsageObservation: (): void => {
        calls.push("onUsageObservation");
      },
    },
  };
}

async function rejectionOf(promise: Promise<unknown> | undefined): Promise<Error> {
  try {
    await promise;
  } catch (err) {
    if (err instanceof Error) {
      return err;
    }
    throw new Error(`expected an Error rejection, got ${String(err)}`, { cause: err });
  }
  throw new Error("expected promise to reject");
}

function unreadableBody(status: number): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller): void {
      controller.error(new Error("torn body"));
    },
  });
  return new Response(body, { status });
}

const chatRequest = { model: "m", messages: [{ role: "user" as const, content: "hi" }] };

const chatBody = {
  id: "c1",
  object: "chat.completion",
  created: 1,
  model: "m",
  choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
};

describe("openai-compat REST — createResponse against a non-OK upstream", () => {
  test("rejects with the provider name, status and body text, and fires no usage callback", async () => {
    const spies = usageSpies();
    const upstream = fakeUpstream(() => new Response("slow down", { status: 429 }));
    const p = provider(upstream.fetch, spies.options);
    const err = await rejectionOf(p.createResponse(chatRequest));
    expect(err.message).toBe("fixture 429: slow down");
    expect(spies.calls).toEqual([]);
    expect(upstream.seen).toHaveLength(1);
  });

  test("keeps only the first 500 characters of the upstream body", async () => {
    const head = "a".repeat(500);
    const upstream = fakeUpstream(() => new Response(`${head}TAIL`, { status: 502 }));
    const err = await rejectionOf(provider(upstream.fetch).createResponse(chatRequest));
    expect(err.message).toBe(`fixture 502: ${head}`);
  });

  test("an unreadable error body leaves the detail empty instead of masking the status", async () => {
    const upstream = fakeUpstream(() => unreadableBody(503));
    const err = await rejectionOf(provider(upstream.fetch).createResponse(chatRequest));
    expect(err.message).toBe("fixture 503: ");
  });
});

describe("openai-compat REST — createResponse request shaping", () => {
  test("posts to the trimmed baseUrl with stream forced off, capabilities dropped and providerOptions spread", async () => {
    const upstream = fakeUpstream(() => Response.json(chatBody));
    const p = provider(upstream.fetch, { baseUrl: "http://fixture.invalid/v1/" });
    await p.createResponse({
      ...chatRequest,
      stream: true,
      capabilities: ["vision"],
      providerOptions: { seed: 7, stream: true },
    });
    expect(upstream.seen).toEqual([
      {
        url: "http://fixture.invalid/v1/chat/completions",
        method: "POST",
        body: { ...chatRequest, seed: 7, stream: false },
      },
    ]);
  });
});

describe("openai-compat REST — createEmbeddings", () => {
  test("a non-OK upstream rejects with the provider name, status and body, and fires no usage callback", async () => {
    const spies = usageSpies();
    const upstream = fakeUpstream(() => new Response("bad input", { status: 400 }));
    const p = provider(upstream.fetch, spies.options);
    const err = await rejectionOf(p.createEmbeddings?.({ model: "e", input: "abc" }));
    expect(err.message).toBe("fixture 400: bad input");
    expect(spies.calls).toEqual([]);
  });

  test("keeps only the first 500 characters of the upstream body", async () => {
    const head = "a".repeat(500);
    const upstream = fakeUpstream(() => new Response(`${head}TAIL`, { status: 502 }));
    const err = await rejectionOf(
      provider(upstream.fetch).createEmbeddings?.({ model: "e", input: "abc" }),
    );
    expect(err.message).toBe(`fixture 502: ${head}`);
  });

  test("an unreadable error body leaves the detail empty instead of masking the status", async () => {
    const upstream = fakeUpstream(() => unreadableBody(503));
    const err = await rejectionOf(
      provider(upstream.fetch).createEmbeddings?.({ model: "e", input: "abc" }),
    );
    expect(err.message).toBe("fixture 503: ");
  });

  test("posts to /embeddings with providerOptions spread and no stream flag added", async () => {
    const upstream = fakeUpstream(() =>
      Response.json({
        object: "list",
        model: "e",
        data: [{ object: "embedding", index: 0, embedding: [0.5] }],
      }),
    );
    await provider(upstream.fetch).createEmbeddings?.({
      model: "e",
      input: ["a", "b"],
      providerOptions: { truncate: "END" },
    });
    expect(upstream.seen).toEqual([
      {
        url: "http://fixture.invalid/v1/embeddings",
        method: "POST",
        body: { model: "e", input: ["a", "b"], truncate: "END" },
      },
    ]);
  });
});

describe("openai-compat REST — listModels", () => {
  beforeEach(() => {
    setSystemTime(new Date(FROZEN_ISO));
  });
  afterEach(() => {
    setSystemTime();
  });

  test("a non-OK upstream rejects with the provider name, the /models path, status and body", async () => {
    const upstream = fakeUpstream(() => new Response("unauthorized", { status: 401 }));
    const err = await rejectionOf(provider(upstream.fetch).listModels?.());
    expect(err.message).toBe("fixture /models 401: unauthorized");
    expect(upstream.seen.map((s) => [s.url, s.method])).toEqual([
      ["http://fixture.invalid/v1/models", "GET"],
    ]);
  });

  test("keeps only the first 500 characters of the upstream body", async () => {
    const head = "a".repeat(500);
    const upstream = fakeUpstream(() => new Response(`${head}TAIL`, { status: 502 }));
    const err = await rejectionOf(provider(upstream.fetch).listModels?.());
    expect(err.message).toBe(`fixture /models 502: ${head}`);
  });

  test("an unreadable error body leaves the detail empty instead of masking the status", async () => {
    const upstream = fakeUpstream(() => unreadableBody(503));
    const err = await rejectionOf(provider(upstream.fetch).listModels?.());
    expect(err.message).toBe("fixture /models 503: ");
  });

  test("fills a missing id, created and owned_by, stringifies a numeric id, and tags every model chat", async () => {
    const upstream = fakeUpstream(() =>
      Response.json({ data: [{ id: "full", created: 1, owned_by: "org" }, { id: 42 }, {}] }),
    );
    const models = await provider(upstream.fetch).listModels?.();
    expect(models).toEqual([
      { id: "full", object: "model", created: 1, owned_by: "org", capabilities: ["chat"] },
      {
        id: "42",
        object: "model",
        created: FROZEN_EPOCH_SECONDS,
        owned_by: "fixture",
        capabilities: ["chat"],
      },
      {
        id: "",
        object: "model",
        created: FROZEN_EPOCH_SECONDS,
        owned_by: "fixture",
        capabilities: ["chat"],
      },
    ]);
  });

  test("a body without a data array yields an empty list", async () => {
    const upstream = fakeUpstream(() => Response.json({ object: "list" }));
    expect(await provider(upstream.fetch).listModels?.()).toEqual([]);
  });
});

describe("openai-compat REST — healthCheck classification", () => {
  beforeEach(() => {
    setSystemTime(new Date(FROZEN_ISO));
  });
  afterEach(() => {
    setSystemTime();
  });

  test("a 5xx probe is unhealthy and carries the HTTP status", async () => {
    for (const status of [500, 503]) {
      const upstream = fakeUpstream(() => new Response("", { status }));
      expect(await provider(upstream.fetch).healthCheck?.()).toEqual({
        state: "unhealthy",
        lastChecked: FROZEN_ISO,
        latencyMs: 0,
        error: `HTTP ${String(status)}`,
      });
    }
  });

  test("a non-OK probe below 500 is degraded, not unhealthy", async () => {
    for (const status of [401, 429, 499]) {
      const upstream = fakeUpstream(() => new Response("", { status }));
      expect(await provider(upstream.fetch).healthCheck?.()).toEqual({
        state: "degraded",
        lastChecked: FROZEN_ISO,
        latencyMs: 0,
        error: `HTTP ${String(status)}`,
      });
    }
  });

  test("probes GET /models by default and the healthPath verbatim when set", async () => {
    const byDefault = fakeUpstream(() => new Response("", { status: 200 }));
    expect(await provider(byDefault.fetch).healthCheck?.()).toEqual({
      state: "healthy",
      lastChecked: FROZEN_ISO,
      latencyMs: 0,
    });
    const custom = fakeUpstream(() => new Response("", { status: 200 }));
    await provider(custom.fetch, {
      baseUrl: "http://fixture.invalid",
      healthPath: "/health",
    }).healthCheck?.();
    expect([...byDefault.seen, ...custom.seen].map((s) => [s.url, s.method])).toEqual([
      ["http://fixture.invalid/v1/models", "GET"],
      ["http://fixture.invalid/health", "GET"],
    ]);
  });

  test("a probe that throws is unhealthy with the thrown message and no latency", async () => {
    const health = await provider(failingUpstream("connection refused")).healthCheck?.();
    expect(health).toEqual({
      state: "unhealthy",
      lastChecked: FROZEN_ISO,
      error: "connection refused",
    });
  });
});
