import { test } from "node:test";
import assert from "node:assert/strict";
import { generateDoc, unverifiedNote } from "../generate.js";
import { TEMPLATES } from "../prompts.js";

const FORMAT = { note: "The output becomes a Word document." };
const NOW = new Date("2026-12-07T10:00:00Z");
const textFile = text => ({ text, label: "a text file", how: "", pictures: 0, hidden: 0 });
const json = (title, ...blocks) => JSON.stringify({ title, blocks });
const para = text => ({ type: "paragraph", text });

// A fake AI that answers from a script and records every request.
function fakeAi(...answers) {
  const calls = [];
  return { calls, generate: async req => { calls.push(req); const a = answers.length > 1 ? answers.shift() : answers[0]; return typeof a === "function" ? a(req) : a; } };
}
const run = (task, ai, extra = {}) => generateDoc({ task, t: TEMPLATES[task], f: FORMAT, notes: "", files: [], ai, now: NOW, ...extra });

const CONTRACT = "Agreement between Alpha Traders and Beta Supplies\nThe supplier shall deliver forty crates of tomatoes every Monday morning.\nPayment is due within thirty days of the invoice date.\nEither party may terminate this agreement with sixty days written notice.";

test("a good first answer is tidied and used as it is, in one call", async () => {
  const ai = fakeAi(json("Copy", para("Agreement between Alpha Traders and Beta Supplies"), para("The supplier shall deliver forty crates of tomatoes every Monday morning."), para("Payment is due within thirty days of the invoice date."), para("Either party may terminate this agreement with sixty days written notice.")));
  const { doc, unverified } = await run("clean", ai, { files: [textFile(CONTRACT)] });
  assert.equal(ai.calls.length, 1);
  assert.equal(doc.blocks.length, 4);
  assert.deepEqual(unverified, []);
  assert.equal(ai.calls[0].temp, TEMPLATES.clean.temp);
  assert.ok(ai.calls[0].system && ai.calls[0].schema);
});

test("an unreadable answer gets one corrective retry that says what went wrong", async () => {
  const ai = fakeAi("here is some prose, not JSON", json("Summary", para("It works.")));
  const { doc } = await run("summary", ai, { files: [textFile("It works.")] });
  assert.equal(doc.blocks[0].text, "It works.");
  assert.equal(ai.calls.length, 2);
  assert.match(ai.calls[1].parts.at(-1).text, /could not be read as the required JSON/);
});

test("two unreadable answers become a try the client is given back", async () => {
  const ai = fakeAi("nope");
  await assert.rejects(run("summary", ai, { files: [textFile("x")] }), e => e.friendly && e.serviceFault && /couldn’t build the file/.test(e.message));
  assert.equal(ai.calls.length, 2);
});

test("an answer made only of empty blocks is not turned into a file", async () => {
  const ai = fakeAi(json("Empty", para("   "), { type: "bullets", items: [] }));
  await assert.rejects(run("summary", ai, { files: [textFile("x")] }), e => e.serviceFault);
});

test("a clean copy that dropped a clause is sent back with the exact line that is missing, and the repair is kept", async () => {
  const short = json("Copy", para("Agreement between Alpha Traders and Beta Supplies"), para("The supplier shall deliver forty crates of tomatoes every Monday morning."), para("Payment is due within thirty days of the invoice date."));
  const full = json("Copy", ...CONTRACT.split("\n").map(para));
  const ai = fakeAi(short, full);
  const steps = [];
  const { doc } = await run("clean", ai, { files: [textFile(CONTRACT)], onStep: s => steps.push(s) });
  assert.equal(ai.calls.length, 2);
  const review = ai.calls[1].parts.at(-1).text;
  assert.match(review, /Either party may terminate this agreement with sixty days written notice/);
  assert.match(review, /REVIEW STAGE/);
  assert.equal(ai.calls[1].temp, 0);
  assert.equal(doc.blocks.length, 4, "the repaired draft is used");
  assert.deepEqual(steps, ["Checking the result against your files…"]);
});

test("a repair that is long enough but measurably worse is thrown away", async () => {
  const lines = ["Agreement between Alpha Traders and Beta Supplies", "The supplier shall deliver forty crates of tomatoes every Monday morning.", "Payment is due within thirty days of the invoice date."];
  const first = json("Copy", ...lines.map(para));
  const worse = json("Copy", ...lines.map(para), para("Payment is due within 45 days.")); // still missing the clause, and adds a figure the source never mentions
  const ai = fakeAi(first, worse);
  const { doc } = await run("clean", ai, { files: [textFile(CONTRACT)] });
  assert.equal(ai.calls.length, 2, "the repair was asked for and answered");
  assert.equal(doc.blocks.length, 3, "but the first draft stands, because the checks say the repair is worse");
});

test("a repair that shrinks the text too much is thrown away before it is even compared", async () => {
  const lines = ["Agreement between Alpha Traders and Beta Supplies", "The supplier shall deliver forty crates of tomatoes every Monday morning.", "Payment is due within thirty days of the invoice date."];
  const ai = fakeAi(json("Copy", ...lines.map(para)), json("Copy", para(lines[0])));
  const { doc } = await run("clean", ai, { files: [textFile(CONTRACT)] });
  assert.equal(doc.blocks.length, 3);
});

test("a figure that is not in the client's files is checked, and if it survives the client is told", async () => {
  const bad = json("Summary", para("The order is for 4500 crates."));
  const ai = fakeAi(bad);
  const { doc, unverified } = await run("summary", ai, { files: [textFile("The order is for 4200 crates.")] });
  assert.equal(ai.calls.length, 2, "first draft + one review");
  assert.match(ai.calls[1].parts.at(-1).text, /were not found in the source[^]*4500/);
  assert.deepEqual(unverified, ["4500"]);
  assert.match(unverifiedNote(unverified), /this figure in your files \(4500\)/);
  assert.equal(doc.blocks[0].text, "The order is for 4500 crates.");
});

test("a figure the review removes is not reported", async () => {
  const ai = fakeAi(json("Summary", para("The order is for 4500 crates.")), json("Summary", para("The order is for 4200 crates.")));
  const { doc, unverified } = await run("summary", ai, { files: [textFile("The order is for 4200 crates.")] });
  assert.equal(doc.blocks[0].text, "The order is for 4200 crates.");
  assert.deepEqual(unverified, []);
});

test("the date given to the AI is a grounded figure: a dated letter needs no review", async () => {
  const letter = json("Rent", para("Jane Doe\nNairobi"), para("7 December 2026"), para("Dear Sir or Madam,"), para("I am writing about my rent."), para("Yours faithfully,\nJane Doe"));
  const ai = fakeAi(letter);
  const { doc } = await run("letter", ai, { notes: "Letter to my landlord about my rent" });
  assert.equal(ai.calls.length, 1);
  assert.equal(doc.blocks[1].text, "7 December 2026");
  assert.match(ai.calls[0].parts.at(-1).text, /TODAY: 7 December 2026 \(Monday\)/);
});

test("a letter left with a [Date] placeholder is repaired with today's date", async () => {
  const ai = fakeAi(json("Rent", para("[Date]"), para("Dear Sir or Madam,")), json("Rent", para("7 December 2026"), para("Dear Sir or Madam,")));
  const { doc } = await run("letter", ai, { notes: "Letter to my landlord" });
  assert.equal(ai.calls.length, 2);
  assert.match(ai.calls[1].parts.at(-1).text, /Use today's date \(7 December 2026\)/);
  assert.equal(doc.blocks[0].text, "7 December 2026");
});

test("pictures and PDFs are always given a second look for tasks that need it, text sources only when a check fails", async () => {
  const pic = { mimetype: "image/png", buffer: Buffer.from("x") };
  const ai = fakeAi(json("Notes", para("Buy milk")));
  await run("notes", ai, { files: [pic] });
  assert.equal(ai.calls.length, 2, "a handwritten page is where reading mistakes happen");
  const text = fakeAi(json("Notes", para("Buy milk and eggs for the party on Friday")));
  await run("notes", text, { files: [textFile("Buy milk and eggs for the party on Friday")] });
  assert.equal(text.calls.length, 1);
});

test("VERIFY_PASS=off never asks for a second look; always asks every time", async () => {
  const bad = json("Summary", para("The order is for 4500 crates."));
  const off = fakeAi(bad);
  await run("summary", off, { files: [textFile("The order is for 4200 crates.")], verifyMode: "off" });
  assert.equal(off.calls.length, 1);
  const always = fakeAi(json("Summary", para("Fine.")));
  await run("summary", always, { files: [textFile("Fine.")], verifyMode: "always" });
  assert.equal(always.calls.length, 2);
});

test("a failing review leaves the first draft in place", async () => {
  const ai = fakeAi(json("Summary", para("The order is for 4500 crates.")), () => { throw new Error("boom"); });
  const { doc } = await run("summary", ai, { files: [textFile("The order is for 4200 crates.")] });
  assert.equal(doc.blocks[0].text, "The order is for 4500 crates.");
});

test("a receipt's Total is added up by code, whatever the AI wrote", async () => {
  const rows = [["Date", "Vendor", "Item", "Quantity", "Amount"], ["2026-01-02", "Shop", "Milk", "1", "KES 100.00"], ["2026-01-02", "Shop", "Bread", "2", "KES 250.50"], ["", "", "Total", "", "KES 999.00"]];
  const ai = fakeAi(JSON.stringify({ title: "Receipts", blocks: [{ type: "table", rows }] }));
  const { doc } = await run("receipts", ai, { files: [textFile("Shop 2026-01-02 Milk KES 100.00 Bread x2 KES 250.50")] });
  assert.equal(doc.blocks[0].rows.at(-1)[4], "KES 350.50");
  assert.equal(doc.blocks[0].rows.at(-1)[2], "Total");
});

test("markdown the AI should not have used is removed before the file is built", async () => {
  const ai = fakeAi(json("Summary", { type: "heading", text: "## Key points" }, para("Sales **rose**.")));
  const { doc } = await run("summary", ai, { files: [textFile("Sales rose.")] });
  assert.deepEqual(doc.blocks.map(b => b.text), ["Key points", "Sales rose."]);
});

test("unverifiedNote is silent when there is nothing to say and short when there is", () => {
  assert.equal(unverifiedNote([]), undefined);
  assert.match(unverifiedNote(["1", "22", "33", "44", "55", "66"]), /these figures[^]*1, 22, 33, 44, 55 and others/);
});

test("a clean copy whose first block only repeats the title is not shown with the title twice", async () => {
  const ai = fakeAi(json("SUPPLY AGREEMENT", { type: "heading", text: "SUPPLY AGREEMENT" }, ...CONTRACT.split("\n").map(para)));
  const { doc } = await run("clean", ai, { files: [textFile("SUPPLY AGREEMENT\n" + CONTRACT)] });
  assert.equal(doc.blocks[0].text, "Agreement between Alpha Traders and Beta Supplies");
  assert.equal(doc.blocks.length, 4);
});

test("a letter keeps its first block even when it reads like the title, because a letter's title is only a file name", async () => {
  const ai = fakeAi(json("Rent query", para("Rent query"), para("7 December 2026"), para("Dear Sir or Madam,")));
  const { doc } = await run("letter", ai, { notes: "Letter about my rent query" });
  assert.equal(doc.blocks[0].text, "Rent query");
});

test("a receipt's Total label is moved into the Item column even when the sum was already right", async () => {
  const rows = [["Date", "Vendor", "Item", "Quantity", "Amount"], ["2026-11-03", "QUICKMART", "Milk 2L", "", "KES 240.00"], ["2026-11-03", "QUICKMART", "Bread", "x2", "KES 130.00"], ["Total", "", "", "", "KES 370.00"]];
  const ai = fakeAi(JSON.stringify({ title: "Receipts", blocks: [{ type: "table", rows }] }));
  const { doc } = await run("receipts", ai, { files: [textFile("QUICKMART 2026-11-03 Milk 2L KES 240.00 Bread x2 KES 130.00 TOTAL KES 370.00")] });
  assert.deepEqual(doc.blocks[0].rows.at(-1), ["", "", "Total", "", "KES 370.00"]);
});

test("a CV whose entries lost their employer and dates is repaired with the exact problem named, with the full schema, and the repair is kept", async () => {
  const notes = "Peter Otieno, ICT support officer at Savanna Ltd from March 2021. Intern at Lakeview Hospital 2020.";
  const E = (title, subtitle = "", dates = "") => ({ type: "entry", title, subtitle, dates });
  const body = (...entries) => json("Peter Otieno", para("Nairobi | peter@example.com"), { type: "heading", text: "PROFESSIONAL SUMMARY" }, para("I am an ICT support officer."), { type: "heading", text: "SKILLS" }, { type: "bullets", items: ["Tools: Microsoft Office"] }, { type: "heading", text: "PROFESSIONAL EXPERIENCE" }, ...entries);
  const ai = fakeAi(body(E("ICT Support Officer"), { type: "bullets", items: ["Installed software"] }, E("Intern"), { type: "bullets", items: ["Assisted with printers"] }),
    body(E("ICT Support Officer", "Savanna Ltd, Nairobi", "Mar 2021 – Present"), { type: "bullets", items: ["Installed software"] }, E("Intern", "Lakeview Hospital", "2020"), { type: "bullets", items: ["Assisted with printers"] }));
  const { doc, issues } = await run("cv", ai, { notes });
  assert.equal(ai.calls.length, 2);
  assert.match(ai.calls[1].parts.at(-1).text, /no employer or school and no dates/);
  assert.equal(ai.calls[0].schema, ai.calls[1].schema);
  assert.equal(ai.calls[1].schema.properties.blocks.items.required.length, 7);
  assert.equal(doc.blocks.find(b => b.type === "entry").subtitle, "Savanna Ltd, Nairobi");
  assert.deepEqual(issues, []);
});