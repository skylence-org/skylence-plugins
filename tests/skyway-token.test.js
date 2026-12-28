// The skyway plugin for Claude Code sends the daemon token, and keeps working
// with a skyway that has none to give: Claude Code connects without the header
// when the headersHelper command fails or is not on PATH.
//
// Run: node --test tests/skyway-token.test.js
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const PLUGIN = path.resolve(__dirname, "..", "plugins", "skyway-claude");

test("skyway-claude asks the skyway CLI for the Authorization header", () => {
  const { skyway } = JSON.parse(fs.readFileSync(path.join(PLUGIN, ".mcp.json"), "utf8"));
  assert.strictEqual(skyway.headersHelper, "skyway auth token show --headers-json");
  assert.strictEqual(skyway.url, "http://127.0.0.1:3090/mcp");
  // A static header would be sent to a skyway that has no token to give.
  assert.strictEqual(skyway.headers, undefined);
});

function server(plugin, file) {
  const doc = JSON.parse(fs.readFileSync(path.join(PLUGIN, "..", plugin, file), "utf8"));
  return doc.mcpServers.skyway;
}

// Codex fails the request when its helper exits non-zero, so the command must
// end well without a header. `echo {}` needs no quotes in sh and in cmd.exe.
test("skyway-codex asks the skyway CLI and never fails for lack of a token", () => {
  const skyway = server("skyway-codex", ".mcp.json");
  assert.strictEqual(
    skyway.http_headers_helper,
    "skyway auth token show --headers-json || echo {}"
  );
  assert.strictEqual(skyway.http_headers, undefined);
});

// Grok has no helper command, only ${VAR} in a header. The default keeps an
// unset variable from reaching the daemon as literal text.
test("skyway-grok sends SKYWAY_DAEMON_TOKEN when it is set", () => {
  const skyway = server("skyway-grok", "mcp_config.json");
  assert.strictEqual(skyway.headers.Authorization, "Bearer ${SKYWAY_DAEMON_TOKEN:-}");
});

// upgrade.sh against a stub skyway, so nothing is updated or restarted.
function upgrade(tokenShow) {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), "skyway-stub-"));
  fs.writeFileSync(
    path.join(bin, "skyway"),
    `#!/bin/sh\nif [ "$*" = "auth token show --headers-json" ]; then ${tokenShow}; fi\n`,
    { mode: 0o755 }
  );
  const run = spawnSync("bash", [path.join(PLUGIN, "scripts", "upgrade.sh")], {
    env: { PATH: `${bin}:/usr/bin:/bin` },
    encoding: "utf8",
  });
  fs.rmSync(bin, { recursive: true });
  return { status: run.status, output: run.stdout + run.stderr };
}

const posixOnly = { skip: process.platform === "win32" };

test("upgrade.sh confirms the token command without printing the token", posixOnly, () => {
  const { status, output } = upgrade(`echo '{"Authorization":"Bearer s3cret"}'; echo s3cret >&2`);
  assert.strictEqual(status, 0, output);
  assert.match(output, /auth token show --headers-json: ok/);
  assert.doesNotMatch(output, /s3cret/);
});

test("upgrade.sh says when the token command does not work", posixOnly, () => {
  const { status, output } = upgrade("exit 1");
  assert.strictEqual(status, 0, output);
  assert.match(output, /WARNING: `skyway auth token show --headers-json` failed/);
  assert.match(output, /claude plugin update skyway-claude/);
});
