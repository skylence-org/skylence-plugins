// node:test: every backticked `skyline <sub>...` command in the skyline-upgrade
// and skyline-uninstall skills must name a subcommand path that exists in the
// skyline CLI. fixtures/skyline-cli-tree.txt is a committed snapshot of that
// tree (scripts/gen-skyline-cli-tree.sh regenerates it). binary-skyline used to
// check this against its clap tree (install_tests
// lifecycle_skill_commands_resolve_in_the_clap_tree) until the skills moved
// here in binary-skyline #1278. Flags are not checked, only the subcommand path.
// The snapshot is a point-in-time copy of one release: nothing here notices the
// shipped CLI drifting from it, so regenerate it when the skills target a newer CLI.
// Run with: node --test plugins/skyline-claude/hooks/skill-cli-pin.test.js

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const SKILLS = ["skyline-upgrade", "skyline-uninstall"];
const skillText = (name) => fs.readFileSync(path.join(__dirname, "..", "skills", name, "SKILL.md"), "utf8");

// Snapshot lines: `<path>` or `<path>\targs` (the command takes positionals).
const entries = fs
  .readFileSync(path.join(__dirname, "fixtures", "skyline-cli-tree.txt"), "utf8")
  .split("\n")
  .filter((l) => l && !l.startsWith("#"))
  .map((l) => l.split("\t"));
const tree = entries.map(([p]) => p);
const treeSet = new Set(tree);
const takesArgs = new Set(entries.filter(([, m]) => m === "args").map(([p]) => p));
const isLeaf = (p) => !tree.some((q) => q.startsWith(p + " "));

// Shell commands named by a span of text: split on && || | ;, drop leading
// `env`, `command` and KEY=val words, keep segments that start with `skyline` plus an argument (a bare `skyline`
// is prose, e.g. the pattern `skyline|sky-hash`).
function skylineSegments(src) {
  const out = [];
  for (let seg of src.split(/&&|\|\||\||;/)) {
    const words = seg.trim().split(/\s+/);
    while (words.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0]) || words[0] === "env" || words[0] === "command")) words.shift();
    if (words[0] === "skyline" && words.length > 1) out.push(words.join(" "));
  }
  return out;
}

// Every `skyline ...` command in a SKILL.md: each line of a fenced block, and
// each inline `span` or ``span`` whose first segment is itself a skyline
// command. Prose spans that merely contain the word (`update failed: <step>;
// skyline is at X`) start with something else and are skipped.
function skylineCommands(text) {
  const out = [];
  const inline = [];
  let fenced = false;
  for (const line of text.split("\n")) {
    if (/^\s*```/.test(line)) { fenced = !fenced; continue; }
    if (fenced) out.push(...skylineSegments(line));
    else for (const m of line.matchAll(/(``?)(.+?)\1(?!`)/g)) inline.push(m[2].trim());
  }
  for (const span of inline) if (skylineSegments(span.split(/&&|\|\||\||;/)[0]).length) out.push(...skylineSegments(span));
  return [...new Set(out)].sort();
}

// Leading bare words of a command, up to the first flag, quote or variable.
function leadingWords(cmd) {
  const words = [];
  for (const w of cmd.split(/\s+/).slice(1)) {
    if (!/^[a-z][a-z-]*$/.test(w)) break;
    words.push(w);
  }
  return words;
}

// Longest prefix of `words` that is a subcommand path. Words left over are
// positional arguments, which only a command marked `args` takes.
function resolve(words) {
  for (let n = words.length; n > 0; n--) {
    const p = words.slice(0, n).join(" ");
    if (!treeSet.has(p)) continue;
    return n === words.length || (isLeaf(p) && takesArgs.has(p)) ? p : null;
  }
  return null;
}

// What each skill names today. A skill that gains or loses a step fails here
// and the list is updated with it (binary-skyline pinned the same set).
const EXPECTED = {
  "skyline-upgrade": [
    "skyline --version",
    "skyline daemon install --port 7333",
    "skyline daemon restart --port 7333",
    "skyline daemon status",
    "skyline setup",
    "skyline update",
    "skyline update --check",
    "skyline update --yes",
  ],
  "skyline-uninstall": [
    "skyline agent uninstall --target=all --yes",
    "skyline daemon stop --port 7333",
    "skyline daemon uninstall --port 7333",
    'skyline uninstall --bindir "$HOME/.local/bin"',
  ],
};

test("the snapshot looks like a CLI tree", () => {
  for (const p of ["setup", "update", "daemon install", "daemon restart", "daemon status", "daemon stop", "daemon uninstall", "agent uninstall", "uninstall"]) {
    assert.ok(treeSet.has(p), `snapshot lacks ${p}`);
  }
  assert.ok(takesArgs.has("read") && !takesArgs.has("setup"), "args marker missing from snapshot");
});

test("resolve(): unknown words, extra words after a leaf and misordered paths do not resolve", () => {
  assert.equal(resolve(["daemon", "install"]), "daemon install");
  assert.equal(resolve(["read", "file"]), "read");
  assert.equal(resolve(["daemon", "frobnicate"]), null);
  assert.equal(resolve(["frobnicate"]), null);
  assert.equal(resolve(["setup", "bogus"]), null);
  assert.equal(resolve(["daemon", "status", "bogus"]), null);
  assert.equal(resolve(["uninstall", "daemon"]), null);
});

test("skylineCommands: env prefixes, chains, double backticks and fences; not prose", () => {
  const t = [
    "a `skyline setup` b `skyline` c `npm i -g x` `skyline|sky-hash`",
    "`FOO=1 skyline one` `env X=1 skyline two` `command skyline three`",
    "`skyline four --x && skyline five || skyline six; skyline seven | cat`",
    "``skyline eight``",
    "`updated X -> Y`, `update failed: <step>; skyline is at X`",
    "```bash",
    "skyline fenced one",
    "command -v skyline || true",
    "pgrep -lf 'skyline|sky-hash' || true",
    "x=$(skyline fenced two)",
    "```",
    "d `skyline update --yes`",
  ].join("\n");
  assert.deepEqual(skylineCommands(t), [
    "skyline eight",
    "skyline fenced one",
    "skyline five",
    "skyline four --x",
    "skyline one",
    "skyline setup",
    "skyline seven",
    "skyline six",
    "skyline three",
    "skyline two",
    "skyline update --yes",
  ]);
});

for (const name of SKILLS) {
  test(`${name}: the skyline commands it names are exactly the pinned set`, () => {
    assert.deepEqual(skylineCommands(skillText(name)), [...EXPECTED[name]].sort());
  });

  test(`${name}: every skyline command resolves in the CLI snapshot`, () => {
    for (const cmd of skylineCommands(skillText(name))) {
      const words = leadingWords(cmd);
      if (words.length === 0) continue; // root flag such as `skyline --version`
      assert.ok(resolve(words), `${name}: \`${cmd}\` is not a subcommand path in fixtures/skyline-cli-tree.txt`);
    }
  });
}

// Ported from binary-skyline install_tests
// uninstall_skill_pgrep_line_is_pinned_and_its_pattern_matches_watchdogs_issue_1155.
test("skyline-uninstall: the watchdog pgrep line is pinned and its pattern matches the watchdogs (#1155)", () => {
  const lines = skillText("skyline-uninstall").split("\n");
  const line = lines.find((l) => l.startsWith("End leftover plugin watchdog processes"));
  assert.equal(
    line,
    "End leftover plugin watchdog processes before their plugin cache goes: `pgrep -f '/skyline-(claude|codex|grok|antigravity)/.*/monitors/'`, then `kill` each pid it prints."
  );
  assert.equal(lines.find((l) => l.startsWith("pgrep -lf")), "pgrep -lf 'skyline|sky-hash' || true");
  // The pattern under test is the one the skill text carries, not a copy.
  const m = line.match(/`pgrep -f '([^']*)'`/);
  assert.ok(m, "quoted pgrep pattern");
  const re = new RegExp(m[1]);
  for (const host of ["claude", "codex", "grok", "antigravity"]) {
    const p = `/h/.cache/plugins/skyline-${host}/1.5.41/monitors/daemon-watchdog.sh`;
    assert.ok(re.test(p), p);
  }
  for (const other of ["/h/.cache/plugins/skyline-claude/1.5.41/hooks/skyline-enforce.js", "/h/.cache/plugins/skyline-other/1.5.41/monitors/x.sh"]) {
    assert.ok(!re.test(other), other);
  }
});
