// Puts a signature picture onto a PDF or a photo of a document.
// position "auto" looks for where the document is normally signed (see signspot.js); any other position is a fixed spot.
import { PDFDocument as PDFLib } from "pdf-lib";
import { TOO_BIG_IMAGE, assertSafeImage } from "./guards.js";
import { userError } from "./errors.js";
import { findSignatureSpots, placeSignature, SIZE } from "./signspot.js";

export { SIZE };
const MARGIN = 40;
const tidy = s => String(s || "").replace(/[^\p{L}\p{N} .,:'’&()/-]/gu, "").replace(/\s+/g, " ").trim().slice(0, 40);

// Returns { buf, note }. The note tells the person, in plain words, where the signature went.
export async function signPdf(doc, sig, page, pos, size) {
  const isPdf = doc.mimetype === "application/pdf";
  let pdf;
  if (isPdf) pdf = await PDFLib.load(doc.buffer);
  else {
    await assertSafeImage(doc.buffer, userError(TOO_BIG_IMAGE));
    pdf = await PDFLib.create();
    const img = doc.mimetype === "image/png" ? await pdf.embedPng(doc.buffer) : await pdf.embedJpg(doc.buffer);
    const s = Math.min(595 / img.width, 842 / img.height), p = pdf.addPage([595, 842]);
    p.drawImage(img, { x: (595 - img.width * s) / 2, y: (842 - img.height * s) / 2, width: img.width * s, height: img.height * s });
  }
  await assertSafeImage(sig.buffer, userError(TOO_BIG_IMAGE));
  const mark = sig.mimetype === "image/png" ? await pdf.embedPng(sig.buffer) : await pdf.embedJpg(sig.buffer);
  const pages = pdf.getPages();
  if (pages.length > 100) throw userError("That document has more than 100 pages. Split it into smaller files and try again.");

  // Which pages to sign: a list of page numbers, or null for "wherever it is normally signed".
  const count = pages.length;
  const numbers = page === "all" ? pages.map((_, i) => i + 1)
    : page === "first" ? [1]
    : /^\d+$/.test(page) ? [Math.min(Math.max(+page, 1), count)]
    : page === "auto" && pos === "auto" ? null
    : [count];
  const word = n => (n === count && count > 1 ? "the last page" : n === 1 && count > 1 ? "the first page" : "page " + n);

  const drawFixed = (pg, where) => {
    const { width, height } = pg.getSize(), w = width * (SIZE[size] || SIZE.medium), h = (w * mark.height) / mark.width;
    const x = where.endsWith("left") ? MARGIN : where.endsWith("right") ? width - w - MARGIN : (width - w) / 2;
    const y = where.startsWith("top") ? height - h - MARGIN : where.startsWith("middle") ? (height - h) / 2 : MARGIN;
    pg.drawImage(mark, { x, y, width: w, height: h });
  };
  const drawAt = (n, spot) => {
    const pg = pages[n - 1], mb = pg.getMediaBox();
    pg.drawImage(mark, placeSignature(spot, mark.width, mark.height, size, [mb.x, mb.y, mb.x + mb.width, mb.y + mb.height]));
  };

  if (pos !== "auto") { // a fixed position chosen by the person
    for (const n of numbers || [count]) drawFixed(pages[n - 1], pos);
    return { buf: Buffer.from(await pdf.save()), note: "" };
  }

  // Automatic: look at the document itself. Photos and scans carry no readable text, so they have nothing to find.
  const found = isPdf ? await findSignatureSpots(doc.buffer, pdf, { pages: numbers }) : { hasText: false, spots: [] };
  const why = found.hasText || found.spots.length
    ? "We couldn’t find a signature line in this document"
    : "This looks like a scan or photo, so we can’t read where it is signed";
  const fallbackTail = ". If that isn’t where you sign, choose a page and position yourself.";
  let note;
  if (page === "all") {
    let hit = 0;
    for (const n of numbers) {
      const spot = found.spots.find(s => s.page === n);
      if (spot) { drawAt(n, spot); hit++; } else drawFixed(pages[n - 1], "bottom-right");
    }
    note = hit ? `Signed all ${numbers.length} pages: ${hit} at a signature line and the rest at the bottom right.` : `${why}, so the signature went at the bottom right of every page${fallbackTail}`;
  } else if (found.spots.length) {
    const best = found.spots[0], label = tidy(best.label);
    drawAt(best.page, best);
    const many = found.spots.length > 1 ? ` We found ${found.spots.length} possible places to sign and used the most likely one. If it’s the wrong one, choose a page and position yourself.` : "";
    note = `Signed on ${word(best.page)}${label ? ` at “${label}”` : ""}.${many}`;
  } else {
    const n = numbers ? numbers[0] : count;
    drawFixed(pages[n - 1], "bottom-right");
    note = `${why}, so the signature went at the bottom right of ${word(n)}${fallbackTail}`;
  }
  return { buf: Buffer.from(await pdf.save()), note };
}