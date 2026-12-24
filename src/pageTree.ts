/**
 * Which page is the page asked for: the one that viewers show there. In a PDF's tree of pages each
 * page and each branch has to say which of the two it is (/Type), and has to be an object of its
 * own. Viewers do without both: what has no /Kids is a page to them, also where it lies in the list
 * itself. pdf-lib passes over a page that does not say it, takes each page behind it for the one
 * before, and gives up at one that lies in the list. So before pdf-lib counts them, each is made to
 * say what it is, in an object of its own.
 *
 * pdf-lib is handed in, not imported: it is an optional peer dependency.
 */
interface Dict {
  entries(): Array<[unknown, unknown]>;
  has(name: unknown): boolean;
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
  PDFName: { of(name: string): unknown };
  PDFRef: abstract new (...args: never[]) => unknown;
  PDFDict: abstract new (...args: never[]) => Dict;
  PDFPageLeaf: (abstract new (...args: never[]) => unknown) & Made;
  PDFPageTree: (abstract new (...args: never[]) => {
    Kids(): { asArray(): unknown[]; set(place: number, object: unknown): void };
  }) &
    Made;
}

/** What this asks of a pdf-lib document. */
export interface DocumentOfPages {
  catalog: { get(name: unknown): unknown; set(name: unknown, object: unknown): void };
  context: ObjectsOfFile;
}

export function sayWhatTheyAre(lib: LibOfTree, { catalog, context }: DocumentOfPages): void {
  const { PDFName, PDFRef, PDFDict, PDFPageLeaf, PDFPageTree } = lib;
  const [PAGES, TYPE, KIDS] = ["Pages", "Type", "Kids"].map((name) => PDFName.of(name));
  /** Puts right what stands there and all that hangs on it, and gives back the reference to it. */
  const putRight = (there: unknown): unknown => {
    let node = context.lookup(there);
    if (!(node instanceof PDFDict)) return there; // Nothing that a viewer shows.
    const ref = there instanceof PDFRef ? there : context.register(node);
    const isPage = node instanceof PDFPageLeaf || !node.has(KIDS);
    const Right = isPage ? PDFPageLeaf : PDFPageTree;
    if (!(node instanceof Right)) {
      const entries = new Map(node.entries()).set(TYPE, isPage ? PDFName.of("Page") : PAGES);
      node = Right.fromMapWithContext(entries, context);
      context.assign(ref, node);
    }
    if (node instanceof PDFPageTree) {
      const kids = node.Kids();
      for (const [place, kid] of kids.asArray().entries()) kids.set(place, putRight(kid));
    }
    return ref;
  };
  catalog.set(PAGES, putRight(catalog.get(PAGES)));
}
