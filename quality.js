// Quality checks that run after the AI has written a document and before the file is built.
// Nothing here calls the AI. It reads the AI's answer, checks it against the source, and fixes what code can fix with certainty
// (such as adding up a column of amounts), so the client never has to rely on the AI's arithmetic.
const str = v => String(v ?? "");

// ---------- Reading the AI's answer ----------
// Accepts the answer with or without a code fence or stray words around it. Returns the document, or null when it is unusable.
export function parseDoc(out) {
  const s = str(out).replace(/^\s*```(?:json)?|```\s*$/g, "").trim();
  for (const candidate of [s, s.slice(s.indexOf("{"), s.lastIndexOf("}") + 1)]) {
    try {
      const d = JSON.parse(candidate);
      if (d && typeof d === "object" && Array.isArray(d.blocks) && d.blocks.length) return d;
    } catch { /* try the next candidate */ }
  }
  return null;
}

// ---------- Walking a document ----------
const TOTAL = /^\s*(grand\s+|sub\s*)?total\b/i;
export const isTotalRow = r => Array.isArray(r) && r.some(c => TOTAL.test(str(c)));

function* texts(doc, skipRow) {
  yield str(doc.title);
  for (const b of doc.blocks || []) {
    if (b?.type === "table") { for (const r of b.rows || []) { if (skipRow?.(r)) continue; for (const c of r || []) yield str(c); } }
    else if (b?.type === "bullets") for (const i of b.items || []) yield str(i);
    else if (b?.type === "entry") { yield str(b.title); yield str(b.subtitle); yield str(b.dates); }
    else yield str(b?.text);
  }
}
export const textLength = doc => { let n = 0; for (const t of texts(doc)) n += t.length; return n; };

// ---------- Grounding: every figure in the result must exist in the source ----------
// Numbers are compared by their digits, so "1,200", "1 200" and "1200" count as the same figure and "03/2022" supports "Mar 2022".
// Single digits are ignored (they are usually list numbers or counted words). Only used when the whole source is text we can read.
const NUM = /\d[\d.,/:\-]*\d|\d/g;
const SPACED = /\d{1,3}(?:[ \u00a0']\d{3})+(?:[.,]\d+)?/g; // "1 200 000" written with spaces as thousands separators
const digits = s => s.replace(/\D/g, "");

export function ungrounded(doc, source, { skipRow } = {}) {
  const have = new Set();
  const add = tok => { have.add(digits(tok)); for (const run of tok.split(/\D+/)) if (run) have.add(run); };
  const src = str(source);
  for (const m of src.matchAll(NUM)) add(m[0]);
  for (const m of src.matchAll(SPACED)) add(m[0]);
  const missing = [];
  for (const text of texts(doc, skipRow)) {
    for (const m of text.matchAll(NUM)) {
      const tok = m[0], d = digits(tok);
      if (d.length < 2 || have.has(d) || missing.includes(tok)) continue;
      const dateLike = /[/\-:]/.test(tok) && tok.split(/\D+/).filter(r => r.length >= 2).every(r => have.has(r));
      if (!dateLike) missing.push(tok);
      if (missing.length >= 12) return missing;
    }
  }
  return missing;
}

// ---------- Receipts: the Total row is always added up by code ----------
// Reads an amount as printed ("KES 1,200.50", "$12.00", "1.234,56 €", "(45.00)") into cents.
// Returns null whenever the amount could be read in more than one way, so the AI's own figure is then left alone.
export function parseMoney(s) {
  s = str(s).trim();
  const m = /\d[\d.,\u00a0' ]*\d|\d/.exec(s);
  if (!m) return null;
  const pre = s.slice(0, m.index), post = s.slice(m.index + m[0].length);
  if (/\d/.test(pre + post)) return null; // two numbers in one cell, such as "2 x 5.00"
  const neg = /[-−(]/.test(pre);
  const n = m[0].replace(/[\u00a0' ]/g, "");
  const lastDot = n.lastIndexOf("."), lastCom = n.lastIndexOf(",");
  let dec = null, grp = null;
  if (lastDot >= 0 && lastCom >= 0) { dec = lastDot > lastCom ? "." : ","; grp = dec === "." ? "," : "."; }
  else if (lastDot >= 0 || lastCom >= 0) {
    const ch = lastDot >= 0 ? "." : ",", count = n.split(ch).length - 1, after = n.length - n.lastIndexOf(ch) - 1;
    if (count > 1) { if (after !== 3) return null; grp = ch; }
    else if (after === 3) { if (ch === ",") grp = ","; else return null; } // "1.200" could be one thousand two hundred or 1.2: not certain
    else if (after >= 1 && after <= 2) dec = ch;
    else return null;
  }
  let intStr = n, fracStr = "";
  if (dec) { const i = n.lastIndexOf(dec); intStr = n.slice(0, i); fracStr = n.slice(i + 1); }
  if (grp) { const parts = intStr.split(grp); if (parts[0].length < 1 || parts[0].length > 3 || !parts.slice(1).every(p => p.length === 3)) return null; intStr = parts.join(""); }
  if (!/^\d+$/.test(intStr) || (fracStr && !/^\d{1,2}$/.test(fracStr))) return null;
  const cents = Number(intStr) * 100 + Number((fracStr + "00").slice(0, 2));
  if (!Number.isSafeInteger(cents)) return null;
  return {
    cents: neg ? -cents : cents, dec, grp, places: fracStr.length,
    curPre: pre.replace(/[()\-−+]/g, ""), curPost: post.replace(/[()\-−+]/g, ""),
    key: (pre + "|" + post).replace(/[()\-−+\s]/g, "").toLowerCase(),
  };
}

function formatMoney(cents, style) {
  const int = Math.floor(cents / 100), frac = String(cents % 100).padStart(2, "0").slice(0, style.places);
  let digitsOut = String(int);
  const grp = style.noGroup ? "" : style.grp || (style.dec === "," ? "." : ",");
  if (grp) digitsOut = digitsOut.replace(/\B(?=(\d{3})+(?!\d))/g, grp);
  return style.curPre + digitsOut + (style.places ? (style.dec || ".") + frac : "") + style.curPost;
}

// Recalculates the Total row of the Amount column. Returns true when it changed the figure.
// It does nothing (and leaves the AI's figure) if any amount is unreadable, uses mixed currencies, or the layout is not as expected.
export function fixReceiptTotal(doc) {
  const t = (doc.blocks || []).find(b => b?.type === "table" && Array.isArray(b.rows) && b.rows[0]?.some(c => /^\s*amount\b/i.test(str(c))));
  if (!t) return false;
  const col = t.rows[0].findIndex(c => /^\s*amount\b/i.test(str(c)));
  let ti = -1;
  for (let i = t.rows.length - 1; i > 0; i--) if (isTotalRow(t.rows[i])) { ti = i; break; }
  if (ti < 1) return false;
  let sum = 0, count = 0, key = null, first = null, grp = null, dec = null, places = 0, noGroup = false;
  for (let i = 1; i < ti; i++) {
    if (isTotalRow(t.rows[i])) continue; // a printed subtotal is not a line item
    const cell = str(t.rows[i][col]).trim();
    if (!cell || /\[unclear\]/i.test(cell)) continue;
    const p = parseMoney(cell);
    if (!p || (key !== null && p.key !== key)) return false;
    key = p.key; first ??= p; sum += p.cents; count++;
    grp ||= p.grp; dec ||= p.dec; places = Math.max(places, p.places);
    if (!p.grp && Math.abs(p.cents) >= 100000) noGroup = true;
  }
  if (!count || sum <= 0) return false;
  const text = formatMoney(sum, { curPre: first.curPre, curPost: first.curPost, grp, dec, places, noGroup: noGroup && !grp });
  if (str(t.rows[ti][col]).trim() === text) return false;
  while (t.rows[ti].length <= col) t.rows[ti].push("");
  t.rows[ti][col] = text;
  return true;
}