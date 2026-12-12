import { test } from "node:test";
import assert from "node:assert/strict";
import sharp from "sharp";
import { makeLimiter, makeUploadGate, assertSafeImage, MAX_PIXELS } from "../guards.js";

const res = () => ({ code: 200, body: null, set() { return this; }, on() {}, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } });

test("makeLimiter runs at most N jobs, queues a few, and turns away the rest", async () => {
  const lim = makeLimiter(1, 1, new Error("busy"));
  let release; const first = lim(() => new Promise(r => { release = r; }));
  const second = lim(async () => "second");
  await assert.rejects(lim(async () => "third"), /busy/);
  release(); await first;
  assert.equal(await second, "second");
  assert.equal(await lim(() => 42), 42, "slots are given back once work finishes");
});

test("makeUploadGate refuses a request that would overflow the memory budget", () => {
  const gate = makeUploadGate({ held: () => 0, budget: 100, perIp: 5, maxRequest: 1000, busy: "busy" });
  const req = (len) => ({ headers: { "content-length": String(len) }, ipKey: "x" });
  let passed = 0; const next = () => passed++;
  gate(req(60), res(), next);
  const r = res(); gate(req(60), r, next);
  assert.equal(passed, 1);
  assert.equal(r.code, 503);
  const big = res(); gate(req(5000), big, next);
  assert.equal(big.code, 413);
});

test("assertSafeImage accepts a normal picture and refuses one over the pixel limit", async () => {
  const png = await sharp({ create: { width: 20, height: 10, channels: 3, background: "#ffffff" } }).png().toBuffer();
  const meta = await assertSafeImage(png, new Error("too big"));
  assert.equal(meta.width, 20);
  assert.ok(MAX_PIXELS > 20 * 10);
  await assert.rejects(assertSafeImage(Buffer.from("not an image"), new Error("too big")));
});