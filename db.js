// Request history in MongoDB. Stores who asked for what and when, never documents or signatures.
// If DATABASE_URL is missing or the database is down, every function quietly does nothing so the app keeps working.
import mongoose from "mongoose";
import { log } from "./security.js";

const Job = mongoose.models.Job || mongoose.model("Job", new mongoose.Schema({
  clerkId: { type: String, required: true, index: true },
  kind: String, template: String, format: String, status: String, title: { type: String, maxlength: 120 },
  createdAt: { type: Date, default: Date.now, expires: 60 * 60 * 24 * 90 }, // history deletes itself after 90 days
}));

let on = false;
export async function connectDb(url) {
  if (!url) return log("warn", "DATABASE_URL is not set, so request history is off");
  try { await mongoose.connect(url, { serverSelectionTimeoutMS: 5000 }); on = true; log("info", "database connected"); }
  catch (e) { log("error", "database connection failed", { error: String(e.message) }); }
}
const safe = async (fn, fallback) => {
  if (!on) return fallback;
  try { return await fn(); } catch (e) { log("error", "database error", { error: String(e.message) }); return fallback; }
};
export const record = d => safe(async () => String((await Job.create(d))._id), null);
export const finish = (id, patch) => (id ? safe(() => Job.updateOne({ _id: id }, patch), null) : null);
export const history = clerkId => safe(() => Job.find({ clerkId }).sort({ createdAt: -1 }).limit(20).select("-__v -clerkId").lean(), []);
export const clearHistory = clerkId => safe(() => Job.deleteMany({ clerkId }), null);