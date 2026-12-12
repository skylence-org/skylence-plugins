---
name: skyline-upgrade
description: Update/upgrade skyline. Installs the latest binary, runs setup, restarts the daemon, refreshes the agent plugin.
---

Upgrade skyline with plain CLI commands, in order, using your shell tool. Run every step even when an earlier one fails, note each failure, and report all of them at the end.

## Before you start

The daemon that serves this skill restarts during the upgrade (step 3, and inside `skyline update --yes` on its GitHub update path). That can drop your current MCP connection or cut a command's output short. This is expected, not a failure. After a drop, confirm with `skyline --version` and `skyline daemon status`, then continue from the step you were on.

1. Run `skyline --version` and keep the version it prints: the "before" version.

## Binary, setup, daemon

2. Update the binary.
   - Run `skyline update --check`. When its output says the install is managed by npm, run `npm i -g @skylence-ai/skyline@latest`.
   - Otherwise run `skyline update --yes`.
   - A `skyline update` that prints "no upgrade applied" is a failed update, not "already current", even with exit code 0.
3. Run `skyline setup`. It refreshes the daemon service, the marketplace plugins and the agent wiring. An upgrade from an agent shell never triggers the binary's own auto-setup, so this step is what applies them.
4. Restart the daemon so it runs the new binary: `skyline daemon restart --port 7333`. When that fails, run `skyline daemon install --port 7333`.
5. Run `skyline --version` again: the "after" version. A run that prints no version number is a failed step, never "already current".

## Refresh the agent plugin

Run the row for the host you run in (skip the rest):

| Host | Plugin refresh |
| --- | --- |
| Claude Code | `claude plugin marketplace update skylence-plugins`, then `claude plugin update skyline-claude@skylence-plugins` |
| Codex | `codex plugin marketplace upgrade skylence-plugins` |
| Antigravity | `agy plugin install skyline-antigravity` (there is no upgrade verb; reinstalling refreshes the plugin from its source) |
| Grok | `grok plugin marketplace update skylence-plugins`, then `grok plugin update skyline-grok`; or reinstall with `grok plugin install skyline-grok@skylence-be/skylence-plugins --trust` |

## Report

Tell the user, from what you observed and not from what you expected:

- binary: `updated X -> Y`, `already current at X`, or `update failed: <step>; skyline is at X`;
- setup: ok, or failed with its exit code;
- daemon: restarted on port 7333, installed on port 7333 (restart failed), or failed;
- the host's plugin refresh result.

When any step failed, name it and never describe the upgrade as successful. Finish by telling the user to restart their agent session so it loads the updated plugin.
