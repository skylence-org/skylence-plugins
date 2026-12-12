// node:test: every backticked `skyline <sub>...` command in the skyline-upgrade
// and skyline-uninstall skills must name a subcommand path that exists in the
// skyline CLI. fixtures/skyline-cli-tree.txt is a committed snapshot of that
// tree (scripts/gen-skyline-cli-tree.sh regenerates it). binary-skyline used to
// check this against its clap tree (install_tests
// lifecycle_skill_commands_resolve_in_the_clap_tree) until the skills moved
// here in binary-skyline #1278. Flags are not checked, only the subcommand path.
// Run with: node --test plugins/skyline-claude/hooks/skill-cli-pin.test.js

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const SKILLS = ["skyline-upgrade", "skyline-uninstall"];
const skillText = (name) => fs.readFileSync(path.join(__dirname, "..", "skills", name, "SKILL.md"), "utf8");

const tree = fs
  .readFileSync(path.join(__dirname, "fixtures", "skyline-cli-tree.txt"), "utf8")
  .split("\n")
  .filter((l) => l && !l.startsWith("#"));
const treeSet = new Set(tree);
const isLeaf = (p) => !tree.some((q) => q.startsWith(p + " "));

// Inline `skyline ...` spans outside fenced blocks. Fences are removed first:
// their backtick runs would otherwise flip the inline-span parity.
function backtickedSkylineCommands(text) {
  const noFences = text.replace(/^```[\s\S]*?^```$/gm, "");
  return noFences
    .split("`")
    .filter((_, i) => i % 2 === 1)
    .filter((span) => span.startsWith("skyline "));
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
// positional arguments, which only a leaf command takes.
function resolve(words) {
  for (let n = words.length; n > 0; n--) {
    const p = words.slice(0, n).join(" ");
    if (treeSet.has(p)) return n === words.length || isLeaf(p) ? p : null;
  }
  return null;
}

test("the snapshot looks like a CLI tree", () => {
  for (const p of ["setup", "update", "daemon install", "daemon restart", "daemon status", "daemon stop", "daemon uninstall", "agent uninstall", "uninstall"]) {
    assert.ok(treeSet.has(p), `snapshot lacks ${p}`);
  }
});

test("resolve(): unknown or misplaced words do not resolve", () => {
  assert.equal(resolve(["daemon", "install"]), "daemon install");
  assert.equal(resolve(["update", "now"]), "update");
  assert.equal(resolve(["daemon", "frobnicate"]), null);
  assert.equal(resolve(["frobnicate"]), null);
});

test("backtickedSkylineCommands ignores fences and non-skyline spans", () => {
  const t = "a `skyline setup` b `skyline` c `npm i -g x`\n```bash\nskyline fenced\n```\nd `skyline update --yes`";
  assert.deepEqual(backtickedSkylineCommands(t), ["skyline setup", "skyline update --yes"]);
});

for (const name of SKILLS) {
  test(`${name}: every backticked skyline command resolves in the CLI snapshot`, () => {
    const cmds = backtickedSkylineCommands(skillText(name));
    assert.ok(cmds.length >= 3, `${name}: found only ${cmds.length} skyline commands; extractor broken?`);
    for (const cmd of cmds) {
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
