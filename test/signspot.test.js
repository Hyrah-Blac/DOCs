import test from "node:test";
import assert from "node:assert/strict";
import PDFDocument from "pdfkit";
import sharp from "sharp";
import { PDFDocument as PDFLib, rgb } from "pdf-lib";
import * as pdfjs from "pdfjs-dist/legacy/build/pdf.mjs";
import { signPdf } from "../signing.js";
import { findSignatureSpots, placeSignature } from "../signspot.js";

// ---- helpers ----
const H = 841.89; // A4 height in points; pdfkit measures y from the top, PDF from the bottom
async function makePdf(draw, { pages = 1 } = {}) {
  const chunks = [], d = new PDFDocument({ size: "A4", margin: 50 });
  d.on("data", c => chunks.push(c));
  for (let p = 1; p <= pages; p++) { if (p > 1) d.addPage(); draw(d, p); }
  d.end(); await new Promise(r => d.on("end", r));
  return Buffer.concat(chunks);
}
const pdfDoc = buffer => ({ mimetype: "application/pdf", buffer, originalname: "x.pdf" });
let SIG;
const sig = async () => SIG ||= { mimetype: "image/png", buffer: await sharp({ create: { width: 300, height: 100, channels: 4, background: { r: 10, g: 10, b: 80, alpha: 1 } } }).png().toBuffer() };

// every picture drawn on every page, as { page, x, y, w, h } (pdf-lib draws each as: save, transform, paint image, restore)
async function pictures(buf) {
  const task = pdfjs.getDocument({ data: Uint8Array.from(buf), isEvalSupported: false, verbosity: 0 });
  const doc = await task.promise, out = [], { OPS } = pdfjs;
  for (let n = 1; n <= doc.numPages; n++) {
    const ol = await (await doc.getPage(n)).getOperatorList();
    let ctm = [1, 0, 0, 1, 0, 0]; const stack = [];
    // "cm" operators chain: the new matrix is applied first, then the current one
    const mul = (m, c) => [m[0] * c[0] + m[1] * c[2], m[0] * c[1] + m[1] * c[3], m[2] * c[0] + m[3] * c[2], m[2] * c[1] + m[3] * c[3], m[4] * c[0] + m[5] * c[2] + c[4], m[4] * c[1] + m[5] * c[3] + c[5]];
    ol.fnArray.forEach((fn, i) => {
      if (fn === OPS.save) stack.push(ctm);
      else if (fn === OPS.restore) ctm = stack.pop() ?? [1, 0, 0, 1, 0, 0];
      else if (fn === OPS.transform) ctm = mul(ol.argsArray[i], ctm);
      else if (fn === OPS.paintImageXObject) out.push({ page: n, x: ctm[4], y: ctm[5], w: ctm[0], h: ctm[3] });
    });
  }
  await task.destroy();
  return out;
}
const signedAt = async (buf, page = null) => { const all = await pictures(buf); const mine = page ? all.filter(p => p.page === page) : all; return mine[mine.length - 1]; };
const base = (y) => H - y; // approximate PDF baseline for text drawn at pdfkit y (ascent ~8pt at 11pt)

// ---- the layouts people actually meet ----
test("'Signature: ______' puts the signature on the typed line, to the right of the label", async () => {
  const buf = await makePdf(d => { d.fontSize(11).text("Rental agreement", 50, 80); d.text("Tenant signature: ______________________   Date: ________", 50, 600); });
  const r = await signPdf(pdfDoc(buf), await sig(), "auto", "auto", "medium");
  const p = await signedAt(r.buf), baseline = base(600) - 8;
  assert.ok(p.x > 120, `starts after the label text, x=${p.x}`);
  assert.ok(p.x + p.w < 50 + 225, `ends inside the typed line, right edge ${p.x + p.w}`);
  assert.ok(Math.abs(p.y - baseline) < 12, `sits on the line, y=${p.y} vs baseline ${baseline}`);
  assert.match(r.note, /^Signed on page 1 at “Tenant signature:”/);
});

test("a drawn line with a 'Signature' caption underneath: the signature goes just above the caption", async () => {
  const buf = await makePdf(d => { d.fontSize(11).text("Terms apply.", 50, 80); d.moveTo(50, 700).lineTo(250, 700).stroke(); d.text("Signature", 50, 705); });
  const r = await signPdf(pdfDoc(buf), await sig(), "auto", "auto", "medium");
  const p = await signedAt(r.buf), captionBaseline = base(705) - 8;
  assert.ok(p.y > captionBaseline + 8 && p.y < captionBaseline + 25, `just above the caption: y=${p.y}, caption ${captionBaseline}`);
  assert.ok(Math.abs(p.x - 50) < 5, `left edge lines up with the caption, x=${p.x}`);
});

test("a long sentence that merely contains the word 'signed' is not mistaken for a signature line", async () => {
  const buf = await makePdf(d => { d.fontSize(11).text("This agreement is signed by both of the parties on the date written below and is then binding on them.", 50, 300, { width: 480 }); });
  const found = await findSignatureSpots(buf, await PDFLib.load(buf));
  assert.equal(found.spots.length, 0);
  assert.equal(found.hasText, true);
  const r = await signPdf(pdfDoc(buf), await sig(), "auto", "auto", "medium");
  assert.match(r.note, /couldn’t find a signature line.*bottom right of page 1/);
});

test("a letter: the signature goes between 'Yours sincerely,' and the typed name", async () => {
  const buf = await makePdf(d => { d.fontSize(11).text("Dear Sir,", 50, 100); d.text("Thank you for your help.", 50, 130); d.text("Yours sincerely,", 50, 400); d.text("John Smith", 50, 490); });
  const r = await signPdf(pdfDoc(buf), await sig(), "auto", "auto", "medium");
  const p = await signedAt(r.buf), closing = base(400) - 8, name = base(490) - 8;
  assert.ok(p.y < closing && p.y + p.h <= closing + 1, `below the closing: ${p.y + p.h} <= ${closing}`);
  assert.ok(p.y > name + 8, `clear of the typed name: ${p.y} > ${name}`);
});

test("a closing with the name right underneath has no room, so nothing is guessed", async () => {
  const buf = await makePdf(d => { d.fontSize(11).text("Yours sincerely,", 50, 400); d.text("John Smith", 50, 414); });
  const found = await findSignatureSpots(buf, await PDFLib.load(buf));
  assert.equal(found.spots.length, 0);
});

test("with several pages it signs the page that has the signature line", async () => {
  const buf = await makePdf((d, p) => { d.fontSize(11).text("Page " + p + " of the contract text.", 50, 100); if (p === 3) d.text("Signature: ____________________", 50, 500); }, { pages: 3 });
  const r = await signPdf(pdfDoc(buf), await sig(), "auto", "auto", "medium");
  assert.equal((await pictures(r.buf)).length, 1);
  assert.equal((await signedAt(r.buf)).page, 3);
  assert.match(r.note, /^Signed on the last page at “Signature:”/);
});

test("choosing a page limits the search to that page", async () => {
  const buf = await makePdf((d, p) => { d.fontSize(11).text("Text.", 50, 100); if (p === 1 || p === 3) d.text("Signature: ____________________", 50, 500); }, { pages: 3 });
  const r = await signPdf(pdfDoc(buf), await sig(), "first", "auto", "medium");
  assert.equal((await signedAt(r.buf)).page, 1);
  const r2 = await signPdf(pdfDoc(buf), await sig(), "2", "auto", "medium"); // page 2 has no line: fixed fallback on page 2
  assert.equal((await signedAt(r2.buf)).page, 2);
  assert.match(r2.note, /couldn’t find a signature line.*page 2/);
});

test("a witness line is not preferred over the signer's own line", async () => {
  const buf = await makePdf(d => { d.fontSize(11).text("Signature: ____________________", 50, 300); d.text("Witness signature: ____________________", 50, 420); });
  const found = await findSignatureSpots(buf, await PDFLib.load(buf));
  assert.match(found.spots[0].label, /^Signature:/); // the witness line is higher in rank order only if it were not penalised
  assert.equal(found.spots.length, 2);
});

test("two parties: the lower block is used, and the note says there were several", async () => {
  const buf = await makePdf(d => { d.fontSize(11).text("Landlord signature: ____________________", 50, 500); d.text("Tenant signature: ____________________", 50, 600); });
  const r = await signPdf(pdfDoc(buf), await sig(), "auto", "auto", "medium");
  const p = await signedAt(r.buf);
  assert.ok(Math.abs(p.y - (base(600) - 8)) < 12, "on the tenant line");
  assert.match(r.note, /at “Tenant signature:”\. We found 2 possible places/);
});

test("headings such as 'SIGNATURES' and 'Signature page' are not places to sign", async () => {
  const buf = await makePdf(d => { d.fontSize(14).text("SIGNATURES", 50, 200); d.fontSize(11).text("Signature page", 50, 300); });
  const found = await findSignatureSpots(buf, await PDFLib.load(buf));
  assert.equal(found.spots.length, 0);
});

test("a fillable signature field gives the exact box", async () => {
  const pdf = await PDFLib.create(), pg = pdf.addPage([595, 842]);
  pg.drawText("Please complete the form.", { x: 50, y: 780, size: 11 });
  const f = pdf.getForm().createTextField("Applicant Signature");
  f.addToPage(pg, { x: 100, y: 200, width: 220, height: 50, borderColor: rgb(0, 0, 0) });
  const buf = Buffer.from(await pdf.save());
  const r = await signPdf(pdfDoc(buf), await sig(), "auto", "auto", "large");
  const p = await signedAt(r.buf);
  assert.ok(p.x >= 100 && p.x + p.w <= 320 && p.y >= 200 && p.y + p.h <= 250, `inside the field: ${JSON.stringify(p)}`);
  assert.match(r.note, /at “Applicant Signature”/);
});

test("a scan (a PDF that is only a picture) and a photo fall back with a clear explanation", async () => {
  const png = await sharp({ create: { width: 400, height: 560, channels: 3, background: "#ffffff" } }).png().toBuffer();
  const pdf = await PDFLib.create(); pdf.addPage([595, 842]).drawImage(await pdf.embedPng(png), { x: 0, y: 0, width: 595, height: 842 });
  const scan = Buffer.from(await pdf.save());
  const r = await signPdf(pdfDoc(scan), await sig(), "auto", "auto", "medium");
  assert.match(r.note, /scan or photo.*bottom right of page 1/);
  const photo = await signPdf({ mimetype: "image/png", buffer: png, originalname: "p.png" }, await sig(), "auto", "auto", "medium");
  assert.match(photo.note, /scan or photo/);
  assert.equal((await pictures(photo.buf)).length, 2); // the photo itself and the signature
});

test("a chosen position is still honoured exactly, with no note", async () => {
  const buf = await makePdf(d => { d.fontSize(11).text("Signature: ____________________", 50, 300); });
  const r = await signPdf(pdfDoc(buf), await sig(), "last", "bottom-left", "medium");
  const p = await signedAt(r.buf);
  assert.equal(r.note, "");
  assert.ok(Math.abs(p.x - 40) < 1 && Math.abs(p.y - 40) < 1, `bottom left margin: ${JSON.stringify(p)}`);
});

test("'every page' signs each page at its own line, else the bottom right", async () => {
  const buf = await makePdf((d, p) => { d.fontSize(11).text("Text " + p, 50, 100); if (p === 1) d.text("Signature: ______________", 50, 400); }, { pages: 2 });
  const r = await signPdf(pdfDoc(buf), await sig(), "all", "auto", "medium");
  const all = await pictures(r.buf);
  assert.deepEqual(all.map(p => p.page), [1, 2]);
  assert.match(r.note, /Signed all 2 pages: 1 at a signature line and the rest at the bottom right/);
});

test("a rotated page is left to the fixed position instead of a wrong guess", async () => {
  const buf = await makePdf(d => { d.fontSize(11).text("Signature: ____________________", 50, 300); });
  const pdf = await PDFLib.load(buf); pdf.getPage(0).setRotation({ type: "degrees", angle: 90 });
  const r = await signPdf(pdfDoc(Buffer.from(await pdf.save())), await sig(), "auto", "auto", "medium");
  assert.match(r.note, /couldn’t find|scan or photo/);
});

test("the signature never runs off the page or over text above a tight line", async () => {
  const buf = await makePdf(d => { d.fontSize(11).text("Some paragraph that sits close above the signature line below.", 50, 585); d.text("Signature: ____________________", 50, 600); });
  const r = await signPdf(pdfDoc(buf), await sig(), "auto", "auto", "large");
  const p = await signedAt(r.buf), textBottom = base(585) - 3;
  assert.ok(p.y + p.h <= textBottom + 2, `stays under the paragraph above: top ${p.y + p.h} <= ${textBottom}`);
});

test("placeSignature keeps the picture inside the page", () => {
  const box = placeSignature({ x: 560, y: 10, w: 200, maxH: 70, anchor: "bottom" }, 300, 100, "large", [0, 0, 595, 842]);
  assert.ok(box.x + box.width <= 575 && box.x >= 20 && box.y >= 20);
});