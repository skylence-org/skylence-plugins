// PreToolUse enforcement: redirect native tools to skyline equivalents.
// Cross-platform (Windows/macOS/Linux) port of skyline-enforce.sh — invoked as
// `node skyline-enforce.js <mode>` so it needs no shell and no bash on PATH.
//
//   binary-skyline#549 — daemon-ready guard, bash size threshold
//   binary-skyline#706 / field #9 — EVERY denial carries the exact substitute
//     invocation (tool + mapped args), idempotently; no "shown once per session"
//     one-liner. File ops outside the
//     indexed repo tree (e.g. Write under ~/.claude) pass through. Field #11
//     plugin-side: long orient / symbol-hunt reminder collapses to one short
//     line after first occurrence per session; the substitute line never drops.
//   skylence-plugins#87: the ToolSearch menu (select string, PHP note, subagent
//     note) prints on the first denial of an agent context (a session, or one
//     subagent inside it); later denials end in a short pointer to it. Only an
//     existing marker hides the menu, any other fs error prints it.
//   skylence-plugins field case 2026-08-01 — SELF-ENV-INSPECTION pass-through:
//     `env`/`printenv` reads the CALLING session's own environment; `run`
//     executes as a child of the persistent skyline daemon (a detached
//     background service), which returns the DAEMON's environment instead —
//     silently WRONG, not merely redirected. Measured live: an agent asked to
//     confirm its own HERDR_* vars via `env | grep` got zero matches through
//     `run` while `ps eww` on the same PID showed five. Mirrors the daemon
//     lifecycle pass-through below: some commands cannot be delegated to the
//     daemon without changing their meaning.
//   skylence-plugins#53: DAEMON-READY GUARD fails open when the tools cannot
//     serve, not only when nothing answers: 401/403 on /mcp (no bearer, or a
//     rejected one: the probe sends $SKYLINE_DAEMON_TOKEN, to a loopback
//     host only, when the hook environment has it, so token-wired sessions
//     stay enforced) and /health
//     maintenance_locked:true (daemon refuses every call). A healthy daemon
//     (406 on a bare GET /mcp) stays enforced. See probeDaemon.
//   skylence-plugins#84: HERDR ORG COMMAND pass-through: in a herdr pane
//     (HERDR_ENV=1) board, herdr and the org scripts need the session's own
//     HERDR_* and PATH, which `run` does not have. See isOrgCommand.
//   skylence-plugins#47/#48/#49: AGENT-REACH GUARD fails open for an agent
//     that cannot reach the skyline tools (a subagent whose allowlist names
//     no skyline tool, or whose tool list is unknown; a session whose skyline
//     MCP servers were all removed). See agentCanReachSkyline.
//   skylence-plugins#94: a refused Bash line that searches code for identifiers
//     leads with symbols / references when the daemon serves that language.
//     See symbol-steer.js.
// Modes: read | edit | grep | glob | bash (unknown => exit 0)

const http = require("http");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

// Factored detectors for symbol-hunt steering on native grep/bash (skylence-plugins#20).
// Only used to decide whether + what to append; never changes deny/allow/daemon logic.
const {
  isSymbolHunt,
  targetsNonCode,
  routeLang,
} = require("./steering-detect");
const { sessionFileBase } = require("./loop-report-path");
const { findSymbolSearch, daemonServes } = require("./symbol-steer");

const MODE = process.argv[2] || "";

// Normalized ONCE: trimmed, and a blank value falls back to the default. This
// exact value feeds both isLoopbackHost and the http.get connect, so the
// loopback check and the connection can never disagree about the host (a
// padded " localhost" would otherwise pass the check yet reach the resolver
// as-is; an empty host would make http.get connect to its implicit localhost).
const DAEMON_HOST = ((process.env.SKYLINE_DAEMON_HOST || "").trim() || "127.0.0.1").replace(/^\[::1\]$/, "::1");
const DAEMON_PORT = Number(process.env.SKYLINE_DAEMON_PORT || 7333);
const DAEMON_TIMEOUT = 500;
// Cap on the /health body the guard will parse (the real body is ~100 bytes).
const HEALTH_MAX_BYTES = 4096;

// PHP marker: a composer.json in the cwd flags a PHP project, which adds the
// PHP-oriented symbol_card to the on-ramp menu plus a one-sentence note.
// Fail-open: any fs/cwd error just omits the augmentation (no throw, no block).
function hasComposer(cwd) {
  try {
    const base = cwd || process.cwd();
    return fs.existsSync(path.join(base, "composer.json"));
  } catch (_e) {
    return false;
  }
}

// The wire prefix a plugin's MCP server gets is NOT stable: Claude Code has
// namespaced this server as both `mcp__plugin_skyline-claude_skyline__*` and
// `mcp__skyline__*` on different versions (skylence-plugins#39 recorded the
// flip). `select:` is EXACT-name matching, so a hardcoded prefix that misses
// resolves zero tools and the refusal hands the agent a dead recovery path
// (field case 2026-07-30, skylence-plugins#41: the hint returned "No matching
// deferred tools found" on a plugin-namespaced box). Emit every name under
// both spellings — ToolSearch ignores names it cannot resolve, so the superset
// costs nothing and survives the next flip of the prefix.
const WIRE_PREFIXES = ["mcp__skyline__", "mcp__plugin_skyline-claude_skyline__"];

// The CORE menu the switch instruction points agents at. The three semantic
// navigators (definition/references/symbols) are language-generic and always
// listed (skylence-plugins#15 on-ramp). symbol_card is PHP-oriented.
const CORE_TOOLS = [
  "read",
  "edit",
  "create",
  "grep",
  "tree",
  "find",
  "git",
  "run",
  "definition",
  "references",
  "symbols",
];

function buildCore(composer) {
  const tools = CORE_TOOLS.slice();
  if (composer && !acuityMcpRoutePinnedOff()) {
    tools.push("symbol_card");
  }
  // Interleaved per tool, not grouped per prefix: if a client caps how many
  // results it returns, the agent still gets a spread of the menu rather than
  // every spelling of `read`.
  const names = [];
  for (const tool of tools) {
    for (const prefix of WIRE_PREFIXES) {
      names.push(prefix + tool);
    }
  }
  return "select:" + names.join(",");
}

// The symbol_card tip only holds when PHP is served by the acuity MCP route:
// the daemon's symbol_card_php_only_guard REFUSES on the LSP route, so a box
// pinned off it (SKYLINE_ACUITY_MCP_PHP explicitly falsy) must not be steered
// into a tool that errors on every call (binary-skyline#828 field case
// 2026-07-26). Runtime self-heal fallbacks are invisible to a hook; the env
// pin is the knowable half, and the daemon-side refusal message steers to
// definition/references for the rest.
function acuityMcpRoutePinnedOff() {
  const v = String(process.env.SKYLINE_ACUITY_MCP_PHP || "").toLowerCase();
  return v === "0" || v === "false" || v === "no" || v === "off";
}

function toolSearchLine(composer) {
  const php =
    composer && !acuityMcpRoutePinnedOff()
      ? " PHP project: symbol_card answers symbol questions (declaration + callers + resolution) in one call."
      : "";
  return `Tools deferred? run ToolSearch("${buildCore(composer)}") then retry.${php}`;
}

// --- once-per-agent-context markers (field #11 reminder, #87 menu) ---------
// Key: stdin session_id (Claude Code sets no CLAUDE_SESSION_ID in the hook
// env), then CLAUDE_SESSION_ID, then the parent pid. A subagent shares the
// session_id but not the context, so its agent_id is part of the key; the "/"
// makes sessionFileBase add a hash, so the pair never equals a plain id.
function getSessionKey(input) {
  const id =
    sessionFileBase(input.session_id) ||
    sessionFileBase(process.env.CLAUDE_SESSION_ID) ||
    String(process.ppid);
  return input.agent_id ? sessionFileBase(`${id}/${input.agent_id}`) : id;
}

function getMarkerPath(kind, input) {
  return path.join(os.tmpdir(), `skyline-enforce-${kind}-${getSessionKey(input)}.marker`);
}

/** true on first fire this session (O_EXCL), false on repeats / fs error. */
function isFirstReminder(input) {
  try {
    fs.closeSync(fs.openSync(getMarkerPath("reminder", input), "wx"));
    return true;
  } catch (_err) {
    return false;
  }
}

/** true only when this agent context already got the menu; fs errors: false. */
function menuAlreadyShown(input) {
  try {
    fs.closeSync(fs.openSync(getMarkerPath("menu", input), "wx"));
    return false;
  } catch (err) {
    return err.code === "EEXIST";
  }
}

// --- project tree scoping (field #9 out-of-tree pass-through) --------------
function projectRoot(input) {
  const envRoot = process.env.CLAUDE_PROJECT_DIR || process.env.SKYLINE_PROJECT_ROOT;
  const cwd = input && input.cwd ? String(input.cwd) : process.cwd();
  let start = path.resolve(envRoot || cwd || process.cwd());
  // Walk up for .git so a nested cwd still scopes to the repo tree.
  try {
    let d = start;
    for (let i = 0; i < 64; i++) {
      if (fs.existsSync(path.join(d, ".git"))) return d;
      const parent = path.dirname(d);
      if (parent === d) break;
      d = parent;
    }
  } catch (_e) {
    /* fail-open to start */
  }
  // Optional: `git rev-parse` when .git walk missed (worktrees, etc.)
  try {
    const r = spawnSync("git", ["rev-parse", "--show-toplevel"], {
      cwd: start,
      encoding: "utf8",
      timeout: 500,
    });
    if (r.status === 0 && r.stdout) {
      const top = r.stdout.trim();
      if (top) return path.resolve(top);
    }
  } catch (_e) {
    /* ignore */
  }
  return start;
}

function resolveAbs(filePath, root) {
  if (filePath == null || filePath === "") return null;
  const s = String(filePath);
  if (path.isAbsolute(s)) return path.resolve(s);
  return path.resolve(root || process.cwd(), s);
}

// Canonicalize before compare: symlinks, /tmp vs /private/tmp divergence, and
// case variants otherwise defeat the prefix check. A not-yet-created target
// canonicalizes via its parent dir; fail-open to the resolved spelling on any
// fs error.
function canonical(p) {
  try {
    return fs.realpathSync(p);
  } catch (_e) {
    try {
      return path.join(fs.realpathSync(path.dirname(p)), path.basename(p));
    } catch (_e2) {
      return p;
    }
  }
}

function isInsideTree(absPath, root) {
  if (!absPath || !root) return true; // unknown path => enforce (fail closed for in-repo tools)
  const a = canonical(path.resolve(absPath));
  const r = canonical(path.resolve(root));
  if (process.platform === "win32") {
    const al = a.toLowerCase();
    const rl = r.toLowerCase();
    return al === rl || al.startsWith(rl + path.sep);
  }
  return a === r || a.startsWith(r + path.sep);
}

// A workspace copy (skyline_workspace_create / skyrift clonefile, or a git
// worktree) lives as a SIBLING of the repo (`<repo>-workspaces/<name>`), so
// the root-prefix test above correctly fails on it — but it is still a live
// copy of the project, and skyline's tools take absolute paths, so the
// skyline-first mandate follows the FILE, not the session cwd. Walk up from
// the target for a `.git` or `.skyrift-workspace` marker: found means the
// op lands in a code tree and gets steered like any in-repo op; nothing
// found means a genuinely non-code destination, which passes through.
// (Field report 2026-08-01: two Write calls landed unsteered in a skyrift
// probe copy while every Bash call in the same session was steered — the
// carve-out built for ~/.claude memory files was leaking onto code.)
function isInsideAnyCodeTree(absPath) {
  try {
    let d = canonical(path.resolve(absPath));
    try {
      if (!fs.statSync(d).isDirectory()) d = path.dirname(d);
    } catch (_e) {
      d = path.dirname(d);
    }
    for (let i = 0; i < 64; i++) {
      if (
        fs.existsSync(path.join(d, ".git")) ||
        fs.existsSync(path.join(d, ".skyrift-workspace"))
      ) {
        return true;
      }
      const parent = path.dirname(d);
      if (parent === d) break;
      d = parent;
    }
  } catch (_e) {
    /* fall through: unknown => not a code tree => pass-through as before */
  }
  return false;
}

// ~/.claude stays exempt unconditionally (#706: memory-file writes are out
// of scope), even if someone git-versions their config dir.
function isClaudeConfigPath(absPath) {
  try {
    const cfg = canonical(path.join(os.homedir(), ".claude"));
    const a = canonical(path.resolve(absPath));
    if (process.platform === "win32") {
      const al = a.toLowerCase();
      const cl = cfg.toLowerCase();
      return al === cl || al.startsWith(cl + path.sep);
    }
    return a === cfg || a.startsWith(cfg + path.sep);
  } catch (_e) {
    return false;
  }
}

// --- substitute formatting -------------------------------------------------
function fmtArgs(args) {
  if (!args || typeof args !== "object") return "";
  return Object.keys(args)
    .map((k) => {
      const v = args[k];
      return `${k}:${JSON.stringify(v)}`;
    })
    .join(", ");
}

function fmtCall(tool, args) {
  const body = fmtArgs(args);
  return body ? `${tool}({${body}})` : `${tool}({})`;
}

// Strip outer quotes from a shell token.
function unquote(tok) {
  if (tok == null) return "";
  const s = String(tok);
  if (
    (s.startsWith('"') && s.endsWith('"') && s.length >= 2) ||
    (s.startsWith("'") && s.endsWith("'") && s.length >= 2)
  ) {
    return s.slice(1, -1);
  }
  return s;
}

// Best-effort tokenize: whitespace split respecting simple quotes.
function shellTokens(command) {
  const s = String(command || "").trim();
  const out = [];
  let cur = "";
  let q = null;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) {
      if (c === q) q = null;
      else cur += c;
      continue;
    }
    if (c === '"' || c === "'") {
      q = c;
      continue;
    }
    if (/\s/.test(c)) {
      if (cur) {
        out.push(cur);
        cur = "";
      }
      continue;
    }
    cur += c;
  }
  if (cur) out.push(cur);
  return out;
}

// Flags whose VALUE is the next token; the value must never be taken as a
// pattern or path.
const VALUE_FLAGS = new Set([
  "-e", "--regexp",
  "-f", "--file",
  "-m", "--max-count",
  "--include", "--exclude", "--exclude-dir",
  "-A", "-B", "-C",
  "-g", "-t", "--type", "--glob",
]);

function firstNonFlag(tokens, startIdx) {
  for (let i = startIdx; i < tokens.length; i++) {
    const t = tokens[i];
    if (t === "--") {
      if (tokens[i + 1]) return tokens[i + 1];
      return null;
    }
    if (t.startsWith("-")) {
      // -e PATTERN / -f FILE style with attached or next-arg pattern
      if (/^-[^-]*[efm]/.test(t) && t.length > 2 && !t.includes("=")) {
        // e.g. -ePATTERN already attached after short flags (rare); skip attach form
      }
      // flags that take a value as next token
      if (VALUE_FLAGS.has(t)) {
        i += 1;
        continue;
      }
      continue;
    }
    return t;
  }
  return null;
}

/** run is argv-only (no shell): wrap the original line in sh -c. */
function runFallback(raw) {
  return fmtCall("run", { argv: ["sh", "-c", raw] });
}

/** Map a Bash command string to a skyline substitute call string. */
function mapBashCommand(command, root) {
  const raw = String(command || "").trim();
  if (!raw) {
    return runFallback(raw);
  }
  // Use the first pipeline stage for mapping (left of | ; && ||).
  const head = raw.split(/(?:&&|\|\||[|;])/)[0].trim();
  const tokens = shellTokens(head);
  if (tokens.length === 0) {
    return runFallback(raw);
  }
  // skip env assignments: FOO=bar cmd
  let i = 0;
  while (i < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i])) i++;
  if (i >= tokens.length) return runFallback(raw);
  // skip sudo / env / command / nice
  while (
    i < tokens.length &&
    /^(sudo|env|command|nice|nohup|time)$/.test(tokens[i])
  ) {
    i++;
    // skip sudo flags
    while (i < tokens.length && tokens[i].startsWith("-")) i++;
  }
  if (i >= tokens.length) return runFallback(raw);

  const prog = path.basename(tokens[i]);
  const rest = tokens.slice(i + 1);

  if (prog === "git") {
    // first non-flag = subcommand
    let sub = null;
    let subIdx = -1;
    for (let j = 0; j < rest.length; j++) {
      if (rest[j].startsWith("-")) continue;
      sub = rest[j];
      subIdx = j;
      break;
    }
    if (!sub) return fmtCall("git", {});
    // Post-split (binary-skyline lanes A-E): `git` is READ-ONLY (status,
    // diff, log, show, worktree-list). Writes split by risk class:
    // git_commit (add, commit, merge), git_remote (push, pull, fetch),
    // git_worktree (worktree-add, worktree-remove).
    if (sub === "worktree") {
      let sub2 = null;
      for (let j = subIdx + 1; j < rest.length; j++) {
        if (rest[j].startsWith("-")) continue;
        sub2 = rest[j];
        break;
      }
      if (sub2 === "add") return fmtCall("git_worktree", { subcommand: "worktree-add" });
      if (sub2 === "remove" || sub2 === "prune") return fmtCall("git_worktree", { subcommand: "worktree-remove" });
      return fmtCall("git", { subcommand: "worktree-list" });
    }
    if (sub === "add" || sub === "commit" || sub === "merge") {
      return fmtCall("git_commit", { subcommand: sub });
    }
    if (sub === "push" || sub === "pull" || sub === "fetch") {
      return fmtCall("git_remote", { subcommand: sub });
    }
    return fmtCall("git", { subcommand: sub });
  }

  if (prog === "grep" || prog === "egrep" || prog === "fgrep" || prog === "rg") {
    // pattern: -e X, or first non-flag (after common flags like -rli);
    // value-taking flags skip their next token so `-A 3` never yields "3"
    let pattern = null;
    for (let j = 0; j < rest.length; j++) {
      const t = rest[j];
      if (t === "-e" || t === "--regexp") {
        pattern = rest[j + 1] != null ? rest[j + 1] : null;
        break;
      }
      if (t.startsWith("-e") && t.length > 2) {
        pattern = t.slice(2);
        break;
      }
      if (VALUE_FLAGS.has(t)) {
        j += 1;
        continue;
      }
      if (t.startsWith("-") && t !== "--") continue;
      if (t === "--") {
        pattern = rest[j + 1] != null ? rest[j + 1] : null;
        break;
      }
      pattern = t;
      break;
    }
    if (pattern != null) return fmtCall("grep", { pattern: unquote(pattern) });
    return "grep({pattern:\"…\"})";
  }

  if (
    prog === "cat" ||
    prog === "head" ||
    prog === "tail" ||
    prog === "less" ||
    prog === "more" ||
    prog === "bat"
  ) {
    const file = firstNonFlag(rest, 0);
    // #415 F2: same absolute-path treatment as ls/find below; a relative
    // path resolves against the daemon's cwd (/) and the tool rejects it.
    if (file) return fmtCall("read", { path: resolveAbs(unquote(file), root) });
    return "read({path:\"…\"})";
  }

  if (prog === "find") {
    const target = rest[0] && !rest[0].startsWith("-") ? rest[0] : ".";
    // -name / -iname pattern
    let name = null;
    for (let j = 0; j < rest.length; j++) {
      if ((rest[j] === "-name" || rest[j] === "-iname") && rest[j + 1]) {
        name = unquote(rest[j + 1]);
        break;
      }
    }
    if (name) return fmtCall("find", { glob: name, path: resolveAbs(unquote(target), root) });
    return fmtCall("tree", { path: resolveAbs(unquote(target), root) });
  }

  if (prog === "ls") {
    const p = firstNonFlag(rest, 0) || ".";
    return fmtCall("tree", { path: resolveAbs(unquote(p), root) });
  }

  if (prog === "sed" || prog === "awk" || prog === "perl") {
    return runFallback(raw);
  }

  // default: run with the original command
  return runFallback(raw);
}

function mapNativeSubstitute(mode, ti, toolName, root) {
  if (mode === "read") {
    const p = ti.file_path || ti.path || ti.filePath;
    if (p) return fmtCall("read", { path: String(p) });
    return "read({path:\"…\"})";
  }
  if (mode === "edit") {
    const p = ti.file_path || ti.path || ti.filePath;
    const name = String(toolName || "").toLowerCase();
    // Write → create; Edit → edit. Heuristic: content without old_string ≈ Write.
    const isWrite =
      name === "write" ||
      (ti.content != null && ti.old_string == null && ti.oldString == null);
    if (isWrite) {
      if (p) return fmtCall("create", { path: String(p) });
      return "create({path:\"…\"})";
    }
    // edit takes a ¶path#TAG-anchored patch, not a path: the honest
    // substitute is the read-then-edit flow.
    const read = p
      ? fmtCall("read", { path: String(p) })
      : "read({path:\"…\"})";
    return `${read} then edit with the returned ¶path#TAG anchor`;
  }
  if (mode === "grep") {
    const pattern = ti.pattern == null ? "" : String(ti.pattern);
    const args = { pattern };
    const p = ti.path || ti.file_path;
    if (p) args.path = String(p);
    return fmtCall("grep", args);
  }
  if (mode === "glob") {
    const pattern = ti.pattern == null ? String(ti.glob || "") : String(ti.pattern);
    const args = {};
    if (pattern) args.glob = pattern;
    const p = ti.path || ti.file_path;
    if (p) args.path = String(p);
    if (Object.keys(args).length) return fmtCall("find", args);
    return "find({glob:\"…\"})";
  }
  if (mode === "bash") {
    return mapBashCommand(ti.command || "", root);
  }
  return null;
}

function isSubThreshold(command) {
  if (typeof command !== "string") return false;
  const s = command.trim();
  if (s.length >= 120) return false;
  if (/[|><]/.test(s)) return false;
  return true;
}

// Daemon lifecycle pass-through (L4 hook friction, 2026-07-21).
// A command that starts/stops/restarts the daemon can never be routed THROUGH
// the daemon: run would tear down its own transport mid-call, and the
// hook's advice degenerates into "restart the daemon by asking the daemon".
// An enforcement hook must never be the reason an operator cannot recover a
// dead service, so any pipeline stage naming a lifecycle verb passes through.
// This is not a new escape hatch: short lifecycle commands already passed by
// accident via isSubThreshold(). It makes the pass-through intentional and
// length-independent.
const LIFECYCLE_VERBS = /^(start|stop|restart|install|uninstall|kill-all|pause|resume)$/;
const DAEMON_VALUE_FLAGS =
  /^(-p|--port|-H|--host|--label|--log|--log-file|--timeout|--config|--pid-file)$/;
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
// env's flags that take a separate value (-S is handled as a payload below).
const ENV_VALUE_FLAGS = /^(-u|--unset|-C|--chdir)$/;
// -c anywhere in a short-flag cluster: -c, -lc, -ic, -xc.
const SHELL_C_CLUSTER = /^-[A-Za-z]*c[A-Za-z]*$/;

// sudo's flags that take a separate value; the --opt=value spelling is one
// token and needs no entry. Without this, -u root leaves root as the program.
// -a and -c are the BSD/macOS auth type and login class.
const SUDO_VALUE_FLAGS =
  /^(-u|--user|-g|--group|-C|--close-from|-D|--chdir|-h|--host|-p|--prompt|-R|--chroot|-r|--role|-t|--type|-T|--command-timeout|-U|--other-user|-a|-c|--login-class|--auth-type)$/;
const SUDO_VALUE_LETTERS = "ugCDhpRrtTUac";

// Tokens a wrapper's flag consumes: 2 when it takes a separate value, else 1.
// A short cluster is read like getopt: the first value letter takes the rest of
// the token as its value (-uroot), or the next token when it ends the cluster
// (-Eu root, -nu root). nice takes -n N.
function wrapperFlagWidth(wrapper, flag) {
  if (wrapper === "nice") return /^(-n|--adjustment)$/.test(flag) ? 2 : 1;
  if (wrapper !== "sudo") return 1;
  if (SUDO_VALUE_FLAGS.test(flag)) return 2;
  if (!/^-[A-Za-z]{2,}$/.test(flag)) return 1;
  for (let j = 1; j < flag.length; j++) {
    if (SUDO_VALUE_LETTERS.includes(flag[j])) return j === flag.length - 1 ? 2 : 1;
  }
  return 1;
}

// Split a command line into stages on UNQUOTED ;, &&, ||, |, |& and newlines,
// with the same quote handling as shellTokens (#73). A heredoc body (the lines
// after <<WORD up to a line equal to WORD) is data and never a stage, and so is
// a # comment. A backslash escapes the next character, so an escaped separator
// stays in its stage and a backslash-newline continuation joins its lines.
// pipes[n] is set true when stage n feeds stage n + 1.
function splitStages(command, pipes = []) {
  const s = String(command || "");
  const stages = [];
  const heredocs = []; // { word, strip } read at the next newline
  let cur = "";
  let q = null;
  let arith = 0; // open parens of an unquoted $(( ... ))
  // True at the start of a word: a # is a comment only here. Any appended
  // character clears it (an escaped one too). A continuation join leaves it
  // alone: it adds nothing to the word, so `a \<NL>#x` is still a comment.
  let ws = true;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) {
      if (c === "\\" && q === '"' && i + 1 < s.length) {
        cur += c + s[++i];
        continue;
      }
      if (c === q) q = null;
      cur += c;
      continue;
    }
    if (c === "\\") {
      if (s[i + 1] === "\n") {
        i += 1;
        continue;
      }
      ws = false;
      if (i + 1 < s.length) cur += c + s[++i];
      else cur += c;
      continue;
    }
    if (c === '"' || c === "'") {
      q = c;
      ws = false;
      cur += c;
      continue;
    }
    if (c === "#" && ws) {
      while (i + 1 < s.length && s[i + 1] !== "\n") i++;
      continue;
    }
    if (arith) {
      if (c === "(") arith++;
      else if (c === ")") arith--;
      cur += c;
      ws = false;
      continue;
    }
    if (c === "$" && s[i + 1] === "(" && s[i + 2] === "(") {
      arith = 2;
      cur += "$((";
      ws = false;
      i += 2;
      continue;
    }
    if (c === "<" && s[i + 1] === "<" && s[i + 2] === "<") {
      cur += "<<<"; // a here-string, not a heredoc
      ws = false;
      i += 2;
      continue;
    }
    if (c === "<" && s[i + 1] === "<") {
      const m = /^<<(-?)[ \t]*(?:'([^'\n]*)'|"([^"\n]*)"|([^\s;&|<>()'"]+))/.exec(s.slice(i));
      if (m) {
        heredocs.push({ word: m[2] ?? m[3] ?? m[4].replace(/\\/g, ""), strip: m[1] === "-" });
        cur += m[0];
        ws = false;
        i += m[0].length - 1;
        continue;
      }
    }
    if (c === "\n") {
      stages.push(cur);
      pipes.push(false);
      cur = "";
      ws = true;
      let pos = i + 1;
      for (const h of heredocs.splice(0)) {
        while (pos < s.length) {
          let end = s.indexOf("\n", pos);
          if (end === -1) end = s.length;
          const line = s.slice(pos, end);
          pos = end + 1;
          if ((h.strip ? line.replace(/^\t+/, "") : line) === h.word) break;
        }
      }
      i = Math.min(pos, s.length) - 1;
      continue;
    }
    if (c === ";" || c === "|" || (c === "&" && s[i + 1] === "&")) {
      stages.push(cur);
      pipes.push(c === "|" && s[i + 1] !== "|");
      cur = "";
      ws = true;
      if ((c === "|" && (s[i + 1] === "|" || s[i + 1] === "&")) || c === "&") i++;
      continue;
    }
    cur += c;
    ws = /[\s;&|()]/.test(c);
  }
  stages.push(cur);
  return stages;
}

// Every program the command line runs, a payload a wrapper or shell executes
// included, in order: {prog (basename), args, fed, scope}. fed: a pipe feeds
// it. scope: one object per shell, for the consumer; a child shell or env -S
// payload starts with a copy.
function* stagePrograms(command, scope = {}, fed = false, depth = 0) {
  const raw = String(command || "").trim();
  if (!raw || depth > 2) return;
  const pipes = [];
  const stages = splitStages(raw, pipes);
  for (const [n, stage] of stages.entries()) {
    if (n) fed = pipes[n - 1] || (fed && !stages[n - 1].trim()); // "a |<NL>b"
    const tokens = shellTokens(stage.trim());
    let i = 0;
    let payload = null; // a command line a wrapper executes, checked as a whole
    // Walk the wrapper prefix (#29): env assignments, then sudo (flags and
    // their values), command/nice/nohup/time, env (with its flags, flag values
    // and assignments) and exec, in any order, until the program word.
    // mapBashCommand skips a narrower set: sudo/env/command/nice/nohup/time
    // with bare flags only (no exec, no env -S payload, no flag values, no
    // assignments after env).
    for (;;) {
      while (i < tokens.length && ASSIGNMENT.test(tokens[i])) i++;
      if (i >= tokens.length) break;
      const wrapper = path.basename(unquote(tokens[i]));
      if (/^(sudo|command|nice|nohup|time)$/.test(wrapper)) {
        i++;
        while (i < tokens.length && tokens[i].startsWith("-")) {
          i += wrapperFlagWidth(wrapper, tokens[i]);
        }
      } else if (wrapper === "env") {
        i++;
        while (i < tokens.length) {
          const t = unquote(tokens[i]);
          if (t === "-S" || t === "--split-string") {
            payload = tokens.slice(i + 1).map(unquote).join(" ");
            i = tokens.length;
          } else if (ENV_VALUE_FLAGS.test(t)) i += 2; // -u FOO: FOO is not the program
          else if (t.startsWith("-") || ASSIGNMENT.test(t)) i++;
          else break;
        }
      } else if (wrapper === "exec") {
        i++;
        while (i < tokens.length && tokens[i].startsWith("-")) i += tokens[i] === "-a" ? 2 : 1;
      } else break;
    }
    if (payload !== null) {
      yield* stagePrograms(payload, { ...scope }, fed, depth + 1);
      continue;
    }
    if (i >= tokens.length) {
      // Assignments only. N=$(make) still runs something: a program without a name.
      if (tokens.length) yield { prog: "", args: [], fed, scope };
      continue;
    }
    const prog = path.basename(unquote(tokens[i]));
    // eval re-parses its arguments as one command line.
    if (prog === "eval") {
      yield* stagePrograms(tokens.slice(i + 1).map(unquote).join(" "), scope, fed, depth + 1);
      continue;
    }
    // `sh -c "skyline daemon restart"` wraps the payload in one quoted token,
    // so recurse into it rather than miss the most common recovery shape.
    // The -c may sit in a flag cluster (-lc); the first operand ends the flags.
    if (/^(sh|bash|zsh|dash)$/.test(prog)) {
      let line = null; // the command line after -c
      for (let j = i + 1; j < tokens.length; j++) {
        const t = unquote(tokens[j]);
        if (/^[-+][oO]$/.test(t)) {
          j++; // -o pipefail
          continue;
        }
        if (t === "--" || !t.startsWith("-")) break;
        if (SHELL_C_CLUSTER.test(t)) {
          line = tokens[j + 1];
          break;
        }
      }
      if (line != null) {
        yield* stagePrograms(unquote(line), { ...scope }, fed, depth + 1);
        continue;
      }
      // Without -c the shell runs a script or its stdin: a program like any other.
    }
    yield { prog, args: tokens.slice(i + 1).map(unquote), fed, scope };
  }
}

// True when at least one of those programs matches(basename, arguments).
function someProgram(command, matches) {
  for (const { prog, args } of stagePrograms(command)) {
    if (matches(prog, args)) return true;
  }
  return false;
}

function isDaemonLifecycle(command) {
  return someProgram(command, (prog, after) => {
    if (prog !== "skyline") return false;
    // Flags may sit anywhere, including between `daemon` and the verb. Drop
    // them, and drop the VALUE of a value-taking flag too: without that,
    // `skyline daemon --port 7333 install` reads 7333 as the subcommand.
    const words = [];
    for (let j = 0; j < after.length; j++) {
      const t = after[j];
      if (!t.startsWith("-")) {
        words.push(t);
        continue;
      }
      if (DAEMON_VALUE_FLAGS.test(t)) j++; // `--port 7333`; `--port=7333` is one token
    }
    return words[0] === "daemon" && LIFECYCLE_VERBS.test(words[1] || "");
  });
}

// Herdr org command pass-through (#84). The org scripts find their board, pane
// and relay through HERDR_* and are on the session's PATH only; `run` is a
// child of the daemon and has neither. One such stage is enough: the rest of a
// mixed line runs in the same shell. build-slot is left out on purpose: builds
// belong in skyline's job queue.
const ORG_COMMANDS = new Set([
  "board",
  "herdr",
  "dispatch-worker",
  "doorbell",
  "waker-ctl",
  "relay-ctl",
  "fleet-ctl",
  "conduct",
  "review-package",
  "review-gate-check",
  "integration-gate",
  "tier-gauge",
  "jev-corpus",
  "lane-clean",
]);

function isOrgCommand(command) {
  return process.env.HERDR_ENV === "1" && someProgram(command, (prog) => ORG_COMMANDS.has(prog));
}

// Self-environment inspection pass-through (see hardening lineage above).
// `env` / `printenv` with no following exec target reads THIS process's own
// environment; routing it through `run` silently answers with the skyline
// daemon's environment instead. `env FOO=bar realcmd` (an exec target
// follows) is a genuine program launch and still routes normally — only the
// bare self-read shape is exempted.
function isSelfEnvInspection(command) {
  const raw = String(command || "").trim();
  if (!raw) return false;
  for (const stage of raw.split(/(?:&&|\|\||[|;])/)) {
    const tokens = shellTokens(stage.trim());
    if (tokens.length === 0) continue;
    let i = 0;
    while (i < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i])) i++;
    if (i >= tokens.length) continue;
    const prog = path.basename(unquote(tokens[i]));
    if (prog !== "env" && prog !== "printenv") continue;
    const rest = tokens.slice(i + 1);
    if (prog === "env") {
      // Walk env's OWN flags (mirrors DAEMON_VALUE_FLAGS' flag-walking)
      // before deciding whether a real exec target remains. The naive
      // "skip NAME=VALUE, then check the next token" version misclassified
      // `env -i whoami` / `env -u FOO realcmd` / `env -- realcmd` as
      // self-reads: `-i`/`-u`/`--` all start with `-`, so the first token
      // after them looked like "not an exec target" when it never even got
      // examined (skylore mark 236, found by a live reviewer smoketest
      // executing the function directly, not just reading the diff).
      const ENV_VALUE_FLAGS = /^(-u|--unset|-C|--chdir|-S|--split-string)$/;
      let j = 0;
      let sawDashDash = false;
      while (j < rest.length) {
        const t = rest[j];
        if (!sawDashDash && t === "--") {
          sawDashDash = true;
          j++;
          continue;
        }
        if (!sawDashDash && /^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) {
          j++;
          continue;
        }
        if (!sawDashDash && t.startsWith("-") && t !== "-") {
          j++;
          if (ENV_VALUE_FLAGS.test(t)) j++; // consume the flag's value too
          continue;
        }
        break; // first token that is neither a flag, an assignment, nor `--`
      }
      if (j < rest.length) continue; // a real exec target remains: route normally
    }
    // printenv NAME... still reads THIS process's own environment (it never
    // takes an exec target), and a bare env/printenv obviously does too.
    return true;
  }
  return false;
}

function readToolInput() {
  return new Promise((resolve) => {
    let buf = "";
    process.stdin.setEncoding("utf8");
    const finish = () => {
      try {
        resolve(JSON.parse(buf || "{}"));
      } catch {
        resolve({});
      }
    };
    process.stdin.on("data", (d) => (buf += d));
    process.stdin.on("end", finish);
    if (process.stdin.readableEnded) finish();
  });
}

function filePathFromInput(mode, ti) {
  if (mode === "read" || mode === "edit") {
    return ti.file_path || ti.path || ti.filePath || null;
  }
  return null;
}

function toolNameFromInput(input, ti) {
  return (
    input.tool_name ||
    input.toolName ||
    ti.tool_name ||
    ""
  );
}

// Bearer for the /mcp probe, from the hook's own environment. Visible ASCII
// only: anything else would make http.get throw on the header, and a hook that
// throws instead of failing open is worse than one that sends no bearer.
function daemonBearer() {
  const t = process.env.SKYLINE_DAEMON_TOKEN;
  return typeof t === "string" && /^[\x21-\x7e]+$/.test(t) ? t : "";
}

// The token belongs to the local daemon (binary-skyline binds 127.0.0.1 only
// and keeps its token store loopback-only), so the bearer is sent only when
// the probe target is loopback: 127.0.0.1, ::1 (with or without brackets; the
// brackets are stripped once where DAEMON_HOST is defined) or
// localhost. Matched by NAME, case-insensitive; never resolved, so a name that
// merely points at loopback does not qualify. `host` is DAEMON_HOST, already
// trimmed ONCE where it is defined and the very value http.get connects to, so
// this comparison and the connection cannot disagree.
function isLoopbackHost(host) {
  const h = String(host).toLowerCase();
  return h === "127.0.0.1" || h === "::1" || h === "localhost";
}

// DAEMON-READY GUARD (skylence-plugins#53). Two concurrent GETs under ONE hard
// deadline (DAEMON_TIMEOUT; the http `timeout` option is idle-only, and /health
// reads a body, so it cannot be the bound):
//
//   GET /mcp    the tool route. No answer at all => unreachable (fail open).
//               Sends `Authorization: Bearer $SKYLINE_DAEMON_TOKEN` when the
//               hook environment carries one (the token `skyline install`
//               wires for auth-enabled daemons), so a session whose tools DO
//               serve is probed the way its MCP client connects and stays
//               enforced. 401/403 => the daemon wants a bearer this probe did
//               not have (no token, #50) or rejected the one it sent: fail
//               open, because the probe cannot show the tools can serve (the
//               stderr line says which case and claims no more). ANY OTHER
//               status means up: a
//               healthy daemon answers a bare GET /mcp with 406 (measured
//               live, 1.2.4), so "non-2xx means down" would switch
//               enforcement off everywhere.
//               The token is never printed; /health is public and gets none.
//               The bearer goes to a LOOPBACK host only (isLoopbackHost): any
//               other SKYLINE_DAEMON_HOST gets no Authorization header,
//               exactly as if no token were set, and a 401/403 there fails
//               open saying the bearer was withheld. Accepted trade-off: an
//               auth-enabled daemon behind a tunnel or on another host fails
//               open.
//   GET /health the daemon's own report. Read by FIELD, never whole-body.
//               Only `maintenance_locked === true` (<= 1.2.x) is trusted as
//               "answers but refuses every tool call"; it is already
//               qualified by gate_active on the daemon side.
//               `refusing_tools === true` (binary-skyline >= 1.4.0; `refusal`
//               labels the kind) is trusted too: it comes from the same
//               gate_verdict call_tool enforces.
//
// NOT used, on purpose: the `acceptance` (<= 1.2.x) and `account` (1.3.x)
// labels. The daemon reports them on dev builds too, which serve every call,
// and /health carries no gate_active, so failing open on them would switch
// enforcement off on healthy daemons. Daemons <= 1.3.x expose no refusal
// signal; those refusals stay uncovered rather than guessed at.
//
// Anything /health says that is not a clean JSON object within
// HEALTH_MAX_BYTES (error status, hang, oversized, wrong shape) means "no
// extra signal": enforcement stays as it was.
//
// Resolves {reachable:false} | {reachable:true, authStatus, bearerSent,
// bearerWithheld} (both boolean)
// | {reachable:true, maintenanceLocked:boolean, refusal:string|null}.
function probeDaemon() {
  return new Promise((resolve) => {
    const token = daemonBearer();
    const bearer = token !== "" && isLoopbackHost(DAEMON_HOST) ? token : "";
    const bearerWithheld = token !== "" && bearer === "";
    let mcpStatus = null; // HTTP status GET /mcp answered; null until it does
    let health; // undefined = pending, null = unusable, object = parsed body
    let settled = false;
    const reqs = [];

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      for (const r of reqs) r.destroy();
      resolve(result);
    };
    // Decide the moment the answer is final: an auth wall needs no /health.
    const decide = () => {
      if (mcpStatus === null) return;
      if (mcpStatus === 401 || mcpStatus === 403) {
        return finish({
          reachable: true,
          authStatus: mcpStatus,
          bearerSent: bearer !== "",
          bearerWithheld,
        });
      }
      if (health === undefined) return;
      finish({
        reachable: true,
        maintenanceLocked: !!health && health.maintenance_locked === true,
        // binary-skyline >= 1.4.0 (#1069/#1081): `refusing_tools` (boolean) and
        // `refusal` (kill_switch | subscription | free_cap | null) come from
        // the same gate verdict call_tool enforces (src/mcp_server.rs
        // health_body_with). Strict `=== true` only; the label is validated and
        // never echoed unvalidated. Only a 200 /health parsed before the
        // deadline gets here, so a 500, a hang or a late body stays enforced.
        refusal:
          !!health && health.refusing_tools === true
            ? typeof health.refusal === "string" && /^[a-z_]{1,32}$/.test(health.refusal)
              ? health.refusal
              : "unknown"
            : null,
      });
    };
    const deadline = setTimeout(
      () =>
        finish(
          mcpStatus === null
            ? { reachable: false }
            : { reachable: true, maintenanceLocked: false }
        ),
      DAEMON_TIMEOUT
    );

    // `agent: false` (a fresh private agent per request) keeps BOTH probe
    // requests off Node's env-proxy support: with NODE_USE_ENV_PROXY=1 and
    // HTTP_PROXY set, the default global agent would send them, bearer
    // included, to the proxy, and enforcement would follow the proxy's answers.
    const get = (urlPath, onRes, onErr, headers) => {
      const req = http.get(
        { host: DAEMON_HOST, port: DAEMON_PORT, path: urlPath, headers, timeout: DAEMON_TIMEOUT, agent: false },
        onRes
      );
      req.on("timeout", () => req.destroy());
      req.on("error", onErr);
      reqs.push(req);
    };

    get(
      "/mcp",
      (res) => {
        res.resume();
        mcpStatus = res.statusCode;
        decide();
      },
      // An error AFTER the status line arrived does not make the daemon
      // unreachable: it answered. Keep deciding on what is known.
      () => (mcpStatus === null ? finish({ reachable: false }) : decide()),
      bearer ? { authorization: `Bearer ${bearer}` } : undefined
    );

    get(
      "/health",
      (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          health = null;
          return decide();
        }
        const chunks = [];
        let size = 0;
        res.on("data", (c) => {
          if (health !== undefined) return;
          size += c.length;
          if (size > HEALTH_MAX_BYTES) {
            health = null;
            res.destroy();
            return decide();
          }
          chunks.push(c);
        });
        res.on("end", () => {
          if (health !== undefined) return;
          try {
            const v = JSON.parse(Buffer.concat(chunks).toString("utf8"));
            health = v && typeof v === "object" && !Array.isArray(v) ? v : null;
          } catch {
            health = null;
          }
          decide();
        });
        res.on("error", () => {
          if (health !== undefined) return;
          health = null;
          decide();
        });
      },
      () => {
        if (health !== undefined) return;
        health = null;
        decide();
      }
    );
  });
}

// AGENT-REACH GUARD (skylence-plugins#47, #48, #49). The daemon can serve
// while THIS agent has no path to the skyline tools: a subagent spawned with
// a restricted `tools:` allowlist (built-in statusline-setup: Read, Edit) has
// neither the skyline tools nor ToolSearch, so a deny is a deadlock (#47,
// #48); a main session whose skyline MCP server was removed mid-session
// (/reload-plugins, #49) is pointed at tools that no longer exist.
//
// Measured signals only (Claude Code 2.1.339, 2026-12-08):
//   - PreToolUse stdin carries agent_id + agent_type inside a subagent and
//     neither in the main session; transcript_path is the MAIN transcript in
//     both. No stdin field or env var lists the agent's tools.
//   - That transcript holds `agent_listing_delta` attachments, one line per
//     agent type ending "(Tools: X)" (built-in, project, user and plugin
//     agents alike), and `mcp_instructions_delta` attachments whose
//     addedNames / removedNames name each MCP server as it comes and goes.
//     Disabling the server mid-session appended removedNames
//     ["plugin:skyline-claude:skyline"] before the next tool call.
//   - deferred_tools_delta is NOT used: a session running the tools
//     undeferred (Code Mode) lists no skyline name there at all, so its
//     silence would open the hook in a session that has the tools.
//
// Rule (operator ruling 2026-12-08): the main session stays enforced exactly
// as before unless the transcript POSITIVELY shows the skyline server
// removed. A subagent is enforced only when its listed tools reach skyline
// ("*", "All tools", "All tools except" a list sparing ToolSearch and the
// whole skyline server, or an explicit list naming a skyline tool, the server
// prefix or a wildcard; ToolSearch alone does not count, see toolsReachSkyline);
// it fails open when they do not, or when its tool list cannot be found.
// A skyline server's tool-name prefix; a tool is "<prefix>__<tool>".
const SKYLINE_PREFIX = {
  "plugin:skyline-claude:skyline": "mcp__plugin_skyline-claude_skyline",
  skyline: "mcp__skyline",
};
const SKYLINE_SERVER_NAMES = new Set(Object.keys(SKYLINE_PREFIX));
const TRANSCRIPT_MARKS = [
  Buffer.from('{"type":"agent_listing_delta"'),
  Buffer.from('{"type":"mcp_instructions_delta"'),
];

const arr = (v) => (Array.isArray(v) ? v : []);

// Printable, bounded label for a value echoed into the one-line reason.
function label(v) {
  return String(v == null ? "" : v).replace(/[^\x21-\x7e]/g, "?").slice(0, 64);
}

// One pass over the transcript: the agent listing as last announced, and each
// skyline server's last add/remove. Only lines holding an unescaped marker
// are parsed, and only a parsed `attachment` of that exact type counts, so
// delta text quoted inside a message or tool result is inert. Unreadable or
// absent => null. Read whole on every gated call (no cache); measured
// 2026-12-08: 24-34 ms up to 21 MB (the largest transcript on the box),
// 55-65 ms at 100 MB, node startup included.
function readTranscriptFacts(transcriptPath) {
  if (!transcriptPath) return null;
  let buf;
  try {
    buf = fs.readFileSync(String(transcriptPath));
  } catch (_e) {
    return null;
  }
  const hits = [];
  for (const mark of TRANSCRIPT_MARKS) {
    for (let i = buf.indexOf(mark); i !== -1; i = buf.indexOf(mark, i + 1)) hits.push(i);
  }
  hits.sort((x, y) => x - y);
  const agents = new Map(); // agent type -> "(Tools: X)" spec
  const servers = new Map(); // skyline server name -> live, from the LAST event naming it
  let lineEnd = -1;
  for (const i of hits) {
    if (i < lineEnd) continue; // a second marker on a line already parsed
    const start = buf.lastIndexOf(0x0a, i) + 1;
    lineEnd = buf.indexOf(0x0a, i);
    if (lineEnd === -1) lineEnd = buf.length;
    let a;
    try {
      a = JSON.parse(buf.toString("utf8", start, lineEnd)).attachment;
    } catch (_e) {
      continue;
    }
    if (!a || typeof a !== "object") continue;
    if (a.type === "agent_listing_delta") {
      for (const t of arr(a.removedTypes)) agents.delete(t);
      // Longest name first: a plugin agent's name can itself hold ": ".
      const types = arr(a.addedTypes)
        .filter((t) => typeof t === "string")
        .sort((x, y) => y.length - x.length);
      for (const line of arr(a.addedLines)) {
        if (typeof line !== "string") continue;
        const t = types.find((x) => line.startsWith(`- ${x}: `));
        if (!t) continue;
        // A (re-)listing whose spec does not parse makes the type unknown
        // rather than leaving an older spec in force.
        const spec = toolsSpec(line);
        if (spec === null) agents.delete(t);
        else agents.set(t, spec);
      }
    } else if (a.type === "mcp_instructions_delta") {
      for (const n of arr(a.removedNames)) {
        if (SKYLINE_SERVER_NAMES.has(n)) servers.set(n, false);
      }
      for (const n of arr(a.addedNames)) {
        if (SKYLINE_SERVER_NAMES.has(n)) servers.set(n, true);
      }
    }
  }
  return { agents, servers };
}

// The trailing "(Tools: X)" group of a listing line, X returned trimmed.
// X may hold parentheses ("Bash(git log:*)"); unbalanced or absent => null.
function toolsSpec(line) {
  const s = line.trimEnd();
  const at = s.lastIndexOf("(Tools: ");
  if (at === -1 || !s.endsWith(")")) return null;
  const body = s.slice(at + "(Tools: ".length, -1);
  let depth = 0;
  for (const ch of body) {
    depth += ch === "(" ? 1 : ch === ")" ? -1 : 0;
    if (depth < 0) return null;
  }
  return depth === 0 ? body.trim() : null;
}

// Split a tool list on commas at paren depth 0; "Bash(git log:*)" -> "Bash".
function splitTools(list) {
  const out = [];
  let depth = 0;
  let cur = "";
  for (const ch of list) {
    if (ch === "," && depth === 0) {
      out.push(cur);
      cur = "";
      continue;
    }
    if (ch === "(") depth++;
    if (ch === ")") depth--;
    cur += ch;
  }
  out.push(cur);
  return out.map((n) => n.replace(/\(.*$/s, "").trim());
}

// live: the skyline servers the transcript shows live, or null when it shows
// no server events (Code Mode, old transcripts): then every spelling counts,
// as in #70. With live servers (#71) a list reaches skyline only through the
// tools or prefix of one of them, and an exclusion closes it only when it
// removes every live server.
function toolsReachSkyline(spec, live) {
  if (spec === "*" || /^all tools$/i.test(spec)) return true;
  const prefixes = (live || Object.keys(SKYLINE_PREFIX)).map((n) => SKYLINE_PREFIX[n]);
  const except = spec.match(/^all tools except (.*)$/is);
  if (except) {
    // Still reachable unless ToolSearch is excluded or the whole server is;
    // dropping one skyline tool leaves the others loadable.
    const names = splitTools(except[1]);
    if (names.includes("ToolSearch")) return false;
    const gone = (p) => names.some((n) => n === "mcp__*" || n === p || n === p + "__*");
    return live ? !prefixes.every(gone) : !prefixes.some(gone);
  }
  // An explicit list must name a skyline tool, the server prefix, or a
  // wildcard. ToolSearch alone does not count: measured on Claude Code
  // 2.1.339 (ip47 bounce 1, M4), a subagent defined with "tools: Read,
  // ToolSearch" is given Read only, so it cannot load the skyline tools.
  return splitTools(spec).some(
    (n) => n === "*" || n === "mcp__*" || prefixes.some((p) => n === p || n.startsWith(p + "__"))
  );
}

// {reachable:true, subagent?} | {reachable:false, reason}. The only place the
// hook decides whether this agent can reach the skyline tools.
function agentCanReachSkyline(input) {
  const facts = readTranscriptFacts(input.transcript_path);
  // #49: fail open only when a skyline server was seen and none is live now;
  // with two skyline servers, removing one leaves the other's tools.
  const servers = facts ? [...facts.servers] : [];
  if (servers.length && !servers.some(([, live]) => live)) {
    const names = servers.map(([n]) => n);
    const who = names.length > 1 ? "servers " + names.join(" and ") + " were" : "server " + names[0] + " was";
    return { reachable: false, reason: "the skyline MCP " + who + " removed from this session" };
  }
  if (!input.agent_id) return { reachable: true };
  const type = input.agent_type ? label(input.agent_type) : "(no agent_type)";
  const spec = facts && input.agent_type ? facts.agents.get(input.agent_type) : undefined;
  if (spec === undefined) {
    return { reachable: false, reason: `subagent ${type} tool list is unknown` };
  }
  const live = servers.length ? servers.filter(([, l]) => l).map(([n]) => n) : null;
  if (toolsReachSkyline(spec, live)) return { reachable: true, subagent: true };
  return { reachable: false, reason: `subagent ${type} has no skyline tools` };
}

// {file, names, pattern, path, flags, rest} for a line that searches code for symbols
// in a language the daemon serves, else null; see symbol-steer.js.
async function symbolSteer(command, cwd) {
  // A cd after an open parenthesis or a backtick may belong to a child shell; the
  // stages do not show where that shell ends, so the directory is unknown.
  if (/[(`][\s\S]*\b(cd|pushd|popd)\b/.test(command)) return null;
  let steer = null;
  try {
    steer = findSymbolSearch(stagePrograms(command, { dir: path.resolve(cwd) }));
  } catch (_e) {
    return null; // an unreadable directory, say
  }
  if (!steer) return null;
  const bearer = isLoopbackHost(DAEMON_HOST) ? daemonBearer() : ""; // as probeDaemon
  return (await daemonServes(steer.file, { host: DAEMON_HOST, port: DAEMON_PORT, bearer })) ? steer : null;
}

function steerText({ file, names, pattern, path: where, flags, rest }, nativeLabel) {
  const [name, ...others] = names;
  const more = others.length ? ` Same calls for ${others.map((n) => JSON.stringify(n)).join(", ")}.` : "";
  return (
    `Use ${fmtCall("symbols", { path: file, query: name })} to find the declaration, ` +
    `then references({path, line, symbol:${JSON.stringify(name)}}) at the path:line it returns for every use, ` +
    `or definition(...) at a use, instead of ${nativeLabel}.${more}` +
    ` Text search instead: ${fmtCall("grep", { pattern, path: where, ...flags })}.` +
    (rest ? " Run the rest of the line on its own." : "")
  );
}

async function main() {
  const known = { read: 1, edit: 1, grep: 1, glob: 1, bash: 1 };
  if (!known[MODE]) {
    process.exit(0);
  }

  const input = await readToolInput();
  const ti = input.tool_input || input.toolInput || input || {};
  const command = MODE === "bash" ? String(ti.command || "") : "";
  if (MODE === "bash" && isSubThreshold(command)) {
    // size threshold: skip the nudge entirely for trivial commands, before
    // projectRoot (outside a repo it spawns git, #83)
    process.exit(0);
  }
  const cwd = input.cwd ? String(input.cwd) : process.cwd();
  const root = projectRoot(input);
  const composer = hasComposer(cwd) || hasComposer(root);
  const toolName = toolNameFromInput(input, ti);

  // Out-of-tree handling for native file ops (Read/Edit/Write): ~/.claude
  // always passes (#706), and any other out-of-root path passes ONLY when it
  // is not inside some code tree — a workspace copy or worktree sibling is
  // code and gets steered exactly like an in-repo path (see
  // isInsideAnyCodeTree; field report 2026-08-01).
  if (MODE === "read" || MODE === "edit") {
    const fp = filePathFromInput(MODE, ti);
    if (fp) {
      const abs = resolveAbs(fp, cwd);
      if (abs && !isInsideTree(abs, root)) {
        if (isClaudeConfigPath(abs) || !isInsideAnyCodeTree(abs)) {
          process.exit(0);
        }
      }
    }
  }

  // Symbol-hunt detection for R2 steering append (only on grep/bash).
  let pattern = "";
  let glob = "";
  if (MODE === "grep") {
    pattern = String(ti.pattern == null ? "" : ti.pattern);
    glob = String(ti.glob || ti.type || "");
  } else if (MODE === "bash" && /grep|rg/i.test(command)) {
    const m = command.match(/"([^"\\]*(?:\\.[^"\\]*)*)"|'([^'\\]*(?:\\.[^'\\]*)*)'/);
    if (m) {
      pattern = m[1] || m[2] || "";
    } else {
      // fall back to token extract
      const mapped = mapBashCommand(command, root);
      const pm = mapped && mapped.match(/pattern:"((?:\\.|[^"\\])*)"/);
      if (pm) pattern = pm[1].replace(/\\"/g, '"');
    }
  }
  const trimmedP = pattern.trim();
  const isSymHunt = !!(trimmedP && isSymbolHunt(trimmedP) && !targetsNonCode(glob));
  let huntLang = "generic";
  if (isSymHunt) {
    huntLang = routeLang(trimmedP, glob, cwd);
  }

  // Daemon lifecycle pass-through: never redirect the command that would
  // recover the daemon into a call that depends on the daemon.
  if (MODE === "bash" && isDaemonLifecycle(command)) {
    process.stderr.write(
      "skyline daemon lifecycle command; allowing native tool " +
        "(run cannot restart its own transport)\n"
    );
    process.exit(0);
  }

  // Self-environment inspection pass-through: a daemon-routed `run` cannot
  // answer "what is in MY environment" correctly (it runs under the
  // daemon's own environment, not this session's pane).
  if (MODE === "bash" && isSelfEnvInspection(command)) {
    process.stderr.write(
      "environment self-inspection command; allowing native tool " +
        "(run executes under the daemon's environment, not this session's)\n"
    );
    process.exit(0);
  }

  // Herdr org command pass-through (#84): needs this session's HERDR_* and PATH.
  if (MODE === "bash" && isOrgCommand(command)) {
    process.stderr.write(
      "herdr org command; allowing native tool " +
        "(run executes under the daemon's environment, without this session's HERDR_* and PATH)\n"
    );
    process.exit(0);
  }

  // AGENT-REACH GUARD (#47/#48/#49): an agent with no path to the skyline
  // tools is never denied; see agentCanReachSkyline. Runs before the daemon
  // probe: no network for an agent the answer cannot help.
  const reach = agentCanReachSkyline(input);
  if (!reach.reachable) {
    process.stderr.write(`skyline-enforce: ${reach.reason}, allowing ${label(toolName || MODE)}\n`);
    process.exit(0);
  }

  // DAEMON-READY GUARD: probe before any blocking decision. "Something
  // answered" is not "the tools can serve" (skylence-plugins#53), so the probe
  // also reads what the daemon says about itself; see probeDaemon.
  const probe = await probeDaemon();

  if (!probe.reachable) {
    process.stderr.write(
      `skyline daemon unreachable (${DAEMON_HOST}:${DAEMON_PORT} ≤${DAEMON_TIMEOUT}ms); allowing native tool\n`
    );
    process.exit(0);
  }

  if (probe.authStatus) {
    // Say only what the probe knows: whether a bearer went out, never its value.
    const why = probe.bearerSent
      ? "rejected the SKYLINE_DAEMON_TOKEN bearer from the hook environment"
      : probe.bearerWithheld
        ? "was sent no bearer (SKYLINE_DAEMON_TOKEN bearer withheld because the host is not loopback)"
        : "was sent no bearer (SKYLINE_DAEMON_TOKEN is not set or unusable in the hook environment, #50)";
    process.stderr.write(
      `skyline daemon answered ${probe.authStatus} on /mcp (${DAEMON_HOST}:${DAEMON_PORT}) and ${why}; allowing native tool\n`
    );
    process.exit(0);
  }

  if (probe.maintenanceLocked) {
    process.stderr.write(
      `skyline daemon reports maintenance_locked on /health (${DAEMON_HOST}:${DAEMON_PORT}); it refuses every tool call; allowing native tool\n`
    );
    process.exit(0);
  }

  if (probe.refusal) {
    process.stderr.write(
      `skyline daemon reports refusing_tools (${probe.refusal}) on /health (${DAEMON_HOST}:${DAEMON_PORT}); it refuses every tool call; allowing native tool\n`
    );
    process.exit(0);
  }

  // Exact substitute — ALWAYS present on deny (#706 / field #9).
  const substitute = mapNativeSubstitute(MODE, ti, toolName, root);
  const nativeLabel =
    MODE === "bash"
      ? `Bash \`${command.length > 80 ? command.slice(0, 77) + "..." : command}\``
      : MODE === "read"
        ? "Read"
        : MODE === "edit"
          ? String(toolName || "Edit/Write")
          : MODE === "grep"
            ? "Grep"
            : MODE === "glob"
              ? "Glob"
              : MODE;

  let outMsg = `Use ${substitute} instead of ${nativeLabel}.`;

  // Symbol search (#94): lead with calls that work from a name, but only when
  // the daemon itself says that it serves the language.
  const symbolSearch = MODE === "bash" ? await symbolSteer(command, cwd) : null;
  if (symbolSearch) outMsg = steerText(symbolSearch, nativeLabel);

  // ToolSearch menu: first denial of this agent context only (#87).
  const menuShown = menuAlreadyShown(input);
  outMsg += menuShown ? " (tool menu: see first refusal)" : " " + toolSearchLine(composer);

  // Field #11 plugin-side: long symbol-hunt / orient reminder only on first
  // occurrence. The marker burns only when a symbol-hunt denial actually
  // fires; any other denial leaves it untouched. Subsequent denials keep
  // substitute + menu or its pointer (never the dead one-liner).
  if ((MODE === "grep" || MODE === "bash") && isSymHunt && !symbolSearch) {
    if (isFirstReminder(input)) {
      const steer =
        huntLang === "php"
          ? " Symbol hunt? symbol_card(path, line, symbol) answers declaration + true callers + resolution in one call; definition / references also work. Text grep over-counts comments/strings."
          : " Symbol hunt? Prefer definition / references / implementation over text grep.";
      outMsg += steer;
    } else {
      outMsg += " (symbol-hunt reminder omitted; already shown this session)";
    }
  }

  // A subagent that reaches the tools gets one more sentence with its menu;
  // the main-session text stays byte-identical.
  if (reach.subagent && !menuShown) outMsg += " Subagents with all tools load these via ToolSearch the same way.";
  process.stderr.write(outMsg + "\n");
  process.exit(2);
}

main().catch(() => {
  // never let an error in hook wedge the agent
  process.exit(0);
});
