// Finds where a person would normally sign in a PDF. It reads the page text and any signature form fields on our own
// server: no AI is used and nothing is sent anywhere, which is what the privacy page promises for signing.
// Scanned pages and photos have no readable text, so they return nothing and the caller falls back to a fixed position.
import * as pdfjs from "pdfjs-dist/legacy/build/pdf.mjs";
import { PDFName, PDFDict, PDFArray, PDFNumber, PDFString, PDFHexString } from "pdf-lib";

export const SIZE = { small: 0.15, medium: 0.22, large: 0.3 }; // signature width as a share of the page width
const BUDGET_MS = 5000;      // reading a page must never hold a request for long
const MAX_PAGES = 100;
const MAX_H = 70;            // a signature is never taller than about an inch
const MIN_H = 18;

const RULE = /_{3,}|\.{5,}|\u2026{2,}|[\u2013\u2014-]{4,}/g; // a typed line to sign on: ______ or ..... or ----
const CUE = /\b(signature|signed|sign|signing|signatory|undersigned)\b/i;
const NOT_THE_SIGNER = /\b(witness(?:ed)?|notary|notari[sz]ed|office use|official use|for office|received by|officer|approved by|verified by)\b/i;
const NOT_A_LABEL = /\b(page|block|section|clause|requirements?)\b/i;
const CLOSING = /^(yours\s+(?:sincerely|faithfully|truly|respectfully)|sincerely(?:\s+yours)?|(?:kind|best|warm|many)?\s*regards|respectfully(?:\s+yours)?|with\s+(?:best|kind|warm)\s+regards)[,.!]?$/i;
const SCORE = { field: 5, line: 4, "line-above": 3.5, "after-label": 3, caption: 2, closing: 1.5 };

// ---- reading the text of a page as lines ----
async function pageLines(page) {
  const tc = await page.getTextContent();
  const items = [];
  for (const it of tc.items) {
    if (!it.str || !it.str.trim()) continue;
    const [a, b, , d, e, f] = it.transform;
    if (Math.abs(b) > 0.2 * Math.abs(a || 1)) continue; // upright text only
    items.push({ s: it.str, x: e, y: f, w: it.width, size: Math.abs(it.height) || Math.abs(d) || 10 });
  }
  items.sort((p, q) => q.y - p.y);
  const lines = [];
  for (const it of items) {
    const last = lines[lines.length - 1];
    if (last && Math.abs(last.y - it.y) <= 0.45 * Math.max(last.size, it.size)) { last.items.push(it); last.size = Math.max(last.size, it.size); }
    else lines.push({ y: it.y, size: it.size, items: [it] });
  }
  for (const L of lines) {
    L.items.sort((p, q) => p.x - q.x);
    L.x0 = L.items[0].x;
    L.x1 = Math.max(...L.items.map(i => i.x + i.w));
    let text = "", prev = null;
    L.rules = [];
    for (const it of L.items) {
      if (prev && it.x - (prev.x + prev.w) > 0.2 * L.size) text += " ";
      text += it.s; prev = it;
      for (const m of it.s.matchAll(RULE)) { // where along the item the typed line runs (the font is unknown, so by character share)
        const len = it.s.length || 1;
        L.rules.push({ x0: it.x + it.w * (m.index / len), x1: it.x + it.w * ((m.index + m[0].length) / len) });
      }
    }
    L.text = text;
    L.clean = text.replace(RULE, " ").replace(/\s+/g, " ").trim();
  }
  return lines;
}

const overlaps = (aX0, aX1, bX0, bX1) => aX0 < bX1 && aX1 > bX0;

// Free height above a spot, up to the next line of text that sits over it.
function roomAbove(lines, y, x0, x1, skip) {
  let limit = Infinity;
  for (const K of lines) {
    if (K === skip || K.y <= y + 1 || !overlaps(K.x0, K.x1, x0, x1)) continue;
    limit = Math.min(limit, K.y - 0.25 * K.size);
  }
  return Math.min(MAX_H, Math.max(MIN_H, limit - y - 3));
}

function textCandidates(lines, box, pageNo) {
  const out = [], right = box[2] - 36;
  for (const L of lines) {
    const clean = L.clean;
    if (!clean) continue;
    const words = clean.split(" ").length;
    const closing = CLOSING.test(clean);
    const cue = CUE.test(clean) && words <= 8 && clean.length <= 70 && !/^signatures$/i.test(clean);
    if (!cue && !closing) continue;
    const penalty = NOT_THE_SIGNER.test(clean) ? 2.5 : 0;
    // the label stops at the signature cue, so "Tenant signature: ____ Date: ____" reads "Tenant signature:"
    const cueItem = L.items.find(i => CUE.test(i.s)) || L.items[0];
    const label = L.items.slice(0, L.items.indexOf(cueItem) + 1).map(i => i.s).join(" ").replace(RULE, " ").replace(/\s+/g, " ").trim() || clean;
    const base = { page: pageNo, label: closing ? clean : label };

    if (closing) { // under "Yours sincerely,", above the typed name
      const top = L.y - 0.35 * L.size;
      let floor = -Infinity;
      for (const K of lines) if (K !== L && K.y < L.y - 1 && overlaps(K.x0, K.x1, L.x0, L.x0 + 160)) floor = Math.max(floor, K.y + 0.85 * K.size + 3);
      const room = top - (floor === -Infinity ? top - MAX_H : floor);
      if (room >= 28) out.push({ ...base, kind: "closing", score: SCORE.closing, x: L.x0, w: 180, top, y: top - Math.min(room, 60), maxH: Math.min(room, 60), anchor: "top" });
      continue;
    }

    // 1) "Signature: ______" - a typed line to the right of the label
    const rule = L.rules.filter(r => r.x1 - r.x0 >= 40 && r.x0 > L.x0 + 8).sort((p, q) => p.x0 - q.x0)[0];
    if (rule) {
      const pad = Math.min(6, (rule.x1 - rule.x0) * 0.05), x = rule.x0 + pad, w = Math.min(240, rule.x1 - rule.x0 - 2 * pad), y = L.y - 0.05 * L.size;
      out.push({ ...base, kind: "line", score: SCORE.line - penalty, x, w, y, maxH: roomAbove(lines, y, x, x + w, L), anchor: "bottom", center: true });
      continue;
    }
    // 2) a typed line on its own just above the label (the label is a caption under the line)
    const above = lines.find(K => K !== L && K.clean === "" && K.rules.length && K.y > L.y + 0.8 * L.size && K.y < L.y + 3.5 * L.size && overlaps(K.x0, K.x1, L.x0, L.x1));
    if (above) {
      const r = above.rules.filter(q => overlaps(q.x0, q.x1, L.x0, L.x1))[0] || above.rules[0], x = r.x0 + 4, w = Math.min(240, r.x1 - r.x0 - 8), y = above.y - 0.05 * above.size;
      out.push({ ...base, kind: "line-above", score: SCORE["line-above"] - penalty, x, w, y, maxH: roomAbove(lines, y, x, x + w, above), anchor: "bottom", center: true });
      continue;
    }
    if (NOT_A_LABEL.test(clean)) continue; // a heading such as "Signature page" is not a place to sign
    // 3) "Signature:" with blank space to the right
    const next = L.items.find(i => i.x > cueItem.x + cueItem.w - 1);
    const endX = cueItem.x + cueItem.w, space = (next ? next.x - 6 : right) - (endX + 8);
    if (/:\s*$/.test(clean) || clean.includes(":")) {
      if (space >= 70) { const x = endX + 8, w = Math.min(space, 200), y = L.y - 0.1 * L.size; out.push({ ...base, kind: "after-label", score: SCORE["after-label"] - penalty, x, w, y, maxH: roomAbove(lines, y, x, x + w, L), anchor: "bottom" }); }
      continue;
    }
    // 4) a bare caption such as "Signature": the line is drawn above it, so the signature sits just above the caption
    const x = L.x0, w = Math.min(200, Math.max(120, (L.x1 - L.x0) * 1.6)), y = L.y + L.size + 3;
    out.push({ ...base, kind: "caption", score: SCORE.caption - penalty, x, w, y, maxH: roomAbove(lines, y, x, x + w, L), anchor: "bottom" });
  }
  return out;
}

// ---- fillable PDFs: signature fields (or fields named like one) carry their exact box ----
function nameOf(dict) {
  const parts = [];
  let ft = null;
  for (let d = dict, i = 0; d && i < 12; i++) {
    const t = d.lookup(PDFName.of("T"));
    if (t instanceof PDFString || t instanceof PDFHexString) parts.unshift(t.decodeText());
    if (!ft) { const f = d.lookup(PDFName.of("FT")); if (f instanceof PDFName) ft = f.toString(); }
    d = d.lookup(PDFName.of("Parent"));
    if (!(d instanceof PDFDict)) break;
  }
  return { name: parts.join("."), ft };
}
function fieldCandidates(pdf, allowed) {
  const out = [];
  try {
    pdf.getPages().forEach((pg, i) => {
      const pageNo = i + 1;
      if (allowed && !allowed.has(pageNo)) return;
      if (pg.getRotation().angle % 360 !== 0) return;
      const annots = pg.node.Annots();
      if (!annots) return;
      for (let k = 0; k < annots.size(); k++) {
        const a = annots.lookup(k);
        if (!(a instanceof PDFDict) || String(a.lookup(PDFName.of("Subtype"))) !== "/Widget") continue;
        const { name, ft } = nameOf(a);
        if (!(ft === "/Sig" || (/sign/i.test(name) && !/\b(date|name|print)\b/i.test(name)))) continue;
        const r = a.lookup(PDFName.of("Rect"));
        if (!(r instanceof PDFArray) || r.size() < 4) continue;
        const n = [0, 1, 2, 3].map(j => r.lookup(j, PDFNumber).asNumber());
        const x = Math.min(n[0], n[2]), y = Math.min(n[1], n[3]), w = Math.abs(n[2] - n[0]), h = Math.abs(n[3] - n[1]);
        if (w < 30 || h < 12) continue;
        out.push({ page: pageNo, kind: "field", label: name || "Signature", score: SCORE.field, x: x + 3, y: y + 3, w: w - 6, maxH: Math.min(MAX_H, h - 6), anchor: "bottom", center: true });
      }
    });
  } catch { /* a form we cannot read is the same as no form */ }
  return out;
}

// Best spot first: the strongest cue, then the later page, then the lower one on the page. The person who signs last
// (the one the document was sent to) usually signs lowest, so ties go to the last block.
const rank = list => list.filter(s => s.score > 0).sort((p, q) => q.score - p.score || q.page - p.page || p.y - q.y || p.x - q.x);

// pdf: the already-loaded pdf-lib document of the same file. pages: a list of page numbers to look at, or null for all.
export async function findSignatureSpots(buffer, pdf, { pages = null } = {}) {
  const allowed = pages ? new Set(pages) : null;
  const spots = fieldCandidates(pdf, allowed);
  let hasText = false, task = null, timer = null;
  try {
    task = pdfjs.getDocument({ data: Uint8Array.from(buffer), isEvalSupported: false, useSystemFonts: false, disableFontFace: true, enableXfa: false, verbosity: 0, stopAtErrors: false });
    const t = task; timer = setTimeout(() => t.destroy().catch(() => {}), BUDGET_MS);
    const doc = await task.promise;
    if (doc.numPages > MAX_PAGES) return { hasText: false, spots: rank(spots) };
    for (let n = 1; n <= doc.numPages; n++) {
      if (allowed && !allowed.has(n)) continue;
      const page = await doc.getPage(n);
      if (page.rotate % 360 !== 0) continue; // rotated pages are not read: a wrong guess is worse than the fixed position
      const lines = await pageLines(page);
      if (lines.length) hasText = true;
      spots.push(...textCandidates(lines, page.view, n));
    }
  } catch { /* unreadable text layer, or the time budget ran out: whatever was found so far still counts */ }
  finally { clearTimeout(timer); task?.destroy().catch(() => {}); }
  return { hasText, spots: rank(spots) };
}

// Where to draw a signature picture of the given proportions for a spot, kept inside the page.
export function placeSignature(spot, markW, markH, sizeKey, pageBox) {
  const pageW = pageBox[2] - pageBox[0], pageH = pageBox[3] - pageBox[1];
  let w = Math.min(spot.w, pageW * (SIZE[sizeKey] || SIZE.medium)), h = (w * markH) / markW;
  const cap = Math.min(spot.maxH || MAX_H, pageH * 0.12);
  if (h > cap) { h = cap; w = (h * markW) / markH; }
  let x = spot.center ? spot.x + (spot.w - w) / 2 : spot.x;
  const y = spot.anchor === "top" ? spot.top - h : spot.y;
  x = Math.min(Math.max(x, pageBox[0] + 20), pageBox[2] - 20 - w);
  return { x, y: Math.max(y, pageBox[1] + 20), width: w, height: h };
}