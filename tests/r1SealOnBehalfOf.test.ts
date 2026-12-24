/**
 * R1 (2026-12-22): sealDocument can seal on behalf of one of the platform's
 * businesses (platform delegation, #3 Fork B), as createIntent and
 * createFileIntent already can. The `onBehalfOf` block travels in the COMMIT
 * body as `on_behalf_of` (the API's reserve→commit door writes the intent at
 * commit). The RESERVE names it too, and the API answers with it: one that does
 * not know what it is would seal the document as the platform's own, so the kit
 * stops there. Both seal modes: a stamped PDF and a sidecar (an Office file).
 * Without `onBehalfOf` both bodies are as before.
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

/** The API as it is with vouching, or as it was before: the words are passed over. */
function mockApi(knows = true) {
  const fetchMock = vi.fn(async (url: unknown, init?: unknown) => {
    const u = String(url);
    if (u.endsWith("/v1/intent/reserve")) {
      return jsonResponse(201, {
        intent_id: INTENT_ID,
        qr_mac: QR_MAC,
        verification_url: RESERVE_VERIFICATION_URL,
        expires_at: "2026-12-23T00:00:00.000Z",
        ...(knows ? { on_behalf_of: (JSON.parse(String((init as RequestInit).body)) as { on_behalf_of?: unknown }).on_behalf_of } : {}),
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
  const asked = () => fetchMock.mock.calls.map(([u]) => String(u).split("/").pop());
  return { client, asked, commitBody: () => bodyOf("/v1/intent/commit"), reserveBody: () => bodyOf("/v1/intent/reserve") };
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
  it("a stamped PDF: the reserve and the commit carry on_behalf_of exactly", async () => {
    const api = mockApi();
    const r = await api.client.sealDocument({ file: await onePagePdf(), documentType: "invoice", onBehalfOf: SMITH });
    expect(r.sealMode).toBe("stamped");
    expect(api.commitBody().on_behalf_of).toEqual(SMITH);
    expect(api.reserveBody()).toEqual({ on_behalf_of: SMITH });
  });

  it("a sidecar (Office file): the commit carries on_behalf_of too", async () => {
    const api = mockApi();
    const r = await api.client.sealDocument({ file: fakeOffice(), fileName: "lease.docx", documentType: "lease", onBehalfOf: SMITH });
    expect(r.sealMode).toBe("sidecar");
    expect(api.commitBody().on_behalf_of).toEqual(SMITH);
    expect(api.reserveBody()).toEqual({ on_behalf_of: SMITH });
  });

  it("an API that does not know the words: nothing is sealed, and the caller is told", async () => {
    for (const file of [await onePagePdf(), fakeOffice()]) {
      const api = mockApi(false);
      await expect(api.client.sealDocument({ file, documentType: "invoice", onBehalfOf: SMITH })).rejects.toMatchObject({
        code: "on_behalf_of_not_supported",
        message: "This API cannot seal a document on behalf of a business (onBehalfOf). Nothing was sealed.",
      });
      expect(api.asked()).toEqual(["reserve"]);
      // The platform's own documents it seals as ever.
      const own = mockApi(false);
      await own.client.sealDocument({ file, documentType: "invoice" });
      expect(own.asked()).toEqual(["reserve", "commit"]);
    }
  });

  it("no business chosen (null) is none given", async () => {
    for (const file of [await onePagePdf(), fakeOffice()]) {
      const api = mockApi();
      await api.client.sealDocument({ file, documentType: "invoice", onBehalfOf: null as never });
      expect(api.reserveBody()).toEqual({});
      expect("on_behalf_of" in api.commitBody()).toBe(false);
    }
  });

  it("without onBehalfOf neither body has an on_behalf_of key (unchanged)", async () => {
    const stamped = mockApi();
    await stamped.client.sealDocument({ file: await onePagePdf(), documentType: "invoice" });
    expect("on_behalf_of" in stamped.commitBody()).toBe(false);
    expect(stamped.reserveBody()).toEqual({});
    const sidecar = mockApi();
    await sidecar.client.sealDocument({ file: fakeOffice(), fileName: "lease.docx", documentType: "lease" });
    expect("on_behalf_of" in sidecar.commitBody()).toBe(false);
  });
});
