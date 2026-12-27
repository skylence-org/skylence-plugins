// Every ${VAR} in a plugin's .mcp.json needs a default (#77). Without one, a
// machine that never set the variable gets a config error or a warning, and
// the server receives the literal text.
//
// Run: node --test tests/mcp-env-defaults.test.js
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");

const PLUGINS_DIR = path.resolve(__dirname, "..", "plugins");

const configs = fs
  .readdirSync(PLUGINS_DIR)
  .map((dir) => path.join(dir, ".mcp.json"))
  .filter((file) => fs.existsSync(path.join(PLUGINS_DIR, file)));

test("every ${VAR} in plugins/*/.mcp.json has a default", () => {
  assert.ok(configs.length > 0, "no .mcp.json found, this test checks nothing");
  for (const file of configs) {
    const text = fs.readFileSync(path.join(PLUGINS_DIR, file), "utf8");
    for (const [ref, body] of text.matchAll(/\$\{([^}]*)\}/g)) {
      assert.ok(body.includes(":-"), `${file}: ${ref} has no default, write \${${body}:-}`);
    }
  }
});

test("skyline-claude still sends the daemon token when it is set", () => {
  const file = path.join(PLUGINS_DIR, "skyline-claude", ".mcp.json");
  const { skyline } = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.strictEqual(skyline.headers.Authorization, "Bearer ${SKYLINE_DAEMON_TOKEN:-}");
});
