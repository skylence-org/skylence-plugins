/**
 * SessionStart(compact) re-gate (steering audit gap 7).
 * Compaction evicts the guide text an agent already read; the summary keeps
 * facts, not conduct. Re-inject ONE short line so the next beat re-reads the
 * playbook instead of coasting on a summarized memory of it. When the hook
 * input carries a cwd, one more sentence names the sessions call that restores
 * the working state; the hook itself never contacts the daemon.
 * Wired with matcher "compact" in hooks.json so it only runs post-compaction;
 * the source check below keeps it silent if the harness ever routes other
 * sources here. Fail-open on any error: exit 0, no output.
 */

const REGATE_CONTEXT =
  "skyline: context was compacted; the guide's text did not survive summarization. " +
  "Re-read skyline://guide before the next edit-class call. Session recipe: " +
  "tree, then lore_recall (unscoped), then lsp_warm once " +
  "for PHP/Rust/Go work (gate on ready_semantic), then git status.";

// JSON.stringify keeps backslashes and quotes in the path a valid literal.
function sessionsSentence(cwd) {
  if (typeof cwd !== "string" || !cwd) return "";
  return (
    ` Before you continue, call sessions({cwd:${JSON.stringify(cwd)}}) ` +
    "to restore your working state (cwd base, recent jobs, files)."
  );
}

let buf = "";
let context = REGATE_CONTEXT;
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => (buf += d));
process.stdin.on("end", () => {
  try {
    const input = JSON.parse(buf || "{}");
    const source = input.source == null ? "" : String(input.source);
    if (source && source !== "compact") process.exit(0);
    context += sessionsSentence(input.cwd);
  } catch (_e) {
    process.exit(0); // malformed => silent
  }
  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: {
        hookEventName: "SessionStart",
        additionalContext: context,
      },
    }) + "\n"
  );
  // No explicit exit after the write: Windows pipe writes are async and
  // process.exit can truncate them (rE finding); natural exit flushes.
});
