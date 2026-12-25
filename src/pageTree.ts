/**
 * Which page is the page asked for: the one that viewers show there. In a PDF's tree of pages each
 * page and each branch has to say which of the two it is (/Type), and has to be an object of its
 * own. Viewers do without both: what has no /Kids is a page to them, also where it lies in the list
 * itself. pdf-lib passes over a page that does not say it, takes each page behind it for the one
 * before, and gives up at one that lies in the list. So before pdf-lib counts them, each is made to
 * say what it is, in an object of its own (`sayWhatTheyAre`), and what it counts is held against
 * what viewers show (`pagesShown`). The same rule as the website's.
 *
 * pdf-lib is handed in, not imported: it is an optional peer dependency.
 */
interface Dict {
  entries(): Array<[unknown, unknown]>;
  get(name: unknown): unknown;
  has(name: unknown): boolean;
}
interface List {
  asArray(): unknown[];
  set(place: number, object: unknown): void;
}
interface Branch extends Dict {
  Kids(): List;
}
interface Made {
  fromMapWithContext(entries: Map<unknown, unknown>, context: ObjectsOfFile): unknown;
}
interface ObjectsOfFile {
  lookup(there: unknown): unknown;
  register(object: unknown): unknown;
  assign(ref: unknown, object: unknown): void;
}

/** What this asks of pdf-lib. */
export interface LibOfTree {
  PDFName: (abstract new (...args: never[]) => unknown) & { of(name: string): unknown };
  PDFNumber: abstract new (...args: never[]) => { asNumber(): number };
  PDFRef: abstract new (...args: never[]) => unknown;
  PDFArray: abstract new (...args: never[]) => List;
  PDFDict: abstract new (...args: never[]) => Dict;
  PDFPageLeaf: (abstract new (...args: never[]) => unknown) & Made;
  PDFPageTree: (abstract new (...args: never[]) => Branch) & Made;
}

/** What this asks of a pdf-lib document. */
export interface DocumentOfPages {
  catalog: { get(name: unknown): unknown; set(name: unknown, object: unknown): void };
  context: ObjectsOfFile;
}

export function sayWhatTheyAre(lib: LibOfTree, { catalog, context }: DocumentOfPages): void {
  const { PDFName, PDFRef, PDFArray, PDFDict, PDFPageLeaf, PDFPageTree } = lib;
  const [PAGE, PAGES, TYPE, KIDS] = ["Page", "Pages", "Type", "Kids"].map((name) => PDFName.of(name));
  /** Puts right what stands there and all that hangs on it, and gives back what is to stand there. */
  const putRight = (there: unknown): unknown => {
    const node = context.lookup(there);
    if (!(node instanceof PDFDict)) return there; // Nothing that a viewer shows.
    const says = context.lookup(node.get(TYPE));
    const isPage = says === PAGE || !node.has(KIDS);
    const kids = isPage ? undefined : context.lookup(node.get(KIDS));
    if (!isPage && !(kids instanceof PDFArray)) return there; // Neither a page nor a branch.
    const Right = isPage ? PDFPageLeaf : PDFPageTree;
    let ref = there;
    if (!(there instanceof PDFRef && node instanceof Right)) {
      const right = Right.fromMapWithContext(new Map(node.entries()).set(TYPE, isPage ? PAGE : PAGES), context);
      // What says that it is something else (a font, the catalog) stays what it is under its own number.
      const isAnother = says instanceof PDFName && says !== PAGE && says !== PAGES;
      if (there instanceof PDFRef && !isAnother) context.assign(there, right);
      else ref = context.register(right);
    }
    if (kids instanceof PDFArray) for (const [place, kid] of kids.asArray().entries()) kids.set(place, putRight(kid));
    return ref;
  };
  catalog.set(PAGES, putRight(catalog.get(PAGES)));
}

/**
 * The pages as viewers show them, one behind the other, of those that pdf-lib found (`getPages()`,
 * after `sayWhatTheyAre`). null stands where nobody can tell the page: for an entry that leads to
 * nothing, which pdf-lib passes over, and where a branch says another number of pages than it holds
 * and viewers differ. Chrome goes by the pages that it holds. PDF.js passes the branch by its
 * number, unless it does not find its last page in that way.
 */
export function pagesShown<Page extends { node: unknown }>(
  lib: LibOfTree,
  { catalog, context }: DocumentOfPages,
  found: Page[],
): Array<Page | null> {
  const { PDFName, PDFNumber, PDFPageLeaf, PDFPageTree } = lib;
  const COUNT = PDFName.of("Count");
  const top = context.lookup(catalog.get(PDFName.of("Pages")));

  /** How many pages a branch says that it holds. */
  const numberOf = (branch: Dict): number | undefined => {
    const says = context.lookup(branch.get(COUNT));
    const number = says instanceof PDFNumber ? says.asNumber() : -1;
    return Number.isInteger(number) && number >= 0 ? number : undefined;
  };

  const shown: Array<Page | null> = [];
  let next = 0;
  let isSound = true;
  const walk = (branch: Branch): void => {
    for (const there of branch.Kids().asArray()) {
      const kid = context.lookup(there);
      const from = shown.length;
      if (kid instanceof PDFPageTree) {
        walk(kid);
        const held = shown.length - from;
        if ((numberOf(kid) ?? held) !== held) isSound = false;
      } else {
        shown.push(kid instanceof PDFPageLeaf ? (found[next++] ?? null) : null);
      }
    }
  };

  /** The page at this place (from 0) as PDF.js looks for it: past each branch by the number that it says. */
  const byNumbers = (place: number): unknown => {
    let passed = 0;
    /** undefined: not in here. null: here the search ends. */
    const look = (node: unknown): unknown => {
      if (node instanceof PDFPageLeaf) return passed++ === place ? node : undefined;
      if (!(node instanceof PDFPageTree)) return null;
      const says = numberOf(node);
      if (says !== undefined && passed + says <= place) {
        passed += says;
        return undefined;
      }
      for (const kid of node.Kids().asArray()) {
        const page = look(context.lookup(kid));
        if (page !== undefined) return page;
      }
      return undefined;
    };
    return look(top) ?? undefined;
  };

  if (!(top instanceof PDFPageTree)) return found;
  walk(top);
  const all = numberOf(top) ?? 0;
  if (!byNumbers(all - 1)) return shown;
  // What stands behind as many pages as the document says it has, no viewer shows.
  return shown.slice(0, all).map((page, place) => (page && (isSound || byNumbers(place) === page.node) ? page : null));
}
