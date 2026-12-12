import { test } from "node:test";
import assert from "node:assert/strict";
import { envInt, sniff, decodeText, zipEntries, limit, dailyOk, dailyLeft, dailyRefund, refundable, MIME } from "../security.js";
import { toDocx } from "../documents.js";

const res = () => ({ code: 200, body: null, headers: {}, set(k, v) { this.headers[k] = v; return this; }, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } });
const uniq = p => p + Math.random().toString(36).slice(2);

test("envInt falls back for missing, negative or non-numeric values", () => {
  process.env.TEST_NUM = "7"; assert.equal(envInt("TEST_NUM", 5), 7);
  process.env.TEST_NUM = "-1"; assert.equal(envInt("TEST_NUM", 5), 5);
  process.env.TEST_NUM = "abc"; assert.equal(envInt("TEST_NUM", 5), 5);
  assert.equal(envInt("TEST_NOT_SET_ANYWHERE", 5), 5);
});

test("decodeText handles UTF-8 with BOM and Windows-1252 and refuses binary data", () => {
  assert.equal(decodeText(Buffer.from([0xef, 0xbb, 0xbf, ...Buffer.from("héllo")])), "héllo");
  assert.equal(decodeText(Buffer.from([0x63, 0x61, 0x66, 0xe9])), "café");
  assert.equal(decodeText(Buffer.from([0x50, 0x00, 0x4b, 0x01, 0x02])), null);
});

test("sniff identifies pictures and PDFs by their bytes, not their names", async () => {
  const pdf = Buffer.from("%PDF-1.4\n% test file body");
  const png = Buffer.concat([Buffer.from([0x89]), Buffer.from("PNG\r\n\x1a\n"), Buffer.from("....IHDR")]);
  assert.equal(await sniff(pdf, "renamed.png"), "application/pdf");
  assert.equal(await sniff(png, "renamed.pdf"), "image/png");
});

test("sniff accepts plain text only for text-allowed fields, and refuses unknown binaries", async () => {
  const text = Buffer.from("Just some ordinary words in a text file.");
  assert.equal(await sniff(text, "notes.txt", { rich: false }), null);
  assert.equal(await sniff(text, "notes.txt", { rich: true }), "text/plain");
  const exe = Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00, 0x00, 0x00, 0x04, 0x00, 0x00, 0x00, 0xff, 0xff]);
  assert.equal(await sniff(exe, "tool.exe", { rich: true }), null);
});

test("sniff recognises a real Word file and refuses the legacy .doc format with a helpful message", async () => {
  const docx = await toDocx({ title: "Check", blocks: [{ type: "paragraph", text: "Body" }] });
  assert.equal(await sniff(docx, "a.docx", { rich: true }), MIME.docx);
  const legacy = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0, 0, 0, 0, 0, 0, 0, 0]);
  await assert.rejects(sniff(legacy, "old.doc", { rich: true }), e => e.refuse === true && /Save As/.test(e.message));
  assert.equal(await sniff(legacy, "old.doc", { rich: false }), null);
});

test("zipEntries returns null for something that is not a ZIP", () => {
  assert.equal(zipEntries(Buffer.from("definitely not a zip archive, just text padding padding")), null);
});

test("dailyOk spends allowance per user and per pool; dailyLeft does not", () => {
  const pool = uniq("pool");
  assert.equal(dailyLeft(2, "u1", 2, pool), true);
  assert.equal(dailyOk(2, "u1", 2, pool), true);
  assert.equal(dailyOk(2, "u1", 2, pool), true);
  assert.equal(dailyOk(2, "u1", 2, pool), false, "per-user limit reached");
  assert.equal(dailyOk(2, "u2", 2, pool), false, "shared pool reached");
});

test("dailyRefund gives back an allowance so a failed job does not cost a try", () => {
  const pool = uniq("pool");
  assert.equal(dailyOk(1, "a", 5, pool), true);
  assert.equal(dailyOk(1, "b", 5, pool), false, "shared pool is full");
  dailyRefund("a", pool);
  assert.equal(dailyOk(1, "b", 5, pool), true, "the refunded try is usable again");
  dailyRefund("never-used", pool); // refunding a visitor with no spend must not go negative
  assert.equal(dailyOk(1, "c", 5, pool), false);
});

test("refundable gives a try back only for failures on our side", () => {
  assert.equal(refundable(Object.assign(new Error("x"), { friendly: true, serviceFault: true })), true, "AI service failure");
  assert.equal(refundable(new Error("bug")), true, "unexpected internal error");
  assert.equal(refundable(Object.assign(new Error("x"), { friendly: true })), false, "content the AI refused");
  assert.equal(refundable(Object.assign(new Error("x"), { friendly: true })), false, "file too long");
});

test("limit answers 429 with Retry-After once the window is used up", () => {
  const mw = limit(uniq("lim"), { windowMs: 60_000, max: 2 });
  const req = { headers: {}, socket: { remoteAddress: "203.0.113.9" } };
  let calls = 0; const next = () => calls++;
  mw(req, res(), next); mw(req, res(), next);
  const r = res(); mw(req, r, next);
  assert.equal(calls, 2);
  assert.equal(r.code, 429);
  assert.ok(r.headers["Retry-After"]);
});