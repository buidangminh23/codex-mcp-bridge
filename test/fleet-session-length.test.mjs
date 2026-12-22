import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { claudeSessionLength, codexSessionLength, measureSession } from "../src/fleet-session-length.mjs";

function temporary(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "session-length-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}
const lines = rows => rows.map(row => JSON.stringify(row)).join("\n") + "\n";

test("the length limit is inclusive at seventy percent of a known window", () => {
  assert.equal(measureSession(699, 1000).status, "within_limit");
  assert.equal(measureSession(700, 1000).status, "too_long");
  for (const values of [[0, 1000], [10, undefined], [undefined, 1000], [1.5, 1000]]) assert.equal(measureSession(...values).status, "unknown");
});

test("Codex length uses the latest token count and forgets usage from before a compaction", t => {
  const sessions = temporary(t);
  const id = randomUUID();
  const directory = path.join(sessions, "2026", "12", "22");
  fs.mkdirSync(directory, { recursive: true });
  const file = path.join(directory, `rollout-2026-12-22T10-00-00-${id}.jsonl`);
  const usage = (second, total) => ({ timestamp: `2026-12-22T10:00:0${second}.000Z`, type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { total_tokens: 9000000 }, last_token_usage: { total_tokens: total }, model_context_window: 258400 } } });
  fs.writeFileSync(file, lines([usage(1, 1000), usage(2, 200000)]));
  assert.deepEqual(codexSessionLength(id, { sessions }), { status: "too_long", usedTokens: 200000, windowTokens: 258400 });
  fs.appendFileSync(file, lines([{ timestamp: "2026-12-22T10:00:03.000Z", type: "compacted", payload: {} }]));
  assert.equal(codexSessionLength(id, { sessions }).status, "unknown");
  fs.appendFileSync(file, lines([usage(4, 30000)]) + "{broken");
  assert.equal(codexSessionLength(id, { sessions }).status, "within_limit");
  assert.throws(() => codexSessionLength(randomUUID(), { sessions }));
});

test("Claude length never calls a session too long while its context window is ambiguous", t => {
  const projects = temporary(t);
  const id = randomUUID();
  const directory = path.join(projects, "-work-my-project");
  fs.mkdirSync(directory);
  const file = path.join(directory, id + ".jsonl");
  const measure = () => claudeSessionLength(id, "/work/my project", { projects });
  const usage = (tokens, extra) => ({ type: "assistant", message: { usage: { input_tokens: 2, cache_creation_input_tokens: 0, cache_read_input_tokens: tokens, output_tokens: 0 } }, ...extra });
  for (const [tokens, status] of [[100000, "within_limit"], [160000, "unknown"], [300000, "within_limit"], [750000, "too_long"]]) {
    fs.writeFileSync(file, lines([usage(900000), usage(tokens), usage(990000, { isSidechain: true })]));
    assert.equal(measure().status, status);
  }
  fs.appendFileSync(file, lines([{ type: "system", subtype: "compact_boundary" }]));
  assert.equal(measure().status, "unknown");
});

test("Claude length reads only a transcript that stays inside the projects path", t => {
  const root = temporary(t);
  const projects = path.join(root, "projects");
  const outside = path.join(root, "outside");
  const id = randomUUID();
  const row = lines([{ type: "assistant", message: { usage: { input_tokens: 750000 } } }]);
  fs.mkdirSync(projects);
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, id + ".jsonl"), row);
  fs.writeFileSync(path.join(outside, "secret.jsonl"), row);
  fs.symlinkSync(outside, path.join(projects, "-work-linked"), process.platform === "win32" ? "junction" : "dir");
  assert.throws(() => claudeSessionLength(id, "/work/linked", { projects }), /escapes the projects path/);
  assert.throws(() => claudeSessionLength("../../outside/secret", "/work/linked", { projects }), /identity is invalid/);
});
