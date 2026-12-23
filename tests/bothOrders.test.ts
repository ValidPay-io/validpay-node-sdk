/**
 * One sealed document, two orders of the same three parts:
 *   this kit writes        iv || authTag || ciphertext
 *   the ValidPay website   iv || ciphertext || authTag   (WebCrypto's own order)
 * The kit opens both. The second order must not loosen anything: whatever a document in this kit's
 * order is refused for, a document in the website's order is refused for too.
 */
import { createCipheriv, randomBytes } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { ValidPayClient } from "../src/client.js";
import { buildAad, commitmentHash, decryptBytes, generateKey } from "../src/crypto.js";
import { ValidPayError } from "../src/types.js";

type Parts = { iv: Buffer; tag: Buffer; ciphertext: Buffer };
const KIT = { order: "this kit's order", join: (p: Parts) => Buffer.concat([p.iv, p.tag, p.ciphertext]) };
const WEBSITE = { order: "the website's order", join: (p: Parts) => Buffer.concat([p.iv, p.ciphertext, p.tag]) };

/** Sealed with Node's own cipher, never with this kit's: a mistake of the kit cannot hide itself. */
function seal(file: Buffer, key: string, bound?: string): Parts {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", Buffer.from(key, "base64"), iv);
  if (bound) cipher.setAAD(Buffer.from(bound, "utf8"));
  const ciphertext = Buffer.concat([cipher.update(file), cipher.final()]);
  return { iv, tag: cipher.getAuthTag(), ciphertext };
}

/** "opened", or the code of the kit's own error. */
function says(blob: Buffer, key: string, bound?: string): string {
  try {
    decryptBytes(blob.toString("base64"), key, bound);
    return "opened";
  } catch (err) {
    if (!(err instanceof ValidPayError)) throw err;
    return err.code;
  }
}

/** The same bytes with one bit turned over. */
function turned(bytes: Buffer, bit: number): Buffer {
  const copy = Buffer.from(bytes);
  copy[bit >> 3]! ^= 1 << (bit & 7);
  return copy;
}

const FILE = Buffer.concat([Buffer.from("%PDF-1.7\n"), Buffer.from([0x00, 0xff, 0xfe, 0x80, 0xc3, 0x28]), Buffer.from("\n%%EOF")]);
const FROM = "2026-08-01T00:00:00Z";
const UNTIL = "2026-09-01T00:00:00Z";
const BOUND = buildAad("check", FROM, UNTIL);

describe.each([KIT, WEBSITE])("a document sealed in $order", ({ join }) => {
  it("opens, with facts bound to it and without", () => {
    const key = generateKey();
    expect(decryptBytes(join(seal(FILE, key)).toString("base64"), key).equals(FILE)).toBe(true);
    expect(decryptBytes(join(seal(FILE, key, BOUND)).toString("base64"), key, BOUND).equals(FILE)).toBe(true);
  });

  it("opens whatever its length", () => {
    const key = generateKey();
    for (const length of [1, 2, 15, 16, 17, 27, 28, 29, 31, 32, 33, 1000, 100_000]) {
      const file = randomBytes(length);
      expect(decryptBytes(join(seal(file, key)).toString("base64"), key).equals(file), `${length} bytes`).toBe(true);
    }
  });

  it.each(["iv", "tag", "ciphertext"] as const)("does not open once any bit of its %s is changed", (part) => {
    const key = generateKey();
    const sealed = seal(FILE, key, BOUND);
    expect(says(join(sealed), key, BOUND)).toBe("opened");
    for (let bit = 0; bit < sealed[part].length * 8; bit++) {
      expect(says(join({ ...sealed, [part]: turned(sealed[part], bit) }), key, BOUND), `bit ${bit}`).toBe("decryption_failed");
    }
  });

  it("does not open with another key, not even with one that differs in a single bit", () => {
    const key = generateKey();
    const blob = join(seal(FILE, key));
    expect(says(blob, generateKey())).toBe("decryption_failed");
    for (let bit = 0; bit < 256; bit++) {
      const other = turned(Buffer.from(key, "base64"), bit).toString("base64");
      expect(says(blob, other), `bit ${bit}`).toBe("decryption_failed");
    }
  });

  it.each([
    ["another document type", buildAad("contract", FROM, UNTIL)],
    ["another first day", buildAad("check", "2026-07-31T00:00:00Z", UNTIL)],
    ["another last day", buildAad("check", FROM, "2027-09-01T00:00:00Z")],
    ["no first day", buildAad("check", null, UNTIL)],
    ["no last day", buildAad("check", FROM, null)],
    ["no facts at all", undefined],
  ])("does not open with %s than it was sealed with", (_what, facts) => {
    const key = generateKey();
    expect(says(join(seal(FILE, key, BOUND)), key, facts)).toBe("decryption_failed");
  });

  it("does not open with facts that it was never sealed with", () => {
    const key = generateKey();
    expect(says(join(seal(FILE, key)), key, BOUND)).toBe("decryption_failed");
  });

  it.each(["iv", "tag", "ciphertext"] as const)("does not open with the %s of another document of the same key", (part) => {
    const key = generateKey();
    const sealed = seal(FILE, key);
    const other = seal(randomBytes(FILE.length), key);
    expect(says(join({ ...sealed, [part]: other[part] }), key)).toBe("decryption_failed");
  });

  it("does not open when its end is cut off or something is added to it", () => {
    const key = generateKey();
    const blob = join(seal(FILE, key));
    expect(says(blob.subarray(0, blob.length - 1), key)).toBe("decryption_failed");
    expect(says(Buffer.concat([blob, Buffer.from([0])]), key)).toBe("decryption_failed");
    // Too short to hold a document at all.
    expect(says(join(seal(Buffer.alloc(0), key)), key)).toBe("invalid_blob");
  });
});

describe.each([
  { ...KIT, other: WEBSITE },
  { ...WEBSITE, other: KIT },
])("verifyIntent, for a file sealed in $order", ({ join, other }) => {
  /** The API's answer for that file: sealed whole, its commitment over the very text that is sent. */
  function answer(sealed: string, registered: string, more: Record<string, unknown> = {}) {
    return {
      intent_id: "vp_bothorders",
      issuer: "Example Company",
      issuer_verified: false,
      registered_at: "2026-08-02T00:00:00.000Z",
      status: "active",
      document_type: "check",
      commitment_version: 2,
      commitment_hash: commitmentHash(registered),
      encryption_version: 1,
      encrypted_payload: sealed,
      file_content_type: "application/pdf",
      file_size_bytes: FILE.length,
      split_key: false,
      end_cell: false,
      selective_disclosure: false,
      valid_from: null,
      valid_until: null,
      ...more,
    };
  }
  async function verify(body: unknown, key: string) {
    const fetch = vi.fn(async () => new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } }));
    const client = new ValidPayClient({ apiKey: "test_key", baseUrl: "https://api.example.test", fetch: fetch as unknown as typeof globalThis.fetch });
    return client.verifyIntent("vp_bothorders", key).then(
      (r) => ({ integrity: r.integrityVerified, same: r.document !== undefined && FILE.equals(Buffer.from(r.document.bytes)) }),
      (err: unknown) => {
        if (!(err instanceof ValidPayError)) throw err;
        return err.code;
      },
    );
  }

  it("gives back the very file, its commitment checked", async () => {
    const key = generateKey();
    const blob = join(seal(FILE, key)).toString("base64");
    expect(await verify(answer(blob, blob), key)).toEqual({ integrity: true, same: true });
  });

  it("refuses the same file in the other order than the one registered", async () => {
    const key = generateKey();
    const sealed = seal(FILE, key);
    const body = answer(other.join(sealed).toString("base64"), join(sealed).toString("base64"));
    expect(await verify(body, key)).toBe("integrity_failure");
  });

  it("refuses it once the document type or a date in the answer is another than the one bound to it", async () => {
    const key = generateKey();
    const blob = join(seal(FILE, key, BOUND)).toString("base64");
    const facts = { encryption_version: 2, valid_from: FROM, valid_until: UNTIL };
    expect(await verify(answer(blob, blob, facts), key)).toEqual({ integrity: true, same: true });
    for (const change of [{ document_type: "contract" }, { valid_from: null }, { valid_until: "2027-09-01T00:00:00Z" }]) {
      expect(await verify(answer(blob, blob, { ...facts, ...change }), key), JSON.stringify(change)).toBe("decryption_failed");
    }
  });
});
