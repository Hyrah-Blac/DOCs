// Library, business details, saved signature and recipes for signed-in users.
// Stored in MongoDB (files in GridFS). Finished files are kept for 90 days, then deleted automatically.
// "Delete my data" removes everything here. Nothing is shared between users.
import express from "express";
import mongoose from "mongoose";
import { audit, log } from "./security.js";
import { clearHistory } from "./db.js";

const DAY = 86400e3, KEEP_DAYS = 90, MAX_RECIPES = 20;
const NO_DB = "Your library needs the database, which isn’t connected right now. Please try again in a few minutes.";
export const ready = () => mongoose.connection.readyState === 1;

// Indexes for the queries that run on every visit (a user's library) and for the hourly expiry sweep. Safe to run again on every start.
export async function ensureIndexes() {
  const db = mongoose.connection.db;
  await db.collection("outputs.files").createIndex({ "metadata.clerkId": 1, uploadDate: -1 });
  await db.collection("outputs.files").createIndex({ "metadata.expiresAt": 1 });
  await db.collection("signatures.files").createIndex({ "metadata.clerkId": 1 });
}
const bucket = name => new mongoose.mongo.GridFSBucket(mongoose.connection.db, { bucketName: name });
const oid = id => (mongoose.isValidObjectId(id) ? new mongoose.mongo.ObjectId(String(id)) : null);
const clip = (v, n) => String(v ?? "").trim().slice(0, n);

const Profile = mongoose.models.Profile || mongoose.model("Profile", new mongoose.Schema({
  clerkId: { type: String, required: true, unique: true },
  name: String, address: String, phone: String, email: String, signatureId: String,
  updatedAt: { type: Date, default: Date.now },
}));
const Recipe = mongoose.models.Recipe || mongoose.model("Recipe", new mongoose.Schema({
  clerkId: { type: String, required: true, index: true },
  name: String, template: String, format: String, notes: String,
  createdAt: { type: Date, default: Date.now },
}).index({ clerkId: 1, createdAt: -1 }));

// Errors in async routes must reach the client as a 500, not crash the process.
const wrap = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(e => {
  log("error", "library request failed", { requestId: req.id, error: String(e?.message || e) });
  if (!res.headersSent) res.status(500).json({ error: "Something went wrong. Please try again." });
});

function putFile(bucketName, buffer, filename, metadata) {
  return new Promise((resolve, reject) => {
    const up = bucket(bucketName).openUploadStream(filename, { metadata });
    up.once("error", reject);
    up.once("finish", () => resolve(String(up.id)));
    up.end(buffer);
  });
}
// Returns the file only if it belongs to this user.
async function getFile(bucketName, id, clerkId) {
  const _id = oid(id); if (!_id) return null;
  const [doc] = await bucket(bucketName).find({ _id, "metadata.clerkId": clerkId }).limit(1).toArray();
  if (!doc) return null;
  const chunks = [];
  for await (const c of bucket(bucketName).openDownloadStream(_id)) chunks.push(c);
  return { buffer: Buffer.concat(chunks), meta: doc.metadata || {} };
}
async function dropFile(bucketName, id, clerkId) {
  const _id = oid(id); if (!_id) return false;
  const [doc] = await bucket(bucketName).find({ _id, "metadata.clerkId": clerkId }).limit(1).toArray();
  if (!doc) return false;
  await bucket(bucketName).delete(_id);
  return true;
}

// Called for every finished file. Returns null when the database is off, so the app still works without it.
export async function keepOutput(clerkId, { buffer, title, ext, mime, count, kind }) {
  if (!ready() || !clerkId) return null;
  const expiresAt = new Date(Date.now() + KEEP_DAYS * DAY);
  return putFile("outputs", buffer, `${title}.${ext}`.slice(0, 140), { clerkId, title, ext, mime, count, kind, expiresAt });
}

// Replaces a saved output with its edited version (used when the user fixes a result before downloading).
export async function replaceOutput(clerkId, oldId, out) {
  if (oldId) await dropFile("outputs", oldId, clerkId).catch(() => {});
  return keepOutput(clerkId, out);
}

// Business details added to a new document when the user ticks "Add my details".
export async function profileNotes(clerkId) {
  if (!ready()) return "";
  const p = await Profile.findOne({ clerkId }).lean();
  if (!p) return "";
  const parts = [p.name && "name " + p.name, p.address && "address " + p.address, p.phone && "phone " + p.phone, p.email && "email " + p.email].filter(Boolean);
  return parts.length ? "Sender details (use exactly as given, only where the task needs them): " + parts.join("; ") : "";
}

// The saved signature, in the same shape the signing code expects from an upload.
export async function savedSignature(clerkId) {
  if (!ready()) return null;
  const p = await Profile.findOne({ clerkId }).lean();
  if (!p?.signatureId) return null;
  const f = await getFile("signatures", p.signatureId, clerkId);
  return f ? { buffer: f.buffer, mimetype: f.meta.mime || "image/png", originalname: "signature.png" } : null;
}

// Removes files past their 90 days. Runs hourly.
export async function sweepExpired() {
  if (!ready()) return 0;
  const old = await bucket("outputs").find({ "metadata.expiresAt": { $lt: new Date() } }, { projection: { _id: 1 } }).toArray();
  for (const d of old) await bucket("outputs").delete(d._id).catch(() => {});
  return old.length;
}

export function mountLibrary(app, { needUser, limit, upload, checkFiles, OK, templates = [], formats = [] }) {
  const guard = (_req, res, next) => (ready() ? next() : res.status(503).json({ error: NO_DB }));
  const read = limit("lib-read", { windowMs: 60_000, max: 60 });
  const write = limit("lib-write", { windowMs: 60_000, max: 20 });
  const profileUpload = upload.fields([{ name: "sig", maxCount: 1 }]);

  // ----- library of finished files -----
  app.get("/api/library", read, needUser, guard, wrap(async (req, res) => {
    const docs = await bucket("outputs").find({ "metadata.clerkId": req.uid }).sort({ uploadDate: -1 }).limit(200).toArray();
    res.json({ items: docs.map(d => ({ id: String(d._id), title: d.metadata.title, ext: d.metadata.ext, kind: d.metadata.kind, count: d.metadata.count, createdAt: d.uploadDate, expiresAt: d.metadata.expiresAt })) });
  }));
  app.get("/api/library/:id/download", read, needUser, guard, wrap(async (req, res) => {
    const f = await getFile("outputs", req.params.id, req.uid);
    if (!f) return res.status(404).json({ error: "That file has been deleted." });
    audit(req, "library.download");
    res.set({ "Content-Type": f.meta.mime || "application/octet-stream", "Content-Disposition": `attachment; filename="document.${f.meta.ext || "bin"}"` });
    res.send(f.buffer);
  }));
  app.delete("/api/library/:id", write, needUser, guard, wrap(async (req, res) => {
    if (!(await dropFile("outputs", req.params.id, req.uid))) return res.status(404).json({ error: "That file has been deleted." });
    audit(req, "library.delete");
    res.json({ ok: true });
  }));

  // ----- business details and saved signature -----
  app.get("/api/profile", read, needUser, guard, wrap(async (req, res) => {
    const p = await Profile.findOne({ clerkId: req.uid }).lean();
    res.json({ profile: p ? { name: p.name || "", address: p.address || "", phone: p.phone || "", email: p.email || "", hasSignature: !!p.signatureId } : null });
  }));
  app.put("/api/profile", write, needUser, guard, profileUpload, checkFiles({ sig: /^image\/(png|jpeg)$/ }), wrap(async (req, res) => {
    const fields = { name: clip(req.body.name, 120), address: clip(req.body.address, 300), phone: clip(req.body.phone, 40), email: clip(req.body.email, 120), updatedAt: new Date() };
    const sig = req.files?.sig?.[0];
    if (sig) {
      const old = await Profile.findOne({ clerkId: req.uid }).lean();
      if (old?.signatureId) await dropFile("signatures", old.signatureId, req.uid);
      fields.signatureId = await putFile("signatures", sig.buffer, "signature", { clerkId: req.uid, mime: sig.mimetype });
    }
    await Profile.updateOne({ clerkId: req.uid }, { $set: fields }, { upsert: true });
    audit(req, "profile.save", { signature: !!sig });
    res.json({ ok: true });
  }));
  app.get("/api/profile/signature", read, needUser, guard, wrap(async (req, res) => {
    const p = await Profile.findOne({ clerkId: req.uid }).lean();
    const f = p?.signatureId ? await getFile("signatures", p.signatureId, req.uid) : null;
    if (!f) return res.status(404).json({ error: "No signature saved yet." });
    res.set("Content-Type", f.meta.mime || "image/png").send(f.buffer);
  }));
  app.delete("/api/profile/signature", write, needUser, guard, wrap(async (req, res) => {
    const p = await Profile.findOne({ clerkId: req.uid }).lean();
    if (p?.signatureId) {
      await dropFile("signatures", p.signatureId, req.uid);
      await Profile.updateOne({ clerkId: req.uid }, { $unset: { signatureId: 1 } });
    }
    audit(req, "profile.signature.delete");
    res.json({ ok: true });
  }));

  // ----- recipes: a saved task, format and instructions (never the files) -----
  app.get("/api/recipes", read, needUser, guard, wrap(async (req, res) => {
    const items = await Recipe.find({ clerkId: req.uid }).sort({ createdAt: -1 }).limit(MAX_RECIPES).lean();
    res.json({ items: items.map(r => ({ id: String(r._id), name: r.name, template: r.template, format: r.format, notes: r.notes || "" })) });
  }));
  app.post("/api/recipes", write, needUser, guard, express.json({ limit: "8kb" }), wrap(async (req, res) => {
    const name = clip(req.body?.name, 80), template = clip(req.body?.template, 20), format = clip(req.body?.format, 5), notes = clip(req.body?.notes, 6000);
    if (!name) return res.status(400).json({ error: "Give your recipe a name." });
    if (!template) return res.status(400).json({ error: "Choose a task first." });
    // Only the tasks and formats the server actually offers are stored, so a recipe can never carry arbitrary values.
    if (!templates.includes(template) || !formats.includes(format)) return res.status(400).json({ error: "That task or format isn’t available. Choose one from the list." });
    if ((await Recipe.countDocuments({ clerkId: req.uid })) >= MAX_RECIPES) return res.status(400).json({ error: `You can save up to ${MAX_RECIPES} recipes. Delete one to add another.` });
    const r = await Recipe.create({ clerkId: req.uid, name, template, format, notes });
    audit(req, "recipe.create");
    res.json({ id: String(r._id) });
  }));
  app.delete("/api/recipes/:id", write, needUser, guard, wrap(async (req, res) => {
    const _id = oid(req.params.id);
    if (_id) await Recipe.deleteOne({ _id, clerkId: req.uid });
    res.json({ ok: true });
  }));

  // ----- delete everything this app holds for the user -----
  app.delete("/api/me/data", write, needUser, guard, wrap(async (req, res) => {
    for (const name of ["outputs", "signatures"]) {
      for (const d of await bucket(name).find({ "metadata.clerkId": req.uid }, { projection: { _id: 1 } }).toArray()) await bucket(name).delete(d._id).catch(() => {});
    }
    await Profile.deleteOne({ clerkId: req.uid });
    await Recipe.deleteMany({ clerkId: req.uid });
    await clearHistory(req.uid);
    audit(req, "account.data.delete");
    res.json({ ok: true });
  }));

  const sweep = setInterval(() => {
    sweepExpired().then(n => n && log("info", "expired files removed", { count: n })).catch(e => log("error", "sweep failed", { error: String(e.message) }));
  }, 60 * 60e3);
  sweep.unref();
}