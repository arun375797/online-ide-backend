import { Router } from "express";
import { Notebook } from "./models.js";
import { FileMoveError, planNotebookFileMove } from "./notebookFileMove.js";

export const notebookRouter = Router();

function publicNotebook(row) {
  if (!row) return row;
  const doc = typeof row.toObject === "function" ? row.toObject() : row;
  return {
    ...doc,
    files: Array.isArray(doc.files) ? doc.files : [],
    openFileIds: Array.isArray(doc.openFileIds) ? doc.openFileIds : [],
    activeFileId: doc.activeFileId ?? null,
    moveVersion: doc.moveVersion ?? 0,
  };
}

notebookRouter.get("/", async (_req, res) => {
  const rows = await Notebook.find().sort({ updatedAt: -1 }).lean();
  res.json(rows.map(publicNotebook));
});

notebookRouter.get("/:id", async (req, res) => {
  try {
    const row = await Notebook.findById(req.params.id).lean();
    if (!row) return res.status(404).json({ error: "Notebook not found." });
    res.json(publicNotebook(row));
  } catch {
    res.status(404).json({ error: "Notebook not found." });
  }
});

notebookRouter.post("/", async (req, res) => {
  const name = String(req.body?.name || "Untitled notebook").trim() || "Untitled notebook";
  const row = await Notebook.create({
    name,
    files: [],
    openFileIds: [],
    activeFileId: null,
  });
  res.status(201).json(publicNotebook(row));
});

notebookRouter.put("/:id", async (req, res) => {
  const { name, files, openFileIds, activeFileId, moveVersion } = req.body || {};
  const replacesState = Array.isArray(files) || Array.isArray(openFileIds) || activeFileId === null || typeof activeFileId === "string";
  const suppliedVersion = moveVersion ?? 0;
  if (replacesState && (!Number.isSafeInteger(suppliedVersion) || suppliedVersion < 0))
    return res.status(400).json({ error: "Invalid notebook move version." });
  const filter = { _id: req.params.id };
  if (replacesState) {
    // Legacy documents have no field. Once a move changes membership, stale
    // full-notebook autosaves must not resurrect or erase the transferred file.
    if (suppliedVersion === 0) filter.$or = [{ moveVersion: 0 }, { moveVersion: { $exists: false } }];
    else filter.moveVersion = suppliedVersion;
  }
  const row = await Notebook.findOneAndUpdate(
    filter,
    {
      ...(typeof name === "string" ? { name } : {}),
      ...(Array.isArray(files) ? { files } : {}),
      ...(Array.isArray(openFileIds) ? { openFileIds } : {}),
      ...(activeFileId === null || typeof activeFileId === "string" ? { activeFileId } : {}),
    },
    { new: true, runValidators: true, lean: true }
  );
  if (!row) {
    const exists = await Notebook.exists({ _id: req.params.id });
    if (exists && replacesState)
      return res.status(409).json({ error: "Files in this notebook changed after a move. Refresh the notebook before saving; your current edits have not been saved." });
    return res.status(404).json({ error: "Notebook not found." });
  }
  res.json(publicNotebook(row));
});

notebookRouter.post("/:id/files/:fileId/move", async (req, res, next) => {
  const { destinationNotebookId, content } = req.body || {};
  const { id, fileId } = req.params;
  const validId = (value) => typeof value === "string" && /^[a-f0-9]{24}$/i.test(value);
  if (!validId(id) || !validId(destinationNotebookId))
    return res.status(400).json({ error: "Choose a valid destination notebook." });
  if (id.toLowerCase() === destinationNotebookId.toLowerCase())
    return res.status(400).json({ error: "Choose a different notebook." });
  if (Object.hasOwn(req.body || {}, "content") && typeof content !== "string")
    return res.status(400).json({ error: "File content must be text." });
  try {
    const result = await Notebook.db.transaction(async (session) => {
      // Sequential operations share one transaction, including retries after a
      // competing move or save. Neither notebook is partially committed.
      const source = await Notebook.findById(id).session(session);
      const destination = await Notebook.findById(destinationNotebookId).session(session);
      if (!source || !destination) throw new FileMoveError(404, "Notebook not found.");
      const plan = planNotebookFileMove(source.toObject(), destination.toObject(), fileId,
        Object.hasOwn(req.body || {}, "content") ? { content } : {});
      source.set(plan.source);
      destination.set(plan.destination);
      await source.save({ session });
      await destination.save({ session });
      return { source: publicNotebook(source), destination: publicNotebook(destination), file: plan.file };
    });
    res.json(result);
  } catch (error) {
    if (error instanceof FileMoveError)
      return res.status(error.status).json({ error: error.message });
    if (error.code === 20 || /Transaction numbers are only allowed/.test(error.message || ""))
      return res.status(503).json({ error: "Moving files requires a MongoDB replica set. Configure the database for transactions and try again." });
    next(error);
  }
});

notebookRouter.delete("/:id", async (req, res) => {
  const row = await Notebook.findByIdAndDelete(req.params.id);
  if (!row) return res.status(404).json({ error: "Notebook not found." });
  res.json({ ok: true });
});
