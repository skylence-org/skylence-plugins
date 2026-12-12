---
name: skyline-uninstall
description: Uninstall/remove skyline. Removes MCP wiring, hooks, daemon autostart, installed plugins, helpers and the global package.
---

Remove skyline completely with plain CLI commands, in order, using your shell tool. A missing command or an already-removed daemon is success: keep going.

Removing skyline stops the daemon that serves this skill, so your MCP connection will drop partway. That is expected. Everything below runs in your shell and does not need the connection.

## 1. Binary side (while the skyline CLI still exists)

When `command -v skyline` finds it, run:

1. `skyline agent uninstall --target=all --yes` — removes MCP wiring, hooks and instructions from every agent.
2. `skyline daemon stop --port 7333`
3. `skyline daemon uninstall --port 7333` — removes the autostart service.
4. `skyline uninstall --bindir "$HOME/.local/bin"` — removes the binary, the `sky-hash` pointer, the suite CLIs, and user state.

## 2. Stale watchdogs

End leftover plugin watchdog processes before their plugin cache goes: `pgrep -f '/skyline-(claude|codex|grok|antigravity)/.*/monitors/'`, then `kill` each pid it prints.

## 3. Agent plugin

Run the row for each host whose CLI is installed:

| Host | Plugin removal |
| --- | --- |
| Claude Code | `claude plugin uninstall skyline-claude --scope user`, or `claude plugin uninstall skyline-claude` on older CLIs |
| Codex | `codex plugin remove skyline-codex@skylence-plugins`, or `codex plugin remove skyline-codex --marketplace skylence-plugins` |
| Antigravity | `agy plugin uninstall skyline-antigravity` |
| Grok | `grok plugin uninstall skyline-grok` |

## 4. Global package

Run each of these; only the manager that owns the package removes anything:

- `npm uninstall -g @skylence-ai/skyline`
- `pnpm remove -g @skylence-ai/skyline`
- `yarn global remove @skylence-ai/skyline`
- `bun remove -g @skylence-ai/skyline`

## 5. Dispatcher and state

- When `$HOME/.local/bin/sky` exists and `strings` on it matches `skyline|sky-hash|skylence`, delete it.
- Delete skyline's per-user state: `${XDG_CONFIG_HOME:-$HOME/.config}/skyline`, `${XDG_CACHE_HOME:-$HOME/.cache}/skyline`, `$HOME/Library/Application Support/skyline`, `$HOME/Library/Caches/skyline`. List each path first and delete only those.

## Verify and report facts, not assumptions

```bash
command -v skyline || true
command -v sky-hash || true
command -v sky || true
pgrep -lf 'skyline|sky-hash' || true
test ! -e "$HOME/Library/Application Support/skyline" && echo 'application support state absent' || echo 'application support state still exists'
test ! -f "$HOME/Library/LaunchAgents/ai.skylence.skyline.daemon.7333.plist" && echo 'launchd plist absent' || echo 'launchd plist still exists'
```

Report the lines these printed. Do not tell the user there are manual cleanup steps unless one of them still shows a concrete remaining artifact.
