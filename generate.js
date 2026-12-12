// From a client's files and notes to a finished, checked document (as data; building the Word, PDF or Excel file is documents.js).
//
//   1. ask the AI (prompts.js) through the client in ai.js; one corrective retry if the answer cannot be read
//   2. tidy the answer with code (quality.js): known blocks only, no markdown symbols, no empty blocks
//   3. check it with code: figures not in the source, dropped content, stock wording, placeholders, CV rules
//   4. when a check fails (or the source is a picture or PDF, where reading mistakes happen) ask the AI to repair the draft against the
//      source. The repair is kept only if the same checks say it is no worse; otherwise the first draft stands.
//   5. add up what code can add up (a receipt's Total)
import { parseDoc, cleanDoc, normalizeDoc, assess, notWorse, isTotalRow, textLength } from "./quality.js";
import { buildRequest, buildReviewRequest, RETRY_NOTE, todayText } from "./prompts.js";
import { serviceError } from "./errors.js";

const UNUSABLE = "We couldn’t build the file this time. Please try again.";

// t = TEMPLATES entry, task = its name, f = the output format ({ note }), files = checked uploads, ai = createAi(...).
// verifyMode: "auto" | "always" | "off" (VERIFY_PASS). onStep(text) reports progress to the page.
export async function generateDoc({ task, t, f, notes, files, ai, log = () => {}, onStep = () => {}, verifyMode = "auto", now = new Date(), inlineSystem = false }) {
  const clean = String(notes || "").replace(/<\/?client_notes>/gi, "").trim();
  const today = todayText(now);
  const req = buildRequest({ t, f, notes: clean, files, today, inlineSystem });
  const ask = (r, temp, extra = []) => ai.generate({ system: r.system, parts: [...r.parts, ...extra], schema: r.schema, json: true, temp, prefer: t.model });

  let doc = parseDoc(await ask(req, t.temp));
  if (!doc) { log("warn", "AI answer was not usable, trying once more"); doc = parseDoc(await ask(req, t.temp, [{ text: RETRY_NOTE }])); }
  if (!doc) throw serviceError(UNUSABLE);

  const textual = files.every(x => x.text != null); // with no files the notes are the whole source, which is also text
  const sourceText = files.map(x => x.text ?? "").join("\n");
  const source = [clean, today, sourceText].join("\n"); // the date is supplied to the AI, so a figure from it is grounded too
  const mode = t.mode || "write";
  const dropTitleEcho = t.layout !== "letter"; // a letter's title is only a file name; everything else prints it above the blocks
  doc = normalizeDoc(cleanDoc(doc), { source, mode, dropTitleEcho });
  if (!doc.blocks.length) throw serviceError(UNUSABLE);

  const ctx = { task, mode, coverage: t.coverage, source, sourceText, textual, skipRow: t.post ? isTotalRow : undefined, today }; // a receipt's Total is a sum, not a figure copied from the source
  let verdict = { figures: [], issues: [], deficit: null };
  if (t.verify && verifyMode !== "off") {
    const before = verdict = assess(doc, ctx);
    if (before.figures.length || before.issues.length || (t.review && !textual) || verifyMode === "always") {
      onStep("Checking the result against your files…");
      try {
        const fixed = parseDoc(await ask(buildReviewRequest(req, doc, before), 0));
        const cleaned = fixed && normalizeDoc(cleanDoc(fixed), { source, mode, dropTitleEcho });
        // A repair may remove unsupported figures, but not large parts of the text: a big shrink means it dropped content.
        const floor = t.review && !before.figures.length && !before.issues.length ? 0.85 : 0.6;
        if (!cleaned || !cleaned.blocks.length || textLength(cleaned) < floor * textLength(doc)) log("warn", "review pass gave an unusable answer; keeping the first draft");
        else {
          const after = assess(cleaned, ctx);
          if (notWorse(after, before)) { doc = cleaned; verdict = after; log("info", "review pass done", { figuresBefore: before.figures.length, figuresAfter: after.figures.length, issuesBefore: before.issues.length, issuesAfter: after.issues.length }); }
          else log("warn", "review pass made the draft worse; keeping the first draft", { issuesBefore: before.issues.length, issuesAfter: after.issues.length });
        }
      } catch (e) { log("warn", "review pass failed; keeping the first draft", { error: String(e?.message || e) }); }
    }
  }
  if (t.post) t.post(doc); // receipts: the Total row is added up by code, never trusted to the AI
  return { doc, unverified: verdict.figures, issues: verdict.issues };
}

// A short, kind note for the page when figures in the result could not be matched to what the client supplied.
export function unverifiedNote(figures = []) {
  if (!figures.length) return undefined;
  const list = figures.slice(0, 5).join(", ") + (figures.length > 5 ? " and others" : "");
  return `Worth a quick check: we couldn’t find ${figures.length > 1 ? "these figures" : "this figure"} in your files (${list}). Please compare ${figures.length > 1 ? "them" : "it"} with your originals before you use the document.`;
}