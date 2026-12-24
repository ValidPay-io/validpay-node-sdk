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
 *  - With a layer left open (BDC), the seal belongs to it: where the layer is switched off,
 *    the seal is not shown. And the standard allows no picture inside a text left open (BT).
 *    Such a page is to get their ends.
 *  - A shape that has begun, and that no step has painted or dropped, is painted together with
 *    the next one: with the seal's own ground, over the page. Such a page is to get the step
 *    that drops it (`n`).
 *  - A comment with no line end behind it, a (text) or a [list] that never ends take in
 *    whatever is added next, pdf-lib's `Q` first of all. Such a page is to get the end it
 *    lacks.
 *  - A piece whose packing is cut off ends wherever the cut fell, and viewers do not agree on
 *    how much of it they draw: all that comes out, a little less, or nothing. And pdf.js can
 *    make up its last letter, now and then a "(". What such a page gets has to be right for
 *    each of them, or do no harm there; and nothing is taken out of it.
 *  - A `Q` with nothing to close is passed over when the page is shown (by pdf.js, by
 *    Chrome). Behind pdf-lib's `q` it has something to close: the page goes back to its
 *    beginning in the middle of its drawing, its own lines move, and the seal can move
 *    with them. Such a `Q` is to be taken out.
 *  - pdf.js reads a page's pieces as if they were one, and a name at the very end of them
 *    takes in the `Q` that pdf-lib puts behind ("/F1Q"). Such a page is to get a line end.
 *
 * Taking a `Q` out is the only change to a page's own steps, and it is never made on a
 * guess: only when every word and every bracket was understood. Some programs write two
 * steps without a space ("fq"), and viewers do not agree on what that is; where a picture
 * written into the drawing (BI) ends, each viewer guesses in its own way; where two
 * pieces of a drawing meet without a space, one viewer reads one word and another two;
 * and a `Q` throws away what stands unused in front of it ("7 Q"), which without the `Q`
 * would go to the next step. Such a page gets closings only: one too many does no harm
 * (pdf.js, Chrome, Poppler and MuPDF pass over it), one taken away can.
 *
 * Viewers show such pages without a word. With this they look as they did, and the seal
 * lands where it lands on any other page. A page that closes what it opens (nearly
 * every one) needs nothing.
 *
 * Known, and left as it is. On a page of which not everything was understood, or with a piece
 * that is cut off: a `Q` too many stays, and the seal can still land elsewhere, with the
 * closings in another place than without. A shape that two steps written as one word begin is
 * not seen here, and is painted with the seal. A page that ends inside a picture written into
 * it, or inside a <<list of names and values>>: the seal is not shown. One with a piece that is
 * cut off in a text, and a next piece that goes on with that text: pdf.js leaves some such
 * pieces out, and ends the page at the text's bracket. A page that leaves more open than any
 * real one does: it gets nothing. And MuPDF and xpdf do not pass over a `Q` with nothing to
 * close, they go back to the page's beginning: with it taken out they show the page as pdf.js
 * and Chrome do.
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
const STEPS = new Set(
  (
    `b B b* B* BDC BI BMC BT BX c cm CS cs d d0 d1 Do DP EI EMC ET EX f F f* G g gs h i ID j J K k l m M MP n q Q ` +
    `re RG rg ri s S SC sc SCN scn sh T* Tc Td TD Tf Tj TJ TL Tm Tr Ts Tw Tz v w W W* y ' "`
  ).split(" "),
);
const VALUES = new Set(["true", "false", "null"]);
/** What a shape is made of, and what paints it or drops it. (A `W` between them does neither.) */
const SHAPES = new Set("m l c v y h re".split(" "));
const PAINTS = new Set("S s f F f* B B* b b* n".split(" "));
const isOfNumber = (b: number) => (b >= 48 && b <= 57) || b === byte(".") || b === byte("-") || b === byte("+");

/** No real drawing has lists in lists in lists beyond this. */
const DEEPEST_LIST = 100;
/** Nor does one leave more open than this: what a page gets at its end is 4 KB at most.
 *  (28 deep is what the standard asks a viewer to bear.) */
const MOST_LEFT_OPEN = 1_000;

/** Past the dots of a picture that is written into the drawing itself. They can be any
 *  bytes, so its end is a guess, here one close to pdf.js's: an `EI`, a space, nothing but
 *  text behind it. (pdf.js also looks whether the next word is a step, and finds the end of
 *  some packings by their own marks.) Only the closings of the page hang on it. */
function pastDots(drawing: Uint8Array, at: number): number {
  for (; at < drawing.length; at++) {
    if (drawing[at] !== byte("E") || drawing[at + 1] !== byte("I")) continue;
    const isEnd = [...drawing.subarray(at + 2, at + 18)].every(
      (b, n, behind) => b === SPACE || b === LF || b === CR || (n > 0 && ((b > SPACE && b < 128) || (b === 0 && behind[n + 1] !== 0))),
    );
    if (isEnd) return at + 2;
  }
  throw new Error("a picture without an end");
}

/** For a page's drawing, unpacked, in the pieces it lies in: where in each piece a `Q` stands
 *  that has nothing to close (none is named when anything was not understood), and what is
 *  to be put behind the drawing: nothing, for nearly every page. `exact`: each piece came out
 *  to its end, and its check sum fits; else none is named either. */
export function leftOpen(pieces: Uint8Array[], exact = true): { stray: number[][]; closings: string } {
  let understood = true;
  // Viewers put a space between two pieces, or nothing, and no line end: a comment at the
  // end of one runs on into the next.
  const starts: number[] = [];
  const seams = new Set<number>(); // Where two of them meet without a space of their own.
  let length = 0;
  let last = SPACE;
  for (const piece of pieces) {
    if (piece.length > 0 && KIND[last] !== 1 && KIND[piece[0]!] !== 1) seams.add(length - 1);
    starts.push(length);
    length += piece.length + 1;
    last = piece[piece.length - 1] ?? last;
  }
  const drawing = new Uint8Array(length).fill(SPACE);
  pieces.forEach((piece, n) => drawing.set(piece, starts[n]!));

  let open = 0; // Each `q` that has no `Q` so far.
  let layers = 0; // Each BDC and BMC that has no EMC so far.
  let inText = false; // Behind a BT that has no ET so far.
  let shape = false; // One has begun that no step has painted or dropped so far.
  const stray: number[] = [];
  const ends: string[] = []; // What ends each text and list that has begun and not ended.
  let comment = false;
  let picture: { ascii85: boolean } | null = null; // From its BI to its dots.
  let given = false; // A number, name, value, text or list that no step has used so far.
  let isName = false; // The last word is one.
  let at = 0;
  const until = (stop: (b: number) => boolean) => {
    while (at < drawing.length && !stop(drawing[at]!)) at++;
  };
  while (at < drawing.length) {
    const from = at++;
    const first = drawing[from]!;
    if (KIND[first] === 1) {
      if (seams.has(from)) understood = false; // (In the middle of a text or a comment it is no matter.)
      continue;
    }
    if (ends.length > DEEPEST_LIST) throw new Error("lists without an end");
    if (first === byte("%")) {
      until((b) => b === LF || b === CR);
      comment = at === drawing.length;
      continue;
    }
    const unused = given;
    given = true;
    isName = first === byte("/");
    if (first === byte("(")) {
      let depth = 1; // A text can have brackets in it.
      for (; depth > 0 && at < drawing.length; at++) {
        if (drawing[at] === byte("\\")) {
          if (seams.has(++at)) understood = false; // It takes the sign behind it, and which one that is they do not agree.
        } else if (drawing[at] === byte("(")) depth++;
        else if (drawing[at] === byte(")")) depth--;
      }
      if (depth > 0) ends.push(")".repeat(depth));
    } else if (first === byte("<") && drawing[at] !== first) {
      until((b) => b === byte(">")); // A text written in numbers.
      if (at++ === drawing.length) ends.push(">");
    } else if (first === byte("<")) {
      at++;
      ends.push(">>");
    } else if (first === byte("[")) {
      ends.push("]");
    } else if (KIND[first] === 2 && !isName) {
      const end = first === byte(">") && drawing[at] === first ? ">>" : String.fromCharCode(first);
      at += end.length - 1;
      if (ends.pop() !== end) understood = false;
    } else {
      until((b) => KIND[b] !== 0);
      // Chrome ends a name at a byte 80 or FF, which it takes for a space; pdf.js reads on.
      if (isName && drawing.subarray(from, at).some((b) => b > 127)) understood = false;
      if (isName && !picture) continue;
      let numbers = from;
      while (numbers < at && isOfNumber(drawing[numbers]!)) numbers++;
      if (numbers === at) continue;
      const word = String.fromCharCode(...drawing.subarray(from, Math.min(at, from + 20)));
      if (VALUES.has(word)) continue;
      if (isName) {
        if (picture && (word === "/A85" || word === "/ASCII85Decode")) picture.ascii85 = true;
        continue;
      }
      given = false;
      if (!STEPS.has(word) || ends.length > 0) {
        // No step, or one inside a list: what some viewers take for a save and others do not.
        understood = false;
        for (let n = from; n < at; n++) if (drawing[n] === byte("q")) open++;
      } else if (word === "q") open++;
      else if (word === "BDC" || word === "BMC") layers++;
      else if (word === "EMC" && layers > 0) layers--;
      else if (word === "BT" || word === "ET") inText = word === "BT";
      else if (SHAPES.has(word)) shape = true;
      else if (PAINTS.has(word)) shape = false;
      else if (word === "Q" && open > 0) open--;
      else if (word === "Q" && unused) understood = false;
      else if (word === "Q") stray.push(from);
      else if (word === "BI") {
        understood = false;
        picture = { ascii85: false };
      } else if (word === "ID" && picture) {
        if (picture.ascii85) until((b) => b === byte("~")); // Dots written as letters: an EI among them is none.
        at = pastDots(drawing, at);
        picture = null;
      }
    }
  }
  // (A <<list of names and values>> may lack more than its end: a value.)
  const missing = ends.includes(">>") ? [] : ends.reverse();
  if (open + layers + missing.join("").length > MOST_LEFT_OPEN) throw new Error("more left open than any real drawing leaves");
  // A ")" stands behind a "%", each on a line of its own. Where its text is open, the "%" is one more letter in it. Where
  // it is not, the line is a comment: a viewer can have left out a piece that it cannot unpack, read more or less of one
  // that is cut off, or found the end of a picture elsewhere; and a ")" with nothing to close ends the page in pdf.js. (A
  // "]" and a ">" with nothing to close are passed over.)
  const closed = missing.map((end) => (end[0] === ")" ? "%)\n".repeat(end.length) : `${end}\n`)).join("");
  // Behind a piece that is cut off the made-up letter can have begun a text, or taken the place of the step that paints.
  const made = exact ? "" : "%)\n";
  const lacks = `${made}${closed}${inText ? "ET\n" : ""}${shape || !exact ? "n\n" : ""}${"EMC\n".repeat(layers)}${"Q\n".repeat(open)}`;
  const runsOn = KIND[last] !== 1 && (isName || !understood);
  const closings = comment || runsOn || lacks ? `\n${lacks}` : "";
  const inPieces = pieces.map((): number[] => []);
  let n = 0;
  for (const place of understood && exact ? stray : []) {
    while (n + 1 < starts.length && starts[n + 1]! <= place) n++;
    inPieces[n]!.push(place - starts[n]!);
  }
  return { stray: inPieces, closings };
}
