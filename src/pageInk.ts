/**
 * A PDF's ink, read within limits, for the line beside a QR whose spot is
 * already fixed (the kit's default corner): the line goes under the QR, or
 * above it when the strip under it has ink (smartPlace.ts captionSideByInk).
 *
 * The read is an extra, so it never holds up or loses a seal. Where it gives
 * nothing (no pdfjs-dist, a file or a page it cannot read, the time is over),
 * the line goes where the caption rule has it: under the QR. The limits are
 * those of validpay.com: 2 seconds a page, 5 for the opening, 10 in all.
 *
 * In Node pdf.js works on the caller's own thread, and does not give it back
 * while it builds the list of a page's drawing: no timer could stop that (a
 * map of a million lines: 16 seconds; Node 24, pdf.js 5.7). Reading the page's
 * text goes over the same drawing in about a tenth of that time. So a page
 * whose text alone takes longer than `textMs` is not read any further.
 */
import { loadPdfjs, openPdf, type PageObstacles } from "./autoPlace.js";
import { extractPageObstacles } from "./pdfObstacles.js";

export const INK_READ_LIMITS = { textMs: 300, pageMs: 2000, openMs: 5000, totalMs: 10_000 } as const;

/** `work`, or a failure once `ms` have passed. */
function within<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("not read in time")), Math.max(0, ms));
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

/** The ink of these pages (1-based). A page that was not read is not in the answer. */
export async function readInkInTime(
  pdf: Uint8Array,
  pages: number[],
  limits: { [K in keyof typeof INK_READ_LIMITS]: number } = INK_READ_LIMITS,
): Promise<PageObstacles[]> {
  const end = Date.now() + limits.totalMs;
  const out: PageObstacles[] = [];
  let task: Awaited<ReturnType<typeof openPdf>> | undefined;
  try {
    const pdfjs = await loadPdfjs();
    task = await openPdf(pdfjs, pdf);
    const doc = await within(task.promise, limits.openMs);
    for (const page of pages) {
      const deadline = Math.min(end, Date.now() + limits.pageMs);
      const inTime = <T>(work: Promise<T>) => within(work, deadline - Date.now());
      try {
        const pdfPage = await inTime(doc.getPage(page));
        const began = Date.now();
        await inTime(pdfPage.getTextContent());
        if (Date.now() - began > limits.textMs) continue;
        const { width, height } = pdfPage.getViewport({ scale: 1 });
        const obstacles = await inTime(extractPageObstacles(pdfjs, pdfPage, { deadline }));
        out.push({ page, pageWidthPt: width, pageHeightPt: height, obstacles });
      } catch {
        // A page that cannot be read. One that ran out of time keeps pdf.js
        // busy: those after it would wait behind it.
        if (Date.now() >= deadline) break;
      }
    }
  } catch {
    // Not this file, not in this time, or not without pdfjs-dist.
  } finally {
    // Also ends the work on a read that was given up.
    void task?.destroy().catch(() => undefined);
  }
  return out;
}
