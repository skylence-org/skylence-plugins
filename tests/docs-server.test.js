// Every plugin that wires a daemon also adds the public docs server, all with
// the same URL: Claude Code connects once per URL.
//
// Run: node --test tests/docs-server.test.js
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");

const PLUGINS_DIR = path.resolve(__dirname, "..", "plugins");

const configs = fs
  .readdirSync(PLUGINS_DIR)
  .flatMap((dir) => [path.join(dir, ".mcp.json"), path.join(dir, "mcp_config.json")])
  .filter((file) => fs.existsSync(path.join(PLUGINS_DIR, file)));

test("every plugin with an MCP config has the docs server", () => {
  assert.ok(configs.length > 0, "no MCP config found, this test checks nothing");
  for (const file of configs) {
    const doc = JSON.parse(fs.readFileSync(path.join(PLUGINS_DIR, file), "utf8"));
    const { skylence } = doc.mcpServers ?? doc;
    assert.deepStrictEqual(skylence, { type: "http", url: "https://mcp.skylence.be/mcp" }, file);
  }
});
