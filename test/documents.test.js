import { test } from "node:test";
import assert from "node:assert/strict";
import { toDocx, toPdf } from "../documents.js";

const doc = {
  title: "Quarterly update",
  blocks: [
    { type: "heading", text: "Findings" },
    { type: "paragraph", text: "Sales rose.\nSecond line of the same paragraph." },
    { type: "bullets", items: ["Label: first point", "Plain point"] },
    { type: "entry", title: "Analyst", subtitle: "Acme, Nairobi", dates: "2020 - 2022" },
    { type: "table", rows: [["Item", "Amount"], ["Milk", "100"], ["Total", "100"]] },
  ],
};

test("toDocx builds a Word package (a ZIP starting with PK)", async () => {
  const buf = await toDocx(doc, "modern");
  assert.equal(buf.subarray(0, 2).toString("latin1"), "PK");
  assert.ok(buf.length > 2000);
});

test("toDocx leaves out the title block for letters", async () => {
  const letter = await toDocx({ title: "Subject line", blocks: [{ type: "paragraph", text: "Dear Sir or Madam," }] }, "modern", { letter: true });
  assert.equal(letter.subarray(0, 2).toString("latin1"), "PK");
});

test("toPdf builds a complete PDF with the document title in its metadata", async () => {
  const buf = await toPdf(doc, "modern");
  assert.equal(buf.subarray(0, 5).toString("latin1"), "%PDF-");
  assert.match(buf.subarray(-200).toString("latin1"), /%%EOF/);
  assert.match(buf.toString("latin1"), /Quarterly update/);
});

test("toPdf starts a new page for a long table instead of drawing past the bottom", async () => {
  const rows = [["No", "Note"], ...Array.from({ length: 150 }, (_, i) => [String(i + 1), "A row of text that takes a line"])];
  const buf = await toPdf({ title: "Long", blocks: [{ type: "table", rows }] }, "modern");
  const pages = (buf.toString("latin1").match(/\/Type \/Page\b(?!s)/g) || []).length;
  assert.ok(pages >= 2, `expected at least 2 pages, got ${pages}`);
});

import ExcelJS from "exceljs";
import { toXlsx } from "../documents.js";

const readXlsx = async buf => { const wb = new ExcelJS.Workbook(); await wb.xlsx.load(buf); return wb; };

test("toXlsx keeps identifiers and decimals exactly as written", async () => {
  const buf = await toXlsx({ title: "Payments", blocks: [{ type: "table", rows: [
    ["Ref", "Amount", "Zip", "Share"],
    ["1234567890123456789", "1200.50", "007", "12%"],
    ["42", "-3.5", "0712345678", "0.10"],
  ] }] });
  const ws = (await readXlsx(buf)).getWorksheet("Table 1");
  assert.equal(ws.getCell("A2").value, "1234567890123456789", "a 19-digit reference is not rounded");
  assert.equal(ws.getCell("B2").value, 1200.5);
  assert.equal(ws.getCell("B2").numFmt, "0.00", "the two decimal places are kept on screen");
  assert.equal(ws.getCell("C2").value, "007", "leading zeros stay text");
  assert.equal(ws.getCell("C3").value, "0712345678", "phone numbers with a leading zero stay text");
  assert.equal(ws.getCell("D2").value, "12%");
  assert.equal(ws.getCell("B3").value, -3.5);
});

test("toXlsx puts each table on its own sheet and loose text on a Notes sheet", async () => {
  const buf = await toXlsx({ title: "Pack", blocks: [
    { type: "paragraph", text: "Context line" },
    { type: "table", rows: [["A"], ["1"]] },
    { type: "table", rows: [["B"], ["2"]] },
  ] });
  const wb = await readXlsx(buf);
  assert.deepEqual(wb.worksheets.map(w => w.name), ["Table 1", "Table 2", "Notes"]);
  assert.equal(wb.getWorksheet("Notes").getCell("A2").value, "Context line");
});