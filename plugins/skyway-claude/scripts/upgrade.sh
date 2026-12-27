#!/usr/bin/env bash
set -e

# 1. Update the skyway binary itself to the latest GitHub release.
skyway update -y

# 2. Restart the daemon so it runs the freshly installed binary.
#    skyway is config-driven (daemon listens on 127.0.0.1:3090); no --port flag.
#    (`|| skyway serve &` would background the whole list and orphan a
#    foreground server; register the autostart service instead.)
if ! skyway daemon restart 2>/dev/null; then
  skyway service install
fi

echo ""
echo "skyway binary updated and daemon restarted."
echo ""
# 3. The plugin's headersHelper (.mcp.json) runs this command for the daemon
#    token. Its output is the token, so discard it.
if skyway auth token show --headers-json >/dev/null 2>&1; then
  echo "skyway auth token show --headers-json: ok (the plugin can send the daemon token)"
else
  echo "WARNING: \`skyway auth token show --headers-json\` failed, so the plugin sends no token." >&2
  echo "A daemon that asks for one will refuse the connection. To see why:" >&2
  echo "  skyway auth token show --headers-json >/dev/null" >&2
fi
echo ""
echo "To pull the latest plugins, run:"
echo "  claude plugin marketplace update skylence-plugins && claude plugin update skyway-claude"
echo ""
echo "Restart your agent session to load the updated plugin."
