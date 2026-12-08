/**
 * SubagentStart pointer (1.5.45).
 * A subagent never sees the main session's SessionStart primer or the skyline
 * server instructions, so one that CAN reach the skyline tools falls back to
 * native Read/Grep/Edit. Inject one short pointer into every subagent
 * (hookSpecificOutput.additionalContext, honored by Claude Code 2.1.339).
 * The enforce hook already lets restricted agents use native tools, so the
 * last sentence tells them that is fine. Fail-open on any error: exit 0, no output.
 */

const SUBAGENT_CONTEXT =
  "skyline MCP tools (mcp__plugin_skyline-claude_skyline__*) are the preferred file tools when you have them. " +
  "Load by name with ToolSearch: select:mcp__plugin_skyline-claude_skyline__read,mcp__plugin_skyline-claude_skyline__grep,mcp__plugin_skyline-claude_skyline__edit,mcp__plugin_skyline-claude_skyline__run. " +
  "Pass absolute paths on every call (the daemon does not share your working directory). " +
  "Read skyline://guide before your first edit-class call. " +
  "If ToolSearch cannot load them (restricted tool list), native tools are fine and the enforce hook allows them.";

let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => (buf += d));
process.stdin.on("end", () => {
  try {
    JSON.parse(buf || "{}");
  } catch (_e) {
    process.exit(0); // malformed => silent
  }
  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: {
        hookEventName: "SubagentStart",
        additionalContext: SUBAGENT_CONTEXT,
      },
    }) + "\n"
  );
  // No explicit exit after the write: natural exit flushes async pipe writes.
});
