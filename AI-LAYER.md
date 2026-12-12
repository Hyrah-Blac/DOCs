# How DocuHelper talks to the AI

One job goes through five small modules. Each one can be read, tested and changed on its own.

| File | Job |
|---|---|
| `prompts.js` | Everything the AI is told: the rules, each task's rules, the output format, today's date. No network calls. |
| `ai.js` | The only code that talks to Gemini: the request, retries, model fallback, error messages. |
| `generate.js` | The job pipeline: ask, tidy, check, repair if needed, add up what code can add up. |
| `quality.js` | Checks and fixes that need no AI: figures, dropped content, stock wording, markdown, receipt totals. |
| `server.js` | Uploads, limits, sign-in, job storage. It calls `generateDoc` and builds the file. |

## What the AI receives

- **System instruction:** the rules every task follows, then the rules of one of two modes, then the task's own rules, then the output format.
  - **PRESERVE** (clean copy, notes, tables, receipts, translation): never summarise, merge, skip, deduplicate, correct or polish. Content the source repeats stays repeated.
  - **WRITE** (summary, report, letter, CV, marketing, advice, custom): plain human voice, no padding, no stock phrases.
- **User turn:** the client's files first, then one closing block: today's date, the output note, the client's notes, and a one-line anchor. Google advises putting the instruction after the data for long inputs.
- **Structured output:** the answer's structure is enforced by a schema when the API accepts one. The request shape has changed in Google's docs over time, so three are tried newest-first and the one the API accepts is remembered per model (look for `AI request shape changed for this model` in the logs). If every shape is refused the app still works, as before, with plain JSON mode.
- **Temperature:** Gemini 2.x models get each task's own value (0 for tables, higher for marketing). Gemini 3 and later get none, because Google says to keep their default of 1.0 and warns that lowering it can cause looping or degraded results.

## What happens after the AI answers

1. The answer is read; if it isn't valid JSON, one retry says so.
2. Code tidies it: markdown symbols, typed bullet characters, empty blocks, stray spaces.
3. Code checks it:
   - figures that don't appear in the client's text (the date we supplied counts as supplied);
   - for clean copy and notes with a text source, whether words of the source are missing or repeated lines were merged;
   - for writing tasks: stock wording, leftover placeholders, a chatty opening, repeated text, empty headings, a summary that is too long, and the CV rules (forbidden sections, third-person summary, personality bullets, application logistics).
4. If a check fails, or the source is a picture or PDF, the AI is asked to repair the draft against the original, with the exact problems listed. **The repair is kept only if the same checks say it is no worse**; otherwise the first draft stands.
5. A receipt's Total is added up by code.
6. Figures that still can't be matched to the client's files are named on the done screen ("Worth a quick check…"). The note disappears once the client edits the text.

## Switches (all optional, set in the Render dashboard)

| Variable | Default | Meaning |
|---|---|---|
| `GEMINI_MODEL` / `GEMINI_FALLBACK_MODEL` / `GEMINI_CV_MODEL` | `gemini-2.5-flash` / none / none | Which model(s) to use. |
| `GEMINI_TEMPERATURE` | `auto` | `task` always sends the task's temperature; `off` never does. Use `off` if you point at an alias such as `gemini-flash-latest` that now means Gemini 3 or later. |
| `AI_STRUCTURED_OUTPUT` | `auto` | `off` never asks the API to enforce the answer's structure. |
| `AI_SYSTEM_INSTRUCTION` | `on` | `off` puts the rules at the start of the user turn instead. |
| `VERIFY_PASS` | `auto` | `always` gives every document a second look; `off` never does (saves quota). |
| `GEMINI_TIMEOUT_SECONDS` | `180` | How long one AI request may take. |
| `APP_TIMEZONE` | `Africa/Nairobi` | The timezone of the date the AI is given (letters carry it). |
| `GEMINI_API_BASE` | Google's | For tests and proxies only. |

## Measuring a change

```
npm run eval                              # every task, with the model in .env
npm run eval -- clean letter cv --show    # chosen tasks, and print the documents
npm run eval -- --model=gemini-3.8-flash  # try another model
```

For each sample it prints the number of AI calls (2 or more means a check failed and a repair was asked for), unmatched figures, remaining problems and the share of the source's words that is missing. Run it before and after any change to a prompt or a model, and with your own files as well as the built-in samples.

## Changing a prompt

Edit `prompts.js`, then run `npm test` (it checks that every task the page offers has a prompt and that the two modes keep their own rules) and `npm run eval`. If you add a rule that code can check, add the check to `quality.js` so the repair step can enforce it.