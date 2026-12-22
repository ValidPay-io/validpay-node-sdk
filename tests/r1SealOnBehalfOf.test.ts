/**
 * R1 (2026-12-22): sealDocument can seal on behalf of one of the platform's
 * businesses (platform delegation, #3 Fork B), as createIntent and
 * createFileIntent already can. The `onBehalfOf` block travels in the COMMIT
 * body as `on_behalf_of` (the API's reserve→commit door writes the intent at
 * commit); the reserve keeps taking no body. Both seal modes: a stamped PDF and
 * a sidecar (an Office file). Without `onBehalfOf` the commit body is as before.
 */
import { describe, it, expect, vi } from "vitest";
import { PDFDocument } from "pdf-lib";
import { ValidPayClient } from "../src/client.js";

const INTENT_ID = "vp_r1vouch00001";
const QR_MAC = "R1VouchMac12";
const RESERVE_VERIFICATION_URL = `https://verify.keyhalve.com/verify/${INTENT_ID}?t=validpay&m=${QR_MAC}`;
const SMITH = { ref: "cust-0042", name: "Smith Properties" };

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function mockApi() {
  const fetchMock = vi.fn(async (url: unknown, _init?: unknown) => {
    const u = String(url);
    if (u.endsWith("/v1/intent/reserve")) {
      return jsonResponse(201, {
        intent_id: INTENT_ID,
        qr_mac: QR_MAC,
        verification_url: RESERVE_VERIFICATION_URL,
        expires_at: "2026-12-23T00:00:00.000Z",
      });
    }
    if (u.endsWith("/v1/intent/commit")) {
      return jsonResponse(201, { retrieval_id: INTENT_ID, status: "active", verification_url: RESERVE_VERIFICATION_URL });
    }
    throw new Error(`unexpected fetch: ${u}`);
  });
  const client = new ValidPayClient({
    apiKey: "test_key",
    baseUrl: "https://api.example.test",
    fetch: fetchMock as unknown as typeof fetch,
  });
  const bodyOf = (path: string) => {
    const call = fetchMock.mock.calls.find(([u]) => String(u).endsWith(path));
    const raw = (call![1] as RequestInit | undefined)?.body;
    return raw ? JSON.parse(raw as string) : {};
  };
  return { client, commitBody: () => bodyOf("/v1/intent/commit"), reserveBody: () => bodyOf("/v1/intent/reserve") };
}

async function onePagePdf(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  doc.addPage([612, 792]);
  return doc.save();
}

/** Bytes that detect as an Office/ZIP file (PK header), so they are sealed as a sidecar. */
function fakeOffice(len = 2048): Uint8Array {
  const b = new Uint8Array(len);
  b.set([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x06, 0x00]);
  for (let i = 8; i < len; i++) b[i] = (i * 31 + 7) & 0xff;
  return b;
}

describe("R1: sealDocument seals on behalf of a vouched business", () => {
  it("a stamped PDF: the commit carries on_behalf_of exactly; the reserve carries none", async () => {
    const api = mockApi();
    const r = await api.client.sealDocument({ file: await onePagePdf(), documentType: "invoice", onBehalfOf: SMITH });
    expect(r.sealMode).toBe("stamped");
    expect(api.commitBody().on_behalf_of).toEqual(SMITH);
    expect(api.reserveBody().on_behalf_of).toBeUndefined();
  });

  it("a sidecar (Office file): the commit carries on_behalf_of too", async () => {
    const api = mockApi();
    const r = await api.client.sealDocument({ file: fakeOffice(), fileName: "lease.docx", documentType: "lease", onBehalfOf: SMITH });
    expect(r.sealMode).toBe("sidecar");
    expect(api.commitBody().on_behalf_of).toEqual(SMITH);
  });

  it("without onBehalfOf the commit body has no on_behalf_of key (unchanged)", async () => {
    const stamped = mockApi();
    await stamped.client.sealDocument({ file: await onePagePdf(), documentType: "invoice" });
    expect("on_behalf_of" in stamped.commitBody()).toBe(false);
    const sidecar = mockApi();
    await sidecar.client.sealDocument({ file: fakeOffice(), fileName: "lease.docx", documentType: "lease" });
    expect("on_behalf_of" in sidecar.commitBody()).toBe(false);
  });
});
