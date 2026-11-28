// Doc Helper front end. Talks to the same /api routes as before; no inline scripts, so the strict CSP still holds.
const $ = s => document.querySelector(s);
const themeVar = n => getComputedStyle(document.documentElement).getPropertyValue(n).trim();
const MAX_BYTES = 8 * 1024 * 1024;

$("#yr").textContent = new Date().getFullYear();

// header: wordmark settles into a solid bar once the page scrolls
const navBar = $("#nav");
const onScroll = () => navBar.classList.toggle("scrolled", window.scrollY > 24);
addEventListener("scroll", onScroll, { passive: true }); onScroll();
const state = { task: null, files: [], docs: [], sig: null, cleaning: false, busy: false };

// ---------- icons (static strings written here, never user input) ----------
const ICONS = {
  check: '<path d="m5 12.5 4.5 4.5L19 7.5"/>',
  alert: '<circle cx="12" cy="12" r="9"/><path d="M12 8v5M12 16.5h.01"/>',
  pdf: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/>',
};
const svg = name => `<svg viewBox="0 0 24 24" aria-hidden="true">${ICONS[name]}</svg>`;

// ---------- task list ----------
const TASKS = [
  ["From a picture", [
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
  translate: "Which language? For example: English",
  advice: "Tell us about your business and what you need help with",
  custom: "Describe exactly what you want",
};
const OPTIONAL_PICTURE = ["advice", "custom"];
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
function tick() {}
document.querySelectorAll("input[name=f]").forEach(r => r.addEventListener("change", tick));

function pick(e) {
  state.task = e.target.value;
  const sign = state.task === "sign";
  $("#imgForm").classList.toggle("hide", sign);
  $("#signForm").classList.toggle("hide", !sign);
  $("#go").classList.remove("hide");
  if (!sign) {
    document.querySelector(`input[name=f][value=${e.target.dataset.fmt || "docx"}]`).checked = true;
    const optional = OPTIONAL_PICTURE.includes(state.task);
    $("#picT").innerHTML = '<span class="num">3</span>' + (optional ? "Your files (optional)" : "Your files");
    $("#notesT").innerHTML = '<span class="num">4</span>' + (optional ? "Tell us more" : HINT[state.task] ? "One more thing" : "Anything else? (optional)");
    $("#notes").placeholder = HINT[state.task] || "For example: keep it formal, it’s for my landlord";
  }
  $("#go").textContent = sign ? "Sign my documents" : "Generate document";
  $("#out").innerHTML = "";
  tick();
  // take the customer straight to the next step instead of leaving them to scroll
  const next = $(sign ? "#signForm" : "#imgForm");
  const calm = matchMedia("(prefers-reduced-motion: reduce)").matches;
  requestAnimationFrame(() => next.scrollIntoView({ behavior: calm ? "auto" : "smooth", block: "start" }));
}

// ---------- messages ----------
function show(message, isError) {
  const out = $("#out"); out.innerHTML = "";
  if (isError) {
    const d = document.createElement("div"); d.className = "err"; d.setAttribute("role", "alert");
    const i = document.createElement("span"); i.innerHTML = svg("alert"); i.firstChild.setAttribute("width", "20"); i.firstChild.setAttribute("height", "20");
    i.firstChild.setAttribute("fill", "none"); i.firstChild.setAttribute("stroke", "currentColor"); i.firstChild.setAttribute("stroke-width", "2");
    const t = document.createElement("span"); t.textContent = message; d.append(i, t); out.append(d);
  } else {
    const d = document.createElement("div"); d.className = "working";
    const p = document.createElement("p"); const sp = document.createElement("span"); sp.className = "spin"; sp.setAttribute("aria-hidden", "true");
    const t = document.createElement("span"); t.textContent = message; p.append(sp, t);
    const bar = document.createElement("div"); bar.className = "bar"; d.append(p, bar); out.append(d);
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
function setupMulti(root, input, { types, totalMax, onChange }) {
  const list = root.querySelector(".flist"), note = root.querySelector(".fnote");
  let items = []; // { file, url }
  const total = () => items.reduce((n, i) => n + i.file.size, 0);
  const sync = () => { onChange(items.map(i => i.file)); render(); };
  const btn = (text, label, fn, cls, off) => {
    const b = document.createElement("button"); b.type = "button"; b.textContent = text; b.setAttribute("aria-label", label); if (cls) b.className = cls; b.disabled = !!off; b.addEventListener("click", fn); return b;
  };
  function render() {
    root.classList.toggle("has", items.length > 0);
    list.replaceChildren(...items.map((it, i) => {
      const li = document.createElement("li"), pdf = it.file.type === "application/pdf";
      const idx = document.createElement("span"); idx.className = "idx"; idx.textContent = String(i + 1);
      const img = document.createElement("img"); img.alt = ""; img.className = "thumb" + (pdf ? " pdf" : ""); img.src = pdf ? pdfThumb() : it.url;
      const meta = document.createElement("span"); meta.className = "meta";
      const b = document.createElement("b"); b.className = "fname"; b.textContent = it.file.name;
      const sm = document.createElement("small"); sm.className = "fsize"; sm.textContent = prettySize(it.file.size); meta.append(b, sm);
      const ctl = document.createElement("span"); ctl.className = "fctl";
      if (items.length > 1) ctl.append(btn("↑", "Move " + it.file.name + " earlier", () => move(i, -1), "", i === 0), btn("↓", "Move " + it.file.name + " later", () => move(i, 1), "", i === items.length - 1));
      ctl.append(btn("Remove", "Remove " + it.file.name, () => remove(i), "del"));
      li.append(idx, img, meta, ctl); return li;
    }));
    note.textContent = items.length ? items.length + " of " + MAX_FILES + " files, " + prettySize(total()) + " in total." + (items.length > 1 ? " They are used in this order." : "") : "";
  }
  function move(i, d) { [items[i], items[i + d]] = [items[i + d], items[i]]; sync(); }
  function remove(i) { const [it] = items.splice(i, 1); if (it.url) URL.revokeObjectURL(it.url); sync(); }
  function add(files) {
    const problems = []; let added = 0;
    for (const f of files) {
      if (items.some(i => i.file.name === f.name && i.file.size === f.size && i.file.lastModified === f.lastModified)) continue; // already added
      if (!types.includes(f.type)) { problems.push("“" + f.name + "” isn’t a supported type."); continue; }
      if (f.size > MAX_BYTES) { problems.push("“" + f.name + "” is " + prettySize(f.size) + ", over the 8 MB limit."); continue; }
      if (items.length >= MAX_FILES) { problems.push("You can add up to " + MAX_FILES + " files at a time."); break; }
      if (total() + f.size > totalMax) { problems.push("“" + f.name + "” would take the total over " + prettySize(totalMax) + "."); continue; }
      items.push({ file: f, url: f.type === "application/pdf" ? null : URL.createObjectURL(f) }); added++;
    }
    if (added) { sync(); if (!problems.length) $("#out").innerHTML = ""; }
    if (problems.length) show([...new Set(problems)].join(" "), true);
  }
  function clear() { items.forEach(i => i.url && URL.revokeObjectURL(i.url)); items = []; input.value = ""; sync(); }
  input.addEventListener("change", () => { add([...input.files]); input.value = ""; }); // state lives in `items`, so the same file can be picked again
  [["dragenter", true], ["dragover", true], ["dragleave", false], ["drop", false]].forEach(([ev, on]) => root.addEventListener(ev, e => { e.preventDefault(); root.querySelector(".drop").classList.toggle("over", on); }));
  root.addEventListener("drop", e => add([...(e.dataTransfer?.files || [])]));
  render();
  return { add, clear };
}
const picBox = setupMulti($("#dPic"), $("#pic"), { types: ["image/png", "image/jpeg", "image/webp", "application/pdf"], totalMax: 14 * 1024 * 1024, onChange: f => { state.files = f; tick(); } });
const docBox = setupMulti($("#dDoc"), $("#doc"), { types: ["application/pdf", "image/png", "image/jpeg"], totalMax: 30 * 1024 * 1024, onChange: f => { state.docs = f; tick(); } });
// paste a screenshot or copied picture straight into whichever step is open
document.addEventListener("paste", e => {
  const fs = [...(e.clipboardData?.files || [])]; if (!fs.length || state.busy) return;
  if (!$("#imgForm").classList.contains("hide")) picBox.add(fs); else if (!$("#signForm").classList.contains("hide")) docBox.add(fs);
});
setupDrop($("#dSig"), $("#sig"), ["image/png", "image/jpeg"], f => { state.sig = f; $("#prev").innerHTML = ""; tick(); if (f && $("#clean").checked) cleanSignature(f); });

async function cleanSignature(original) {
  state.cleaning = true; show("Cleaning up your signature…");
  try {
    const fd = new FormData(); fd.append("sig", original);
    const r = await api("/api/clean-signature", { method: "POST", body: fd });
    if (!r.ok) throw new Error((await r.json()).error);
    const blob = await r.blob();
    state.sig = new File([blob], "signature.png", { type: "image/png" });
    const img = document.createElement("img"); img.src = URL.createObjectURL(blob); img.alt = "Cleaned signature"; img.className = "sigprev";
    const t = document.createElement("p"); t.textContent = "This cleaned signature will be used:";
    $("#prev").replaceChildren(t, img); $("#out").innerHTML = "";
  } catch (err) {
    state.sig = null;
    show((err.message || "We couldn’t read that picture.") + " Try a clearer photo, or untick “Clean up my signature” to use it as it is.", true);
  } finally { state.cleaning = false; tick(); }
}
$("#clean").addEventListener("change", () => {
  $("#prev").innerHTML = "";
  const original = $("#sig").files[0];
  if (original) { state.sig = original; if ($("#clean").checked) cleanSignature(original); }
  tick();
});

// ---------- create / sign ----------
$("#go").addEventListener("click", async () => {
  if (state.busy) return;
  const fd = new FormData(); let url;
  if (state.task === "sign") {
    if (state.cleaning) return show("Still cleaning your signature. One moment…");
    if (!state.docs.length || !state.sig) return show("Add at least one document and your signature picture first.", true);
    state.docs.forEach(d => fd.append("doc", d)); fd.append("sig", state.sig);
    fd.append("page", $("#pgn").value || $("#pg").value); fd.append("position", $("#pos").value); fd.append("size", $("#sz").value);
    url = "/api/sign";
  } else {
    const optional = OPTIONAL_PICTURE.includes(state.task);
    if (!optional && !state.files.length) return show("Add at least one file first.", true);
    if (optional && !$("#notes").value.trim()) return show("Tell us what you need in the box.", true);
    state.files.forEach(f => fd.append("image", f));
    fd.append("template", state.task); fd.append("format", fmtValue()); fd.append("notes", $("#notes").value);
    url = "/api/jobs";
  }
  setBusy(true); show("Working on it…");
  try {
    const r = await api(url, { method: "POST", body: fd }), j = await r.json();
    if (!r.ok) throw new Error(j.error);
    poll(j.id);
  } catch (e) { show(e.message || "Something went wrong. Please try again.", true); setBusy(false); }
});
function setBusy(b) { state.busy = b; $("#go").disabled = b; }

async function poll(id, misses = 0) {
  let j;
  try {
    const r = await api("/api/jobs/" + id); j = await r.json();
    if (!r.ok) throw new Error(j.error || "Request failed");
  } catch (e) {
    if (misses < 3) return setTimeout(() => poll(id, misses + 1), 2000); // brief network blips are retried
    setBusy(false); return show("We lost the connection. Check your internet and try again.", true);
  }
  if (j.status === "working") { show(j.step || "Working on it…"); return setTimeout(() => poll(id), 1500); }
  setBusy(false);
  if (j.status !== "done") return show(j.error || "Something went wrong. Please try again.", true);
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
  dl.addEventListener("click", () => download(id, j));
  const again = document.createElement("button"); again.type = "button"; again.className = "btn outline"; again.textContent = "Make another";
  again.addEventListener("click", resetForm);
  acts.append(dl, again); box.append(badge, tag, h, s);
  if (j.note) { const n = document.createElement("p"); n.className = "note"; n.textContent = j.note; box.append(n); }
  box.append(acts);
  $("#out").replaceChildren(box); dl.focus();
}
function resetForm() {
  picBox.clear(); docBox.clear(); { const el = $("#sig"); el.value = ""; el.dispatchEvent(new Event("change")); }
  $("#notes").value = ""; $("#pgn").value = ""; $("#prev").innerHTML = ""; $("#out").innerHTML = "";
  document.querySelectorAll("input[name=t]").forEach(r => (r.checked = false));
  state.task = null; state.files = []; state.docs = []; state.sig = null;
  $("#imgForm").classList.add("hide"); $("#signForm").classList.add("hide"); $("#go").classList.add("hide");
  tick(); $("#start").scrollIntoView({ behavior: "smooth" });
}

const CLERK_LOOK = { variables: { colorPrimary: themeVar("--ink"), colorText: themeVar("--ink"), colorBackground: themeVar("--bg"), borderRadius: "0.875rem", fontFamily: "Figtree, system-ui, sans-serif" },
  elements: { userButtonAvatarBox: { backgroundColor: themeVar("--ink"), color: themeVar("--bg") }, avatarBox: { backgroundColor: themeVar("--ink"), color: themeVar("--bg") } } };

const AUTH_LOOK = { ...CLERK_LOOK, variables: { ...CLERK_LOOK.variables, colorBackground: themeVar("--paper"), colorInputBackground: themeVar("--bg"), colorInputText: themeVar("--ink"), borderRadius: "0.875rem", fontSize: "0.875rem" },
  elements: { rootBox: { width: "100%" }, cardBox: { width: "100%", boxShadow: "none", border: "none", background: "transparent" }, card: { boxShadow: "none", border: "none", background: "transparent", padding: "0", gap: "20px" },
    header: { display: "none" }, footer: { background: "transparent" }, footerAction: { display: "none" },
    formButtonPrimary: { borderRadius: "999px", textTransform: "none", letterSpacing: "0", fontSize: "13px", fontWeight: 600, padding: "13px 22px", boxShadow: "none" },
    socialButtonsBlockButton: { boxShadow: "none", border: "1px solid " + themeVar("--line-strong") }, formFieldInput: { boxShadow: "none" } } };

// Account: a plain initial in a green circle with a small menu (manage account, sign out)
function mountAccount() {
  const box = $("#acct"), u = Clerk.user;
  const initial = ((u && (u.firstName || (u.primaryEmailAddress && u.primaryEmailAddress.emailAddress))) || "?").trim().charAt(0).toUpperCase();
  box.innerHTML = "";
  const btn = document.createElement("button");
  btn.type = "button"; btn.className = "avatar"; btn.textContent = initial;
  btn.setAttribute("aria-label", "Account menu"); btn.setAttribute("aria-haspopup", "menu"); btn.setAttribute("aria-expanded", "false");
  const menu = document.createElement("div");
  menu.className = "acct-menu hide"; menu.setAttribute("role", "menu");
  const item = (label, fn) => { const b = document.createElement("button"); b.type = "button"; b.setAttribute("role", "menuitem"); b.textContent = label; b.addEventListener("click", () => { close(); fn(); }); return b; };
  const close = () => { menu.classList.add("hide"); btn.setAttribute("aria-expanded", "false"); };
  menu.append(item("Manage account", () => Clerk.openUserProfile({ appearance: CLERK_LOOK })), item("Sign out", () => Clerk.signOut()));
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
    const li = document.createElement("li"); if (i.status === "error") li.className = "bad";
    const what = i.kind === "sign" ? "Signed document" : LABEL[i.template] || "Request";
    const fmt = i.kind === "sign" ? "" : " (" + ({ docx: "Word", xlsx: "Excel" }[i.format] || "PDF") + ")";
    li.textContent = what + fmt + ", " + new Date(i.createdAt).toLocaleDateString() + (i.status === "error" ? ", failed" : "");
    ul.append(li);
  }
}
$("#clr").addEventListener("click", async () => { await api("/api/history", { method: "DELETE" }); loadHistory(); });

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
    const on = !!Clerk.isSignedIn;
    $("#app").classList.toggle("hide", !on); $("#auth").classList.toggle("hide", on);
    $("#acct").classList.toggle("hide", !on); $("#signin-link").classList.toggle("hide", on);
    if (on) { mountAccount(); loadHistory(); }
    else {
      const box = $("#auth-box"), tabs = document.querySelectorAll("#auth [data-mode]");
      const show = m => {
        for (const un of [Clerk.unmountSignIn, Clerk.unmountSignUp]) try { un.call(Clerk, box); } catch {}
        tabs.forEach(b => { const o = b.dataset.mode === m; b.classList.toggle("on", o); b.setAttribute("aria-selected", o); });
        $("#auth-title").textContent = m === "in" ? "Welcome back" : "Create your account";
        $("#auth-note").textContent = m === "in" ? "" : "Free to start.";
        (m === "in" ? Clerk.mountSignIn : Clerk.mountSignUp).call(Clerk, box, { appearance: AUTH_LOOK, routing: "virtual" });
      };
      tabs.forEach(b => b.addEventListener("click", () => show(b.dataset.mode))); show("in");
    }
    Clerk.addListener(e => { if (!!e.user !== on) location.reload(); });
  } catch {
    $("#auth-note").textContent = "Sign-in couldn’t load. Check the Clerk keys in .env, then refresh this page.";
    $("#auth-note").className = "hint err";
  }
})();