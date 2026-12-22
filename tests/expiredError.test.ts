import { describe, it, expect } from "vitest";
import { ValidPayClient } from "../src/client.js";
import { IntentExpiredError, ValidPayError } from "../src/types.js";
import * as kit from "../src/index.js";

/**
 * W7, VP-176's road: with the API's EXPIRED_KEY_REFUSAL_ENABLED on (off by
 * default), the public fragment endpoint answers 200
 * { error: "intent_expired", expired_at, message } instead of the key piece.
 * verifyIntent raises a typed IntentExpiredError: still a ValidPayError with
 * code "intent_expired", its message the API's own sentence, its date in
 * expiredAt. The body below is the API's, as ValidPay-API's
 * src/routes/intent.ts and src/services/expiredDocument.ts write it.
 */
const ID = "vp_expired0001";
const UNTIL = "2026-01-31T00:00:00.000Z";
const SENTENCE = "This document expired on 2026-01-31. Ask the issuer for a current one.";
const KEY = Buffer.alloc(32, 7).toString("base64url");

function clientAnswering(fragment: unknown): ValidPayClient {
  const fetchMock = async (input: string | URL | Request) => {
    const url = String(input);
    const body = url.endsWith("/fragment")
      ? fragment
      : {
          intent_id: ID,
          status: "active",
          document_type: "certificate",
          encrypted_payload: "AAAA",
          split_key: true,
          end_cell: false,
          valid_until: UNTIL,
          issuer: { name: "Acme", verified: true },
        };
    return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  return new ValidPayClient({ apiKey: "k", baseUrl: "https://api.example.test", fetch: fetchMock as unknown as typeof fetch });
}

describe("an expired document the API no longer opens", () => {
  it("raises IntentExpiredError with the API's sentence and the end date", async () => {
    const err = await clientAnswering({ error: "intent_expired", expired_at: UNTIL, message: SENTENCE })
      .verifyIntent(ID, KEY)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(IntentExpiredError);
    expect(err).toBeInstanceOf(ValidPayError);
    const e = err as IntentExpiredError;
    expect(e.code).toBe("intent_expired");
    expect(e.name).toBe("IntentExpiredError");
    expect(e.message).toBe(SENTENCE);
    expect(e.expiredAt).toBe(UNTIL);
    expect(e.details).toEqual({ error: "intent_expired", expired_at: UNTIL, message: SENTENCE });
  });

  it("an answer with no sentence keeps the kit's old text, still typed", async () => {
    const e = (await clientAnswering({ error: "intent_expired" }).verifyIntent(ID, KEY).catch((x: unknown) => x)) as IntentExpiredError;
    expect(e).toBeInstanceOf(IntentExpiredError);
    expect(e.message).toBe("Fragment retrieval failed: intent_expired");
    expect(e.expiredAt).toBeNull();
  });

  it("every other refusal is unchanged (a plain ValidPayError)", async () => {
    const e = (await clientAnswering({ error: "intent_revoked" }).verifyIntent(ID, KEY).catch((x: unknown) => x)) as ValidPayError;
    expect(e).toBeInstanceOf(ValidPayError);
    expect(e).not.toBeInstanceOf(IntentExpiredError);
    expect(e.code).toBe("intent_revoked");
    expect(e.message).toBe("Fragment retrieval failed: intent_revoked");
  });

  it("is exported from the package", () => {
    expect(kit.IntentExpiredError).toBe(IntentExpiredError);
  });
});
