---
description: Update Skyway, restart the daemon, and print plugin refresh steps.
---

Run the skyway upgrade script to update the binary to the latest release and restart the daemon:

```
skyline_run(["bash", "${CLAUDE_PLUGIN_ROOT}/scripts/upgrade.sh"])
```

After the script completes, show the user the plugin-update steps printed by the script and remind them to restart the session.

The script also checks that `skyway auth token show --headers-json` works, which the plugin needs to send the daemon token. If it printed a `WARNING` about that command, tell the user. Never run the command yourself without `>/dev/null`: its output is the token.
