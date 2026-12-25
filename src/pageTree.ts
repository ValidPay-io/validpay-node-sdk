/**
 * Which page is the page asked for: the one that viewers show there. In a PDF's tree of pages each
 * page and each branch has to say which of the two it is (/Type), and has to be an object of its
 * own. Viewers do without both: what has no /Kids is a page to them, also where it lies in the list
 * itself. pdf-lib passes over a page that does not say it, takes each page behind it for the one
 * before, and gives up at one that lies in the list. So before pdf-lib counts them, each is made to
 * say what it is, in an object of its own (`sayWhatTheyAre`), and what it counts is held against
 * what viewers show (`pagesShown`). The same rule as the website's and the API's.
 *
 * pdf-lib is handed in, not imported: it is an optional peer dependency.
 */
import { ValidPayError } from "./types.js";

interface Dict {
  entries(): Array<[unknown, unknown]>;
  get(name: unknown): unknown;
  has(name: unknown): boolean;
  delete(name: unknown): boolean;
}
interface List {
  asArray(): unknown[];
  set(place: number, object: unknown): void;
}
interface Made {
  fromMapWithContext(entries: Map<unknown, unknown>, context: ObjectsOfFile): unknown;
}
interface ObjectsOfFile {
  largestObjectNumber: number;
  enumerateIndirectObjects(): Array<[unknown, unknown]>;
  lookup(there: unknown): unknown;
  register(object: unknown): unknown;
  assign(ref: unknown, object: unknown): void;
}

/** What this asks of pdf-lib. */
export interface LibOfTree {
  PDFName: (abstract new (...args: never[]) => unknown) & { of(name: string): unknown };
  PDFNumber: abstract new (...args: never[]) => { asNumber(): number };
  PDFRef: abstract new (...args: never[]) => { objectNumber: number };
  PDFArray: abstract new (...args: never[]) => List;
  PDFDict: abstract new (...args: never[]) => Dict;
  PDFStream: abstract new (...args: never[]) => { dict: unknown };
  PDFPageLeaf: (abstract new (...args: never[]) => Dict) & Made;
  PDFPageTree: (abstract new (...args: never[]) => Dict) & Made;
}

/** What this asks of a pdf-lib document. */
export interface DocumentOfPages {
  catalog: { get(name: unknown): unknown; set(name: unknown, object: unknown): void };
  context: ObjectsOfFile;
}

/**
 * What a file lacks stays missing. A broken file can name a number with nothing behind it: a picture
 * of another page, or a page. pdf-lib gives new things the next numbers, so the QR, or a page that
 * got its number here, would come up there too. Now they begin behind every number that the file
 * names. One far away is left alone: nothing that is added comes up to it.
 */
export function passOverMissing(lib: LibOfTree, { context }: DocumentOfPages): void {
  const { PDFRef, PDFArray, PDFDict, PDFStream } = lib;
  const missing: number[] = [];
  const rest = context.enumerateIndirectObjects().map(([, object]) => object);
  while (rest.length > 0) {
    const one = rest.pop();
    if (one instanceof PDFRef && one.objectNumber > context.largestObjectNumber) missing.push(one.objectNumber);
    if (one instanceof PDFArray) for (const held of one.asArray()) rest.push(held);
    else if (one instanceof PDFDict) for (const [, held] of one.entries()) rest.push(held);
    else if (one instanceof PDFStream) rest.push(one.dict);
  }
  for (const number of missing.sort((a, b) => a - b)) {
    if (number > context.largestObjectNumber && number <= context.largestObjectNumber + 100_000) context.largestObjectNumber = number;
  }
}

export function sayWhatTheyAre(lib: LibOfTree, { catalog, context }: DocumentOfPages): void {
  const { PDFName, PDFRef, PDFArray, PDFDict, PDFPageLeaf, PDFPageTree } = lib;
  const [PAGE, PAGES, TYPE, KIDS, PARENT] = ["Page", "Pages", "Type", "Kids", "Parent"].map((name) => PDFName.of(name));
  /** The branches around the entry that is looked at. */
  const around = new Set<unknown>();
  /** Puts right what stands there and all that hangs on it, and gives back what is to stand there. `branch`: the one
   *  whose list it stands in, none for the top. */
  const putRight = (there: unknown, branch?: unknown): unknown => {
    const node = context.lookup(there);
    if (!(node instanceof PDFDict)) return there; // Nothing that a viewer shows.
    const says = context.lookup(node.get(TYPE));
    const isPage = branch !== undefined && (says === PAGE || !node.has(KIDS));
    const kids = isPage ? undefined : context.lookup(node.get(KIDS));
    if (!isPage && !(kids instanceof PDFArray)) return there; // Neither a page nor a branch.
    const parent = context.lookup(node.get(PARENT));
    const Right = isPage ? PDFPageLeaf : PDFPageTree;
    let [ref, right] = [there, node];
    if (!(there instanceof PDFRef && node instanceof Right)) {
      right = Right.fromMapWithContext(new Map(node.entries()).set(TYPE, isPage ? PAGE : PAGES), context) as Dict;
      // What says that it is something else (a font, the catalog) stays what it is under its own number. A page that
      // only misspells its name knows the branch it stands in: it keeps its number, and the links to it.
      const isAnother = says instanceof PDFName && says !== PAGE && says !== PAGES && !(isPage && parent === branch);
      if (there instanceof PDFRef && !isAnother) context.assign(there, right);
      else ref = context.register(right);
    }
    if (parent !== undefined && parent === catalog) right.delete(PARENT); // pdf-lib looks there for what the page inherits, and gives up.
    if (kids instanceof PDFArray) {
      if (around.has(node)) throw new ValidPayError("unsupported_file_type", "the PDF's list of pages leads back into itself");
      around.add(node);
      for (const [place, kid] of kids.asArray().entries()) kids.set(place, putRight(kid, right));
      around.delete(node);
    }
    return ref;
  };
  catalog.set(PAGES, putRight(catalog.get(PAGES)));
}

interface Leaf {
  node: unknown;
}
interface Branch {
  kids: Entry[];
  /** How many pages it says that it holds, when it says a number that can be one. */
  says: number | undefined;
}
/** null: it leads to nothing, or to what is neither a page nor a branch. */
type Entry = Leaf | Branch | null;

/**
 * The pages as viewers show them, one behind the other, of those that pdf-lib found (`getPages()`,
 * after `sayWhatTheyAre`). null stands where nobody can tell the page:
 *
 *   - for an entry that leads to nothing, which pdf-lib passes over;
 *   - where a branch says another number of pages than it holds and viewers differ. Chrome goes by
 *     the pages that it holds. PDF.js passes the branch by its number, unless it does not find its
 *     last page in that way: then it counts them itself, up to the first entry that leads to
 *     nothing, and also behind as many as the document says it has, where Chrome shows none;
 *   - from an entry on that has a /Kids and says that it is a page, or whose /Kids is no list.
 *     PDF.js counts one there, Chrome what the /Kids holds.
 */
export function pagesShown<Page extends { node: unknown }>(
  lib: LibOfTree,
  { catalog, context }: DocumentOfPages,
  found: Page[],
): Array<Page | null> {
  const { PDFName, PDFNumber, PDFArray, PDFDict } = lib;
  const [PAGE, PAGES, TYPE, KIDS, COUNT] = ["Page", "Pages", "Type", "Kids", "Count"].map((name) => PDFName.of(name));
  /** Every place one behind the other, whatever the branches say. */
  const inOrder: Array<Leaf | null> = [];
  /** Every branch below the top holds as many pages as it says. */
  let isSound = true;
  /** From this place on Chrome and PDF.js count differently. */
  let countedAlike = Infinity;

  const read = (there: unknown, isTop = false): Entry => {
    const node = context.lookup(there);
    const place = inOrder.length;
    const nothing = (): null => {
      inOrder.push(null);
      return null;
    };
    if (!(node instanceof PDFDict)) return nothing();
    const kids = context.lookup(node.get(KIDS));
    const saysPage = !isTop && context.lookup(node.get(TYPE)) === PAGE;
    if (node.has(KIDS) && (saysPage || !(kids instanceof PDFArray))) countedAlike = Math.min(countedAlike, place);
    if (!isTop && (saysPage || !node.has(KIDS))) {
      const leaf = { node };
      inOrder.push(leaf);
      return leaf;
    }
    if (!(kids instanceof PDFArray)) return nothing();
    const number = context.lookup(node.get(COUNT));
    const said = number instanceof PDFNumber ? number.asNumber() : -1;
    const says = Number.isInteger(said) && said >= 0 ? said : undefined;
    const branch = { kids: kids.asArray().map((kid) => read(kid)), says };
    if (!isTop && says !== undefined && says !== inOrder.length - place) isSound = false;
    return branch;
  };
  const top = read(catalog.get(PAGES), true);
  if (!top || !("kids" in top)) return found;

  const drawable = new Map<unknown, Page>(found.map((page) => [page.node, page]));
  const all = top.says ?? 0;
  const isFound = byNumbers(top, all - 1) !== undefined;
  const nothing = inOrder.indexOf(null);
  const counted = isFound ? 0 : nothing < 0 ? inOrder.length : nothing + 1;
  const alike = Math.min(countedAlike, all || Infinity);
  return inOrder.slice(0, Math.max(all, counted)).map((leaf, place) => {
    if (!leaf || place >= alike || !(!isFound || isSound || byNumbers(top, place) === leaf)) return null;
    return drawable.get(leaf.node) ?? null;
  });
}

/** The page at this place (from 0) as PDF.js looks for it: past each branch by the number that it says. */
function byNumbers(top: Entry, place: number): Leaf | undefined {
  let passed = 0;
  /** undefined: not in here. null: here the search ends. */
  const look = (entry: Entry): Leaf | null | undefined => {
    if (!entry) return null;
    if (!("kids" in entry)) return passed++ === place ? entry : undefined;
    if (entry.says !== undefined && passed + entry.says <= place) {
      passed += entry.says;
      return undefined;
    }
    for (const kid of entry.kids) {
      const leaf = look(kid);
      if (leaf !== undefined) return leaf;
    }
    return undefined;
  };
  return look(top) ?? undefined;
}
