/**
 * A photo on its page (src/photoPage.ts): as it is meant to be seen, its picture as it
 * came, and nothing else of its file. What is meant to be seen is sharp's reading of it.
 */
import { decodePDFRawStream, PDFArray, PDFDocument, PDFName, PDFRawStream } from "pdf-lib";
import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { normalizeToPdf, pageSizeForImage } from "../src/imageInput.js";

/** Three fields by two, each of its own grey, as a phone stores a photo. */
const FIELD = 64;
const [ACROSS, DOWN] = [3, 2];
const [WIDTH, HEIGHT] = [ACROSS * FIELD, DOWN * FIELD];
const SHADES = [20, 60, 100, 140, 180, 220];
const fields = () => {
  const shade = (n: number) => SHADES[Math.floor(n / WIDTH / FIELD) * ACROSS + Math.floor((n % WIDTH) / FIELD)]!;
  return sharp(Buffer.from(Array.from({ length: WIDTH * HEIGHT }, (_, n) => shade(n))), { raw: { width: WIDTH, height: HEIGHT, channels: 1 } });
};

/** One part of a JPEG: its kind, its length, and what it says. */
function part(kind: number, says: string | Buffer): Buffer {
  const body = Buffer.isBuffer(says) ? says : Buffer.from(says, "latin1");
  const head = Buffer.from([0xff, kind, 0, 0]);
  head.writeUInt16BE(body.length + 2, 2);
  return Buffer.concat([head, body]);
}
/** The photo with these behind its first two bytes. */
const withParts = (jpeg: Buffer, ...parts: Buffer[]) => Buffer.concat([jpeg.subarray(0, 2), ...parts, jpeg.subarray(2)]);
/** What a phone writes of how its photo is meant to be seen: with the small end of a number
 *  first; or with the large one, and behind its maker's name (which begins with a 6 here). */
const seenBy = (orientation: number, smallEndFirst = true) =>
  part(0xe1, smallEndFirst
    ? `Exif\0\0II*\0\x08\0\0\0\x01\0\x12\x01\x03\0\x01\0\0\0${String.fromCharCode(orientation)}\0\0\0\0\0\0\0`
    : `Exif\0\0MM\0*\0\0\0\x08\0\x02\x01\x0f\0\x02\0\0\0\x02\0\x06\0\0\x01\x12\0\x03\0\0\0\x01\0${String.fromCharCode(orientation)}\0\0\0\0\0\0`);
/** From its first table on, to its end: the pixels, as the camera packed them. */
const pixels = (jpeg: Buffer) => jpeg.subarray(jpeg.indexOf(Buffer.from([0xff, 0xdb, 0x00])));
/** In a memory of its own, and as a piece of a larger one. */
const byItself = (file: Buffer) => new Uint8Array(file);
const inALargerOne = (file: Buffer) => new Uint8Array(Buffer.concat([Buffer.alloc(57, 1), file, Buffer.alloc(9, 1)])).subarray(57, 57 + file.length);

/** The one page: its size, what is drawn on it, and the picture. */
async function pageOf(pdf: Uint8Array) {
  const doc = await PDFDocument.load(pdf);
  expect(doc.getPageCount()).toBe(1);
  const page = doc.getPage(0);
  const text = (stream: unknown) => Buffer.from(decodePDFRawStream(stream as PDFRawStream).decode()).toString("latin1");
  const contents = page.node.Contents();
  const drawn = contents instanceof PDFArray ? contents.asArray().map((ref) => text(doc.context.lookup(ref))).join("\n") : text(contents);
  const pictures = page.node.Resources()!.lookup(PDFName.of("XObject")) as unknown as { values(): unknown[] };
  expect(pictures.values()).toHaveLength(1);
  const picture = doc.context.lookup(pictures.values()[0] as never) as PDFRawStream;
  const says = (name: string) => picture.dict.lookup(PDFName.of(name));
  const colours = says("ColorSpace");
  const profile = colours instanceof PDFArray ? (colours.lookup(1) as PDFRawStream) : null;
  return {
    size: page.getSize(),
    drawn,
    bytes: Buffer.from(picture.contents),
    packed: String(says("Filter")),
    pixels: [Number(String(says("Width"))), Number(String(says("Height")))],
    decode: says("Decode") === undefined ? null : String(says("Decode")),
    transform: says("DecodeParms") === undefined ? null : String(says("DecodeParms")).replace(/\s+/g, " "),
    colours: String(profile ? (colours as PDFArray).get(0) : colours),
    profile: profile && { bytes: Buffer.from(decodePDFRawStream(profile).decode()), colours: String(profile.dict.lookup(PDFName.of("N"))) },
  };
}
const made = async (file: Uint8Array) => pageOf(await normalizeToPdf(file));

describe("a photo on its page", () => {
  it.each([undefined, 1, 2, 3, 4, 5, 6, 7, 8])("as it is meant to be seen (Orientation %s), its picture as it came", async (orientation) => {
    const plain = await fields().jpeg({ quality: 100 }).toBuffer();
    // What every program shows, by sharp's own reading of the Orientation.
    const jpeg = orientation ? withParts(plain, seenBy(orientation)) : plain;
    expect((await sharp(jpeg).metadata()).orientation).toBe(orientation);
    const { data, info } = await sharp(jpeg).rotate().raw().toBuffer({ resolveWithObject: true });
    expect([info.width, info.height]).toEqual((orientation ?? 1) > 4 ? [HEIGHT, WIDTH] : [WIDTH, HEIGHT]);

    const page = await made(byItself(jpeg));
    expect([page.packed, page.pixels, pixels(page.bytes).equals(pixels(jpeg))]).toEqual(["/DCTDecode", [WIDTH, HEIGHT], true]);
    expect(page.size).toEqual(pageSizeForImage(info.width, info.height));
    // The same is on the page: the middle of every field, taken through the matrix.
    const [a, b, c, d, e, f] = /q\s+([-\d.\s]+?) cm\s+\/\S+ Do\s+Q/.exec(page.drawn)![1]!.split(/\s+/).map(Number) as [number, number, number, number, number, number];
    const seen: number[] = [];
    for (let row = 0; row < DOWN; row++) {
      for (let column = 0; column < ACROSS; column++) {
        const [x, y] = [(column + 0.5) / ACROSS, 1 - (row + 0.5) / DOWN];
        const [right, up] = [(a * x + c * y + e) / page.size.width, (b * x + d * y + f) / page.size.height];
        const at = Math.floor((1 - up) * info.height) * info.width + Math.floor(right * info.width);
        seen.push(Math.round(data[at * info.channels]! / 10) * 10);
      }
    }
    expect(seen).toEqual(SHADES);
    // And it covers the page, to its edges.
    const corners = [[0, 0], [0, 1], [1, 0], [1, 1]].map(([x, y]) => [(a * x! + c * y! + e) / page.size.width, (b * x! + d * y! + f) / page.size.height].map((share) => Math.round(share * 1000) / 1000 + 0));
    expect(corners.map(String).sort()).toEqual(["0,0", "0,1", "1,0", "1,1"]);

    // The large end of its numbers first; a fill byte that is not 0; and as a piece of a larger memory.
    const other = orientation ? seenBy(orientation, false) : part(0xfe, "nothing");
    if (orientation) other[9] = 0xff;
    const again = await made(inALargerOne(withParts(plain, other)));
    expect([again.size, again.bytes.equals(page.bytes), again.drawn.replace(/\/\S+ Do/, "")]).toEqual([page.size, true, page.drawn.replace(/\/\S+ Do/, "")]);
  });

  it("nothing goes with it of what its file says beside: with what, when, where, a second picture", async () => {
    const plain = withParts(await fields().jpeg({ quality: 100 }).toBuffer(), seenBy(6));
    const jpeg = Buffer.concat([
      withParts(
        plain,
        part(0xe0, "JFIF\0\x01\x02\0\0\x01\0\x01\x02\x02HIDDEN small"), // 2 x 2 small pixels
        part(0xe0, "JFXX\0\x10HIDDEN"),
        part(0xe1, "http://ns.adobe.com/xap/1.0/\0<x:xmpmeta>HIDDEN</x:xmpmeta>"),
        part(0xe2, "MPF\0HIDDEN"),
        part(0xe5, "HIDDEN"),
        part(0xed, "Photoshop 3.0\0HIDDEN"),
        part(0xee, "HIDDEN"),
        part(0xef, "HIDDEN"),
        part(0xfe, "HIDDEN"),
        Buffer.from([0xff, 0xff]), // Bytes that only fill up may stand before a part.
      ),
      plain,
      Buffer.from("HIDDEN film"),
    ]);
    expect(await sharp(jpeg).metadata()).toMatchObject({ orientation: 6, width: WIDTH, height: HEIGHT });
    const pdf = Buffer.from(await normalizeToPdf(byItself(jpeg)));
    expect([jpeg.includes("HIDDEN"), pdf.includes("HIDDEN"), pdf.includes("Exif")]).toEqual([true, false, false]);
    const [page, same] = [await pageOf(pdf), await made(byItself(plain))];
    expect([page.size, page.bytes.equals(same.bytes), pixels(page.bytes).equals(pixels(plain))]).toEqual([same.size, true, true]);

    // One as a phone writes it.
    const phone = await fields()
      .withExif({ IFD0: { Make: "PHONEMAKER", Model: "PHONEMODEL" }, IFD2: { DateTimeOriginal: "2026:12:23 10:11:12" }, IFD3: { GPSLatitudeRef: "N", GPSLatitude: "41/1 52/1 1234/100" } })
      .jpeg().toBuffer();
    const sealed = Buffer.from(await normalizeToPdf(byItself(phone)));
    for (const word of ["PHONEMAKER", "PHONEMODEL", "2026:12:23"]) expect([phone.includes(word), sealed.includes(word)], word).toEqual([true, false]);
  });

  it.each([
    ["one that no program knows", "II*\0\x08\0\0\0\x01\0\x12\x01\x03\0\x01\0\0\0\x09\0\0\0\0\0\0\0"],
    ["a header that lies behind the end", "II*\0\xff\xff\0\0\x01\0\x12\x01\x03\0\x01\0\0\0\x06\0\0\0\0\0\0\0"],
    ["more entries than there are", "II*\0\x08\0\0\0\xff\xff\x0f\x01\x02\0\x01\0\0\0\0\0\0\0"],
    ["cut off", "II*"],
    ["nothing at all", ""],
  ])("an Orientation that says nothing: %s", async (_what, tiff) => {
    const plain = await fields().jpeg({ quality: 100 }).toBuffer();
    const page = await made(byItself(withParts(plain, part(0xe1, `Exif\0\0${tiff}`))));
    const same = await made(byItself(plain));
    expect([page.size, page.bytes.equals(same.bytes)]).toEqual([pageSizeForImage(WIDTH, HEIGHT), true]);
  });

  it("the ways cameras pack them: in several passes, and with marks to begin again", async () => {
    const passes = await fields().jpeg({ progressive: true }).toBuffer();
    expect(passes.toString("latin1").split("\xff\xda").length).toBeGreaterThan(3);
    // Two small pictures side by side. After the mark every pixel is counted from nothing again: so the second says what the first says.
    const one = await sharp({ create: { width: 8, height: 8, channels: 3, background: "#c8c8c8" } }).toColourspace("b-w").jpeg().toBuffer();
    const [frame, scan] = [one.indexOf(Buffer.from([0xff, 0xc0, 0x00, 0x0b])), one.indexOf(Buffer.from([0xff, 0xda, 0x00, 0x08]))];
    const [head, itsPixels] = [Buffer.from(one.subarray(0, scan)), one.subarray(scan + 10, one.length - 2)];
    head.writeUInt16BE(16, frame + 7);
    const again = Buffer.concat([head, part(0xdd, "\0\x01"), one.subarray(scan, scan + 10), itsPixels, Buffer.from([0xff, 0xd0]), itsPixels, Buffer.from([0xff, 0xd9])]);
    expect(await sharp(again).metadata()).toMatchObject({ width: 16, height: 8, channels: 1 });
    for (const jpeg of [passes, again]) {
      const page = await made(byItself(jpeg));
      expect([page.packed, pixels(page.bytes).equals(pixels(jpeg))]).toEqual(["/DCTDecode", true]);
    }
  });

  it("its colours are told to the viewer: a phone's red is a stronger one than the usual", async () => {
    const red = { create: { width: 60, height: 40, channels: 3 as const, background: "#d02020" } };
    const jpeg = await sharp(red).withIccProfile("p3").jpeg().toBuffer();
    const { icc } = await sharp(jpeg).metadata();
    expect(icc!.length).toBeGreaterThan(200);
    const page = await made(byItself(jpeg));
    expect([page.colours, page.profile!.bytes.equals(icc!), page.profile!.colours, page.bytes.includes("ICC_PROFILE")]).toEqual(["/ICCBased", true, "3", true]);

    // A large one comes in pieces, in any order.
    const unsaid = await sharp(red).jpeg().toBuffer();
    const piece = (n: number, of: number, bytes: Buffer) => part(0xe2, Buffer.concat([Buffer.from("ICC_PROFILE\0", "latin1"), Buffer.from([n, of]), bytes]));
    const [first, second] = [icc!.subarray(0, 150), icc!.subarray(150)];
    const inTwo = await made(byItself(withParts(unsaid, piece(2, 2, second), piece(1, 2, first))));
    expect(inTwo.profile!.bytes.equals(icc!)).toBe(true);

    // Without one, with one that is not whole, and with one for other colours than its own: the usual ones.
    const other = Buffer.from(icc!);
    other.write("CMYK", 16, "latin1");
    const none = Buffer.from(icc!);
    none.write("none", 36, "latin1");
    for (const parts of [[], [piece(1, 2, first)], [piece(1, 2, first), piece(1, 2, first), piece(2, 2, second)], [piece(1, 1, first)], [piece(1, 1, other)], [piece(1, 1, none)], [piece(1, 1, icc!.subarray(0, 40))]]) {
      const usual = await made(byItself(withParts(unsaid, ...parts)));
      expect([usual.colours, usual.profile]).toEqual(["/DeviceRGB", null]);
    }
    const grey = await made(byItself(await fields().toColourspace("b-w").jpeg().toBuffer()));
    expect([grey.colours, grey.decode]).toEqual(["/DeviceGray", null]);
  });

  it("one whose three colours are red, green and blue themselves: the viewer is told", async () => {
    const jpeg = await sharp({ create: { width: 64, height: 48, channels: 3, background: "#d02020" } }).jpeg({ chromaSubsampling: "4:4:4" }).toBuffer();
    expect((await made(byItself(jpeg))).transform).toBeNull();
    // Their names say it, in the frame and in the scan.
    const [frame, scan] = [jpeg.indexOf(Buffer.from([0xff, 0xc0, 0x00])), jpeg.indexOf(Buffer.from([0xff, 0xda, 0x00]))];
    [..."RGB"].forEach((name, n) => {
      jpeg.write(name, frame + 10 + 3 * n, "latin1");
      jpeg.write(name, scan + 5 + 2 * n, "latin1");
    });
    expect((await made(byItself(jpeg))).transform).toBe("<< /ColorTransform 0 >>");
    // But JFIF's mark goes before their names, in every program.
    const marked = withParts(jpeg, part(0xe0, "JFIF\0\x01\x02\0\0\x01\0\x01\0\0"));
    expect((await made(byItself(marked))).transform).toBeNull();
  });

  it("one in four inks, for print: as before, but upright", async () => {
    const jpeg = withParts(await sharp({ create: { width: 90, height: 60, channels: 3, background: "#d02020" } }).toColourspace("cmyk").jpeg().toBuffer(), seenBy(8), part(0xfe, "HIDDEN"));
    expect(await sharp(jpeg).metadata()).toMatchObject({ channels: 4, orientation: 8 });
    const page = await made(byItself(jpeg));
    expect([page.colours, page.decode, page.size, page.bytes.includes("HIDDEN")]).toEqual(["/DeviceCMYK", "[ 1 0 1 0 1 0 1 0 ]", pageSizeForImage(60, 90), false]);
  });

  it("one with more parts than a camera writes: through sharp, and upright too", async () => {
    const crowd = withParts(await fields().jpeg({ quality: 100 }).toBuffer(), seenBy(6), ...Array.from({ length: 10_000 }, () => part(0xfe, "")));
    const page = await made(byItself(crowd));
    expect([page.packed, page.pixels, page.size]).toEqual(["/FlateDecode", [HEIGHT, WIDTH], pageSizeForImage(HEIGHT, WIDTH)]);
  });

  it("a damaged one is refused", async () => {
    const jpeg = withParts(await fields().jpeg({ quality: 100 }).toBuffer(), seenBy(6));
    // Its first bytes; its end cut off; and three whose frame says what is not so (12 bits a
    // colour; packed without a loss; no height), which sharp does not believe either.
    const [twelve, lossless, flat] = [Buffer.from(jpeg), Buffer.from(jpeg), Buffer.from(jpeg)];
    const frame = jpeg.indexOf(Buffer.from([0xff, 0xc0, 0x00]));
    twelve[frame + 4] = 12;
    lossless[frame + 1] = 0xc3;
    flat.writeUInt16BE(0, frame + 5);
    for (const file of [Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]), jpeg.subarray(0, jpeg.length - 200), twelve, lossless, flat]) {
      await expect(normalizeToPdf(byItself(file))).rejects.toMatchObject({
        name: "ValidPayError",
        code: "unsupported_file_type",
        message: expect.stringMatching(/^The JPEG image could not be decoded/),
      });
    }
  });
});

it("a WebP is turned as it is meant to be seen, too", async () => {
  const webp = await fields().webp({ lossless: true }).withMetadata({ orientation: 6 }).toBuffer();
  expect((await sharp(webp).metadata()).orientation).toBe(6);
  const page = await made(byItself(webp));
  expect([page.pixels, page.size]).toEqual([[HEIGHT, WIDTH], pageSizeForImage(HEIGHT, WIDTH)]);
});
