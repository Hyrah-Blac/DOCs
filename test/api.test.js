// End-to-end checks against a real server process. Gemini is not reachable from the test, so every job here
// fails on the AI step: that is what makes the refund check meaningful.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const PORT = 3900 + Math.floor(Math.random() * 500);
const BASE = `http://127.0.0.1:${PORT}`;
let child, cookie = "";
const sleep = ms => new Promise(r => setTimeout(r, ms));

before(async () => {
  child = spawn(process.execPath, [fileURLToPath(new URL("../server.js", import.meta.url))], {
    env: { ...process.env, PORT: String(PORT), GEMINI_API_KEY: "test-key", CLERK_PUBLISHABLE_KEY: "pk_test_Y2xlcmsuZXhhbXBsZS5jb20k",
      CLERK_SECRET_KEY: "sk_test_x", ANON_DAILY_PER_IP: "2", NODE_ENV: "development" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", () => {}); child.stderr.on("data", () => {});
  for (let i = 0; i < 100; i++) { try { if ((await fetch(BASE + "/robots.txt")).ok) return; } catch {} await sleep(200); }
  throw new Error("server did not start");
});
after(() => child && child.kill("SIGTERM"));

const origin = { Origin: BASE };
const remember = r => { const m = (r.headers.get("set-cookie") || "").match(/dh_v=([^;]+)/); if (m) cookie = `dh_v=${m[1]}`; };
function jobForm(text = "Invoice 2026\nTotal 1200 KES\n") {
  const fd = new FormData();
  fd.append("template", "clean"); fd.append("format", "docx");
  fd.append("image", new Blob([text], { type: "text/plain" }), "invoice.txt");
  return fd;
}
async function waitForEnd(id) {
  for (let i = 0; i < 120; i++) {
    const r = await fetch(`${BASE}/api/jobs/${id}`, { headers: { Cookie: cookie } });
    const j = await r.json();
    if (j.status !== "working") return j;
    await sleep(1000);
  }
  throw new Error("job did not finish");
}

test("health and robots endpoints answer without signing in", async () => {
  const h = await fetch(BASE + "/healthz");
  assert.equal(h.status, 200);
  assert.deepEqual(await h.json(), { ok: true, database: "unavailable" });
  const robots = await (await fetch(BASE + "/robots.txt")).text();
  assert.match(robots, /Disallow: \/api\//);
});

test("state-changing requests from another site are refused", async () => {
  const r = await fetch(BASE + "/api/jobs", { method: "POST", headers: { Origin: "https://evil.example" }, body: jobForm() });
  assert.equal(r.status, 403);
});

test("a job without a file is refused with a helpful message", async () => {
  const fd = new FormData(); fd.append("template", "clean"); fd.append("format", "docx");
  const r = await fetch(BASE + "/api/jobs", { method: "POST", headers: origin, body: fd });
  assert.equal(r.status, 400);
  assert.match((await r.json()).error, /Add at least one file/);
});

test("a job's status is only visible to the visitor who started it", async () => {
  const r = await fetch(BASE + "/api/jobs", { method: "POST", headers: origin, body: jobForm() });
  remember(r);
  const { id } = await r.json();
  const stranger = await fetch(`${BASE}/api/jobs/${id}`);
  assert.equal(stranger.status, 404);
  const mine = await fetch(`${BASE}/api/jobs/${id}`, { headers: { Cookie: cookie } });
  assert.equal(mine.status, 200);
  await waitForEnd(id);
});

test("a job that fails does not use up the visitor's free tries", async () => {
  // ANON_DAILY_PER_IP is 2 in this test, so a third accepted job proves the first two failures were given back.
  const results = [];
  for (let i = 0; i < 3; i++) {
    const r = await fetch(BASE + "/api/jobs", { method: "POST", headers: { ...origin, Cookie: cookie }, body: jobForm(`Attempt ${i}\n`) });
    remember(r);
    results.push(r.status);
    if (r.status !== 200) break;
    const j = await waitForEnd((await r.json()).id);
    assert.equal(j.status, "error", "the AI step cannot succeed in this test");
    assert.ok(j.error, "a failed job explains what happened");
  }
  assert.deepEqual(results, [200, 200, 200]);
});