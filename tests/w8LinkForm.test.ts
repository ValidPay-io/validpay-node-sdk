import { describe, it, expect, vi } from "vitest";
import { generateKeyPairSync, sign as nodeSign } from "node:crypto";
import { ValidPayClient } from "../src/client.js";
import { buildVerifyUrl } from "../src/pdf.js";
import { commitmentHash, encrypt, generateKey, splitKeyPieces } from "../src/crypto.js";

/**
 * W8 (Dec 22): ONE link form in every kit, behind the option `tenant`.
 *  - Default (no tenant): today's link, byte for byte:
 *      https://verify.keyhalve.com/verify/<id>?m=<code>#key=<key>
 *  - tenant "validpay": the API's own form (ValidPay-API src/services/endCell.ts):
 *      https://verify.keyhalve.com/verify/<id>?t=validpay&m=<code>#key=<key>
 * Both carry the same id, code and key, so both verify with this kit's verifier.
 * (embedQr with tenant "validpay" is read back from the stamped QR in
 * tests/brandedQrEmbed.test.ts.)
 */
function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

const CODE = "X6n5UyGi";

function world() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const spkiB64 = (publicKey.export({ format: "der", type: "spki" }) as Buffer).toString("base64");
  const fullKey = generateKey();
  const [shareA, railPiece, platformPiece] = splitKeyPieces(fullKey, 2) as [string, string, string];
  const payload = { invoice: 42 };
  const blob = encrypt(JSON.stringify(payload), fullKey);
  const railSig = nodeSign(
    null,
    Buffer.from(`keyhalve-rail.v1\nvp_mac\nkeyhalve\n${railPiece}`, "utf8"),
    privateKey,
  ).toString("base64");
  return { spkiB64, shareA, railPiece, platformPiece, payload, blob, railSig };
}

/** The rail answers only for the issued code, as the real rail does. */
function fetchFor(w: ReturnType<typeof world>) {
  return vi.fn(async (url: string) => {
    const u = String(url);
    if (u.includes("rail.example.test")) {
      if (!u.endsWith(`/v1/piece/vp_mac?m=${CODE}`)) {
        return jsonResponse(403, { error: u.includes("?m=") ? "mac_invalid" : "mac_required" });
      }
      return jsonResponse(200, {
        intent_id: "vp_mac",
        holder: "keyhalve",
        piece: w.railPiece,
        sig: w.railSig,
        alg: "ed25519",
      });
    }
    if (u.endsWith("/fragment")) {
      return jsonResponse(200, {
        intent_id: "vp_mac",
        end_cell: true,
        holders: ["platform"],
        pieces: { platform: w.platformPiece },
      });
    }
    return jsonResponse(200, {
      intent_id: "vp_mac",
      encrypted_payload: w.blob,
      issuer: "Acme",
      issuer_verified: true,
      registered_at: "2026-07-01T00:00:00Z",
      status: "active",
      end_cell: true,
      commitment_hash: commitmentHash(w.blob),
      commitment_version: 2,
    });
  });
}

/** What a scanner gets out of a verify link: the id, the `m` code wherever it sits, the key. */
function readLink(link: string): { id: string; qrMac: string | undefined; key: string } {
  const u = new URL(link);
  const id = decodeURIComponent(u.pathname.split("/").pop()!);
  const key = new URLSearchParams(u.hash.slice(1)).get("key")!;
  return { id, qrMac: u.searchParams.get("m") ?? undefined, key };
}

describe("one link form behind `tenant` (W8)", () => {
  it("the default output is today's link, byte for byte", () => {
    expect(buildVerifyUrl("vp_mac", "ab+cd/ef==", { qrMac: CODE })).toBe(
      `https://verify.keyhalve.com/verify/vp_mac?m=${CODE}#key=ab-cd_ef`,
    );
  });

  it('tenant "validpay" writes the API\'s own form', () => {
    expect(buildVerifyUrl("vp_mac", "ab+cd/ef==", { qrMac: CODE, tenant: "validpay" })).toBe(
      `https://verify.keyhalve.com/verify/vp_mac?t=validpay&m=${CODE}#key=ab-cd_ef`,
    );
  });

  for (const [name, opts] of [
    ["default form", { qrMac: CODE }],
    ["API form", { qrMac: CODE, tenant: "validpay" }],
  ] as const) {
    it(`a ${name} link verifies with this kit's verifier`, async () => {
      const w = world();
      const link = buildVerifyUrl("vp_mac", w.shareA, opts);
      const read = readLink(link);
      expect(read).toEqual({ id: "vp_mac", qrMac: CODE, key: expect.any(String) });
      const client = new ValidPayClient({
        apiKey: "k",
        baseUrl: "https://api.example.test",
        railBaseUrl: "https://rail.example.test",
        railPublicKeySpki: w.spkiB64,
        fetch: fetchFor(w) as unknown as typeof fetch,
      });
      const result = await client.verifyIntent(read.id, read.key, { qrMac: read.qrMac });
      expect(result.payload).toEqual(w.payload);
    });
  }

  it("a link that lost its code does not verify (the fixture's rail checks it)", async () => {
    const w = world();
    const read = readLink(buildVerifyUrl("vp_mac", w.shareA, { tenant: "validpay" }));
    const client = new ValidPayClient({
      apiKey: "k",
      baseUrl: "https://api.example.test",
      railBaseUrl: "https://rail.example.test",
      railPublicKeySpki: w.spkiB64,
      fetch: fetchFor(w) as unknown as typeof fetch,
    });
    await expect(client.verifyIntent(read.id, read.key, { qrMac: read.qrMac })).rejects.toMatchObject({
      code: "qr_mac_required",
    });
  });
});
