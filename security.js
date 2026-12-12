// Security layer for DocuHelper, ported from the TrueNorth patterns:
// strict CSP + headers (HSTS always), origin (CSRF) check backed by Fetch Metadata,
// rightmost-X-Forwarded-For client IP, sliding-window rate limits per user and per IP,
// structured audit logs, generic error responses, byte-sniffed uploads (PDF, pictures, Word, Excel, text).
import crypto from "node:crypto";
import zlib from "node:zlib";
import { promisify } from "node:util";

const inflateRaw = promisify(zlib.inflateRaw);
const SALT = process.env.IP_SALT || crypto.randomBytes(16).toString("hex");

// Reads a positive-or-zero integer from the environment, falling back when unset or not a number.
export function envInt(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
}

// X-Forwarded-For is only trusted when TRUST_PROXY=true, i.e. the app sits behind a proxy that overwrites
// that header. Otherwise any client could send a fresh value per request and escape every per-IP limit.
const TRUST_PROXY = ["1", "true"].includes(String(process.env.TRUST_PROXY || "").toLowerCase());

// The leftmost X-Forwarded-For entry is attacker-controlled; the rightmost is what our edge saw.
export function clientIp(req) {
  if (TRUST_PROXY) {
    const hops = String(req.headers["x-forwarded-for"] || "").split(",").map(s => s.trim()).filter(Boolean);
    if (hops.length) return hops[hops.length - 1];
  }
  return req.socket.remoteAddress || "unknown";
}

// Clerk’s Frontend API host is derived from the publishable key, as Clerk’s own docs do.
let fapi = "";
try { fapi = Buffer.from(String(process.env.CLERK_PUBLISHABLE_KEY).split("_")[2], "base64").toString().slice(0, -1); } catch { /* no key yet */ }
export const clerkFrontendApi = fapi;
const clerk = fapi ? `https://${fapi}` : "";
// Scripts stay external-only (no inline script exists in the page). style-src needs 'unsafe-inline' because Clerk’s prebuilt components inject inline styles.
const CSP = ["default-src 'self'", `script-src 'self' ${clerk} https://challenges.cloudflare.com https://cdn.protect.clerk.com`, "worker-src 'self' blob:",
  "style-src 'self' 'unsafe-inline'", "img-src 'self' data: blob: https://img.clerk.com", "font-src 'self'",
  `connect-src 'self' ${clerk} https://api.clerk.com https://challenges.cloudflare.com https://cdn.protect.clerk.com`, `frame-src ${clerk} https://challenges.cloudflare.com`,
  "object-src 'none'", "base-uri 'self'", "form-action 'self'", "frame-ancestors 'none'"].join("; ");

export function securityHeaders(req, res, next) {
  req.id = crypto.randomUUID();
  res.set({
    "X-Request-ID": req.id,
    "Content-Security-Policy": CSP,
    // Browsers ignore HSTS over plain http, so it is always safe to send (TrueNorth sends it unconditionally too).
    "Strict-Transport-Security": "max-age=63072000; includeSubDomains; preload",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "X-Permitted-Cross-Domain-Policies": "none",
    "Referrer-Policy": "strict-origin-when-cross-origin",
    "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
    "Cross-Origin-Resource-Policy": "same-origin",
    "Cross-Origin-Opener-Policy": "same-origin-allow-popups", // other sites cannot reach into this page; sign-in pop-ups still work
  });
  if (req.path.startsWith("/api/")) res.set("Cache-Control", "no-store"); // signatures and documents must never be cached
  next();
}

// State-changing requests must come from our own origin (or carry no Origin header).
// Fetch Metadata is a second, browser-enforced signal: a request the browser itself labels cross-site is never ours.
export function csrf(req, res, next) {
  if (!["POST", "PUT", "PATCH", "DELETE"].includes(req.method)) return next();
  // Browsers always label their requests. Only same-origin or typed-in navigation ("none") may pass without an Origin header.
  const site = req.headers["sec-fetch-site"], origin = req.headers.origin;
  if (site && site !== "same-origin" && site !== "none") return res.status(403).json({ error: "Invalid request origin" });
  if (!origin) return site ? next() : res.status(403).json({ error: "Invalid request origin" }); // neither Origin nor Fetch Metadata: not a browser request, so it is refused
  try {
    const host = new URL(origin).host, app = process.env.APP_URL ? new URL(process.env.APP_URL).host : null;
    if (host === req.headers.host || host === app) return next();
  } catch { /* malformed origin falls through to rejection */ }
  res.status(403).json({ error: "Invalid request origin" });
}

// Fixed-window limiter. Signed-in requests are counted per user unless `byIp` is set; byIp adds a
// second, per-address cap so one account cannot be multiplied across many sign-ups from one network.
const hits = new Map(); let sweptAt = 0;
export const limit = (name, { windowMs, max, byIp = false }) => (req, res, next) => {
  const now = Date.now(), key = name + ":" + (!byIp && req.uid ? req.uid : clientIp(req));
  if (hits.size > 5000 && now - sweptAt > 30_000) { sweptAt = now; for (const [k, e] of hits) if (e.resetAt <= now) hits.delete(k); } // swept at most twice a minute, so a flood of new addresses cannot make every request scan the table
  let e = hits.get(key);
  if (!e || e.resetAt <= now) { e = { count: 0, resetAt: now + windowMs }; hits.set(key, e); }
  if (++e.count > max) {
    res.set("Retry-After", String(Math.ceil((e.resetAt - now) / 1000)));
    return res.status(429).json({ error: "Too many requests. Please wait a moment and try again." });
  }
  next();
};

// Daily budgets for AI calls, one pool per audience ("main" for accounts, "anon" for free tries),
// so a burst of anonymous visitors can never use up the allowance of signed-in users.
const pools = new Map();
const today = () => new Date().toISOString().slice(0, 10);
export function dailyOk(max, uid, userMax = 30, pool = "main") {
  let p = pools.get(pool);
  if (!p || p.day !== today()) { p = { day: today(), used: 0, per: new Map() }; pools.set(pool, p); }
  const n = p.per.get(uid) || 0;
  if (p.used >= max || n >= userMax) return false;
  p.used++; p.per.set(uid, n + 1); return true;
}
// Gives back one allowance taken by dailyOk. Used when a job fails on our side: the customer got no file, so the try is not theirs to lose.
export function dailyRefund(uid, pool = "main") {
  const p = pools.get(pool);
  const n = p && p.day === today() ? p.per.get(uid) || 0 : 0;
  if (n <= 0) return; // nothing was spent by this user today, so nothing is given back
  p.used--; p.per.set(uid, n - 1);
}
// Same check without spending anything, used to turn visitors away before their upload is read.
export function dailyLeft(max, uid, userMax = 30, pool = "main") {
  const p = pools.get(pool);
  return !p || p.day !== today() || (p.used < max && (p.per.get(uid) || 0) < userMax);
}
// Stable, anonymous owner id for visitors who are not signed in (salted hash of the network address).
export const anonId = req => "anon:" + crypto.createHmac("sha256", SALT).update(clientIp(req)).digest("hex").slice(0, 24);

// ---------- Uploads: trust the file’s real bytes, never the type the browser claims ----------
export const MIME = {
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
};
// Pictures and PDFs are sent to the AI as files. Everything else that is accepted (Word, Excel, text) is turned into text on the server first.
export const INLINE = /^(application\/pdf|image\/(png|jpeg|webp))$/;

const refuse = msg => Object.assign(new Error(msg), { refuse: true }); // a message written for the client, sent back as a 400
// Only the safe part of a client-supplied file name is ever shown back in a message.
export const shownName = n => String(n || "").replace(/[^\w .()+\-]+/g, "").trim().slice(0, 60) || "that file";

// A small ZIP reader (Word and Excel files are ZIP containers). Sizes written in a ZIP can be false, so before any parser
// (mammoth, ExcelJS) sees a file, every entry is inflated here under a hard size cap and compared with what the ZIP claims.
// That is what stops a tiny upload that expands to gigabytes.
// `xml` caps the uncompressed size of the XML parts only (pictures are not parsed, so they may be larger). A small compressed file can
// expand to many megabytes of XML, and the reading cost grows with that size, so the XML is capped before any parser runs.
const ZIP = { entries: 4000, entry: 20 << 20, total: { docx: 64 << 20, xlsx: 20 << 20 }, xml: { docx: 8 << 20, xlsx: 8 << 20 } };
export function zipEntries(b) {
  const low = Math.max(0, b.length - 65557);
  let e = -1;
  for (let i = b.length - 22; i >= low; i--) if (b.readUInt32LE(i) === 0x06054b50) { e = i; break; }
  if (e < 0) return null;
  const count = b.readUInt16LE(e + 10), size = b.readUInt32LE(e + 12), off = b.readUInt32LE(e + 16);
  if (count === 0xffff || size === 0xffffffff || off === 0xffffffff || count > ZIP.entries || off + size > e) return null; // ZIP64 is never needed for an 8 MB upload
  const out = []; let p = off;
  for (let i = 0; i < count; i++) {
    if (p + 46 > b.length || b.readUInt32LE(p) !== 0x02014b50) return null;
    const flags = b.readUInt16LE(p + 8), method = b.readUInt16LE(p + 10), csize = b.readUInt32LE(p + 20), usize = b.readUInt32LE(p + 24);
    const n = b.readUInt16LE(p + 28), x = b.readUInt16LE(p + 30), c = b.readUInt16LE(p + 32), local = b.readUInt32LE(p + 42);
    if (p + 46 + n > b.length) return null;
    out.push({ name: b.toString(flags & 0x800 ? "utf8" : "latin1", p + 46, p + 46 + n), flags, method, csize, usize, local });
    p += 46 + n + x + c;
  }
  return out;
}
export async function zipRead(b, ent) {
  const h = ent.local;
  if (h + 30 > b.length || b.readUInt32LE(h) !== 0x04034b50) throw new Error("bad zip entry");
  const start = h + 30 + b.readUInt16LE(h + 26) + b.readUInt16LE(h + 28), raw = b.subarray(start, start + ent.csize);
  if (raw.length !== ent.csize) throw new Error("zip entry runs past the end of the file");
  let out;
  if (ent.method === 0) out = raw;
  else if (ent.method === 8) out = await inflateRaw(raw, { maxOutputLength: Math.max(ent.usize, 1) }); // throws if it grows past what the ZIP declared
  else throw new Error("unsupported zip compression");
  if (out.length !== ent.usize) throw new Error("zip entry size mismatch");
  return out;
}
const TOO_COMPLEX = "That Word or Excel file is too large or too complex to read. Try a shorter file, or save it as a PDF.";
async function officeKind(b) {
  const ents = zipEntries(b);
  if (!ents) return null;
  const names = new Set(ents.map(e => e.name));
  if (!names.has("[Content_Types].xml")) return null;
  const kind = names.has("word/document.xml") ? "docx" : names.has("xl/workbook.xml") ? "xlsx" : null;
  if (!kind) return null; // some other ZIP (a PowerPoint, an archive): not supported
  let total = 0, xmlTotal = 0;
  for (const e of ents) {
    if (e.flags & 1) throw refuse("That file is password-protected. Remove the password, save it again, and add it again.");
    total += e.usize;
    if (/\.xml$/i.test(e.name)) xmlTotal += e.usize;
    if (e.usize > ZIP.entry || total > ZIP.total[kind] || xmlTotal > ZIP.xml[kind]) throw refuse(TOO_COMPLEX);
  }
  try { for (const e of ents) await zipRead(b, e); } // checks the real content of every part against the declared sizes
  catch { throw refuse("We couldn’t open that file. It may be damaged. Open it, save a fresh copy, and add that."); }
  return MIME[kind];
}

// Text files: UTF-8 (with or without a BOM), UTF-16 with a BOM, or old Windows text. Anything with binary bytes is refused.
const TEXT_EXT = /\.(txt|text|md|markdown|csv|tsv|html?)$/i; // HTML is read as text only: it is never stored, served or displayed (see extract.js)
export function decodeText(b) {
  let s;
  if (b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf) { try { s = new TextDecoder("utf-8", { fatal: true }).decode(b.subarray(3)); } catch { return null; } }
  else if (b[0] === 0xff && b[1] === 0xfe) s = new TextDecoder("utf-16le").decode(b.subarray(2));
  else if (b[0] === 0xfe && b[1] === 0xff) s = new TextDecoder("utf-16be").decode(b.subarray(2));
  else {
    if (b.includes(0)) return null;
    try { s = new TextDecoder("utf-8", { fatal: true }).decode(b); } catch { s = new TextDecoder("windows-1252").decode(b); } // e.g. a file saved as "ANSI" in Notepad
  }
  const n = Math.min(s.length, 65536);
  let bad = 0;
  for (let i = 0; i < n; i++) { const c = s.charCodeAt(i); if ((c < 32 && c !== 9 && c !== 10 && c !== 13 && c !== 12) || (c >= 0x7f && c <= 0x9f) || c === 0xfffd) bad++; }
  return bad / Math.max(n, 1) > 0.02 ? null : s;
}
const textMime = name => (/\.html?$/i.test(name) ? "text/html" : /\.(md|markdown)$/i.test(name) ? "text/markdown" : /\.csv$/i.test(name) ? "text/csv" : /\.tsv$/i.test(name) ? "text/tab-separated-values" : "text/plain");

// Characters that show nothing on screen but are read by the AI: Unicode "tag" characters, bidi overrides, zero-width space, word joiner, BOM.
// They are a known way to hide instructions inside a document, so they are removed from everything read from a file.
// (Zero-width joiners and non-joiners stay: Persian, Hindi and emoji need them.)
export const stripInvisible = s => s.replace(/[\u200B\u2060\uFEFF\u202A-\u202E\u2066-\u2069\u{E0000}-\u{E007F}]/gu, "");

const OLD_OFFICE = "Old Word and Excel files (.doc and .xls), and password-protected files, can’t be read. Open the file, use Save As to make a .docx or .xlsx copy, then add that.";
// `rich` says whether Word, Excel and text files are allowed for this field; the ZIP check is skipped (and costs nothing) when they are not.
export async function sniff(b, name = "", { rich = false } = {}) {
  if (!b || !b.length) return null;
  const s = (a, z) => b.subarray(a, z).toString("latin1");
  if (b.length >= 12) {
    if (s(0, 4) === "%PDF") return "application/pdf";
    if (b[0] === 0x89 && s(1, 4) === "PNG") return "image/png";
    if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
    if (s(0, 4) === "RIFF" && s(8, 12) === "WEBP") return "image/webp";
    if (s(0, 4) === "PK\x03\x04") return rich ? officeKind(b) : null;
    if (b.readUInt32BE(0) === 0xd0cf11e0 && b.readUInt32BE(4) === 0xa1b11ae1) { if (rich) throw refuse(OLD_OFFICE); return null; } // .doc, .xls, or an encrypted Office file
    if (s(0, 3) === "GIF") return null;
  }
  return rich && TEXT_EXT.test(name) && decodeText(b) !== null ? textMime(name) : null;
}
const TYPE_HINT = { image: "PDF, Word (.docx), Excel (.xlsx), text (.txt, .md, .csv), HTML, PNG, JPG or WebP", doc: "PDF, PNG or JPG", sig: "PNG or JPG" };
export const checkFiles = allowed => async (req, res, next) => {
  try {
    for (const [field, arr] of Object.entries(req.files || {})) {
      const rich = Object.values(MIME).some(m => allowed[field]?.test(m));
      for (const f of arr) {
        f.mimetype = await sniff(f.buffer, f.originalname, { rich });
        if (!f.mimetype || !allowed[field]?.test(f.mimetype))
          return res.status(400).json({ error: `“${shownName(f.originalname)}” isn’t a supported file. Use ${TYPE_HINT[field] || "PDF, PNG, JPG or WebP"}.` });
      }
    }
    next();
  } catch (e) {
    if (e?.refuse) return res.status(400).json({ error: e.message });
    next(e);
  }
};

// A failed job is refunded only when the fault was ours: our service, or an unexpected internal error.
// Content the AI refuses or a file that is too long is the customer's side of the work, so the try is used up.
export const refundable = e => !e?.friendly || e.serviceFault === true;

export const log = (level, msg, meta = {}) => console.log(JSON.stringify({ t: new Date().toISOString(), level, msg, ...meta }));
if (!TRUST_PROXY) log("warn", "TRUST_PROXY is off: rate limits use the connection address. Set TRUST_PROXY=true only behind a proxy that overwrites X-Forwarded-For.");
// Audit entries never contain document or signature content, and the IP is stored only as a salted hash.
export const audit = (req, action, meta) =>
  log("info", "audit", { type: "audit", action, requestId: req.id, ip: crypto.createHmac("sha256", SALT).update(clientIp(req)).digest("hex").slice(0, 12), meta });

export function errorHandler(err, req, res, _next) {
  const code = String(err?.code || ""), upload = code.startsWith("LIMIT_");
  if (!upload) log("error", "unhandled", { requestId: req.id, error: String(err?.message || err) });
  if (err?.type === "entity.parse.failed" || err?.type === "entity.too.large") return res.status(400).json({ error: "That request couldn’t be read." });
  const msg = code === "LIMIT_FIELD_VALUE" ? "Your notes are too long. Keep them under 6,000 characters, or put the text in a file."
    : code === "LIMIT_UNEXPECTED_FILE" ? "Too many files. Use up to 10 at a time."
    : code === "LIMIT_FILE_SIZE" ? "One of those files is over 8 MB. Use files under 8 MB each."
    : upload ? "Those files couldn’t be accepted. Use up to 10 files under 8 MB each." : "An unexpected error occurred";
  res.status(upload ? 400 : 500).json({ error: msg });
}