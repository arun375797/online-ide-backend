import { randomUUID } from "node:crypto";

export class FileMoveError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function uniqueFileName(files, name) {
  const base = name.trim() || "untitled.js";
  const fileName = /\.[A-Za-z0-9]+$/.test(base) ? base : `${base}.js`;
  const taken = new Set(files.map((file) => file.name.toLowerCase()));
  if (!taken.has(fileName.toLowerCase())) return fileName;
  const match = fileName.match(/^(.*?)(\.[A-Za-z0-9]+)$/);
  const stem = match ? match[1] : fileName;
  const extension = match ? match[2] : "";
  let index = 2;
  while (taken.has(`${stem}-${index}${extension}`.toLowerCase())) index++;
  return `${stem}-${index}${extension}`;
}

/** Calculate the move before either notebook is written. Never mutates its inputs. */
export function planNotebookFileMove(source, destination, fileId, options = {}) {
  if (String(source._id) === String(destination._id))
    throw new FileMoveError(400, "Choose a different notebook.");
  const sourceFiles = Array.isArray(source.files) ? source.files : [];
  const destinationFiles = Array.isArray(destination.files) ? destination.files : [];
  const matches = sourceFiles.filter((file) => file.id === fileId);
  if (!matches.length) throw new FileMoveError(404, "This file no longer exists in the source notebook.");
  if (matches.length > 1) throw new FileMoveError(409, "This file has a duplicate ID in its notebook. Refresh before moving it.");
  if (Object.hasOwn(options, "content") && typeof options.content !== "string")
    throw new FileMoveError(400, "File content must be text.");
  const existing = matches[0];
  const destinationIds = new Set(destinationFiles.map((file) => file.id));
  let nextId = existing.id;
  const createId = options.createId || randomUUID;
  while (destinationIds.has(nextId)) nextId = createId();
  const moved = {
    ...existing,
    id: nextId,
    name: uniqueFileName(destinationFiles, existing.name),
    ...(Object.hasOwn(options, "content") ? { content: options.content } : {}),
  };
  const files = sourceFiles.filter((file) => file.id !== fileId);
  const remainingIds = new Set(files.map((file) => file.id));
  const openFileIds = (Array.isArray(source.openFileIds) ? source.openFileIds : []).filter((id) => remainingIds.has(id));
  const activeFileId = remainingIds.has(source.activeFileId)
    ? source.activeFileId
    : openFileIds.at(-1) || files[0]?.id || null;
  const validDestinationOpen = (Array.isArray(destination.openFileIds) ? destination.openFileIds : []).filter((id) => destinationIds.has(id));
  return {
    source: {
      files,
      openFileIds,
      activeFileId,
      moveVersion: (source.moveVersion || 0) + 1,
    },
    destination: {
      files: [...destinationFiles, moved],
      openFileIds: [...new Set([...validDestinationOpen, moved.id])],
      activeFileId: moved.id,
      moveVersion: (destination.moveVersion || 0) + 1,
    },
    file: moved,
  };
}
