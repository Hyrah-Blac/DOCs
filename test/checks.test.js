import { test } from "node:test";
import assert from "node:assert/strict";
import { cleanDoc, normalizeDoc, lintDoc, checkCoverage, assess, notWorse, fixReceiptTotal } from "../quality.js";

const P = text => ({ type: "paragraph", text });
const H = text => ({ type: "heading", text });
const doc = (...blocks) => ({ title: "T", blocks });

// ---------- normalizeDoc ----------
test("normalizeDoc removes markdown the AI was told not to use, and bullet characters the file draws itself", () => {
  const out = normalizeDoc(doc(H("## Findings"), P("Sales **rose** by `ten` units."), { type: "bullets", items: ["- first", "• second", "* third", "5 degrees"] }));
  assert.equal(out.blocks[0].text, "Findings");
  assert.equal(out.blocks[1].text, "Sales rose by ten units.");
  assert.deepEqual(out.blocks[2].items, ["first", "second", "third", "5 degrees"]);
});

test("normalizeDoc never damages what a real document contains", () => {
  const form = "Name: ____________ Date: ____________";
  const out = normalizeDoc(doc(P(form), { type: "table", rows: [["# Item", "Amount"], ["Milk", "100"]] }), { mode: "preserve" });
  assert.equal(out.blocks[0].text, form, "underscores are form blanks, not markdown");
  assert.equal(out.blocks[1].rows[0][0], "# Item", "# is a real column header in a table");
  assert.equal(normalizeDoc(doc(P("# of units sold")), { mode: "preserve" }).blocks[0].text, "# of units sold");
});

test("normalizeDoc keeps markdown the source itself contains", () => {
  const out = normalizeDoc(doc(H("# Title"), P("Use **bold** here")), { source: "# Title\nUse **bold** here" });
  assert.equal(out.blocks[0].text, "# Title");
  assert.equal(out.blocks[1].text, "Use **bold** here");
});

test("normalizeDoc drops empty blocks, tidies spaces and never returns an empty title", () => {
  const out = normalizeDoc({ title: "  ", blocks: [P("   "), P("A  lot   of space"), { type: "bullets", items: ["", " "] }, { type: "table", rows: [["", ""]] }, H("")] });
  assert.equal(out.title, "Document");
  assert.deepEqual(out.blocks, [{ type: "paragraph", text: "A lot of space" }]);
});

test("cleanDoc keeps only known blocks and caps sizes (behaviour moved from the server, unchanged)", () => {
  const out = cleanDoc({ title: "X", blocks: [{ type: "weird", text: "t" }, { type: "table", rows: "no" }, { type: "bullets", items: ["a", "", "b"] }] });
  assert.deepEqual(out.blocks.map(b => b.type), ["paragraph", "paragraph", "bullets"]);
  assert.deepEqual(out.blocks[2].items, ["a", "b"]);
});

// ---------- lintDoc ----------
const W = (task, ...blocks) => lintDoc(doc(...blocks), { task, mode: "write" });

test("lint does nothing for tasks that copy a document", () => {
  assert.deepEqual(lintDoc(doc(P("We leverage robust synergy [Name]")), { task: "clean", mode: "preserve" }), []);
});

test("lint flags stock wording, unless the client's own source uses it", () => {
  const issues = W("report", P("We leverage a robust process."));
  assert.equal(issues.length, 1);
  assert.match(issues[0], /leverage, robust/);
  assert.deepEqual(lintDoc(doc(P("A robust process.")), { task: "report", mode: "write", source: "Our robust process" }), []);
});

test("lint flags placeholders in tasks that do not use them, but lets a letter keep real gaps", () => {
  assert.match(W("summary", P("Prepared by [Name]."))[0], /Placeholder text is left in \(\[Name\]\)/);
  assert.deepEqual(W("summary", P("Unreadable word [unclear] here.")), []);
  assert.deepEqual(W("letter", P("Dear [Recipient name],")), []);
  assert.match(lintDoc(doc(P("[Date]")), { task: "letter", mode: "write", today: "7 December 2026 (Monday)" })[0], /Use today's date \(7 December 2026\)/);
});

test("lint flags a chatty opening, repeated text, empty headings and a long summary", () => {
  assert.match(W("custom", P("Sure, here is your text."), P("Body"))[0], /opens with a remark/);
  const again = "The same sentence appears twice in this result.";
  assert.match(W("report", P(again), P(again))[0], /Text is repeated/);
  assert.match(W("report", H("Findings"), H("Next steps"), P("x"))[0], /nothing under them: Findings/);
  const long = Array.from({ length: 560 }, (_, i) => "word" + i).join(" ");
  assert.match(W("summary", P(long))[0], /about 560 words/);
  assert.deepEqual(W("report", P(long)), [], "the length limit belongs to the summary only");
});

test("lint enforces the CV rules the prompt states", () => {
  const good = [H("PROFESSIONAL SUMMARY"), P("I am a technician."), H("SKILLS"), { type: "bullets", items: ["Tools: wrench"] }];
  assert.deepEqual(W("cv", ...good), []);
  assert.match(W("cv", H("ACHIEVEMENTS"), P("x"))[0], /sections the task forbids \(ACHIEVEMENTS\)/);
  assert.ok(W("cv", H("SKILLS"), P("x")).some(i => /no PROFESSIONAL SUMMARY/.test(i)));
  assert.ok(W("cv", H("PROFESSIONAL SUMMARY"), P("The candidate is a technician."), H("SKILLS"), P("x")).some(i => /third person/.test(i)));
  assert.ok(W("cv", ...good, { type: "bullets", items: ["Hardworking and a team player"] }).some(i => /personality/.test(i)));
  assert.ok(W("cv", ...good, P("Notice period: 30 days")).some(i => /logistics/.test(i)));
  assert.deepEqual(W("cv", ...good, { type: "bullets", items: ["Managed staff working hours and rosters for a team of the shop floor"] }), [], "working hours as part of real work is not application logistics");
  assert.deepEqual(W("cv", P("No candidate details were found.")), [], "the 'no details' answer has no headings and is not an error");
});

// ---------- checkCoverage ----------
const SOURCE = [
  "Agreement between Alpha Traders and Beta Supplies",
  "The supplier shall deliver forty crates of tomatoes every Monday morning.",
  "Payment is due within thirty days of the invoice date.",
  "Either party may terminate this agreement with sixty days written notice.",
].join("\n");

test("a complete copy passes the coverage check", () => {
  const copy = doc(P("Agreement between Alpha Traders and Beta Supplies"), P("The supplier shall deliver forty crates of tomatoes every Monday morning."), P("Payment is due within thirty days of the invoice date."), P("Either party may terminate this agreement with sixty days written notice."));
  assert.equal(checkCoverage(copy, SOURCE).issue, null);
});

test("a dropped clause is found by name", () => {
  const short = doc(P("Agreement between Alpha Traders and Beta Supplies"), P("The supplier shall deliver forty crates of tomatoes every Monday morning."), P("Payment is due within thirty days of the invoice date."));
  const r = checkCoverage(short, SOURCE);
  assert.match(r.issue, /missing parts of the source/);
  assert.match(r.issue, /Either party may terminate this agreement with sixty days written notice/);
});

test("repeated content that was merged is noticed even though every word still appears once", () => {
  const src = Array.from({ length: 6 }, () => "Please sign and return this form within seven working days").join("\n");
  const merged = checkCoverage(doc(P("Please sign and return this form within seven working days")), src);
  assert.match(merged.issue, /repeated lines may have been dropped/);
});

test("labels added when a file was read, and very short sources, do not count", () => {
  const withLabels = "Sheet: Q1\nPage header and footer text:\n" + SOURCE;
  const copy = doc(P(SOURCE));
  assert.equal(checkCoverage(copy, withLabels).issue, null);
  assert.equal(checkCoverage(doc(P("Hi")), "Hi there"), null);
});

test("the same accent stored two ways is the same word", () => {
  const fr = "Chère cliente, nous avons reçu votre règlement de la facture numéro 2024 le premier février. Votre dossier est désormais complet et sera traité très prochainement par notre équipe.";
  assert.equal(checkCoverage(doc(P(fr.normalize("NFC"))), fr.normalize("NFD")).issue, null);
});

test("words written with combining marks (Hindi) are counted, so a dropped half is found; Chinese and Japanese are not judged at all", () => {
  const hi = "नमस्ते हम आपको सूचित करना चाहते हैं कि बैठक अगले रविवार को सुबह दस बजे कंपनी के मुख्य कार्यालय में आयोजित की जाएगी कृपया समय पर पहुँचें कार्यक्रम विवरण सभी सदस्यों को भेजा जाएगा";
  assert.match(checkCoverage(doc(P(hi.split(" ").slice(0, 8).join(" "))), hi).issue, /missing parts of the source/);
  const zh = "我们公司成立于二零零五年，主要从事电子产品的设计和销售业务，客户遍布全球五十多个国家和地区，今年的销售额增长了百分之二十。".repeat(3);
  assert.equal(checkCoverage(doc(P("摘要")), zh.replace(/(.{12})/g, "$1\n")), null);
});

test("bare page numbers and running headers or footers that the task leaves out are not counted as lost", () => {
  const body = ["The supplier shall deliver forty crates of tomatoes every Monday morning.", "Payment is due within thirty days of the invoice date.", "Either party may terminate this agreement with sixty days written notice."];
  const src = ["ACME Trading Ltd Confidential", body[0], "Page 1 of 2", "ACME Trading Ltd Confidential", body[1], body[2], "- 2 -"].join("\n");
  const copy = doc(P("ACME Trading Ltd Confidential"), ...body.map(P));
  assert.equal(checkCoverage(copy, src).issue, null);
  const noHeaderAtAll = doc(...body.map(P));
  assert.equal(checkCoverage(noHeaderAtAll, src).issue, null, "dropping the repeated header is what the task asks for");
});

// ---------- assess ----------
test("assess reports figures, problems and the missing share together, and notWorse compares drafts", () => {
  const ctx = { task: "clean", mode: "preserve", coverage: 0.04, source: SOURCE, sourceText: SOURCE, textual: true };
  const bad = assess(doc(P("Agreement between Alpha Traders and Beta Supplies. Payment is due within 45 days.")), ctx);
  assert.deepEqual(bad.figures, ["45"]);
  assert.ok(bad.issues.length === 1 && bad.deficit > 0.04);
  const good = assess(doc(P(SOURCE)), ctx);
  assert.deepEqual(good, { figures: [], issues: [], deficit: 0 });
  assert.equal(notWorse(good, bad), true);
  assert.equal(notWorse(bad, good), false);
  const picture = assess(doc(P("x")), { ...ctx, textual: false });
  assert.deepEqual([picture.figures, picture.deficit], [[], null], "a picture has no text to compare with");
});

// ---------- receipts ----------
test("fixReceiptTotal keeps the word Total when it sat in the Amount cell", () => {
  const d = { title: "R", blocks: [{ type: "table", rows: [["Date", "Vendor", "Item", "Quantity", "Amount"], ["2026-01-02", "Shop", "Milk", "1", "KES 100.00"], ["", "", "", "", "Total: 999"]] }] };
  assert.equal(fixReceiptTotal(d), true);
  assert.deepEqual(d.blocks[0].rows[2], ["", "", "Total", "", "KES 100.00"]);
});

test("fixReceiptTotal moves the word Total into the Item column when the AI put it under Date, and does so even if the sum was already right", () => {
  const d = { title: "R", blocks: [{ type: "table", rows: [["Date", "Vendor", "Item", "Quantity", "Amount"], ["2026-11-03", "QUICKMART", "Milk 2L", "", "KES 240.00"], ["2026-11-03", "QUICKMART", "Bread", "x2", "KES 130.00"], ["Total", "", "", "", "KES 370.00"]] }] };
  assert.equal(fixReceiptTotal(d), true);
  assert.deepEqual(d.blocks[0].rows[3], ["", "", "Total", "", "KES 370.00"]);
  assert.equal(fixReceiptTotal(d), false, "a second pass has nothing left to do");
});

test("a line item whose vendor starts with the word Total is never mistaken for the Total row", () => {
  const rows = [["Date", "Vendor", "Item", "Quantity", "Amount"], ["2026-11-03", "Total Energies", "", "", "KES 100.00"], ["", "", "Total", "", "KES 100.00"]];
  const d = { title: "R", blocks: [{ type: "table", rows: rows.map(r => [...r]) }] };
  fixReceiptTotal(d);
  assert.deepEqual(d.blocks[0].rows[1], ["2026-11-03", "Total Energies", "", "", "KES 100.00"]);
});

// ---------- the title is printed by the file ----------
test("a first block that only repeats the title is dropped, unless the source itself says the title twice or the task is a letter", () => {
  const d = () => ({ title: "SUPPLY AGREEMENT", blocks: [H("Supply  Agreement"), P("Between Alpha Traders and Beta Supplies")] });
  assert.deepEqual(normalizeDoc(d(), { source: "SUPPLY AGREEMENT\nBetween Alpha Traders", mode: "preserve", dropTitleEcho: true }).blocks, [P("Between Alpha Traders and Beta Supplies")]);
  assert.equal(normalizeDoc(d(), { source: "SUPPLY AGREEMENT\nSUPPLY AGREEMENT\nBetween", mode: "preserve", dropTitleEcho: true }).blocks.length, 2, "the source repeats it, so the copy does too");
  assert.equal(normalizeDoc(d(), { mode: "preserve" }).blocks.length, 2, "off unless asked for (letters)");
  assert.equal(normalizeDoc({ title: "Agreement", blocks: [H("Agreement")] }, { dropTitleEcho: true }).blocks.length, 1, "a document that is only its title keeps it");
  assert.equal(normalizeDoc({ title: "Notes", blocks: [P("Notes on the plan for May"), P("x")] }, { dropTitleEcho: true }).blocks.length, 2, "a block that merely starts with the title is not an echo");
});

// ---------- letters ----------
const LETTER_NOTES = "Letter to my landlord Mr Kamau, Plot 12, Kilimani, Nairobi. I am Jane Wanjiru, jane@example.com. The tap has leaked since 20 November. Ask him to repair it within 7 days.";
const letterIssues = (notes, ...blocks) => lintDoc(doc(...blocks), { task: "letter", mode: "write", source: notes, today: "8 December 2026 (Tuesday)" });

test("a letter that is stronger than the notes, or that uses one address for both parties, or closes with a stock line, is flagged", () => {
  const issues = letterIssues(LETTER_NOTES, P("Jane Wanjiru\nPlot 12, Kilimani, Nairobi\njane@example.com"), P("8 December 2026"), P("Mr Kamau\nPlot 12, Kilimani, Nairobi"), P("Dear Mr Kamau,"),
    P("I am writing to request the urgent repair of the tap."), P("Thank you for your prompt attention to this matter."));
  assert.equal(issues.length, 3);
  assert.ok(issues.some(i => /stronger than the notes \(urgent\)/.test(i)));
  assert.ok(issues.some(i => /same line is used for the sender and the recipient[^]*Plot 12, Kilimani, Nairobi/.test(i)));
  assert.ok(issues.some(i => /prompt attention to this matter/.test(i)));
});

test("a letter that stays with the notes passes, and emphasis the notes themselves use is allowed", () => {
  const ok = [P("Jane Wanjiru\njane@example.com"), P("8 December 2026"), P("Mr Kamau\nPlot 12, Kilimani, Nairobi"), P("Dear Mr Kamau,"), P("The tap has leaked since 20 November. Please repair it within 7 days."), P("Yours sincerely,\nJane Wanjiru")];
  assert.deepEqual(letterIssues(LETTER_NOTES, ...ok), []);
  assert.deepEqual(letterIssues(LETTER_NOTES + " It is urgent.", P("This is an urgent repair."), P("Dear Mr Kamau,")), []);
  const sameName = letterIssues(LETTER_NOTES, P("Jane Wanjiru\njane@example.com"), P("8 December 2026"), P("Mr Kamau"), P("Subject: Tap repair"), P("Dear Mr Kamau,"), P("Yours sincerely,\nJane Wanjiru"));
  assert.deepEqual(sameName, [], "a name that appears again in the sign-off is not a shared address");
  const inBody = letterIssues(LETTER_NOTES, P("Jane Wanjiru\njane@example.com"), P("8 December 2026"), P("Mr Kamau\nPlot 12, Kilimani, Nairobi"), P("Subject: Tap repair"), P("Dear Mr Kamau,"), P("The tap at\nPlot 12, Kilimani, Nairobi\nhas leaked since 20 November."));
  assert.deepEqual(inBody, [], "the address of the flat named in the body is not a second address for the sender");
});

// ---------- CV entries ----------
const CV_NOTES = "Peter Otieno, ICT support officer at Savanna Ltd from March 2021. Intern at Lakeview Hospital 2020. Diploma in Information Technology, Kenya Polytechnic, 2020.";
const E = (title, subtitle = "", dates = "") => ({ type: "entry", title, subtitle, dates });
const CV = (...entries) => [H("PROFESSIONAL SUMMARY"), P("I am an ICT support officer."), H("SKILLS"), { type: "bullets", items: ["Tools: Microsoft Office"] }, H("PROFESSIONAL EXPERIENCE"), ...entries];
const cvIssues = (notes, ...entries) => lintDoc(doc(...CV(...entries)), { task: "cv", mode: "write", source: notes + "\n8 December 2026 (Tuesday)", today: "8 December 2026 (Tuesday)" });

test("CV entries that lost their employer and dates are flagged, and complete ones are not", () => {
  const hollow = cvIssues(CV_NOTES, E("ICT Support Officer"), { type: "bullets", items: ["Installed software"] }, E("Intern"));
  assert.equal(hollow.length, 1);
  assert.match(hollow[0], /no employer or school and no dates[^]*ICT Support Officer[^]*Intern/);
  assert.deepEqual(cvIssues(CV_NOTES, E("ICT Support Officer", "Savanna Ltd, Nairobi", "Mar 2021 – Present"), { type: "bullets", items: ["Installed software"] }, E("Intern", "Lakeview Hospital", "2020")), []);
  assert.deepEqual(cvIssues(CV_NOTES, E("Intern", "Lakeview Hospital"), E("Diploma", "", "2020")), [], "one field missing is allowed; only an entry with neither is a sign of a lost field");
});

test("a source with no dates at all does not make an entry without dates an error; today's date does not count as a date in the source", () => {
  assert.deepEqual(cvIssues("Peter Otieno worked at Savanna Ltd as an ICT support officer.", E("ICT Support Officer")), []);
});

test("an entry whose title repeats itself, or repeats in its subtitle, is flagged", () => {
  assert.match(cvIssues(CV_NOTES, E("ICT Support Officer Support Officer", "Savanna Ltd", "2021"))[0], /repeat their own wording[^]*ICT Support Officer Support Officer/);
  assert.match(cvIssues(CV_NOTES, E("Intern", "intern", "2020"))[0], /repeat their own wording/);
  assert.deepEqual(cvIssues(CV_NOTES, E("Senior Support Officer", "Savanna Ltd", "2021")), []);
});