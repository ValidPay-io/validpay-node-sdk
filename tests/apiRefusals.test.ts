import { describe, it, expect, vi } from "vitest";
import { PDFDocument } from "pdf-lib";
import { ValidPayClient } from "../src/client.js";
import { ValidPayError } from "../src/types.js";

/**
 * Kits re-check 2026-12-21: the API's refusals since Dec 7 (the one
 * document-type policy, a confirmed e-mail, an overdue payment, one commit
 * per reservation, narrow keys) and its 429s each reach the caller as a
 * ValidPayError with the API's own code, status and sentence, and a 429
 * carries the seconds to wait. Bodies below are the API's, copied from
 * land-b-api (origin/main 2c8d168 and the payments release 017b892).
 */

const VERIFIED = {
  error: "verified_account_required",
  code: "VERIFIED_ACCOUNT_REQUIRED",
  message:
    'Document type "wire_instructions" can only be sealed by a verified account. ' +
    "Get verified at validpay.com/app/get-verified to unlock it.",
  verify_url: "https://validpay.com/app/get-verified",
};
const EMAIL = {
  error: "email_not_confirmed",
  code: "EMAIL_NOT_CONFIRMED",
  message:
    "Please confirm your email address first. We sent you a link when you signed up; you can send a new one from Settings.",
};
const OVERDUE = {
  error: "payment_overdue",
  code: "PAYMENT_OVERDUE",
  message:
    "Sealing is paused because your last payment didn't go through. Update your payment method in Billing to continue. Documents you already sealed still verify.",
  plan: "starter",
};
const LIMIT = {
  error: "document_limit_reached",
  code: "DOCUMENT_LIMIT_REACHED",
  message: "Free tier limit reached (50 documents / month). Upgrade to Starter for 200 documents / month.",
  limit: 50,
  plan: "free",
  upgrade_url: "https://validpay.com/pricing",
};

function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

function clientAnswering(res: () => Response): ValidPayClient {
  return new ValidPayClient({
    apiKey: "vp_live_test",
    baseUrl: "https://api.example.test",
    fetch: (async () => res()) as unknown as typeof fetch,
  });
}

async function caught(p: Promise<unknown>): Promise<ValidPayError> {
  const e = await p.then(
    () => undefined,
    (err: unknown) => err,
  );
  expect(e).toBeInstanceOf(ValidPayError);
  return e as ValidPayError;
}

describe("the API's seal refusals on createIntent (POST /v1/intent)", () => {
  const cases: Array<[string, number, Record<string, unknown>]> = [
    ["verified_account_required", 403, VERIFIED],
    ["email_not_confirmed", 403, EMAIL],
    ["payment_overdue", 402, OVERDUE],
    ["document_limit_reached", 402, LIMIT],
  ];
  for (const [code, status, body] of cases) {
    it(`${status} ${code}: typed, with the API's sentence in the message and the body in details`, async () => {
      const client = clientAnswering(() => jsonResponse(status, body));
      const err = await caught(client.createIntent({ documentType: "wire_instructions", payload: { a: 1 } }));
      expect(err.code).toBe(code);
      expect(err.status).toBe(status);
      expect(err.message).toContain(`failed: ${status} ${code}`);
      expect(err.message).toContain(body.message as string);
      expect(err.details).toMatchObject(body);
      expect(err.retryAfter).toBeUndefined();
    });
  }

  it("the verified-account refusal keeps the link to get verified", async () => {
    const client = clientAnswering(() => jsonResponse(403, VERIFIED));
    const err = await caught(client.createIntent({ documentType: "title", payload: {} }));
    expect((err.details as { verify_url?: string }).verify_url).toBe("https://validpay.com/app/get-verified");
  });
});

describe("API key refusals", () => {
  for (const code of ["missing_api_key", "invalid_api_key"]) {
    it(`401 ${code} arrives as code "${code}" (not "unauthorized")`, async () => {
      const client = clientAnswering(() => jsonResponse(401, { error: code, code: code.toUpperCase() }));
      const err = await caught(client.listIntents());
      expect(err.code).toBe(code);
      expect(err.status).toBe(401);
      expect(err.message).toContain(`failed: 401 ${code}`);
    });
  }

  it("401 api_key_expired and 403 insufficient_scope carry the API's sentence", async () => {
    const expired = await caught(
      clientAnswering(() =>
        jsonResponse(401, {
          error: "api_key_expired",
          message: "This API key has ended. Create a new key with only the permissions it needs in the developer console.",
        }),
      ).listIntents(),
    );
    expect(expired.code).toBe("api_key_expired");
    expect(expired.message).toContain("This API key has ended.");
    const scope = await caught(
      clientAnswering(() =>
        jsonResponse(403, {
          error: "insufficient_scope",
          message: "This API key does not have the 'intent:revoke' scope.",
          required_scope: "intent:revoke",
        }),
      ).revokeIntent("vp_abc"),
    );
    expect(scope.code).toBe("insufficient_scope");
    expect(scope.message).toContain("'intent:revoke' scope");
    expect((scope.details as { required_scope?: string }).required_scope).toBe("intent:revoke");
  });
});

describe("429 rate_limited carries the seconds to wait (retryAfter)", () => {
  it("from the Retry-After header (the per-key limiter)", async () => {
    const client = clientAnswering(() =>
      jsonResponse(
        429,
        {
          error: "rate_limited",
          code: "RATE_LIMIT_EXCEEDED",
          message: "API key has exceeded 600 requests in the past minute. Try again in 17s.",
          retry_after_seconds: 17,
        },
        { "Retry-After": "17" },
      ),
    );
    const err = await caught(client.createIntent({ documentType: "invoice", payload: {} }));
    expect(err.code).toBe("rate_limited");
    expect(err.status).toBe(429);
    expect(err.retryAfter).toBe(17);
    expect(err.message).toContain("Try again in 17s.");
  });

  it("from the header alone, when the body has no sentence (the public GET limiter)", async () => {
    const client = clientAnswering(() => jsonResponse(429, { error: "rate_limited" }, { "Retry-After": "42" }));
    const err = await caught(client.verifyIntent("vp_abc", "a2V5"));
    expect(err.code).toBe("rate_limited");
    expect(err.retryAfter).toBe(42);
    expect(err.message).toContain("try again in 42s");
  });

  it("from the body when no header is readable; an HTTP-date header is read too", async () => {
    const fromBody = await caught(
      clientAnswering(() => jsonResponse(429, { error: "rate_limited", retry_after_seconds: 5 })).listIntents(),
    );
    expect(fromBody.retryAfter).toBe(5);
    const at = new Date(Date.now() + 30_000).toUTCString();
    const fromDate = await caught(
      clientAnswering(() => jsonResponse(429, { error: "rate_limited" }, { "Retry-After": at })).listIntents(),
    );
    expect(fromDate.retryAfter).toBeGreaterThanOrEqual(28);
    expect(fromDate.retryAfter).toBeLessThanOrEqual(31);
  });

  it("is not set on any other status", async () => {
    const err = await caught(
      clientAnswering(() => jsonResponse(503, { error: "rail_not_configured" }, { "Retry-After": "9" })).listIntents(),
    );
    expect(err.retryAfter).toBeUndefined();
  });
});

describe("sealDocument (reserve -> commit) refusals", () => {
  const INTENT_ID = "vp_refuse12345";
  const QR_MAC = "X6n5UyGi";

  async function blankPdf(): Promise<Uint8Array> {
    const doc = await PDFDocument.create();
    doc.addPage([612, 792]);
    return doc.save();
  }

  function sealClient(onReserve: () => Response, onCommit: () => Response) {
    let commits = 0;
    const fetchMock = vi.fn(async (url: unknown) => {
      const u = String(url);
      if (u.endsWith("/v1/intent/reserve")) return onReserve();
      if (u.endsWith("/v1/intent/commit")) {
        commits += 1;
        return onCommit();
      }
      throw new Error(`unexpected fetch: ${u}`);
    });
    const client = new ValidPayClient({
      apiKey: "vp_live_test",
      baseUrl: "https://api.example.test",
      fetch: fetchMock as unknown as typeof fetch,
    });
    return { client, commits: () => commits };
  }
  const reserved = () =>
    jsonResponse(201, {
      intent_id: INTENT_ID,
      qr_mac: QR_MAC,
      verification_url: `https://verify.keyhalve.com/verify/${INTENT_ID}?t=validpay&m=${QR_MAC}`,
      expires_at: "2026-12-23T00:00:00.000Z",
    });

  it("reserve refused (e-mail not confirmed): typed, nothing committed", async () => {
    const { client, commits } = sealClient(
      () => jsonResponse(403, EMAIL),
      () => jsonResponse(500, {}),
    );
    const err = await caught(client.sealDocument({ file: await blankPdf(), documentType: "invoice" }));
    expect(err.code).toBe("email_not_confirmed");
    expect(err.status).toBe(403);
    expect(err.message).toContain("Please confirm your email address first.");
    expect(commits()).toBe(0);
  });

  it("commit refused for the document type: typed, the API's sentence and the held reservation", async () => {
    const { client, commits } = sealClient(reserved, () => jsonResponse(403, VERIFIED));
    const err = await caught(client.sealDocument({ file: await blankPdf(), documentType: "wire_instructions" }));
    expect(err.code).toBe("verified_account_required");
    expect(err.status).toBe(403);
    expect(err.message).toContain("can only be sealed by a verified account");
    expect(err.details).toMatchObject({ reservation_id: INTENT_ID, qr_mac: QR_MAC });
    expect(commits()).toBe(1); // a refusal is never retried
  });

  it("commit refused for an overdue payment: 402 payment_overdue, typed", async () => {
    const { client } = sealClient(reserved, () => jsonResponse(402, OVERDUE));
    const err = await caught(client.sealDocument({ file: await blankPdf(), documentType: "invoice" }));
    expect(err.code).toBe("payment_overdue");
    expect(err.status).toBe(402);
    expect(err.message).toContain("Update your payment method in Billing");
  });

  it("409 deposit_mismatch: the draft is NOT offered for a retry (it can never commit)", async () => {
    const { client } = sealClient(reserved, () =>
      jsonResponse(409, {
        error: "deposit_mismatch",
        message:
          "This document was already sealed with a different key. Nothing was saved. Start the seal again to get a new QR code.",
      }),
    );
    const err = await caught(client.sealDocument({ file: await blankPdf(), documentType: "invoice" }));
    expect(err.code).toBe("deposit_mismatch");
    expect(err.message).toContain("Start the seal again");
    expect(err.message).not.toMatch(/still held/i);
    expect(err.details).toMatchObject({ reservation_still_held: false });
  });

  it("409 commit_in_progress: typed, with the API's 'wait, then check your documents'", async () => {
    const { client, commits } = sealClient(reserved, () =>
      jsonResponse(409, {
        error: "commit_in_progress",
        message: "This document is being sealed by another request. Wait a moment, then check your documents.",
      }),
    );
    const err = await caught(client.sealDocument({ file: await blankPdf(), documentType: "invoice" }));
    expect(err.code).toBe("commit_in_progress");
    expect(err.message).toContain("Wait a moment, then check your documents.");
    expect(commits()).toBe(1);
  });

  it("429 on reserve carries retryAfter through", async () => {
    const { client } = sealClient(
      () =>
        jsonResponse(
          429,
          { error: "rate_limited", message: "Too many reservations this hour. Try again later." },
          { "Retry-After": "1200" },
        ),
      () => jsonResponse(500, {}),
    );
    const err = await caught(client.sealDocument({ file: await blankPdf(), documentType: "invoice" }));
    expect(err.code).toBe("rate_limited");
    expect(err.retryAfter).toBe(1200);
  });

  it("429 on commit carries retryAfter through the seal's wrapper", async () => {
    const { client } = sealClient(reserved, () =>
      jsonResponse(429, { error: "rate_limited", retry_after_seconds: 7 }, { "Retry-After": "7" }),
    );
    const err = await caught(client.sealDocument({ file: await blankPdf(), documentType: "invoice" }));
    expect(err.code).toBe("rate_limited");
    expect(err.retryAfter).toBe(7);
    expect(err.details).toMatchObject({ reservation_id: INTENT_ID, reservation_still_held: true });
  });
});
