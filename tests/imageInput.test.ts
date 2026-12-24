/**
 * Image → single-page PDF normalization (imageInput.ts).
 *
 * Proves: magic-byte detection ignores the extension; PNG/JPEG embed with ZERO
 * extra deps; WebP/TIFF/GIF go through the sharp peer; HEIC/Office/unknown
 * reject with a clear (non-crashing) error; a PDF passes through byte-identical;
 * and page geometry preserves aspect ratio inside a sane envelope.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import fsPromises from "node:fs/promises";
import sharp from "sharp";
import { PDFDocument } from "pdf-lib";
import {
  detectInputType,
  describeInputType,
  isStampable,
  normalizeToPdf,
  pageSizeForImage,
} from "../src/imageInput.js";
import { ValidPayError } from "../src/types.js";

/** A solid-color test image in the requested format, with known px dims. */
async function makeImage(
  fmt: "png" | "jpeg" | "webp" | "tiff" | "gif",
  width = 800,
  height = 1000,
): Promise<Uint8Array> {
  const base = sharp({
    create: { width, height, channels: 3, background: { r: 180, g: 190, b: 200 } },
  });
  const buf =
    fmt === "png"
      ? await base.png().toBuffer()
      : fmt === "jpeg"
        ? await base.jpeg().toBuffer()
        : fmt === "webp"
          ? await base.webp().toBuffer()
          : fmt === "tiff"
            ? await base.tiff().toBuffer()
            : await base.gif().toBuffer();
  return new Uint8Array(buf);
}

async function blankPdf(w = 612, h = 792): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  doc.addPage([w, h]);
  return doc.save();
}

describe("detectInputType (magic bytes, never the extension)", () => {
  it("recognizes each supported container by its leading bytes", async () => {
    expect(detectInputType(await blankPdf())).toBe("pdf");
    expect(detectInputType(await makeImage("png"))).toBe("png");
    expect(detectInputType(await makeImage("jpeg"))).toBe("jpeg");
    expect(detectInputType(await makeImage("webp"))).toBe("webp");
    expect(detectInputType(await makeImage("tiff"))).toBe("tiff");
    expect(detectInputType(await makeImage("gif"))).toBe("gif");
  });

  it("classifies a PDF with a leading preamble as pdf (spec tolerance)", () => {
    const pdf = new Uint8Array([0x0a, 0x20, 0x25, 0x50, 0x44, 0x46, 0x2d, 0x31]); // \n %PDF-1
    expect(detectInputType(pdf)).toBe("pdf");
  });

  it("flags HEIC (ftyp box) and Office/ZIP and unknown separately", () => {
    const heic = new Uint8Array([
      0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x68, 0x65, 0x69, 0x63,
    ]); // ....ftypheic
    expect(detectInputType(heic)).toBe("heic");
    const docx = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00]); // PK..
    expect(detectInputType(docx)).toBe("office-zip");
    expect(detectInputType(new Uint8Array([1, 2, 3, 4, 5]))).toBe("unknown");
  });

  it("what a file begins with says what it is, also when a whole PDF lies in it: a ZIP of two PDFs is no PDF", async () => {
    // A ZIP that holds its files as they are, not packed. (By the PDF's mark pdf-lib reads the last one of them alone.)
    const stored = (name: string, data: Uint8Array) => {
      const head = Buffer.alloc(30);
      head.write("PK\x03\x04", 0, "latin1");
      head.writeUInt16LE(10, 4);
      head.writeUInt32LE(data.length, 18);
      head.writeUInt32LE(data.length, 22);
      head.writeUInt16LE(name.length, 26);
      return Buffer.concat([head, Buffer.from(name), data]);
    };
    const pdf = await blankPdf();
    const zip = Buffer.concat([stored("first.pdf", pdf), stored("second.pdf", pdf)]);
    expect(zip.indexOf("%PDF-")).toBeLessThan(100);
    expect([detectInputType(zip), isStampable(zip)]).toEqual(["office-zip", false]); // Sealed whole, with a certificate.
    await expect(normalizeToPdf(zip)).rejects.toMatchObject({ code: "unsupported_file_type" });
    // So it is with a TAR, in which the first file begins at 512, and with a signed PDF in its envelope.
    const inTar = (name: string, data: Uint8Array) => {
      const head = Buffer.alloc(512);
      head.write(name);
      head.write("ustar", 257);
      return Buffer.concat([head, data, Buffer.alloc(512 - (data.length % 512))]);
    };
    const tar = Buffer.concat([inTar("first.pdf", pdf), inTar("second.pdf", pdf)]);
    const signed = Buffer.concat([Buffer.from("3082040006092a864886f70d010702a08203f1", "hex"), pdf]);
    expect([tar.indexOf("%PDF-"), signed.indexOf("%PDF-")]).toEqual([512, 19]);
    for (const file of [tar, signed]) expect([detectInputType(file), isStampable(file)]).toEqual(["unknown", false]);
    // Text before a PDF does not make it another file: a byte order mark, empty lines, a printer's job, what a program said.
    for (const before of ["\ufeff", "\r\n\t \f\n", "\x1b%-12345X@PJL ENTER LANGUAGE=PDF\r\n", "Warning: \u00e9t\u00e9\n\n"]) {
      expect(detectInputType(Buffer.concat([Buffer.from(before), pdf])), JSON.stringify(before)).toBe("pdf");
    }
    // Nor do control characters alone. (A file as an old Mac packed it goes on with its name: another file.)
    for (const before of ["\0", "\x04\r\n", "\x01\x02\x03"]) {
      expect(detectInputType(Buffer.concat([Buffer.from(before), pdf])), JSON.stringify(before)).toBe("pdf");
    }
    const packed = Buffer.alloc(128);
    packed[1] = packed.write("check.pdf", 2);
    expect(detectInputType(Buffer.concat([packed, pdf]))).toBe("unknown");
    // A picture with a PDF behind its first bytes is the picture, also where these could be text.
    expect(detectInputType(Buffer.concat([Buffer.from("GIF89a    "), pdf]))).toBe("gif");
    for (const type of ["png", "jpeg", "gif", "webp", "tiff"] as const) {
      expect(detectInputType(Buffer.concat([(await makeImage(type)).subarray(0, 16), pdf])), type).toBe(type);
    }
  });

  it("goes by CONTENT: PNG bytes labeled .pdf are still png; PDF bytes labeled .jpg are still pdf", async () => {
    // The detector only sees bytes — there is no filename to mislead it.
    const png = await makeImage("png");
    expect(detectInputType(png)).toBe("png");
    const pdf = await blankPdf();
    expect(detectInputType(pdf)).toBe("pdf");
  });
});

it("a colour profile with steps in a row, which keep sharp busy, is refused; any other is not", async () => {
  // As a WebP; and as a JPEG with more parts than a camera writes, which goes through sharp too.
  const red = () => sharp({ create: { width: 40, height: 30, channels: 3, background: "#d02020" } }).withIccProfile("p3");
  const jpeg = await red().jpeg().toBuffer();
  const crowd = Buffer.concat([jpeg.subarray(0, 2), ...Array.from({ length: 10_000 }, () => Buffer.from([0xff, 0xfe, 0, 2])), jpeg.subarray(2)]);
  for (const [type, file] of [["WEBP", await red().webp().toBuffer()], ["JPEG", crowd]] as const) {
    expect((await PDFDocument.load(await normalizeToPdf(file))).getPageCount()).toBe(1);
    // The first tag of its profile, under the name of such steps.
    const steps = Buffer.from(file);
    const profile = steps.indexOf("acsp") - 36;
    expect(profile).toBeGreaterThan(0);
    steps.write("D2B0", profile + 132, "latin1");
    await expect(normalizeToPdf(steps)).rejects.toMatchObject({
      code: "unsupported_file_type",
      message: expect.stringMatching(new RegExp(`^The ${type} image could not be decoded`)),
    });
  }
});

describe("pageSizeForImage (aspect ratio inside a sane envelope)", () => {
  it("preserves aspect ratio", () => {
    const s = pageSizeForImage(1000, 500);
    expect(s.width / s.height).toBeCloseTo(2, 5);
  });

  it("scales a huge photo DOWN so the long side stays bounded (≤ 14in)", () => {
    const s = pageSizeForImage(6000, 4000);
    expect(Math.max(s.width, s.height)).toBeLessThanOrEqual(1008 + 0.01);
    expect(s.width / s.height).toBeCloseTo(1.5, 5);
  });

  it("scales a tiny icon UP so a 1in QR still fits", () => {
    const s = pageSizeForImage(120, 120);
    expect(Math.min(s.width, s.height)).toBeGreaterThanOrEqual(288 - 0.01);
  });

  it("an extreme banner keeps its short side ≥ 4in (aspect preserved, long side grows)", () => {
    const s = pageSizeForImage(6000, 300);
    expect(Math.min(s.width, s.height)).toBeGreaterThanOrEqual(288 - 0.01);
    expect(s.width / s.height).toBeCloseTo(20, 4);
  });
});

describe("normalizeToPdf", () => {
  it("returns PDF bytes UNCHANGED (byte-identical passthrough)", async () => {
    const pdf = await blankPdf();
    const out = await normalizeToPdf(pdf);
    expect(out).toBe(pdf); // same reference — untouched path
  });

  it.each(["png", "jpeg"] as const)(
    "embeds a %s as a valid single-page PDF with ZERO extra deps",
    async (fmt) => {
      const img = await makeImage(fmt, 800, 1000);
      const out = await normalizeToPdf(img);
      const doc = await PDFDocument.load(out);
      expect(doc.getPageCount()).toBe(1);
      const { width, height } = doc.getPage(0).getSize();
      expect(width / height).toBeCloseTo(0.8, 3); // 800/1000
    },
  );

  it.each(["webp", "tiff", "gif"] as const)(
    "transcodes a %s through sharp into a valid single-page PDF",
    async (fmt) => {
      const img = await makeImage(fmt, 900, 600);
      const out = await normalizeToPdf(img);
      const doc = await PDFDocument.load(out);
      expect(doc.getPageCount()).toBe(1);
      expect(doc.getPage(0).getSize().width / doc.getPage(0).getSize().height).toBeCloseTo(1.5, 2);
    },
  );

  it.each(["webp", "gif"] as const)("a damaged %s is refused with a code, as a damaged PNG is", async (fmt) => {
    const img = await makeImage(fmt, 900, 600);
    await expect(normalizeToPdf(img.subarray(0, 40))).rejects.toMatchObject({
      name: "ValidPayError",
      code: "unsupported_file_type",
      message: expect.stringContaining(`The ${fmt.toUpperCase()} image could not be decoded`),
    });
  });

  it("rejects HEIC with a clear, non-crashing error naming the supported types", async () => {
    const heic = new Uint8Array([
      0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x68, 0x65, 0x69, 0x63,
    ]);
    await expect(normalizeToPdf(heic)).rejects.toMatchObject({ code: "unsupported_file_type" });
    await expect(normalizeToPdf(heic)).rejects.toThrow(/HEIC/i);
  });

  it("rejects an Office/ZIP document with a convert-to-PDF hint", async () => {
    const docx = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x06, 0x00]);
    const err = await normalizeToPdf(docx).catch((e) => e);
    expect(err).toBeInstanceOf(ValidPayError);
    expect((err as ValidPayError).code).toBe("unsupported_file_type");
    expect((err as ValidPayError).message).toMatch(/convert it to PDF/i);
  });

  it("rejects unrecognized bytes with the supported-types list (mentions PDF)", async () => {
    await expect(normalizeToPdf(new Uint8Array([1, 2, 3, 4, 5, 6]))).rejects.toThrow(/PDF/);
  });

  it("rejects empty input", async () => {
    await expect(normalizeToPdf(new Uint8Array(0))).rejects.toMatchObject({
      code: "invalid_argument",
    });
  });

  it("writes NO temp files while normalizing an image (transit-only)", async () => {
    const targets: Array<[object, string]> = [
      [fs, "writeFile"],
      [fs, "writeFileSync"],
      [fs, "createWriteStream"],
      [fs, "mkdtemp"],
      [fs, "mkdtempSync"],
      [fsPromises, "writeFile"],
      [fsPromises, "mkdtemp"],
    ];
    const spies = targets.map(([o, n]) => vi.spyOn(o as never, n as never));
    try {
      await normalizeToPdf(await makeImage("png"));
      await normalizeToPdf(await makeImage("webp")); // sharp path too
      for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });
});

describe("describeInputType", () => {
  it("gives human labels", () => {
    expect(describeInputType("png")).toBe("PNG image");
    expect(describeInputType("pdf")).toBe("PDF");
    expect(describeInputType("webp")).toBe("WebP image");
  });
});
