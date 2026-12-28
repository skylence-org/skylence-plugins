# skyway-grok

Grok port of the Skylence skyway workflow plugin.

Wires the skyway HTTP MCP daemon (port 3090) into Grok for workflow inspection, control, linting, cost estimation, and approval flows. Purely additive — no native tool shadowing (matches skyway-claude).

Sibling of `skyway-claude` (v1.1.4).

## What it ships

- `plugin.json` + `mcp_config.json` — `skyway` HTTP MCP server.
- `skills/operate/`, `skills/skyway-status/`, `skills/upgrade/`, `skills/update-plugin/`, `skills/uninstall/`
- `scripts/upgrade.sh`, `scripts/uninstall.sh`
- No enforcement hooks (additive product).

## Parity with skyway-claude

| Capability | Status |
|---|---|
| MCP wiring | present |
| operate skill | present |
| status skill | **ported** (as skill; Claude uses a command) |
| upgrade.sh (binary update + daemon restart) | **ported** |
| update-plugin skill | **ported** |

## Daemon token

A skyway daemon that asks for a token answers HTTP 401 (`SKY-AUTH-001`) until
Grok sends it. Grok cannot run a command for a header, so this plugin sends the
`SKYWAY_DAEMON_TOKEN` environment variable. Put this line in your shell profile,
then start Grok from a new shell:

```bash
export SKYWAY_DAEMON_TOKEN="$(skyway auth token show)"
```

After the token changes, open a new shell and restart Grok.

## Install

```bash
grok plugin marketplace add skylence-be/skylence-plugins
grok plugin marketplace update skylence-plugins
grok plugin install skyway-grok@skylence-be/skylence-plugins --trust
```

**Restart the Grok session** after install/update.
