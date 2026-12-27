// node:test for the skyline-enforce.js agent-reach guard (skylence-plugins#47, #48, #49).
// Run with: node --test plugins/skyline-claude/hooks/skyline-enforce-reach.test.js
//
// The hook must never block an agent that cannot REACH the skyline tools
// (operator ruling 2026-12-08): a subagent whose tool allowlist names no
// skyline tool (ToolSearch alone does not count), a subagent whose tool list
// the hook cannot resolve, and a main session whose skyline MCP servers were
// all removed (#49). The main session with the tools stays enforced with the
// deny text unchanged; a subagent that has them stays enforced, and its deny
// text adds one sentence on loading the tools via ToolSearch.
//
// Signals (measured on Claude Code 2.1.339, see the hook's agentCanReachSkyline):
// PreToolUse carries agent_id + agent_type only inside a subagent, and
// transcript_path is always the MAIN transcript. That transcript holds
// agent_listing_delta attachments ("- <type>: <desc> (Tools: X)") and
// mcp_instructions_delta attachments (addedNames / removedNames per server).
//
// The dummy daemon is healthy (406 on /mcp), so every allow below comes from
// the reach guard and never from the #53 daemon guard.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const http = require("http");
const { spawn } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const HOOK = path.resolve(__dirname, "skyline-enforce.js");
const ROOT = path.resolve(__dirname, "../../..");
const README = path.join(ROOT, "README.md");
const SERVER = "plugin:skyline-claude:skyline";

async function startDaemon() {
  const sockets = new Set();
  const srv = http.createServer((req, res) => {
    if (req.url === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end('{"status":"ok","version":"1.4.0","refusing_tools":false,"refusal":null}');
    }
    res.writeHead(406);
    res.end("");
  });
  srv.on("connection", (s) => {
    sockets.add(s);
    s.on("close", () => sockets.delete(s));
  });
  await new Promise((resolve, reject) => {
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", resolve);
  });
  return {
    port: srv.address().port,
    close: () =>
      new Promise((resolve) => {
        for (const s of sockets) s.destroy();
        srv.close(() => resolve());
      }),
  };
}

let daemon;
test.before(async () => {
  daemon = await startDaemon();
});
test.after(async () => {
  await daemon.close();
});

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "skyline-enforce-reach-"));
test.after(() => fs.rmSync(TMP, { recursive: true, force: true }));

// Lines shaped like the measured 2.1.339 transcript entries.
const BUILTIN_LISTING = [
  ["claude", "Catch-all for any task. (Tools: *)"],
  ["general-purpose", "General-purpose agent for researching complex questions: use it. (Tools: *)"],
  ["Explore", "Read-only search agent. (Tools: All tools except Agent, ExitPlanMode, Edit, Write, NotebookEdit)"],
  ["statusline-setup", "Use this agent to configure the user's Claude Code status line setting. (Tools: Read, Edit)"],
  ["open-probe", "Probe agent with no tools field. (Tools: All tools)"],
  ["restricted-probe", "Probe agent with a restricted tool list. (Tools: Read, Bash)"],
  ["bash-only", "A custom agent. (Tools: Bash)"],
  ["searcher", "Has ToolSearch. (Tools: Read, ToolSearch)"],
  ["skyline-reader", "Names a skyline tool. (Tools: Read, mcp__plugin_skyline-claude_skyline__read)"],
  ["my-plugin:helper", "A plugin agent whose name has a colon. (Tools: Read, Grep)"],
  ["paren-skyline", "Parenthesised entries. (Tools: Read, Bash(git log:*), mcp__plugin_skyline-claude_skyline__read)"],
  ["except-one-skyline", "Keeps ToolSearch. (Tools: All tools except Agent, mcp__plugin_skyline-claude_skyline__run)"],
  ["except-toolsearch", "No ToolSearch. (Tools: All tools except Agent, ToolSearch)"],
  ["except-server", "No skyline server. (Tools: All tools except mcp__plugin_skyline-claude_skyline)"],
  ["bare-reader", "Names the bare server. (Tools: Read, mcp__skyline__read)"],
  ["wild-mcp", "All MCP tools. (Tools: Read, mcp__*)"],
  ["except-bare", "No bare skyline server. (Tools: All tools except mcp__skyline)"],
  ["except-both", "No skyline server at all. (Tools: All tools except mcp__skyline, mcp__plugin_skyline-claude_skyline__*)"],
];

const agentListing = (pairs = BUILTIN_LISTING) => ({
  type: "attachment",
  attachment: {
    type: "agent_listing_delta",
    addedTypes: pairs.map(([t]) => t),
    addedLines: pairs.map(([t, d]) => `- ${t}: ${d}`),
    removedTypes: [],
    isInitial: true,
  },
});
const mcpDelta = (added, removed) => ({
  type: "attachment",
  attachment: { type: "mcp_instructions_delta", addedNames: added, addedBlocks: added.map((n) => `## ${n}\nx`), removedNames: removed },
});
const noise = (text) => ({ type: "user", message: { role: "user", content: text } });

let n = 0;
function transcript(entries) {
  const p = path.join(TMP, `t${n++}.jsonl`);
  fs.writeFileSync(p, entries.map((e) => JSON.stringify(e)).join("\n") + "\n");
  return p;
}

const LIVE = [noise("hi"), agentListing(), mcpDelta([SERVER, "plugin:other:relay"], []), noise("go")];

function runHook(mode, input) {
  const session = `i47-${process.pid}-${Math.random().toString(36).slice(2)}`;
  const baseEnv = { ...process.env };
  delete baseEnv.SKYLINE_DAEMON_TOKEN;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [HOOK, mode], {
      cwd: ROOT,
      env: {
        ...baseEnv,
        SKYLINE_DAEMON_HOST: "127.0.0.1",
        SKYLINE_DAEMON_PORT: String(daemon.port),
        CLAUDE_SESSION_ID: session,
        CLAUDE_PROJECT_DIR: ROOT,
        // The hook's once-markers go to TMP, removed after the run.
        TMPDIR: TMP,
        TEMP: TMP,
        TMP,
      },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", reject);
    child.on("close", (status) => {
      resolve({ status, stdout, stderr });
    });
    child.stdin.end(JSON.stringify({ cwd: ROOT, ...input }));
  });
}

const LONG_BASH = `cat ${README} | head -n 5 # padded so the size threshold cannot excuse this command ${"x".repeat(40)}`;
const CALLS = {
  Read: { mode: "read", tool_name: "Read", tool_input: { file_path: README } },
  Write: { mode: "edit", tool_name: "Write", tool_input: { file_path: README, content: "x" } },
  Edit: { mode: "edit", tool_name: "Edit", tool_input: { file_path: README, old_string: "a", new_string: "b" } },
  Grep: { mode: "grep", tool_name: "Grep", tool_input: { pattern: "retry limit exceeded", path: ROOT } },
  Glob: { mode: "glob", tool_name: "Glob", tool_input: { pattern: "**/*.js" } },
  Bash: { mode: "bash", tool_name: "Bash", tool_input: { command: LONG_BASH } },
};

const call = (label, extra) => {
  const c = CALLS[label];
  return runHook(c.mode, { tool_name: c.tool_name, tool_input: c.tool_input, hook_event_name: "PreToolUse", ...extra });
};
const sub = (type, transcript_path) => ({ agent_id: "a0123456789abcdef", agent_type: type, transcript_path });

function assertEnforced(label, r) {
  assert.equal(r.status, 2, `${label}: expected deny (exit 2), got ${r.status}; stderr: ${r.stderr}`);
  assert.match(r.stderr, /^Use /, `${label}: deny text starts with the substitute`);
  assert.match(r.stderr, /ToolSearch\("select:mcp__skyline__/, `${label}: ToolSearch line present`);
  assert.equal(r.stdout, "", `${label}: no stdout`);
}

function assertAllowed(label, r, reason) {
  assert.equal(r.status, 0, `${label}: expected allow (exit 0), got ${r.status}; stderr: ${r.stderr}`);
  assert.equal(r.stdout, "", `${label}: no stdout`);
  assert.equal(r.stderr.trim().split("\n").length, 1, `${label}: one-line reason, got: ${r.stderr}`);
  assert.match(r.stderr, /^skyline-enforce: /, `${label}: reason names the hook`);
  assert.match(r.stderr, reason, `${label}: stderr names the reason`);
}

// --- the main session with the tools stays enforced (trap c) -----------------

test("main session (no agent_id) with the skyline server live is enforced on every surface", async () => {
  const tp = transcript(LIVE);
  for (const label of Object.keys(CALLS)) {
    assertEnforced(label, await call(label, { transcript_path: tp }));
  }
});

test("main session with no transcript_path, an unreadable one, or no listing at all is enforced", async () => {
  const empty = transcript([noise("hi")]);
  for (const extra of [{}, { transcript_path: path.join(TMP, "missing.jsonl") }, { transcript_path: empty }, { transcript_path: TMP }]) {
    assertEnforced(JSON.stringify(extra), await call("Read", extra));
  }
});

test("main-session deny text is byte-identical with and without a transcript", async () => {
  const tp = transcript(LIVE);
  for (const label of Object.keys(CALLS)) {
    const a = await call(label, {});
    const b = await call(label, { transcript_path: tp });
    assert.equal(b.status, a.status, label);
    assert.equal(b.stderr, a.stderr, `${label}: same deny text`);
  }
});

// --- subagents that can reach the tools stay enforced ------------------------

test("subagents with Tools: * / All tools / All tools except (no ToolSearch) are enforced", async () => {
  const tp = transcript(LIVE);
  for (const type of ["general-purpose", "claude", "open-probe", "Explore"]) {
    for (const label of ["Read", "Bash"]) {
      assertEnforced(`${type} ${label}`, await call(label, sub(type, tp)));
    }
  }
});

test("subagents whose allowlist names a skyline tool (parenthesised entries included) are enforced", async () => {
  const tp = transcript(LIVE);
  for (const type of ["skyline-reader", "paren-skyline"]) {
    assertEnforced(type, await call("Read", sub(type, tp)));
  }
});

// Measured on 2.1.339 (bounce 1, M4): a subagent with tools "Read, ToolSearch"
// is not given ToolSearch, so naming it alone does not reach the tools.
test("an allowlist naming ToolSearch but no skyline tool is allowed", async () => {
  const tp = transcript(LIVE);
  assertAllowed("searcher", await call("Read", sub("searcher", tp)), /subagent searcher has no skyline tools, allowing Read/);
});

test("All tools except one skyline tool is enforced; except ToolSearch or the whole server is allowed", async () => {
  const tp = transcript(LIVE);
  assertEnforced("except-one-skyline", await call("Read", sub("except-one-skyline", tp)));
  for (const type of ["except-toolsearch", "except-server"]) {
    assertAllowed(type, await call("Read", sub(type, tp)), new RegExp(`subagent ${type} has no skyline tools`));
  }
});

test("a re-listing replaces the old spec: parenthesised entries parse, an unparsable spec makes the type unknown", async () => {
  const relist = (d) => agentListing([["x", d]]);
  const parens = transcript([...LIVE, relist("Open. (Tools: *)"), relist("Narrowed. (Tools: Read, Bash(git log:*))")]);
  assertAllowed("parens", await call("Read", sub("x", parens)), /subagent x has no skyline tools/);
  const broken = transcript([...LIVE, relist("Open. (Tools: *)"), relist("Broken. (Tools: Read, Bash(git")]);
  assertAllowed("broken", await call("Read", sub("x", broken)), /subagent x tool list is unknown/);
});

// --- #47 / #48: restricted subagents fail open -------------------------------

test("restricted subagent (Tools: Read, Bash) is allowed for Read, Write, Edit, Grep, Glob and Bash", async () => {
  const tp = transcript(LIVE);
  for (const label of Object.keys(CALLS)) {
    const r = await call(label, sub("restricted-probe", tp));
    assertAllowed(label, r, new RegExp(`subagent restricted-probe has no skyline tools, allowing ${label}$`, "m"));
  }
});

test("built-in statusline-setup (Read, Edit), a Bash-only agent and a colon-named plugin agent are allowed", async () => {
  const tp = transcript(LIVE);
  for (const type of ["statusline-setup", "bash-only", "my-plugin:helper"]) {
    assertAllowed(type, await call("Read", sub(type, tp)), new RegExp(`subagent ${type} has no skyline tools, allowing Read`));
  }
});

test("subagent whose type is not in the listing, or with no readable transcript, is allowed (cannot tell)", async () => {
  const tp = transcript(LIVE);
  const cases = [
    ["unlisted type", sub("nobody-knows", tp)],
    ["no transcript_path", { agent_id: "a1", agent_type: "general-purpose" }],
    ["missing transcript", sub("general-purpose", path.join(TMP, "nope.jsonl"))],
    ["no agent_type", { agent_id: "a1", transcript_path: tp }],
  ];
  for (const [label, extra] of cases) {
    assertAllowed(label, await call("Read", extra), /tool list is unknown, allowing Read/);
  }
});

test("a later agent_listing_delta that removes a type makes it unknown again", async () => {
  const removal = { type: "attachment", attachment: { type: "agent_listing_delta", addedTypes: [], addedLines: [], removedTypes: ["general-purpose"] } };
  const tp = transcript([...LIVE, removal]);
  assertAllowed("removed type", await call("Read", sub("general-purpose", tp)), /tool list is unknown/);
});

// --- #49: the skyline server dropped from THIS session -----------------------

test("#49: main session whose skyline server was removed (mcp_instructions_delta removedNames) is allowed", async () => {
  const tp = transcript([...LIVE, noise("/reload-plugins"), mcpDelta([], [SERVER])]);
  for (const label of Object.keys(CALLS)) {
    assertAllowed(label, await call(label, { transcript_path: tp }), new RegExp(`skyline MCP server ${SERVER} was removed from this session, allowing ${label}$`, "m"));
  }
});

test("#49: the bare 'skyline' server name counts too; a re-add after the removal enforces again", async () => {
  const bare = transcript([agentListing(), mcpDelta(["skyline"], []), mcpDelta([], ["skyline"])]);
  assertAllowed("bare removed", await call("Read", { transcript_path: bare }), /server skyline was removed/);
  const readded = transcript([...LIVE, mcpDelta([], [SERVER]), mcpDelta([SERVER], [])]);
  assertEnforced("re-added", await call("Read", { transcript_path: readded }));
});

test("#49: removing some OTHER server, or quoted delta text inside a message, never opens the hook", async () => {
  const other = transcript([...LIVE, mcpDelta([], ["plugin:other:relay"])]);
  assertEnforced("other server removed", await call("Read", { transcript_path: other }));
  const quoted = transcript([...LIVE, noise(JSON.stringify(mcpDelta([], [SERVER]).attachment))]);
  assertEnforced("quoted delta", await call("Read", { transcript_path: quoted }));
});

test("#49 applies inside a subagent that would otherwise be enforced", async () => {
  const tp = transcript([...LIVE, mcpDelta([], [SERVER])]);
  assertAllowed("gp after removal", await call("Read", sub("general-purpose", tp)), /was removed from this session/);
});

// --- order: pass-throughs that were silent stay silent -----------------------

test("a sub-threshold Bash in a restricted subagent still passes silently", async () => {
  const tp = transcript(LIVE);
  const r = await runHook("bash", { tool_name: "Bash", tool_input: { command: "ls" }, ...sub("restricted-probe", tp) });
  assert.equal(r.status, 0);
  assert.equal(r.stderr, "");
});

// --- bounce 1: two skyline servers, and the subagent deny sentence ----------

test("#49: with both skyline servers live, removing one stays enforced (either order); removing both allows", async () => {
  const both = [agentListing(), mcpDelta([SERVER, "skyline"], [])];
  for (const gone of [SERVER, "skyline"]) {
    const tp = transcript([...both, mcpDelta([], [gone])]);
    assertEnforced(`${gone} removed`, await call("Read", { transcript_path: tp }));
  }
  const tp = transcript([...both, mcpDelta([], [SERVER]), mcpDelta([], ["skyline"])]);
  assertAllowed("both removed", await call("Read", { transcript_path: tp }), /servers .* and .* were removed from this session, allowing Read/);
});

test("a reachable subagent's deny adds the ToolSearch sentence; the main-session deny does not", async () => {
  const tp = transcript(LIVE);
  const SENTENCE = " Subagents with all tools load these via ToolSearch the same way.";
  const main = await call("Read", { transcript_path: tp });
  const gp = await call("Read", sub("general-purpose", tp));
  assertEnforced("main", main);
  assertEnforced("general-purpose", gp);
  assert.ok(!main.stderr.includes(SENTENCE), "main deny unchanged");
  assert.equal(gp.stderr, main.stderr.replace(/\n$/, "") + SENTENCE + "\n");
});

// --- #87: a subagent has its own context, so it gets its own menu ------------

test("#87: a subagent gets the full menu after the main session used its own; its second refusal is short", async () => {
  const tp = transcript(LIVE);
  const session_id = "i87-shared-session";
  const SENTENCE = " Subagents with all tools load these via ToolSearch the same way.";
  const SHORT = `Use read({path:"${README}"}) instead of Read. (tool menu: see first refusal)\n`;
  const main = { session_id, transcript_path: tp };
  assertEnforced("main, first", await call("Read", main));
  assert.equal((await call("Read", main)).stderr, SHORT, "main, second");
  for (const agent_id of ["a1", "a2"]) {
    const gp = { ...sub("general-purpose", tp), session_id, agent_id };
    const first = await call("Read", gp);
    assertEnforced(`${agent_id}, first`, first);
    assert.ok(first.stderr.endsWith(SENTENCE + "\n"), `${agent_id}, first: subagent sentence`);
    const second = await call("Read", gp);
    assert.equal(second.status, 2, `${agent_id}, second`);
    assert.equal(second.stderr, SHORT, `${agent_id}, second`);
  }
});

test("#87: a call allowed by the reach guard does not use up the menu", async () => {
  const tp = transcript(LIVE);
  const id = { session_id: "i87-reach-allowed", agent_id: "a1" };
  assertAllowed("restricted", await call("Read", { ...sub("restricted-probe", tp), ...id }), /has no skyline tools/);
  assertEnforced("general-purpose", await call("Read", { ...sub("general-purpose", tp), ...id }));
});

// --- #71: reach is judged against the LIVE skyline servers -------------------

const BOTH_LIVE = [agentListing(), mcpDelta([SERVER, "skyline"], [])];
const BARE_LIVE = [agentListing(), mcpDelta(["skyline"], [])];

test("#71: both servers live, the plugin server excluded: enforced (the bare tools stay loadable); excluding both is allowed", async () => {
  const tp = transcript(BOTH_LIVE);
  assertEnforced("except-server, both live", await call("Read", sub("except-server", tp)));
  assertEnforced("except-bare, both live", await call("Read", sub("except-bare", tp)));
  assertAllowed("except-both", await call("Read", sub("except-both", tp)), /subagent except-both has no skyline tools/);
  assertAllowed("except-toolsearch", await call("Read", sub("except-toolsearch", tp)), /subagent except-toolsearch has no skyline tools/);
});

test("#71: only the plugin server live, a list naming only a bare mcp__skyline__ tool is allowed", async () => {
  const tp = transcript(LIVE);
  assertAllowed("bare-reader", await call("Read", sub("bare-reader", tp)), /subagent bare-reader has no skyline tools, allowing Read/);
  assertEnforced("skyline-reader", await call("Read", sub("skyline-reader", tp)));
  assertEnforced("wild-mcp", await call("Read", sub("wild-mcp", tp)));
});

test("#71: both live, either spelling in a list reaches; only the bare server live mirrors the plugin-only case", async () => {
  const both = transcript(BOTH_LIVE);
  for (const type of ["bare-reader", "skyline-reader"]) assertEnforced(type + ", both live", await call("Read", sub(type, both)));
  const bare = transcript(BARE_LIVE);
  assertEnforced("bare-reader, bare live", await call("Read", sub("bare-reader", bare)));
  assertAllowed("skyline-reader, bare live", await call("Read", sub("skyline-reader", bare)), /subagent skyline-reader has no skyline tools/);
  assertEnforced("except-server, bare live", await call("Read", sub("except-server", bare)));
  assertAllowed("except-bare, bare live", await call("Read", sub("except-bare", bare)), /subagent except-bare has no skyline tools/);
});

test("#71: with no server events in the transcript, #70 name matching is unchanged", async () => {
  const tp = transcript([agentListing()]);
  for (const type of ["bare-reader", "skyline-reader", "wild-mcp", "except-one-skyline", "general-purpose"]) {
    assertEnforced(type + ", no events", await call("Read", sub(type, tp)));
  }
  for (const type of ["except-server", "except-bare", "except-both", "except-toolsearch", "searcher"]) {
    assertAllowed(type + ", no events", await call("Read", sub(type, tp)), new RegExp("subagent " + type + " has no skyline tools"));
  }
});

test("#71: two removed servers read 'servers X and Y were removed'; one keeps the singular", async () => {
  const tp = transcript([...BOTH_LIVE, mcpDelta([], [SERVER]), mcpDelta([], ["skyline"])]);
  assertAllowed("both removed", await call("Read", { transcript_path: tp }), /^skyline-enforce: the skyline MCP servers plugin:skyline-claude:skyline and skyline were removed from this session, allowing Read\n$/);
  const one = transcript([...LIVE, mcpDelta([], [SERVER])]);
  assertAllowed("one removed", await call("Read", { transcript_path: one }), /^skyline-enforce: the skyline MCP server plugin:skyline-claude:skyline was removed from this session, allowing Read\n$/);
});
