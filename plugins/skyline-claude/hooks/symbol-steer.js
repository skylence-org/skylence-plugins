/**
 * symbol-steer.js: finds the first code search for identifiers in a refused
 * Bash line and asks the running daemon whether it serves that language
 * (skylence-plugins#94). skyline-enforce.js turns the answer into a refusal that
 * leads with symbols / references. Anything doubtful returns null or false: the
 * refusal then keeps its usual text.
 */

const fs = require("fs");
const http = require("http");
const path = require("path");

const { targetsNonCode } = require("./steering-detect");

// --- the search ------------------------------------------------------------

const GREPS = new Set(["grep", "egrep", "fgrep", "rg"]);
// Flags whose value is the rest of a short cluster or the next token.
const VALUE_LETTERS = { grep: "efmABCdD", rg: "efmABCgtTjMrEd", git: "efmABC" };
const VALUE_LONG =
  /^--(regexp|file|max-count|(after-|before-)?context|include|exclude(-dir|-from)?|i?glob|type(-not|-add|-clear)?|threads|max-(columns|depth|filesize)|replace|encoding|sortr?|engine|pre(-glob)?|ignore-file|label|devices|directories)$/;

/** {patterns, filters, types, paths, word, dialect} or null when it is no search over files. */
function parseSearch(prog, args) {
  const kind = prog === "rg" || prog === "git" ? prog : "grep";
  const s = { patterns: [], filters: [], types: [], paths: [], word: false };
  s.dialect = { rg: "extended", egrep: "extended", fgrep: "fixed" }[prog] || "basic";
  let recursive = kind !== "grep";
  let onlyWords = false;
  const words = [];
  for (let i = 0; i < args.length; i++) {
    const t = args[i];
    if (onlyWords || !t.startsWith("-") || t === "-") {
      // Quotes are gone here, so a leading ">" is a redirect only once the
      // pattern is known.
      if (/^(\d*|&)>/.test(t) && (words.length || s.patterns.length)) {
        if (/^(\d*|&)>>?$/.test(t)) i++;
      } else if (/^\d*</.test(t)) return null;
      else words.push(t);
      continue;
    }
    if (t === "--") {
      onlyWords = true;
      continue;
    }
    const flags = [];
    if (t.startsWith("--")) {
      const eq = t.indexOf("=");
      const name = eq === -1 ? t : t.slice(0, eq);
      const takesNext = VALUE_LONG.test(name) || (kind === "rg" && /^--colors?$/.test(name));
      flags.push([name, eq !== -1 ? t.slice(eq + 1) : takesNext ? args[++i] : ""]);
    } else {
      for (let j = 1; j < t.length; j++) {
        const takesValue = VALUE_LETTERS[kind].includes(t[j]);
        flags.push(["-" + t[j], takesValue ? t.slice(j + 1) || args[++i] : ""]);
        if (takesValue) break;
      }
    }
    for (const [name, value] of flags) {
      if (value === undefined) return null;
      if (/^(-v|--invert-match|-f|--file|--files|--type-list|--files-without-match)$/.test(name)) return null;
      if (name === "-L" && kind !== "rg") return null; // files without a match
      // Encoding and replacement; whoever writes them often means grep -E / -r.
      if (/^-[Er]$/.test(name) && kind === "rg") return null;
      if (/^(-e|--regexp)$/.test(name)) s.patterns.push(value);
      else if (/^(-g|--i?glob|--include)$/.test(name)) s.filters.push(value);
      else if (/^(-t|--type)$/.test(name)) s.types.push(value);
      else if (/^(-w|--word-regexp)$/.test(name)) s.word = true;
      else if (/^(-F|--fixed-strings)$/.test(name)) s.dialect = "fixed";
      else if (kind !== "rg" && /^(-[EP]|--(extended|perl)-regexp)$/.test(name)) s.dialect = "extended";
      else if (/^(-[rR]|--(dereference-)?recursive)$/.test(name)) recursive = true;
    }
  }
  if (!s.patterns.length) {
    if (!words.length) return null;
    s.patterns.push(words.shift());
  }
  if (!words.length && !recursive) return null; // reads stdin
  s.paths = words.length ? words : ["."];
  return s;
}

// --- the identifiers -------------------------------------------------------

const DECLARATION =
  /^(?:function|func|fn|def|class|interface|trait|struct|impl|type|enum|module|namespace|method)(?:\\s[*+]?| [*+]?)+/;
// Work markers are searched as text, with -w or without.
const COMMENT_MARKER = /^(TODO|FIXME|XXX|HACK|NOTE)$/;

/** The one identifier an alternative stands for, or null. */
function identifierOf(alternative, word) {
  let s = alternative;
  const strip = (re) => {
    const before = s;
    s = s.replace(re, "");
    return s !== before;
  };
  strip(/^\^(?:\\s[*+]?| [*+]?)*/);
  strip(/\$$/);
  // Any of these marks a plain word as code; without one it has to look like it.
  const marks = [
    word,
    strip(/^\\[b<]/),
    strip(DECLARATION),
    strip(/(?:\\s[*+]?| [*+]?)*\\?\($/),
    strip(/\\[b>]$/),
  ];
  if (!/^[A-Za-z_]\w{2,}$/.test(s) || COMMENT_MARKER.test(s)) return null;
  const looksLikeCode = /[A-Za-z0-9]_[A-Za-z0-9]|[a-z0-9][A-Z]|[A-Z]{2}[a-z]{2}/.test(s);
  return looksLikeCode || marks.some(Boolean) ? s : null;
}

/** {names, pattern} (pattern in the regex dialect of skyline grep), or null. */
function identifiersOf({ patterns, dialect, word }) {
  // An alternation inside a group leaves a parenthesis in some part, and that
  // part is no identifier.
  const parts = patterns.flatMap((p) =>
    dialect === "fixed" ? [p] : p.split(dialect === "basic" ? "\\|" : "|")
  );
  const names = parts.map((p) => identifierOf(p, word));
  if (names.includes(null)) return null;
  return {
    names: [...new Set(names)],
    pattern: parts.map((p) => p.replace(/(^|[^\\])\($/, "$1\\(")).join("|"),
  };
}

// --- the language and one file of it ---------------------------------------

const MANIFESTS = [
  ["Cargo.toml", ["rs"]],
  ["go.mod", ["go"]],
  ["composer.json", ["php"]],
  ["package.json", ["ts", "tsx", "js", "jsx", "mjs", "cjs"]],
  ["pyproject.toml", ["py"]],
];
// rg / grep type names that are not the extension itself.
const TYPE_EXTENSIONS = {
  rust: ["rs"],
  python: ["py"],
  ts: ["ts", "tsx"],
  typescript: ["ts", "tsx"],
  js: ["js", "jsx", "mjs", "cjs"],
  ruby: ["rb"],
  kotlin: ["kt"],
  csharp: ["cs"],
  markdown: ["md"],
};
const SKIPPED_DIRS = new Set(["vendor", "node_modules", "target"]);
const WALK_MAX_ENTRIES = 2000;

const extensionOf = (file) => path.extname(file).slice(1);

function filterExtensions({ filters, types }) {
  const fromGlobs = filters
    .filter((g) => !g.startsWith("!"))
    .flatMap((g) => {
      const m = /\.(?:\{([^{}]+)\}|(\w+))$/.exec(g);
      return m ? (m[1] || m[2]).split(",") : [];
    });
  return fromGlobs.concat(types.flatMap((t) => TYPE_EXTENSIONS[t] || [t]));
}

/** Extensions of the nearest manifest at or above dir, up to the repo root. */
function manifestExtensions(dir) {
  for (let d = dir; ; d = path.dirname(d)) {
    const hit = MANIFESTS.find(([name]) => fs.existsSync(path.join(d, name)));
    if (hit) return hit[1];
    if (d === path.dirname(d) || fs.existsSync(path.join(d, ".git"))) return [];
  }
}

function findFile(dir, extensions) {
  const queue = [dir];
  let seen = 0;
  while (queue.length) {
    const d = queue.shift();
    for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
      if (++seen > WALK_MAX_ENTRIES) return null;
      if (entry.isFile() && extensions.includes(extensionOf(entry.name))) return path.join(d, entry.name);
      if (entry.isDirectory() && !entry.name.startsWith(".") && !SKIPPED_DIRS.has(entry.name)) {
        queue.push(path.join(d, entry.name));
      }
    }
  }
  return null;
}

/** An existing file of the searched language, or null. */
function sampleFile(search, target) {
  const isFile = fs.statSync(target).isFile();
  let extensions = isFile ? [extensionOf(target)] : filterExtensions(search);
  if (!extensions.length) extensions = manifestExtensions(target);
  extensions = extensions.filter((e) => e && !targetsNonCode("." + e));
  if (!extensions.length) return null;
  return isFile ? target : findFile(target, extensions);
}

// --- the line --------------------------------------------------------------

/** The arguments of git's grep subcommand and its directory, or null. */
function gitGrep(args, dir) {
  let i = 0;
  for (; i < args.length && args[i].startsWith("-"); i++) {
    if (args[i] === "-C") dir = resolveFrom(dir, args[++i]);
    else if (args[i] === "-c") i++;
  }
  return args[i] === "grep" ? { args: args.slice(i + 1), dir } : null;
}

/** target resolved against dir; null when either is unknown. */
function resolveFrom(dir, target) {
  if (!target) return null;
  return path.isAbsolute(target) ? path.resolve(target) : dir && path.resolve(dir, target);
}

function changeDir(dir, args) {
  const to = resolveFrom(dir, args.find((a) => !a.startsWith("-")));
  return to && fs.existsSync(to) ? to : null;
}

function steerFor({ prog, args, fed, scope }) {
  if (fed) return null;
  let dir = scope.dir;
  if (prog === "git") {
    const sub = gitGrep(args, dir);
    if (!sub) return null;
    ({ args, dir } = sub);
  } else if (!GREPS.has(prog)) return null;
  const search = parseSearch(prog, args);
  const ids = search && identifiersOf(search);
  if (!ids) return null;
  const targets = search.paths.map((p) => resolveFrom(dir, p));
  if (!targets.every((t) => t && fs.existsSync(t))) return null;
  const file = sampleFile(search, targets[0]);
  if (!file) return null;
  // Several paths: the text search covers their common directory.
  let where = targets[0];
  while (!targets.every((t) => t === where || t.startsWith(path.join(where, path.sep)))) where = path.dirname(where);
  return { file, names: ids.names, pattern: ids.pattern, path: where };
}

/**
 * programs: stagePrograms() of skyline-enforce.js, whose scope.dir starts as the
 * session cwd. Returns {file, names, pattern, path, rest} for the first stage
 * that searches files for identifiers, or null. rest: the line runs something
 * besides cd and that search.
 */
function findSymbolSearch(programs) {
  let steer = null;
  let rest = false;
  for (const p of programs) {
    if (p.prog === "cd") {
      p.scope.dir = changeDir(p.scope.dir, p.args);
      continue;
    }
    // A cd this walk cannot follow, such as "(cd x" or "if cd x".
    if ([p.prog, ...p.args].some((t) => /^[({]*(cd|pushd|popd)$/.test(t))) p.scope.dir = null;
    const found = steer ? null : steerFor(p);
    if (found) steer = found;
    else rest = true;
  }
  return steer && { ...steer, rest };
}

// --- the daemon ------------------------------------------------------------

const ASK_TIMEOUT = 400; // everything, closing the session included
const CLOSE_RESERVE = 80; // the part kept for closing the session
const ANSWER_MAX_BYTES = 65536;
const PROTOCOL = "2025-06-18";

/** One request to /mcp; resolves {status, headers, text}, rejects at `until`. */
function send({ host, port, bearer }, method, message, session, until) {
  return new Promise((resolve, reject) => {
    const headers = { accept: "application/json, text/event-stream" };
    if (message) headers["content-type"] = "application/json";
    if (bearer) headers.authorization = `Bearer ${bearer}`;
    if (session) {
      headers["mcp-session-id"] = session;
      headers["mcp-protocol-version"] = PROTOCOL;
    }
    // agent: false for the reason probeDaemon gives: never through a proxy.
    const req = http.request({ host, port, path: "/mcp", method, headers, agent: false }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => {
        text += chunk;
        if (text.length > ANSWER_MAX_BYTES) req.destroy(new Error("answer too large"));
      });
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, text }));
      res.on("error", reject);
    });
    const timer = setTimeout(() => req.destroy(new Error("deadline")), Math.max(0, until - Date.now()));
    req.on("error", reject);
    req.on("close", () => {
      clearTimeout(timer);
      reject(new Error("closed")); // no-op after an answer
    });
    req.end(message && JSON.stringify({ jsonrpc: "2.0", ...message }));
  });
}

/** True when an lsp_info answer (JSON or an SSE body) names a language server. */
function namesServer(text) {
  for (const line of text.split(/\r?\n/)) {
    let message;
    try {
      message = JSON.parse(line.replace(/^data:/, ""));
    } catch {
      continue;
    }
    if (!message || message.id !== 2) continue;
    const result = message.result;
    if (!result || result.isError || !Array.isArray(result.content)) return false;
    const m = /^server:[ \t]*(\S+)/m.exec(result.content.map((c) => (c && c.text) || "").join("\n"));
    return !!m && !/^(none|null|unknown|-)$/i.test(m[1]);
  }
  return false;
}

/**
 * Asks the daemon (lsp_info) whether it has a language server for file. Only a
 * positive answer within ASK_TIMEOUT is true. daemon: {host, port, bearer}; the
 * caller decides whether that host may see a bearer.
 */
async function daemonServes(file, daemon) {
  const end = Date.now() + ASK_TIMEOUT;
  let session;
  try {
    const clientInfo = { name: "skyline-enforce", version: "1" };
    const params = { protocolVersion: PROTOCOL, capabilities: {}, clientInfo };
    const init = await send(daemon, "POST", { id: 1, method: "initialize", params }, null, end - CLOSE_RESERVE);
    session = init.headers["mcp-session-id"];
    if (init.status !== 200 || !session) return false;
    const call = { id: 2, method: "tools/call", params: { name: "lsp_info", arguments: { path: file } } };
    const answer = await send(daemon, "POST", call, session, end - CLOSE_RESERVE);
    return answer.status === 200 && namesServer(answer.text);
  } catch {
    return false;
  } finally {
    if (session) await send(daemon, "DELETE", null, session, end).catch(() => {});
  }
}

module.exports = { findSymbolSearch, daemonServes };
