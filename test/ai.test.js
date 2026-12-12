import { test } from "node:test";
import assert from "node:assert/strict";
import { createAi, majorVersion, sendsTemperature } from "../ai.js";

const reply = (text, extra = {}) => ({ candidates: [{ content: { parts: [{ text }] }, finishReason: "STOP", ...extra }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 } });
const ok = body => ({ ok: true, status: 200, json: async () => body, headers: { get: () => null } });
const bad = (status, message = "", retryAfter) => ({ ok: false, status, json: async () => ({ error: { message } }), headers: { get: n => (n === "retry-after" ? retryAfter ?? null : null) } });

// A fake fetch that answers from a script and remembers every request.
function make(script, opts = {}) {
  const calls = [], logs = [];
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, body, headers: init.headers });
    const next = script.length > 1 ? script.shift() : script[0];
    return typeof next === "function" ? next(url, body) : next;
  };
  const ai = createAi({ key: "k", models: ["gemini-2.5-flash"], fetchImpl, sleep: async () => {}, log: (l, m, x) => logs.push({ l, m, ...x }), ...opts });
  return { ai, calls, logs };
}
const parts = [{ text: "hello" }];

test("the model family decides whether a temperature is sent", () => {
  assert.equal(majorVersion("gemini-2.5-flash"), 2);
  assert.equal(majorVersion("gemini-3.8-flash"), 3);
  assert.equal(majorVersion("models/gemini-3.1-pro-preview"), 3);
  assert.equal(majorVersion("gemini-flash-latest"), 0);
  assert.equal(sendsTemperature("gemini-2.5-flash"), true);
  assert.equal(sendsTemperature("gemini-3.8-flash"), false, "Google: keep Gemini 3 at its default of 1.0");
  assert.equal(sendsTemperature("gemini-3.8-flash", "task"), true);
  assert.equal(sendsTemperature("gemini-2.5-flash", "off"), false);
});

test("a request carries the system instruction, the user turn, the key and the task's temperature", async () => {
  const { ai, calls } = make([ok(reply("{}"))]);
  assert.equal(await ai.generate({ system: "RULES", parts, temp: 0.3 }), "{}");
  const c = calls[0];
  assert.match(c.url, /\/models\/gemini-2\.5-flash:generateContent$/);
  assert.equal(c.headers["x-goog-api-key"], "k");
  assert.deepEqual(c.body.systemInstruction, { parts: [{ text: "RULES" }] });
  assert.deepEqual(c.body.contents, [{ role: "user", parts }]);
  assert.equal(c.body.generationConfig.temperature, 0.3);
  assert.equal(c.body.generationConfig.maxOutputTokens, 32768);
});

test("Gemini 3 is not sent a temperature, and no system instruction is sent when there is none", async () => {
  const { ai, calls } = make([ok(reply("{}"))], { models: ["gemini-3.8-flash"] });
  await ai.generate({ parts, temp: 0 });
  assert.equal("temperature" in calls[0].body.generationConfig, false);
  assert.equal("systemInstruction" in calls[0].body, false);
});

test("a task model is tried first, and the normal models follow when it is gone", async () => {
  const { ai, calls } = make([bad(404, "model not found"), ok(reply("done"))], { models: ["gemini-2.5-flash"] });
  assert.equal(await ai.generate({ parts, prefer: "gemini-2.5-pro" }), "done");
  assert.deepEqual(calls.map(c => c.url.match(/models\/([^:]+):/)[1]), ["gemini-2.5-pro", "gemini-2.5-flash"]);
});

const schema = { type: "object", properties: { a: { type: "string" } } };

test("the structured-output shape steps down when the API refuses a field, and is remembered", async () => {
  const { ai, calls, logs } = make([
    bad(400, 'Invalid JSON payload received. Unknown name "responseFormat" at \'generation_config\': Cannot find field.'),
    bad(400, 'Invalid JSON payload received. Unknown name "responseJsonSchema": Cannot find field.'),
    ok(reply('{"a":"x"}')),
  ]);
  assert.equal(await ai.generate({ parts, schema }), '{"a":"x"}');
  const [first, second, third] = calls.map(c => c.body.generationConfig);
  assert.ok(first.responseFormat?.text?.schema && !first.responseMimeType);
  assert.ok(second.responseJsonSchema && second.responseMimeType === "application/json");
  assert.deepEqual(Object.keys(third).filter(k => k.startsWith("response")), ["responseMimeType"]);
  assert.ok(logs.some(l => l.m === "AI request shape changed for this model" && l.shape === "mime"));
  // the next request starts where the last one succeeded: one call, no retries of the refused shapes
  calls.length = 0;
  await ai.generate({ parts, schema });
  assert.equal(calls.length, 1);
  assert.equal("responseFormat" in calls[0].body.generationConfig, false);
});

test("a 400 about the client's content does not walk down the shapes, and is logged with Google's reason", async () => {
  const { ai, calls, logs } = make([bad(400, "Unable to process input image.")]);
  await assert.rejects(ai.generate({ parts, schema }), e => e.serviceFault && /error \(400\)/.test(e.message));
  assert.equal(calls.length, 1);
  assert.ok(logs.some(l => l.m === "AI request failed" && l.status === 400 && /input image/.test(l.detail)));
});

test("structured output can be switched off, and a call with no schema asks for plain JSON only", async () => {
  const off = make([ok(reply("{}"))], { structured: false });
  await off.ai.generate({ parts, schema });
  assert.deepEqual(Object.keys(off.calls[0].body.generationConfig).filter(k => k.startsWith("response")), ["responseMimeType"]);
  const plain = make([ok(reply("{}"))]);
  await plain.ai.generate({ parts });
  assert.deepEqual(Object.keys(plain.calls[0].body.generationConfig).filter(k => k.startsWith("response")), ["responseMimeType"]);
});

test("busy and failing services are retried, then reported in words the client can use", async () => {
  const flaky = make([bad(429, "quota"), bad(503), ok(reply("ok"))]);
  assert.equal(await flaky.ai.generate({ parts }), "ok");
  assert.equal(flaky.calls.length, 3);
  const down = make([bad(500)]);
  await assert.rejects(down.ai.generate({ parts }), e => e.friendly && e.serviceFault && e.nextModel && /problem \(500\)/.test(e.message));
  const busy = make([bad(429)]);
  await assert.rejects(busy.ai.generate({ parts }), e => /busy/.test(e.message));
});

test("an answer that was cut off, blocked or recited is never returned as if it were complete", async () => {
  const cases = [
    [reply('{"title":', { finishReason: "MAX_TOKENS" }), /too long/],
    [reply("x", { finishReason: "RECITATION" }), /wouldn’t copy/],
    [reply("x", { finishReason: "SAFETY" }), /couldn’t process that content/],
    [{ promptFeedback: { blockReason: "OTHER" }, candidates: [] }, /couldn’t process that content/],
    [{ candidates: [{ content: { parts: [] }, finishReason: "STOP" }] }, /couldn’t read those files/],
  ];
  for (const [body, message] of cases) {
    const { ai } = make([ok(body)]);
    await assert.rejects(ai.generate({ parts }), e => e.friendly && !e.serviceFault && message.test(e.message));
  }
});

test("thinking summaries are never mixed into the answer", async () => {
  const body = { candidates: [{ content: { parts: [{ text: "reasoning", thought: true }, { text: '{"a":' }, { text: '"b"}' }] }, finishReason: "STOP" }] };
  const { ai } = make([ok(body)]);
  assert.equal(await ai.generate({ parts }), '{"a":"b"}');
});

test("a failed connection and a timeout are told apart", async () => {
  const mk = name => createAi({ key: "k", models: ["m"], sleep: async () => {}, fetchImpl: async () => { throw Object.assign(new Error("x"), { name }); } });
  await assert.rejects(mk("TimeoutError").generate({ parts }), e => /took too long/.test(e.message));
  await assert.rejects(mk("TypeError").generate({ parts }), e => /couldn’t reach/.test(e.message));
});