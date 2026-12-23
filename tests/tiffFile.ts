/** One picture of a TIFF that is written by hand (sharp writes no TIFF of several pages). */
export interface TiffPicture {
  width: number;
  height: number;
  /** One shade of grey all over. Or its bytes: one for each pixel (grey), or three (a
   *  colour), or one more than that (how much of it covers what is behind).
   *  Or the first picture's own, not written again: many pages in a small file. */
  is: number | Buffer | "the first's";
  /** No page of its own, but beside one: 1 a smaller copy, 4 a mask (tag 254); or a
   *  smaller copy by the older tag (255). */
  beside?: 1 | 4 | "the older tag";
  /** Pixels to the inch, when it states them. */
  dpi?: number;
  /** The header alone, without the pixels: enough for whoever asks for the size. */
  headerOnly?: boolean;
}

/** A classic TIFF, not compressed, in either byte order. */
export function tiffOf(pictures: TiffPicture[], order: "II" | "MM" = "II"): Buffer {
  const u16 = (n: number) => (order === "II" ? [n & 255, n >> 8] : [n >> 8, n & 255]);
  const u32 = (n: number) => (order === "II" ? [...u16(n & 0xffff), ...u16(n >>> 16)] : [...u16(n >>> 16), ...u16(n & 0xffff)]);
  const SHORT = 3, LONG = 4, RATIONAL = 5;
  const parts: Buffer[] = [Buffer.from([...Buffer.from(order), ...u16(42), ...u32(8)])];
  let at = 8;
  let first = { at: 0, samples: 1 };
  pictures.forEach((p, n) => {
    const again = p.is === "the first's";
    const pixels = p.headerOnly || typeof p.is === "string" ? Buffer.alloc(0) : typeof p.is === "number" ? Buffer.alloc(p.width * p.height, p.is) : p.is;
    const samples = again ? first.samples : typeof p.is === "number" ? 1 : p.is.length / (p.width * p.height);
    const [colour, covers] = [samples > 2, samples % 2 === 0];
    const entry = (tag: number, type: number, count: number, value: number) => [...u16(tag), ...u16(type), ...u32(count), ...(type === SHORT && count === 1 ? [...u16(value), 0, 0] : u32(value))];
    const count = 10 + (p.beside ? 1 : 0) + (p.dpi ? 2 : 0) + (covers ? 1 : 0);
    const extra = at + 2 + 12 * count + 4; // Bits a colour (four times 2 bytes), the resolution (8), then the pixels.
    if (n === 0) first = { at: extra + 16, samples };
    const entries = [
      ...(p.beside === "the older tag" ? [entry(255, SHORT, 1, 2)] : p.beside ? [entry(254, LONG, 1, p.beside)] : []),
      entry(256, LONG, 1, p.width),
      entry(257, LONG, 1, p.height),
      colour ? entry(258, SHORT, samples, extra) : samples === 2 ? [...u16(258), ...u16(SHORT), ...u32(2), ...u16(8), ...u16(8)] : entry(258, SHORT, 1, 8),
      entry(259, SHORT, 1, 1),
      entry(262, SHORT, 1, colour ? 2 : 1),
      entry(273, LONG, 1, again ? first.at : extra + 16),
      entry(274, SHORT, 1, 1),
      entry(277, SHORT, 1, samples),
      entry(278, LONG, 1, p.height),
      entry(279, LONG, 1, p.width * p.height * samples),
      ...(p.dpi ? [entry(282, RATIONAL, 1, extra + 8), entry(296, SHORT, 1, 2)] : []),
      ...(covers ? [entry(338, SHORT, 1, 2)] : []),
    ];
    const odd = pixels.length % 2;
    const next = n + 1 < pictures.length ? extra + 16 + pixels.length + odd : 0;
    const header = Buffer.from([...u16(count), ...entries.flat(), ...u32(next), ...u16(8), ...u16(8), ...u16(8), ...u16(8), ...u32(p.dpi ?? 0), ...u32(1)]);
    parts.push(header, pixels, Buffer.alloc(odd));
    at = next;
  });
  return Buffer.concat(parts);
}
