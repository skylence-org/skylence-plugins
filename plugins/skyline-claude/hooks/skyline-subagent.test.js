/**
 * Unit matrix for skyline-subagent.js: emits the SubagentStart pointer with
 * the right event name, stays under the byte cap, names the load command and
 * the absolute-path rule, and stays silent on malformed input.
 */
const { test } = require("node:test");
const assert = require("node:assert");
const { spawnSync } = require("node:child_process");
const path = require("node:path");

const HOOK = path.join(__dirname, "skyline-subagent.js");
const BYTE_CAP = 600;

function runHook(stdin) {
  const res = spawnSync(process.execPath, [HOOK], { input: stdin, encoding: "utf8" });
  return { code: res.status, out: res.stdout || "" };
}

const PAYLOAD = JSON.stringify({
  session_id: "s",
  cwd: "/tmp/x",
  agent_id: "a1",
  agent_type: "general-purpose",
  hook_event_name: "SubagentStart",
});

test("SubagentStart payload emits the pointer with the SubagentStart event name", () => {
  const { code, out } = runHook(PAYLOAD);
  assert.strictEqual(code, 0);
  const parsed = JSON.parse(out);
  assert.deepStrictEqual(Object.keys(parsed), ["hookSpecificOutput"]);
  assert.deepStrictEqual(Object.keys(parsed.hookSpecificOutput).sort(), [
    "additionalContext",
    "hookEventName",
  ]);
  assert.strictEqual(parsed.hookSpecificOutput.hookEventName, "SubagentStart");
});

test("pointer names the tools, ToolSearch load, absolute paths, guide and native fallback", () => {
  const ctx = JSON.parse(runHook(PAYLOAD).out).hookSpecificOutput.additionalContext;
  assert.match(ctx, /mcp__plugin_skyline-claude_skyline__\*/);
  assert.match(ctx, /ToolSearch/);
  assert.match(ctx, /select:mcp__plugin_skyline-claude_skyline__read,/);
  for (const t of ["grep", "edit", "run"]) {
    assert.ok(ctx.includes("mcp__plugin_skyline-claude_skyline__" + t), t);
  }
  assert.match(ctx, /absolute paths/);
  assert.match(ctx, /skyline:\/\/guide/);
  assert.match(ctx, /native tools are fine/);
});

test("additionalContext stays under the byte cap", () => {
  const ctx = JSON.parse(runHook(PAYLOAD).out).hookSpecificOutput.additionalContext;
  assert.ok(Buffer.byteLength(ctx, "utf8") <= BYTE_CAP, "got " + Buffer.byteLength(ctx, "utf8"));
});

test("empty and unknown-field payloads still emit (the event already gated it)", () => {
  assert.match(runHook("{}").out, /SubagentStart/);
  assert.match(runHook("").out, /SubagentStart/);
});

test("malformed input is silently ignored", () => {
  const { code, out } = runHook("{nope");
  assert.strictEqual(code, 0);
  assert.strictEqual(out, "");
});

test("hooks.json registers it under SubagentStart", () => {
  const doc = require("./hooks.json");
  const entries = doc.hooks.SubagentStart || [];
  const cmds = entries.flatMap((e) => e.hooks.map((h) => (h.args || []).join(" ")));
  assert.ok(cmds.some((c) => c.endsWith("hooks/skyline-subagent.js")), JSON.stringify(cmds));
});
