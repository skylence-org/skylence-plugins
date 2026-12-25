/**
 * Unit matrix for skyline-regate.js: emits the one-line guide re-gate on the
 * compaction path only; silent on plain session starts and malformed input.
 */
const { test } = require("node:test");
const assert = require("node:assert");
const { spawnSync } = require("node:child_process");
const path = require("node:path");

const HOOK = path.join(__dirname, "skyline-regate.js");

function runHook(stdin) {
  const res = spawnSync("node", [HOOK], { input: stdin, encoding: "utf8" });
  return { code: res.status, out: res.stdout || "" };
}

function contextFor(input) {
  const { code, out } = runHook(JSON.stringify(input));
  assert.strictEqual(code, 0);
  return JSON.parse(out).hookSpecificOutput.additionalContext;
}

const BASE_CONTEXT =
  "skyline: context was compacted; the guide's text did not survive summarization. " +
  "Re-read skyline://guide before the next edit-class call. Session recipe: " +
  "tree, then lore_recall (unscoped), then lsp_warm once " +
  "for PHP/Rust/Go work (gate on ready_semantic), then git status.";

test("compact source emits the re-gate context", () => {
  const { code, out } = runHook(JSON.stringify({ source: "compact" }));
  assert.strictEqual(code, 0);
  const parsed = JSON.parse(out);
  const ctx = parsed.hookSpecificOutput.additionalContext;
  assert.strictEqual(parsed.hookSpecificOutput.hookEventName, "SessionStart");
  assert.match(ctx, /skyline:\/\/guide/);
  assert.match(ctx, /ready_semantic/);
  assert.match(ctx, /lore_recall/);
});

test("compact with a cwd appends the literal sessions call", () => {
  const ctx = contextFor({ source: "compact", cwd: "/work/repo" });
  assert.ok(ctx.startsWith(BASE_CONTEXT + " "), ctx);
  const added = ctx.slice(BASE_CONTEXT.length);
  assert.ok(added.includes('sessions({cwd:"/work/repo"})'), added);
});

test("the cwd survives as a quoted string literal", () => {
  for (const cwd of ["C:\\Users\\new\\repo", '/work/a "quoted" dir', "/work/it's"]) {
    const ctx = contextFor({ source: "compact", cwd });
    const call = ctx.match(/sessions\(\{cwd:("(?:[^"\\]|\\.)*")\}\)/);
    assert.ok(call, ctx);
    assert.strictEqual(JSON.parse(call[1]), cwd);
  }
});

test("without a usable cwd the context is unchanged", () => {
  for (const cwd of [undefined, "", null, 42, {}, ["/work/repo"]]) {
    assert.strictEqual(contextFor({ source: "compact", cwd }), BASE_CONTEXT);
  }
});

test("startup source stays silent", () => {
  const { code, out } = runHook(JSON.stringify({ source: "startup" }));
  assert.strictEqual(code, 0);
  assert.strictEqual(out, "");
});

test("startup source stays silent with a cwd too", () => {
  const { code, out } = runHook(JSON.stringify({ source: "startup", cwd: "/work/repo" }));
  assert.strictEqual(code, 0);
  assert.strictEqual(out, "");
});

test("resume source stays silent", () => {
  const { code, out } = runHook(JSON.stringify({ source: "resume" }));
  assert.strictEqual(code, 0);
  assert.strictEqual(out, "");
});

test("absent source emits (matcher already gated the event)", () => {
  const { code, out } = runHook("{}");
  assert.strictEqual(code, 0);
  assert.match(out, /skyline:\/\/guide/);
});

test("malformed input is silently ignored", () => {
  const { code, out } = runHook("{nope");
  assert.strictEqual(code, 0);
  assert.strictEqual(out, "");
});
