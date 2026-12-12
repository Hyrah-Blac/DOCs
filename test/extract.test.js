import { test } from "node:test";
import assert from "node:assert/strict";
import ExcelJS from "exceljs";
import { extractText } from "../extract.js";
import { toDocx } from "../documents.js";
import { MIME } from "../security.js";

const txt = (s, name = "a.txt") => ({ buffer: Buffer.from(s, "utf8"), mimetype: "text/plain", originalname: name });

test("plain text keeps its words and normalises line endings", async () => {
  const r = await extractText(txt("Hello\r\nWorld​"));
  assert.equal(r.text, "Hello\nWorld");
});

test("HTML keeps visible text and drops scripts, hidden parts and unsafe links", async () => {
  const html = `<html><head><title>T</title><script>alert("x")</script><style>p{}</style></head><body>
    <h1>Heading</h1><p>Visible words</p><div style="display:none">Secret words</div>
    <a href="javascript:alert(1)">bad link</a> <a href="https://example.com/a">site</a></body></html>`;
  const r = await extractText({ buffer: Buffer.from(html), mimetype: "text/html", originalname: "page.html" });
  assert.match(r.text, /Heading/);
  assert.match(r.text, /Visible words/);
  assert.match(r.text, /https:\/\/example\.com\/a/);
  assert.doesNotMatch(r.text, /alert|Secret|javascript:|<\/?(script|div|p)\b/i);
});

test("an empty or binary text file is refused with a clear message", async () => {
  await assert.rejects(extractText(txt("   \n  ")), e => e.friendly && /is empty/.test(e.message));
  await assert.rejects(extractText({ buffer: Buffer.from([0x41, 0x00, 0x42]), mimetype: "text/plain", originalname: "b.txt" }), e => e.friendly);
});

test("a Word file is read as text with its headings and tables", async () => {
  const buf = await toDocx({ title: "Quarterly", blocks: [
    { type: "paragraph", text: "Revenue grew steadily." },
    { type: "table", rows: [["Month", "Sales"], ["Jan", "120"]] },
  ] });
  const r = await extractText({ buffer: buf, mimetype: MIME.docx, originalname: "q.docx" });
  assert.match(r.text, /Revenue grew steadily\./);
  assert.match(r.text, /Month \| Sales/);
  assert.match(r.text, /Jan \| 120/);
});

test("an Excel file becomes one labelled block per sheet", async () => {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet("Data");
  ws.addRow(["Name", "Qty"]); ws.addRow(["Milk", 2]);
  const buf = Buffer.from(await wb.xlsx.writeBuffer());
  const r = await extractText({ buffer: buf, mimetype: MIME.xlsx, originalname: "d.xlsx" });
  assert.match(r.text, /Sheet: Data/);
  assert.match(r.text, /Name \| Qty/);
  assert.match(r.text, /Milk \| 2/);
});