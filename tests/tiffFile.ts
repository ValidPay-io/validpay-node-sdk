/** One picture of a TIFF that is written by hand. */
export interface TiffPicture {
  width: number;
  height: number;
  /** One shade of grey all over. Or its bytes: one for each pixel (grey), or three (a
   *  colour), or one more than either (how much of it covers what is behind).
   *  Or the first picture's own, not written again: many pages in a small file. */
  is: number | Buffer | "the first's";
  /** No page of its own, but beside one: 1 a smaller copy, 4 a mask (tag 254); or a
   *  smaller copy by the older tag (255). */
  beside?: 1 | 4 | "the older tag";
  /** Pixels to the inch, when it states them: across and down, or one for both. */
  dpi?: number | [across: number, down: number];
  /** What they are counted by (tag 296): 2 the inch, 3 the centimetre, 1 nothing. */
  unit?: 1 | 2 | 3;
  /** How it is to be turned to be seen (tag 274): 1 as it is, 6 a quarter to the right ... */
  turn?: number;
  /** Further pictures under it (tag 330): 1 a smaller copy of it, a tenth as wide and as high; 0 one of its own. */
  under?: (0 | 1)[];
  /** The header alone, without the pixels: enough for whoever asks for the size. */
  headerOnly?: boolean;
  /** Other numbers in its header than these, or more of them; null: not in it. */
  tags?: Record<number, number | [number, number] | null>;
}

/** A classic TIFF, not compressed, in either byte order. */
export function tiffOf(pictures: TiffPicture[], order: "II" | "MM" = "II"): Buffer {
  const u16 = (n: number) => (order === "II" ? [n & 255, n >> 8] : [n >> 8, n & 255]);
  const u32 = (n: number) => (order === "II" ? [...u16(n & 0xffff), ...u16(n >>> 16)] : [...u16(n >>> 16), ...u16(n & 0xffff)]);
  const SHORT = 3, LONG = 4, RATIONAL = 5;
  const entry = (tag: number, type: number, count: number, value: number): [number, number[]] => [
    tag,
    [...u16(tag), ...u16(type), ...u32(count), ...(type === SHORT && count === 1 ? [...u16(value), 0, 0] : u32(value))],
  ];
  const parts: Buffer[] = [Buffer.from([...Buffer.from(order), ...u16(42), ...u32(8)])];
  let at = 8;
  let first = { at: 0, samples: 1 };
  pictures.forEach((p, n) => {
    const again = p.is === "the first's";
    const pixels = p.headerOnly || typeof p.is === "string" ? Buffer.alloc(0) : typeof p.is === "number" ? Buffer.alloc(p.width * p.height, p.is) : p.is;
    const samples = again ? first.samples : typeof p.is === "number" ? 1 : p.is.length / (p.width * p.height);
    const [across, down] = Array.isArray(p.dpi) ? p.dpi : [p.dpi, p.dpi];
    const under = p.under ?? [];
    // Behind the header, from `behind` on: the bits of eight colours (2 bytes each), the resolution
    // (8 and 8), where the pictures under it stand (4 each), their headers (42 each).
    const written = (behind: number) => {
      const [places, headers] = [behind + 32, behind + 32 + 4 * under.length];
      const drawn = headers + 42 * under.length;
      const more = Object.entries(p.tags ?? {}).map(([tag, value]) => [Number(tag), value] as const);
      const entries = new Map<number, number[]>([
        ...(p.beside === "the older tag" ? [entry(255, SHORT, 1, 2)] : p.beside ? [entry(254, LONG, 1, p.beside)] : []),
        entry(256, LONG, 1, p.width),
        entry(257, LONG, 1, p.height),
        samples > 2 ? entry(258, SHORT, samples, behind) : entry(258, SHORT, samples, samples === 2 ? 8 * 65536 + 8 : 8),
        entry(259, SHORT, 1, 1),
        entry(262, SHORT, 1, samples > 2 ? 2 : 1),
        entry(273, LONG, 1, again ? first.at : drawn),
        entry(274, SHORT, 1, p.turn ?? 1),
        entry(277, SHORT, 1, samples),
        entry(278, LONG, 1, p.height),
        entry(279, LONG, 1, p.width * p.height * samples),
        ...(across ? [entry(282, RATIONAL, 1, behind + 16), entry(283, RATIONAL, 1, behind + 24), entry(296, SHORT, 1, p.unit ?? 2)] : []),
        ...(under.length ? [entry(330, LONG, under.length, under.length === 1 ? headers : places)] : []),
        ...(samples % 2 === 0 ? [entry(338, SHORT, 1, 2)] : []),
        ...more.map(([tag, value]): [number, number[]] =>
          Array.isArray(value) ? [tag, [...u16(tag), ...u16(SHORT), ...u32(2), ...value.flatMap(u16)]] : entry(tag, SHORT, 1, value ?? 0),
        ),
      ]);
      for (const [tag, value] of more) if (value === null) entries.delete(tag);
      return { headers, drawn, entries: [...entries].sort(([one], [other]) => one - other).flatMap(([, bytes]) => bytes) };
    };
    const behind = at + 2 + written(0).entries.length + 4;
    const { headers, drawn, entries } = written(behind);
    if (n === 0) first = { at: drawn, samples };
    const odd = pixels.length % 2;
    const next = n + 1 < pictures.length ? drawn + pixels.length + odd : 0;
    const hundredths = (value: number | undefined) => [...u32(Math.round((value ?? 0) * 100)), ...u32(100)];
    const header = [...u16(entries.length / 12), ...entries, ...u32(next), ...Array(8).fill(u16(8)).flat(), ...hundredths(across), ...hundredths(down)];
    const below = [
      ...under.flatMap((_, m) => u32(headers + 42 * m)),
      ...under.flatMap((kind) => {
        const [width, height] = [p.width, p.height].map((side) => Math.round(side / (kind === 1 ? 10 : 1)));
        return [...u16(3), ...entry(254, LONG, 1, kind)[1], ...entry(256, LONG, 1, width!)[1], ...entry(257, LONG, 1, height!)[1], ...u32(0)];
      }),
    ];
    parts.push(Buffer.from([...header, ...below]), pixels, Buffer.alloc(odd));
    at = next;
  });
  return Buffer.concat(parts);
}

/** A small file made to be read for long: `pages` real pages of 4 by 4, each with `entries`
 *  entries in its header, and the headers lie in each other, 12 bytes apart. (So each entry
 *  is written once and counts for every page. At most `entries` less 10 pages.) They begin
 *  at `base`; in front of it is nothing. The pixels of each are the file's bytes 8 to 24. */
export function headersInEachOther(pages: number, entries: number, base = 8): Buffer {
  const cells = pages + entries + 2;
  const file = Buffer.alloc(base + 12 * cells);
  file.write("II*\0", 0, "latin1");
  file.writeUInt32LE(base, 4);
  // Of a cell's 12 bytes the first two say how many entries the header has that begins here;
  // the ten behind them begin an entry, or are the end of a header: where the next one is.
  const real = [[256, 4], [257, 4], [258, 8], [259, 1], [262, 1], [273, 8], [277, 1], [278, 4], [279, 16]];
  for (let n = 0; n < cells; n++) {
    const cell = base + 12 * n;
    file.writeUInt16LE(entries, cell);
    if (n >= entries) {
      file.writeUInt32LE(n - entries < pages - 1 ? cell + 12 * (1 - entries) : 0, cell + 2);
      continue;
    }
    // Below the numbers of the real entries, or above them: some that nobody knows.
    const [tag, value] = n < pages ? [Math.min(n + 1, 253), 0] : (real[n - pages] ?? [1000 + n, 0]);
    file.writeUInt16LE(tag!, cell + 2);
    file.writeUInt16LE(3, cell + 4);
    file.writeUInt32LE(1, cell + 6);
    file.writeUInt16LE(value!, cell + 10);
  }
  return file;
}

/** A small file that says less than it holds. Its second header
 *  begins at byte 3, in the mark of the file: as the file comes, there is no entry in it. But as
 *  soon as somebody writes its place into bytes 4 to 7, for a library to read this page alone,
 *  it has 768 entries, and behind them a chain of headers in each other. */
export function headerInTheMark(): Buffer {
  const [first, third, chain] = [0x10000, 0x100, 0x10400];
  const file = headersInEachOther(4_000, 4_095, chain);
  for (const [at, next] of [[first, 3], [third, 0]] as const) {
    tiffOf([{ width: 4, height: 4, is: 9 }]).copy(file, at, 8);
    const entries = file.readUInt16LE(at);
    for (let n = 0; n < entries; n++) if (file.readUInt16LE(at + 2 + 12 * n) === 273) file.writeUInt32LE(at + 2 + 12 * entries + 4 + 32, at + 10 + 12 * n);
    file.writeUInt32LE(next, at + 2 + 12 * entries);
  }
  file.writeUInt32LE(first, 4);
  file.writeUInt32LE(chain, 3 + 2 + 12 * 768);
  return file;
}

export type TiffField = [tag: number, type: 1 | 3 | 4 | 5 | 7 | 8 | 11, values: number[] | Buffer];
/** A TIFF of one page with just these fields in its header (type 3: numbers of 2 bytes, 8: the
 *  same with a sign, 4: of 4 bytes, 5: two of them, a number and what it is divided by), and
 *  where its strips are, or its tiles. */
export function tiffWith(order: "II" | "MM", fields: TiffField[], strips: Buffer[], tiled = false): Buffer {
  const bytes = (value: number, size: number) => {
    const written = Buffer.alloc(size);
    if (order === "II") written.writeUIntLE(value, 0, size);
    else written.writeUIntBE(value, 0, size);
    return written;
  };
  const where = tiled ? 324 : 273;
  const all: TiffField[] = [...fields, [where, 4, strips.map(() => 0)], [where === 324 ? 325 : 279, 4, strips.map((strip) => strip.length)]];
  all.sort(([one], [other]) => one - other);
  const sizeOf = ([, type, values]: TiffField) => values.length * (Buffer.isBuffer(values) || type === 1 ? 1 : type === 3 || type === 8 ? 2 : 4);
  let behind = 8 + 2 + 12 * all.length + 4;
  let at = all.reduce((sum, field) => sum + (sizeOf(field) > 4 ? sizeOf(field) + (sizeOf(field) % 2) : 0), behind);
  const places = strips.map((strip) => (at += strip.length) - strip.length);
  const [entries, further]: [Buffer[], Buffer[]] = [[], []];
  for (const field of all) {
    const [tag, type, values] = field;
    const said = Buffer.isBuffer(values) ? values : Buffer.concat((tag === where ? places : values).map((value) => bytes(value, sizeOf(field) / values.length)));
    entries.push(bytes(tag, 2), bytes(type, 2), bytes(type === 5 ? values.length / 2 : values.length, 4));
    if (said.length <= 4) entries.push(said, Buffer.alloc(4 - said.length));
    else {
      entries.push(bytes(behind, 4));
      further.push(said, Buffer.alloc(said.length % 2));
      behind += said.length + (said.length % 2);
    }
  }
  return Buffer.concat([Buffer.from(order), bytes(42, 2), bytes(8, 4), bytes(all.length, 2), ...entries, bytes(0, 4), ...further, ...strips]);
}
