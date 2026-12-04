// Protections against requests that try to use up the server's memory or CPU.
// None of them change what a normal client sees: they only turn away work that would not fit.
import sharp from "sharp";

// Pictures are decoded in full when they are cleaned or placed in a PDF, and a small PNG can describe a gigantic image
// (a few hundred kilobytes can expand to gigabytes). The size is read from the file's header first, and anything over this is refused.
export const MAX_PIXELS = 40_000_000; // 40 megapixels: larger than any phone photo that fits in the 8 MB upload limit
export const TOO_BIG_IMAGE = "That picture is too large to process (over 40 megapixels). Use a smaller picture or a lower camera resolution.";
sharp.cache(false);      // do not keep decoded pictures in memory between requests
sharp.concurrency(2);    // at most two image workers at a time

// Throws `error` (made by the caller, so it carries the caller's friendly flag) when the picture is too large or unreadable.
export async function assertSafeImage(buf, tooBig) {
  let m;
  try { m = await sharp(buf, { limitInputPixels: MAX_PIXELS }).metadata(); }
  catch (e) { throw /pixel limit/i.test(String(e?.message)) ? tooBig : e; } // sharp's own limit trips first on very large pictures: same clear message
  if (!m.width || !m.height || m.width * m.height > MAX_PIXELS) throw tooBig;
  return m;
}

// Upload gate. Runs BEFORE the upload is read into memory. A request is allowed in only if the bytes it announces fit in the
// memory budget together with everything already held and everything still arriving, and one network address may only have a
// few uploads arriving at once. Without this, many parallel maximum-size uploads could exhaust memory before any other check runs.
export function makeUploadGate({ held, budget, perIp = 3, maxRequest, busy }) {
  let arriving = 0; const byIp = new Map();
  return (req, res, next) => {
    const announced = Number(req.headers["content-length"]);
    const size = Number.isFinite(announced) && announced > 0 ? announced : maxRequest; // no length announced: assume the largest allowed
    if (size > maxRequest) return res.status(413).json({ error: "That upload is too large. Use up to 10 files of 8 MB each." });
    const ip = req.ipKey || "unknown", n = byIp.get(ip) || 0;
    if (n >= perIp) return res.status(429).json({ error: "Please wait for your current files to finish uploading, then try again." });
    if (held() + arriving + size > budget) return res.status(503).json({ error: busy });
    arriving += size; byIp.set(ip, n + 1);
    let released = false;
    const release = () => {
      if (released) return; released = true; arriving -= size;
      const left = (byIp.get(ip) || 1) - 1; if (left > 0) byIp.set(ip, left); else byIp.delete(ip);
    };
    res.on("close", release); // fires when the response ends or the client disconnects mid-upload
    next();
  };
}

// Runs heavy work (reading Word and Excel files) with at most `max` jobs at once; extra callers wait, up to `queue` of them.
export function makeLimiter(max, queue, tooBusy) {
  let running = 0; const waiting = [];
  return async fn => {
    if (running >= max) {
      if (waiting.length >= queue) throw tooBusy;
      await new Promise(resolve => waiting.push(resolve));
    } else running++;
    try { return await fn(); }
    finally { const next = waiting.shift(); if (next) next(); else running--; } // the slot passes straight to the next waiter
  };
}