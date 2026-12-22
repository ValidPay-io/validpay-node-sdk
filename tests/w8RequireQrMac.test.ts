import { describe, it, expect } from "vitest";
import { PDFDocument } from "pdf-lib";
import { buildVerifyUrl, embedQr } from "../src/pdf.js";

/**
 * W8 (Dec 22): `requireQrMac`, off by default (today's behaviour). On, a link
 * or a stamped QR without the anti-fake code is refused with the typed error
 * qr_mac_required (the kit's existing sentence for a bad code), never built.
 */
const CODE = "X6n5UyGi";

async function blankPdf(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  doc.addPage([612, 792]);
  return doc.save();
}

describe("requireQrMac (W8)", () => {
  it("by default a link without the code is still built, as today", () => {
    expect(buildVerifyUrl("vp_x", "deadbeef")).toBe("https://verify.keyhalve.com/verify/vp_x#key=deadbeef");
  });

  it("on, a link without the code is refused with qr_mac_required", () => {
    expect(() => buildVerifyUrl("vp_x", "deadbeef", { requireQrMac: true })).toThrow(
      expect.objectContaining({
        code: "qr_mac_required",
        message: "qrMac must be the creation response's qr_mac (8–16 chars of [A-Za-z0-9_-])",
      }),
    );
  });

  it("on, with the code, the link is unchanged (either form)", () => {
    expect(buildVerifyUrl("vp_x", "deadbeef", { qrMac: CODE, requireQrMac: true })).toBe(
      buildVerifyUrl("vp_x", "deadbeef", { qrMac: CODE }),
    );
    expect(buildVerifyUrl("vp_x", "deadbeef", { qrMac: CODE, tenant: "validpay", requireQrMac: true })).toBe(
      `https://verify.keyhalve.com/verify/vp_x?t=validpay&m=${CODE}#key=deadbeef`,
    );
  });

  it("embedQr passes it on: no stamped QR without the code", async () => {
    await expect(
      embedQr(await blankPdf(), {
        retrievalId: "vp_x",
        key: "deadbeef",
        placement: { x: 36, y: 36, width: 90 },
        requireQrMac: true,
      }),
    ).rejects.toMatchObject({ code: "qr_mac_required" });
  });

  it("embedQr by default still stamps without the code, as today", async () => {
    const out = await embedQr(await blankPdf(), {
      retrievalId: "vp_x",
      key: "deadbeef",
      placement: { x: 36, y: 36, width: 90 },
    });
    expect(out.byteLength).toBeGreaterThan(0);
  });
});
