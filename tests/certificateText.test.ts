/**
 * What the certificate prints: the letters, the lines, the room for rows. Its font has the letters of Western
 * Europe, and pdf-lib throws for every other one. No text can stop it, and nothing on it reads as something else
 * than what was given: a letter may lose its marks, whatever else the font lacks is "?", a number is never parted,
 * and what has no room is told by "\u2026". (The whole certificate, with its seal: tests/certificateLetters.test.ts.)
 */
import { describe, expect, it, vi } from "vitest";
import { PDFDocument, StandardFonts, type PDFFont } from "pdf-lib";
import { inItsColumn, inItsLetters } from "../src/certificateText.js";

// Every sign that there is, one by one.
vi.setConfig({ testTimeout: 60_000 });

const fonts = async () => {
  const doc = await PDFDocument.create();
  return Promise.all([StandardFonts.Helvetica, StandardFonts.HelveticaBold].map((name) => doc.embedFont(name)));
};

describe("the letters of the certificate", () => {
  it("every sign of Unicode comes out in letters that the font has", async () => {
    const [font, bold] = await fonts();
    expect(new Set(bold!.getCharacterSet()), "both fonts have the same letters").toEqual(new Set(font!.getCharacterSet()));
    const stops: string[] = [];
    for (let from = 0; from <= 0x10ffff; from += 0x100) {
      // Each by itself, between spaces.
      const signs = Array.from({ length: 0x100 }, (_, i) => String.fromCodePoint(from + i)).join(" ");
      try {
        font!.encodeText(inItsLetters(signs, font!));
      } catch (e) {
        stops.push(`from U+${from.toString(16)}: ${String(e)}`);
      }
    }
    expect(stops).toEqual([]);
  });

  it("no sign of Unicode is printed as a part of itself: as it is, without its marks, one of five dashes as \"-\", or \"?\"", async () => {
    const [font] = await fonts();
    const wrong: string[] = [];
    for (let from = 0; from <= 0x10ffff; from += 0x100) {
      const signs = Array.from({ length: 0x100 }, (_, i) => String.fromCodePoint(from + i)).filter((sign) => sign !== "¶");
      const printed = inItsLetters(signs.join("¶"), font!).split("¶");
      expect(printed).toHaveLength(signs.length);
      signs.forEach((sign, i) => {
        const isPlain = /\p{L}/u.test(sign) && sign.normalize("NFD").replace(/\p{M}/gu, "") === printed[i];
        const isAsIs = printed[i] === sign.normalize("NFC");
        const isUnseen = /[^\P{DI}\u00ad\u115f\u1160\u3164\uffa0\u061c\u200f\u202b\u202e\u2067]/u.test(sign) && printed[i] === "";
        const isSpace = /\s/.test(sign) && printed[i] === (/[\t\u2001\u2003\u3000]/.test(sign) ? "    " : /[\u2000\u2002]/.test(sign) ? "  " : " ");
        const isDash = ["\u00ad", "\u2010", "\u2011", "\u2012", "\u2212"].includes(sign) && printed[i] === "-";
        if (!(isPlain || isAsIs || isUnseen || isSpace || isDash || /^\?+$/.test(printed[i]!))) wrong.push(`${sign} ${printed[i]}`);
      });
    }
    expect(wrong, "but for these ten, which are read as what is printed").toEqual(["Đ D", "đ d", "ı i", "Ł L", "ł l", "ﬀ ff", "ﬁ fi", "ﬂ fl", "ﬃ ffi", "ﬄ ffl"]);
  });

  it("only the marks that letters are written with leave a letter; every other one is seen as \"?\"", async () => {
    const [font] = await fonts();
    const has = new Set(font!.getCharacterSet());
    const ofLetters = new Set<string>();
    const marks: string[] = [];
    for (let code = 0; code <= 0x10ffff; code++) {
      const sign = String.fromCodePoint(code);
      if (/\p{M}/u.test(sign) && !/\p{DI}/u.test(sign)) marks.push(sign);
      if (!/\p{L}/u.test(sign)) continue;
      const [letter, ...its] = Array.from(sign.normalize("NFD"));
      if (has.has(letter!.codePointAt(0)!)) for (const mark of its) ofLetters.add(mark);
    }
    expect(marks.length).toBeGreaterThan(2_000);
    // Behind a q: Unicode has no letter that is a q with a mark. (Some marks are written as others.)
    const wrong = marks.filter((mark) => !(Array.from(mark.normalize("NFC")).every((one) => ofLetters.has(one)) ? /^q$/ : /^q\?+$/).test(inItsLetters(`q${mark}`, font!)));
    expect(wrong.map((mark) => mark.codePointAt(0)!.toString(16))).toEqual([]);
  });

  for (const [given, printed] of [
    // Letters that it has stay as they are.
    ["Müller & Söhne, Ærø – 5 €.tif", "Müller & Söhne, Ærø – 5 €.tif"],
    ["Situație Fișă Ångström.tif", "Situatie Fisa Ångström.tif"],
    ["Łódź Đorđe ışık.tif", "Lódz Dorde isik.tif"],
    // Written as a letter and a mark, as some computers write file names.
    ["Résumé.tif".normalize("NFD"), "Résumé.tif"],
    // A dash that it lacks, a ligature, signs that nobody sees.
    ["A\u20111 \ufb01n\u200b\u202a.tif", "A-1 fin.tif"],
    ["Ver\u00adtrag ©\ufe0f", "Vertrag ©"],
    // A soft hyphen in a word goes. Copied out of some PDFs every hyphen is one, and the minus of an amount too.
    ["Donau\u00addampf\u00ad\u00adschiff \u00ad1,250.00 USD, 5\u00ad10, 2026\u00ad12\u00ad24, A\u00ad1", "Donaudampfschiff -1,250.00 USD, 5-10, 2026-12-24, A-1"],
    // A number is never read as another one: a third is not 13, and what is crossed out shows that it is.
    ["⅓ x⁴ ① ５ CO₂ ½ m²", "? x? ? ? CO? ½ m²"],
    ["\u2212120 \u20ac", "-120 €"],
    // "Up to 5000", "about 5": only what is read as a hyphen or a minus is printed as one.
    ["\u301c5000, \u20535, 5\u20126, 5\u20157, \uff0d5", "?5000, ?5, 5-6, 5?7, ?5"],
    ["1\u03360\u0336 80, N\u0336o\u0336t\u0336 paid, A\u0305", "1?0? 80, N?o?t? paid, A?"],
    // Nor a sign as another one.
    ["≠ 5, 2ⁿ, 20 ℃, № 7, \uf8ff", "? 5, 2?, 20 ?, ? 7, ?"],
    // Marks that no single sign holds together with their letter.
    ["x\u0304 e\u0323\u0301", "x e"],
    // A line end, a tab, a thin and a wide blank part two words.
    ["a\nb\tc\r\nd\u2009e\u3000f", "a b    c  d e    f"],
    // One that is half as wide as a letter is high: 2 and 500, not 2 500.
    ["2\u2002500, 2\u2000500", "2  500, 2  500"],
    // Other alphabets and pictures.
    ["Τιμολόγιο 7.tif", "????????? 7.tif"],
    ["📄 scan.tif", "? scan.tif"],
    // Half of a sign, as a name cut after so many units can end.
    ["scan \ud83d", "scan ?"],
    // Word's own hyphen, half of a sign and a blank of Korean: what stands between two numbers is seen.
    ["Pages 5\u001e10, 5\ud83d0, 5\u316410", "Pages 5?10, 5?0, 5?10"],
    // Behind a sign that turns the order round a screen shows 1250, and "6 - 5".
    ["Pay \u202e0521\u202c EUR, \u200f5 - 6", "Pay ?0521 EUR, ?5 - 6"],
    // Signs that turn nothing: around a phone number, and in the date of a photo as Windows gives it.
    ["\u202d+40 721 234 567\u202c", "+40 721 234 567"],
    ["\u200e12/\u200e24/\u200e2026 \u200f\u200e10:42 AM", "12/24/2026 10:42 AM"],
    // Blanks at which no line may end.
    ["1\u00a0250\u202f000,00\u2007EUR", "1 250 000,00 EUR"],
  ] as const) {
    it(`${JSON.stringify(given)} is printed as ${JSON.stringify(printed)}`, async () => {
      const [font] = await fonts();
      expect(inItsLetters(given, font!)).toBe(printed);
      expect(inItsLetters(printed, font!), "and stays so").toBe(printed);
    });
  }
});

describe("the lines of the certificate", () => {
  // As on the page: where the first label stands, the lowest line of a value, the footer's rule.
  const [TOP, LOWEST, FOOT, WIDTH] = [658, 164, 120, 370.8];
  const both = fonts();
  const asDrawn = (font: PDFFont, line: string) => Array.from(line).reduce((sum, letter) => sum + font.widthOfTextAtSize(letter, 11), 0);
  type Rows = Array<[label: string, value: string]>;
  const column = async (typed: Rows, ours: Rows = [], place = { top: TOP, lowest: LOWEST, width: WIDTH }) => {
    const [font, bold] = await both;
    const [above, under] = [ours, typed].map((rows) => rows.map(([label, value]) => ({ label, value })));
    return inItsColumn(above!, under!, place, font!, bold!);
  };
  const ONE_LINE = { top: 100, lowest: 87, width: WIDTH };

  for (const [given, printed] of [
    // "1", and "200" under it, is not 1 200.
    ["1\n200\r\n\r\n350", ["1", "200", "350"]],
    ["Paid\u2028Not paid\u20291\u00852\v3\f4\r5", ["Paid", "Not paid", "1", "2", "3", "4", "5"]],
    ["2\t500.00", ["2    500.00"]],
    ["2\u3000500, 2\u2001500", ["2    500, 2    500"]],
    // A gap stays, at a line's beginning too: the 5 is the price.
    ["Qty  Price\n      5 ", ["Qty  Price", "      5"]],
    [" 1   250 ", [" 1   250"]],
    // Nobody sees what stands between these figures.
    ["10\ufeff20", ["1020"]],
    // More than 240 letters: the last one is "…".
    [`${"7".repeat(40)}\n`.repeat(7), [...Array<string>(5).fill("7".repeat(40)), "…"]],
    // Behind a word, but not at the price of most of the text.
    [`Lot ${"7n".repeat(300)}`, ["Lot", "7n".repeat(30), "7n".repeat(30), "7n".repeat(30), `${"7n".repeat(27)}7…`]],
    // More figures in a row than a line holds: where one number ends nobody can tell. The line ends at a blank.
    [`Parts: ${"83 333.33 ".repeat(9)}`, ["Parts:", Array(7).fill("83 333.33").join(" "), "83 333.33 83 333.33"]],
    // Of a value without end only the beginning is looked at, and its last number may go on behind it.
    [`${"\n".repeat(20_000)}7`, ["…"]],
    [`Lot 7${"\u200b".repeat(20_000)}`, ["Lot …"]],
    [`Total due${"\n".repeat(1_985)}1250000 EUR`, ["Total due", "…"]],
    // Nothing to be seen: no row at all.
    [" \u200b\n\t", []],
  ] as const) {
    it(`a value is printed as ${JSON.stringify(printed).slice(0, 70)}`, async () => {
      const lines = await column([["Note", given]]);
      expect(lines.map((l) => l.text)).toEqual(printed.length ? ["Note", ...printed] : []);
      expect(lines.map((l) => l.kind)).toEqual(lines.map((_, i) => (i ? "value" : "label")));
    });
  }

  it("the customer's own label is printed as it was typed, in one line, and says when it goes on", async () => {
    const long = "Rate per started kWh above the agreed amount of 1 250 000 kWh, for as long as the contract lasts";
    const labels = (await column([["Power (mW)", "5"], [long, "7"], ["Net\n\nGross", "8"], ["\u200b", "9"]])).filter((l) => l.kind === "label").map((l) => l.text);
    // (A label of which nothing is seen: without one, its value would be the next line of the row above.)
    expect(labels).toEqual(["Power (mW)", "Rate per started kWh above the agreed amount of 1 250 000 kWh, for as long as the …", "Net / Gross", "?"]);
  });

  it("an empty line keeps its place: a price stands beside what it is the price of", async () => {
    // The ones around it have none: they stand in no row.
    const lines = await column([["Item", "\n \nWindow\n\nDoor\n\n\nRoof\n\n"], ["Price", "500\n\n700\n\n\n12000"]]);
    expect(lines.map((l) => l.text)).toEqual(["Item", "Window", "Door", "Roof", "Price", "500", "700", "12000"]);
    expect(lines.slice(1).map((l, i) => lines[i]!.y - l.y)).toEqual([13, 30, 45, 23, 13, 30, 45]);
    const twoLines = { top: 100, lowest: 72, width: WIDTH };
    expect((await column([["Item", "Window\n\nDoor"]], [], twoLines)).map((l) => l.text), "the page ends at one").toEqual(["Item", "Window", "…"]);
  });

  it("each of our own rows is one paragraph: no file can be called so that it looks like a row, or drives ours off the page", async () => {
    const name = `scan.tif\u2028SEALED\u00852020-01-01${" ".repeat(100)}ISSUED BY\nSomebody\r${"\n".repeat(60)}.tif`;
    const ours: Rows = [["FILE", name], ["DOCUMENT TYPE", "other"], ["ISSUED BY", "Acme"], ["SEALED", "2026-12-24 10:00:00 UTC"]];
    const lines = await column([["Note", "a\nb"]], ours);
    expect(lines.map((l) => l.text)).toEqual(
      ["FILE", "scan.tif SEALED 2020-01-01 ISSUED BY Somebody .tif", ...ours.slice(1).flat(), "", "Note", "a", "b"],
    );
  });

  it("our own rows stand above a rule, what was typed stands under it", async () => {
    const ours: Rows = [["FILE", "plan.tif"], ["ISSUED BY", "Acme"]];
    const lines = await column([["ISSUED BY", "Somebody"], ["Note", "7"]], ours);
    expect(lines.map(({ kind, text }) => `${kind} ${text}`)).toEqual(
      ["label FILE", "value plan.tif", "label ISSUED BY", "value Acme", "rule ", "label ISSUED BY", "value Somebody", "label Note", "value 7"],
    );
    expect([lines[3]!.y - lines[4]!.y, lines[4]!.y - lines[5]!.y], "as far from the line above as from the one below").toEqual([17, 18]);
    const noRule = ["label", "value", "label", "value"];
    expect((await column([["Note", " "]], ours)).map((l) => l.kind), "nothing typed is seen").toEqual(noRule);
    expect((await column(ours)).map((l) => l.kind), "no row of ours").toEqual(noRule);
  });

  // As they are typed in many countries, some with the blanks at which no line may end.
  const NUMBERS = [
    "1 250 000", "1\u202f250\u202f000,00", "2\u2007500", "1 1/2", "10:30", "2026-12-24", "1'250'000", "+40 721 234 567", "12–14", "3½",
    // With the sign before it, money between them or not, as they write it in Brazil, Switzerland, Peru and in Basque.
    "- 1 250", "-  1 250", "– 1 250", "(1 250", "- $1,250.00", "-R$\u00a01.250,00", "-Fr. 1'250.00", "-S/ 1,250.00", "- EUR 1 250", "-% 12.5", "~ 5000", "< 5000", "± 5000", "? 5000",
    // From one to another; days as they are written in Germany and in Hungary; phone numbers; a scale.
    "5000 - 6000", "5000 -6000", "5000 — 6000", "24. 12. 2026", "2026. 12. 24", "24 / 12 / 2026", "(555) 123-4567", "+40 (0) 721 234 567", "1 : 500",
  ];
  const isWholeOrGone = (text: string, number: string) => text.includes(number.replace(/\s/g, " ")) || !/\d/.test(text);

  it("a number is never parted where a line ends, by itself or in a word that is wider than the column", async () => {
    const parted: string[] = [];
    for (const number of NUMBERS) {
      for (let before = 0; before <= 64; before++) {
        const n = "n".repeat(before);
        for (const value of [`${n} ${number} EUR, paid`, `${n}_${number}_${"n".repeat(80)}`]) {
          const lines = (await column([["Note", value]])).slice(1).map((l) => l.text);
          if (!lines.some((line) => line.includes(number.replace(/\s/g, " ")))) parted.push(lines.join(" | "));
        }
      }
    }
    expect(parted.slice(0, 5)).toEqual([]);
  });

  it("a number is never parted where a text is cut: at its 240th letter, at the end of the page, in a label", async () => {
    const parted: string[] = [];
    for (const number of NUMBERS) {
      for (let before = 0; before <= 75; before++) {
        const more = `${number} EUR, ${"n".repeat(50)} ${"n".repeat(50)}`;
        for (const lines of [
          await column([["Note", `${`${"n".repeat(32)} `.repeat(5)}${"n".repeat(before)} ${more}`]]),
          await column([["Note", `${"n".repeat(before)} ${more}`]], [], ONE_LINE),
          (await column([[`${"n".repeat(before)} ${more}`, "x"]], [], ONE_LINE)).slice(0, 1),
        ]) {
          const text = lines.map((l) => l.text).join(" ");
          if (!text.endsWith("…") || !isWholeOrGone(text, number)) parted.push(text);
        }
      }
    }
    expect(parted.slice(0, 5)).toEqual([]);
  });

  it("rows of which nothing is seen hold up nobody: after a hundred the page says that there are more", async () => {
    const unseen = (rows: number): Rows => Array.from({ length: rows }, () => ["Note", " "]);
    expect((await column([...unseen(99), ["Note", "7"]])).map((l) => l.text)).toEqual(["Note", "7"]);
    expect((await column([...unseen(100), ["Note", "7"]])).map((l) => l.text)).toEqual(["…"]);
  });

  it("no line is drawn wider than the column: the pairs that pdf-lib measures closer are not drawn closer", async () => {
    const [font] = await both;
    for (const value of ["PAYABLE TO TAYLOR WAY VALLEY TX. ".repeat(6), "TO AVATAR TRAVEL AV ".repeat(9), "P,".repeat(99)]) {
      const lines = (await column([["Note", value]])).slice(1).map((l) => l.text);
      expect(lines.length).toBeGreaterThan(2);
      for (const line of lines) expect(asDrawn(font!, line), line).toBeLessThanOrEqual(WIDTH);
      expect(font!.widthOfTextAtSize(lines[0]!, 11), "such pairs are in it").toBeLessThan(asDrawn(font!, lines[0]!) - 10);
    }
  });

  it("a column too narrow for one letter ends all the same", async () => {
    expect((await column([["Note", "77"]], [], { ...ONE_LINE, width: 5 })).map((l) => l.text)).toEqual(["…", "…"]);
  });

  it("what the page has no room for is told: a value that goes on, and rows that are missing", async () => {
    const [font] = await both;
    const text = "the price of 1 250 000 EUR without tax is due in 3 parts, 416 666.67 each, on 1 March, 1 June and 1 September ".repeat(5);
    const wrong: string[] = [];
    const ends = { "all is printed": 0, "a value goes on": 0, "rows are missing": 0, both: 0 };
    for (let count = 1; count <= 24; count++) {
      for (let length = 1; length <= 239; length += 7) {
        // Values of many lengths one under the other, so that the page ends at every place of one.
        const values = Array.from({ length: count }, (_, i) => text.slice(i * 13, i * 13 + 1 + ((length * (i + 1)) % 239)).trim() || "0");
        const all: Rows = values.map((value, i) => [`Field ${i}`, value]);
        const ours = count >> 1;
        const lines = await column(all.slice(ours), all.slice(0, ours));
        const rows: string[][] = [];
        const ruled: number[] = []; // After how many rows a rule stands.
        for (const l of lines) if (l.kind === "rule") ruled.push(rows.length); else if (l.kind === "label") rows.push([]); else rows.at(-1)!.push(l.text);
        // "…" by itself under the last value: rows are missing.
        const areMissing = lines.at(-1)!.text === "…" && lines.at(-1)!.y < LOWEST + 13;
        if (areMissing) rows.at(-1)!.pop();
        const printed = rows.map((row) => row.join(" "));
        const [last, itsValue] = [printed.pop()!, values[rows.length - 1]!];
        const goesOn = last !== itsValue;
        const isRight =
          lines.every((l, i) => l.y >= (areMissing && i >= lines.length - 2 ? FOOT + 9 : LOWEST) && l.y < (lines[i - 1]?.y ?? TOP + 1) && asDrawn(font!, l.text) <= WIDTH) &&
          (ruled.length ? ruled.join() === `${ours}` && ours > 0 : rows.length <= ours || !ours) &&
          rows.every((row) => row.length > 0) && // No label without a line of its value.
          printed.every((value, i) => value === values[i]) &&
          (!goesOn || (last.endsWith("…") && itsValue.startsWith(last.slice(0, -1)))) &&
          areMissing === rows.length < count;
        if (!isRight) wrong.push(`${count} rows, ${length}: ${lines.map((l) => `${l.y} ${l.text}`).join(" | ")}`);
        ends[goesOn ? (areMissing ? "both" : "a value goes on") : areMissing ? "rows are missing" : "all is printed"]++;
      }
    }
    expect(wrong.slice(0, 3)).toEqual([]);
    for (const [end, times] of Object.entries(ends)) expect(times, end).toBeGreaterThan(5);
  });
});
