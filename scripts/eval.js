// Runs sample jobs through the real prompts, the real checks and the real repair step, with YOUR Gemini key, and prints what came back.
// Use it to compare models or prompt changes with evidence instead of impressions:
//
//   npm run eval                                  every task, with the model set in .env
//   npm run eval -- clean letter cv               only these tasks
//   npm run eval -- --model=gemini-3.8-flash      try another model (GEMINI_FALLBACK_MODEL is ignored)
//   npm run eval -- --show                        also print each finished document
//   npm run eval -- cv --raw                      also print exactly what the model answered, before any tidying (to see what the model itself did)
//   npm run eval -- cv --temp=task --structured=off --verify=off
//                                                 try the switches the server reads (GEMINI_TEMPERATURE, AI_STRUCTURED_OUTPUT, VERIFY_PASS) without editing .env
//   npm run eval -- cv --runs=3                   repeat each task, to see whether a problem is steady or only happens now and then
//
// For each task it reports: how many AI calls were made (2 or more means a check failed and a repair was asked for), the figures it could
// not match to the sample text, the problems the code checks still found in the final draft, and how much of the source's wording is missing.
// A good result is 0 unmatched figures, 0 problems and a small missing share. The samples are short and made up; use your own files too.
import { createAi } from "../ai.js";
import { generateDoc } from "../generate.js";
import { TEMPLATES } from "../prompts.js";
import { envInt } from "../security.js";

const args = process.argv.slice(2);
const show = args.includes("--show"), raw = args.includes("--raw");
const opt = name => args.find(a => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const model = opt("model") || process.env.GEMINI_MODEL || "gemini-2.5-flash";
const tempMode = String(opt("temp") || process.env.GEMINI_TEMPERATURE || "auto").toLowerCase();
const structured = String(opt("structured") || process.env.AI_STRUCTURED_OUTPUT || "auto").toLowerCase() !== "off";
const inlineSystem = String(opt("system") || process.env.AI_SYSTEM_INSTRUCTION || "on").toLowerCase() === "off";
const verifyMode = String(opt("verify") || process.env.VERIFY_PASS || "auto").toLowerCase();
const runs = Math.max(1, Math.min(10, Number(opt("runs")) || 1));
const only = args.filter(a => !a.startsWith("--"));
if (!process.env.GEMINI_API_KEY) { console.error("Set GEMINI_API_KEY in .env first."); process.exit(1); }

const txt = text => ({ text, label: "a text file", how: "", pictures: 0, hidden: 0 });
const WORD = { note: "The output becomes a Word document." }, XLSX = { note: "The output becomes a spreadsheet: put all tabular data in table blocks (first row = column headers) and keep numbers exact." };
const SAMPLES = {
  clean: { files: [txt("SUPPLY AGREEMENT\nBetween Alpha Traders and Beta Supplies\n\n1. The supplier shall deliver forty (40) crates of tomatoes every Monday morning.\n2. Payment is due within thirty (30) days of the invoice date.\n3. Either party may terminate this agreement with sixty (60) days written notice.\n4. Payment is due within thirty (30) days of the invoice date.\n\nSigned: ____________   Date: ____________")] },
  notes: { files: [txt("mtg w/ Otieno mon 14th - sort tiles order (approx 120 sqm) & check w/ Mary re budget 450k\ncall plumber Wed!! \nbuy paint - 3 x white 20L\nfollow up inspection (date?)")] },
  data: { f: XLSX, files: [txt("Region | Q1 Sales | Q1 Costs | Q2 Sales | Q2 Costs\nNorth | 1200 | 800 | 1350 | 900\nSouth | 950.50 | 700 | 1010 | 720.25")] },
  receipts: { f: XLSX, files: [txt("QUICKMART Nairobi 2026-11-03\nMilk 2L  KES 240.00\nBread x2  KES 130.00\nSUBTOTAL 370.00\nVAT incl. 16% 51.03\nTOTAL KES 370.00\nCASH 400.00\nCHANGE 30.00")] },
  summary: { files: [txt("The committee met on 2 March to review the clinic's budget. Expenses for 2025 were KES 2,300,000 against an income of KES 2,150,000, leaving a deficit of KES 150,000. The treasurer, Ms Achieng, said the deficit came mainly from the new generator. The chair, Dr Mwangi, proposed a fundraising dinner in May. Two members opposed it, arguing that the cost would be too high. The vote was deferred to the April meeting.")] },
  report: { notes: "Report on the clinic budget meeting.", files: [txt("Budget meeting, 2 March. Income 2025: KES 2,150,000. Expenses 2025: KES 2,300,000. Generator cost KES 400,000. Fundraising dinner proposed for May; vote deferred to April.")] },
  letter: { notes: "Letter to my landlord Mr Kamau, Plot 12, Kilimani, Nairobi. I am Jane Wanjiru, jane@example.com, 0712 000 000. The bathroom tap has leaked since 20 November and I asked him twice by phone to fix it. Ask him to repair it within 7 days." },
  cv: { notes: "Name: Peter Otieno, Nairobi, peter@example.com. Worked as ICT support officer at Savanna Ltd from March 2021 to now: installed and configured office software, resolved helpdesk tickets, set up user accounts. Before that, intern at Lakeview Hospital IT department 2020 (assisted with printer and network issues). Diploma in Information Technology, Kenya Polytechnic, 2020. Skills: Windows, Microsoft Office, networking basics.\n\nJOB: IT Support Technician. Requirements: Windows administration, helpdesk experience, Active Directory, strong communication." },
  translate: { notes: "Translate into Swahili: Please bring your ID and the signed form to the office by Friday at 10:00.", files: [] },
  marketing: { notes: "Handmade soy candles from Nakuru, three scents: lavender, vanilla, cedar. Order on WhatsApp 0700 111 222." },
  advice: { notes: "I run a small bakery in Kisumu selling bread and cakes. Sales are slow on weekdays. I have about 40 regular customers and a WhatsApp group. What should I do?" },
  custom: { notes: "Write a two-sentence thank-you note to a customer who ordered 12 cupcakes for her daughter's birthday.", files: [] },
};

const ai = createAi({
  key: process.env.GEMINI_API_KEY, models: [model], base: process.env.GEMINI_API_BASE || undefined, maxOut: envInt("GEMINI_MAX_OUTPUT_TOKENS", 32768),
  temperatureMode: ["task", "off"].includes(tempMode) ? tempMode : "auto", structured, timeoutMs: envInt("GEMINI_TIMEOUT_SECONDS", 180) * 1000,
  log: (level, msg, extra) => { if (level !== "info") console.log(`           (${msg}${extra?.shape ? ": " + extra.shape : ""}${extra?.detail ? " - " + extra.detail : ""})`); }, // shows a changed request shape or a refused request
});
const counted = { generate: async (...a) => { counted.n++; const out = await ai.generate(...a); counted.raw.push(out); return out; }, n: 0, raw: [] };
const textOf = doc => doc.blocks.map(b => b.type === "bullets" ? b.items.map(i => "  • " + i).join("\n") : b.type === "table" ? b.rows.map(r => "  | " + r.join(" | ")).join("\n") : b.type === "entry" ? `${b.title} — ${b.subtitle} ${b.dates}` : b.text).join("\n");

console.log(`Model: ${model}   temperature: ${tempMode}   structured output: ${structured ? "on" : "off"}   rules in: ${inlineSystem ? "user turn" : "system instruction"}   repair pass: ${verifyMode}\n`);
let failed = 0;
for (const task of Object.keys(SAMPLES).filter(k => !only.length || only.includes(k))) for (let run = 1; run <= runs; run++) {
  const s = SAMPLES[task], t = TEMPLATES[task], files = s.files || [];
  counted.n = 0; counted.raw = []; const t0 = Date.now();
  try {
    const r = await generateDoc({ task, t, f: s.f || WORD, notes: s.notes || "", files, ai: counted, log: () => {}, verifyMode, inlineSystem });
    const src = files.map(x => x.text).join("\n");
    const { assess } = await import("../quality.js");
    const a = assess(r.doc, { task, mode: t.mode, coverage: t.coverage, source: (s.notes || "") + "\n" + src, sourceText: src, textual: true, today: "" });
    console.log(`${(task + (runs > 1 ? " #" + run : "")).padEnd(10)} ${String(((Date.now() - t0) / 1000).toFixed(1)).padStart(5)}s  calls:${counted.n}  unmatched figures:${r.unverified.length}  problems:${r.issues.length}  missing:${a.deficit == null ? "n/a" : Math.round(a.deficit * 100) + "%"}`);
    for (const i of r.issues) console.log("           - " + i.slice(0, 200));
    if (raw) counted.raw.forEach((x, i) => console.log(`\n--- raw answer ${i + 1} ---\n${x}\n--- end ---`));
    if (show) console.log("\n" + r.doc.title + "\n" + textOf(r.doc) + "\n");
  } catch (e) { failed++; console.log(`${task.padEnd(10)} FAILED: ${e.message}`); }
}
process.exit(failed ? 1 : 0);