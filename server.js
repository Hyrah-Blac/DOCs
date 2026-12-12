import express from "express";
import multer from "multer";
import crypto from "node:crypto";
import { PDFDocument as PDFLib } from "pdf-lib";
import sharp from "sharp";
import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";
import { securityHeaders, csrf, limit, dailyOk, dailyRefund, refundable, dailyLeft, anonId, checkFiles, audit, errorHandler, clerkFrontendApi, envInt, log, INLINE } from "./security.js";
import { clerkMiddleware, getAuth } from "@clerk/express";
import { connectDb, closeDb, record, finish, history, clearHistory, markInterrupted, interruptedJob } from "./db.js";
import { cleanDoc } from "./quality.js";
import { MAX_PIXELS, TOO_BIG_IMAGE, assertSafeImage, makeUploadGate, makeLimiter } from "./guards.js";
import { mountLibrary, keepOutput, replaceOutput, profileNotes, savedSignature, ensureIndexes, ready as databaseReady } from "./library.js";
import { toDocx, toPdf, toXlsx, themeFor } from "./documents.js";
import { extractText, isTextual, MAX_TEXT_CHARS } from "./extract.js";
import { createAi } from "./ai.js";
import { TEMPLATES } from "./prompts.js";
import { generateDoc, unverifiedNote } from "./generate.js";
import { userError, serviceError } from "./errors.js";

// Paths are resolved from this file, so the app serves the same files whatever directory it is started from.
const here = fileURLToPath(new URL(".", import.meta.url));
const KEY = process.env.GEMINI_API_KEY;
const MODEL = process.env.GEMINI_MODEL || "gemini-2.5-flash";
if (!KEY || KEY.startsWith("paste-")) { console.error("Add your GEMINI_API_KEY to .env first."); process.exit(1); }
for (const k of ["CLERK_PUBLISHABLE_KEY", "CLERK_SECRET_KEY"]) if (!process.env[k] || process.env[k].includes("paste-")) { console.error(`Add ${k} to .env first.`); process.exit(1); }
connectDb(process.env.DATABASE_URL, async () => {
  await markInterrupted(); // files still being written when the last process stopped are lost: say so, rather than "no longer available"
  await ensureIndexes();
});
const INTERRUPTED = "Our service restarted while your file was being made. You weren’t charged a try, so please start again.";

// APP_URL is optional. When set it is the one public origin: it feeds the CSRF check and Clerk's authorizedParties.
let APP_ORIGIN = null;
if (process.env.APP_URL) {
  try { APP_ORIGIN = new URL(process.env.APP_URL).origin; }
  catch { console.error("APP_URL must be a full URL, for example https://docs.example.com"); process.exit(1); }
}
if (process.env.NODE_ENV === "production" && !APP_ORIGIN) {
  console.error("APP_URL is required in production (for example https://docs.example.com). It pins the CSRF origin and Clerk's authorizedParties.");
  process.exit(1);
}

// Looks a client-supplied key up in a table without matching inherited names such as "constructor" or "__proto__".
const own = (table, key) => (typeof key === "string" && Object.hasOwn(table, key) ? table[key] : undefined);


// ---------- What the AI is told ----------
// The rules every task follows, each task's own rules and the output format are in prompts.js; TEMPLATES is what the client can choose from.
// The calls to the AI are in ai.js, and the checks and the repair of a draft in quality.js and generate.js.

// GEMINI_FALLBACK_MODEL is tried when the main model is retired (404) or keeps failing, so a model change never takes the app down.
const MODELS = [MODEL, process.env.GEMINI_FALLBACK_MODEL].filter((m, i, a) => m && a.indexOf(m) === i);
const ai = createAi({
  key: KEY, models: MODELS, log,
  maxOut: envInt("GEMINI_MAX_OUTPUT_TOKENS", 32768), // keep at or below the limit of the models you use (the Gemini 2.5 models allow 65,536)
  base: process.env.GEMINI_API_BASE || undefined, // only for tests and proxies; leave unset in production
  temperatureMode: ["task", "off"].includes(process.env.GEMINI_TEMPERATURE) ? process.env.GEMINI_TEMPERATURE : "auto", // auto: Gemini 3 and later keep their default temperature
  structured: String(process.env.AI_STRUCTURED_OUTPUT || "auto").toLowerCase() !== "off", // off = never ask the API to enforce the answer's structure
  timeoutMs: envInt("GEMINI_TIMEOUT_SECONDS", 180) * 1000,
});
const INLINE_RULES = String(process.env.AI_SYSTEM_INSTRUCTION || "on").toLowerCase() === "off"; // off = rules at the start of the user turn instead of the system instruction
async function render(job, doc) {
  let fmt = job.fmt; job.note = job.verifyNote; // verifyNote: figures the checks could not match to the client's files
  if (fmt.ext === "pdf" && !LATIN.test(JSON.stringify(doc))) { // never ship a PDF with missing letters
    fmt = FORMATS.docx;
    job.note = "Your text uses letters a PDF can’t show here, so we made a Word document instead. In Word, choose Save as PDF if you need one." + (job.verifyNote ? " " + job.verifyNote : "");
  }
  job.buffer = await fmt.build(doc, job.theme, { plain: job.plain, letter: job.letter });
  job.doc = doc; // kept in memory with the job so the page can preview and edit it before download
  job.mime = fmt.mime; job.ext = fmt.ext; job.title = String(doc.title || "Document").slice(0, 120);
}

// PDFs built here use the standard Helvetica font, which only covers Latin text.
const LATIN = /^[\t\n\r\u0020-\u007E\u00A0-\u00FF\u2013\u2014\u2018\u2019\u201A\u201C\u201D\u201E\u2022\u2026\u20AC\u2122\u0152\u0153]*$/; // exactly what the embedded PDF fonts can draw; anything else (Arabic, Cyrillic, Polish, Turkish, Vietnamese...) is made as Word instead

// Minimal ZIP writer (stored, no compression: signed PDFs are already compressed) so several signed files arrive as one download.
const CRC = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
const crc32 = b => { let c = 0xFFFFFFFF; for (let i = 0; i < b.length; i++) c = CRC[(c ^ b[i]) & 0xFF] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0; };
function zip(entries) {
  const d = new Date(), time = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1), date = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  const parts = [], central = []; let off = 0;
  for (const { name, buf } of entries) {
    const nm = Buffer.from(name, "utf8"), crc = crc32(buf), lh = Buffer.alloc(30), ch = Buffer.alloc(46);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0x0800, 6); lh.writeUInt16LE(time, 10); lh.writeUInt16LE(date, 12);
    lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(buf.length, 18); lh.writeUInt32LE(buf.length, 22); lh.writeUInt16LE(nm.length, 26);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(0x0800, 8); ch.writeUInt16LE(time, 12); ch.writeUInt16LE(date, 14);
    ch.writeUInt32LE(crc, 16); ch.writeUInt32LE(buf.length, 20); ch.writeUInt32LE(buf.length, 24); ch.writeUInt16LE(nm.length, 28); ch.writeUInt32LE(off, 42);
    parts.push(lh, nm, buf); central.push(ch, nm); off += 30 + nm.length + buf.length;
  }
  const cd = Buffer.concat(central), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10); end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(off, 16);
  return Buffer.concat([...parts, cd, end]);
}
const baseName = (n, i) => (String(n || "").replace(/\.[^.]*$/, "").replace(/[^\w-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "document");

const FORMATS = {
  docx: { build: toDocx, ext: "docx", mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", note: "The output becomes a Word document." },
  pdf:  { build: toPdf,  ext: "pdf",  mime: "application/pdf", note: "The output becomes a PDF document. Do not use emoji or decorative symbols." },
  xlsx: { build: toXlsx, ext: "xlsx", mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", note: "The output becomes a spreadsheet: put all tabular data in table blocks (first row = column headers) and keep numbers exact." },
};

// Signing is plain document work, no AI: stamp the signature image onto the PDF (or onto a photo of the document).
const SIZE = { small: 0.15, medium: 0.22, large: 0.3 };
async function signPdf(doc, sig, page, pos, size) {
  let pdf;
  if (doc.mimetype === "application/pdf") pdf = await PDFLib.load(doc.buffer);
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
  const targets = page === "all" ? pages : page === "first" ? [pages[0]] : /^\d+$/.test(page) ? [pages[Math.min(Math.max(+page, 1), pages.length) - 1]] : [pages[pages.length - 1]];
  for (const pg of targets) {
    const { width, height } = pg.getSize(), w = width * (SIZE[size] || SIZE.medium), h = (w * mark.height) / mark.width, m = 40;
    const x = pos.endsWith("left") ? m : pos.endsWith("right") ? width - w - m : (width - w) / 2;
    const y = pos.startsWith("top") ? height - h - m : pos.startsWith("middle") ? (height - h) / 2 : m;
    pg.drawImage(mark, { x, y, width: w, height: h });
  }
  return Buffer.from(await pdf.save());
}

// Messy signature photo -> clean transparent PNG. AI only LOCATES the signature; pixels are cleaned
// with image processing, so the signature itself is never redrawn or altered.
async function locateSignature(buf) {
  try {
    const out = await ai.generate({ parts: [{ text: 'Find the handwritten signature in this image. Return ONLY JSON: {"box":[ymin,xmin,ymax,xmax]} using 0-1000 coordinates, or {"box":null} if there is none.' }, { inline_data: { mime_type: "image/png", data: buf.toString("base64") } }], json: true });
    const b = JSON.parse(out.replace(/^\s*```(?:json)?|```\s*$/g, "").trim()).box;
    return Array.isArray(b) && b.length === 4 && b.every(Number.isFinite) ? b : null;
  } catch { return null; }
}
async function cleanSignature(buf) {
  await assertSafeImage(buf, userError(TOO_BIG_IMAGE)); // a small file can describe a gigantic picture: the size is read from its header before anything is decoded
  const { data: up, info: u } = await sharp(buf, { limitInputPixels: MAX_PIXELS }).rotate().resize({ width: 1600, height: 1600, fit: "inside", withoutEnlargement: true }).png().toBuffer({ resolveWithObject: true });
  let img = sharp(up);
  const box = await locateSignature(up);
  if (box) {
    const [a0, b0, a1, b1] = box.map(v => Math.min(1000, Math.max(0, v))), pad = 40;
    const left = Math.floor(Math.max(0, b0 - pad) / 1000 * u.width), top = Math.floor(Math.max(0, a0 - pad) / 1000 * u.height);
    const width = Math.ceil(Math.min(1000, b1 + pad) / 1000 * u.width) - left, height = Math.ceil(Math.min(1000, a1 + pad) / 1000 * u.height) - top;
    if (width > 20 && height > 20) img = sharp(await sharp(up).extract({ left, top, width, height }).toBuffer());
  }
  const grey = img.greyscale().median(3);
  const { data, info } = await grey.clone().raw().toBuffer({ resolveWithObject: true });
  const bg = await grey.clone().blur(Math.max(8, info.width / 30)).raw().toBuffer(); // local paper brightness (removes shadows)
  const px = info.width * info.height, rgba = Buffer.alloc(px * 4);
  let x0 = info.width, y0 = info.height, x1 = -1, y1 = -1;
  for (let i = 0; i < px; i++) {
    const d = (bg[i] - data[i]) / Math.max(bg[i], 1), a = Math.min(1, Math.max(0, (d - 0.1) / 0.25));
    rgba[i * 4] = 15; rgba[i * 4 + 1] = 20; rgba[i * 4 + 2] = 60; rgba[i * 4 + 3] = Math.round(a * 255);
    if (a > 0.35) { const x = i % info.width, y = (i / info.width) | 0; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
  }
  if (x1 - x0 < 15) throw Object.assign(new Error("We couldn’t find a signature in that picture. Try a clearer photo of your signature in dark ink on white paper."), { friendly: true });
  const m = 8, L = Math.max(0, x0 - m), T = Math.max(0, y0 - m);
  return sharp(rgba, { raw: { width: info.width, height: info.height, channels: 4 } })
    .extract({ left: L, top: T, width: Math.min(info.width, x1 + m) - L, height: Math.min(info.height, y1 + m) - T }).png().toBuffer();
}

// VERIFY_PASS: auto (default) | always | off. auto = a second AI check of the draft against the original when a code check finds a problem,
// or when the source is a picture or PDF (handwriting and scans are where reading mistakes happen). always = every document; off = never.
const VERIFY = String(process.env.VERIFY_PASS || "auto").toLowerCase();

// The prompts, the model call, the checks and the repair live in prompts.js, ai.js, quality.js and generate.js.
async function run(job, t, f, notes, files, theme = "modern", task) {
  job.step = files.length > 1 ? `Reading your ${files.length} files…` : "Creating your file…";
  const { doc, unverified } = await generateDoc({ task, t, f, notes, files, ai, log, onStep: s => { job.step = s; }, verifyMode: VERIFY, inlineSystem: INLINE_RULES });
  job.step = "Creating your file…";
  job.verifyNote = unverifiedNote(unverified); // figures that could not be matched to the client's files are pointed out on the done screen
  job.fmt = f; job.theme = theme; job.plain = !!t.plain; job.letter = t.layout === "letter"; job.count = files.length; // plain = ATS-clean layout (no decorative bar or rule); letter = no title block
  await render(job, doc);
  job.status = "done"; job.created = Date.now();
  finish(job.hidP, { status: "done", title: job.title });
  if (job.keep) job.libP = keepOutput(job.owner, { buffer: job.buffer, title: job.title, ext: job.ext, mime: job.mime, count: job.count, kind: "file" })
    .catch(e => { log("error", "keeping output failed", { error: String(e.message) }); return null; }); // signed-in users only; free tries are never stored
}

// Client documents, CVs and signatures pass through memory only. Every job, not just signing jobs,
// is dropped after a short window, and the total held at once is capped so a burst cannot exhaust the server.
const RETENTION_MS = 15 * 60e3; // a finished job stays available this long after it finished (a long edit session restarts the clock)
const WORKING_MAX_MS = 30 * 60e3; // a job still being written is never removed before this, however long the AI takes
const MAX_BUFFERED_BYTES = envInt("MAX_BUFFERED_MB", 400) * 1048576;
const jobs = new Map();
setInterval(() => {
  const now = Date.now();
  for (const [id, j] of jobs) if (now - j.created > (j.status === "working" ? WORKING_MAX_MS : RETENTION_MS)) jobs.delete(id);
}, 60e3);
const heldBytes = () => { let n = 0; for (const j of jobs.values()) n += (j.buffer?.length || 0) + (j.pending || 0); return n; };
const bytesOf = req => Object.values(req.files || {}).flat().reduce((n, f) => n + f.size, 0);
const BUSY = "We’re busy right now. Please try again in a few minutes.";
const heavy = makeLimiter(2, 8, userError(BUSY)); // reading Word and Excel files is CPU and memory heavy: two at a time, a short queue, then turned away
const MAX_REQUEST_BYTES = 12 * 8 * 1048576 + 1048576; // the parser accepts at most 12 files of 8 MB, plus the form fields
const uploadGate = makeUploadGate({ held: heldBytes, budget: MAX_BUFFERED_BYTES, maxRequest: MAX_REQUEST_BYTES, busy: BUSY });

// A forgotten catch must never take the whole site down for everyone: log it and keep serving.
process.on("unhandledRejection", e => log("error", "unhandled rejection", { error: String(e?.message || e) }));

const app = express();
app.disable("x-powered-by");
app.use(securityHeaders);
app.use(csrf);
// Every request has a body object, so a route that reads req.body never fails on a request without a form or JSON body.
app.use((req, _res, next) => { req.body ??= {}; next(); });
// Route handlers are async: a failure must always produce an answer, never a request that hangs.
const guarded = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(e => {
  log("error", "route failed", { requestId: req.id, error: String(e?.message || e) });
  if (!res.headersSent) res.status(e?.friendly ? 400 : 500).json({ error: e?.friendly ? e.message : "Something went wrong. Please try again." });
});
app.get("/robots.txt", (_q, res) => res.type("text").send("User-agent: *\nDisallow: /api/\n"));
// Liveness for the hosting platform. It reports on the database but stays 200 while the app works without it (history and library are optional).
app.get("/healthz", (_q, res) => res.set("Cache-Control", "no-store").json({ ok: true, database: databaseReady() ? "connected" : "unavailable" }));
app.get("/.well-known/security.txt", (_q, res) => process.env.SECURITY_CONTACT
  ? res.type("text").send(`Contact: mailto:${process.env.SECURITY_CONTACT}\nExpires: ${new Date(Date.now() + 365 * 864e5).toISOString()}\n`)
  : res.status(404).end());
app.use("/vendor/fonts-variable", express.static(here + "node_modules/@fontsource-variable", { maxAge: "30d" })); // self-hosted fonts (Fraunces, Figtree) keep the CSP strict
// The home page names its share image with an absolute address (social sites require one). __ORIGIN__ becomes APP_URL's origin;
// without APP_URL (local development) it is empty and the address stays relative.
const homePage = readFileSync(here + "public/index.html", "utf8").replaceAll("__ORIGIN__", APP_ORIGIN || "");
app.get(["/", "/index.html"], (_q, res) => res.type("html").send(homePage));
app.use(express.static(here + "public"));

// Everything under /api knows who is asking; every route except /api/config requires a signed-in user.
// With APP_URL set, Clerk only accepts session tokens minted for that origin.
app.use("/api", clerkMiddleware(APP_ORIGIN ? { authorizedParties: [APP_ORIGIN] } : {}));
// Who owns a job: the account for signed-in users, a random cookie for visitors. The network address is NOT used for ownership
// (behind a proxy it can differ between two requests from the same person); it is only used for the daily free-try counts.
const cookieOf = (req, name) => { const m = String(req.headers.cookie || "").match(new RegExp("(?:^|;\\s*)" + name + "=([A-Za-z0-9_-]{16,64})")); return m ? m[1] : null; };
app.use("/api", (req, res, next) => {
  req.uid = getAuth(req).userId || null; req.ipKey = anonId(req);
  if (req.uid) req.who = req.uid;
  else {
    let c = cookieOf(req, "dh_v");
    if (!c) { c = crypto.randomBytes(18).toString("base64url"); res.cookie("dh_v", c, { httpOnly: true, sameSite: "strict", secure: process.env.NODE_ENV === "production", maxAge: 864e5, path: "/api" }); }
    req.who = "anon:" + c;
  }
  next();
});
const needUser = (req, res, next) => (req.uid ? next() : res.status(401).json({ error: "Please sign in to continue." }));
app.get("/api/config", limit("cfg", { windowMs: 60_000, max: 30 }), (_q, res) => res.json({ publishableKey: process.env.CLERK_PUBLISHABLE_KEY, frontendApi: clerkFrontendApi }));
// Each limiter name keeps its own counter, so every route that needs its own cap gets its own name
// (a shared name would let job polling use up the allowance of "Clear history").
app.get("/api/history", limit("hist", { windowMs: 60_000, max: 60 }), needUser, async (req, res) => res.json({ items: await history(req.uid) }));
app.delete("/api/history", limit("hist-del", { windowMs: 60_000, max: 10 }), needUser, async (req, res) => { await clearHistory(req.uid); audit(req, "history.clear"); res.json({ ok: true }); });
// What each upload field accepts, judged on the file's real bytes (see checkFiles). Only the "image" field (the files that become a document) takes Word, Excel and text.
const OK = {
  image: /^(application\/pdf|image\/(png|jpe?g|webp)|application\/vnd\.openxmlformats-officedocument\.(wordprocessingml\.document|spreadsheetml\.sheet)|text\/(plain|markdown|csv|tab-separated-values|html))$/,
  doc: /^(application\/pdf|image\/(png|jpe?g))$/, sig: /^image\/(png|jpe?g)$/,
};
// Parser caps: at most 12 files (10 pictures + 1 signature, or 10 documents + 1 signature), a handful of short text fields.
const upload = multer({
  storage: multer.memoryStorage(),
  // fieldSize fits 6,000 characters of any script (up to 4 bytes each). The type the browser claims is not trusted (Windows often sends
  // none for .md files), so every file of a known field is accepted here and judged by its real bytes in checkFiles. Nothing is dropped silently.
  limits: { fileSize: 8 * 1024 * 1024, files: 12, fields: 10, fieldSize: 24 * 1024, parts: 24 },
  fileFilter: (_q, f, cb) => cb(null, Object.hasOwn(OK, f.fieldname)),
});
const perIp = (name, max) => limit(name, { windowMs: 60_000, max, byIp: true }); // second cap per network, on top of the per-user one
// Accounts share one daily pool and free tries (no sign-in) another, so visitors can never use up the allowance of signed-in users.
// Raise these to match your AI plan's quota. Many phones share one network address, so keep the per-address free tries above 1.
const DAILY_JOB_CAP = envInt("DAILY_JOB_CAP", 1000), DAILY_USER_CAP = envInt("DAILY_USER_CAP", 30);
const ANON_POOL_CAP = envInt("ANON_DAILY_POOL", 300), ANON_IP_CAP = envInt("ANON_DAILY_PER_IP", 3);
const ANON_LIMIT = { error: "You’ve used today’s free tries. Create a free account to keep going.", needsAccount: true };
const anonGate = (req, res, next) => (req.uid || dailyLeft(ANON_POOL_CAP, req.ipKey, ANON_IP_CAP, "anon") ? next() : res.status(429).json(ANON_LIMIT)); // before the upload is read
const MAX_FILES = 10;
const files = [uploadGate, upload.fields([{ name: "image", maxCount: MAX_FILES }, { name: "doc", maxCount: MAX_FILES }, { name: "sig", maxCount: 1 }])]; // the gate runs before any upload is read into memory
// The AI request carries every picture and PDF inline, so their total (not just each file) has to stay under the provider's request limit.
// Word, Excel and text files are sent as extracted text, so they do not count here (their text has its own limit). Runs after checkFiles, which sets the real type.
const total = mb => (req, res, next) => {
  const sum = Object.values(req.files || {}).flat().filter(f => INLINE.test(f.mimetype)).reduce((n, f) => n + f.size, 0);
  if (sum > mb * 1048576) return res.status(400).json({ error: `Those pictures and PDFs add up to ${(sum / 1048576).toFixed(1)} MB. Keep the total under ${mb} MB.` });
  next();
};

// Visitors may send at most 20 attempts an hour from one address. Failed attempts do not use up the free tries, so without this cap
// a visitor could make the server read (and unpack) Word and Excel files again and again at no cost.
const anonAttemptLimit = limit("jobs-anon", { windowMs: 3600_000, max: 20 });
const anonAttempts = (req, res, next) => (req.uid ? next() : anonAttemptLimit(req, res, next));
app.post("/api/jobs", limit("jobs", { windowMs: 60_000, max: 5 }), perIp("jobs-ip", 30), anonGate, anonAttempts, files, checkFiles(OK), total(14), guarded(async (req, res) => {
  const template = String(req.body.template || ""), format = String(req.body.format || "docx");
  const t = own(TEMPLATES, template), f = own(FORMATS, format), pics = req.files?.image || [];
  const notes = String(req.body.notes || "").trim().slice(0, 6000); // long enough for a pasted job description
  if (!t || !f) return res.status(400).json({ error: "Please choose what you need first." });
  if (t.needsNotes && !notes) return res.status(400).json({ error: "Tell us what you need in the box." });
  if (!t.optionalPic && !pics.length) return res.status(400).json({ error: "Add at least one file first (PDF, Word, Excel, text, HTML, PNG, JPG or WebP, 8 MB each)." });
  if (t.optionalPic && !t.needsNotes && !pics.length && !notes) return res.status(400).json({ error: "Add a file, or type your details in the box." });
  if (heldBytes() + bytesOf(req) > MAX_BUFFERED_BYTES) return res.status(503).json({ error: BUSY }); // checked before the costly reading below, not after
  // Word, Excel and text files are read here and sent to the AI as text. This happens before today's allowance is spent, so a file that can't be read costs nothing.
  try {
    let room = MAX_TEXT_CHARS;
    for (const p of pics) {
      if (!isTextual(p.mimetype)) continue;
      Object.assign(p, await heavy(() => extractText(p))); p.buffer = null; // the original is not kept once its text is read
      if ((room -= p.text.length) < 0) throw userError("Those files hold too much text for one document. Use fewer or shorter files.");
    }
  } catch (e) { return res.status(400).json({ error: e?.friendly ? e.message : "We couldn’t read one of those files. Check that it opens normally, then try again." }); }
  if (heldBytes() + bytesOf(req) > MAX_BUFFERED_BYTES) return res.status(503).json({ error: BUSY });
  const id = crypto.randomUUID();
  if (req.uid ? !dailyOk(DAILY_JOB_CAP, req.uid, DAILY_USER_CAP) : !dailyOk(ANON_POOL_CAP, req.ipKey, ANON_IP_CAP, "anon"))
    return res.status(429).json(req.uid ? { error: "We’ve reached today’s limit. Please try again tomorrow." } : ANON_LIMIT);
  // "Add my details" adds the saved business details to the instructions. Only the user's own saved details are used.
  const extra = req.uid && req.body.useProfile === "1" ? await profileNotes(req.uid).catch(() => "") : "";
  const fullNotes = [notes, extra].filter(Boolean).join("\n");
  const job = { status: "working", step: "Understanding your request…", created: Date.now(), owner: req.who, keep: !!req.uid, pending: bytesOf(req) };
  jobs.set(id, job);
  audit(req, "job.create", { template, format, files: pics.length, textFiles: pics.filter(p => p.text != null).length });
  // The daily allowance taken above goes back if the job fails: the customer gets nothing, so the try is theirs to keep.
  job.quota = req.uid ? { pool: "main", key: req.uid } : { pool: "anon", key: req.ipKey };
  if (req.uid) job.hidP = record({ clerkId: req.uid, jobId: id, kind: "file", template, format, status: "working" });
  run(job, t, f, fullNotes, pics, themeFor(template), template)
    .catch(e => {
      log("error", "job failed", { requestId: req.id, error: String(e?.message || e) }); // real detail stays in the server log
      job.status = "error"; job.created = Date.now();
      job.error = e?.friendly ? e.message : "Something went wrong while creating your file. Please try again.";
      if (refundable(e)) dailyRefund(job.quota.key, job.quota.pool); // only when the fault was ours
      finish(job.hidP, { status: "error" });
    })
    .finally(() => { delete job.pending; });
  res.json({ id });
}));

app.post("/api/clean-signature", limit("clean", { windowMs: 60_000, max: 10 }), perIp("clean-ip", 20), needUser, files, checkFiles(OK), async (req, res) => {
  const sig = req.files?.sig?.[0];
  if (!sig) return res.status(400).json({ error: "Please choose a signature picture (PNG or JPG, up to 8 MB)." });
  if (!dailyOk(DAILY_JOB_CAP, req.uid, DAILY_USER_CAP)) return res.status(429).json({ error: "We’ve reached today’s limit. Please try again tomorrow." });
  audit(req, "signature.clean");
  try { res.type("png").send(await cleanSignature(sig.buffer)); }
  catch (e) { res.status(400).json({ error: e.friendly ? e.message : "We couldn’t read that picture." }); }
});

const POSITIONS = new Set(["bottom-right", "bottom-left", "bottom-center", "middle-right", "middle-left", "top-right"]);
app.post("/api/sign", limit("sign", { windowMs: 60_000, max: 20 }), perIp("sign-ip", 30), needUser, files, checkFiles(OK), total(30), guarded(async (req, res) => {
  const docs = req.files?.doc || [];
  let sig = req.files?.sig?.[0];
  if (!sig && req.body.useSavedSignature === "1") sig = await savedSignature(req.uid).catch(() => null) || undefined;
  if (!docs.length || !sig) return res.status(400).json({ error: "Please add your documents (PDF, PNG or JPG, up to 10 files) and your signature (PNG or JPG), each up to 8 MB." });
  if (heldBytes() + bytesOf(req) > MAX_BUFFERED_BYTES) return res.status(503).json({ error: BUSY });
  // Options are checked against fixed lists, so anything unexpected falls back to the default instead of reaching the PDF code.
  const rawPage = String(req.body.page || "last"), rawPos = String(req.body.position || ""), rawSize = String(req.body.size || "");
  const page = /^(first|last|all|\d{1,4})$/.test(rawPage) ? rawPage : "last";
  const position = POSITIONS.has(rawPos) ? rawPos : "bottom-right";
  const size = own(SIZE, rawSize) ? rawSize : "medium";
  const signed = [];
  for (const [i, d] of docs.entries()) {
    try { signed.push({ name: `${String(i + 1).padStart(2, "0")}-signed-${baseName(d.originalname)}.pdf`, buf: await signPdf(d, sig, page, position, size) }); }
    catch (e) { return res.status(400).json({ error: e?.friendly ? e.message : docs.length > 1 ? `We couldn’t read document ${i + 1} (${baseName(d.originalname)}). Make sure it isn’t password-protected, then try again.` : "We couldn’t read that file. Make sure the PDF isn’t password-protected." }); }
  }
  const many = signed.length > 1, id = crypto.randomUUID(), title = many ? "Signed documents" : "Signed document";
  audit(req, "signature.sign", { page, position, files: signed.length });
  const out = { buffer: many ? zip(signed) : signed[0].buf, mime: many ? "application/zip" : "application/pdf", ext: many ? "zip" : "pdf", title, count: signed.length };
  jobs.set(id, { status: "done", created: Date.now(), owner: req.who, ...out });
  keepOutput(req.uid, { ...out, kind: "sign" }).catch(e => log("error", "keeping signed output failed", { error: String(e.message) }));
  record({ clerkId: req.uid, kind: "sign", status: "done", title });
  res.json({ id });
}));

// Polled every 1.5 seconds while a file is being written (about 40 requests a minute), so it has its own allowance, large enough for several people on one network.
app.get("/api/jobs/:id", limit("poll", { windowMs: 60_000, max: 300 }), async (req, res) => {
  const j = jobs.get(req.params.id);
  if (!j || j.owner !== req.who) {
    // A signed-in user's job that a restart cut off is named as such. Anyone else gets the general message (free tries are not recorded).
    if (req.uid && await interruptedJob(req.params.id, req.uid)) return res.status(404).json({ error: INTERRUPTED, status: "interrupted" });
    return res.status(404).json({ error: "That job is no longer available (the site may have restarted while it was working). Please start again; if you are signed in, check My library first, because finished files are saved there." });
  }
  res.json({ status: j.status, step: j.step, error: j.error, title: j.title, ext: j.ext, mime: j.mime, note: j.note, count: j.count, preview: !!j.doc }); // mime lets the Share button label the file correctly
});

// Preview: the finished content as plain data (only known block types, text only). The page draws it itself,
// so the browser never has to open a Word or Excel file just to show it.
app.get("/api/jobs/:id/preview", limit("read", { windowMs: 60_000, max: 120 }), (req, res) => {
  const j = jobs.get(req.params.id);
  if (!j?.doc || j.owner !== req.who) return res.status(404).json({ error: "That preview has expired. Please start again." });
  const d = cleanDoc(j.doc);
  res.set("Cache-Control", "no-store").json({ title: d.title, ext: j.ext, blocks: d.blocks, letter: !!j.letter });
});

// Edit: the page sends back the corrected text and the file is rebuilt, so the download (and the saved library copy) match what the user fixed.
app.put("/api/jobs/:id/doc", limit("edit", { windowMs: 60_000, max: 30 }), express.json({ limit: "3mb" }), async (req, res) => {
  const j = jobs.get(req.params.id);
  if (!j?.doc || j.owner !== req.who || j.status !== "done") return res.status(404).json({ error: "That file has expired. Please start again." });
  const doc = cleanDoc(req.body);
  j.verifyNote = undefined; // the client has read and corrected the text
  if (!doc.blocks.length) return res.status(400).json({ error: "There is nothing to save. Add some text first." });
  try { await render(j, doc); }
  catch (e) { log("error", "edit failed", { requestId: req.id, error: String(e?.message || e) }); return res.status(500).json({ error: "We couldn’t save your changes. Please try again." }); }
  j.created = Date.now(); // editing keeps the file available for another 15 minutes
  if (j.keep) j.libP = (j.libP || Promise.resolve(null)).then(old => replaceOutput(j.owner, old, { buffer: j.buffer, title: j.title, ext: j.ext, mime: j.mime, count: j.count, kind: "file" }))
    .catch(e => { log("error", "replacing saved output failed", { error: String(e.message) }); return null; });
  audit(req, "job.edit");
  res.json({ ok: true, title: j.title, ext: j.ext, note: j.note });
});

app.get("/api/jobs/:id/download", limit("read", { windowMs: 60_000, max: 120 }), (req, res) => {
  const j = jobs.get(req.params.id);
  if (!j?.buffer || j.owner !== req.who) return res.status(404).send("Not ready");
  res.set({ "Content-Type": j.mime, "Content-Disposition": `attachment; filename="document.${j.ext}"` });
  res.send(j.buffer);
});

mountLibrary(app, { needUser, limit, upload: { fields: (...a) => [uploadGate, upload.fields(...a)] }, checkFiles, OK, templates: Object.keys(TEMPLATES), formats: Object.keys(FORMATS) });
app.use(errorHandler);
const server = app.listen(process.env.PORT || 3000, () => console.log("Running on http://localhost:" + (process.env.PORT || 3000)));
server.keepAliveTimeout = 120_000; server.headersTimeout = 125_000; // longer than the hosting proxy keeps idle connections open, so requests are never cut off mid-way (random 502 errors)
// On a deploy or restart the platform sends SIGTERM. Stop taking new connections, let open responses finish, close the database, then exit.
// (A file still being written is lost at that point; the page tells the customer to start again, and signed-in files are already in the library.)
let stopping = false;
const shutdown = signal => {
  if (stopping) return; stopping = true;
  log("info", "shutting down", { signal });
  server.close(() => closeDb().finally(() => process.exit(0)));
  server.closeIdleConnections();
  setTimeout(() => process.exit(0), 15_000).unref(); // never hang a deploy
};
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));