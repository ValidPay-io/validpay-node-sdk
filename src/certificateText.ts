/**
 * The summary on a seal certificate: the letters and the lines a row is printed in, and how many
 * rows have room. No imports: the same file, byte for byte, on the website (src/lib) and in the
 * kits (src).
 *
 * One rule: no letter and no figure on the paper reads as another one than was typed.
 *
 *  - The font has the letters of Western Europe, and pdf-lib throws for every other one. A letter
 *    that it lacks loses its marks (a t with a comma below becomes t). Whatever else it lacks is
 *    "?", which a person sees, and never a part of what it was: one third is not "13", and a "not
 *    equal" is not "=".
 *  - What was typed one under the other stays so, with its empty lines, a gap stays a gap, and a
 *    label stays as it was typed ("mW" is not "MW"). But these letters are not all of one width: a
 *    table that was set in columns with blanks or tabs does not stand in columns here.
 *  - A number stays whole where a line ends and where a text is cut, and its sign stays with it: of
 *    "1 250 000" with the 1 at a line's end, a person reads 250 000.
 *  - What has no room is told by a "\u2026".
 *  - Our own rows stand above a rule and the typed ones under it: an "ISSUED BY" down there is not
 *    ours. Each of ours is one paragraph: a file's name cannot look like a row.
 *
 * The sealed record keeps everything as it was given.
 */

/** What is asked of a font of pdf-lib. */
export interface CertificateFont {
  getCharacterSet(): number[];
  widthOfTextAtSize(text: string, size: number): number;
}

export interface CertificateRow {
  label: string;
  value: string;
}

export interface CertificateLine {
  /** A rule has none: it is drawn across the column. */
  kind: "label" | "value" | "rule";
  text: string;
  /** Its baseline, in points from the page's lower edge. */
  y: number;
}

export const LABEL_SIZE = 8.5;
export const VALUE_SIZE = 11;

/** A request of many megabytes holds up nobody: a value is printed up to its 240th letter, no more than its
 *  first 2,000 signs are looked at, and no more than 100 rows (a page has room for fourteen). */
const [MOST_LETTERS, MOST_SIGNS, MOST_ROWS] = [240, 2_000, 100];

/** Letters that are no plain one with a mark, and the plain ones they are read as. */
const PLAIN: Record<string, string> = {
  "\u0141": "L", // L and l with a stroke (Polish)
  "\u0142": "l",
  "\u0110": "D", // D and d with a stroke (Croatian, Vietnamese)
  "\u0111": "d",
  "\u0131": "i", // i without its dot (Turkish)
  "\ufb00": "ff", // letters joined in one sign
  "\ufb01": "fi",
  "\ufb02": "fl",
  "\ufb03": "ffi",
  "\ufb04": "ffl",
};

/** A letter with marks behind it that letters are written with: the ones Unicode takes this font's
 *  letters apart into. Every other mark is seen as "?": a "Not" that is crossed out is no "Not", and
 *  a line over a letter can mean "not". */
const MARKED = /(\p{L})[\u0300-\u0304\u0306-\u030c\u030f\u0311\u031b\u0323-\u0328\u032d\u032e\u0330\u0331]+/gu;

/** The signs that nobody sees. Not among them: four of Korean that are seen as a blank, and the five that
 *  turn the order round (behind one, 0521 stands on a screen as 1250): these are "?". In a photo's date
 *  Windows writes U+200F before U+200E: that one turns nothing. And the soft hyphen, which can be a minus. */
const UNSEEN = /\u200f(?=\u200e)|[^\P{DI}\u00ad\u115f\u1160\u3164\uffa0\u061c\u200f\u202b\u202e\u2067]/gu;

/** A soft hyphen between two letters, where a word could be parted. (Copied out of some PDFs every hyphen
 *  is one, also the minus of an amount: anywhere else it is printed.) */
const SOFT = /(\p{L}\p{M}*)\u00ad+(?=\p{L})/gu;

/** The letters of each font, read once: a value can have hundreds of lines. */
const LETTERS = new WeakMap<CertificateFont, Set<number>>();
function lettersOf(font: CertificateFont): Set<number> {
  const known = LETTERS.get(font) ?? new Set(font.getCharacterSet());
  LETTERS.set(font, known);
  return known;
}

/** `text`, one line of it, in the letters that `font` has. */
export function inItsLetters(text: string, font: CertificateFont): string {
  const known = lettersOf(font);
  const has = (letter: string) => known.has(letter.codePointAt(0)!);
  const seen = text.replace(UNSEEN, "").replace(SOFT, "$1").replace(/\u00ad/g, "-").normalize("NFC").replace(MARKED, "$1");
  return Array.from(seen, (letter) => {
    // A tab, and a blank as wide as a letter is high, or half of it: 2 and 500 with one between them are not 2 500.
    if (/[\t\u2003\u3000]/.test(letter)) return "    ";
    if (letter === "\u2002") return "  ";
    if (/\s/.test(letter)) return " ";
    if (has(letter)) return letter;
    // A hyphen, one that does not break, the dash between figures, the minus of mathematics. No
    // other dash: with a wave dash in front, 5000 means up to 5000.
    if (/[\u2010-\u2012\u2212]/.test(letter)) return "-";
    if (PLAIN[letter]) return PLAIN[letter];
    const plain = /\p{L}/u.test(letter) ? letter.normalize("NFD").charAt(0) : "?";
    return has(plain) ? plain : "?";
  }).join("");
}

/** 1.250,00 and 1'250, 12:30, 1/2, 2026-12-24. */
const FIGURES = "[\\d\\u00b2\\u00b3\\u00b9\\u00bc-\\u00be](?:[.,:/'\\u2019\\u2013-]?[\\d\\u00b2\\u00b3\\u00b9\\u00bc-\\u00be])*";
/** With what changes it before it ("?" is a sign that the font lacks), money between them or not: - 1250, -R$ 1.250,00,
 *  ~ 5; and with single blanks in it: 1 250 000,00 and 1 1/2, 5000 - 6000, 24. 12. 2026, (555) 123-4567. */
const SIGN = "[-+<>(~?\\u00b1\\u2013\\u2014] *(?:[\\p{Sc}\\p{L}./%]{1,4} ?)?";
const NUMBER = `(?:${SIGN})?${FIGURES}(?:[.:/)]? (?:[-+:/(~\\u00b1\\u2013\\u2014] ?)?${FIGURES})*`;
/** What is not parted as long as the next one can be: words, with the numbers in them; numbers; figures. */
const WHOLE = [`\\s*(?:${NUMBER}|\\S)+\\s*`, `${NUMBER}|.`, `${FIGURES}|.`, "."].map((part) => new RegExp(part, "gsu"));

/** Where `text` ends when its first `most` letters have room: behind a word. Should that leave no more than
 *  `least` of them, in a word but not in a number; then in a number but not in its figures; then anywhere. */
function endOf(text: string, most: number, least: number): number {
  for (const whole of WHOLE) {
    let end = 0;
    for (const { 0: part, index } of text.matchAll(whole)) {
      if (index! + part.length > most) break;
      end = index! + part.length;
    }
    if (end > least) return end;
  }
  return most;
}

/** The beginning of a text that goes on. */
function goesOn(text: string, most: number): string {
  return `${text.slice(0, endOf(text, most, most / 2))}\u2026`;
}

/** What was typed, as it is printed: its lines, without the empty ones around them. */
function asPrinted(text: string, font: CertificateFont): string {
  const looked = text.slice(0, MOST_SIGNS);
  const lines = looked.split(/\r\n|[\n\v\f\r\x85\u2028\u2029]/).map((line) => inItsLetters(line, font).trimEnd());
  const all = lines.join("\n").trimEnd().replace(/^\n+/, "");
  // (Of a text that was not looked at to its end, the last number may go on.)
  return all.length > MOST_LETTERS || looked !== text ? goesOn(all, Math.min(all.length, MOST_LETTERS) - 1) : all;
}

/** How many of the first letters of `text` have room, as they are drawn. A whole line measures less: pdf-lib
 *  counts pairs that stand closer ("AV"), and does not draw them so. */
function roomIn(width: number, text: string, font: CertificateFont, size: number): number {
  let used = 0;
  let most = 0;
  for (const letter of text) {
    used += font.widthOfTextAtSize(letter, size);
    if (used > width) break;
    most++;
  }
  return most;
}

/** `text`, which goes on, in one line. */
function inOneLine(text: string, font: CertificateFont, size: number, width: number): string {
  return goesOn(text, roomIn(width - font.widthOfTextAtSize("\u2026", size), text, font, size));
}

/** One line in as many as it takes. The gaps in it stay as wide as they are, but where a line ends. */
export function wrapped(text: string, font: CertificateFont, size: number, width: number): string[] {
  const out: string[] = [];
  for (let rest = text; rest; ) {
    const end = endOf(rest, Math.max(1, roomIn(width, rest, font, size)), 0);
    out.push(rest.slice(0, end).trimEnd());
    rest = rest.slice(end).trimStart();
  }
  return out.filter(Boolean);
}

/**
 * Our rows and, under a rule, those that were typed: `width` wide, the first label at `top` and no line of
 * a value under `lowest`. What has no room is told: "\u2026" ends the last line printed of a value that goes
 * on, and stands by itself where more rows would, at most 35 points under `lowest`. A row of which nothing
 * is seen is left out; one whose label is not seen has "?" for it.
 */
export function inItsColumn(
  ours: CertificateRow[],
  typed: CertificateRow[],
  { top, lowest, width }: { top: number; lowest: number; width: number },
  font: CertificateFont,
  bold: CertificateFont,
): CertificateLine[] {
  const out: CertificateLine[] = [];
  let y = top;
  let isUnderOurs = false;
  const more = () => [...out, { kind: "value" as const, text: "\u2026", y }];
  for (const [i, row] of [...ours, ...typed].entries()) {
    if (i === MOST_ROWS) return more();
    const printed = asPrinted(i < ours.length ? row.value.replace(/[\s\x85]+/g, " ") : row.value, font);
    if (!printed) continue;
    const value = printed.split("\n").flatMap((line) => (line ? wrapped(line, font, VALUE_SIZE, width) : [""]));
    if (isUnderOurs && i >= ours.length) {
      out.push({ kind: "rule", text: "", y: y + 6 });
      y -= 12;
    }
    isUnderOurs = i < ours.length;
    const room = Math.floor((y - 13 - lowest) / 15) + 1;
    if (room < 1) return more();
    const label = asPrinted(row.label, bold).replace(/\n+/g, " / ") || "?";
    const isWhole = roomIn(width, label, bold, LABEL_SIZE) === label.length;
    out.push({ kind: "label", text: isWhole ? label : inOneLine(label, bold, LABEL_SIZE, width), y });
    y -= 13;
    if (value.length > room) {
      const last = value[room - 1]!;
      value.splice(room - 1, Infinity, last ? inOneLine(`${last} `, font, VALUE_SIZE, width) : "\u2026");
    }
    for (const text of value) {
      if (text) out.push({ kind: "value", text, y });
      y -= 15;
    }
    y -= 8;
  }
  return out;
}
