/**
 * A TIFF (a scan, a fax) as one PDF of ALL its pages, upright, each at the size it is
 * printed at, and without a loss. No document comes back with fewer pages than it went
 * in: a file that does not say all its pages is refused, and so is one that does not fit.
 *
 * sharp is not given the file that came. It reads every header of a file each time that it
 * opens it, and a file of 100 KB can have millions of entries in them, when its headers lie
 * in each other. So the headers are read here, within limits, and sharp is given each page
 * as a small TIFF of its own, written here (`alone`): in it what was read and checked, that
 * page's strips, and nothing else. What is not read here, a field in another form, a way
 * of packing, a kind of colours, refuses the file. It is never taken for the usual.
 *
 * One page after the other: a page's pixels are let go before the next is read. sharp and
 * pdf-lib are handed in, not imported: they are optional peer dependencies.
 */
import { createDeflate } from "node:zlib";
import { ValidPayError } from "./types.js";

/** The most pages of a file. */
export const TIFF_MAX_PAGES = 1_000;
/** The most pixels of one page, and of all pages of a file together: 59 Letter pages scanned
 *  at 300 dpi. One page at a time is in memory, so what the second bounds is the time. (A dot
 *  of more than four bytes counts as more than one: see `weight`.) */
export const TIFF_PAGE_MAX_PIXELS = 100_000_000;
export const TIFF_ALL_PAGES_MAX_PIXELS = 500_000_000;
/** The most entries of all headers of a file together. A page has some 20. */
export const TIFF_ALL_HEADERS_MAX_ENTRIES = 50_000;
/** The most strips (or tiles) of all pages together. (Those 59 pages have 584,100, when each
 *  line of each colour is a strip of its own.) */
export const TIFF_ALL_PAGES_MAX_STRIPS = 1_000_000;
/** The most bytes of what is written here for all pages together: a file may name the same
 *  bytes for many of them. */
export const TIFF_ALL_PAGES_MAX_BYTES = 1024 ** 3;
/** The most bytes of a page's colour profile (those of printing presses have up to some 3 MB). */
export const TIFF_PROFILE_MAX_BYTES = 4 * 1024 ** 2;
/** The most bytes of the tables that the strips of a page in JPEG share: four of some 130 and eight of
 *  some 270 are all that a JPEG can have. */
export const TIFF_JPEG_TABLES_MAX_BYTES = 8 * 1024;
/** The most bytes of the PDF: the API takes a commit of 40 MB, with the file in base64 in it. */
export const TIFF_MAX_PDF_BYTES = 28 * 1024 * 1024;
export const tiffTooLarge = () =>
  new ValidPayError(
    "unsupported_file_type",
    "This TIFF is too large: at most 1,000 pages, 100 million pixels a page and 500 million in all (fewer at 16 bits " +
      "per channel), 28 MB as a PDF, and no page more than 50 times as long as it is wide. Scan it at a lower " +
      "resolution or in black and white, or split it into smaller files.",
  );

/** What this asks of sharp. */
export type SharpForPages = (
  input: Uint8Array,
  options?: { animated?: boolean; limitInputPixels?: number },
) => SharpPicture;
interface SharpPicture {
  metadata(): Promise<{ icc?: Uint8Array }>;
  rotate(): SharpPicture;
  flatten(options: { background: string }): SharpPicture;
  removeAlpha(): SharpPicture;
  toColourspace(space: string): SharpPicture;
  keepIccProfile(): SharpPicture;
  tiff(options: { compression: "none" }): SharpPicture;
  raw(options: { depth: "uchar" }): SharpPicture;
  png(): SharpPicture;
  toBuffer(): Promise<Buffer>;
  toBuffer(options: { resolveWithObject: true }): Promise<{ data: Buffer; info: Size & { channels: number } }>;
}

/** What this asks of pdf-lib. */
export interface PdfLibForPages {
  PDFDocument: { create(): Promise<PdfOfPages> };
  pushGraphicsState(): unknown;
  popGraphicsState(): unknown;
  concatTransformationMatrix(a: number, b: number, c: number, d: number, e: number, f: number): unknown;
  drawObject(name: unknown): unknown;
}
interface PdfOfPages {
  context: { stream(contents: Uint8Array, dict: Record<string, unknown>): unknown; register(object: unknown): unknown };
  addPage(size: [number, number]): {
    node: { newXObject(tag: string, ref: unknown): unknown };
    pushOperators(...operators: unknown[]): void;
  };
  save(): Promise<Uint8Array>;
}

interface Size {
  width: number;
  height: number;
}
/** Pixels to the inch, across and down: a fax has fewer down (204 x 98). */
interface Resolution {
  across: number;
  down: number;
}
/** A page as it is seen, upright: its size in pixels, and the size it is printed at, in
 *  points. (Null when the file states no resolution.) */
export interface SeenPage extends Size {
  printed: Size | null;
}
/** A page of a TIFF, by what its header says. */
interface TiffPage extends Size {
  /** It has shades, and no colours. */
  grey: boolean;
  /** A channel beside its colours says how much of the page it covers. */
  covers: boolean;
  /** Its colours or shades have 16 bits, and a colour profile says what they mean. */
  deep: boolean;
  /** What is across in the file is down when it is seen. */
  onItsSide: boolean;
  /** As the picture is stored. Null when the file states none that is usable. */
  resolution: Resolution | null;
  /** The page as a TIFF of its own: what sharp may be given. (Made when it is asked for.) */
  alone: () => Buffer;
}

/** What programs write as the resolution when nobody gave one: 72 or 96 to the inch (96.012, by the metre of a PNG). */
const nobodySaid = (dpi: number): boolean => [72, 96].some((usual) => Math.abs(dpi - usual) < 0.5);

const BYTE = 1, SHORT = 3, LONG = 4, RATIONAL = 5, UNDEFINED = 7, IFD = 13;
/** How many bytes a value has, by its type. */
const BYTES: Record<number, number> = { [BYTE]: 1, [SHORT]: 2, [LONG]: 4, [RATIONAL]: 8, [UNDEFINED]: 1, [IFD]: 4 };

const refuse = (what: string): never => {
  throw new Error(`this TIFF is not read here: ${what}`);
};

/** The file: its numbers, in its own order of bytes. (Past its end they throw.) */
class TiffFile {
  readonly little: boolean;
  /** What is left of the limits over the whole file. */
  readonly left = { entries: TIFF_ALL_HEADERS_MAX_ENTRIES, pixels: TIFF_ALL_PAGES_MAX_PIXELS, strips: TIFF_ALL_PAGES_MAX_STRIPS, bytes: TIFF_ALL_PAGES_MAX_BYTES };
  constructor(readonly bytes: Buffer) {
    this.little = bytes[0] === 0x49;
  }
  number(at: number, size: number): number {
    return this.little ? this.bytes.readUIntLE(at, size) : this.bytes.readUIntBE(at, size);
  }
  take(what: keyof TiffFile["left"], many: number): void {
    this.left[what] -= many;
    if (this.left[what] < 0) throw tiffTooLarge();
  }
}

/** One of its headers. What it says under a number (its "tag") is read when it is asked for.
 *  In a form that is not expected there, as a signed number or as two where one belongs, it
 *  refuses the file. */
class Header implements Size {
  private readonly entries = new Map<number, { type: number; many: number; at: number; twice: boolean }>();
  /** Where in the file the next one begins; 0: this is the last. */
  readonly next: number;
  readonly width: number;
  readonly height: number;
  /** It says that it is a smaller copy of a page (254; or the older 255), and no page. */
  readonly copy: boolean;

  constructor(private readonly file: TiffFile, at: number) {
    const many = file.number(at, 2);
    file.take("entries", 1 + many);
    for (let entry = at + 2; entry < at + 2 + 12 * many; entry += 12) {
      const tag = file.number(entry, 2);
      this.entries.set(tag, { type: file.number(entry + 2, 2), many: file.number(entry + 4, 4), at: entry + 8, twice: this.entries.has(tag) });
    }
    this.next = file.number(at + 2 + 12 * many, 4);
    this.width = this.one(256);
    this.height = this.one(257);
    const kind = this.one(254, 0);
    if ((kind & 4) !== 0) refuse("a mask"); // It would say what is to be seen of a page.
    this.copy = (kind & 1) !== 0 || this.one(255, 1) === 2;
  }

  has(tag: number): boolean {
    return this.entries.has(tag);
  }
  /** Where the values under `tag` are, and how many. Undefined when it is not in the header. */
  private values(tag: number, types: number[]): { type: number; many: number; at: number } | undefined {
    const said = this.entries.get(tag);
    if (!said) return undefined;
    if (said.twice) refuse(`${tag} is said twice`); // Some programs go by the first, others by the last.
    if (!types.includes(said.type)) refuse(`the type of ${tag}`);
    return { ...said, at: BYTES[said.type]! * said.many > 4 ? this.file.number(said.at, 4) : said.at };
  }
  /** `many` whole numbers, not one more or less. */
  whole(tag: number, many: number): number[] | undefined {
    const said = this.values(tag, [BYTE, SHORT, LONG]);
    if (said && said.many !== many) refuse(`how many ${tag} has`);
    return said && Array.from({ length: many }, (_, n) => this.file.number(said.at + n * BYTES[said.type]!, BYTES[said.type]!));
  }
  /** One whole number; `unless` it is not in the header. */
  one(tag: number, unless?: number): number {
    return this.whole(tag, 1)?.[0] ?? unless ?? refuse(`${tag} is missing`);
  }
  /** What holds for every channel alike, and is written once for them all, or for each. */
  alike(tag: number, channels: number, unless: number): number {
    const said = this.values(tag, [BYTE, SHORT, LONG]);
    if (!said) return unless;
    if (said.many !== 1 && said.many < channels) refuse(`how many ${tag} has`);
    const each = Array.from({ length: said.many === 1 ? 1 : channels }, (_, n) => this.file.number(said.at + n * BYTES[said.type]!, BYTES[said.type]!));
    if (each.some((one) => one !== each[0])) refuse(`${tag}: not the same for every channel`);
    return each[0]!;
  }
  /** A number and what it is divided by. */
  ratio(tag: number): [number, number] | undefined {
    const said = this.values(tag, [RATIONAL, SHORT, LONG]);
    if (said && said.many !== 1) refuse(`how many ${tag} has`);
    return said && (said.type === RATIONAL ? [this.file.number(said.at, 4), this.file.number(said.at + 4, 4)] : [this.file.number(said.at, BYTES[said.type]!), 1]);
  }
  /** Bytes that say something of their own, which others read (a colour profile): not without a bound. */
  raw(tag: number, atMost: number): Buffer | undefined {
    const said = this.values(tag, [BYTE, UNDEFINED]);
    if (said && (said.many === 0 || said.at + said.many > this.file.bytes.length)) refuse(`${tag} is not in the file`);
    if (said && said.many > atMost) refuse(`${tag} is too long`);
    return said && this.file.bytes.subarray(said.at, said.at + said.many);
  }
  /** Where the headers of further pictures under this one begin (330), one after the other. */
  *under(): Iterable<number> {
    const said = this.values(330, [LONG, IFD]);
    for (let n = 0; said && n < said.many; n++) yield this.file.number(said.at + 4 * n, 4);
  }
}

/** That `small` is a smaller copy of the page, as its step in a pyramid or its thumbnail is: at
 *  most half as wide and half as high, and of the same shape, to the pixel. */
const isCopyOf = (small: Size, page: Size): boolean =>
  2 * small.width <= page.width + 1 &&
  2 * small.height <= page.height + 1 &&
  Math.abs(small.width * page.height - small.height * page.width) <= Math.max(page.width, page.height);

/** The kinds of colours that are read (tag 262): how many channels each has, and of how many bits. */
const COLOURS: Record<number, { channels: number; bits: number[] }> = {
  0: { channels: 1, bits: [1, 2, 4, 8, 16] }, // Shades, the least of them white.
  1: { channels: 1, bits: [1, 2, 4, 8, 16] }, // Shades, the least of them black.
  2: { channels: 3, bits: [8, 16] }, // Red, green and blue.
  3: { channels: 1, bits: [1, 2, 4, 8] }, // The numbers of colours that the file lists (320).
  5: { channels: 4, bits: [8, 16] }, // Four inks.
  6: { channels: 3, bits: [8] }, // Brightness and two differences: only as a JPEG has them.
};
/** The ways of packing that are read (tag 259): 1 not at all, 2 to 4 a fax's, 5 LZW, 7 a JPEG's,
 *  8 and its older number deflate, 32773 PackBits. */
const FAX = [2, 3, 4], LZW = 5, JPEG = 7, DEFLATE = [8, 32946];
const PACKINGS = [1, ...FAX, LZW, JPEG, ...DEFLATE, 32773];

/**
 * What a strip's (or tile's) JPEG says of itself: a picture of this size and of so many channels, of 8 bits,
 * all in one scan, packed in the usual way (a frame FF C0 or FF C1). The library believes it, whatever the
 * page's header says, and keeps a picture of several scans whole until the last: a few KB could ask for
 * gigabytes. It refuses such a strip as well, but only when it is done with it.
 */
function isPlainJpeg(strip: Buffer, { width, height }: Size, channels: number): boolean {
  let framed = false;
  if (strip.length < 2 || strip.readUInt16BE(0) !== 0xffd8) return false;
  for (let at = 2, part = 0; part < 100 && at + 10 <= strip.length; part++, at += 2 + strip.readUInt16BE(at + 2)) {
    const mark = strip.readUInt16BE(at);
    if (mark === 0xffda) return framed && strip[at + 4] === channels; // Here its first scan begins.
    if (mark === 0xffc0 || mark === 0xffc1) {
      framed = strip[at + 4] === 8 && strip.readUInt16BE(at + 5) === height && strip.readUInt16BE(at + 7) === width && strip[at + 9] === channels;
      if (!framed) return false;
    } else if (![0xffc4, 0xffdb, 0xffdd, 0xfffe].includes(mark) && (mark & 0xfff0) !== 0xffe0) return false; // Tables, words, and nothing else.
  }
  return false;
}

/** Whether a colour profile has steps in a row (its tags D2B0 to B2D3), which scanners and image programs do
 *  not write. The library puts them together so slowly that 80 KB of them took it 9 s (measured). */
export function hasSteps(profile: Uint8Array): boolean {
  const said = Buffer.from(profile.buffer, profile.byteOffset, profile.byteLength);
  const end = Math.min(said.length - 12, said.length < 132 ? 0 : 132 + 12 * (said.readUInt32BE(128) - 1));
  for (let at = 132; at <= end; at += 12) if (/^(D2B|B2D)/.test(said.toString("latin1", at, at + 3))) return true;
  return false;
}

/** A field of a header that is written here. (A RATIONAL is two numbers.) */
type Field = [tag: number, type: number, values: number[] | Buffer];
const sizeOf = ([, type, values]: Field): number => values.length * (Buffer.isBuffer(values) ? 1 : type === SHORT ? 2 : 4);

/** A page, all that is needed for its pixels read and checked. */
function pageIn(file: TiffFile, header: Header): TiffPage {
  const { width, height } = header;
  const colours = header.one(262);
  const channels = header.one(277, 1);
  const kind = COLOURS[colours] ?? refuse(`colours ${colours}`);
  // Beside its colours at most two channels more. Each says what it is (338): 1 or 2, how much of
  // the page is covered; 0, something else. (Of a cover and something else sharp takes the wrong one.
  // And of more than five channels in all it takes none.)
  const further = channels - kind.channels;
  if (further < 0 || further > 2 || channels > 5) refuse(`${channels} channels`);
  const beside = header.whole(338, further) ?? [];
  const covers = beside.some((what) => what === 1 || what === 2);
  if (beside.length !== further || beside.some((what) => what > 2) || (covers && further > 1)) refuse("its further channels");

  const bits = header.alike(258, channels, 1);
  if (!kind.bits.includes(bits) || (further > 0 && (bits < 8 || colours === 3))) refuse(`${bits} bits`);
  // Whole numbers without a sign, or no word of what they are (4). sharp takes fractions and signed ones for these.
  if (![1, 4].includes(header.alike(339, channels, 1))) refuse("numbers with a sign, or fractions");
  if (colours === 5 && header.one(332, 1) !== 1) refuse("other inks");
  const planes = header.one(284, 1); // 1: a dot's channels stand together; 2: each channel by itself.
  if (planes !== 1 && planes !== 2) refuse("where its channels stand");
  const packing = header.one(259, 1);
  if (
    !PACKINGS.includes(packing) ||
    (FAX.includes(packing) && !(bits === 1 && colours < 2)) ||
    (packing === JPEG ? !(bits === 8 && [1, 2, 6].includes(colours) && further === 0 && planes === 1) : colours === 6)
  ) refuse(`packing ${packing}`);
  const fill = header.one(266, 1); // Whether a byte's first dot is its highest bit, or its lowest.
  // How it is to be turned, 1 (not at all) to 8. Some programs of scanners write 0, which is none of
  // them. libtiff sets that aside, and viewers show the page as it is stored: so it is taken here,
  // and written as 1. (sharp would refuse the file for the 0.)
  const turn = header.one(274, 1) || 1;
  if (![1, 2].includes(fill) || turn > 8) refuse("how it is to be seen");

  // Its strips, or its tiles, which reach over its right and its lower edge.
  const tiled = [322, 323, 324, 325].some((tag) => header.has(tag));
  const [across, down] = tiled ? [header.one(322), header.one(323)] : [width, Math.min(header.one(278, height), height)];
  if (across < 1 || down < 1 || (tiled && (across % 16 !== 0 || down % 16 !== 0 || header.has(273)))) refuse("its strips");
  const [columns, rows] = [Math.ceil(width / across), Math.ceil(height / down)];
  const pixels = tiled ? columns * across * rows * down : width * height;
  // Up to four bytes a dot counts as one; one of more, as 16 bits a colour have, as so much more.
  const weight = Math.ceil(pixels * Math.max(1, (channels * bits) / 32));
  if (weight > TIFF_PAGE_MAX_PIXELS) throw tiffTooLarge();
  file.take("pixels", weight);
  const strips = columns * rows * (planes === 2 ? channels : 1);
  file.take("strips", strips);
  const places = header.whole(tiled ? 324 : 273, strips) ?? refuse("where its strips are");
  const lengths = header.whole(tiled ? 325 : 279, strips) ?? refuse("how long its strips are");
  if (lengths.some((length, n) => length === 0 || places[n]! + length > file.bytes.length)) refuse("a strip that is not in the file");
  const packed = lengths.reduce((sum, length) => sum + length, 0);
  if (packed > file.bytes.length) refuse("strips that are longer than the file");
  const strip = (n: number) => file.bytes.subarray(places[n], places[n]! + lengths[n]!);
  const all = (are: (strip: Buffer, n: number) => boolean) => places.every((_, n) => are(strip(n), n));
  if (packing === JPEG && !all((one, n) => isPlainJpeg(one, { width: across, height: tiled ? down : Math.min(down, height - n * down) }, channels))) refuse("a JPEG that is not as its strip");
  // LZW as it was before 1992, by its first bits: the library reads it in another, slow way, and refuses it then.
  if (packing === LZW && !all((one) => one[0] !== 0 || (one[1]! & (fill === 1 ? 1 : 128)) === 0)) refuse("LZW in the older way");

  const resolution = (tag: number): Field[] => {
    const said = header.ratio(tag);
    return said ? [[tag, RATIONAL, said]] : [];
  };
  const number = (tag: number, type: number): Field[] => (header.has(tag) ? [[tag, type, [header.one(tag)]]] : []);
  const raw = (tag: number, atMost: number): Field[] => {
    const said = header.raw(tag, atMost);
    return said ? [[tag, UNDEFINED, said]] : [];
  };
  const tables = packing === JPEG ? raw(347, TIFF_JPEG_TABLES_MAX_BYTES) : [];
  const fields: Field[] = [
    [256, LONG, [width]],
    [257, LONG, [height]],
    [258, SHORT, Array<number>(channels).fill(bits)],
    [259, SHORT, [packing]],
    [262, SHORT, [colours]],
    [266, SHORT, [fill]],
    [274, SHORT, [turn]],
    [277, SHORT, [channels]],
    [284, SHORT, [planes]],
    ...(tiled ? ([[322, LONG, [across]], [323, LONG, [down]]] as Field[]) : ([[278, LONG, [down]]] as Field[])),
    [tiled ? 325 : 279, LONG, lengths],
    ...(further > 0 ? ([[338, SHORT, beside]] as Field[]) : []),
    ...(colours === 3 ? ([[320, SHORT, header.whole(320, 3 * 2 ** bits) ?? refuse("the colours that it lists")]] as Field[]) : []),
    ...(packing === 3 ? number(292, LONG) : packing === 4 ? number(293, LONG) : []),
    ...(packing === LZW || DEFLATE.includes(packing) ? number(317, SHORT) : []),
    ...tables,
    ...(colours === 6 && header.has(530) ? ([[530, SHORT, header.whole(530, 2)!]] as Field[]) : []),
    ...raw(34675, TIFF_PROFILE_MAX_BYTES), // Its colour profile.
    ...resolution(282),
    ...resolution(283),
    ...number(296, SHORT),
  ];
  if (![1, 2].includes(header.one(317, 1))) refuse("fractions"); // 2: each number as its difference from the one before it.
  if (fields.some(([tag, , said]) => tag === 34675 && hasSteps(said as Buffer))) refuse("a colour profile of many steps");
  // (The tables of a JPEG are read again for each of its strips.)
  file.take("bytes", packed + fields.reduce((sum, field) => sum + sizeOf(field), 0) + tables.reduce((sum, field) => sum + strips * sizeOf(field), 0));

  const unit = header.one(296, 2); // 2 the inch, 3 the centimetre, 1 nothing.
  if (![1, 2, 3].includes(unit)) refuse("the unit of its resolution");
  const toTheInch = (tag: number) => {
    const [dots, by] = header.ratio(tag) ?? [NaN, 1];
    return unit === 2 ? dots / by : unit === 3 ? (dots / by) * 2.54 : NaN;
  };
  const [dotsAcross, dotsDown] = [toTheInch(282), toTheInch(283)];
  return {
    width,
    height,
    grey: colours < 2,
    covers,
    deep: bits === 16 && colours !== 5 && header.has(34675),
    onItsSide: turn >= 5,
    // (A fax has half as many lines down as dots across, 204 x 98. More than three times
    // apart is a mistake in the file, and would draw the page out of its shape.)
    resolution:
      dotsAcross >= 72 && dotsAcross < Infinity && !nobodySaid(dotsAcross)
        ? { across: dotsAcross, down: dotsDown > dotsAcross / 3 && dotsDown < dotsAcross * 3 ? dotsDown : dotsAcross }
        : null,
    alone: () => written(file, fields, tiled ? 324 : 273, places, lengths),
  };
}

/** A TIFF of one page: a header with these fields, and behind it the strips. Where they are now
 *  is the field `where`. */
function written(file: TiffFile, fields: Field[], where: number, places: number[], lengths: number[]): Buffer {
  const all = [...fields, [where, LONG, places] as Field].sort(([one], [other]) => one - other);
  // In front: the mark of a TIFF and its order of bytes (4), where its header begins (4). Then the
  // header, and behind it whatever has more than 4 bytes.
  const values = 8 + 2 + 12 * all.length + 4;
  let end = all.reduce((at, field) => at + (sizeOf(field) > 4 ? sizeOf(field) + (sizeOf(field) % 2) : 0), values);
  const now = lengths.map((length) => (end += length) - length);
  const page = Buffer.alloc(end);
  const put = (value: number, at: number, size: number) => (file.little ? page.writeUIntLE(value, at, size) : page.writeUIntBE(value, at, size));

  file.bytes.copy(page, 0, 0, 4);
  put(8, 4, 4);
  put(all.length, 8, 2);
  let next = values;
  all.forEach((field, n) => {
    const [tag, type, said] = field;
    const entry = 10 + 12 * n;
    const size = sizeOf(field);
    put(tag, entry, 2);
    put(type, entry + 2, 2);
    put(type === RATIONAL ? said.length / 2 : said.length, entry + 4, 4);
    if (size > 4) put(next, entry + 8, 4);
    const at = size > 4 ? next : entry + 8;
    if (size > 4) next += size + (size % 2);
    if (Buffer.isBuffer(said)) said.copy(page, at);
    else (tag === where ? now : said).forEach((value, m) => put(value, at + (m * size) / said.length, size / said.length));
  });
  places.forEach((place, n) => file.bytes.copy(page, now[n], place, place + lengths[n]!));
  return page;
}

/**
 * The pages of a TIFF, in its order, by their headers alone: nothing is decoded.
 * Throws when the file does not say them all (the chain of its headers breaks off or turns
 * back, or a page has a further picture under it: a camera's raw file, where the page itself
 * is the small one), and when a page is not read here. None is ever left out but a
 * smaller copy of the page before it, or behind it (isCopyOf), that says so itself.
 */
export function tiffPages(bytes: Buffer): TiffPage[] {
  const file = new TiffFile(bytes);
  const seen = new Set<number>();
  const read = (at: number): Header => {
    if (at < 8 || seen.has(at)) refuse("its headers");
    seen.add(at);
    return new Header(file, at);
  };
  const pictures: Header[] = [];
  for (let at = file.number(4, 4); at !== 0; at = pictures.at(-1)!.next) {
    const picture = read(at);
    for (const place of picture.under()) {
      const small = read(place);
      if (!small.copy || !isCopyOf(small, picture) || small.next !== 0 || small.has(330)) refuse("a page has another picture under it");
    }
    pictures.push(picture);
  }
  /** For each picture the page that is nearest to it on the one side: itself, or one that comes earlier here. */
  const nearest = (inOrder: Header[]) => {
    let page: Header | undefined;
    return inOrder.map((picture) => (page = picture.copy ? page : picture));
  };
  const [before, behind] = [nearest(pictures), nearest([...pictures].reverse()).reverse()];
  const pages = pictures.filter((picture, n) => !picture.copy || ![before[n], behind[n]].some((page) => page && isCopyOf(picture, page)));
  if (pages.length === 0) refuse("no page");
  if (pages.length > TIFF_MAX_PAGES) throw tiffTooLarge();
  return pages.map((page) => pageIn(file, page));
}

/** A PDF with every page of the TIFF, in its order, upright. `pageSize`: the size of a page
 *  in points. */
export async function tiffAsPdf(
  bytes: Uint8Array,
  sharp: SharpForPages,
  pdfLib: PdfLibForPages,
  pageSize: (page: SeenPage) => Size,
): Promise<Uint8Array> {
  const pages = tiffPages(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)).map((page) => {
    const { width, height, onItsSide, resolution } = page;
    const seen = onItsSide ? { width: height, height: width } : { width, height };
    const printed = resolution && {
      width: (seen.width * 72) / (onItsSide ? resolution.down : resolution.across),
      height: (seen.height * 72) / (onItsSide ? resolution.across : resolution.down),
    };
    return { ...page, seen, size: pageSize({ ...seen, printed }) };
  });
  const pdf = await pdfLib.PDFDocument.create();
  const within = (length: number) => {
    if (length > TIFF_MAX_PDF_BYTES) throw tiffTooLarge();
  };
  let taken = 0;
  for (const page of pages) taken += await addPage(sharp, pdfLib, pdf, page, (length) => within(taken + length));
  const whole = await pdf.save();
  within(whole.length);
  return whole;
}

/** How strongly the pixels are packed, 1 to 9. Of a scan's noise 4 leaves some 3% more than the usual 6, in a
 *  third of the time (measured). */
const LEVEL = 4;

/** The pixels packed as they are. `within` is asked with every part whether the file is still in its limits. */
async function packed(pixels: Buffer, within: (length: number) => void): Promise<Buffer> {
  const parts: Buffer[] = [];
  let length = 0;
  for await (const part of createDeflate({ level: LEVEL }).end(pixels) as AsyncIterable<Buffer>) {
    length += part.length;
    within(length);
    parts.push(part);
  }
  return Buffer.concat(parts);
}

/** Of a page that is black and white alone, as most scans in an office are: eight dots to a byte,
 *  each line from a new byte on. Null when there is a shade in it. */
function inBits(dots: Buffer, { width, height }: Size): Buffer | null {
  const line = Math.ceil(width / 8);
  const bits = Buffer.alloc(line * height);
  for (let y = 0, at = 0; y < height; y++) {
    for (let x = 0; x < width; x++, at++) {
      const dot = dots[at]!;
      if (dot !== 0 && dot !== 255) return null;
      bits[y * line + (x >> 3)]! |= (dot & 128) >> (x & 7);
    }
  }
  return bits;
}

/** One more page of this size, and the picture over the whole of it. Gives the bytes it took. */
async function addPage(
  sharp: SharpForPages,
  pdfLib: PdfLibForPages,
  pdf: PdfOfPages,
  { alone, grey, covers, deep, seen, size }: TiffPage & { seen: Size; size: Size },
  within: (length: number) => void,
): Promise<number> {
  const plain = (tiff: Buffer) => {
    // As the file says it is to be seen (tag 274): a page that was fed in sideways.
    const upright = sharp(tiff, { limitInputPixels: TIFF_PAGE_MAX_PIXELS }).rotate();
    // What it leaves open is white, as on paper. (Any other channel beside its colours is left away.)
    return (covers ? upright.flatten({ background: "white" }) : upright.removeAlpha()).toColourspace(grey ? "b-w" : "srgb");
  };
  // sharp goes by a page's colour profile, but not as it should when the numbers have 16 bits: of colours it
  // gives those of another screen (P3), and red comes out paler; of shades it does not look at it. So to 8 bits first.
  // (Not four inks: with their profile it does right, and in two steps it would go by its own.)
  const picture = plain(deep ? await plain(alone()).keepIccProfile().tiff({ compression: "none" }).toBuffer() : alone());
  const { data, info } = await picture.raw({ depth: "uchar" }).toBuffer({ resolveWithObject: true });
  if (info.width !== seen.width || info.height !== seen.height || info.channels !== (grey ? 1 : 3)) refuse("a page is not what its header says");
  const page = pdf.addPage([size.width, size.height]);
  const bits = grey ? inBits(data, seen) : null; // Nothing is lost by it, and an eighth is left to pack.
  const pixels = await packed(bits ?? data, within);
  // (Not embedPng: pdf-lib decodes and packs it in JavaScript, seconds a page.)
  const image = pdf.context.stream(pixels, {
    Type: "XObject",
    Subtype: "Image",
    Width: seen.width,
    Height: seen.height,
    ColorSpace: grey ? "DeviceGray" : "DeviceRGB",
    BitsPerComponent: bits ? 1 : 8,
    Filter: "FlateDecode",
  });
  const name = page.node.newXObject("Page", pdf.context.register(image));
  page.pushOperators(
    pdfLib.pushGraphicsState(),
    pdfLib.concatTransformationMatrix(size.width, 0, 0, size.height, 0, 0),
    pdfLib.drawObject(name),
    pdfLib.popGraphicsState(),
  );
  return pixels.length;
}
