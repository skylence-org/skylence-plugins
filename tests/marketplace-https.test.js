// Plugin sources in the Claude marketplace must clone without SSH keys (#76).
// Claude Code expands the owner/repo shorthand to git@github.com:..., so a
// machine without a GitHub key or host key cannot install the plugin.
//
// Run: node --test tests/marketplace-https.test.js
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");

const MARKETPLACE = path.resolve(__dirname, "..", ".claude-plugin", "marketplace.json");

test("every remote plugin source is an https:// URL", () => {
  const { plugins } = JSON.parse(fs.readFileSync(MARKETPLACE, "utf8"));
  // A string source is a path inside this repo; an object source is fetched.
  const remote = plugins.filter((p) => typeof p.source !== "string");
  assert.ok(remote.length > 0, "no remote plugin source found, this test checks nothing");
  for (const { name, source } of remote) {
    assert.match(String(source.url), /^https:\/\//, `${name} source url`);
  }
});
