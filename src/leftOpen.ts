/**
 * What a page's own drawing leaves open. No imports: the same file, byte for byte, on
 * the website (src/lib), in the API (src/services) and in the kits.
 *
 * A PDF page is drawn by a list of steps. `q` keeps the state of the pen (how far it is
 * moved, turned and scaled, what it is clipped to, how opaque it draws), `Q` goes back
 * to the state kept last. What is added to a page is drawn after those steps, so
 * pdf-lib puts the page's own ones between a `q` and a `Q` of its own: whatever they
 * changed is gone when the seal is drawn. That holds only for a page that closes what
 * it opens and nothing more:
 *
 *  - With a `q` left open, pdf-lib's `Q` closes the page's and not its own, and the seal
 *    is drawn in the state the page left: elsewhere, in another size, or clipped away.
 *    Such a page is to get the closings it lacks, behind its own steps.
 *  - A `Q` with nothing to close is passed over when the page is shown (pdf.js: restore
 *    with nothing kept). Behind pdf-lib's `q` it has something to close: the page goes
 *    back to its beginning in the middle of its drawing, its own lines move, and the
 *    seal can move with them. Such a `Q` is to be taken out (Builder 3's find, Dec 23),
 *    but only when every word of the drawing was understood: a closing too many does no
 *    harm, one taken away can. Some programs write two steps without a space ("fq"),
 *    and viewers do not agree on what that is: such a page gets closings only.
 *  - A comment with no line end behind it takes in whatever is added next, pdf-lib's
 *    `Q` first of all. Such a page is to get its line end.
 *
 * Viewers show such pages without a word. With this they look as they did, and the seal
 * lands where it lands on any other page. A page that closes what it opens (nearly
 * every one) needs nothing.
 */
const byte = (char: string) => char.charCodeAt(0);
const LF = byte("\n");
const CR = byte("\r");
const SPACE = byte(" ");

/** Each byte to the reader of a page's drawing: 1 a space, 2 a mark that ends a word, 0 part of a word. */
const KIND = new Uint8Array(256);
for (const space of [0, 9, LF, 12, CR, SPACE]) KIND[space] = 1;
for (const mark of "()<>[]{}/%") KIND[byte(mark)] = 2;

/** Every step a drawing can have (ISO 32000-1, table A.1), and the words that are values. */
const KNOWN = new Set(
  (
    `b B b* B* BDC BI BMC BT BX c cm CS cs d d0 d1 Do DP EI EMC ET EX f F f* G g gs h i ID j J K k l m M MP n q Q ` +
    `re RG rg ri s S SC sc SCN scn sh T* Tc Td TD Tf Tj TJ TL Tm Tr Ts Tw Tz v w W W* y ' " true false null`
  ).split(" "),
);
const isOfNumber = (b: number) => (b >= 48 && b <= 57) || b === byte(".") || b === byte("-") || b === byte("+");

/** Past the (text) that begins at `at`, with the brackets inside it. */
function pastText(drawing: Uint8Array, at: number): number {
  let depth = 0;
  for (; at < drawing.length; at++) {
    if (drawing[at] === byte("\\")) at++;
    else if (drawing[at] === byte("(")) depth++;
    else if (drawing[at] === byte(")") && --depth === 0) return at + 1;
  }
  return at;
}

/** Past the dots of a picture that is written into the drawing itself. They can be any
 *  bytes, so its end is found as pdf.js finds it: an `EI` with nothing but text behind it. */
function pastDots(drawing: Uint8Array, at: number): number {
  for (; at < drawing.length; at++) {
    if (drawing[at] !== byte("E") || drawing[at + 1] !== byte("I")) continue;
    const behind = [...drawing.subarray(at + 2, at + 18)];
    if (behind.every((b, n) => KIND[b] === 1 || (n > 0 && b > 32 && b < 127))) return at + 2;
  }
  throw new Error("a picture without an end");
}

/** How many `q` the drawing never closes, where each `Q` stands that has nothing to close
 *  (none is named when a word was not understood), and whether it ends inside a comment. */
export function leftOpen(drawing: Uint8Array): { open: number; stray: number[]; comment: boolean } {
  let open = 0;
  const stray: number[] = [];
  let comment = false;
  let understood = true;
  let picture: { ascii85: boolean } | null = null; // From its BI to its dots.
  let at = 0;
  const until = (stop: (b: number) => boolean) => {
    while (at < drawing.length && !stop(drawing[at]!)) at++;
  };
  while (at < drawing.length) {
    const from = at++;
    const first = drawing[from]!;
    if (first === byte("%")) {
      until((b) => b === LF || b === CR);
      comment = at === drawing.length;
    } else if (first === byte("(")) at = pastText(drawing, from);
    else if (first === byte("<")) {
      if (drawing[at] === byte("<")) at++; // A list of names and values: read as any words.
      else until((b) => b === byte(">"));
    } else if (KIND[first] === 0 || first === byte("/")) {
      until((b) => KIND[b] !== 0);
      if (first === byte("/") && !picture) continue;
      const letters = drawing.subarray(from, at);
      if (letters.every(isOfNumber)) continue;
      const word = String.fromCharCode(...letters.subarray(0, 20));
      if (word === "q") open++;
      else if (word === "Q" && open > 0) open--;
      else if (word === "Q") stray.push(from);
      else if (word === "BI") picture = { ascii85: false };
      else if (picture && (word === "/A85" || word === "/ASCII85Decode")) picture.ascii85 = true;
      else if (picture && word === "ID") {
        if (picture.ascii85) until((b) => b === byte("~")); // Dots written as letters: an EI among them is none.
        at = pastDots(drawing, at);
        picture = null;
      } else if (first !== byte("/") && !KNOWN.has(word)) {
        understood = false;
        open += letters.filter((b) => b === byte("q")).length; // Each may be a save.
      }
    }
  }
  return { open, stray: understood ? stray : [], comment };
}
