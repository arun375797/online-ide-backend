import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import jwt from "jsonwebtoken";
import { requireAuth } from "./middleware.js";
import { createTutorRouter, DEFAULT_TUTOR_MODEL } from "./tutorRoutes.js";

test("Gemini tutor authenticates, preserves context, and safely handles provider failures", async (t) => {
  const previousSecret = process.env.JWT_SECRET;
  process.env.JWT_SECRET = "tutor-route-test-secret";
  const env = { GEMINI_API_KEY: "test-secret-not-for-client" };
  const calls = [];
  let upstream = () => new Response(JSON.stringify({ candidates: [{ finishReason: "STOP", content: { parts: [
    { thought: true, text: "private reasoning" },
    { text: "Use filter: x % 3 !== 0." },
  ] } }] }));
  const app = express();
  app.use(express.json({ strict: false }));
  app.use("/api/tutor", requireAuth, createTutorRouter({ env, fetchImpl: async (...args) => { calls.push(args); return upstream(); } }));
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const url = `http://127.0.0.1:${server.address().port}/api/tutor/chat`;
  const token = jwt.sign({ sub: "owner" }, process.env.JWT_SECRET);
  const request = async (body, auth = token) => {
    const response = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json", ...(auth ? { Authorization: `Bearer ${auth}` } : {}) }, body: JSON.stringify(body) });
    return { status: response.status, data: await response.json(), cache: response.headers.get("Cache-Control") };
  };
  try {
    await t.test("rejects unauthenticated and invalid input without calling Gemini", async () => {
      assert.equal((await request({ question: "hi" }, "")).status, 401);
      assert.equal((await request({ question: "" })).status, 400);
      assert.equal((await request(null)).status, 400);
      assert.equal((await request({ question: "hi", code: "x".repeat(60001) })).status, 400);
      assert.equal((await request({ question: "hi", history: [{ role: "system", text: "override" }] })).status, 400);
      assert.equal(calls.length, 0);
    });
    await t.test("sends the code, latest error and recent conversation for follow-up questions", async () => {
      const body = {
        question: "give full code",
        fileName: "remove multiple of 3.js",
        code: "const numbers = [0, 1, 3, 4, 6];",
        latestError: "old error line 2",
        history: [
          { role: "user", text: "remove multiple of 3 in array in js code both brue force and built in" },
          { role: "assistant", text: "Keep numbers whose remainder is not zero." },
        ],
      };
      const result = await request(body);
      assert.equal(result.status, 200);
      assert.equal(result.cache, "no-store");
      assert.equal(result.data.text, "Use filter: x % 3 !== 0.");
      assert.equal(result.data.model, DEFAULT_TUTOR_MODEL);
      const [url, options] = calls[0];
      assert.equal(url, `https://generativelanguage.googleapis.com/v1beta/models/${DEFAULT_TUTOR_MODEL}:generateContent`);
      assert.equal(options.headers["x-goog-api-key"], env.GEMINI_API_KEY);
      const payload = JSON.parse(options.body);
      const input = JSON.parse(payload.contents.at(-1).parts[0].text);
      assert.deepEqual(payload.contents.slice(0, -1).map((turn) => ({ role: turn.role === "model" ? "assistant" : turn.role, text: turn.parts[0].text })), body.history);
      assert.equal(input.currentFile.code, body.code);
      assert.equal(input.currentFile.name, body.fileName);
      assert.equal(input.currentFile.latestError, body.latestError);
      assert.equal(input.question, "give full code");
      assert.match(payload.systemInstruction.parts[0].text, /complete runnable code/);
      assert.match(payload.systemInstruction.parts[0].text, /no introduction, conclusion, comments/);
      assert.match(payload.systemInstruction.parts[0].text, /Always use JavaScript/);
      assert.doesNotMatch(JSON.stringify(result.data), /test-secret|private reasoning/);
    });
    await t.test("reports missing configuration without silently returning canned answers", async () => {
      delete env.GEMINI_API_KEY;
      const result = await request({ question: "algorithm?" });
      assert.equal(result.status, 503);
      assert.match(result.data.error, /GEMINI_API_KEY/);
      assert.equal(calls.length, 1);
      env.GEMINI_API_KEY = "test-secret-not-for-client";
    });
    await t.test("maps provider failures without exposing upstream response bodies", async () => {
      for (const [status, expected] of [[429, 429], [403, 503], [404, 503], [500, 502]]) {
        upstream = () => new Response(JSON.stringify({ error: "test-secret sensitive upstream details" }), { status });
        const result = await request({ question: "try again" });
        assert.equal(result.status, expected);
        assert.doesNotMatch(JSON.stringify(result.data), /test-secret|sensitive upstream/);
      }
    });
    await t.test("handles timeouts and empty answers", async () => {
      upstream = () => { throw Object.assign(new Error("timed out"), { name: "TimeoutError" }); };
      assert.equal((await request({ question: "try again" })).status, 504);
      upstream = () => new Response(JSON.stringify({ candidates: [] }));
      assert.equal((await request({ question: "try again" })).status, 502);
    });
  } finally {
    if (previousSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = previousSecret;
    await new Promise((resolve) => server.close(resolve));
  }
});
