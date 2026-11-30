// Security layer for Doc Helper, ported from the TrueNorth patterns:
// strict CSP + headers (HSTS always), origin (CSRF) check backed by Fetch Metadata,
// rightmost-X-Forwarded-For client IP, sliding-window rate limits per user and per IP,
// structured audit logs, generic error responses, byte-sniffed uploads.
import crypto from "node:crypto";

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
  });
  if (req.path.startsWith("/api/")) res.set("Cache-Control", "no-store"); // signatures and documents must never be cached
  next();
}

// State-changing requests must come from our own origin (or carry no Origin header).
// Fetch Metadata is a second, browser-enforced signal: a request the browser itself labels cross-site is never ours.
export function csrf(req, res, next) {
  if (!["POST", "PUT", "PATCH", "DELETE"].includes(req.method)) return next();
  if (req.headers["sec-fetch-site"] === "cross-site") return res.status(403).json({ error: "Invalid request origin" });
  const origin = req.headers.origin;
  if (!origin) return next();
  try {
    const host = new URL(origin).host, app = process.env.APP_URL ? new URL(process.env.APP_URL).host : null;
    if (host === req.headers.host || host === app) return next();
  } catch { /* malformed origin falls through to rejection */ }
  res.status(403).json({ error: "Invalid request origin" });
}

// Fixed-window limiter. Signed-in requests are counted per user unless `byIp` is set; byIp adds a
// second, per-address cap so one account cannot be multiplied across many sign-ups from one network.
const hits = new Map();
export const limit = (name, { windowMs, max, byIp = false }) => (req, res, next) => {
  const now = Date.now(), key = name + ":" + (!byIp && req.uid ? req.uid : clientIp(req));
  if (hits.size > 5000) for (const [k, e] of hits) if (e.resetAt <= now) hits.delete(k);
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
// Same check without spending anything, used to turn visitors away before their upload is read.
export function dailyLeft(max, uid, userMax = 30, pool = "main") {
  const p = pools.get(pool);
  return !p || p.day !== today() || (p.used < max && (p.per.get(uid) || 0) < userMax);
}
// Stable, anonymous owner id for visitors who are not signed in (salted hash of the network address).
export const anonId = req => "anon:" + crypto.createHmac("sha256", SALT).update(clientIp(req)).digest("hex").slice(0, 24);

// Trust the file’s real bytes, not the type the browser claims.
export function sniff(b) {
  if (b.length < 12) return null;
  const s = (a, z) => b.subarray(a, z).toString("latin1");
  if (s(0, 4) === "%PDF") return "application/pdf";
  if (b[0] === 0x89 && s(1, 4) === "PNG") return "image/png";
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (s(0, 4) === "RIFF" && s(8, 12) === "WEBP") return "image/webp";
  return null;
}
export const checkFiles = allowed => (req, res, next) => {
  for (const [field, arr] of Object.entries(req.files || {}))
    for (const f of arr) {
      f.mimetype = sniff(f.buffer);
      if (!f.mimetype || !allowed[field]?.test(f.mimetype)) return res.status(400).json({ error: "That file type isn’t supported. Use PDF, PNG, JPG or WebP." });
    }
  next();
};

export const log = (level, msg, meta = {}) => console.log(JSON.stringify({ t: new Date().toISOString(), level, msg, ...meta }));
if (!TRUST_PROXY) log("warn", "TRUST_PROXY is off: rate limits use the connection address. Set TRUST_PROXY=true only behind a proxy that overwrites X-Forwarded-For.");
// Audit entries never contain document or signature content, and the IP is stored only as a salted hash.
export const audit = (req, action, meta) =>
  log("info", "audit", { type: "audit", action, requestId: req.id, ip: crypto.createHmac("sha256", SALT).update(clientIp(req)).digest("hex").slice(0, 12), meta });

export function errorHandler(err, req, res, _next) {
  const code = String(err?.code || ""), upload = code.startsWith("LIMIT_");
  if (!upload) log("error", "unhandled", { requestId: req.id, error: String(err?.message || err) });
  if (err?.type === "entity.parse.failed" || err?.type === "entity.too.large") return res.status(400).json({ error: "That request couldn’t be read." });
  const msg = code === "LIMIT_UNEXPECTED_FILE" ? "Too many files. Use up to 10 at a time."
    : code === "LIMIT_FILE_SIZE" ? "One of those files is over 8 MB. Use files under 8 MB each."
    : upload ? "Those files couldn’t be accepted. Use up to 10 files under 8 MB each." : "An unexpected error occurred";
  res.status(upload ? 400 : 500).json({ error: msg });
}