// node:test: fixtures/loop-skill-report-contract.json pins lines of the loop
// skills' report contract. Those skills ship in this plugin (skills/<name>/
// SKILL.md), so every pinned line must occur verbatim, as a whole line, in the
// shipped copy. Without this a SKILL.md edit that moves the contract goes
// unnoticed by the hook tests that read the fixture.
// Run with: node --test plugins/skyline-claude/hooks/skill-fixture-pin.test.js

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const contract = JSON.parse(
  fs.readFileSync(path.join(__dirname, "fixtures", "loop-skill-report-contract.json"), "utf8")
);

test("the fixture pins at least one line for each loop skill", () => {
  assert.deepEqual(Object.keys(contract.skills).sort(), ["debug-loop-skill", "feature-loop-skill", "review-loop-skill"]);
});

for (const [skill, lines] of Object.entries(contract.skills)) {
  test(`${skill}: every fixture line occurs verbatim in the shipped SKILL.md`, () => {
    assert.ok(lines.length > 0, "no lines pinned");
    const body = fs.readFileSync(path.join(__dirname, "..", "skills", skill, "SKILL.md"), "utf8").split("\n");
    for (const l of lines) assert.ok(body.includes(l), `${skill}: line not in SKILL.md: ${l.slice(0, 70)}`);
  });
}
