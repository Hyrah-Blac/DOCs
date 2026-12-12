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

// The word Total belongs in the Item column. When the AI put it somewhere else (often the first column, under Date), it is moved there,
// but only into an empty Item cell, and only on a row that holds nothing else but the label and the amount. A label inside the Amount cell is handled by fixReceiptTotal.
function placeTotalLabel(t, row, col) {
  const itemCol = t.rows[0].findIndex(c => /^\s*item\b/i.test(str(c)));
  if (itemCol < 0 || itemCol === col || str(row[itemCol]).trim()) return false;
  const from = row.findIndex((c, i) => i !== col && i !== itemCol && TOTAL.test(str(c)));
  // only a row that is nothing but a label and an amount: a line item whose vendor happens to start with "Total" (Total Energies) is never touched
  if (from < 0 || row.some((c, i) => i !== from && i !== col && str(c).trim())) return false;
  while (row.length <= itemCol) row.push("");
  row[itemCol] = row[from]; row[from] = "";
  return true;
}

// Recalculates the Total row of the Amount column and keeps the word Total in the Item column. Returns true when it changed anything.
// It does nothing to the figure (and leaves the AI's own) if any amount is unreadable, uses mixed currencies, or the layout is not as expected.
export function fixReceiptTotal(doc) {
  const t = (doc.blocks || []).find(b => b?.type === "table" && Array.isArray(b.rows) && b.rows[0]?.some(c => /^\s*amount\b/i.test(str(c))));
  if (!t) return false;
  const col = t.rows[0].findIndex(c => /^\s*amount\b/i.test(str(c)));
  let ti = -1;
  for (let i = t.rows.length - 1; i > 0; i--) if (isTotalRow(t.rows[i])) { ti = i; break; }
  if (ti < 1) return false;
  let moved = false;
  for (let i = 1; i < t.rows.length; i++) if (isTotalRow(t.rows[i]) && Array.isArray(t.rows[i])) moved = placeTotalLabel(t, t.rows[i], col) || moved;
  let sum = 0, count = 0, key = null, first = null, grp = null, dec = null, places = 0, noGroup = false;
  for (let i = 1; i < ti; i++) {
    if (isTotalRow(t.rows[i])) continue; // a printed subtotal is not a line item
    const cell = str(t.rows[i][col]).trim();
    if (!cell || /\[unclear\]/i.test(cell)) continue;
    const p = parseMoney(cell);
    if (!p || (key !== null && p.key !== key)) return moved;
    key = p.key; first ??= p; sum += p.cents; count++;
    grp ||= p.grp; dec ||= p.dec; places = Math.max(places, p.places);
    if (!p.grp && Math.abs(p.cents) >= 100000) noGroup = true;
  }
  if (!count || sum <= 0) return moved;
  const text = formatMoney(sum, { curPre: first.curPre, curPost: first.curPost, grp, dec, places, noGroup: noGroup && !grp });
  if (str(t.rows[ti][col]).trim() === text) return moved;
  while (t.rows[ti].length <= col) t.rows[ti].push("");
  const labelWasInAmountCell = TOTAL.test(str(t.rows[ti][col])) && !t.rows[ti].some((c, i) => i !== col && TOTAL.test(str(c)));
  t.rows[ti][col] = text;
  if (labelWasInAmountCell) { // "Total: 999" in the Amount cell: replacing it must not erase the word Total, so it moves to the Item column (or the first cell)
    const itemCol = t.rows[0].findIndex(c => /^\s*item\b/i.test(str(c))), spot = itemCol >= 0 && itemCol !== col ? itemCol : 0;
    if (spot !== col && !str(t.rows[ti][spot]).trim()) t.rows[ti][spot] = "Total";
  }
  return true;
}

// ---------- Tidying the AI's document ----------
// Only known block types, text only, sizes capped. Used for the AI's answer, for previews, and for edits sent back by the page.
const clip = (v, n = 60_000) => String(v ?? "").slice(0, n);
export function cleanDoc(d) {
  const out = [];
  for (const b of (Array.isArray(d?.blocks) ? d.blocks : []).slice(0, 3000)) {
    if (b?.type === "heading") out.push({ type: "heading", text: clip(b.text) });
    else if (b?.type === "bullets") out.push({ type: "bullets", items: (Array.isArray(b.items) ? b.items : []).slice(0, 1000).map(i => clip(i)).filter(Boolean) });
    else if (b?.type === "entry") out.push({ type: "entry", title: clip(b.title, 300), subtitle: clip(b.subtitle, 300), dates: clip(b.dates, 100) });
    else if (b?.type === "table" && Array.isArray(b.rows) && b.rows.length) out.push({ type: "table", rows: b.rows.slice(0, 3000).map(r => (Array.isArray(r) ? r : []).slice(0, 30).map(c => clip(c, 5000))) });
    else out.push({ type: "paragraph", text: clip(b?.text) });
  }
  return { title: clip(d?.title || "Document", 200).trim() || "Document", blocks: out };
}

// Fixes what code can fix with certainty in the AI's answer, so the client never sees it: markdown symbols the AI was told not to use,
// bullet characters typed inside bullet items (the file draws its own), stray control characters, doubled spaces, and empty blocks.
// Markdown is left alone when the source itself contains it (a Markdown file's own formatting is part of what it says).
// Applied to the AI's answer only, never to edits the client typed.
// Deliberately narrow: underscores are never touched (forms use long runs of them as blanks), a leading "#" is removed only from headings
// and, for writing tasks, paragraphs (never from table cells: "# Item" is a real column header), and bullet characters only from bullet items.
const MD_BOLD = /\*\*([^*\n]+?)\*\*/g;
export function normalizeDoc(doc, { source = "", mode = "write", dropTitleEcho = false } = {}) {
  const src = str(source), srcMd = /\*\*|`/.test(src), srcHash = /^#{1,6}\s/m.test(src);
  const fix = (s, { bullet = false, hash = false } = {}) => {
    let t = str(s).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "").replace(/ /g, " ");
    t = t.replace(/[ \t]+/g, " ").replace(/ *\n */g, "\n").replace(/\n{3,}/g, "\n\n").trim();
    if (!srcMd) t = t.replace(MD_BOLD, "$1").replace(/`([^`\n]+)`/g, "$1");
    if (hash && !srcHash) t = t.replace(/^#{1,6}\s+/gm, "");
    if (bullet) t = t.replace(/^(?:[•●▪◦‣*-]|–)\s+/, "");
    return t;
  };
  const one = (s, o) => fix(s, o).replace(/\s*\n\s*/g, " ");
  const blocks = [];
  for (const b of doc?.blocks || []) {
    if (b?.type === "heading") { const t = one(b.text, { hash: true }); if (t) blocks.push({ type: "heading", text: t }); }
    else if (b?.type === "bullets") { const items = (b.items || []).map(i => fix(i, { bullet: true })).filter(Boolean); if (items.length) blocks.push({ type: "bullets", items }); }
    else if (b?.type === "entry") { const e = { type: "entry", title: one(b.title), subtitle: one(b.subtitle), dates: one(b.dates) }; if (e.title || e.subtitle) blocks.push(e); }
    else if (b?.type === "table") {
      const rows = (b.rows || []).map(r => (r || []).map(c => fix(c))).filter(r => r.some(Boolean));
      if (rows.length) blocks.push({ type: "table", rows });
    } else { const t = fix(b?.text, { hash: mode !== "preserve" }); if (t) blocks.push({ type: "paragraph", text: t }); }
  }
  const title = one(doc?.title, { hash: true }) || "Document";
  // The file prints the title above the blocks, so a first block that only says the title again shows it twice. It is dropped unless the source
  // itself says the title twice (then the copy is faithful). Not used for letters, whose title is only a file name.
  if (dropTitleEcho && blocks.length > 1 && (blocks[0].type === "heading" || blocks[0].type === "paragraph")) {
    const same = a => titleKey(a) === titleKey(title), twice = titleKey(src).split(titleKey(title)).length > 2;
    if (same(blocks[0].text) && !twice) blocks.shift();
  }
  return { title, blocks };
}
const titleKey = s => str(s).normalize("NFC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

// ---------- Checks that need no AI ----------
// Each finding is a plain sentence that can be handed to the AI as an instruction when it is asked to repair the draft.
// Phrases the writing rules ask the AI to avoid. A phrase the source itself uses is allowed.
const STOCK = [
  /\bleverag(?:e|es|ed|ing)\b/i, /\bspearhead(?:s|ed|ing)?\b/i, /\bsynerg(?:y|ies|ise|ize)\b/i, /\bseamless(?:ly)?\b/i, /\bcutting[- ]edge\b/i,
  /\brobust\b/i, /\bgame[- ]chang(?:er|ers|ing)\b/i, /\bdelv(?:e|es|ed|ing)\b/i, /\bin today['’]s fast[- ]paced world\b/i,
  /\bi hope this (?:email |message |letter )?finds you well\b/i, /\bresults[- ]driven\b/i, /\bproven track record\b/i, /\bbest[- ]in[- ]class\b/i,
  /\bworld[- ]class\b/i, /\b(?:prompt|swift) attention to this matter\b/i, /\bstate[- ]of[- ]the[- ]art\b/i, /\bgo[- ]getter\b/i, /\bthink(?:ing)? outside the box\b/i, /\bmove the needle\b/i,
];
const PLACEHOLDER = /\[[^\[\]\n]{1,40}\]/g;
const PERSONALITY = /\b(?:hard[- ]?working|dedicated|positive attitude|strong attention to detail|team player|worked independently|self[- ]motivated|fast learner)\b/i;
const LOGISTICS = /\b(?:notice period|available to start|available (?:immediately|from)|willing to work|own (?:a )?laptop|stable internet)\b/i;
const BAD_CV_HEADING = /^(?:key )?achievements|^core (?:competencies|skills)$|^technical skills$|^additional information$|^(?:career )?objective$/i;
const THIRD_PERSON = /^(?:he|she|his|her|the candidate|brings|has|demonstrates|possesses)\b/i;
// Words that make a letter sound stronger than the client's own notes do. Allowed when the notes use the word themselves.
const EMPHASIS = /\b(?:urgent(?:ly)?|immediate(?:ly)?|serious(?:ly)?|unacceptable|extreme(?:ly)?|grave(?:ly)?|deeply|outrageous)\b/i;
// A phrase written twice in a row at the end of a title ("Support Officer Support Officer"), which is how a garbled entry looks.
const DOUBLED = /(\p{L}+(?:\s+\p{L}+)*)\s+\1$/iu;
const words = s => (str(s).match(/[\p{L}\p{N}'’-]+/gu) || []).length;
const quote = s => "“" + String(s).slice(0, 80) + (String(s).length > 80 ? "…" : "") + "”";

// Checks for tasks that write something new (mode "write"). Tasks that copy a document are checked by checkCoverage instead.
export function lintDoc(doc, { task, mode, source = "", today = "" } = {}) {
  if (mode !== "write") return [];
  const issues = [], src = str(source), srcLow = src.toLowerCase(), blocks = doc.blocks || [], all = [...texts(doc)];

  const stock = [...new Set(all.flatMap(t => STOCK.flatMap(re => { const m = re.exec(t); return m && !re.test(src) ? [m[0].toLowerCase()] : []; })))];
  if (stock.length) issues.push(`Stock or filler wording is used (${stock.slice(0, 6).join(", ")}). Reword it plainly, keeping every fact.`);

  const placeholders = [...new Set(all.flatMap(t => t.match(PLACEHOLDER) || []))].filter(p => !/^\[unclear\]$/i.test(p) && !srcLow.includes(p.toLowerCase()));
  if (task === "letter") {
    const date = placeholders.filter(p => /^\[\s*(?:today['’]?s\s+)?date\s*\]$/i.test(p));
    if (date.length) issues.push(`The date is left as ${date[0]}. Use today's date${today ? " (" + today.replace(/\s*\(.*\)$/, "") + ")" : ""}, or the date the notes give.`);
    const strong = [...new Set(all.flatMap(t => { const m = EMPHASIS.exec(t); return m && !srcLow.includes(m[0].toLowerCase().replace(/ly$/, "")) ? [m[0].toLowerCase()] : []; }))];
    if (strong.length) issues.push(`The letter is stronger than the notes (${strong.join(", ")}). Ask for exactly what the notes ask, in the notes' own degree of firmness; add no urgency or emphasis of your own.`);
    // address-like lines (they hold a digit or a comma) of the first four blocks: sender, date, recipient, subject. A name repeated in the sign-off is normal.
    const owner = new Map(), twice = [];
    blocks.slice(0, 4).forEach((b, i) => { if (b.type === "paragraph") for (const l of str(b.text).split("\n").map(x => x.trim()).filter(x => x.length >= 8 && /[\d,]/.test(x))) { const k = l.toLowerCase(); if (owner.has(k) && owner.get(k) !== i) twice.push(l); else owner.set(k, i); } });
    if (twice.length) issues.push(`The same line is used for the sender and the recipient (${quote(twice[0])}). An address belongs to one party: keep it with the party the notes attach it to, and leave the other party's address out if the notes do not give it.`);
  } else if (placeholders.length) {
    issues.push(`Placeholder text is left in (${placeholders.slice(0, 5).join(", ")}). This task does not use placeholders: leave out what is unknown.`);
  }

  const first = blocks[0], firstText = first && first.type === "paragraph" ? str(first.text) : "";
  if (/^(?:sure|certainly|of course|absolutely|here(?:'s| is| are))\b/i.test(firstText)) issues.push(`The result opens with a remark about the work (${quote(firstText)}). Remove it: start with the document itself.`);

  const seen = new Map();
  for (const b of blocks) for (const t of b.type === "bullets" ? b.items || [] : b.type === "paragraph" ? [b.text] : []) {
    const k = str(t).toLowerCase().replace(/\s+/g, " ").trim();
    if (k.length >= 25) seen.set(k, (seen.get(k) || 0) + 1);
  }
  const dup = [...seen].filter(([, n]) => n > 1).map(([k]) => k);
  if (dup.length) issues.push(`Text is repeated: ${dup.slice(0, 3).map(quote).join(", ")}. Say each thing once.`);

  const empty = blocks.filter((b, i) => b.type === "heading" && (!blocks[i + 1] || blocks[i + 1].type === "heading")).map(b => str(b.text));
  if (empty.length) issues.push(`These headings have nothing under them: ${empty.slice(0, 4).join(", ")}. Remove them or add the content that belongs there.`);

  if (task === "summary") {
    const n = blocks.reduce((sum, b) => sum + (b.type === "bullets" ? (b.items || []).reduce((a, i) => a + words(i), 0) : words(b.text) + words(b.title)), 0);
    if (n > 520) issues.push(`The summary is about ${n} words; the task asks for roughly 200 to 400. Shorten it by dropping the least important points.`);
  }

  if (task === "cv") {
    const bad = blocks.filter(b => b.type === "heading" && BAD_CV_HEADING.test(str(b.text).trim())).map(b => str(b.text));
    if (bad.length) issues.push(`The CV has sections the task forbids (${bad.join(", ")}). Fold anything supported by the source into the permitted sections, and drop the rest.`);
    const heads = blocks.filter(b => b.type === "heading");
    if (heads.length && !heads.some(h => /^professional summary$/i.test(str(h.text).trim()))) issues.push("The CV has no PROFESSIONAL SUMMARY section. Add one, in the first person, as the task describes.");
    const at = blocks.findIndex(b => b.type === "heading" && /^professional summary$/i.test(str(b.text).trim()));
    const summary = at >= 0 && blocks[at + 1]?.type === "paragraph" ? str(blocks[at + 1].text) : "";
    if (THIRD_PERSON.test(summary)) issues.push(`The professional summary is written in the third person (${quote(summary)}). Rewrite it in the first person, as the candidate would introduce themselves.`);
    const entries = blocks.filter(b => b.type === "entry");
    const doubled = entries.filter(e => [e.title, e.subtitle].some(x => DOUBLED.test(str(x).trim()) && !srcLow.includes(str(x).trim().toLowerCase())) || (str(e.subtitle).trim() && titleKey(e.subtitle) === titleKey(e.title)));
    if (doubled.length) issues.push(`These entries repeat their own wording (${doubled.slice(0, 3).map(e => quote(e.title)).join(", ")}). Write each role or qualification once, with the employer or school in the subtitle.`);
    const hollow = entries.filter(e => !str(e.subtitle).trim() && !str(e.dates).trim());
    if (hollow.length && /\b(?:19|20)\d{2}\b/.test(today ? src.split(today).join("") : src)) issues.push(`These entries have no employer or school and no dates (${hollow.slice(0, 5).map(e => quote(e.title)).join(", ")}), although the source gives dates. Fill in the employer or school and the dates exactly as the source states them; leave a field empty only when the source really does not have it.`);
    const soft = [...new Set(all.flatMap(t => { const m = PERSONALITY.exec(t); return m && !PERSONALITY.test(src) ? [m[0].toLowerCase()] : []; }))];
    if (soft.length) issues.push(`Bullets or text describe personality instead of work (${soft.join(", ")}). Show it through the work done, or leave it out.`);
    const logi = [...new Set(all.flatMap(t => { const m = LOGISTICS.exec(t); return m ? [m[0].toLowerCase()] : []; }))];
    if (logi.length) issues.push(`Application logistics are included (${logi.join(", ")}). Leave them out of a CV.`);
  }
  return issues;
}

// ---------- Nothing dropped ----------
// For tasks that must keep everything (clean copy, notes), when the whole source is text we can read: the words of the source are counted and
// compared with the words of the result. A result that has fewer of them has lost or merged something, which is exactly what the client
// was promised would not happen. Returns { ratio, issue } (issue is null when the result is complete enough) or null when the source is too short to judge.
// Letters, combining marks (so Hindi, Arabic and accented words stay whole) and digits; NFC first, because the same accent can be stored two ways
// and a file written on one system must match an answer written on another.
const TOKEN = /[\p{L}\p{M}\p{N}]{3,}/gu;
const tokens = s => str(s).normalize("NFC").toLowerCase().match(TOKEN) || [];
// Scripts written without spaces between words (Chinese, Japanese, Thai): counting words does not work, so no judgement is made.
const UNSPACED = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u0e00-\u0e7f]/g;
const PAGE_NUMBER = /^\s*(?:page\s*)?\d+(?:\s*(?:of|\/)\s*\d+)?\s*$|^\s*[-–—]\s*\d+\s*[-–—]\s*$/i;
const tally = list => { const m = new Map(); for (const t of list) m.set(t, (m.get(t) || 0) + 1); return m; };
export function checkCoverage(doc, sourceText, { max = 0.04 } = {}) {
  const text = str(sourceText);
  if ((text.match(UNSPACED) || []).length > text.length * 0.2) return null;
  // Not counted: labels added when the file was read, bare page numbers, and a short line (six words or fewer) that repeats, which is a running header or
  // footer. The task keeps such a line once or leaves it out, so neither is a loss. (The price is that a short line the source really repeats is not policed.)
  const all = text.split("\n").filter(l => !/^\s*(?:Sheet:|Page header and footer text:)/i.test(l) && !PAGE_NUMBER.test(l));
  const key = l => l.trim().toLowerCase(), freq = new Map();
  for (const l of all) freq.set(key(l), (freq.get(key(l)) || 0) + 1);
  const lines = all.filter(l => freq.get(key(l)) < 2 || key(l).split(/\s+/).length > 6);
  const src = tally(tokens(lines.join("\n")));
  const total = [...src.values()].reduce((a, b) => a + b, 0);
  if (total < 20) return null;
  const out = tally([...texts(doc)].flatMap(tokens));
  let missing = 0;
  for (const [tok, n] of src) missing += Math.max(0, n - (out.get(tok) || 0));
  const ratio = missing / total;
  if (ratio <= max) return { ratio, issue: null };
  const gone = [];
  for (const line of lines) {
    const tk = tokens(line);
    if (tk.length >= 3 && tk.filter(t => !out.has(t)).length / tk.length >= 0.5) gone.push(line.replace(/^[#\-*|\s]+/, "").trim().slice(0, 160));
  }
  const pct = Math.round(ratio * 100);
  return { ratio, issue: gone.length
    ? `The draft seems to be missing parts of the source (about ${pct}% of its words). These lines were not found in it: ${gone.slice(0, 8).map(l => "“" + l + "”").join(" ")}. Restore anything that belongs in the result (bare page numbers, and headers or footers that repeat on every page, are meant to be left out).`
    : `The draft has fewer repeated words than the source (about ${pct}% fewer): repeated lines may have been dropped. Content the source repeats must stay repeated, so compare the draft with the source and restore it.` };
}

// Everything the checks can say about a draft, in one place.
// figures = numbers the draft has that the source does not; issues = plain-language problems; deficit = the share of the source's words that is missing (or null).
// ctx: task, mode, coverage (the template's limit), source (notes + files + date, for figures), sourceText (the files only, for coverage), textual (every file was readable as text), skipRow, today
export function assess(doc, ctx = {}) {
  const { task, mode, coverage, source = "", sourceText = "", textual = false, skipRow, today = "" } = ctx;
  const figures = textual ? ungrounded(doc, source, { skipRow }) : [];
  const issues = lintDoc(doc, { task, mode, source, today });
  let deficit = null;
  if (textual && coverage && sourceText) {
    const c = checkCoverage(doc, sourceText, { max: coverage });
    if (c) { deficit = c.ratio; if (c.issue) issues.push(c.issue); }
  }
  return { figures, issues, deficit };
}

// Is `after` at least as good as `before` on everything the checks measure? Used to keep a repaired draft only when it did not get worse.
export const notWorse = (after, before) =>
  after.figures.length <= before.figures.length && after.issues.length <= before.issues.length && (after.deficit ?? 0) <= (before.deficit ?? 0) + 0.005;