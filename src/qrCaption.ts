/**
 * The one line under every QR the kit stamps: "verify.keyhalve.com", where
 * every scan goes. Fixed text; there is no option to change it.
 *
 * The same rule as the website's (its src/issuer/qrCaption.ts: the size and
 * {@link placeQrCaption} are the same, line for line), so a document sealed
 * with the kit looks like one sealed on the website: Helvetica, the QR's ink,
 * 8% of the QR's width and never under 6, centred under the QR (on the width
 * as drawn), its baseline (2 + its size) below it. And, for the places a QR
 * can be put:
 *  - the line slides sideways to stay whole on the page when the QR sits
 *    against a side (a small QR's line is wider than the QR);
 *  - when the QR sits so low that no line fits under it, the line goes just
 *    above the QR instead; when it fits neither under nor above (a page
 *    hardly taller than the QR), it is left out. It is never drawn over the
 *    QR.
 * Only the line is placed here: the QR and its spot are unchanged by it.
 */

export const QR_CAPTION = "verify.keyhalve.com";

/** Between the QR and its line, and the least room kept to a page edge. */
export const QR_CAPTION_GAP = 2;

/** The line's size under a QR `qrSize` wide: 8% of it, never under 6. */
export function qrCaptionSize(qrSize: number): number {
  return Math.max(6, Math.round(qrSize * 0.08 * 10) / 10);
}

export interface CaptionMeasure {
  /** The line's width at its size. */
  width: number;
  /** How far its letters rise above the baseline. */
  ascent: number;
  /** How far they fall below it. */
  descent: number;
}

export interface CaptionSpot {
  /** The line's left end. */
  x: number;
  /** Its baseline, measured DOWN from the page's top edge. */
  baseline: number;
  where: "under" | "over";
}

/**
 * Where the line goes, in top-down coordinates. `qr` is the QR's square as
 * drawn (left, top, size). Null when the line fits whole nowhere.
 */
export function placeQrCaption(
  page: { width: number; height: number },
  qr: { left: number; top: number; size: number },
  fontSize: number,
  m: CaptionMeasure,
  prefer: "under" | "over" = "under",
): CaptionSpot | null {
  if (m.width > page.width - 2 * QR_CAPTION_GAP) return null;
  const centred = qr.left + (qr.size - m.width) / 2;
  const x = Math.min(
    Math.max(centred, QR_CAPTION_GAP),
    page.width - QR_CAPTION_GAP - m.width,
  );
  const under = qr.top + qr.size + QR_CAPTION_GAP + fontSize;
  const fitsUnder = under + m.descent <= page.height - QR_CAPTION_GAP;
  const over = qr.top - QR_CAPTION_GAP - m.descent;
  const fitsOver = over - m.ascent >= QR_CAPTION_GAP;
  // Where the kit chose the QR's spot ("auto", or the default corner) and the
  // page's ink fills the strip under it, the line goes above the QR when it
  // fits there (smartPlace.ts captionSideByInk). Default "under": as before.
  if (prefer === "over" && fitsOver) return { x, baseline: over, where: "over" };
  if (fitsUnder) return { x, baseline: under, where: "under" };
  if (fitsOver) return { x, baseline: over, where: "over" };
  return null;
}
