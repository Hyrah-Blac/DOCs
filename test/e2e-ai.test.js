// A whole job through the real server process, with a mock Gemini standing in for Google: what the server sends, how it recovers when
// the API refuses a request shape, and what the client gets back (the file, the preview and the "please check" note).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { zipEntries, zipRead } from "../security.js";
import { todayText } from "../prompts.js";

const PORT = 4500 + Math.floor(Math.random() * 400);
const BASE = `http://127.0.0.1:${PORT}`;
const sleep = ms => new Promise(r => setTimeout(r, ms));
let child, mock, mockPort, cookie = "";
const requests = []; // what the server sent to "Google"
let answers = [];    // what the mock says next: a function (body) => { status, body }

before(async () => {
  mock = http.createServer((req, res) => {
    let raw = "";
    req.on("data", c => (raw += c));
    req.on("end", () => {
      const body = JSON.parse(raw || "{}");
      requests.push({ url: req.url, body, key: req.headers["x-goog-api-key"] });
      const next = answers.length > 1 ? answers.shift() : answers[0];
      const { status = 200, body: out } = next(body);
      res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(out));
    });
  });
  await new Promise(r => mock.listen(0, "127.0.0.1", r));
  mockPort = mock.address().port;
  child = spawn(process.execPath, [fileURLToPath(new URL("../server.js", import.meta.url))], {
    env: { ...process.env, PORT: String(PORT), GEMINI_API_KEY: "test-key", GEMINI_API_BASE: `http://127.0.0.1:${mockPort}/v1beta`,
      CLERK_PUBLISHABLE_KEY: "pk_test_Y2xlcmsuZXhhbXBsZS5jb20k", CLERK_SECRET_KEY: "sk_test_x", ANON_DAILY_PER_IP: "10", NODE_ENV: "development" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", () => {}); child.stderr.on("data", () => {});
  for (let i = 0; i < 100; i++) { try { if ((await fetch(BASE + "/robots.txt")).ok) return; } catch {} await sleep(200); }
  throw new Error("server did not start");
});
after(() => { child && child.kill("SIGTERM"); mock && mock.close(); });

const answer = (...docs) => docs.map(d => () => ({ body: { candidates: [{ content: { parts: [{ text: typeof d === "string" ? d : JSON.stringify(d) }] }, finishReason: "STOP" }] } }));
const refuse = message => () => ({ status: 400, body: { error: { code: 400, message, status: "INVALID_ARGUMENT" } } });
const origin = { Origin: BASE };

async function submit(fields, file) {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.append(k, v);
  if (file) fd.append("image", new Blob([file.text], { type: "text/plain" }), file.name);
  const r = await fetch(BASE + "/api/jobs", { method: "POST", headers: { ...origin, Cookie: cookie }, body: fd });
  const m = (r.headers.get("set-cookie") || "").match(/dh_v=([^;]+)/); if (m) cookie = `dh_v=${m[1]}`;
  assert.equal(r.status, 200, await r.clone().text());
  return (await r.json()).id;
}
async function finish(id) {
  for (let i = 0; i < 100; i++) {
    const j = await (await fetch(`${BASE}/api/jobs/${id}`, { headers: { Cookie: cookie } })).json();
    if (j.status !== "working") return j;
    await sleep(200);
  }
  throw new Error("job did not finish");
}

test("a letter job: rules in the system instruction, today's date supplied, a refused request shape recovered from, and a real Word file made", async () => {
  requests.length = 0;
  answers = [
    refuse('Invalid JSON payload received. Unknown name "responseFormat" at \'generation_config\': Cannot find field.'),
    ...answer({ title: "Rent query", blocks: [
      { type: "paragraph", text: "Jane Doe\nNairobi" }, { type: "paragraph", text: todayText().replace(/ \(.*\)$/, "") },
      { type: "paragraph", text: "Dear Sir or Madam," }, { type: "paragraph", text: "I am writing about the rent for my flat." },
      { type: "paragraph", text: "Yours faithfully,\nJane Doe" },
    ] }),
  ];
  const id = await submit({ template: "letter", format: "docx", notes: "Letter to my landlord about my rent. I am Jane Doe, Nairobi." });
  const j = await finish(id);
  assert.equal(j.status, "done", j.error);
  assert.equal(j.ext, "docx");
  assert.equal(j.note, undefined, "nothing to warn about: the date came from us and is a grounded figure");

  assert.equal(requests.length, 2, "one refused attempt, one accepted");
  const [refused, accepted] = requests;
  assert.ok(refused.body.generationConfig.responseFormat, "the newest documented shape is tried first");
  assert.ok(accepted.body.generationConfig.responseJsonSchema && !accepted.body.generationConfig.responseFormat, "then the next one");
  assert.equal(accepted.key, "test-key");
  assert.match(accepted.url, /\/v1beta\/models\/gemini-2\.5-flash:generateContent$/);
  assert.match(accepted.body.systemInstruction.parts[0].text, /^You are an experienced document specialist[^]*TASK RULES[^]*Write a polished, formal letter/);
  assert.equal(accepted.body.generationConfig.temperature, 0.4, "Gemini 2.x still gets the task's temperature");
  const lastPart = accepted.body.contents[0].parts.at(-1).text;
  assert.ok(lastPart.includes("TODAY: " + todayText()), "the letter is told the real date");
  assert.ok(lastPart.includes("Letter to my landlord about my rent"), "and the client's notes follow it");

  const preview = await (await fetch(`${BASE}/api/jobs/${id}/preview`, { headers: { Cookie: cookie } })).json();
  assert.equal(preview.letter, true);
  assert.equal(preview.blocks[2].text, "Dear Sir or Madam,");

  const file = Buffer.from(await (await fetch(`${BASE}/api/jobs/${id}/download`, { headers: { Cookie: cookie } })).arrayBuffer());
  const entry = zipEntries(file).find(e => e.name === "word/document.xml");
  const xml = (await zipRead(file, entry)).toString("utf8");
  assert.match(xml, /Dear Sir or Madam/);
  assert.match(xml, /Yours faithfully/);
});

test("the structured shape the API accepted is remembered, so the next job does not retry the refused one", async () => {
  requests.length = 0;
  answers = answer({ title: "Summary", blocks: [{ type: "paragraph", text: "The order is for 4200 crates." }] });
  const id = await submit({ template: "summary", format: "docx", notes: "" }, { name: "order.txt", text: "The order is for 4200 crates.\n" });
  const j = await finish(id);
  assert.equal(j.status, "done", j.error);
  assert.equal(requests.length, 1);
  assert.ok(requests[0].body.generationConfig.responseJsonSchema && !requests[0].body.generationConfig.responseFormat);
  const parts = requests[0].body.contents[0].parts;
  assert.match(parts[0].text, /The attached file is a text file[^]*The order is for 4200 crates/, "the file comes first");
  assert.match(parts.at(-1).text, /Return only the JSON\.$/, "the instruction comes last");
});

test("a figure that cannot be matched to the client's files is pointed out on the done screen, and the client can still download", async () => {
  requests.length = 0;
  answers = answer({ title: "Summary", blocks: [{ type: "paragraph", text: "The order is for 4500 crates." }] }); // the draft and the review both keep 4500
  const id = await submit({ template: "summary", format: "docx", notes: "" }, { name: "order.txt", text: "The order is for 4200 crates.\n" });
  const j = await finish(id);
  assert.equal(j.status, "done", j.error);
  assert.equal(requests.length, 2, "draft, then a review that was told which figure to check");
  assert.match(requests[1].body.contents[0].parts.at(-1).text, /not found in the source[^]*4500/);
  assert.match(j.note, /Worth a quick check: we couldn’t find this figure in your files \(4500\)/);
  const dl = await fetch(`${BASE}/api/jobs/${id}/download`, { headers: { Cookie: cookie } });
  assert.equal(dl.status, 200);
});