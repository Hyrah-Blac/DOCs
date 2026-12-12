// The one place that talks to Gemini. It knows nothing about documents: it takes a prompt and returns the model's text.
//
// What it does for the quality of results:
//  - Rules go in the system instruction (Google's recommended place), the client's material in the user turn.
//  - Temperature is sent only to models that benefit from it. For Gemini 3 and later Google "strongly recommends keeping the temperature
//    at its default of 1.0" and warns that lowering it "may lead to looping or degraded performance". Older models still get the task's own value.
//  - The answer's structure is enforced by a schema when the API accepts one. Google's request fields for this have changed over time,
//    so three shapes are tried, newest first, and the first one the API accepts is remembered per model. A refusal never reaches the client.
//  - Failures are logged with Google's own explanation (never the client's content), so a rejected request can be diagnosed from the logs.
//  - A cut-off, blocked or recited answer is turned into a message that says what to do, and is never made into a file.
import { serviceError, userError } from "./errors.js";

const DEFAULT_BASE = "https://generativelanguage.googleapis.com/v1beta";
const SHAPES = ["format", "legacy", "mime"]; // newest documented request shape first; "mime" is plain JSON mode with no schema
const FIELD_ERROR = /unknown name|invalid json payload|cannot find field|unrecognized|response_?format|response_?json_?schema|response_?schema|response_?mime|\bschema\b|generation_?config/i;
const sleepFor = ms => new Promise(r => setTimeout(r, ms));

export const majorVersion = model => { const m = /^(?:models\/)?gemini-(\d+)/i.exec(String(model || "")); return m ? Number(m[1]) : 0; };
// mode: "auto" (default: task temperatures for Gemini 2.x, the model's default for 3 and later), "task" (always send), "off" (never send).
// Model names that carry no version number (such as an "-latest" alias) count as older, so set GEMINI_TEMPERATURE=off if an alias points at Gemini 3 or later.
export const sendsTemperature = (model, mode = "auto") => mode === "off" ? false : mode === "task" ? true : majorVersion(model) < 3;

function shapeFields(shape, json, schema) {
  if (!json) return {};
  if (shape === "format" && schema) return { responseFormat: { text: { mimeType: "APPLICATION_JSON", schema } } };
  if (shape === "legacy" && schema) return { responseMimeType: "application/json", responseJsonSchema: schema };
  return { responseMimeType: "application/json" };
}

export function createAi({
  key, models, maxOut = 32768, base = DEFAULT_BASE, fetchImpl = globalThis.fetch, log = () => {}, sleep = sleepFor,
  temperatureMode = "auto", structured = true, timeoutMs = 180_000,
} = {}) {
  const shapeOf = new Map(); // model -> index in SHAPES that the API accepted
  const startShape = structured ? 0 : SHAPES.length - 1;

  async function send(model, body) {
    const r = await fetchImpl(`${base}/models/${encodeURIComponent(model)}:generateContent`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": key },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (r.ok) return { ok: true, status: r.status, data: await r.json() };
    let message = "";
    try { message = String((await r.json())?.error?.message || ""); } catch { /* the body was not JSON */ }
    return { ok: false, status: r.status, message, retryAfter: Number(r.headers?.get?.("retry-after")) || 0 };
  }

  function bodyFor(model, { system, parts, json, schema, temp }, shape) {
    return {
      ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}),
      contents: [{ role: "user", parts }],
      generationConfig: {
        maxOutputTokens: maxOut,
        ...shapeFields(shape, json, schema),
        ...(temp != null && sendsTemperature(model, temperatureMode) ? { temperature: temp } : {}),
      },
    };
  }

  async function withModel(model, req) {
    let last;
    let shapeIdx = Math.max(shapeOf.get(model) ?? startShape, startShape);
    for (let attempt = 0; attempt < 3; attempt++) { // brief overloads and timeouts are retried before the client ever sees an error
      if (attempt) await sleep(Math.min(Math.max((last?.retryAfter || 0) * 1000, attempt * 2500), 20_000));
      const t0 = Date.now();
      let res;
      for (;;) {
        try { res = await send(model, bodyFor(model, req, SHAPES[shapeIdx])); }
        catch (e) { // a timeout and a failed connection are different problems, and the message should say which
          log("warn", "AI request did not complete", { model, error: e?.name || "error" });
          last = serviceError(e?.name === "TimeoutError" || e?.name === "AbortError" ? "The AI service took too long to answer. Please try again." : "We couldn’t reach the AI service just now. Please try again in a moment.");
          res = null; break;
        }
        const wantsSchema = req.json && req.schema;
        if (!res.ok && res.status === 400 && wantsSchema && shapeIdx < SHAPES.length - 1 && FIELD_ERROR.test(res.message)) {
          log("warn", "AI request shape refused; trying a simpler one", { model, shape: SHAPES[shapeIdx], detail: res.message.slice(0, 300) });
          shapeIdx++; continue; // no waiting and no attempt used: this is not a failure of the service
        }
        break;
      }
      if (!res) continue;
      if (!res.ok) {
        log("warn", "AI request failed", { model, status: res.status, detail: res.message.slice(0, 300) });
        if (res.status === 404) throw Object.assign(serviceError("The AI service is unavailable right now. Please try again later."), { nextModel: true });
        if (res.status === 429) { last = Object.assign(serviceError("We’re busy right now. Please try again in a minute."), { retryAfter: res.retryAfter }); continue; }
        if (res.status >= 500) { last = serviceError(`The AI service is having a problem (${res.status}). Please try again shortly.`); continue; }
        throw serviceError(`The AI service returned an error (${res.status}).`);
      }
      if (req.json && req.schema && shapeIdx > (shapeOf.get(model) ?? startShape)) { shapeOf.set(model, shapeIdx); log("warn", "AI request shape changed for this model", { model, shape: SHAPES[shapeIdx] }); }
      const d = res.data, cand = d?.candidates?.[0], finish = cand?.finishReason;
      log("info", "AI call", { model, ms: Date.now() - t0, finish, promptTokens: d?.usageMetadata?.promptTokenCount, outputTokens: d?.usageMetadata?.candidatesTokenCount, thoughtTokens: d?.usageMetadata?.thoughtsTokenCount });
      if (d?.promptFeedback?.blockReason) throw userError("The AI couldn’t process that content. Please check the files and try again.");
      const text = (cand?.content?.parts || []).filter(p => !p.thought).map(p => p.text || "").join("");
      if (finish === "MAX_TOKENS") throw userError("This is too long to turn into one document in one go. Please split it into smaller parts and try again."); // a cut-off answer is never turned into a file
      if (finish === "RECITATION") throw userError("The AI wouldn’t copy that text out, which can happen with published material. Try fewer pages, or ask for a summary instead.");
      if (/^(SAFETY|PROHIBITED_CONTENT|BLOCKLIST|SPII|IMAGE_SAFETY)$/.test(String(finish))) throw userError("The AI couldn’t process that content. Please check the files and try again.");
      if (!text) throw userError("The AI couldn’t read those files. Try clearer pictures or fewer pages.");
      return text;
    }
    throw Object.assign(last, { nextModel: true });
  }

  // req: { system?, parts, json = true, schema?, temp?, prefer? }. prefer = a task-specific model tried first; the normal models stay as the fallback.
  async function generate({ prefer, json = true, ...req }) {
    let last;
    for (const m of [prefer, ...models].filter((x, i, a) => x && a.indexOf(x) === i)) {
      try { return await withModel(m, { json, ...req }); }
      catch (e) { last = e; if (!e.nextModel) throw e; log("warn", "AI model failed, trying the next one", { model: m }); }
    }
    throw last;
  }
  return { generate, shapeOf };
}