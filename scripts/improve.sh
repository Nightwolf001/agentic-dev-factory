#!/usr/bin/env bash
# Weekly self-improvement pass. Safe to run by hand. Exit 75 when another pass or improvement scan is running.
set -uo pipefail
DIR="$(cd "$(dirname "$0")/.." && pwd)"
# refuse an unknown argument before anything is read or created; --dry-run sets DF_DRY_RUN=1
. "$DIR/scripts/pass-args.sh"; df_pass_args improve.sh "--dry-run" -- "$@"
. "$DIR/scripts/runtime.sh"
REPO="$(df_repo)"; [ -n "$REPO" ] || { echo "dev-factory: run this from inside a git repository (or set DF_REPO)" >&2; exit 1; }
# A job rendered before every repository had its own folder names the machine folder in DF_STATE_DIR: that pin would put this
# repository's pass lock back in the one folder all repositories share, so it is dropped and the repository's own folder used.
if [ "${DF_STATE_DIR:-}" = "$HOME/.dev-factory" ] && [ -n "$(df_main_repo)" ]; then unset DF_STATE_DIR; fi
STATE="$(df_state_dir)"; LOG="$(df_log_file improve)"
mkdir -p "$STATE" "$(dirname "$LOG")"
# every repository has a state folder of its own, so a pass here never waits on a pass in another repository; the session and every
# script it starts read the same folder
df_ensure_state_dir "$STATE"; export DF_STATE_DIR="$STATE"
df_load_env
# the pause switch (dev-factory scheduler off): scheduled passes stop here, manual runs go on; a dry run is a person's request, so it ignores the switch
if [ "$DF_DRY_RUN" = 0 ] && [ "${DF_SCHEDULED:-}" = 1 ] && df_job_paused "$REPO" improve; then
  mkdir -p "$(dirname "$LOG")"; echo "$(date -u +%FT%TZ) paused (dev-factory scheduler on resumes)" >> "$LOG"; exit 0
fi
export DF_ACTIVE=1
export DF_OWNER_PID=$$

# share the single-flight lock with the tick: both create worktrees and talk to the task source
. "$DIR/scripts/lock.sh"
df_lock_acquire "$STATE" "$LOG" improve; rc=$?
if [ "$rc" != 0 ]; then
  [ "$DF_DRY_RUN" = 1 ] && echo "improve: dry run skipped: another pass holds the lock (log: $LOG)" >&2
  exit $rc
fi
# the usage refresher and the ledger watcher (started below) end with the scan, whatever way it ends
trap 'df_usage_stop; df_lock_release "$STATE"' EXIT

# the old pointer only; agent bindings stay, since interactive sessions share this folder (a binding expires on its own)
rm -f "$STATE/active-run.json"
cd "$REPO" || exit 1
# the QA account values never reach the session (scripts/runtime.sh)
df_strip_account_env
STARTED="$(date -u +%FT%TZ)"
echo "$STARTED improve start" >> "$LOG"
bash "$DIR/scripts/doctor.sh" --ci >> "$LOG" 2>&1 || {
  echo "$(date -u +%FT%TZ) preflight failed" >> "$LOG"
  [ "$DF_DRY_RUN" = 1 ] && echo "improve: dry run stopped: the doctor failed (log: $LOG)" >&2
  exit 1
}
# the model and effort the scan runs with (the improver's keys), checked: an invalid value stops the scan before any session
# stdout is the JSON pair; stderr goes to the log, and its last line is the reason when the value is refused
agent_err="$STATE/agent-improve-scan.err"
if ! scan="$(node "$DIR/scripts/config.mjs" agent improve-scan 2> "$agent_err")"; then
  cat "$agent_err" >> "$LOG" 2>/dev/null
  why="$(tail -n 1 "$agent_err" 2>/dev/null)"; why="${why#config: }"; rm -f "$agent_err"
  echo "$(date -u +%FT%TZ) refused to start: $why" >> "$LOG"
  [ "$DF_DRY_RUN" = 1 ] && echo "improve: dry run stopped: $why (log: $LOG)" >&2
  exit 1
fi
cat "$agent_err" >> "$LOG" 2>/dev/null; rm -f "$agent_err"
MODEL="$(node -e 'const p = JSON.parse(process.argv[1]); process.stdout.write(String(p.model ?? ""))' "$scan" 2>> "$LOG")"
EFFORT="$(node -e 'const p = JSON.parse(process.argv[1]); process.stdout.write(String(p.effort ?? ""))' "$scan" 2>> "$LOG")"
if [ -z "$MODEL" ] || [ -z "$EFFORT" ]; then
  why="no model or effort for improve-scan (config.mjs agent improve-scan printed: $scan)"
  echo "$(date -u +%FT%TZ) refused to start: $why" >> "$LOG"
  [ "$DF_DRY_RUN" = 1 ] && echo "improve: dry run stopped: $why (log: $LOG)" >&2
  exit 1
fi
# a dry run changes nothing, so it does not fetch
[ "$DF_DRY_RUN" = 1 ] || git fetch origin "$(node "$DIR/scripts/worktree.mjs" default-branch)" --quiet >> "$LOG" 2>&1 || true

# the worktree folder must exist before the settings name it, or the sandbox has no folder to allow writes in
mkdir -p "$(node "$DIR/scripts/worktree.mjs" root 2>/dev/null || echo "$REPO/../.worktrees")" 2>/dev/null || true
node "$DIR/scripts/factory-settings.mjs" "$STATE/settings.json" || {
  echo "$(date -u +%FT%TZ) could not build settings" >> "$LOG"
  [ "$DF_DRY_RUN" = 1 ] && echo "improve: dry run stopped: could not build the settings (log: $LOG)" >&2
  exit 1
}
# the MCP servers this pass starts from: the generated .devfactory/mcp.json, with the flags write-config chose
df_mcp_args "$REPO" "$LOG"

# the usage gate, as in tick.sh: the scan needs twice a task's headroom and takes one slot at most (usage.mjs gate --improve)
if ! df_usage_gate "$STATE" "$LOG" --improve; then
  echo "$(date -u +%FT%TZ) usage: deferred ($DF_USAGE_REASON)" >> "$LOG"
  [ "$DF_DRY_RUN" = 1 ] && echo "improve: dry run deferred: $DF_USAGE_REASON (log: $LOG)" >&2
  echo "$(date -u +%FT%TZ) improve end: deferred" >> "$LOG"
  exit 0
fi
[ "$DF_USAGE_ON" = 1 ] && df_usage_refresher "$LOG"
# the scan runs one slot, so its budget is caps.maxBudgetUsd unscaled
BUDGET="$(df_pass_budget 1)"
mkdir -p "$STATE/passes"
STREAM="$STATE/passes/improve-$STARTED.jsonl"
: > "$STREAM"
df_ledger_watch "$STREAM" "$STATE" "$BUDGET" "$LOG"

PROMPT="/dev-factory:improve"; [ "$DF_DRY_RUN" = 1 ] && PROMPT="$PROMPT --dry-run"
run_claude() {
  claude -p "$PROMPT" \
    --plugin-dir "$DIR" \
    ${DF_MCP_ARGS[@]+"${DF_MCP_ARGS[@]}"} \
    --settings "$STATE/settings.json" \
    --permission-prompts none \
    --model "$MODEL" \
    --effort "$EFFORT" \
    --max-budget-usd "$BUDGET" \
    --output-format stream-json --verbose \
    --no-session-persistence
}
run_claude > "$STREAM" 2>> "$LOG"
rc=$?
df_ledger_unwatch
# the log gets the session's result object, as with --output-format json; a dry run is read by a person, so its answer goes to the
# terminal too
result="$STATE/last-improve.json"
rm -f "$result"
if df_stream_result "$STREAM" "$result"; then
  cat "$result" >> "$LOG"
  [ "$DF_DRY_RUN" = 1 ] && node -e 'const r = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); console.log(String(r.result ?? ""))' "$result"
else
  echo "$(date -u +%FT%TZ) no result in the stream ($STREAM)" >> "$LOG"
  [ "$DF_DRY_RUN" = 1 ] && echo "improve: the scan gave no result (log: $LOG)" >&2
fi
df_stream_throttle "$STREAM" "$LOG"
node "$DIR/scripts/usage-ledger.mjs" ingest --stream "$STREAM" --state "$STATE" --pass "improve-$STARTED" >> "$LOG" 2>&1 || true
df_prune_passes "$STATE/passes" 'improve-'
echo "$(date -u +%FT%TZ) improve end rc=$rc" >> "$LOG"
exit $rc
