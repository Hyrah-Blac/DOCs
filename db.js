// Request history in MongoDB. Stores who asked for what and when, never documents or signatures.
// If DATABASE_URL is missing or the database is down, every function quietly does nothing so the app keeps working.
// A database that is down at start-up is retried in the background, and history switches back on by itself once it is reachable.
import mongoose from "mongoose";
import { log } from "./security.js";

const RETRY_MS = 30_000;
const BOOT = new Date(); // when this process started: any job recorded "working" before this was cut off by a restart
// Only a status is stored, never file contents: the files stay in memory, as the privacy page says.
const jobSchema = new mongoose.Schema({
  clerkId: { type: String, required: true, index: true },
  jobId: { type: String, index: true }, // the id the page polls with
  kind: String, template: String, format: String, status: String, title: { type: String, maxlength: 120 },
  createdAt: { type: Date, default: Date.now, expires: 60 * 60 * 24 * 90 }, // history deletes itself after 90 days
});
jobSchema.index({ clerkId: 1, createdAt: -1 }); // the history list is read newest first
const Job = mongoose.models.Job || mongoose.model("Job", jobSchema);

// onConnected runs once each time the database is connected (used to create indexes).
export async function connectDb(url, onConnected) {
  if (!url) return log("warn", "DATABASE_URL is not set, so request history and the library are off");
  mongoose.set("bufferCommands", false); // while the database is down, calls fail at once instead of queueing behind a timeout
  const attempt = async () => {
    try { await mongoose.connect(url, { serverSelectionTimeoutMS: 5000 }); }
    catch (e) { log("error", "database connection failed, retrying", { error: String(e.message), retryInSeconds: RETRY_MS / 1000 }); setTimeout(attempt, RETRY_MS).unref(); return; }
    log("info", "database connected");
    try { await onConnected?.(); }
    catch (e) { log("error", "database indexes could not be created (the app still works)", { error: String(e.message) }); }
  };
  await attempt();
}
// Checked on every call (not once at start-up), so history works again as soon as the database comes back.
const up = () => mongoose.connection.readyState === 1;
const safe = async (fn, fallback) => {
  if (!up()) return fallback;
  try { return await fn(); } catch (e) { log("error", "database error", { error: String(e.message) }); return fallback; }
};
export const record = d => safe(async () => String((await Job.create(d))._id), null);
// Takes the promise returned by record, so a job that finishes before its history entry is saved is still updated.
export const finish = async (idPromise, patch) => { const id = await idPromise; return id ? safe(() => Job.updateOne({ _id: id }, patch), null) : null; };
// Run once the database is connected: jobs this process had not finished are marked "interrupted".
export const markInterrupted = () => safe(async () => (await Job.updateMany({ status: "working", createdAt: { $lt: BOOT } }, { status: "interrupted" })).modifiedCount, null);
// The record of a job that a restart cut off, for the signed-in user who started it (null for anyone else).
export const interruptedJob = (jobId, clerkId) => safe(() => Job.findOne({ jobId, clerkId, $or: [{ status: "interrupted" }, { status: "working", createdAt: { $lt: BOOT } }] }).lean(), null);
export const history = clerkId => safe(() => Job.find({ clerkId }).sort({ createdAt: -1 }).limit(20).select("-__v -clerkId").lean(), []);
export const clearHistory = clerkId => safe(() => Job.deleteMany({ clerkId }), null);
export const closeDb = () => mongoose.disconnect().catch(() => {});