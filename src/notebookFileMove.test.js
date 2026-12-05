import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import mongoose from "mongoose";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import { Notebook } from "./models.js";
import { notebookRouter } from "./notebookRoutes.js";

test("file moves commit both notebooks, preserve edits and reject stale saves", { timeout: 120000 }, async () => {
  const memory = await MongoMemoryReplSet.create({ binary: { version: "7.0.24" }, replSet: { count: 1 } });
  let server;
  try {
    await mongoose.connect(memory.getUri());
    const app = express();
    app.use(express.json());
    app.use("/notebooks", notebookRouter);
    app.use((error, _req, res, _next) => res.status(500).json({ error: error.message }));
    server = app.listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    const base = `http://127.0.0.1:${server.address().port}/notebooks`;
    const request = async (path, method, body) => {
      const response = await fetch(base + path, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      return { status: response.status, data: await response.json() };
    };
    const source = await Notebook.create({ name: "Learning", files: [{ id: "a", name: "code.js", content: "original" }, { id: "b", name: "helper.js", content: "helper" }], openFileIds: ["a", "b"], activeFileId: "a" });
    const destination = await Notebook.create({ name: "Practice", files: [{ id: "a", name: "CODE.js", content: "keep" }] });
    const moved = await request(`/${source.id}/files/a/move`, "POST", { destinationNotebookId: destination.id, content: "" });
    assert.equal(moved.status, 200);
    assert.equal(moved.data.file.name, "code-2.js");
    assert.notEqual(moved.data.file.id, "a");
    assert.equal(moved.data.file.content, "");
    assert.equal(moved.data.source.activeFileId, "b");
    assert.deepEqual(moved.data.source.openFileIds, ["b"]);
    assert.equal(moved.data.destination.files[0].content, "keep");
    assert.equal(moved.data.destination.activeFileId, moved.data.file.id);
    assert.equal(moved.data.source.moveVersion, 1);
    assert.equal(moved.data.destination.moveVersion, 1);
    const stale = await request(`/${source.id}`, "PUT", { files: source.toObject().files, moveVersion: 0 });
    assert.equal(stale.status, 409);
    assert.equal((await Notebook.findById(source.id)).files.length, 1);
    const saved = await request(`/${destination.id}`, "PUT", { files: moved.data.destination.files, moveVersion: 1 });
    assert.equal(saved.status, 200);
    assert.equal((await request(`/${source.id}/files/a/move`, "POST", { destinationNotebookId: destination.id })).status, 404);
    assert.equal((await request(`/${source.id}/files/b/move`, "POST", { destinationNotebookId: source.id })).status, 400);
    assert.equal((await request(`/${source.id}/files/b/move`, "POST", { destinationNotebookId: new mongoose.Types.ObjectId().toString() })).status, 404);
    assert.equal((await Notebook.findById(source.id)).files.length, 1);

    const other = await Notebook.create({ name: "Other" });
    const competing = await Promise.all([
      request(`/${source.id}/files/b/move`, "POST", { destinationNotebookId: destination.id }),
      request(`/${source.id}/files/b/move`, "POST", { destinationNotebookId: other.id }),
    ]);
    assert.deepEqual(competing.map((result) => result.status).sort(), [200, 404]);
    const notebooks = await Notebook.find().lean();
    assert.equal(notebooks.flatMap((book) => book.files).filter((file) => file.id === "b").length, 1);

    // Confirm real, nonempty source text survives a fresh read, both when the
    // move uses saved content and when it includes edits not yet saved.
    const savedCode = 'const greeting = "नमस्ते 🌍";\n\nconsole.log(greeting);\n';
    const editedCode = 'function sum(a, b) {\n  return a + b;\n}\nconsole.log(sum(2, 3));\n';
    for (const [label, content] of [["saved", undefined], ["edited", editedCode], ["empty", ""]]) {
      const textSource = await Notebook.create({ name: `Text ${label}`, files: [{ id: "text", name: "program.js", content: savedCode }], activeFileId: "text", openFileIds: ["text"] });
      const textDestination = await Notebook.create({ name: `Destination ${label}`, files: [{ id: "existing", name: "program.js", content: "keep existing code" }] });
      const response = await request(`/${textSource.id}/files/text/move`, "POST", {
        destinationNotebookId: textDestination.id,
        ...(content === undefined ? {} : { content }),
      });
      assert.equal(response.status, 200);
      const reloadedSource = await request(`/${textSource.id}`, "GET");
      const reloadedDestination = await request(`/${textDestination.id}`, "GET");
      assert.equal(reloadedSource.data.files.length, 0);
      const file = reloadedDestination.data.files.find((file) => file.id === response.data.file.id);
      assert.equal(file.content, content ?? savedCode);
      assert.equal(file.name, "program-2.js");
      assert.equal(reloadedDestination.data.files[0].content, "keep existing code");
    }

    const rollbackSource = await Notebook.create({ name: "Rollback source", files: [{ id: "safe", name: "safe.js", content: "precious code" }] });
    const invalidId = new mongoose.Types.ObjectId();
    await Notebook.collection.insertOne({ _id: invalidId, name: "", files: [], moveVersion: 0 });
    const failed = await request(`/${rollbackSource.id}/files/safe/move`, "POST", { destinationNotebookId: invalidId.toString() });
    assert.equal(failed.status, 500);
    assert.equal((await Notebook.findById(rollbackSource.id)).files[0].content, "precious code");
    assert.equal((await Notebook.findById(invalidId)).files.length, 0);
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    await mongoose.disconnect();
    await memory.stop();
  }
});
