// DocuHelper front end. Talks to the same /api routes as before; no inline scripts, so the strict CSP still holds.
const $ = s => document.querySelector(s);
const themeVar = n => getComputedStyle(document.documentElement).getPropertyValue(n).trim();
const MAX_BYTES = 8 * 1024 * 1024;

$("#yr").textContent = new Date().getFullYear();

// header behaviour (solid bar on scroll, hide on scroll down) lives in nav.js, shared with the privacy and terms pages
const state = { restored: false, restoring: false, uploading: false, task: null, files: [], docs: [], sig: null, sigCleaned: false, cleaning: false, busy: false, pendingGenerate: false };
let signedIn = false; // set from Clerk once it loads
let signingOut = false; // true while Sign out runs, so the auth listener doesn’t reload mid-way
const saved = { profile: null, sigUrl: null }; // the signed-in user's saved details (from /api/profile) and the address of the signature preview

// ---------- icons (static strings written here, never user input) ----------
const ICONS = {
  check: '<path d="m5 12.5 4.5 4.5L19 7.5"/>',
  alert: '<circle cx="12" cy="12" r="9"/><path d="M12 8v5M12 16.5h.01"/>',
  pdf: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/>',
};
const svg = name => `<svg viewBox="0 0 24 24" aria-hidden="true">${ICONS[name]}</svg>`;

// ---------- task list ----------
const TASKS = [
  ["From your files", [
    ["clean", "Clean copy of my document", "Every word, neatly laid out"],
    ["summary", "Short summary", "The key points on one page"],
    ["report", "Professional report", "Title, findings and next steps"],
    ["notes", "Neat notes from handwriting", "Headings and bullet points"],
    ["data", "Table into rows and columns", "Ready to edit in Excel", "xlsx"],
    ["receipts", "Receipts or invoices", "Dates and totals in a spreadsheet", "xlsx"],
    ["letter", "A letter from my notes", "Ready to send"],
    ["cv", "A CV from my details", "Clear and professional"],
    ["translate", "Translate it", "Into the language you choose"],
    ["marketing", "Marketing text for my product", "Headline, captions and a call to action"],
  ]],
  ["Other help", [
    ["sign", "Sign a document", "Add your signature to a PDF or photo"],
    ["advice", "Business or marketing advice", "A step-by-step plan"],
    ["custom", "Something else", "Describe it in your own words"],
  ]],
];
const HINT = {
  summary: "Who will read it, and what matters most to them? For example: for my manager, focus on costs and deadlines",
  report: "Who is the report for, and what should it focus on?",
  letter: "Who is it to, and what should it say or ask for? Add your details, and any dates or amounts it should mention.",
  marketing: "Who are your customers, what tone do you want, and how can people buy or get in touch?",
  translate: "Which language? For example: English",
  cv: "Applying for a specific job? Paste the job description here, and add any details missing from your files",
  advice: "Tell us about your business and what you need help with",
  custom: "Describe exactly what you want",
};
// Whether a task needs files: "notes" = files are optional and the notes box is required; "either" = a file or typed notes is enough.
// Tasks not listed need at least one file.
const FILES_OPTIONAL = { advice: "notes", custom: "notes", letter: "either", cv: "either", marketing: "either", translate: "either" };
// Shown when no file is added and the notes box carries the content, so the box says what to type.
const NOTES_TITLE = { cv: "Your details", letter: "What should the letter say?", marketing: "About your product or business", translate: "Text and language" };
const HINT_NOFILES = {
  cv: "Type your details: name, contact details, work history with dates, education and skills. Applying for a specific job? Paste the job description too.",
  letter: "Say who the letter is to and what it is about. Include your own details, and any dates or amounts it should mention.",
  marketing: "Describe your product or business: what it is, who it is for, and how people can buy or get in touch.",
  translate: "Paste the text to translate, and say which language. For example: Translate into French: …",
};
// Word, Excel, text and HTML files are read as text on the server; pictures and PDFs are read by the AI directly.
const FILE_HINT = "PDF, Word (.docx), Excel (.xlsx), text (.txt, .md, .csv), HTML, PNG, JPG or WebP";
const PIC_TYPES = ["image/png", "image/jpeg", "image/webp", "application/pdf", "application/vnd.openxmlformats-officedocument.wordprocessingml.document", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "text/plain", "text/markdown", "text/csv", "text/tab-separated-values", "text/html"];
// Browsers often report no type, or the wrong one, for .md, .csv and .docx files, so the extension counts too. The server checks the real bytes either way.
const PIC_EXT = /\.(png|jpe?g|webp|pdf|docx|xlsx|txt|md|markdown|csv|tsv|html?)$/i;
const OLD_FORMAT = /\.(doc|xls|rtf|odt|ods|pages|numbers|ppt|pptx)$/i;
const isImage = f => String(f.type).startsWith("image/");
// Only pictures and PDFs are sent to the AI as files, and only they count toward the size total (the server counts them the same way).
const isHeavy = f => isImage(f) || f.type === "application/pdf" || /\.pdf$/i.test(f.name);
const LABEL = {};
const FORMAT_NAME = { docx: "Word document", pdf: "PDF", xlsx: "Excel spreadsheet" };
const EXT_NAME = { docx: "Word document", pdf: "PDF", xlsx: "Excel spreadsheet", zip: "ZIP file" };

for (const [group, items] of TASKS) {
  const h = document.createElement("div"); h.className = "group"; h.textContent = group;
  const grid = document.createElement("div"); grid.className = "grid";
  for (const [value, label, desc, fmt] of items) {
    LABEL[value] = label;
    const lb = document.createElement("label"); lb.className = "opt";
    const input = document.createElement("input"); input.type = "radio"; input.name = "t"; input.value = value;
    if (fmt) input.dataset.fmt = fmt;
    input.addEventListener("change", pick);
    const text = document.createElement("span");
    const b = document.createElement("b"); b.textContent = label;
    const s = document.createElement("small"); s.textContent = desc;
    text.append(b, s); lb.append(input, text); grid.append(lb);
  }
  $("#tasks").append(h, grid);
}

// ---------- summary and form state ----------
const fmtValue = () => document.querySelector("input[name=f]:checked").value;
// Keeps step 3 and 4's titles and hints in line with the task and with whether a file has been added yet.
function tick() {
  if (!state.task || state.task === "sign") return;
  const need = FILES_OPTIONAL[state.task], has = state.files.length > 0;
  $("#picT").innerHTML = '<span class="num">3</span>' + (need ? "Your files (optional)" : "Your files");
  const noFiles = need === "either" && !has;
  $("#notesT").innerHTML = '<span class="num">4</span>' + (need === "notes" ? "Tell us more" : noFiles ? NOTES_TITLE[state.task] : HINT[state.task] ? "One more thing" : "Anything else? (optional)");
  $("#notes").placeholder = noFiles ? HINT_NOFILES[state.task] : HINT[state.task] || "For example: keep it formal, it’s for my landlord";
}
document.querySelectorAll("input[name=f]").forEach(r => r.addEventListener("change", tick));

function pick(e) {
  state.task = e.target.value;
  const sign = state.task === "sign";
  $("#imgForm").classList.toggle("hide", sign);
  $("#signForm").classList.toggle("hide", !sign);
  $("#go").classList.remove("hide");
  if (!sign) {
    document.querySelector(`input[name=f][value=${e.target.dataset.fmt || "docx"}]`).checked = true;
  }
  $("#go").textContent = sign ? "Sign my documents" : "Generate document";
  $("#out").innerHTML = "";
  tick();
  // Putting a saved draft back after a reload (or a click on the logo) re-selects the task through this same handler.
  // That must never move the page: only a task the person has just chosen themselves scrolls to the next step.
  if (state.restoring) return;
  // take the customer straight to the next step instead of leaving them to scroll
  // only scroll when the next step is well below the fold, so the task list stays put on large screens
  const next = $(sign ? "#signForm" : "#imgForm");
  const calm = matchMedia("(prefers-reduced-motion: reduce)").matches;
  requestAnimationFrame(() => {
    if (next.getBoundingClientRect().top > window.innerHeight * 0.5) {
      next.scrollIntoView({ behavior: calm ? "auto" : "smooth", block: "start" });
    }
  });
}

// ---------- messages ----------
function show(message, isError) {
  const out = $("#out");
  // While a job runs, update the existing progress box instead of rebuilding it, so the spinner and bar never restart
  const live = !isError && out.firstElementChild && out.firstElementChild.classList.contains("working") ? out.firstElementChild : null;
  if (live) { live.querySelector("p > span:last-child").textContent = message; return; }
  out.innerHTML = "";
  if (isError) {
    const d = document.createElement("div"); d.className = "err"; d.setAttribute("role", "alert");
    const i = document.createElement("span"); i.innerHTML = svg("alert"); i.firstChild.setAttribute("width", "20"); i.firstChild.setAttribute("height", "20");
    i.firstChild.setAttribute("fill", "none"); i.firstChild.setAttribute("stroke", "currentColor"); i.firstChild.setAttribute("stroke-width", "2");
    const t = document.createElement("span"); t.textContent = message; d.append(i, t); out.append(d);
  } else {
    const d = document.createElement("div"); d.className = "working";
    const p = document.createElement("p"); const sp = document.createElement("span"); sp.className = "spin"; sp.setAttribute("aria-hidden", "true");
    const t = document.createElement("span"); t.textContent = message; p.append(sp, t);
    d.append(p); out.append(d);
  }
}
const prettySize = n => n < 1024 * 1024 ? Math.max(1, Math.round(n / 1024)) + " KB" : (n / 1024 / 1024).toFixed(1) + " MB";

// ---------- drop zones ----------
function setupDrop(root, input, types, onFile) {
  const empty = root.querySelector(".drop-empty"), full = root.querySelector(".drop-full");
  const thumb = full.querySelector(".thumb"), name = full.querySelector(".fname"), size = full.querySelector(".fsize");
  let url = null;
  const clear = () => {
    if (url) URL.revokeObjectURL(url); url = null; input.value = "";
    empty.classList.remove("hide"); full.classList.add("hide"); root.classList.remove("has"); onFile(null);
  };
  const accept = f => {
    if (!types.includes(f.type)) return show("That file type isn’t supported. Use " + (types.includes("application/pdf") ? "PDF, PNG or JPG." : types.length === 2 ? "PNG or JPG." : "PNG, JPG or WebP."), true), false;
    if (f.size > MAX_BYTES) return show("That file is " + prettySize(f.size) + ". Use a file under 8 MB.", true), false;
    if (url) URL.revokeObjectURL(url);
    const isPdf = f.type === "application/pdf";
    if (isPdf) { thumb.src = "data:image/svg+xml," + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="' + themeVar("--ink") + '" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">' + ICONS.pdf + '</svg>'); url = null; }
    else { url = URL.createObjectURL(f); thumb.src = url; }
    thumb.classList.toggle("pdf", isPdf);
    name.textContent = f.name; size.textContent = prettySize(f.size);
    empty.classList.add("hide"); full.classList.remove("hide"); root.classList.add("has");
    $("#out").innerHTML = ""; onFile(f); return true;
  };
  input.addEventListener("change", () => { const f = input.files[0]; if (!f) return clear(); if (!accept(f)) input.value = ""; });
  full.querySelector(".rm").addEventListener("click", e => { e.preventDefault(); clear(); });
  ["dragenter", "dragover"].forEach(ev => root.addEventListener(ev, e => { e.preventDefault(); if (!root.classList.contains("has")) root.classList.add("over"); }));
  ["dragleave", "drop"].forEach(ev => root.addEventListener(ev, e => { e.preventDefault(); root.classList.remove("over"); }));
  root.addEventListener("drop", e => {
    const f = e.dataTransfer?.files?.[0]; if (!f || root.classList.contains("has")) return;
    try { const dt = new DataTransfer(); dt.items.add(f); input.files = dt.files; } catch { /* older browsers: fall through */ }
    if (!accept(f)) input.value = "";
  });
}
// Several files in one box: add more at any time, reorder (the AI reads them in this order), remove any.
const MAX_FILES = 10, pdfThumb = () => "data:image/svg+xml," + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="' + themeVar("--ink") + '" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">' + ICONS.pdf + "</svg>");
function setupMulti(root, input, { types, exts, hint, rejectReason, totalMax, onChange }) {
  const list = root.querySelector(".flist"), note = root.querySelector(".fnote");
  let items = []; // { file, url }
  const total = () => items.reduce((n, i) => n + i.file.size, 0);
  const heavyTotal = () => items.reduce((n, i) => n + (isHeavy(i.file) ? i.file.size : 0), 0); // what is sent to the AI as a file
  const sync = () => { onChange(items.map(i => i.file)); render(); };
  const btn = (text, label, fn, cls, off) => {
    const b = document.createElement("button"); b.type = "button"; b.textContent = text; b.setAttribute("aria-label", label); if (cls) b.className = cls; b.disabled = !!off; b.addEventListener("click", fn); return b;
  };
  function render() {
    root.classList.toggle("has", items.length > 0);
    list.replaceChildren(...items.map((it, i) => {
      const li = document.createElement("li"), pdf = !it.url; // anything that is not a picture shows the page icon, and cannot be rotated
      const idx = document.createElement("span"); idx.className = "idx"; idx.textContent = String(i + 1);
      const img = document.createElement("img"); img.alt = ""; img.className = "thumb" + (pdf ? " pdf" : ""); img.src = pdf ? pdfThumb() : it.url;
      img.style.transform = "rotate(" + (it.rot || 0) + "deg)";
      const meta = document.createElement("span"); meta.className = "meta";
      const b = document.createElement("b"); b.className = "fname"; b.textContent = it.file.name;
      const sm = document.createElement("small"); sm.className = "fsize"; sm.textContent = prettySize(it.file.size); meta.append(b, sm);
      const ctl = document.createElement("span"); ctl.className = "fctl";
      if (items.length > 1) ctl.append(btn("↑", "Move " + it.file.name + " earlier", () => move(i, -1), "", i === 0), btn("↓", "Move " + it.file.name + " later", () => move(i, 1), "", i === items.length - 1));
      ctl.append(btn("⟳", "Rotate " + it.file.name + " by a quarter turn", () => rotate(i), "rotbtn", pdf));
      ctl.append(btn("Remove", "Remove " + it.file.name, () => remove(i), "del"));
      li.append(idx, img, meta, ctl); return li;
    }));
    note.textContent = items.length ? items.length + " of " + MAX_FILES + " files, " + prettySize(total()) + " in total." + (items.length > 1 ? " They are used in this order." : "") : "";
  }
  function move(i, d) { [items[i], items[i + d]] = [items[i + d], items[i]]; sync(); }
  function rotate(i) { items[i].rot = ((items[i].rot || 0) + 90) % 360; render(); }
  function remove(i) { const [it] = items.splice(i, 1); if (it.url) URL.revokeObjectURL(it.url); sync(); }
  function add(files) {
    const problems = []; let added = 0;
    for (const f of files) {
      if (items.some(i => i.file.name === f.name && i.file.size === f.size && i.file.lastModified === f.lastModified)) continue; // already added
      if (!(types.includes(f.type) || exts?.test(f.name))) { problems.push(rejectReason?.(f) || "“" + f.name + "” isn’t a supported type. Use " + hint + "."); continue; }
      if (f.size > MAX_BYTES) { problems.push("“" + f.name + "” is " + prettySize(f.size) + ", over the 8 MB limit."); continue; }
      if (items.length >= MAX_FILES) { problems.push("You can add up to " + MAX_FILES + " files at a time."); break; }
      if (heavyTotal() + (isHeavy(f) ? f.size : 0) > totalMax) { problems.push("“" + f.name + "” would take your pictures and PDFs over " + prettySize(totalMax) + " in total."); continue; }
      items.push({ file: f, url: isImage(f) ? URL.createObjectURL(f) : null, rot: 0 }); added++;
    }
    if (added) { sync(); if (!problems.length) $("#out").innerHTML = ""; }
    if (problems.length) show([...new Set(problems)].join(" "), true);
  }
  function clear() { items.forEach(i => i.url && URL.revokeObjectURL(i.url)); items = []; input.value = ""; sync(); }
  input.addEventListener("change", () => { add([...input.files]); input.value = ""; }); // state lives in `items`, so the same file can be picked again
  [["dragenter", true], ["dragover", true], ["dragleave", false], ["drop", false]].forEach(([ev, on]) => root.addEventListener(ev, e => { e.preventDefault(); root.querySelector(".drop").classList.toggle("over", on); }));
  root.addEventListener("drop", e => add([...(e.dataTransfer?.files || [])]));
  render();
  return { add, clear, prepared: () => Promise.all(items.map(it => shrinkImage(it.file, it.rot || 0))) };
}
// Photos are rotated as the user set them and shrunk to a JPEG of at most 2200 px before upload. Smaller files
// upload faster and read more reliably. PDFs and small, unrotated photos are sent as they are.
const MAX_SIDE = 2200;
async function shrinkImage(file, rot) {
  if (!isImage(file) || typeof createImageBitmap !== "function") return file; // PDFs, Word, Excel and text files go as they are
  let bm;
  try { bm = await createImageBitmap(file); } catch { return file; }
  const scale = Math.min(1, MAX_SIDE / Math.max(bm.width, bm.height));
  if (!rot && scale === 1 && file.size < 1.5 * 1024 * 1024) { bm.close(); return file; }
  const swap = rot % 180 === 90;
  const cw = Math.round((swap ? bm.height : bm.width) * scale), ch = Math.round((swap ? bm.width : bm.height) * scale);
  const canvas = document.createElement("canvas"); canvas.width = cw; canvas.height = ch;
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, cw, ch); // transparent PNGs become white paper
  ctx.translate(cw / 2, ch / 2); ctx.rotate((rot * Math.PI) / 180);
  ctx.drawImage(bm, (-bm.width * scale) / 2, (-bm.height * scale) / 2, bm.width * scale, bm.height * scale);
  bm.close();
  const blob = await new Promise(ok => canvas.toBlob(ok, "image/jpeg", 0.88));
  if (!blob) return file;
  return new File([blob], file.name.replace(/\.[^.]+$/, "") + ".jpg", { type: "image/jpeg", lastModified: file.lastModified });
}
const picBox = setupMulti($("#dPic"), $("#pic"), { types: PIC_TYPES, exts: PIC_EXT, hint: FILE_HINT, totalMax: 14 * 1024 * 1024,
  rejectReason: f => OLD_FORMAT.test(f.name) ? "“" + f.name + "” is an old or unsupported format. Open it, use Save As to make a .docx, .xlsx or PDF, then add that." : null, onChange: f => { state.files = f; tick(); saveDraft(); } });
const docBox = setupMulti($("#dDoc"), $("#doc"), { types: ["application/pdf", "image/png", "image/jpeg"], hint: "PDF, PNG or JPG", totalMax: 30 * 1024 * 1024, onChange: f => { state.docs = f; tick(); saveDraft(); } });
// paste a screenshot or copied picture straight into whichever step is open
document.addEventListener("paste", e => {
  const fs = [...(e.clipboardData?.files || [])]; if (!fs.length || state.busy) return;
  if (!$("#imgForm").classList.contains("hide")) picBox.add(fs); else if (!$("#signForm").classList.contains("hide")) docBox.add(fs);
});
setupDrop($("#dSig"), $("#sig"), ["image/png", "image/jpeg"], f => {
  state.sig = f; state.sigCleaned = false; $("#prev").innerHTML = ""; tick(); saveDraft(); syncSavedUI();
  if (f && $("#clean").checked && signedIn) cleanSignature(f); // cleaning uses the server, so it waits for sign-in; Generate does it otherwise
});

async function cleanSignature(original) {
  state.cleaning = true; show("Cleaning up your signature…");
  try {
    const fd = new FormData(); fd.append("sig", original);
    const r = await api("/api/clean-signature", { method: "POST", body: fd });
    if (!r.ok) throw new Error((await r.json()).error);
    const blob = await r.blob();
    state.sig = new File([blob], "signature.png", { type: "image/png" }); state.sigCleaned = true; saveDraft();
    const img = document.createElement("img"); img.src = URL.createObjectURL(blob); img.alt = "Cleaned signature"; img.className = "sigprev";
    const t = document.createElement("p"); t.textContent = "This cleaned signature will be used:";
    $("#prev").replaceChildren(t, img); $("#out").innerHTML = "";
  } catch (err) {
    state.sig = null; state.sigCleaned = false;
    show((err.message || "We couldn’t read that picture.") + " Try a clearer photo, or untick “Clean up my signature” to use it as it is.", true);
  } finally { state.cleaning = false; tick(); syncSavedUI(); }
}
$("#clean").addEventListener("change", () => {
  $("#prev").innerHTML = "";
  const original = $("#sig").files[0];
  if (original) { state.sig = original; state.sigCleaned = false; if ($("#clean").checked && signedIn) cleanSignature(original); }
  tick();
});

// ---------- create / sign ----------
$("#go").addEventListener("click", async () => {
  if (state.busy) return;
  // Making a file works without an account (a few free tries a day). Signing a document needs one:
  // nothing is sent until the user is signed in, and their choices stay on the page.
  if (!signedIn && state.task === "sign") {
    state.pendingGenerate = true; saveNow();
    return showAuth("in", "Sign in or create a free account to sign your documents. Your choices stay on this page.");
  }
  const fd = new FormData(); let url;
  if (state.task === "sign") {
    if (state.cleaning) return show("Still cleaning your signature. One moment…");
    const useSaved = signedIn && !!(saved.profile && saved.profile.hasSignature) && !state.sig; // a saved signature is used unless a picture was added
    if (!state.docs.length || (!state.sig && !useSaved)) return show(useSaved ? "Add at least one document first." : "Add at least one document and your signature picture first.", true);
    if (state.sig && $("#clean").checked && !state.sigCleaned) { // clean the signature now that the user is signed in
      await cleanSignature(state.sig);
      if (!state.sigCleaned) return;
    }
    state.docs.forEach(d => fd.append("doc", d));
    if (state.sig) fd.append("sig", state.sig); else fd.append("useSavedSignature", "1");
    fd.append("page", $("#pgn").value || $("#pg").value); fd.append("position", $("#pos").value); fd.append("size", $("#sz").value);
    url = "/api/sign";
  } else {
    const need = FILES_OPTIONAL[state.task], typed = $("#notes").value.trim();
    if (!need && !state.files.length) return show("Add at least one file first.", true);
    if (need === "notes" && !typed) return show("Tell us what you need in the box.", true);
    if (need === "either" && !typed && !state.files.length) return show("Add a file, or type your details in the box.", true);
    show(state.files.some(isImage) ? "Preparing your photos…" : "Preparing your files…");
    (await picBox.prepared()).forEach(f => fd.append("image", f));
    fd.append("template", state.task); fd.append("format", fmtValue()); fd.append("notes", $("#notes").value);
    if (signedIn && $("#useDetails").checked && !$("#rowDetails").classList.contains("hide")) fd.append("useProfile", "1");
    url = "/api/jobs";
  }
  setBusy(true); show("Working on it…");
  state.uploading = true;
  try {
    const r = await api(url, { method: "POST", body: fd }), j = await r.json();
    if (!r.ok) {
      if (j.needsAccount && !signedIn) { state.pendingGenerate = true; saveNow(); setBusy(false); show(""); return showAuth("up", j.error + " Your choices stay on this page."); }
      throw new Error(j.error);
    }
    store.set(JOB_KEY, { id: j.id, at: Date.now(), uid: me() }); // a reload now picks this job up again
    poll(j.id);
  } catch (e) { show(e.message || "Something went wrong. Please try again.", true); setBusy(false); }
  finally { state.uploading = false; }
});
function setBusy(b) { state.busy = b; $("#go").disabled = b; }

async function poll(id, misses = 0, quiet = false) {
  let j;
  try {
    const r = await api("/api/jobs/" + id); j = await r.json();
    if (r.status === 404) { store.del(JOB_KEY); setBusy(false); return quiet ? $("#out").replaceChildren() : show(j.error || "That job has expired. Please start again.", true); }
    if (!r.ok) throw new Error(j.error || "Request failed");
  } catch (e) {
    if (misses < 3) return setTimeout(() => poll(id, misses + 1), 2000); // brief network blips are retried
    setBusy(false); return show("We lost the connection. Check your internet and try again.", true);
  }
  if (j.status === "working") { show(j.step || "Working on it…"); return setTimeout(() => poll(id), 1500); }
  setBusy(false);
  if (j.status !== "done") { store.del(JOB_KEY); return show(j.error || "Something went wrong. Please try again.", true); }
  showDone(id, j); loadHistory();
}
function showDone(id, j) {
  const box = document.createElement("div"); box.className = "done";
  const badge = document.createElement("span"); badge.className = "badge"; badge.innerHTML = svg("check");
  const tag = document.createElement("p"); tag.className = "spec"; tag.textContent = "Ready";
  const h = document.createElement("h3"); h.textContent = j.title || "Your document";
  const s = document.createElement("p"); s.textContent = j.ext === "zip" ? "Your " + j.count + " signed PDFs are in one ZIP file, ready to download." : (j.count > 1 ? "Made from your " + j.count + " files. " : "") + "Your " + (EXT_NAME[j.ext] || "file") + " (." + j.ext + ") is ready to download.";
  const acts = document.createElement("div"); acts.className = "acts";
  const dl = document.createElement("button"); dl.type = "button"; dl.className = "btn"; dl.textContent = "Download";
  if (j.preview) { const pv = document.createElement("button"); pv.type = "button"; pv.className = "btn outline"; pv.textContent = "Preview and edit"; pv.addEventListener("click", () => openPreview(id, j, pv)); acts.append(pv); }
  dl.addEventListener("click", () => download(id, j));
  const again = document.createElement("button"); again.type = "button"; again.className = "btn outline"; again.textContent = "Make another";
  again.addEventListener("click", resetForm);
  acts.append(dl);
  if (canShareFiles()) { const sh = document.createElement("button"); sh.type = "button"; sh.className = "btn outline"; sh.textContent = "Share"; sh.addEventListener("click", () => shareFile(id, j)); acts.append(sh); }
  acts.append(again); box.append(badge, tag, h, s);
  if (j.note) { const n = document.createElement("p"); n.className = "note"; n.textContent = j.note; box.append(n); }
  if (!signedIn) { const n = document.createElement("p"); n.className = "note"; n.textContent = "Like it? Create a free account to keep your files for 90 days, save your details and sign documents."; box.append(n); }
  box.append(acts);
  $("#out").replaceChildren(box); dl.focus();
  clearFiles(); dropDraft(); // the file is made, so the saved draft (and its stored copies of the pictures) is no longer needed
}
// Preview and edit before downloading. Everything is added as text (never as HTML) and read back as plain text,
// so nothing in the document can run as code. Edits are saved to the server, which rebuilds the file.
async function openPreview(id, j, opener) {
  let data;
  try { const r = await api("/api/jobs/" + id + "/preview"); data = await r.json(); if (!r.ok) throw new Error(data.error); }
  catch (e) { return show(e.message || "We couldn\u2019t load the preview. Please try again.", true); }
  const dlg = document.createElement("dialog"); dlg.className = "pv";
  const bar = document.createElement("div"); bar.className = "pv-bar";
  const label = document.createElement("strong"); label.textContent = "Preview and edit";
  const HINT = (j.ext === "xlsx" ? "Each table opens as its own sheet in Excel. " : "") + "Click any text to fix it before you download.";
  const hint = document.createElement("span"); hint.textContent = HINT;
  const close = document.createElement("button"); close.type = "button"; close.className = "btn outline sm"; close.textContent = "Close";
  const save = document.createElement("button"); save.type = "button"; save.className = "btn outline sm"; save.textContent = "Save changes"; save.disabled = true;
  const get = document.createElement("button"); get.type = "button"; get.className = "btn sm"; get.textContent = "Download";
  const grp = document.createElement("div"); grp.className = "pv-act"; grp.append(close, save, get);
  const txt = document.createElement("div"); txt.className = "pv-lbl"; txt.append(label, hint);
  bar.append(txt, grp);
  let dirty = false;
  const mark = () => { dirty = true; save.disabled = false; save.textContent = "Save changes"; hint.textContent = HINT; };
  const edit = (el, oneLine = true) => {
    el.contentEditable = "plaintext-only"; if (el.contentEditable !== "plaintext-only") el.contentEditable = "true";
    el.classList.add("pv-ed"); el.dir = "auto"; el.spellcheck = true; // dir=auto: Arabic and Hebrew text is shown right-to-left
    el.addEventListener("input", mark);
    if (oneLine) el.addEventListener("keydown", e => { if (e.key === "Enter") e.preventDefault(); });
    return el;
  };
  const paper = document.createElement("article"); paper.className = "pv-paper";
  const title = document.createElement("h1"); title.textContent = data.title; if (data.letter) title.style.display = "none"; paper.append(edit(title)); // a letter has no printed title; the page still keeps it as the file name
  for (const b of data.blocks || []) {
    if (b.type === "heading") { const h = document.createElement("h2"); h.textContent = b.text; paper.append(edit(h)); }
    else if (b.type === "entry") {
      const box = document.createElement("div"); box.className = "pv-entry";
      const row = document.createElement("div"); row.className = "pv-er";
      const t1 = document.createElement("span"); t1.className = "t"; t1.textContent = b.title;
      const d1 = document.createElement("span"); d1.className = "d"; d1.textContent = b.dates;
      const s1 = document.createElement("div"); s1.className = "s"; s1.textContent = b.subtitle;
      row.append(edit(t1), edit(d1)); box.append(row, edit(s1)); paper.append(box);
    }
    else if (b.type === "bullets") { const ul = document.createElement("ul"); for (const i of b.items) { const li = document.createElement("li"); li.textContent = i; ul.append(edit(li)); } paper.append(ul); }
    else if (b.type === "table") {
      const wrap = document.createElement("div"); wrap.className = "pv-tw"; const tb = document.createElement("table");
      const n = Math.max(...b.rows.map(r => r.length));
      b.rows.forEach((r, ri) => { const tr = document.createElement("tr"); for (let c = 0; c < n; c++) { const cell = document.createElement(ri === 0 ? "th" : "td"); cell.textContent = r[c] ?? ""; tr.append(edit(cell)); } tb.append(tr); });
      wrap.append(tb); paper.append(wrap);
    } else { const p = document.createElement("p"); p.textContent = b.text; p.style.whiteSpace = "pre-line"; paper.append(edit(p, false)); } // pre-line keeps the lines of an address block
  }
  // Read the page back into document data (same order it was drawn in).
  const collect = () => {
    const t = x => x.textContent.replace(/\u00a0/g, " ").trim(), blocks = []; let ttl = "";
    for (const el of paper.children) {
      if (el.tagName === "H1") ttl = t(el);
      else if (el.tagName === "H2") blocks.push({ type: "heading", text: t(el) });
      else if (el.tagName === "UL") blocks.push({ type: "bullets", items: [...el.children].map(t) });
      else if (el.classList.contains("pv-entry")) blocks.push({ type: "entry", title: t(el.querySelector(".t")), dates: t(el.querySelector(".d")), subtitle: t(el.querySelector(".s")) });
      else if (el.classList.contains("pv-tw")) blocks.push({ type: "table", rows: [...el.querySelectorAll("tr")].map(tr => [...tr.children].map(t)) });
      else blocks.push({ type: "paragraph", text: el.textContent.replace(/\u00a0/g, " ").trim() });
    }
    return { title: ttl, blocks };
  };
  async function saveEdits() {
    if (!dirty) return true;
    save.disabled = true; save.textContent = "Saving\u2026";
    try {
      const r = await api("/api/jobs/" + id + "/doc", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(collect()) });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d.error || "We couldn\u2019t save your changes.");
      dirty = false; save.textContent = "Saved"; if (d.title) j.title = d.title; if (d.note) hint.textContent = d.note;
      return true;
    } catch (e) { save.disabled = false; save.textContent = "Save changes"; hint.textContent = e.message; return false; }
  }
  dlg.append(bar, paper); document.body.append(dlg);
  let asking = false;
  const done = async () => {
    if (dirty) {
      if (asking) return; asking = true;
      const ok = await askConfirm({ title: "Discard your changes?", body: "You have edits that haven\u2019t been saved yet.", confirm: "Discard", cancel: "Keep editing", tone: "ink" });
      asking = false; if (!ok) return;
    }
    dlg.close();
  };
  close.addEventListener("click", done);
  save.addEventListener("click", saveEdits);
  get.addEventListener("click", async () => { if (await saveEdits()) download(id, j); });
  dlg.addEventListener("cancel", e => { if (dirty) { e.preventDefault(); done(); } });
  dlg.addEventListener("click", e => { if (e.target === dlg) done(); });
  dlg.addEventListener("close", () => { dlg.remove(); opener?.focus(); });
  dlg.showModal(); close.focus();
}
// Notes box: no resize grip; it grows smoothly with the text and scrolls only once it hits its max height.
function autosize(el) {
  if (!el || !el.offsetParent) return;                  // hidden: nothing to measure yet
  const prev = el.getBoundingClientRect().height, cs = getComputedStyle(el);
  const cap = parseFloat(cs.maxHeight) || Infinity, edge = el.offsetHeight - el.clientHeight;
  el.style.transition = "none"; el.style.height = "auto";
  const want = Math.min(el.scrollHeight + edge, cap);
  el.style.height = prev + "px"; void el.offsetHeight;  // restore, then animate to the new height
  el.style.transition = ""; el.style.height = want + "px";
  el.classList.toggle("capped", el.scrollHeight + edge > cap);
}
const notesEl = $("#notes");
notesEl.addEventListener("input", () => autosize(notesEl));
window.addEventListener("resize", () => autosize(notesEl));
document.addEventListener("change", () => requestAnimationFrame(() => autosize(notesEl)));
if (document.fonts && document.fonts.ready) document.fonts.ready.then(() => autosize(notesEl));
requestAnimationFrame(() => autosize(notesEl));

function resetForm() {
  picBox.clear(); docBox.clear(); { const el = $("#sig"); el.value = ""; el.dispatchEvent(new Event("change")); }
  $("#notes").value = ""; autosize($("#notes")); $("#pgn").value = ""; $("#prev").innerHTML = ""; $("#out").innerHTML = "";
  document.querySelectorAll("input[name=t]").forEach(r => (r.checked = false));
  state.task = null; state.files = []; state.docs = []; state.sig = null; state.sigCleaned = false; store.del(JOB_KEY); dropDraft(); clearFiles();
  $("#imgForm").classList.add("hide"); $("#signForm").classList.add("hide"); $("#go").classList.add("hide");
  tick(); $("#start").scrollIntoView({ behavior: "smooth" });
}

// The sign-in form is drawn by Clerk, so it takes its palette from the site tokens here (read once at load).
const CLERK_LOOK = { variables: { colorPrimary: themeVar("--ink"), colorText: themeVar("--ink"), colorBackground: themeVar("--bg"), colorDanger: themeVar("--ink"), borderRadius: "0.875rem", fontFamily: "Figtree, system-ui, sans-serif" },
  elements: { userButtonAvatarBox: { backgroundColor: themeVar("--ink"), color: themeVar("--bg") }, avatarBox: { backgroundColor: themeVar("--ink"), color: themeVar("--bg") } } };

const AUTH_INK = "#455D58", AUTH_PAPER = "#fdfbf8", AUTH_BG = "#f4efe6",
  AUTH_LINE = "rgba(69,93,88,.15)", AUTH_LINE_STRONG = "rgba(69,93,88,.30)",
  AUTH_MUTED = "rgba(69,93,88,.76)", AUTH_RING = "0 0 0 3px rgba(69,93,88,.10)";
// 16px fields on touch screens so iOS Safari never zooms into the sign-in form
const AUTH_FIELD_SIZE = (typeof matchMedia === "function" && matchMedia("(pointer:coarse)").matches) ? "16px" : "14px";
const AUTH_LOOK = { ...CLERK_LOOK, layout: { unsafe_disableDevelopmentModeWarnings: true, socialButtonsVariant: "blockButton" },
  variables: { ...CLERK_LOOK.variables, colorBackground: AUTH_PAPER, colorInputBackground: AUTH_PAPER, colorInputText: AUTH_INK, colorTextSecondary: AUTH_MUTED, borderRadius: "0.75rem", fontSize: "0.875rem" },
  elements: { rootBox: { width: "100%" }, cardBox: { width: "100%", boxShadow: "none", border: "none", background: "transparent" },
    card: { boxShadow: "none", border: "none", background: "transparent", padding: "0", gap: "18px" },
    header: { display: "none" }, footer: { display: "none" }, footerAction: { display: "none" }, lastAuthenticationStrategyBadge: { display: "none" },
    main: { gap: "18px" }, socialButtonsRoot: { width: "100%" },
    dividerLine: { background: AUTH_LINE }, dividerText: { color: AUTH_MUTED, fontSize: "12px" },
    formFieldLabel: { fontSize: "12px", fontWeight: 550, color: AUTH_INK, letterSpacing: "0" },
    formFieldInput: { height: "44px", fontSize: AUTH_FIELD_SIZE, boxShadow: "none", borderRadius: "12px", border: "1px solid " + AUTH_LINE_STRONG, "&:focus": { borderColor: AUTH_INK, boxShadow: AUTH_RING, outline: "none" }, "&:focus-visible": { outline: "none" } },
    formButtonPrimary: { height: "44px", borderRadius: "999px", textTransform: "none", letterSpacing: "0", fontSize: "13px", fontWeight: 600, boxShadow: "none", backgroundImage: "none", backgroundColor: AUTH_INK, "&:hover": { backgroundColor: AUTH_INK, opacity: 0.92 } },
    buttonArrowIcon: { display: "none" },
    socialButtonsBlockButton: { height: "44px", borderRadius: "12px", boxShadow: "none", backgroundColor: AUTH_PAPER, border: "1px solid " + AUTH_LINE_STRONG, "&:hover": { backgroundColor: AUTH_BG } },
    socialButtonsBlockButtonText: { fontSize: "13px", fontWeight: 550 },
    formFieldAction: { fontSize: "12px" }, formFieldErrorText: { color: AUTH_INK, fontWeight: 600 }, formFieldWarningText: { color: AUTH_INK, fontWeight: 600 }, identityPreview: { borderRadius: "12px" }, alert: { borderRadius: "12px" } } };

// Account: a minimal silhouette avatar (see styles.css) with a small menu (manage account, sign out)
function mountAccount() {
  const box = $("#acct"), u = Clerk.user;
  const initial = ((u && (u.firstName || (u.primaryEmailAddress && u.primaryEmailAddress.emailAddress))) || "?").trim().charAt(0).toUpperCase();
  box.innerHTML = "";
  const btn = document.createElement("button");
  btn.type = "button"; btn.className = "avatar";
  btn.innerHTML = '<svg viewBox="0 0 40 40" aria-hidden="true" focusable="false"><circle cx="20" cy="15" r="6.6"/><path d="M7.5 41v-3.2C7.5 31 12.6 26.4 20 26.4S32.5 31 32.5 37.8V41z"/></svg>';
  // A stable hash of who they are picks a subtle tone and gradient angle, so each person's avatar is slightly their own
  const seed = String((u && (u.id || (u.primaryEmailAddress && u.primaryEmailAddress.emailAddress) || u.firstName)) || initial);
  let h = 2166136261; for (let i = 0; i < seed.length; i++) { h ^= seed.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
  btn.dataset.tone = String(h % 5);
  btn.style.setProperty("--a0", (120 + ((h >>> 3) % 70)) + "deg");
  btn.setAttribute("aria-label", "Account menu"); btn.setAttribute("aria-haspopup", "menu"); btn.setAttribute("aria-expanded", "false");
  const menu = document.createElement("div");
  menu.className = "acct-menu hide"; menu.setAttribute("role", "menu");
  const item = (label, fn) => { const b = document.createElement("button"); b.type = "button"; b.setAttribute("role", "menuitem"); b.textContent = label; b.addEventListener("click", () => { close(); fn(); }); return b; };
  const close = () => { menu.classList.add("hide"); btn.setAttribute("aria-expanded", "false"); };
  menu.append(item("Manage account", () => Clerk.openUserProfile({ appearance: CLERK_LOOK })), item("Sign out", async () => {
    if (signingOut) return;
    await wipeWork(); // nothing of this person's work stays in the browser after Sign out
    signingOut = true; // one controlled exit: let Clerk finish ending the session, then load the home page fresh
    try { await Clerk.signOut({ redirectUrl: "/" }); }
    catch (e) {
      signingOut = false; console.error("Sign out failed:", e);
      return show("We couldn’t sign you out: " + ((e && e.message) || "please try again."), true);
    }
    location.assign("/");
  }));
  btn.addEventListener("click", e => { e.stopPropagation(); const open = menu.classList.toggle("hide") === false; btn.setAttribute("aria-expanded", String(open)); });
  document.addEventListener("click", e => { if (!box.contains(e.target)) close(); });
  document.addEventListener("keydown", e => { if (e.key === "Escape") close(); });
  box.append(btn, menu);
}

// ---------- sign-in (Clerk), authenticated requests, downloads and history ----------
async function api(url, opts = {}) {
  const t = await window.Clerk?.session?.getToken();
  return fetch(url, { ...opts, headers: { ...(opts.headers || {}), ...(t ? { Authorization: "Bearer " + t } : {}) } });
}
async function download(id, j) {
  const r = await api("/api/jobs/" + id + "/download");
  if (!r.ok) return show("That file has expired. Please create it again.", true);
  const blob = await r.blob(), a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = (j.title || "document").replace(/[^\w\- ]+/g, "").trim().slice(0, 60) + "." + j.ext;
  a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 4000);
}
async function loadHistory() {
  const r = await api("/api/history"); if (!r.ok) return;
  const { items } = await r.json(), ul = $("#hist"); ul.innerHTML = "";
  $("#histBox").classList.toggle("hide", !items.length);
  for (const i of items) {
    const li = document.createElement("li"); if (i.status === "error" || i.status === "interrupted") li.className = "bad";
    const what = i.kind === "sign" ? "Signed document" : LABEL[i.template] || "Request";
    const fmt = i.kind === "sign" ? "" : " (" + ({ docx: "Word", xlsx: "Excel" }[i.format] || "PDF") + ")";
    li.textContent = what + fmt + ", " + new Date(i.createdAt).toLocaleDateString() + (i.status === "error" ? ", failed" : i.status === "interrupted" ? ", interrupted" : "");
    ul.append(li);
  }
}
$("#clr").addEventListener("click", async () => { await api("/api/history", { method: "DELETE" }); loadHistory(); });

// ---------- keep the user's work: choices, files, and a running job survive reloads, crashes and sign-in ----------
// Choices go to localStorage and files to IndexedDB, both for 6 hours. A running or just-finished job id is kept for 15 minutes
// (as long as the server holds the job), so a reload picks the job up again instead of starting over.
const DRAFT_KEY = "dh-draft2", JOB_KEY = "dh-job", DRAFT_TTL = 6 * 3600e3, JOB_TTL = 15 * 60e3;
const store = {
  get(k) { try { return JSON.parse(localStorage.getItem(k) || "null"); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} },
  del(k) { try { localStorage.removeItem(k); } catch {} },
};
const me = () => { try { return (typeof Clerk !== "undefined" && Clerk.user && Clerk.user.id) || null; } catch { return null; } };
const dropDraft = () => store.del(DRAFT_KEY);
function clearPending() { const d = store.get(DRAFT_KEY); if (d) { d.pending = false; store.set(DRAFT_KEY, d); } } // "Generate was pressed" is used once
function draftDb() {
  return new Promise((ok, no) => {
    const r = indexedDB.open("dh-draft", 1);
    r.onupgradeneeded = () => r.result.createObjectStore("files");
    r.onsuccess = () => ok(r.result);
    r.onerror = () => no(r.error);
  });
}
async function putKeys(entries) { // { key: value, key2: null } where null removes the key
  try {
    const db = await draftDb();
    await new Promise((ok, no) => {
      const tx = db.transaction("files", "readwrite"), os = tx.objectStore("files");
      for (const [k, v] of Object.entries(entries)) v == null ? os.delete(k) : os.put(v, k);
      tx.oncomplete = ok; tx.onerror = tx.onabort = () => no(tx.error);
    });
    db.close();
  } catch {}
}
const clearFiles = () => putKeys({ current: null, docs: null, sig: null });
async function takeKey(key) {
  try {
    const db = await draftDb();
    const rec = await new Promise((ok, no) => { const r = db.transaction("files").objectStore("files").get(key); r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error); });
    db.close();
    return rec && Date.now() - rec.at < DRAFT_TTL ? rec.files : [];
  } catch { return []; }
}
function applyFiles(files, sel = "#pic") {
  if (!files || !files.length) return false;
  const dt = new DataTransfer(); files.forEach(f => dt.items.add(f));
  const el = $(sel); el.files = dt.files; el.dispatchEvent(new Event("change"));
  return true;
}

let saveTimer;
function saveDraft() { clearTimeout(saveTimer); saveTimer = setTimeout(saveNow, 400); } // called after every edit; saves once typing pauses
async function saveNow() {
  clearTimeout(saveTimer);
  if (!state.restored || state.restoring) return; // never save a half-empty page over a draft that hasn't been restored yet
  const has = state.task || $("#notes").value.trim() || state.files.length || state.docs.length || state.sig;
  if (!has) { dropDraft(); return clearFiles(); }
  const at = Date.now();
  store.set(DRAFT_KEY, { at, uid: me(), task: state.task, fmt: fmtValue(), notes: $("#notes").value, pgn: $("#pgn").value, pg: $("#pg").value, pos: $("#pos").value, sz: $("#sz").value,
    clean: $("#clean").checked, sigCleaned: state.sigCleaned, pending: state.pendingGenerate });
  await putKeys({ current: state.files.length ? { files: state.files, at } : null, docs: state.docs.length ? { files: state.docs, at } : null, sig: state.sig ? { files: [state.sig], at } : null });
}
async function wipeWork() { clearTimeout(saveTimer); dropDraft(); store.del(JOB_KEY); await clearFiles(); } // used on sign-out so nothing is left behind on a shared computer

async function restoreDraft() {
  state.restoring = true;
  try {
    const d = store.get(DRAFT_KEY);
    if (!d || Date.now() - d.at > DRAFT_TTL || (d.uid && me() && d.uid !== me())) { // nothing saved, too old, or it belongs to someone else
      if (d) { dropDraft(); await clearFiles(); }
      return;
    }
    const [pics, docs, sigs] = await Promise.all([takeKey("current"), takeKey("docs"), takeKey("sig")]);
    if (d.task) { const r = document.querySelector(`input[name=t][value="${d.task}"]`); if (r) { r.checked = true; r.dispatchEvent(new Event("change")); } }
    if (d.fmt) { const f = document.querySelector(`input[name=f][value="${d.fmt}"]`); if (f) f.checked = true; }
    $("#notes").value = d.notes || ""; autosize($("#notes")); $("#pgn").value = d.pgn || "";
    for (const [id, v] of [["#pg", d.pg], ["#pos", d.pos], ["#sz", d.sz]]) if (v) $(id).value = v;
    $("#clean").checked = d.clean !== false;
    let got = !!(d.task || (d.notes || "").trim());
    got = applyFiles(pics, "#pic") || got;
    got = applyFiles(docs, "#doc") || got;
    if (sigs.length) {
      const wantClean = $("#clean").checked;
      if (d.sigCleaned) $("#clean").checked = false; // already cleaned once: do not clean it again
      applyFiles(sigs, "#sig");
      $("#clean").checked = wantClean;
      if (d.sigCleaned) {
        state.sigCleaned = true;
        const img = document.createElement("img"); img.src = URL.createObjectURL(state.sig); img.alt = "Cleaned signature"; img.className = "sigprev";
        const t = document.createElement("p"); t.textContent = "This cleaned signature will be used:";
        $("#prev").replaceChildren(t, img);
      }
      got = true;
    }
    if (d.pending && state.task) { // they had pressed Generate: carry on once they are signed in
      if (signedIn) { clearPending(); setTimeout(() => $("#go").click(), 400); } // consumed: a reload must not run it again
      else state.pendingGenerate = true;
    }
  } finally { state.restoring = false; state.restored = true; }
}

// A job that was running (or just finished) when the page reloaded is picked up again.
function resumeJob() {
  const j = store.get(JOB_KEY);
  if (!j) return;
  if (Date.now() - j.at > JOB_TTL || (j.uid && j.uid !== me())) return store.del(JOB_KEY);
  setBusy(true); show("Picking up where you left off…"); poll(j.id, 0, true);
}

// Save on every edit, and whenever the page is hidden or closed (phones often skip the close event, but always report "hidden").
for (const s of ["#notes", "#pgn"]) $(s).addEventListener("input", saveDraft);
for (const s of ["#pg", "#pos", "#sz", "#clean"]) $(s).addEventListener("change", saveDraft);
document.querySelectorAll("input[name=t],input[name=f]").forEach(r => r.addEventListener("change", saveDraft));
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") saveNow(); });
window.addEventListener("pagehide", saveNow);
// Only while a file is still being sent: leaving then would cancel the upload.
window.addEventListener("beforeunload", e => { if (state.uploading) { e.preventDefault(); e.returnValue = ""; } });

// Signed-out visitors can browse. Sign-in is asked for when they press Generate, or from the header link.
function applyAuthUI() {
  $("#acct").classList.toggle("hide", !signedIn);
  $("#signin-link").classList.toggle("hide", signedIn);
  if (signedIn) $("#auth").classList.add("hide");
  document.querySelectorAll(".views").forEach(v => v.classList.toggle("hide", !signedIn));
  if (!signedIn) showView("viewMake");
  syncSavedUI();
}
function mountAuth(mode) {
  const box = $("#auth-box");
  for (const un of [Clerk.unmountSignIn, Clerk.unmountSignUp]) try { un.call(Clerk, box); } catch {}
  document.querySelectorAll("#auth [data-mode]").forEach(b => { const o = b.dataset.mode === mode; b.classList.toggle("on", o); b.setAttribute("aria-selected", String(o)); });
  $("#auth-title").textContent = mode === "in" ? "Welcome back" : "Create your account";
  $("#auth-note").textContent = mode === "in" ? "" : "Free to start.";
  (mode === "in" ? Clerk.mountSignIn : Clerk.mountSignUp).call(Clerk, box, { appearance: AUTH_LOOK, routing: "virtual" });
}
function showAuth(mode, why) {
  const card = $("#auth"), hint = $("#auth-why");
  card.classList.remove("hide");
  hint.textContent = why || "";
  hint.classList.toggle("hide", !why);
  mountAuth(mode);
  card.scrollIntoView({ behavior: "smooth", block: "center" });
}
async function onSignedIn() {
  signedIn = true;
  applyAuthUI(); mountAccount(); loadHistory(); loadProfile(); loadRecipes();
  if (state.pendingGenerate) { // the user pressed Generate before signing in: carry on with their choices
    state.pendingGenerate = false; clearPending();
    show("Signed in. Making your file…");
    $("#go").click();
  }
}

(async () => {
  try {
    const cfg = await (await fetch("/api/config")).json(), base = "https://" + cfg.frontendApi + "/npm/@clerk/";
    const load = (src, attrs = {}) => new Promise((ok, no) => {
      const s = document.createElement("script"); s.src = src; s.async = true; s.crossOrigin = "anonymous";
      for (const [k, v] of Object.entries(attrs)) s.setAttribute(k, v);
      s.onload = ok; s.onerror = () => no(new Error("load")); document.head.append(s);
    });
    await load(base + "ui@1/dist/ui.browser.js");
    await load(base + "clerk-js@6/dist/clerk.browser.js", { "data-clerk-publishable-key": cfg.publishableKey });
    await Clerk.load({ ui: { ClerkUI: window.__internal_ClerkUICtor } });
    signedIn = !!Clerk.isSignedIn;
    applyAuthUI();
    document.querySelectorAll("#auth [data-mode]").forEach(b => b.addEventListener("click", () => mountAuth(b.dataset.mode)));
    $("#signin-link").addEventListener("click", () => showAuth("in", ""));
    Clerk.addListener(e => {
      if (e.user && !signedIn) onSignedIn();
      else if (!e.user && signedIn && !signingOut) location.reload(); // signed out somewhere else (another tab)
    });
    if (signedIn) onSignedIn();
    await restoreDraft();
    resumeJob();
  } catch {
    await restoreDraft().catch(() => {}); // even if sign-in can't load, the visitor gets their work back
    $("#auth-note").textContent = "Sign-in couldn’t load. Check the Clerk keys in .env, then refresh this page.";
    $("#auth-note").className = "hint err";
  }
})();
// Quick links on the home page open the workspace with that task already chosen.
document.querySelectorAll("[data-task]").forEach(a => a.addEventListener("click", () => {
  const r = document.querySelector(`input[name=t][value="${a.dataset.task}"]`);
  if (!r) return;
  r.checked = true; r.dispatchEvent(new Event("change"));
}));

// WhatsApp button: shown only once data-number holds a real number (digits with country code, e.g. 2547XXXXXXXX).
const waBtn = document.getElementById("wa");
if (waBtn) {
  const digits = (waBtn.dataset.number || "").replace(/\D/g, "");
  if (digits.length >= 8) {
    waBtn.href = "https://wa.me/" + digits + "?text=" + encodeURIComponent("Hello DocuHelper, I need help with a document.");
    waBtn.hidden = false;
  }
  // Tuck the button away while it would sit on top of something you are typing in, and bring it back once it is clear.
  const waFields = "textarea,input:not([type=radio]):not([type=checkbox]):not([type=file]):not([type=hidden]),select,.drop";
  let waTick = 0;
  const waCheck = () => {
    waTick = 0;
    if (waBtn.hidden) return;
    const b = waBtn.getBoundingClientRect(), pad = 8;
    const hit = [...document.querySelectorAll(waFields)].some(el => {
      const r = el.getBoundingClientRect();
      return r.width && r.bottom > 0 && r.top < innerHeight && !(r.right < b.left - pad || r.left > b.right + pad || r.bottom < b.top - pad || r.top > b.bottom + pad);
    });
    waBtn.classList.toggle("tuck", hit);
  };
  const waSoon = () => { if (!waTick) waTick = requestAnimationFrame(waCheck); };
  for (const ev of ["scroll", "resize", "input", "focusin", "focusout", "change", "transitionend"]) addEventListener(ev, waSoon, { passive: true, capture: true });
  waSoon();
}

// ---------- share and library ----------
const say = (el, text, bad) => { el.textContent = text; el.classList.toggle("err", !!bad); };

// ---------- confirm dialog (replaces the browser's native prompt) ----------
// askConfirm({ title, body, confirm, cancel, tone }) -> Promise<boolean>. Built on <dialog>, so Esc, focus trapping and
// the backdrop come for free. Cancel is focused first, so a stray Enter never deletes anything. Text is set with textContent.
const CF_ICONS = {
  danger: '<path d="M4 7h16M9.5 11v6M14.5 11v6M6 7l.9 11.2A2 2 0 0 0 8.9 20h6.2a2 2 0 0 0 2-1.8L18 7M9 7V4.5h6V7"/>',
  ink: '<circle cx="12" cy="12" r="9"/><path d="M12 7.5v5.2M12 16.3h.01"/>',
};
function askConfirm({ title, body, confirm = "Confirm", cancel = "Cancel", tone = "danger" }) {
  return new Promise(resolve => {
    const opener = document.activeElement;
    const make = (tag, cls, text) => { const n = document.createElement(tag); n.className = cls; if (text != null) n.textContent = text; return n; };
    const dlg = make("dialog", "cf " + tone);
    dlg.setAttribute("aria-labelledby", "cfTitle"); dlg.setAttribute("aria-describedby", "cfBody");
    const ic = make("span", "cf-ic"); ic.setAttribute("aria-hidden", "true");
    ic.innerHTML = '<svg viewBox="0 0 24 24">' + (CF_ICONS[tone] || CF_ICONS.ink) + "</svg>";
    const h = make("h2", "cf-title", title); h.id = "cfTitle";
    const p = make("p", "cf-body", body); p.id = "cfBody";
    const row = make("div", "cf-row");
    const no = make("button", "cf-btn cf-no", cancel); no.type = "button";
    const yes = make("button", "cf-btn cf-yes", confirm); yes.type = "button";
    row.append(no, yes); dlg.append(ic, h, p, row); document.body.append(dlg);
    let result = false, closing = false;
    const finish = v => {
      if (closing) return; closing = true; result = v;
      dlg.classList.add("out"); setTimeout(() => dlg.close(), 130);
    };
    no.addEventListener("click", () => finish(false));
    yes.addEventListener("click", () => finish(true));
    dlg.addEventListener("cancel", e => { e.preventDefault(); finish(false); });
    dlg.addEventListener("click", e => { if (e.target === dlg) finish(false); });
    dlg.addEventListener("close", () => { dlg.remove(); if (opener && opener.isConnected) opener.focus(); resolve(result); });
    dlg.showModal(); no.focus();
  });
}

// ---------- custom selects ----------
// The native <select> stays in the page, hidden, as the source of truth (so .value, change events and draft restore keep working).
// Three options or fewer become a segmented control; longer lists become a paper-style menu.
const SEL_VALUE = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value");
const SX_TICK = '<svg class="sx-tick" viewBox="0 0 24 24" aria-hidden="true"><path d="m5 12.5 4.5 4.5L19 7.5"/></svg>';
const SX_CHEV = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 9.5 6 6 6-6"/></svg>';
function enhanceSelect(sel) {
  const opts = [...sel.options].map(o => ({ value: o.value, label: o.textContent.trim() }));
  const name = (sel.closest("label")?.querySelector(":scope > span")?.textContent || "").trim();
  const make = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; };
  const segmented = opts.length <= 3;
  const wrap = make("div", "sx " + (segmented ? "sx-seg" : "sx-menu"));
  sel.classList.add("sr"); sel.tabIndex = -1; sel.setAttribute("aria-hidden", "true");
  sel.after(wrap);
  let render = () => {};
  const pick = v => { SEL_VALUE.set.call(sel, v); render(); sel.dispatchEvent(new Event("change", { bubbles: true })); };
  Object.defineProperty(sel, "value", { configurable: true, get() { return SEL_VALUE.get.call(this); }, set(v) { SEL_VALUE.set.call(this, v); render(); } });

  if (segmented) {
    wrap.setAttribute("role", "radiogroup"); if (name) wrap.setAttribute("aria-label", name);
    const btns = opts.map(o => { const b = make("button", "sx-opt", o.label); b.type = "button"; b.setAttribute("role", "radio"); b.dataset.v = o.value; return b; });
    wrap.append(...btns);
    render = () => {
      let any = false;
      for (const b of btns) { const on = b.dataset.v === sel.value; any = any || on; b.classList.toggle("on", on); b.setAttribute("aria-checked", String(on)); b.tabIndex = on ? 0 : -1; }
      if (!any) btns[0].tabIndex = 0;
    };
    btns.forEach((b, i) => {
      b.addEventListener("click", () => { if (b.dataset.v !== sel.value) pick(b.dataset.v); });
      b.addEventListener("keydown", e => {
        const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
        if (!step) return; e.preventDefault();
        const n = btns[(i + step + btns.length) % btns.length]; pick(n.dataset.v); n.focus();
      });
    });
    sel.addEventListener("focus", () => (btns.find(b => b.tabIndex === 0) || btns[0]).focus());
  } else {
    const uid = "sx-" + sel.id;
    const trig = make("button", "sx-trig"); trig.type = "button";
    trig.setAttribute("role", "combobox"); trig.setAttribute("aria-haspopup", "listbox"); trig.setAttribute("aria-expanded", "false"); trig.setAttribute("aria-controls", uid);
    if (name) trig.setAttribute("aria-label", name);
    const val = make("i", "sx-val"), chev = make("i", "sx-chev"); chev.innerHTML = SX_CHEV; chev.setAttribute("aria-hidden", "true");
    trig.append(val, chev);
    const list = make("ul", "sx-list"); list.id = uid; list.setAttribute("role", "listbox"); list.hidden = true;
    const items = opts.map((o, i) => {
      const li = make("li", "sx-item"); li.id = uid + "-" + i; li.setAttribute("role", "option"); li.append(document.createTextNode(o.label));
      li.insertAdjacentHTML("beforeend", SX_TICK); return li;
    });
    list.append(...items); wrap.append(trig, list);
    let active = -1;
    const current = () => Math.max(0, opts.findIndex(o => o.value === sel.value));
    render = () => {
      const c = current(); val.textContent = opts[c].label;
      items.forEach((li, i) => { li.classList.toggle("on", i === c); li.setAttribute("aria-selected", String(i === c)); });
    };
    const setActive = i => {
      active = i; items.forEach((li, j) => li.classList.toggle("act", j === i));
      if (items[i]) { trig.setAttribute("aria-activedescendant", items[i].id); items[i].scrollIntoView({ block: "nearest" }); }
      else trig.removeAttribute("aria-activedescendant");
    };
    const isOpen = () => !list.hidden;
    const open = () => {
      if (isOpen()) return; list.hidden = false; wrap.classList.add("open"); trig.setAttribute("aria-expanded", "true");
      const r = trig.getBoundingClientRect(), need = list.offsetHeight + 12;
      wrap.classList.toggle("up", innerHeight - r.bottom < need && r.top > need);
      setActive(current());
    };
    const close = () => { if (!isOpen()) return; list.hidden = true; wrap.classList.remove("open", "up"); trig.setAttribute("aria-expanded", "false"); setActive(-1); };
    const choose = i => { if (opts[i].value !== sel.value) pick(opts[i].value); close(); trig.focus(); };
    trig.addEventListener("click", () => (isOpen() ? close() : open()));
    trig.addEventListener("blur", close);
    trig.addEventListener("keydown", e => {
      const k = e.key;
      if (k === "ArrowDown" || k === "ArrowUp") {
        e.preventDefault(); if (!isOpen()) return open();
        setActive((active + (k === "ArrowDown" ? 1 : -1) + items.length) % items.length);
      } else if (k === "Home" || k === "End") {
        if (!isOpen()) return; e.preventDefault(); setActive(k === "Home" ? 0 : items.length - 1);
      } else if (k === "Enter" || k === " ") {
        e.preventDefault(); if (isOpen()) choose(active < 0 ? current() : active); else open();
      } else if (k === "Escape") {
        if (isOpen()) { e.preventDefault(); e.stopPropagation(); close(); }
      } else if (k === "Tab") close();
    });
    items.forEach((li, i) => {
      li.addEventListener("pointerdown", e => e.preventDefault()); // keep focus on the trigger
      li.addEventListener("mousemove", () => { if (active !== i) setActive(i); });
      li.addEventListener("click", () => choose(i));
    });
    sel.addEventListener("focus", () => trig.focus());
  }
  render();
}
document.querySelectorAll(".fld select").forEach(enhanceSelect);
const fileName = j => (j.title || "document").replace(/[^\w\- ]+/g, "").trim().slice(0, 60) + "." + j.ext;
const canShareFiles = () => !!navigator.canShare && navigator.canShare({ files: [new File([""], "document.pdf", { type: "application/pdf" })] });
async function shareFile(id, j) {
  const r = await api("/api/jobs/" + id + "/download");
  if (!r.ok) return show("That file has expired. Please create it again.", true);
  const file = new File([await r.blob()], fileName(j), { type: j.mime || "application/octet-stream" });
  try { await navigator.share({ files: [file], title: j.title || "Document" }); }
  catch (e) { if (e.name !== "AbortError") show("Sharing didn’t work on this device. Use Download instead.", true); }
}

// Views: switch between making a file and the library.
const VIEW_IDS = ["viewMake", "viewLibrary"];
function showView(id) {
  for (const v of VIEW_IDS) $("#" + v).classList.toggle("hide", v !== id);
  document.querySelectorAll(".view").forEach(b => { const on = b.dataset.view === id; b.classList.toggle("on", on); b.setAttribute("aria-pressed", String(on)); });
  if (id === "viewLibrary") { loadLibrary(); loadRecipes(); if (signedIn && !saved.profile) loadProfile(); }
}
document.querySelectorAll(".view").forEach(b => b.addEventListener("click", () => showView(b.dataset.view)));

// Library
async function loadLibrary() {
  const list = $("#libList"), msg = $("#libEmpty");
  const first = !list.children.length;   // placeholders only on a first load, so a delete never flashes them
  if (first) { list.replaceChildren(...[0, 1, 2].map(libSkeleton)); list.setAttribute("aria-busy", "true"); msg.classList.add("hide"); }
  try {
    const r = await api("/api/library"), j = await r.json().catch(() => ({}));
    if (!r.ok) { list.replaceChildren(); say(msg, j.error || "Your library couldn’t load. Please try again.", true); msg.classList.remove("hide"); return; }
    list.replaceChildren(...j.items.map(libItem));
    list.classList.toggle("fresh", first && j.items.length > 0);
    say(msg, j.items.length ? "" : "Nothing here yet. Files you make will appear here for 90 days.", false);
    msg.classList.toggle("hide", j.items.length > 0);
  } finally {
    list.removeAttribute("aria-busy");
    if (list.querySelector(".sk")) list.replaceChildren();   // never leave placeholders behind if the request fails
  }
}
function libSkeleton() {
  const li = document.createElement("li"); li.className = "sk"; li.setAttribute("aria-hidden", "true");
  const meta = document.createElement("span"); meta.className = "meta";
  for (const w of ["sk-a", "sk-b"]) { const i = document.createElement("i"); i.className = "sk-line " + w; meta.append(i); }
  const act = document.createElement("i"); act.className = "sk-btn";
  li.append(meta, act); return li;
}
function libItem(it) {
  const li = document.createElement("li");
  const meta = document.createElement("span"); meta.className = "meta";
  const b = document.createElement("b"); b.textContent = it.title || "Document";
  const s = document.createElement("small");
  s.textContent = (EXT_NAME[it.ext] || "File") + (it.count > 1 ? ", " + it.count + " files" : "") + ", made " + new Date(it.createdAt).toLocaleDateString() + ". Kept until " + new Date(it.expiresAt).toLocaleDateString() + ".";
  meta.append(b, s);
  const acts = document.createElement("span"); acts.className = "fctl";
  const dl = document.createElement("button"); dl.type = "button"; dl.className = "btn outline sm"; dl.textContent = "Download";
  dl.addEventListener("click", () => libDownload(it));
  const del = document.createElement("button"); del.type = "button"; del.className = "del"; del.textContent = "Delete";
  del.addEventListener("click", () => libDelete(it));
  acts.append(dl, del); li.append(meta, acts); return li;
}
async function libDownload(it) {
  const r = await api("/api/library/" + it.id + "/download");
  if (!r.ok) return say($("#libEmpty"), "That file couldn’t be downloaded. Please try again.", true);
  const a = document.createElement("a"); a.href = URL.createObjectURL(await r.blob()); a.download = fileName(it); a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
}
async function libDelete(it) {
  if (!(await askConfirm({ title: "Delete this file?", body: "“" + (it.title || "This file") + "” will be removed from your library for good.", confirm: "Delete file", cancel: "Keep it" }))) return;
  const r = await api("/api/library/" + it.id, { method: "DELETE" });
  if (!r.ok) say($("#libEmpty"), "That file couldn’t be deleted. Please try again.", true);
  loadLibrary();
}

// Delete everything
$("#delAll").addEventListener("click", async () => {
  if (!(await askConfirm({ title: "Delete all your data?", body: "Your library, request history, saved details, saved signature and saved recipes will be permanently removed. This can’t be undone.", confirm: "Delete everything", cancel: "Keep my data" }))) return;
  const r = await api("/api/me/data", { method: "DELETE" });
  if (!r.ok) return say($("#delMsg"), "Your data couldn’t be deleted. Please try again.", true);
  say($("#delMsg"), "All your data has been deleted.", false);
  profSigFile = null; loadLibrary(); loadHistory(); loadProfile(); loadRecipes();
});

// ---------- saved details, saved signature and recipes (signed-in users; stored by /api/profile and /api/recipes) ----------
const NO_PROFILE = "Your saved details couldn’t load. Please try again in a few minutes.";
const profField = k => $("#prof" + k[0].toUpperCase() + k.slice(1));
const PROFILE_FIELDS = ["name", "address", "phone", "email"];
let profSigFile = null; // a new signature picture chosen but not saved yet

// Shows the saved-data controls on the "Make a file" page only when there is something to use.
function syncSavedUI() {
  const p = saved.profile, hasDetails = !!(p && (p.name || p.address || p.phone || p.email)), hasSig = !!(p && p.hasSignature);
  $("#rowDetails").classList.toggle("hide", !(signedIn && hasDetails));
  $("#rowSavedSig").classList.toggle("hide", !(signedIn && hasSig && !state.sig));
  $("#recipeSave").classList.toggle("hide", !signedIn);
  if (!(signedIn && hasDetails)) $("#useDetails").checked = false;
}
async function loadProfile() {
  if (!signedIn) return;
  const msg = $("#profMsg");
  try {
    const r = await api("/api/profile"), j = await r.json().catch(() => ({}));
    if (!r.ok) { saved.profile = null; say(msg, j.error || NO_PROFILE, true); syncSavedUI(); return; }
    const p = j.profile || { name: "", address: "", phone: "", email: "", hasSignature: false };
    saved.profile = p;
    for (const k of PROFILE_FIELDS) profField(k).value = p[k] || "";
    say(msg, "", false);
    await showSavedSig(!!p.hasSignature);
  } catch { saved.profile = null; say(msg, NO_PROFILE, true); }
  syncSavedUI();
}
async function showSavedSig(has) {
  const img = $("#profSigImg"), st = $("#profSigState");
  if (saved.sigUrl) { URL.revokeObjectURL(saved.sigUrl); saved.sigUrl = null; }
  img.classList.add("hide"); $("#profSigDel").classList.toggle("hide", !has);
  st.textContent = has ? "Saved." : "None saved yet.";
  if (!has) return;
  try {
    const r = await api("/api/profile/signature"); if (!r.ok) return;
    saved.sigUrl = URL.createObjectURL(await r.blob()); img.src = saved.sigUrl; img.classList.remove("hide");
  } catch { /* the preview is only a convenience: the signature itself is still saved */ }
}
$("#profSigPick").addEventListener("click", () => $("#profSig").click());
$("#profSig").addEventListener("change", () => {
  const f = $("#profSig").files[0], msg = $("#profMsg"); $("#profSig").value = "";
  if (!f) return;
  if (!["image/png", "image/jpeg"].includes(f.type)) return say(msg, "Use a PNG or JPG picture for your signature.", true);
  if (f.size > MAX_BYTES) return say(msg, "That picture is " + prettySize(f.size) + ". Use one under 8 MB.", true);
  profSigFile = f; $("#profSigState").textContent = "Ready to save: " + f.name;
  say(msg, "Press “Save details” to keep it.", false);
});
$("#profSave").addEventListener("click", async () => {
  const msg = $("#profMsg"), btn = $("#profSave"); btn.disabled = true; say(msg, "Saving…", false);
  try {
    const fd = new FormData();
    for (const k of PROFILE_FIELDS) fd.append(k, profField(k).value);
    if (profSigFile) fd.append("sig", profSigFile);
    const r = await api("/api/profile", { method: "PUT", body: fd }), j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || "Your details couldn’t be saved. Please try again.");
    profSigFile = null; await loadProfile(); say(msg, "Saved.", false);
  } catch (e) { say(msg, e.message || "Your details couldn’t be saved. Please try again.", true); }
  finally { btn.disabled = false; }
});
$("#profSigDel").addEventListener("click", async () => {
  if (!(await askConfirm({ title: "Remove your saved signature?", body: "It will be deleted from your account. You can add a new one at any time.", confirm: "Remove signature", cancel: "Keep it" }))) return;
  const r = await api("/api/profile/signature", { method: "DELETE" });
  if (!r.ok) return say($("#profMsg"), "Your signature couldn’t be removed. Please try again.", true);
  profSigFile = null; await loadProfile(); say($("#profMsg"), "Signature removed.", false);
});

// Recipes: a saved task, file type and instructions (never files).
async function loadRecipes() {
  if (!signedIn) return;
  const list = $("#recipeList"), msg = $("#recipeEmpty");
  const fail = text => { list.replaceChildren(); say(msg, text, true); msg.classList.remove("hide"); };
  try {
    const r = await api("/api/recipes"), j = await r.json().catch(() => ({}));
    if (!r.ok) return fail(j.error || "Your recipes couldn’t load. Please try again.");
    list.replaceChildren(...j.items.map(recipeItem));
    say(msg, j.items.length ? "" : "No recipes yet.", false);
    msg.classList.toggle("hide", j.items.length > 0);
  } catch { fail("Your recipes couldn’t load. Please try again."); }
}
function recipeItem(rc) {
  const li = document.createElement("li");
  const meta = document.createElement("span"); meta.className = "meta";
  const b = document.createElement("b"); b.textContent = rc.name || "Recipe";
  const s = document.createElement("small"); s.textContent = (LABEL[rc.template] || rc.template) + ", " + (FORMAT_NAME[rc.format] || rc.format);
  meta.append(b, s);
  const acts = document.createElement("span"); acts.className = "fctl";
  const use = document.createElement("button"); use.type = "button"; use.className = "btn outline sm"; use.textContent = "Use";
  use.addEventListener("click", () => useRecipe(rc));
  const del = document.createElement("button"); del.type = "button"; del.className = "del"; del.textContent = "Delete";
  del.addEventListener("click", () => deleteRecipe(rc));
  acts.append(use, del); li.append(meta, acts); return li;
}
function useRecipe(rc) {
  const radio = document.querySelector(`input[name=t][value="${CSS.escape(String(rc.template))}"]`);
  if (!radio) { const m = $("#recipeEmpty"); say(m, "That recipe’s task isn’t available any more.", true); m.classList.remove("hide"); return; }
  showView("viewMake");
  radio.checked = true; radio.dispatchEvent(new Event("change")); // the same path as choosing the task by hand
  const f = document.querySelector(`input[name=f][value="${CSS.escape(String(rc.format))}"]`);
  if (f) { f.checked = true; f.dispatchEvent(new Event("change")); }
  const n = $("#notes"); n.value = rc.notes || ""; n.dispatchEvent(new Event("input"));
  tick(); saveDraft();
}
async function deleteRecipe(rc) {
  if (!(await askConfirm({ title: "Delete this recipe?", body: "“" + (rc.name || "This recipe") + "” will be removed for good.", confirm: "Delete recipe", cancel: "Keep it" }))) return;
  const r = await api("/api/recipes/" + encodeURIComponent(rc.id), { method: "DELETE" });
  if (!r.ok) { const m = $("#recipeEmpty"); say(m, "That recipe couldn’t be deleted. Please try again.", true); m.classList.remove("hide"); }
  loadRecipes();
}
async function saveRecipe() {
  const msg = $("#recipeMsg"), btn = $("#recipeBtn"), name = $("#recipeName").value.trim();
  if (!state.task || state.task === "sign") return say(msg, "Choose a task first.", true);
  if (!name) return say(msg, "Give your recipe a name.", true);
  btn.disabled = true; say(msg, "Saving…", false);
  try {
    const r = await api("/api/recipes", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name, template: state.task, format: fmtValue(), notes: $("#notes").value }) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || "Your recipe couldn’t be saved. Please try again.");
    $("#recipeName").value = ""; say(msg, "Recipe saved. Find it in My library.", false); loadRecipes();
  } catch (e) { say(msg, e.message || "Your recipe couldn’t be saved. Please try again.", true); }
  finally { btn.disabled = false; }
}
$("#recipeBtn").addEventListener("click", saveRecipe);
$("#recipeName").addEventListener("keydown", e => { if (e.key === "Enter") { e.preventDefault(); saveRecipe(); } });

// Gentle scroll reveal for the "How it works" steps. Progressive: without IntersectionObserver, or with reduced motion, nothing is hidden.
(() => {
  if (!("IntersectionObserver" in window) || matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  const items = document.querySelectorAll(".steps li");
  if (!items.length) return;
  document.documentElement.classList.add("reveal-on");
  const io = new IntersectionObserver(es => es.forEach(e => { if (e.isIntersecting) { e.target.classList.add("in"); io.unobserve(e.target); } }), { rootMargin: "0px 0px -8% 0px", threshold: 0.15 });
  items.forEach((el, i) => { el.style.setProperty("--d", i * 80 + "ms"); io.observe(el); });
  setTimeout(() => items.forEach(el => el.classList.add("in")), 5000);   // safety net: never leave content hidden
})();