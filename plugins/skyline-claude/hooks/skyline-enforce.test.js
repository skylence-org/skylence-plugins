// node:test for skyline-enforce.js (#549 daemon/threshold + #706 replacement guidance).
// Run with: node --test plugins/skyline-claude/hooks/skyline-enforce.test.js
//
// #706 acceptance matrix:
//   - every denial carries exact substitute (git diff / grep -rli / cat / Read / Write)
//   - out-of-tree Write/Read pass through
//   - "full guidance shown once per session" one-liner is GONE
//   - second denial still carries substitute (idempotent)
// #87: the ToolSearch select string comes with the first denial of an agent
//   context (session, or subagent inside it); later ones point back to it.
// Keeps: daemon-down passthrough, sub-threshold silence.
// Self-contained; cleans its marker files.

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync, spawn } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

// The suite may run inside a herdr pane: #84 changes what the hook does there,
// so only the #84 tests set this.
delete process.env.HERDR_ENV;

const HOOK = path.resolve(__dirname, "skyline-enforce.js");
// Ephemeral port to avoid clashes with parallel hook suites / leftover dummies.
const UP_PORT = 18000 + (process.pid % 1000);

function getReminderMarker(sess) {
  const key = String(sess).replace(/[^a-z0-9_-]/gi, "_");
  return path.join(os.tmpdir(), `skyline-enforce-reminder-${key}.marker`);
}

function getMenuMarker(sess) {
  const key = String(sess).replace(/[^a-z0-9_-]/gi, "_");
  return path.join(os.tmpdir(), `skyline-enforce-menu-${key}.marker`);
}

// legacy marker name from pre-#706 throttle — clean if present so old runs don't leak
function getLegacyMarker(sess) {
  const key = String(sess).replace(/[^a-z0-9_-]/gi, "_");
  return path.join(os.tmpdir(), `skyline-enforce-session-${key}.marker`);
}

// #84: one session per command and HERDR_ENV value, so each gets a first refusal.
const ORG_OFF_SESSIONS = 24;

const SESSIONS = [
  "sess-down",
  "sess-up1",
  "sess-up2",
  "sess-small",
  "sess-normal",
  "sess-grep-php",
  "sess-grep-config",
  "sess-git-diff",
  "sess-grep-rli",
  "sess-cat",
  "sess-write-out",
  "sess-write-in",
  "sess-read-in",
  "sess-idempotent",
  "sess-toolsearch",
  "sess-compound",
  "sess-env-unset",
  "sess-find-name",
  "sess-glob-mode",
  "sess-edit-in",
  "sess-marker-order",
  "sess-grep-flagval",
  "sess-ls-abs",
  "sess-lifecycle",
  "sess-lifecycle-narrow",
  "sess-lifecycle-grep",
  "sess-lifecycle-down",
  "sess-env-inspect",
  "sess-env-narrow-exec",
  "sess-env-narrow-flag",
  "sess-env-narrow-grep",
  "sess-env-down",
  "sess-lifecycle-redirect",
  "sess-wscopy",
  "sess-othergit",
  "sess-scratch",
  "sess-menu-golden",
  "sess-menu-golden-php",
  "sess-menu-modes",
  "sess-menu-a",
  "sess-menu-b",
  "sess-menu-env",
  "sess-menu-unwritable",
  "sess-menu-passthrough",
  "sess-hunt-a",
  "sess-hunt-b",
  "sess-org-pass",
  "sess-org-slot",
  "sess-org-refuse",
  "sess-org-menu",
  "sess-nogit",
  ...Array.from({ length: ORG_OFF_SESSIONS }, (_, i) => `sess-org-off-${i}`),
  // no session id at all: the hook falls back to its ppid, this process
  String(process.pid),
];

function cleanMarkers() {
  for (const s of SESSIONS) {
    try {
      fs.rmSync(getReminderMarker(s), { force: true });
    } catch {}
    try {
      fs.rmSync(getMenuMarker(s), { force: true });
    } catch {}
    try {
      fs.rmSync(getLegacyMarker(s), { force: true });
    } catch {}
  }
}

let pyServer = null;
let testPort = 0;

before(async () => {
  cleanMarkers();

  const pyCode = `
import http.server, socketserver, threading, sys
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200)
        self.end_headers()
        self.wfile.write(b"ok")
    def log_message(self, *a): pass
port = ${UP_PORT}
try:
    socketserver.TCPServer.allow_reuse_address = True
    httpd = socketserver.TCPServer(("127.0.0.1", port), H)
    t = threading.Thread(target=httpd.serve_forever, daemon=True)
    t.start()
    print("READY " + str(port), flush=True)
    sys.stdin.read()
except Exception as e:
    print("ERR", e, flush=True)
    sys.exit(1)
`;
  const pyCmd = process.platform === "win32" ? "python" : "python3";
  pyServer = spawn(pyCmd, ["-c", pyCode], { stdio: ["pipe", "pipe", "pipe"] });
  await new Promise((resolve, reject) => {
    let buf = "";
    const ondata = (d) => {
      buf += d.toString();
      if (buf.includes("READY")) {
        pyServer.stdout.removeListener("data", ondata);
        resolve();
      }
    };
    pyServer.stdout.on("data", ondata);
    pyServer.stderr.on("data", () => {});
    pyServer.on("error", reject);
    setTimeout(() => reject(new Error("python dummy server failed to start")), 3000);
  });
  testPort = UP_PORT;
});

after(() => {
  if (pyServer) {
    try {
      pyServer.stdin.end();
    } catch {}
    pyServer.kill("SIGKILL");
  }
  cleanMarkers();
});

function runHook(mode, envExtra = {}, stdinJson = null) {
  const env = {
    ...process.env,
    SKYLINE_DAEMON_HOST: "127.0.0.1",
    SKYLINE_DAEMON_PORT: String(testPort || 19999),
    ...envExtra,
  };
  const opts = {
    cwd: __dirname,
    env,
    encoding: "utf8",
    input: stdinJson ? JSON.stringify(stdinJson) : undefined,
  };
  return spawnSync(process.execPath, [HOOK, mode], opts);
}

function assertNoDeadOneLiner(stderr) {
  assert.ok(
    !stderr.includes("full guidance shown once per session"),
    "dead one-liner must be gone"
  );
}

function assertHasToolSearch(stderr) {
  assert.match(stderr, /ToolSearch\("select:mcp__skyline__/, "ToolSearch select present");
  // Both wire spellings must be offered: `select:` is exact-name matching, so
  // a single hardcoded prefix resolves ZERO tools on a client that namespaces
  // the server the other way (skylence-plugins#41). Asserting only one
  // spelling is what let that ship.
  assert.match(
    stderr,
    /select:[^"]*mcp__plugin_skyline-claude_skyline__read/,
    "plugin-namespaced spelling present"
  );
  assert.match(
    stderr,
    /select:[^"]*mcp__skyline__read/,
    "bare-server spelling present"
  );
}

// #87: a later refusal points back to the menu and repeats none of it.
function assertShortForm(stderr) {
  assert.ok(stderr.includes(" (tool menu: see first refusal)"), "short pointer present; stderr was: " + stderr);
  assert.ok(!stderr.includes("select:"), "no select string; stderr was: " + stderr);
  assert.ok(!stderr.includes("Tools deferred?"), "no ToolSearch line; stderr was: " + stderr);
}

// --- retained #549 behaviors ----------------------------------------------

test("daemon-down passthrough: notice on stderr, exit 0, no block", () => {
  const res = runHook(
    "bash",
    { SKYLINE_DAEMON_PORT: "19999", CLAUDE_SESSION_ID: "sess-down" },
    {
      tool_input: {
        command:
          "ls -la /some/long/path/that/is/over/threshold/or/has/pipe|but/for/down/we/force",
      },
    }
  );
  assert.equal(res.status, 0, `exit code was ${res.status}`);
  assert.match(res.stderr, /skyline daemon unreachable/, "notice emitted");
  assert.ok(res.stderr.includes("allowing native tool"), "notice is the passthrough one");
  assert.equal(res.stdout, "", "no stdout");
});

test("sub-threshold silence: short cmd no pipe/redirect => exit 0, no output at all", () => {
  const shortCmd = "ls -1";
  assert.ok(shortCmd.length < 120, "test cmd is sub");
  const res = runHook(
    "bash",
    { CLAUDE_SESSION_ID: "sess-small" },
    { tool_input: { command: shortCmd } }
  );
  assert.equal(res.status, 0);
  assert.equal(res.stderr, "");
  assert.equal(res.stdout, "");
});

// --- #706: substitute on every denial -------------------------------------
// Size threshold (#549) still skips short bash with no pipe/redirect. Matrix
// commands use a pipe or length >=120 so they are actually denied; mapping
// always uses the first pipeline stage / leading argv.

test("#706 git diff => git({subcommand:\"diff\"}) on every denial", () => {
  // pipe defeats size threshold; first stage still maps to git diff
  const r = runHook(
    "bash",
    { CLAUDE_SESSION_ID: "sess-git-diff" },
    { tool_input: { command: "git diff | cat" } }
  );
  assert.equal(r.status, 2, "denied");
  assert.match(r.stderr, /git\(\{subcommand:"diff"\}\)/, "exact substitute");
  assertHasToolSearch(r.stderr);
  assertNoDeadOneLiner(r.stderr);
});

test("#706 git diff long form (>=120 chars): substitute present", () => {
  const long = "git diff " + "a".repeat(120);
  const r = runHook(
    "bash",
    { CLAUDE_SESSION_ID: "sess-up2" },
    { tool_input: { command: long } }
  );
  assert.equal(r.status, 2);
  assert.match(r.stderr, /git\(\{subcommand:"diff"\}\)/);
  assertHasToolSearch(r.stderr);
  assertNoDeadOneLiner(r.stderr);
});

test("#706 grep -rli pattern => grep({pattern})", () => {
  // pipe so size threshold does not skip
  const r = runHook(
    "bash",
    { CLAUDE_SESSION_ID: "sess-grep-rli" },
    { tool_input: { command: "grep -rli 'Meting' . | head -20" } }
  );
  assert.equal(r.status, 2);
  assert.match(r.stderr, /grep\(\{pattern:"Meting"\}\)/, "pattern mapped");
  assertHasToolSearch(r.stderr);
  assertNoDeadOneLiner(r.stderr);
});

test("#706 cat file => read({path})", () => {
  const r = runHook(
    "bash",
    { CLAUDE_SESSION_ID: "sess-cat" },
    { tool_input: { command: "cat src/App/Models/User.php | head -50" } }
  );
  assert.equal(r.status, 2);
  assert.match(
    r.stderr,
    /read\(\{path:"\/[^"]+src\/App\/Models\/User\.php"\}\)/,
    "#415 F2: cat maps to read with an ABSOLUTE path"
  );
  assert.ok(!r.stderr.includes('path:"src/'), "no relative path in cat remediation");
  assertHasToolSearch(r.stderr);
  assertNoDeadOneLiner(r.stderr);
});

test("#706 Read inside tree => deny with read({path})", () => {
  // hooks dir is inside the plugins repo tree
  const inside = path.join(__dirname, "skyline-enforce.js");
  const r = runHook(
    "read",
    { CLAUDE_SESSION_ID: "sess-read-in", CLAUDE_PROJECT_DIR: path.resolve(__dirname, "../../..") },
    {
      cwd: path.resolve(__dirname, "../../.."),
      tool_input: { file_path: inside },
    }
  );
  assert.equal(r.status, 2, "in-tree Read denied");
  assert.match(r.stderr, /read\(\{path:/);
  assert.ok(r.stderr.includes(inside) || r.stderr.includes("read"), "path or tool present");
  assertHasToolSearch(r.stderr);
  assertNoDeadOneLiner(r.stderr);
});

test("#706 Write outside tree (e.g. ~/.claude) => pass through exit 0", () => {
  const outside = path.join(os.homedir(), ".claude", "memory", "foo.md");
  const r = runHook(
    "edit",
    { CLAUDE_SESSION_ID: "sess-write-out", CLAUDE_PROJECT_DIR: path.resolve(__dirname, "../../..") },
    {
      cwd: path.resolve(__dirname, "../../.."),
      tool_name: "Write",
      tool_input: { file_path: outside, content: "x" },
    }
  );
  assert.equal(r.status, 0, "out-of-tree Write must pass");
  assert.equal(r.stderr, "", "no deny noise for out-of-tree");
});

// --- workspace-copy containment (field report 2026-08-01) ------------------
// A skyrift/skyline workspace copy is a SIBLING of the repo
// (`<repo>-workspaces/<name>`), so it fails the root-prefix test — but it is
// code, and it used to slip through the ~/.claude carve-out unsteered while
// every Bash call in the same session was steered. The skyline-first mandate
// follows the FILE, not the session cwd.

test("Write into a sibling workspace copy (.skyrift-workspace marker) => deny", () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "enforce-wscopy-"));
  try {
    const probe = path.join(base, "repo-workspaces", "probe");
    fs.mkdirSync(path.join(probe, "src"), { recursive: true });
    fs.writeFileSync(path.join(probe, ".skyrift-workspace"), "");
    const target = path.join(probe, "src", "x.php");
    const r = runHook(
      "edit",
      { CLAUDE_SESSION_ID: "sess-wscopy", CLAUDE_PROJECT_DIR: path.resolve(__dirname, "../../..") },
      {
        cwd: path.resolve(__dirname, "../../.."),
        tool_name: "Write",
        tool_input: { file_path: target, content: "x" },
      }
    );
    assert.equal(r.status, 2, "workspace-copy Write must be steered, not exempted");
    assert.match(r.stderr, /create\(\{path:/);
    assertHasToolSearch(r.stderr);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("Write into some other git tree => deny (mandate follows the file)", () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "enforce-othergit-"));
  try {
    fs.mkdirSync(path.join(base, ".git"), { recursive: true });
    const target = path.join(base, "y.rs");
    const r = runHook(
      "edit",
      { CLAUDE_SESSION_ID: "sess-othergit", CLAUDE_PROJECT_DIR: path.resolve(__dirname, "../../..") },
      {
        cwd: path.resolve(__dirname, "../../.."),
        tool_name: "Write",
        tool_input: { file_path: target, content: "x" },
      }
    );
    assert.equal(r.status, 2, "any-code-tree Write must be steered");
    assert.match(r.stderr, /create\(\{path:/);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("Write to a non-repo scratch path still passes through", () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "enforce-scratch-"));
  try {
    const target = path.join(base, "note.txt");
    const r = runHook(
      "edit",
      { CLAUDE_SESSION_ID: "sess-scratch", CLAUDE_PROJECT_DIR: path.resolve(__dirname, "../../..") },
      {
        cwd: path.resolve(__dirname, "../../.."),
        tool_name: "Write",
        tool_input: { file_path: target, content: "x" },
      }
    );
    assert.equal(r.status, 0, "genuinely non-code destination must still pass");
    assert.equal(r.stderr, "", "no deny noise for scratch");
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("#706 Write inside tree => deny with create({path})", () => {
  const inside = path.join(__dirname, "NEWFILE-enforce-test.txt");
  const r = runHook(
    "edit",
    { CLAUDE_SESSION_ID: "sess-write-in", CLAUDE_PROJECT_DIR: path.resolve(__dirname, "../../..") },
    {
      cwd: path.resolve(__dirname, "../../.."),
      tool_name: "Write",
      tool_input: { file_path: inside, content: "hello" },
    }
  );
  assert.equal(r.status, 2, "in-tree Write denied");
  assert.match(r.stderr, /create\(\{path:/, "Write maps to create");
  assertHasToolSearch(r.stderr);
  assertNoDeadOneLiner(r.stderr);
});

test("#706 second denial still carries substitute (idempotent, no dead one-liner; #87 menu not repeated)", () => {
  const sess = "sess-idempotent";
  const cmd = { tool_input: { command: "grep -rli 'foo' . | head -5" } };
  const r1 = runHook("bash", { CLAUDE_SESSION_ID: sess }, cmd);
  const r2 = runHook("bash", { CLAUDE_SESSION_ID: sess }, cmd);
  assert.equal(r1.status, 2);
  assert.equal(r2.status, 2);
  assert.match(r1.stderr, /grep\(\{pattern:"foo"\}\)/);
  assert.match(r2.stderr, /grep\(\{pattern:"foo"\}\)/, "repeat still has substitute");
  assertHasToolSearch(r1.stderr);
  assertShortForm(r2.stderr);
  assertNoDeadOneLiner(r1.stderr);
  assertNoDeadOneLiner(r2.stderr);
  // field #11: second may collapse long reminder, but substitute stays
  assert.ok(!r2.stderr.includes("full guidance shown once"), "no legacy one-liner");
});

test("#706 ToolSearch select string on the first read deny", () => {
  const inside = path.join(__dirname, "skyline-enforce.js");
  const r = runHook(
    "read",
    {
      CLAUDE_SESSION_ID: "sess-toolsearch",
      CLAUDE_PROJECT_DIR: path.resolve(__dirname, "../../.."),
    },
    {
      cwd: path.resolve(__dirname, "../../.."),
      tool_input: { file_path: inside },
    }
  );
  assert.equal(r.status, 2);
  assertHasToolSearch(r.stderr);
  assert.match(
    r.stderr,
    /mcp__skyline__git/,
    "CORE menu includes git"
  );
});

// --- #87: the ToolSearch menu prints once per agent context ----------------

const REPO = path.resolve(__dirname, "../../..");
const HOOK_FILE = path.join(__dirname, "skyline-enforce.js");
// Spelled out, not built: this is the text the first refusal must keep.
const MENU =
  "select:mcp__skyline__read,mcp__plugin_skyline-claude_skyline__read," +
  "mcp__skyline__edit,mcp__plugin_skyline-claude_skyline__edit," +
  "mcp__skyline__create,mcp__plugin_skyline-claude_skyline__create," +
  "mcp__skyline__grep,mcp__plugin_skyline-claude_skyline__grep," +
  "mcp__skyline__tree,mcp__plugin_skyline-claude_skyline__tree," +
  "mcp__skyline__find,mcp__plugin_skyline-claude_skyline__find," +
  "mcp__skyline__git,mcp__plugin_skyline-claude_skyline__git," +
  "mcp__skyline__run,mcp__plugin_skyline-claude_skyline__run," +
  "mcp__skyline__definition,mcp__plugin_skyline-claude_skyline__definition," +
  "mcp__skyline__references,mcp__plugin_skyline-claude_skyline__references," +
  "mcp__skyline__symbols,mcp__plugin_skyline-claude_skyline__symbols";
const PHP_MENU = MENU + ",mcp__skyline__symbol_card,mcp__plugin_skyline-claude_skyline__symbol_card";

// As Claude Code calls the hook: session_id on stdin, no CLAUDE_SESSION_ID.
const NO_ENV_SESSION = { CLAUDE_SESSION_ID: undefined, CLAUDE_PROJECT_DIR: REPO };
const readCall = (extra) => ({ cwd: REPO, tool_name: "Read", tool_input: { file_path: HOOK_FILE }, ...extra });
const globCall = (extra) => ({ cwd: REPO, tool_name: "Glob", tool_input: { pattern: "**/*.js" }, ...extra });

test("#87 first refusal: exact text with the full menu", () => {
  const r = runHook("read", NO_ENV_SESSION, readCall({ session_id: "sess-menu-golden" }));
  assert.equal(r.status, 2);
  assert.equal(
    r.stderr,
    `Use read({path:"${HOOK_FILE}"}) instead of Read. Tools deferred? run ToolSearch("${MENU}") then retry.\n`
  );
});

test("#87 PHP project: the symbol_card sentence comes with the menu and leaves with it", () => {
  const php = markerDir("composer.json");
  try {
    const call = globCall({ cwd: php, session_id: "sess-menu-golden-php" });
    const env = { ...NO_ENV_SESSION, SKYLINE_ACUITY_MCP_PHP: undefined };
    const r1 = runHook("glob", env, call);
    assert.equal(r1.status, 2);
    assert.equal(
      r1.stderr,
      `Use find({glob:"**/*.js"}) instead of Glob. Tools deferred? run ToolSearch("${PHP_MENU}") then retry.` +
        " PHP project: symbol_card answers symbol questions (declaration + callers + resolution) in one call.\n"
    );
    const r2 = runHook("glob", env, call);
    assert.equal(r2.status, 2);
    assert.equal(r2.stderr, 'Use find({glob:"**/*.js"}) instead of Glob. (tool menu: see first refusal)\n');
  } finally {
    cleanup(php);
  }
});

test("#87 later refusals in the session, other modes: exact substitute plus the short pointer", () => {
  const session_id = "sess-menu-modes";
  assertHasToolSearch(runHook("read", NO_ENV_SESSION, readCall({ session_id })).stderr);
  const glob = runHook("glob", NO_ENV_SESSION, globCall({ session_id }));
  assert.equal(glob.status, 2);
  assert.equal(glob.stderr, 'Use find({glob:"**/*.js"}) instead of Glob. (tool menu: see first refusal)\n');
  const bash = runHook("bash", NO_ENV_SESSION, {
    cwd: REPO,
    session_id,
    tool_name: "Bash",
    tool_input: { command: "git diff | cat" },
  });
  assert.equal(bash.status, 2);
  assert.equal(
    bash.stderr,
    'Use git({subcommand:"diff"}) instead of Bash `git diff | cat`. (tool menu: see first refusal)\n'
  );
});

test("#87 another session_id under the same parent process gets the full menu", () => {
  for (const session_id of ["sess-menu-a", "sess-menu-b"]) {
    assertHasToolSearch(runHook("read", NO_ENV_SESSION, readCall({ session_id })).stderr);
    assertShortForm(runHook("read", NO_ENV_SESSION, readCall({ session_id })).stderr);
  }
});

test("#87 stdin session_id wins over CLAUDE_SESSION_ID", () => {
  const env = { ...NO_ENV_SESSION, CLAUDE_SESSION_ID: "sess-menu-env" };
  // sess-menu-a already burned its marker in the test above.
  assertShortForm(runHook("read", env, readCall({ session_id: "sess-menu-a" })).stderr);
  assertHasToolSearch(runHook("read", env, readCall()).stderr);
  assertShortForm(runHook("read", env, readCall()).stderr);
});

test("#87 the marker cannot be created (no temp dir): every refusal prints the menu", () => {
  const gone = path.join(os.tmpdir(), `enforce-no-such-dir-${process.pid}`);
  const env = { ...NO_ENV_SESSION, TMPDIR: gone, TEMP: gone, TMP: gone };
  for (let i = 0; i < 2; i++) {
    const r = runHook("read", env, readCall({ session_id: "sess-menu-unwritable" }));
    assert.equal(r.status, 2);
    assertHasToolSearch(r.stderr);
  }
});

test("#87 a passed-through call does not use up the menu", () => {
  const session_id = "sess-menu-passthrough";
  const down = runHook("read", { ...NO_ENV_SESSION, SKYLINE_DAEMON_PORT: "19999" }, readCall({ session_id }));
  assert.equal(down.status, 0, "daemon down");
  const outside = path.join(os.homedir(), ".claude", "memory", "foo.md");
  const out = runHook("read", NO_ENV_SESSION, readCall({ session_id, tool_input: { file_path: outside } }));
  assert.equal(out.status, 0, "out of tree");
  const small = runHook("bash", NO_ENV_SESSION, { cwd: REPO, session_id, tool_input: { command: "ls -1" } });
  assert.equal(small.status, 0, "sub-threshold");
  const r = runHook("read", NO_ENV_SESSION, readCall({ session_id }));
  assert.equal(r.status, 2);
  assertHasToolSearch(r.stderr);
});

test("#87 the symbol-hunt reminder uses the same key and its own marker", () => {
  for (const session_id of ["sess-hunt-a", "sess-hunt-b"]) {
    const hunt = { cwd: REPO, session_id, tool_name: "Grep", tool_input: { pattern: "use App\\Models\\User" } };
    assertHasToolSearch(runHook("read", NO_ENV_SESSION, readCall({ session_id })).stderr);
    const r1 = runHook("grep", NO_ENV_SESSION, hunt);
    assertShortForm(r1.stderr);
    assert.match(r1.stderr, /Symbol hunt\?/, "the menu denial did not use up the reminder");
    const r2 = runHook("grep", NO_ENV_SESSION, hunt);
    assertShortForm(r2.stderr);
    assert.match(r2.stderr, /reminder omitted/);
  }
});

test("#87 no session id anywhere: the parent pid is the key", () => {
  assertHasToolSearch(runHook("read", NO_ENV_SESSION, readCall()).stderr);
  assert.ok(fs.existsSync(getMenuMarker(process.pid)), "marker named after the parent pid");
  assertShortForm(runHook("read", NO_ENV_SESSION, readCall()).stderr);
});

// --- retained symbol-hunt steering ----------------------------------------

function markerDir(file) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "enforce-marker-"));
  fs.writeFileSync(path.join(d, file), "{}");
  return d;
}
function cleanup(d) {
  try {
    fs.rmSync(d, { recursive: true, force: true });
  } catch {}
}

test("native Grep redirect with `use App\\Models\\User` in a composer cwd: message contains `symbol_card`", () => {
  const sess = "sess-grep-php";
  const php = markerDir("composer.json");
  try {
    const r = runHook(
      "grep",
      { CLAUDE_SESSION_ID: sess },
      {
        cwd: php,
        tool_input: { pattern: "use App\\Models\\User" },
      }
    );
    assert.equal(r.status, 2, "still denies (redirects)");
    assert.match(r.stderr, /grep\(\{pattern:/, "substitute present");
    assert.match(
      r.stderr,
      /symbol_card/,
      "steering or PHP note mentions symbol_card"
    );
    assertNoDeadOneLiner(r.stderr);
  } finally {
    cleanup(php);
  }
});

test("native Grep redirect with a config-key pattern: base substitute, no Symbol hunt sentence", () => {
  const sess = "sess-grep-config";
  const r = runHook(
    "grep",
    { CLAUDE_SESSION_ID: sess },
    {
      tool_input: { pattern: "some config key with spaces" },
    }
  );
  assert.equal(r.status, 2);
  assert.match(r.stderr, /grep\(\{pattern:"some config key with spaces"\}\)/);
  assert.ok(!r.stderr.includes("Symbol hunt?"), "no steering sentence for non-symbol pattern");
  assertHasToolSearch(r.stderr);
});

test("bash long command without pipe still triggers when >=120", () => {
  const longNoPipe = "echo " + "x".repeat(130);
  const res = runHook(
    "bash",
    { CLAUDE_SESSION_ID: "sess-normal" },
    { tool_input: { command: longNoPipe } }
  );
  assert.equal(res.status, 2);
  assert.match(
    res.stderr,
    /run\(\{argv:\["sh","-c","echo x/,
    "long bash maps to argv-shape run"
  );
  assertHasToolSearch(res.stderr);
});

// --- bounce cycle 1 (todo 401): schema-valid substitutes + scoping ---------

test("#706 echo-headed `;`-compound => argv-shape run substitute", () => {
  const r = runHook(
    "bash",
    { CLAUDE_SESSION_ID: "sess-compound" },
    { tool_input: { command: "echo prep; git diff boost.json | head -20" } }
  );
  assert.equal(r.status, 2);
  assert.match(
    r.stderr,
    /run\(\{argv:\["sh","-c","echo prep; git diff boost\.json \| head -20"\]\}\)/,
    "whole line wrapped in sh -c argv"
  );
  assert.ok(!r.stderr.includes("run({command:"), "no schema-invalid command param");
  assertHasToolSearch(r.stderr);
  assertNoDeadOneLiner(r.stderr);
});

test("#706 CLAUDE_PROJECT_DIR unset: .git walk scopes, in-tree Read still denied", () => {
  const inside = path.join(__dirname, "skyline-enforce.js");
  const r = runHook(
    "read",
    {
      CLAUDE_SESSION_ID: "sess-env-unset",
      // undefined values are omitted from the child env (Node >= 12)
      CLAUDE_PROJECT_DIR: undefined,
      SKYLINE_PROJECT_ROOT: undefined,
    },
    { cwd: __dirname, tool_input: { file_path: inside } }
  );
  assert.equal(r.status, 2, "env-unset in-tree Read denied via .git walk");
  assert.match(r.stderr, /read\(\{path:/);
  assertHasToolSearch(r.stderr);
});

test("#706 find -name => find({glob,path})", () => {
  const r = runHook(
    "bash",
    { CLAUDE_SESSION_ID: "sess-find-name" },
    { tool_input: { command: "find . -name '*.php' | head -50" } }
  );
  assert.equal(r.status, 2);
  assert.match(
    r.stderr,
    /find\(\{glob:"\*\.php", path:"\/[^"]+"\}\)/,
    "find -name keeps the glob param and renders an ABSOLUTE path (never relative '.')"
  );
  assert.ok(!r.stderr.includes('path:"."'), "#411 no relative '.' path in remediation");
  assert.ok(!r.stderr.includes("find({pattern:"), "no schema-invalid pattern param");
});

test("#411 ls remediation renders an absolute path, never a relative '.'", () => {
  const r = runHook(
    "bash",
    { CLAUDE_SESSION_ID: "sess-ls-abs", CLAUDE_PROJECT_DIR: path.resolve(__dirname, "../../..") },
    { tool_input: { command: "ls -la | head -20" } }
  );
  assert.equal(r.status, 2);
  assert.ok(!r.stderr.includes('path:"."'), "no relative '.' path emitted");
  assert.match(
    r.stderr,
    /tree\(\{path:"\/[^"]+"\}\)/,
    "bare ls maps to tree with an ABSOLUTE path"
  );
});

test("#706 Glob => find({glob})", () => {
  const r = runHook(
    "glob",
    { CLAUDE_SESSION_ID: "sess-glob-mode" },
    { tool_input: { pattern: "**/*.js" } }
  );
  assert.equal(r.status, 2);
  assert.match(r.stderr, /find\(\{glob:"\*\*\/\*\.js"\}\)/, "Glob maps to glob param");
  assert.ok(!r.stderr.includes("find({pattern:"), "no schema-invalid pattern param");
});

test("#706 Edit inside tree => read-then-edit flow (edit has no path param)", () => {
  const inside = path.join(__dirname, "skyline-enforce.js");
  const r = runHook(
    "edit",
    {
      CLAUDE_SESSION_ID: "sess-edit-in",
      CLAUDE_PROJECT_DIR: path.resolve(__dirname, "../../.."),
    },
    {
      cwd: path.resolve(__dirname, "../../.."),
      tool_name: "Edit",
      tool_input: { file_path: inside, old_string: "a", new_string: "b" },
    }
  );
  assert.equal(r.status, 2, "in-tree Edit denied");
  assert.match(r.stderr, /read\(\{path:/, "flow starts with read");
  assert.match(r.stderr, /then edit with the returned ¶path#TAG anchor/, "honest flow");
  assert.ok(!r.stderr.includes("edit({path:"), "no schema-invalid path param");
});

test("field #11: non-symbol denial does not burn the steer marker", () => {
  const sess = "sess-marker-order";
  const r1 = runHook(
    "bash",
    { CLAUDE_SESSION_ID: sess },
    { tool_input: { command: "git diff | cat" } }
  );
  assert.equal(r1.status, 2);
  assert.ok(!r1.stderr.includes("Symbol hunt?"), "git diff is not a symbol hunt");
  const r2 = runHook(
    "grep",
    { CLAUDE_SESSION_ID: sess },
    { tool_input: { pattern: "use App\\Models\\User" } }
  );
  assert.equal(r2.status, 2);
  assert.match(r2.stderr, /Symbol hunt\?/, "first symbol-hunt denial still steers");
  assert.ok(
    !r2.stderr.includes("reminder omitted"),
    "marker not burned by earlier non-symbol denial"
  );
  const r3 = runHook(
    "grep",
    { CLAUDE_SESSION_ID: sess },
    { tool_input: { pattern: "use App\\Models\\User" } }
  );
  assert.equal(r3.status, 2);
  assert.match(r3.stderr, /reminder omitted/, "second symbol-hunt denial collapses");
  assert.match(r3.stderr, /grep\(\{pattern:/, "substitute never drops");
});

test("grep flag values are not taken as the pattern", () => {
  const r1 = runHook(
    "bash",
    { CLAUDE_SESSION_ID: "sess-grep-flagval" },
    { tool_input: { command: "grep -A 3 foo . | head" } }
  );
  assert.equal(r1.status, 2);
  assert.match(r1.stderr, /grep\(\{pattern:"foo"\}\)/, "-A value skipped");
  const r2 = runHook(
    "bash",
    { CLAUDE_SESSION_ID: "sess-grep-flagval" },
    { tool_input: { command: "grep --exclude-dir node_modules foo . | head" } }
  );
  assert.equal(r2.status, 2);
  assert.match(r2.stderr, /grep\(\{pattern:"foo"\}\)/, "--exclude-dir value skipped");
});

// --- daemon lifecycle pass-through (L4 hook friction, 2026-07-21) ----------
// Regression: the hook rewrote `skyline daemon restart` into run(...),
// i.e. restart the daemon through the daemon being restarted. Every command
// below is >=120 chars or contains a pipe, so isSubThreshold() cannot be the
// reason it passes: only the lifecycle exemption can be.

const LIFECYCLE_CASES = [
  [
    "restart with follow-up stages",
    "/Users/jv/.local/bin/skyline daemon restart --port 7333 && sleep 3 && " +
      "/Users/jv/.local/bin/skyline daemon status --port 7333 && curl -sS http://127.0.0.1:7333/health",
  ],
  ["kill-all through a pipe", "skyline daemon kill-all | tee /tmp/killall.log"],
  [
    "sh -c wrapped restart",
    'sh -c "cd /Users/jv && /Users/jv/.local/bin/skyline daemon restart --port 7333 --verbose" ; ' +
      "echo done-restarting-the-daemon-now-for-real",
  ],
  [
    "lifecycle verb in a later stage",
    "echo restarting the skyline service now for recovery purposes after the crash && " +
      "sleep 1 && skyline daemon restart --port 7333 --verbose",
  ],
  [
    "install with a flag before the verb",
    "/usr/local/bin/skyline daemon --port 7333 install --label com.skylence.skyline.daemon " +
      "--log /tmp/skyline-daemon-install.log --force",
  ],
  // #29: wrapper spellings and the pause/resume verbs. Each ends in a tee so
  // the size threshold cannot excuse it.
  ["env with an assignment", "env FOO=1 skyline daemon restart --port 7333 | tee /tmp/x.log"],
  ["env -u NAME", "env -u FOO skyline daemon restart --port 7333 | tee /tmp/x.log"],
  ["env -i with an assignment", "env -i PATH=/usr/bin skyline daemon restart --port 7333 | tee /tmp/x.log"],
  ["env -i -u with assignments", "env -i -u FOO BAR=2 PATH=/usr/bin skyline daemon stop | tee /tmp/x.log"],
  ["env -S payload", "env -S 'skyline daemon restart --port 7333' | tee /tmp/x.log"],
  ["bash -lc", 'bash -lc "skyline daemon restart --port 7333" | tee /tmp/x.log'],
  ["bash -ic", "bash -ic 'skyline daemon restart' | tee /tmp/x.log"],
  ["sh -xc", 'sh -xc "skyline daemon stop" | tee /tmp/x.log'],
  ["zsh -lc with a long-option before", 'zsh --no-rcs -lc "skyline daemon restart" | tee /tmp/x.log'],
  ["exec", "exec skyline daemon restart --port 7333 | tee /tmp/x.log"],
  ["eval, double-quoted", 'eval "skyline daemon restart --port 7333" | tee /tmp/x.log'],
  ["eval, single-quoted", "eval 'skyline daemon restart --port 7333' | tee /tmp/x.log"],
  ["eval, unquoted words", "eval skyline daemon restart --port 7333 | tee /tmp/x.log"],
  ["pause", "skyline daemon pause --port 7333 | tee /tmp/x.log"],
  ["resume", "skyline daemon resume --port 7333 | tee /tmp/x.log"],
  ["nested wrappers", 'sudo env FOO=1 bash -lc "exec skyline daemon pause" | tee /tmp/x.log'],
  // #73 item 1: the user switch's value is not the program word.
  ["sudo -u USER", "sudo -u root skyline daemon restart --port 7333 | tee /tmp/x.log"],
  ["sudo --user USER", "sudo --user root skyline daemon restart --port 7333 | tee /tmp/x.log"],
  ["sudo --user=USER", "sudo --user=root skyline daemon restart --port 7333 | tee /tmp/x.log"],
  ["sudo -E", "sudo -E skyline daemon restart --port 7333 | tee /tmp/x.log"],
  ["sudo -E -u USER -g GROUP", "sudo -E -u root -g wheel skyline daemon restart | tee /tmp/x.log"],
  // #73 item 3: a heredoc ends at its terminator, then the next line is a stage again.
  [
    "lifecycle line after a heredoc",
    "cat > /tmp/x.md <<EOF\nfoo | skyline daemon restart\nEOF\nskyline daemon restart --port 7333 | tee /tmp/x.log",
  ],
  ["lifecycle line after a newline", "echo recovering\nskyline daemon restart --port 7333 | tee /tmp/x.log"],
  // #73 bounce 1 (I1): a continuation inside a real lifecycle call is one stage.
  ["backslash-newline inside the lifecycle call", "skyline daemon \\\nrestart --port 7333 | tee /tmp/x.log"],
  // M1: <<< is a here-string, so the << at i+1 must not open a heredoc.
  ["here-string, then a lifecycle line", 'cat <<< "x" > /dev/null\nskyline daemon restart | tee /tmp/x.log'],
  // M2: backslash in the heredoc word; << inside $(( )); a comment apostrophe.
  ["heredoc word with a backslash", "cat > /tmp/x.md <<\\EOF\nfoo\nEOF\nskyline daemon restart | tee /tmp/x.log"],
  ["arithmetic shift is not a heredoc", "echo $((1<<2))\nskyline daemon restart --port 7333 | tee /tmp/x.log"],
  ["comment holding an apostrophe", "echo hi # it's fine\nskyline daemon restart --port 7333 | tee /tmp/x.log"],
  // M4: clustered value flags, BSD -a/-c, nice -n, |&.
  ["sudo -Eu USER", "sudo -Eu root skyline daemon restart --port 7333 | tee /tmp/x.log"],
  ["sudo -nu USER", "sudo -nu root skyline daemon restart --port 7333 | tee /tmp/x.log"],
  ["sudo -uUSER attached value", "sudo -uroot skyline daemon restart --port 7333 | tee /tmp/x.log"],
  ["sudo -a TYPE", "sudo -a bsd_auth skyline daemon restart --port 7333 | tee /tmp/x.log"],
  ["sudo -c CLASS", "sudo -c staff skyline daemon restart --port 7333 | tee /tmp/x.log"],
  ["nice -n N", "nice -n 5 skyline daemon restart --port 7333 | tee /tmp/x.log"],
  ["|& as a pipe separator", "true |& skyline daemon restart --port 7333 | tee /tmp/x.log"],
  // #73 bounce 2: N1 (an escaped char is part of the word, so the # after it is no comment), m1, m2.
  ["escaped space, then #", "echo a\\ #x; skyline daemon restart | tee /tmp/x.log"],
  ["escaped semicolon, then #", "echo a\\;#; skyline daemon restart | tee /tmp/x.log"],
  ["backslash-CR-LF is an escaped CR, then a newline", "echo foo \\\r\nskyline daemon restart | tee /tmp/x.log"],
  ["sudo --login-class CLASS", "sudo --login-class staff skyline daemon restart --port 7333 | tee /tmp/x.log"],
  ["sudo --login-class=CLASS", "sudo --login-class=staff skyline daemon restart --port 7333 | tee /tmp/x.log"],
  ["sudo --auth-type TYPE", "sudo --auth-type bsd_auth skyline daemon restart --port 7333 | tee /tmp/x.log"],
  ["sudo --auth-type=TYPE", "sudo --auth-type=bsd_auth skyline daemon restart --port 7333 | tee /tmp/x.log"],
];

for (const [label, command] of LIFECYCLE_CASES) {
  test(`daemon lifecycle passes through: ${label}`, () => {
    assert.ok(
      command.length >= 120 || /[|><]/.test(command),
      "case must defeat the size threshold, else it proves nothing"
    );
    const r = runHook(
      "bash",
      { CLAUDE_SESSION_ID: "sess-lifecycle" },
      { tool_input: { command } }
    );
    assert.equal(r.status, 0, `must not block; stderr was: ${r.stderr}`);
    assert.ok(
      !r.stderr.includes("run("),
      "must never advise restarting the daemon through the daemon"
    );
    assert.match(r.stderr, /daemon lifecycle command/, "explicit pass-through notice");
  });
}

// #29 "What NOT to change": none of these is the tokenized command
// "skyline daemon <lifecycle verb>", so each must still redirect (exit 2) and
// never print the pass-through notice. Each is padded past the size threshold.
const MUST_REDIRECT = [
  ["grep for the phrase", 'grep -rn "skyline daemon restart" docs/ | head -40'],
  ["cat a restart-notes log", "cat /Users/jv/notes/skyline-daemon-restart-notes.log | head -40"],
  ["heredoc body holding the phrase", "cat > /tmp/notes.md <<EOF\nskyline daemon restart\nEOF"],
  ["./myskyline", "./myskyline daemon restart --port 7333 | tee /tmp/x.log"],
  ["skylinex", "skylinex daemon restart --port 7333 | tee /tmp/x.log"],
  ["command substitution as the program", "$(echo skyline) daemon restart --port 7333 | tee /tmp/x.log"],
  ["daemon status", "skyline daemon status --port 7333 | tee /tmp/x.log"],
  ["env -u eats skyline, leaving daemon as the program", "env -u skyline daemon restart | tee /tmp/x.log"],
  ["bash -lc wrapping status", 'bash -lc "skyline daemon status" | tee /tmp/x.log'],
  ["eval wrapping a grep", "eval \"grep -rn 'skyline daemon restart' docs/\" | head -40"],
  ["exec grep", 'exec grep -rn "skyline daemon restart" docs/ | head -40'],
  // #73 item 1: -u eats skyline, leaving daemon as the program.
  ["sudo -u eats skyline, leaving daemon as the program", "sudo -u skyline daemon restart | tee /tmp/x.log"],
  ["sudo --user eats skyline", "sudo --user skyline daemon restart | tee /tmp/x.log"],
  // #73 item 3: separators inside quotes and heredoc bodies are data.
  ["single-quoted semicolon", "echo 'a; skyline daemon restart --port 1' | tee /tmp/x.log"],
  ["double-quoted &&", 'echo "a && skyline daemon restart" | tee /tmp/x.log'],
  ["heredoc body holding a pipe stage", "cat > /tmp/notes.md <<EOF\nfoo | skyline daemon restart\nEOF"],
  ["quoted heredoc word", "cat > /tmp/notes.md <<'EOF'\nfoo; skyline daemon restart\nEOF"],
  ["dash heredoc with tab-indented terminator", "cat > /tmp/notes.md <<-EOF\n\tskyline daemon restart\n\tEOF"],
  ["unterminated heredoc", "cat > /tmp/notes.md <<EOF\nskyline daemon restart"],
  // #73 bounce 1 (I1): escapes keep a separator or a newline from splitting stages.
  ["backslash-newline continuation into data", "echo foo \\\nskyline daemon restart --port 1 | tee /tmp/x.log"],
  ["escaped semicolon", "echo \\; skyline daemon restart | tee /tmp/x.log"],
  ["escaped pipe", "echo a \\| skyline daemon restart > /tmp/x.log"],
  ["escaped quote inside double quotes", 'echo "a\\"; skyline daemon restart --port 1" | tee /tmp/x.log'],
  ["escaped semicolon in an env -S payload", "nohup env -S 'echo a\\; skyline daemon restart' | tee /tmp/x.log"],
  // M3: an unquoted # at a word start comments out the rest of the line.
  ["comment holding a separator", "echo hi # note; skyline daemon restart --port 1 | tee /tmp/x.log"],
  // #73 bounce 2 (N1): a # glued to a word, by an escape or a continuation, is not a comment.
  ["continuation glues # onto the lifecycle word", "skyline daemon restart\\\n#x | tee /tmp/x.log"],
  ["continuation after a space leaves # a comment", "echo a \\\n#x; skyline daemon restart | tee /tmp/x.log"],
];

for (const [label, command] of MUST_REDIRECT) {
  test("lifecycle exemption stays narrow, still redirects: " + label, () => {
    assert.ok(command.length >= 120 || /[|><]/.test(command), "case must defeat the size threshold");
    const r = runHook("bash", { CLAUDE_SESSION_ID: "sess-lifecycle-redirect" }, { tool_input: { command } });
    assert.ok(!/daemon lifecycle command/.test(r.stderr), "no pass-through notice; stderr was: " + r.stderr);
    assert.equal(r.status, 2, "must redirect; stderr was: " + r.stderr);
  });
}

test("lifecycle exemption is narrow: daemon status still redirects", () => {
  const command =
    "/Users/jv/.local/bin/skyline daemon status --port 7333 --format json --verbose && " +
    "echo checking-the-daemon-status-here-right-now-ok";
  assert.ok(command.length >= 120, "case must defeat the size threshold");
  const r = runHook(
    "bash",
    { CLAUDE_SESSION_ID: "sess-lifecycle-narrow" },
    { tool_input: { command } }
  );
  assert.equal(r.status, 2, "status is a read, not lifecycle: still denied");
  assertHasToolSearch(r.stderr);
});

test("lifecycle exemption is narrow: grepping for the phrase still redirects", () => {
  // A regex over the raw command would wrongly exempt this; tokenizing does not.
  const r = runHook(
    "bash",
    { CLAUDE_SESSION_ID: "sess-lifecycle-grep" },
    {
      tool_input: {
        command:
          'grep -rn "skyline daemon restart" /Users/jv/Code/docs --include=*.md --color=never | head -40',
      },
    }
  );
  assert.equal(r.status, 2, "grep for the phrase is an ordinary search: denied");
  assert.match(r.stderr, /grep\(\{pattern:"skyline daemon restart"\}\)/);
});

test("daemon-down passthrough holds for a lifecycle command too", () => {
  // Belt and braces: recovery must work whether the probe port is live or dead.
  const r = runHook(
    "bash",
    { SKYLINE_DAEMON_PORT: "19999", CLAUDE_SESSION_ID: "sess-lifecycle-down" },
    {
      tool_input: {
        command:
          "skyline daemon restart --port 7333 --verbose | tee /tmp/skyline-restart-recovery.log",
      },
    }
  );
  assert.equal(r.status, 0, "never block recovery");
  assert.ok(!r.stderr.includes("run("), "no self-referential advice");
});

test("self-env-inspection passes through: bare env piped to a filter", () => {
  // The exact live-bug shape (field case 2026-08-01): a pipe defeats the size
  // threshold, so only the dedicated pass-through saves this from `run()`,
  // which would silently answer with the DAEMON's environment instead.
  const command = "env | grep -c HERDR_";
  assert.ok(/[|><]/.test(command), "case must defeat the size threshold, else it proves nothing");
  const r = runHook(
    "bash",
    { CLAUDE_SESSION_ID: "sess-env-inspect" },
    { tool_input: { command } }
  );
  assert.equal(r.status, 0, `must not block; stderr was: ${r.stderr}`);
  assert.ok(!r.stderr.includes("run("), "must never advise self-inspection through the daemon-routed run");
  assert.match(r.stderr, /environment self-inspection/, "explicit pass-through notice");
});

test("self-env-inspection passes through: printenv of a var, piped", () => {
  const command = "printenv HERDR_ENV | cat";
  assert.ok(/[|><]/.test(command), "case must defeat the size threshold, else it proves nothing");
  const r = runHook(
    "bash",
    { CLAUDE_SESSION_ID: "sess-env-inspect" },
    { tool_input: { command } }
  );
  assert.equal(r.status, 0, `must not block; stderr was: ${r.stderr}`);
  assert.match(r.stderr, /environment self-inspection/, "explicit pass-through notice");
});

test("self-env-inspection exemption is narrow: env with a real exec target still redirects", () => {
  const command = "env FOO=bar realcmd --flag | tee /tmp/skyline-env-exec-recovery.log";
  assert.ok(/[|><]/.test(command), "case must defeat the size threshold, else it proves nothing");
  const r = runHook(
    "bash",
    { CLAUDE_SESSION_ID: "sess-env-narrow-exec" },
    { tool_input: { command } }
  );
  assert.equal(r.status, 2, "env launching a real program is a genuine dispatch: still denied");
  assert.ok(!r.stderr.includes("environment self-inspection"), "must not be misclassified as a self-read");
});

// skylore mark 236: env's OWN flags (-i, -u NAME, --) were never walked
// before the naive exec-target check, so each of these three real-world
// program launches misclassified as a bare self-read and slipped past the
// redirect. Fixed by mirroring DAEMON_VALUE_FLAGS' flag-walking.
for (const [label, command] of [
  ["-i ignore-environment flag", "env -i whoami | tee /tmp/skyline-env-flag-i-recovery.log"],
  ["-u NAME value-taking flag", "env -u FOO realcmd | tee /tmp/skyline-env-flag-u-recovery.log"],
  ["-- end-of-options marker", "env -- realcmd | tee /tmp/skyline-env-flag-dashdash-recovery.log"],
]) {
  test(`self-env-inspection exemption is narrow: env ${label} with an exec target still redirects`, () => {
    assert.ok(/[|><]/.test(command), "case must defeat the size threshold, else it proves nothing");
    const r = runHook(
      "bash",
      { CLAUDE_SESSION_ID: "sess-env-narrow-flag" },
      { tool_input: { command } }
    );
    assert.equal(r.status, 2, "env launching a real program is a genuine dispatch: still denied");
    assert.ok(!r.stderr.includes("environment self-inspection"), "must not be misclassified as a self-read");
  });
}

test("self-env-inspection exemption is narrow: grepping for the word env still redirects", () => {
  // A regex over the raw command would wrongly exempt this; tokenizing does not.
  const r = runHook(
    "bash",
    { CLAUDE_SESSION_ID: "sess-env-narrow-grep" },
    {
      tool_input: {
        command: 'grep -rn "printenv HERDR_ENV" /Users/jv/Code/docs --include=*.md | head -5',
      },
    }
  );
  assert.equal(r.status, 2, "grep for the phrase is an ordinary search: denied");
  assert.match(r.stderr, /grep\(\{pattern:"printenv HERDR_ENV"\}\)/);
});

test("self-env-inspection passes through even with the daemon down", () => {
  // Mirrors the daemon-lifecycle parity test: this exemption fires before the
  // daemon-ready probe, so it must never depend on the daemon being up.
  const r = runHook(
    "bash",
    { SKYLINE_DAEMON_PORT: "19999", CLAUDE_SESSION_ID: "sess-env-down" },
    { tool_input: { command: "env | grep -c HERDR_" } }
  );
  assert.equal(r.status, 0, "never block a self-read on daemon-down either");
  assert.ok(!r.stderr.includes("run("), "no self-referential advice");
});

// --- #84: org commands of a herdr worker keep the session's environment ----

const ORG_NOTICE =
  "herdr org command; allowing native tool " +
  "(run executes under the daemon's environment, without this session's HERDR_* and PATH)\n";
const ORG_CALLS = [
  ["a piped board call", "board list | head -20"],
  [
    "a long herdr call",
    "herdr agent list --workspace w17 --format json --status working | jq '.agents[] | {name, pane, status, cwd}' | grep -v idle | head -40",
  ],
  ["an absolute path to board", "/opt/org/scripts/board list | head -20"],
  ["a quoted path with a variable", '"$S/board" get x | tail'],
  ["an env prefix with an assignment", "env A=1 board get x | cat"],
  [
    "a mixed line past the size threshold",
    "cd /x && git status && board list --status in_progress --owner some-lane-name && echo padding-to-get-past-the-size-threshold-of-the-hook",
  ],
  ["board in a later stage", "jq -r .body x.json | board comment x --stdin"],
  ["an sh -c payload", 'sh -c "board list" | head'],
];

function bashCall(session_id, command) {
  return { cwd: REPO, session_id, tool_name: "Bash", tool_input: { command } };
}

function herdrEnv(HERDR_ENV) {
  return { ...NO_ENV_SESSION, HERDR_ENV };
}

for (const [label, command] of ORG_CALLS) {
  test("#84 HERDR_ENV=1 passes through: " + label, () => {
    const r = runHook("bash", herdrEnv("1"), bashCall("sess-org-pass", command));
    assert.equal(r.status, 0, "must not block; stderr was: " + r.stderr);
    assert.equal(r.stderr, ORG_NOTICE);
  });
}

test("#84 HERDR_ENV=1: every org command of the list passes, build-slot does not", () => {
  const names =
    "board herdr dispatch-worker doorbell waker-ctl relay-ctl fleet-ctl conduct " +
    "review-package review-gate-check integration-gate tier-gauge jev-corpus lane-clean";
  for (const name of names.split(" ")) {
    const r = runHook("bash", herdrEnv("1"), bashCall("sess-org-pass", name + " --help | cat"));
    assert.equal(r.status, 0, name + "; stderr was: " + r.stderr);
    assert.equal(r.stderr, ORG_NOTICE, name);
  }
  const r = runHook("bash", herdrEnv("1"), bashCall("sess-org-slot", "build-slot --help | cat"));
  assert.equal(r.status, 2, "builds stay in skyline's job queue");
});

test("#84 without HERDR_ENV=1 the same commands get the exact refusal of before", () => {
  let n = 0;
  for (const value of [undefined, "", "0"]) {
    for (const [label, command] of ORG_CALLS) {
      const shown = command.length > 80 ? command.slice(0, 77) + "..." : command;
      const r = runHook("bash", herdrEnv(value), bashCall(`sess-org-off-${n++}`, command));
      assert.equal(r.status, 2, `HERDR_ENV=${value}: ${label}`);
      assert.equal(
        r.stderr,
        `Use run({argv:["sh","-c",${JSON.stringify(command)}]}) instead of Bash \`${shown}\`.` +
          ` Tools deferred? run ToolSearch("${MENU}") then retry.\n`,
        `HERDR_ENV=${value}: ${label}`
      );
    }
  }
  assert.equal(n, ORG_OFF_SESSIONS, "every session id is in the cleanup list");
});

for (const [label, command] of [
  ["echo of the name", "echo board | cat"],
  ["grep for the name", "grep herdr file | head"],
  ["a file named after it", "cat board.md | head"],
  ["a build-slot call", "build-slot --lane x cargo check --all-targets | tail"],
  ["the name inside quotes", 'echo "a; board list" | cat'],
  ["the name in an sh -c argument", "sh -c 'echo board' | cat"],
]) {
  test("#84 HERDR_ENV=1 still refuses: " + label, () => {
    const r = runHook("bash", herdrEnv("1"), bashCall("sess-org-refuse", command));
    assert.equal(r.status, 2, "must redirect; stderr was: " + r.stderr);
    assert.match(r.stderr, /^Use /);
    assert.ok(!r.stderr.includes("herdr org command"), "no pass-through notice");
  });
}

test("#84 a pass-through before the first refusal leaves it the full menu", () => {
  const session_id = "sess-org-menu";
  const pass = runHook("bash", herdrEnv("1"), bashCall(session_id, "board list | head -20"));
  assert.equal(pass.status, 0, pass.stderr);
  const r = runHook("bash", herdrEnv("1"), bashCall(session_id, "git diff | cat"));
  assert.equal(r.status, 2);
  assert.equal(
    r.stderr,
    `Use git({subcommand:"diff"}) instead of Bash \`git diff | cat\`. Tools deferred? run ToolSearch("${MENU}") then retry.\n`
  );
});

test("#83 a sub-threshold command outside a repo spawns no git; a longer one still does and is refused as before", (t) => {
  if (process.platform === "win32") return t.skip("the git stub is a shell script");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "enforce-nogit-"));
  t.after(() => cleanup(tmp));
  const trace = path.join(tmp, "git-was-called");
  fs.writeFileSync(path.join(tmp, "git"), `#!/bin/sh\necho "$@" >> '${trace}'\nexit 128\n`, { mode: 0o755 });
  const env = {
    PATH: tmp + path.delimiter + process.env.PATH,
    CLAUDE_PROJECT_DIR: undefined,
    SKYLINE_PROJECT_ROOT: undefined,
    CLAUDE_SESSION_ID: undefined,
  };
  const call = (command) => runHook("bash", env, { session_id: "sess-nogit", cwd: tmp, tool_input: { command } });
  const short = call("ls");
  assert.deepEqual([short.status, short.stdout, short.stderr], [0, "", ""]);
  assert.equal(fs.existsSync(trace), false, "no git spawned");
  const long = call("git diff | cat");
  assert.equal(long.status, 2);
  assert.match(long.stderr, /^Use git\(\{subcommand:"diff"\}\) instead of Bash `git diff \| cat`\./);
  assert.equal(fs.readFileSync(trace, "utf8"), "rev-parse --show-toplevel\n", "the stub is the git the hook would spawn");
});
