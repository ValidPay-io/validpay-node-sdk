import { describe, it, expect } from "vitest";
import { generateKeyPairSync } from "node:crypto";
import { fetchRailPiece } from "../src/rail.js";
import { ValidPayClient } from "../src/client.js";
import { ValidPayError } from "../src/types.js";

/**
 * Launch audit SDK-5 (re-check 2026-12-21): the rail call had no time limit,
 * and the API call's limit stopped before the answer's body was read, so a
 * verify could hang. Both now fail as a ValidPayError instead.
 */

const SPKI = (generateKeyPairSync("ed25519").publicKey.export({ format: "der", type: "spki" }) as Buffer).toString(
  "base64",
);

/** A fetch that never answers until its signal aborts. */
const hangingFetch = ((_url: unknown, init?: { signal?: AbortSignal }) =>
  new Promise((_resolve, reject) => {
    init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
  })) as unknown as typeof fetch;

/** A fetch whose headers come back but whose body never finishes. */
function stalledBodyFetch(kind: "json" | "text"): typeof fetch {
  return (async (_url: unknown, init?: { signal?: AbortSignal }) => {
    const never = () =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
      });
    return { status: 200, ok: true, [kind]: never } as unknown as Response;
  }) as unknown as typeof fetch;
}

describe("the rail call has a time limit (answer body included)", () => {
  it("no answer at all -> rail_unreachable", async () => {
    const err = await fetchRailPiece(hangingFetch, "https://rail.test", SPKI, "vp_x", undefined, undefined, false, 50).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ValidPayError);
    expect((err as ValidPayError).code).toBe("rail_unreachable");
  });

  it("an answer whose body never finishes -> rail_unreachable, naming the limit", async () => {
    const err = await fetchRailPiece(
      stalledBodyFetch("json"),
      "https://rail.test",
      SPKI,
      "vp_x",
      undefined,
      undefined,
      false,
      50,
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ValidPayError);
    expect((err as ValidPayError).code).toBe("rail_unreachable");
    expect((err as ValidPayError).message).toMatch(/did not answer within/);
  });
});

describe("the API call's time limit covers the answer body", () => {
  it("a body that never finishes -> network_error, not a hang", async () => {
    const client = new ValidPayClient({
      apiKey: "k",
      baseUrl: "https://api.example.test",
      timeout: 50,
      fetch: stalledBodyFetch("text"),
    });
    const err = await client.health().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ValidPayError);
    expect((err as ValidPayError).code).toBe("network_error");
  });
});
