/**
 * PDF pages can share one list of drawing steps, and pdf-lib adds its own to the list it
 * finds: what is drawn on one of these pages would be on all of them. So a page gets a
 * list of its own before anything is drawn on it.
 *
 * pdf-lib is handed in, not imported: it is an optional peer dependency.
 */

/** What this asks of pdf-lib. */
export interface LibOfLists {
  PDFName: { of(name: string): unknown };
  PDFArray: abstract new (...args: never[]) => { asArray(): unknown[] };
}

/** What this asks of a pdf-lib page. */
export interface PageWithList {
  node: {
    Contents(): unknown;
    set(name: unknown, value: unknown): void;
    context: { obj(literal: unknown[]): unknown };
  };
}

export function giveItsOwnList(lib: LibOfLists, { node }: PageWithList): void {
  const contents = node.Contents();
  if (contents instanceof lib.PDFArray) node.set(lib.PDFName.of("Contents"), node.context.obj(contents.asArray()));
}
