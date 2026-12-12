import { test } from "node:test";
import assert from "node:assert/strict";
import { parseDoc, ungrounded, parseMoney, fixReceiptTotal, isTotalRow } from "../quality.js";

test("parseDoc reads JSON inside a code fence or surrounded by stray words", () => {
  const d = parseDoc('Here you go:\n```json\n{"title":"T","blocks":[{"type":"paragraph","text":"Hi"}]}\n```\nThanks');
  assert.equal(d.title, "T");
  assert.equal(d.blocks.length, 1);
});

test("parseDoc rejects answers that are not usable documents", () => {
  assert.equal(parseDoc('{"title":"T","blocks":[]}'), null);
  assert.equal(parseDoc("not json at all"), null);
  assert.equal(parseDoc(undefined), null);
});

test("ungrounded flags a figure that does not appear in the source", () => {
  const doc = { title: "Report", blocks: [{ type: "paragraph", text: "Revenue was 4500 in 2026." }] };
  assert.deepEqual(ungrounded(doc, "Revenue was 4200 in 2026."), ["4500"]);
});

test("ungrounded accepts the same figure written with separators or as a date", () => {
  const doc = { title: "X", blocks: [{ type: "paragraph", text: "Paid 1,200 in Mar 2022." }] };
  assert.deepEqual(ungrounded(doc, "Paid 1200 in 03/2022"), []);
});

test("isTotalRow recognises subtotal and total rows", () => {
  assert.equal(isTotalRow(["", "", "", "", "Total: 5"]), true);
  assert.equal(isTotalRow(["Grand total", "", "5"]), true);
  assert.equal(isTotalRow(["Milk", "", "5"]), false);
});

test("parseMoney reads common money formats and refuses ambiguous ones", () => {
  assert.equal(parseMoney("KES 1,200.50").cents, 120050);
  assert.equal(parseMoney("1.234,56 €").cents, 123456);
  assert.equal(parseMoney("(45.00)").cents, -4500);
  assert.equal(parseMoney("1.200"), null, "1.200 could be one thousand two hundred or 1.2");
  assert.equal(parseMoney("2 x 5.00"), null, "two numbers in one cell");
});

const receipt = (...lines) => ({ title: "Receipts", blocks: [{ type: "table", rows: [
  ["Date", "Vendor", "Item", "Quantity", "Amount"], ...lines, ["", "", "", "", "Total: 999"],
] }] });
const totalOf = doc => doc.blocks[0].rows.at(-1)[4];

test("fixReceiptTotal recalculates the total from the line amounts", () => {
  const doc = receipt(["2026-01-02", "Shop", "Milk", "1", "KES 100.00"], ["2026-01-02", "Shop", "Bread", "2", "KES 250.50"]);
  assert.equal(fixReceiptTotal(doc), true);
  assert.equal(totalOf(doc), "KES 350.50");
});

test("fixReceiptTotal leaves the figure alone when currencies are mixed or a line is unreadable", () => {
  const mixed = receipt(["2026-01-02", "Shop", "Milk", "1", "KES 100"], ["2026-01-02", "Shop", "Bread", "1", "USD 5"]);
  assert.equal(fixReceiptTotal(mixed), false);
  assert.equal(totalOf(mixed), "Total: 999");
  const unclear = receipt(["2026-01-02", "Shop", "Milk", "1", "KES 100"], ["2026-01-02", "Shop", "Bread", "1", "[unclear]"]);
  assert.equal(fixReceiptTotal(unclear), true, "an [unclear] line is left out of the sum");
  assert.equal(totalOf(unclear), "KES 100");
});