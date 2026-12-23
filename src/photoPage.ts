/**
 * A photo (a JPEG) on its page: as it is meant to be seen, its picture as it came, and
 * nothing else of its file.
 *
 * A phone stores a photo as its sensor saw it, and writes down how it is meant to be seen
 * (EXIF, Orientation). Every program that shows the file follows that. A PDF does not: a
 * page photographed with the phone held upright would lie on its side.
 *
 * Beside the picture the file also says with what it was taken, when, and where. The PDF
 * is handed out: none of that goes into it.
 *
 * pdf-lib is handed in, not imported: it is an optional peer dependency.
 */

/** What this asks of pdf-lib. */
export interface PdfLibForPhotos {
  PDFDocument: { create(): Promise<PdfOfAPhoto> };
  pushGraphicsState(): unknown;
  popGraphicsState(): unknown;
  concatTransformationMatrix(a: number, b: number, c: number, d: number, e: number, f: number): unknown;
  drawObject(name: unknown): unknown;
}
interface PdfOfAPhoto {
  context: {
    stream(contents: Uint8Array, dict: Record<string, unknown>): unknown;
    flateStream(contents: Uint8Array, dict: Record<string, unknown>): unknown;
    register(object: unknown): unknown;
  };
  addPage(size: [number, number]): {
    node: { newXObject(tag: string, ref: unknown): unknown };
    pushOperators(...operators: unknown[]): void;
  };
  save(): Promise<Uint8Array>;
}

/** A part of a JPEG begins with 0xff and its kind; then come its length and what it says. */
type Part = Uint8Array;
const END = 0xd9;
const SCAN = 0xda;
const COMMENT = 0xfe;
/** (A few dozen, or some hundred with a large colour profile.) */
const MOST_PARTS = 10_000;

/** A JPEG in its parts, up to the end of the picture. (Behind that a phone may write more:
 *  a second picture, a film.) */
function partsOf(jpeg: Uint8Array): Part[] {
  const parts = [jpeg.subarray(0, 2)];
  for (let at = 2; ; ) {
    while (jpeg[at + 1] === 0xff) at++; // Bytes that only fill up may stand before a part.
    const kind = jpeg[at + 1];
    if (jpeg[at] !== 0xff || kind === undefined || parts.length === MOST_PARTS) {
      throw new Error("the parts of this JPEG cannot be read");
    }
    if (kind === END) return [...parts, jpeg.subarray(at, at + 2)];
    let next = at + 2 + (jpeg[at + 2] ?? 0) * 256 + (jpeg[at + 3] ?? 0);
    if (kind === SCAN) next = endOfPixels(jpeg, next);
    parts.push(jpeg.subarray(at, next));
    at = next;
  }
}

/** The pixels say no length: they go up to the next 0xff that is none of theirs. (Behind
 *  one of theirs stands 0, or 0xd0 to 0xd7.) */
function endOfPixels(jpeg: Uint8Array, from: number): number {
  for (let at = jpeg.indexOf(0xff, from); at !== -1; at = jpeg.indexOf(0xff, at + 2)) {
    const after = jpeg[at + 1]!;
    if (after !== 0 && !(after >= 0xd0 && after <= 0xd7)) return at;
  }
  throw new Error("this JPEG has no end");
}

const says = (part: Part, name: string) => [...name].every((letter, n) => part[4 + n] === letter.charCodeAt(0));
const isJfif = (part: Part) => part[1] === 0xe0 && says(part, "JFIF\0");

/** The picture, and what says how its numbers are meant: JFIF's mark (without a small
 *  picture in it), its colour profile, Adobe's mark. Of what else is written beside it,
 *  nothing. */
function isThePicture(part: Part): boolean {
  const kind = part[1]!;
  if (kind === 0xe0) return isJfif(part) && part.length === 18;
  if (kind === 0xe2) return says(part, "ICC_PROFILE\0");
  if (kind === 0xee) return says(part, "Adobe");
  return kind !== COMMENT && !(kind > 0xe0 && kind <= 0xef);
}

function joined(parts: Part[]): Uint8Array {
  const whole = new Uint8Array(parts.reduce((length, part) => length + part.length, 0));
  let at = 0;
  for (const part of parts) {
    whole.set(part, at);
    at += part.length;
  }
  return whole;
}

type Matrix = readonly [a: number, b: number, c: number, d: number, e: number, f: number];
const AS_STORED: Matrix = [1, 0, 0, 1, 0, 0];
/** By the Orientation, where the picture goes on a page of 1 by 1. (From 5 on it was stored
 *  on its side.) */
const SEEN: Record<number, Matrix> = {
  2: [-1, 0, 0, 1, 1, 0],
  3: [-1, 0, 0, -1, 1, 1],
  4: [1, 0, 0, -1, 0, 1],
  5: [0, -1, -1, 0, 1, 1],
  6: [0, -1, 1, 0, 0, 1],
  7: [0, 1, 1, 0, 0, 0],
  8: [0, 1, -1, 0, 1, 0],
};

/** The Orientation. What the EXIF part says is a small TIFF: which end of a number comes
 *  first, where its header lies, and there one entry of 12 bytes for each thing said. */
function orientationOf(parts: Part[]): number | undefined {
  const exif = parts.find((part) => part[1] === 0xe1 && says(part, "Exif\0"));
  if (!exif || exif.length < 10) return undefined;
  const tiff = new DataView(exif.buffer, exif.byteOffset + 10, exif.length - 10);
  try {
    const little = tiff.getUint16(0) === 0x4949;
    const header = tiff.getUint32(4, little);
    for (let n = 0; n < tiff.getUint16(header, little); n++) {
      const entry = header + 2 + 12 * n;
      if (tiff.getUint16(entry, little) === 0x0112) return tiff.getUint16(entry + 8, little);
    }
  } catch {
    // It ends before it has said it: as if it said nothing.
  }
  return undefined;
}

/** By the number of its colours: what a viewer takes them for, and what a profile for them
 *  is called. */
const COLOURS: Record<number, { space: string; profile?: string }> = {
  1: { space: "DeviceGray", profile: "GRAY" },
  3: { space: "DeviceRGB", profile: "RGB " },
  4: { space: "DeviceCMYK" },
};

/** Its colour profile, from the parts that it is cut into. None when a piece is missing, or
 *  when it is no profile for this many colours. */
function profileOf(parts: Part[], name: string | undefined): Uint8Array | undefined {
  // (Each piece says which one it is, and of how many.)
  const pieces = parts.filter((part) => part[1] === 0xe2 && says(part, "ICC_PROFILE\0")).sort((a, b) => a[16]! - b[16]!);
  if (pieces.some((piece, n) => piece[16] !== n + 1 || piece[17] !== pieces.length)) return undefined;
  const profile = joined(pieces.map((piece) => piece.subarray(18)));
  const word = (at: number) => String.fromCharCode(...profile.subarray(at, at + 4));
  if (profile.length < 132 || word(36) !== "acsp" || word(16) !== name) return undefined;
  const length = new DataView(profile.buffer).getUint32(0);
  return length >= 132 && length <= profile.length ? profile.subarray(0, length) : undefined;
}

/** A PDF of one page with the photo over the whole of it. Throws for a file that cannot be
 *  read to its end, and for one packed in a way that not every viewer reads. */
export async function photoAsPdf(
  jpeg: Uint8Array,
  pdfLib: PdfLibForPhotos,
  pageSize: (width: number, height: number) => { width: number; height: number },
): Promise<Uint8Array> {
  const parts = partsOf(jpeg);
  // Packed as cameras do it: in one pass (0xc0, 0xc1) or in several (0xc2), 8 bits a colour.
  const [, , , , bits, high = 0, tall = 0, far = 0, wide = 0, colours = 0, first] = parts.find((part) => part[1]! >= 0xc0 && part[1]! <= 0xc2) ?? [];
  const usual = COLOURS[colours];
  if (bits !== 8 || !usual) throw new Error("this JPEG is not packed as cameras pack them");
  const stored = { width: far * 256 + wide, height: high * 256 + tall };

  const pdf = await pdfLib.PDFDocument.create();
  // A phone's red is a stronger one than the usual. A viewer goes by what the PDF says of
  // the colours, not by what the photo says in itself.
  const profile = profileOf(parts, usual.profile);
  const image = pdf.context.stream(joined(parts.filter(isThePicture)), {
    Type: "XObject",
    Subtype: "Image",
    Width: stored.width,
    Height: stored.height,
    BitsPerComponent: 8,
    ColorSpace: profile
      ? ["ICCBased", pdf.context.register(pdf.context.flateStream(profile, { N: colours, Alternate: usual.space }))]
      : usual.space,
    // Four inks, for print: in a file by itself they count the other way round.
    Decode: colours === 4 ? [1, 0, 1, 0, 1, 0, 1, 0] : undefined,
    // Three colours are brightness and two differences, to a viewer. Where JFIF's mark does
    // not say so either, the first one's name may say (0x52, an R): red, green and blue
    // themselves. (Adobe's mark goes before this.)
    DecodeParms: first === 0x52 && !parts.some(isJfif) ? { ColorTransform: 0 } : undefined,
    Filter: "DCTDecode",
  });

  const [a, b, c, d, e, f] = SEEN[orientationOf(parts) ?? 1] ?? AS_STORED;
  const { width, height } = a === 0 ? pageSize(stored.height, stored.width) : pageSize(stored.width, stored.height);
  const page = pdf.addPage([width, height]);
  const name = page.node.newXObject("Photo", pdf.context.register(image));
  page.pushOperators(
    pdfLib.pushGraphicsState(),
    pdfLib.concatTransformationMatrix(a * width, b * height, c * width, d * height, e * width, f * height),
    pdfLib.drawObject(name),
    pdfLib.popGraphicsState(),
  );
  return pdf.save();
}
