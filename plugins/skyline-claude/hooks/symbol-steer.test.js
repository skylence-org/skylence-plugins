// node:test for the symbol-search refusal (#94): symbol-steer.js through
// skyline-enforce.js, against a stub MCP daemon on a free port.
// Run with: node --test plugins/skyline-claude/hooks/symbol-steer.test.js
//
// fixtures/enforce-refusals.json holds refusals recorded with the hook of 1.5.52
// (e94738a), the last one before #94: lines that are no symbol search keep them.

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("child_process");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");

delete process.env.HERDR_ENV; // the suite may run inside a herdr pane (#84)

const HOOK = path.join(__dirname, "skyline-enforce.js");
const RECORDED = JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures", "enforce-refusals.json"), "utf8"));
const TOKEN = "stub-token-94";
const SERVERS = { rs: "acuity-rust", php: "acuity-php", go: "acuity-go", py: "acuity-python" };

let tmp;
let repo;
const stubs = [];
let sessions = 0;

before(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "symbol-steer-")));
  repo = path.join(tmp, "repo");
  const files = {
    ".git/HEAD": "",
    "README.md": "text\n",
    "rust/Cargo.toml": "",
    "rust/target/debug/skipped.rs": "",
    "rust/crates/core/src/lib.rs": "fn transition_to() {}\n",
    "php/composer.json": "{}",
    "php/vendor/acme/Skipped.php": "",
    "php/app/Weighting.php": "<?php\n",
    "go/go.mod": "",
    "go/order.go": "package order\n",
    "python/pyproject.toml": "",
    "python/inventory.py": "",
    "docs/guide.md": "",
    "empty/Cargo.toml": "",
  };
  for (const [name, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(repo, name)), { recursive: true });
    fs.writeFileSync(path.join(repo, name), body);
  }
});

after(() => {
  for (const s of stubs) {
    s.closeAllConnections();
    s.close();
  }
  fs.rmSync(tmp, { recursive: true, force: true });
});

/**
 * Stub daemon. serves: extensions lsp_info names a server for. answer: how
 * lsp_info misbehaves (error | garbage | hang | close). Records every request.
 */
async function stubDaemon({ serves = [], answer = "ok" } = {}) {
  const requests = [];
  const srv = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const message = body ? JSON.parse(body) : {};
      requests.push({
        method: req.method,
        url: req.url,
        rpc: message.method,
        file: message.params && message.params.arguments && message.params.arguments.path,
        session: req.headers["mcp-session-id"],
        authorization: req.headers.authorization,
      });
      if (req.url === "/health") return res.end('{"maintenance_locked":false}');
      if (req.method === "GET") return res.writeHead(406).end();
      if (req.method === "DELETE") return res.writeHead(202).end();
      const sse = (result) => {
        res.writeHead(200, { "content-type": "text/event-stream", "mcp-session-id": "stub-session" });
        res.end("data: \nid: 0/0\n\ndata: " + JSON.stringify({ jsonrpc: "2.0", id: message.id, result }) + "\n\n");
      };
      if (message.method === "initialize") return sse({ protocolVersion: "2025-06-18" });
      if (answer === "hang") return;
      if (answer === "close") return req.socket.destroy();
      if (answer === "garbage") return res.end("server: acuity-rust\n<html>");
      const ext = path.extname(message.params.arguments.path).slice(1);
      const ok = answer === "ok" && serves.includes(ext);
      const text = ok ? "extension: " + ext + "\nserver: " + SERVERS[ext] : "lsp_info: no language server";
      sse({ content: [{ type: "text", text }], isError: !ok });
    });
  });
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  stubs.push(srv);
  return { host: "127.0.0.1", port: srv.address().port, requests, posts: () => requests.filter((r) => r.method === "POST") };
}

/** Runs the hook on a Bash line. The menu counts as shown unless menu is true. */
function refuse(daemon, command, { session = "s" + ++sessions, menu = false, env = {} } = {}) {
  const markers = path.join(tmp, "markers");
  fs.mkdirSync(markers, { recursive: true });
  if (!menu) fs.writeFileSync(path.join(markers, "skyline-enforce-menu-" + session + ".marker"), "");
  const started = Date.now();
  const child = spawn(process.execPath, [HOOK, "bash"], {
    cwd: repo,
    env: {
      ...process.env,
      CLAUDE_PROJECT_DIR: "",
      SKYLINE_DAEMON_TOKEN: "",
      SKYLINE_DAEMON_HOST: daemon.host,
      SKYLINE_DAEMON_PORT: String(daemon.port),
      TMPDIR: markers,
      TEMP: markers,
      ...env,
    },
  });
  child.stdin.end(JSON.stringify({ session_id: session, cwd: repo, tool_input: { command } }));
  let stderr = "";
  let stdout = "";
  child.stderr.on("data", (d) => (stderr += d));
  child.stdout.on("data", (d) => (stdout += d));
  return new Promise((resolve) =>
    child.on("close", (status) => resolve({ status, stderr, stdout, ms: Date.now() - started }))
  );
}

const inRepo = (command) => command.replaceAll("<REPO>", repo);
const reminderMarker = (session) => path.join(tmp, "markers", "skyline-enforce-reminder-" + session + ".marker");

function assertSteered(r, { file, name, pattern, where, flags = "" }) {
  assert.equal(r.status, 2, r.stderr);
  const lead = "Use symbols({path:" + JSON.stringify(path.join(repo, file)) + ', query:"' + name + '"}) to find the declaration, ';
  assert.ok(r.stderr.startsWith(lead), "leads with symbols; stderr was: " + r.stderr);
  const args = "pattern:" + JSON.stringify(pattern) + ", path:" + JSON.stringify(path.join(repo, where)) + flags;
  const grep = "Text search instead: grep({" + args + "}).";
  assert.ok(r.stderr.includes(grep), "grep second; stderr was: " + r.stderr);
  assert.ok(!r.stderr.includes('sh","-c"'), "no run call with the whole line");
  assert.ok(!r.stderr.includes("Symbol hunt?"), "no symbol-hunt sentence");
}

function assertUsual(r, label) {
  assert.equal(r.status, 2, label + ": " + r.stderr);
  assert.ok(!r.stderr.includes("symbols({path:"), label + ": not steered; stderr was: " + r.stderr);
  assert.match(r.stderr, /^Use (run|git|grep|tree|read|find)\(\{/, label);
}

// The refused lines of the probe sessions, with other names.
const RUST = "cd '<REPO>/rust' && git status --short . && ls . crates && grep -rnE 'transition_to|format_reference' . --exclude-dir=target";
const GO = "cd '<REPO>' && ls go && cat go/go.mod; rg -nw 'ConsumedQuantity' go -g '!**/bench/**'; echo ---; rg -nw 'PriorityRush' go";
const PHP = "git rev-parse --abbrev-ref HEAD && git status --short | head && rg -n --no-heading 'HasWeighting|weight\\s*\\(' php -g '!**/vendor/**'";
const RUST_CONCAT = "cd '<REPO>'/rust && git ls-files | grep -v '^bench/' | head -200 && rg -n 'ReportContract|consumed_quantity' .";
const PYTHON =
  "cd '<REPO>/python' && git ls-files . | head -200; cat a.py; grep -rnE 'recalculate_inventory|def calculate|InvoiceCalculator' --include='*.py' .";

const RUST_FILE = "rust/crates/core/src/lib.rs";
const PHP_FILE = "php/app/Weighting.php";
const rustSteer = { file: RUST_FILE, name: "transition_to", pattern: "transition_to|format_reference", where: "rust" };

test("#94 the probe lines: Rust and PHP lead with symbols, grep second", async () => {
  const d = await stubDaemon({ serves: ["rs", "php"] });
  const rust = await refuse(d, inRepo(RUST));
  assertSteered(rust, rustSteer);
  assert.match(rust.stderr, /then references\(\{path, line, symbol:"transition_to"\}\) at the path:line it returns/);
  assert.match(rust.stderr, / Same calls for "format_reference"\. Text search/);
  assert.match(rust.stderr, /\}\)\. Run the rest of the line on its own\. \(tool menu: see first refusal\)\n$/);
  assertSteered(await refuse(d, inRepo(RUST_CONCAT)), {
    file: RUST_FILE,
    name: "ReportContract",
    pattern: "ReportContract|consumed_quantity",
    where: "rust",
  });
  assertSteered(await refuse(d, inRepo(PHP)), {
    file: PHP_FILE,
    name: "HasWeighting",
    pattern: "HasWeighting|weight\\s*\\(",
    where: "php",
  });
});

test("#94 the probe lines: Go and Python keep the usual text when the daemon does not serve them", async () => {
  const d = await stubDaemon({ serves: ["rs", "php"] });
  assertUsual(await refuse(d, inRepo(GO)), "go");
  assertUsual(await refuse(d, inRepo(PYTHON)), "python");
  const asked = d.requests.filter((r) => r.rpc === "tools/call").map((r) => path.relative(repo, r.file));
  assert.deepEqual(asked, ["go/order.go", "python/inventory.py"], "the daemon was asked about a file of each");
});

test("#94 the Go line leads with symbols when the daemon serves Go", async () => {
  const d = await stubDaemon({ serves: ["go"] });
  assertSteered(await refuse(d, inRepo(GO)), {
    file: "go/order.go",
    name: "ConsumedQuantity",
    pattern: "ConsumedQuantity",
    flags: ", word:true",
    where: "go",
  });
});

test("#94 other spellings of the same search are steered", async () => {
  const d = await stubDaemon({ serves: ["rs", "php"] });
  const steer = (name, pattern, where = "rust", file = RUST_FILE) => ({ file, name, pattern, where });
  const cases = [
    ["grep -rn 'transition_to\\|format_reference' rust | head", steer("transition_to", "transition_to|format_reference")],
    ["grep -rne transition_to -e format_reference rust 2>/dev/null | head", steer("transition_to", "transition_to|format_reference")],
    ["rg '^fn weigh\\b' rust | head", steer("weigh", "^fn weigh\\b")],
    ["grep -rn 'weigh(' rust | head", steer("weigh", "weigh\\(")],
    ["grep -rnwF weigh rust | head", { ...steer("weigh", "weigh"), flags: ", word:true" }],
    ["git -C rust grep -n transition_to | head", steer("transition_to", "transition_to")],
    ["rg -trust transition_to | head", steer("transition_to", "transition_to", "")],
    ["rg -g '*.{rs,toml}' transition_to . | head", steer("transition_to", "transition_to", "")],
    ["grep -n transition_to rust/crates/core/src/lib.rs | head", steer("transition_to", "transition_to", RUST_FILE)],
    ["rg transition_to rust/crates rust/Cargo.toml | head", steer("transition_to", "transition_to")],
    ["ls | head; bash -lc 'cd rust && rg transition_to'", steer("transition_to", "transition_to")],
    ["ls |\nhead\nrg HasWeighting php", steer("HasWeighting", "HasWeighting", "php", PHP_FILE)],
  ];
  for (const [command, expected] of cases) {
    const r = await refuse(d, command);
    assert.ok(r.stderr.includes("symbols({path:"), command + "\n" + r.stderr);
    assertSteered(r, expected);
  }
});

test("#94 a line with only cd besides the search has no rest to run", async () => {
  const d = await stubDaemon({ serves: ["rs"] });
  const r = await refuse(d, inRepo("cd '<REPO>/rust' && rg transition_to crates 2>/dev/null"));
  assertSteered(r, { file: RUST_FILE, name: "transition_to", pattern: "transition_to", where: "rust/crates" });
  assert.ok(!r.stderr.includes("Run the rest"), r.stderr);
});

test("#94 not steered, and the daemon is not asked", async () => {
  const d = await stubDaemon({ serves: ["rs", "php", "go", "py"] });
  const cases = {
    "piped grep": "cd rust && git ls-files | grep transition_to",
    "piped grep, pipe at the line end": "cd rust && git ls-files |\ngrep -r transition_to",
    "piped shell": "cd rust && git ls-files | sh -c 'grep -r transition_to'",
    "-v": "ls | head; grep -rnv transition_to rust",
    "-v in a cluster": "ls | head; grep -vrn transition_to rust",
    "--invert-match": "ls | head; rg --invert-match transition_to rust",
    "xargs grep": "cd rust && git ls-files | xargs grep -n transition_to",
    "TODO|FIXME": "rg -n 'TODO|FIXME' rust | head",
    "TODO with -w": "rg -nw TODO rust | head",
    "plain word": "rg -n error rust | head",
    sentence: "rg -n 'cannot open the file' rust | head",
    "regex around a keyword": "rg -n 'trait \\w+[^{]*:' rust | head",
    "--include='*.md'": "cd rust && grep -rn --include='*.md' transition_to . | head",
    "markdown file": "grep -n transition_to README.md | head",
    "docs without a manifest": "rg transition_to docs | head",
    "one alternative is no identifier": "rg -n 'transition_to|no such file' rust | head",
    "one alternative is a plain word": "rg -n 'transition_to|error' rust | head",
    "group": "rg -n '(transition_to|format_reference)::new' rust | head",
    "| in a basic pattern": "grep -rn 'transition_to|format_reference' rust | head",
    "empty dir": "cd empty && rg -n transition_to . | head",
    "missing dir": "rg -n transition_to nowhere | head",
    "cd to a variable": 'cd "$ROOT" && rg -n transition_to . | head',
    "cd in a subshell": "(cd rust && ls); rg -n transition_to rust | head",
    "stdin": "grep -n transition_to < rust/crates/core/src/lib.rs",
    "pattern file": "rg -f names.txt rust | head",
    "flag value is no pattern": "rg --sort path -A 3 error rust | head",
    "rg -E is an encoding": "mkdir -p x; rg -nE 'transition_to|format_reference' rust_dir",
    "rg -r is a replacement": "cd rust && rg -r transition_to format_reference | head",
  };
  for (const [label, command] of Object.entries(cases)) assertUsual(await refuse(d, command), label);
  assert.equal(d.posts().length, 0, "no MCP request: " + JSON.stringify(d.posts()));
});

// Review of #95: a call or a sentence that is wrong is worse than the usual text.

test("#94 a cd in a child shell keeps the usual text (I1)", async () => {
  const d = await stubDaemon({ serves: ["rs"] });
  const cases = [
    "cd rust; N=$(cd crates && rg -l transition_to . | wc -l); echo $N",
    "cd rust; N=`cd crates && rg -l transition_to . | wc -l`; echo $N",
    "cd rust; N=$( pushd crates && rg -l transition_to . | wc -l); echo $N",
    "N=$(ls; cd rust && ls | head -1); rg -n transition_to . --type rust",
    "(ls; cd rust; ls); rg -n transition_to . --type rust | head",
    "diff <(cd rust && ls) x.txt; rg -n transition_to . --type rust | head",
  ];
  for (const command of cases) assertUsual(await refuse(d, command), command);
  const r = await refuse(d, "cd rust && N=$(git rev-parse HEAD); rg -n transition_to crates | head");
  assertSteered(r, { file: RUST_FILE, name: "transition_to", pattern: "transition_to", where: "rust/crates" });
});

test("#94 the printed grep keeps the case and word flags (I2)", async () => {
  const d = await stubDaemon({ serves: ["rs"] });
  const cases = {
    "rg -n transition_to rust | head": "",
    "rg -i transition_to rust | head": ", ignore_case:true",
    "grep -rni transition_to rust | head": ", ignore_case:true",
    "git grep --ignore-case transition_to rust | head": ", ignore_case:true",
    "rg -S transition_to rust | head": ", case_smart:true",
    "rg --smart-case transition_to rust | head": ", case_smart:true",
    "rg -w weigh rust | head": ", word:true",
    "grep -rnwi weigh rust | head": ", ignore_case:true, word:true",
    "rg -i -S transition_to rust | head": ", case_smart:true",
    "rg -i -s transition_to rust | head": "",
    "grep -rns transition_to rust | head": "",
  };
  for (const [command, flags] of Object.entries(cases)) {
    const name = command.includes("weigh") ? "weigh" : "transition_to";
    assertSteered(await refuse(d, command), { file: RUST_FILE, name, pattern: name, where: "rust", flags });
  }
  assertUsual(await refuse(d, "rg -x transition_to rust | head"), "-x has no counterpart");
});

test("#94 a script and an assignment count as the rest of the line (I3)", async () => {
  const d = await stubDaemon({ serves: ["rs"] });
  for (const other of ["bash build.sh > out.txt", "sh -e ./build.sh", "bash < build.sh", "N=$(make)"]) {
    const r = await refuse(d, other + "; rg -n transition_to rust 2>/dev/null");
    assertSteered(r, { file: RUST_FILE, name: "transition_to", pattern: "transition_to", where: "rust" });
    assert.ok(r.stderr.includes(" Run the rest of the line on its own."), other + "\n" + r.stderr);
  }
});

test("#94 paths or filters of several languages keep the usual text, of one language they do not (M3)", async () => {
  const d = await stubDaemon({ serves: ["rs", "php"] });
  const several = [
    "rg transition_to php rust | head",
    "rg transition_to rust php | head",
    "rg transition_to php/app/Weighting.php rust | head",
    "rg transition_to rust docs | head", // docs: no manifest, language unknown
    "rg -trust -tphp transition_to . | head",
    "grep -rn --include='*.{rs,php}' transition_to . | head",
  ];
  for (const command of several) assertUsual(await refuse(d, command), command);
  const one = [
    ["rg transition_to rust/crates rust/crates/core | head", "rust/crates"],
    ["rg transition_to rust/crates/core/src/lib.rs rust | head", "rust"],
    ["rg -trust transition_to rust docs | head", ""],
  ];
  for (const [command, where] of one) {
    assertSteered(await refuse(d, command), { file: RUST_FILE, name: "transition_to", pattern: "transition_to", where });
  }
});

test("#94 an excluded language and git grep's boolean operators keep the usual text (M4)", async () => {
  const d = await stubDaemon({ serves: ["rs"] });
  const cases = [
    "rg -Trust transition_to rust | head",
    "rg --type-not rust transition_to rust | head",
    "rg --type-not=rust transition_to rust | head",
    "rg -g '!*.rs' transition_to rust | head",
    "grep -rn --exclude='*.rs' transition_to rust | head",
    "git grep -e transition_to --and --not -e format_reference -- rust | head",
    "git grep -e transition_to --or -e format_reference -- rust | head",
    "git grep --not -e transition_to -- rust | head",
  ];
  for (const command of cases) assertUsual(await refuse(d, command), command);
  const r = await refuse(d, "rg -g '!*.test.rs' -g '!**/bench/**' transition_to rust | head");
  assertSteered(r, { file: RUST_FILE, name: "transition_to", pattern: "transition_to", where: "rust" });
});


test("#94 no language server answer keeps the usual text, exit 2, within 1.5 s", async () => {
  const usual = (await refuse(await stubDaemon(), inRepo(RUST))).stderr;
  assert.match(usual, /^Use run\(/);
  for (const answer of ["error", "garbage", "hang", "close"]) {
    const d = await stubDaemon({ serves: ["rs"], answer });
    const r = await refuse(d, inRepo(RUST));
    assert.equal(r.status, 2, answer);
    assert.equal(r.stderr, usual, answer);
    assert.ok(r.ms < 1500, answer + ": " + r.ms + " ms");
    assert.ok(d.requests.some((q) => q.rpc === "tools/call"), answer + ": the daemon was asked");
    assert.equal(d.requests.filter((q) => q.method === "DELETE").length, 1, answer + ": session closed");
  }
});

test("#94 the bearer goes to a loopback host, is never printed, and the session is closed", async () => {
  const d = await stubDaemon({ serves: ["rs"] });
  const r = await refuse(d, inRepo(RUST), { env: { SKYLINE_DAEMON_TOKEN: TOKEN } });
  assertSteered(r, rustSteer);
  const mcp = d.requests.filter((q) => q.url === "/mcp" && q.method !== "GET");
  assert.deepEqual(mcp.map((q) => q.rpc || q.method), ["initialize", "tools/call", "DELETE"]);
  for (const q of mcp) assert.equal(q.authorization, "Bearer " + TOKEN);
  assert.deepEqual(mcp.slice(1).map((q) => q.session), ["stub-session", "stub-session"]);
  assert.ok(!(r.stderr + r.stdout).includes(TOKEN), "token not printed");
});

test("#94 no bearer to a host that is not loopback", async (t) => {
  // 0.0.0.0 reaches this machine and is not on the hook's loopback list; the
  // LAN address is not used, a firewall can keep it from answering.
  if (process.platform === "win32") return t.skip("0.0.0.0 is no destination on Windows");
  const d = { ...(await stubDaemon({ serves: ["rs"] })), host: "0.0.0.0" };
  const r = await refuse(d, inRepo(RUST), { env: { SKYLINE_DAEMON_TOKEN: TOKEN } });
  assertSteered(r, rustSteer);
  assert.equal(d.posts().length, 2);
  for (const q of d.requests) assert.equal(q.authorization, undefined);
  assert.ok(!(r.stderr + r.stdout).includes(TOKEN), "token not printed");
});

test("#94 a second refusal leads with the calls again; the symbol-hunt reminder stays unused", async () => {
  const d = await stubDaemon({ serves: ["rs"] });
  const first = await refuse(d, inRepo(RUST), { session: "twice", menu: true });
  assertSteered(first, rustSteer);
  assert.match(first.stderr, /Run the rest of the line on its own\. Tools deferred\? run ToolSearch\("select:/);
  const second = await refuse(d, inRepo(RUST), { session: "twice", menu: true });
  assertSteered(second, rustSteer);
  assert.match(second.stderr, / \(tool menu: see first refusal\)\n$/);
  assert.ok(!fs.existsSync(reminderMarker("twice")), "marker untouched");
  const hunt = await refuse(d, "ls | head; rg 'weigh' docs", { session: "twice", menu: true });
  assert.match(hunt.stderr, / Symbol hunt\? Prefer definition/);
});

test("#94 refusals of lines that are no symbol search are byte-identical to 1.5.52", async () => {
  const d = await stubDaemon({ serves: ["rs", "php", "go", "py"] });
  const lines = Object.entries(RECORDED);
  assert.ok(lines.length >= 80, lines.length + " lines");
  for (let i = 0; i < lines.length; i += 8) {
    await Promise.all(
      lines.slice(i, i + 8).map(async ([command, stderr]) => {
        const r = await refuse(d, inRepo(command));
        assert.equal(r.status, 2, command);
        assert.equal(r.stderr.replaceAll(repo, "<REPO>"), stderr, command);
      })
    );
  }
});
