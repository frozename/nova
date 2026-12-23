import { describe, expect, test } from "bun:test";

import * as lib from "../src/index.ts";

/**
 * Pins detectCapacityError, the exported classifier hosts run over a
 * child's stderr to tell a provider capacity refusal apart from any
 * other failure.
 */

describe("detectCapacityError", () => {
  test("empty stderr is not a capacity error", () => {
    expect(lib.detectCapacityError("")).toBeNull();
  });

  test("a Google 'No capacity available' line yields the provider, model and matched text", () => {
    expect(
      lib.detectCapacityError("No capacity available for model large-2.5-pro on the server"),
    ).toEqual({
      provider: "google",
      model: "large-2.5-pro",
      raw: "No capacity available for model large-2.5-pro",
    });
  });

  test("the phrase is found inside surrounding output such as a JSON error body", () => {
    const stderr = [
      "Attempt 1 failed. Retrying...",
      JSON.stringify({
        error: {
          code: 429,
          message: "No capacity available for model large-3-pro-preview on the server",
          status: "RESOURCE_EXHAUSTED",
        },
      }),
    ].join("\n");
    expect(lib.detectCapacityError(stderr)).toEqual({
      provider: "google",
      model: "large-3-pro-preview",
      raw: "No capacity available for model large-3-pro-preview",
    });
  });

  test("the model name keeps letters, digits, '_', '.' and '-' and stops at any other character", () => {
    expect(lib.detectCapacityError("No capacity available for model large_2.5-pro: retry")).toEqual(
      {
        provider: "google",
        model: "large_2.5-pro",
        raw: "No capacity available for model large_2.5-pro",
      },
    );
  });

  test("the first matching line wins when stderr repeats the refusal", () => {
    const stderr = [
      "No capacity available for model large-2.5-pro on the server",
      "No capacity available for model large-2.5-flash on the server",
    ].join("\n");
    expect(lib.detectCapacityError(stderr)?.model).toBe("large-2.5-pro");
  });

  test("other failures, including rate limits and a phrase with no model, are not capacity errors", () => {
    for (const stderr of [
      "Error: 429 Too Many Requests",
      "RESOURCE_EXHAUSTED: quota exceeded for model large-2.5-pro",
      "No capacity available for model ",
    ]) {
      expect(lib.detectCapacityError(stderr)).toBeNull();
    }
  });
});
