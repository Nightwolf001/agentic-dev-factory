#!/usr/bin/env bash
# One scheduled pass. Safe to run by hand. Exit 0 on a normal pass (including an empty frontier),
# 75 when another pass is still running, non-zero on a failed run.
set -uo pipefail
DIR="$(cd "$(dirname "$0")/.." && pwd)"
# a pass takes no arguments: refuse one before anything is read or created
. "$DIR/scripts/pass-args.sh"; df_pass_args tick.sh "" -- "$@"
. "$DIR/scripts/runtime.sh"
REPO="$(df_repo)"; [ -n "$REPO" ] || { echo "dev-factory: run this from inside a git repository (or set DF_REPO)" >&2; exit 1; }
# A job rendered before every repository had its own folder names the machine folder in DF_STATE_DIR: that pin would put this
# repository's pass lock back in the one folder all repositories share, so it is dropped and the repository's own folder used.
if [ "${DF_STATE_DIR:-}" = "$HOME/.dev-factory" ] && [ -n "$(df_main_repo)" ]; then unset DF_STATE_DIR; fi
STATE="$(df_state_dir)"; LOG="$(df_log_file tick)"
mkdir -p "$STATE" "$(dirname "$LOG")"
# every repository has a state folder of its own, so a pass here never waits on a pass in another repository; the session and every
# script it starts read the same folder
df_ensure_state_dir "$STATE"; export DF_STATE_DIR="$STATE"
df_load_env
# the pause switch (dev-factory scheduler off): scheduled passes stop here, manual runs go on
if [ "${DF_SCHEDULED:-}" = 1 ] && df_job_paused "$REPO" tick; then
  mkdir -p "$(dirname "$LOG")"; echo "$(date -u +%FT%TZ) paused (dev-factory scheduler on resumes)" >> "$LOG"; exit 0
fi
export DF_ACTIVE=1
export DF_OWNER_PID=$$

# single flight, with stale-lock recovery
. "$DIR/scripts/lock.sh"
df_lock_acquire "$STATE" "$LOG" pass || exit $?
# the usage refresher and the ledger watcher (started below) end with the pass, whatever way it ends
trap 'df_usage_stop; df_lock_release "$STATE"' EXIT

# the old pointer only; agent bindings stay, since interactive sessions share this folder (a binding expires on its own)
rm -f "$STATE/active-run.json"
cd "$REPO" || exit 1
# the QA account values never reach the session (scripts/runtime.sh)
df_strip_account_env
STARTED="$(date -u +%FT%TZ)"
echo "$STARTED pass start" >> "$LOG"
alert() { node "$DIR/scripts/preflight-alert.mjs" "$@"; }
doctor_out="$(bash "$DIR/scripts/doctor.sh" --ci 2>&1)"; doctor_rc=$?
printf '%s\n' "$doctor_out" >> "$LOG"
if [ "$doctor_rc" -ne 0 ]; then
  echo "$(date -u +%FT%TZ) preflight failed" >> "$LOG"
  alert record --reason "doctor: $(printf '%s\n' "$doctor_out" | grep -m1 '^FAIL' | cut -c7-)" >> "$LOG" 2>&1 || true
  exit 1
fi
# the model and effort the session runs with, checked: an invalid value stops the pass here, before any session is paid for
# stdout is the JSON pair; stderr goes to the log, and its last line is the reason when the value is refused
agent_err="$STATE/agent-orchestrator.err"
if ! orch="$(node "$DIR/scripts/config.mjs" agent orchestrator 2> "$agent_err")"; then
  cat "$agent_err" >> "$LOG" 2>/dev/null
  why="$(tail -n 1 "$agent_err" 2>/dev/null)"; why="${why#config: }"; rm -f "$agent_err"
  echo "$(date -u +%FT%TZ) refused to start: $why" >> "$LOG"
  alert record --reason "models: $why" >> "$LOG" 2>&1 || true
  exit 1
fi
cat "$agent_err" >> "$LOG" 2>/dev/null; rm -f "$agent_err"
MODEL="$(node -e 'const p = JSON.parse(process.argv[1]); process.stdout.write(String(p.model ?? ""))' "$orch" 2>> "$LOG")"
EFFORT="$(node -e 'const p = JSON.parse(process.argv[1]); process.stdout.write(String(p.effort ?? ""))' "$orch" 2>> "$LOG")"
if [ -z "$MODEL" ] || [ -z "$EFFORT" ]; then
  why="no model or effort for orchestrator (config.mjs agent orchestrator printed: $orch)"
  echo "$(date -u +%FT%TZ) refused to start: $why" >> "$LOG"
  alert record --reason "models: $why" >> "$LOG" 2>&1 || true
  exit 1
fi
git fetch origin "$(node "$DIR/scripts/worktree.mjs" default-branch)" --quiet >> "$LOG" 2>&1 || true

# the merged-only clean-up and the disk check, on every pass: the worktrees whose PR is merged go first (cleanup.mergedWorktrees),
# then the free space on the volume of the worktree folder is read against cleanup.minFreeGb. Below it, the pass finishes what is in
# flight and claims no new task. A check that cannot run, or a space that cannot be read, never stops a pass.
DISK_LOW=0
disk="$(node "$DIR/scripts/cleanup.mjs" --disk --repo "$REPO" 2>> "$LOG")"
printf '%s\n' "$disk" >> "$LOG"
disk_state="$(DISK_JSON="$disk" node -e 'try { const d = JSON.parse(process.env.DISK_JSON); process.stdout.write(d.freeGb == null ? "unknown" : d.low === true ? `low ${d.freeGb} ${d.minFreeGb}` : "ok") } catch { process.stdout.write("unknown") }' 2>/dev/null)"
case "$disk_state" in
  low\ *)
    DISK_LOW=1
    set -- $disk_state
    echo "$(date -u +%FT%TZ) disk: $2 GB free, below cleanup.minFreeGb $3: no new task this pass" >> "$LOG" ;;
  unknown) echo "$(date -u +%FT%TZ) disk: free space unknown, the pass goes on" >> "$LOG" ;;
esac

# cheap preflight: a session starts only when the check says there is work, so a tracker or gh failure costs nothing
. "$DIR/scripts/preflight.sh"
if [ "${DF_PREFLIGHT:-on}" != off ]; then
  node "$DIR/scripts/frontier.mjs" check >> "$LOG" 2>&1
  fc=$?
  reason="$(df_preflight_gate "$fc")"; gate=$?
  if [ "$gate" -ne 0 ]; then
    echo "$(date -u +%FT%TZ) pass end: $reason" >> "$LOG"
    # nothing to do is a healthy answer; anything else is a failure somebody should hear about once
    if [ "$gate" -eq 20 ]; then alert clear >> "$LOG" 2>&1 || true; exit 0; fi
    alert record --reason "$reason" >> "$LOG" 2>&1 || true
    exit 1
  fi
fi

alert clear >> "$LOG" 2>&1 || true

# the usage gate: a pass starts only within the factory's share of the subscription's limits (see usage.mjs gate). A deferred pass is
# recorded and leaves the frontier as it was, so the next pass reads the same queue; otherwise DF_USAGE_SLOTS is how many new tasks
# the session may start
if ! df_usage_gate "$STATE" "$LOG"; then
  echo "$(date -u +%FT%TZ) usage: deferred ($DF_USAGE_REASON)" >> "$LOG"
  snap="$(df_usage_read)"
  node "$DIR/scripts/run-record.mjs" pass --result-file "$STATE/deferred-pass.none" --started "$STARTED" --exit 0 \
    --usage-start "$snap" --usage-end "$snap" --outcome deferred >> "$LOG" 2>&1 || true
  node "$DIR/scripts/frontier.mjs" discard >> "$LOG" 2>&1 || true
  echo "$(date -u +%FT%TZ) pass end: deferred" >> "$LOG"
  exit 0
fi
# a disk below cleanup.minFreeGb: no new slots, and the session is told why (DF_DISK_LOW), so its result line says so
if [ "$DISK_LOW" = 1 ]; then DF_USAGE_SLOTS=0; DF_DISK_LOW=1; export DF_USAGE_SLOTS DF_DISK_LOW; fi
USAGE_START=""
if [ "$DF_USAGE_ON" = 1 ]; then USAGE_START="$(df_usage_read)"; df_usage_refresher "$LOG"; fi

# the settings this pass runs with: the base file plus the domains and MCP servers this repository enabled
# the worktree folder must exist before the settings name it, or the sandbox has no folder to allow writes in
mkdir -p "$(node "$DIR/scripts/worktree.mjs" root 2>/dev/null || echo "$REPO/../.worktrees")" 2>/dev/null || true
node "$DIR/scripts/factory-settings.mjs" "$STATE/settings.json" || { echo "$(date -u +%FT%TZ) could not build settings" >> "$LOG"; exit 1; }
# the MCP servers this pass starts from: the generated .devfactory/mcp.json, with the flags write-config chose
df_mcp_args "$REPO" "$LOG"

# the budget is a runaway guard for the whole pass: caps.maxBudgetUsd per task it may run side by side. It is the pass's, not one
# session's: each session of the loop below is given what is left of it.
BUDGET="$(df_pass_budget "$(df_setting caps.maxConcurrent 1)")"
mkdir -p "$STATE/passes"
# the builder's auto-compact window (models.builderContextWindow): Claude Code sets one per session or per fixed agent definition,
# never per Agent-tool call, so it is the pass session's window and every agent the pass dispatches inherits it. null: Claude Code's own.
# The flag is asked about once per pass: an older claude without it would refuse the whole session, so the pass then goes on
# without it. CLAUDE_CODE_AUTO_COMPACT_WINDOW, when set, wins over the flag (Claude Code's own precedence), and the log says so.
WINDOW_ARGS=()
WINDOW="$(df_setting models.builderContextWindow "")"
if [ -n "$WINDOW" ]; then
  if df_autocompact_supported; then WINDOW_ARGS=(--autocompact "$WINDOW")
  else echo "$(date -u +%FT%TZ) this claude has no --autocompact: models.builderContextWindow $WINDOW is not applied (update Claude Code)" >> "$LOG"; fi
  [ -n "${CLAUDE_CODE_AUTO_COMPACT_WINDOW:-}" ] &&
    echo "$(date -u +%FT%TZ) CLAUDE_CODE_AUTO_COMPACT_WINDOW=$CLAUDE_CODE_AUTO_COMPACT_WINDOW is set and overrides models.builderContextWindow" >> "$LOG"
fi

# how many new tasks one session may claim (scheduler.ticketsPerSession): the prompt reads this and ends once it has finished them
DF_TICK_TICKETS="$(df_setting scheduler.ticketsPerSession 1)"; export DF_TICK_TICKETS

# A pass is a sequence of sessions, not one long one. A session's context grows with every ticket it handles and every turn re-reads
# all of it, so a session that has finished what it claimed ends and the next one starts at the same base context. A session says
# what it left behind on its result line (`left=<n>`); the loop goes on only while that is above 0 and everything else still allows
# it: the session ended cleanly, the pass has budget left, the usage gate still lets a session start, and the ceiling is not reached.
SESSION=0; SPENT=0; TURNS=0; STREAM_ARGS=(); rc=0; clean=0; HAVE_ANY=0
# the result object of whatever pass ran last is still here: a pass that starts no session must not record it as its own
rm -f "$STATE/last-pass.json"
# a session that always reports work left (a prompt that cannot claim, a stuck queue) must not spin: the budget bounds the spend,
# this bounds the number of base contexts paid for
MAX_SESSIONS="${DF_MAX_SESSIONS:-10}"
while :; do
  SESSION_BUDGET="$(df_session_budget "$BUDGET" "$SPENT")"
  if [ -z "$SESSION_BUDGET" ]; then
    echo "$(date -u +%FT%TZ) the pass budget of $BUDGET is spent ($SPENT): no further session" >> "$LOG"
    break
  fi
  # counted once it is started: a session the floor refused is not one the pass ran
  SESSION=$((SESSION + 1))
  # the first session keeps the pass's own name, so everything that reads one stream per pass still finds it
  if [ "$SESSION" = 1 ]; then STREAM="$STATE/passes/$STARTED.jsonl"; else STREAM="$STATE/passes/$STARTED-$((SESSION - 1)).jsonl"; fi
  : > "$STREAM"; STREAM_ARGS+=(--stream "$STREAM")
  # the watcher judges the 75% cushion against the whole pass budget, with what the sessions before this one spent
  df_ledger_watch "$STREAM" "$STATE" "$BUDGET" "$LOG" "$SPENT"
  claude -p "/dev-factory:tick" \
    --plugin-dir "$DIR" \
    ${DF_MCP_ARGS[@]+"${DF_MCP_ARGS[@]}"} \
    --settings "$STATE/settings.json" \
    --permission-prompts none \
    --model "$MODEL" \
    --effort "$EFFORT" \
    ${WINDOW_ARGS[@]+"${WINDOW_ARGS[@]}"} \
    --max-budget-usd "$SESSION_BUDGET" \
    --output-format stream-json --verbose \
    --no-session-persistence > "$STREAM" 2>> "$LOG"
  rc=$?
  # the watcher is stopped before the ledger is written, so nothing is counted twice
  df_ledger_unwatch
  # last-pass.json stays the newest session's result object, as with --output-format json: the last result line of its stream
  rm -f "$STATE/last-pass.json"
  have_result=0; df_stream_result "$STREAM" "$STATE/last-pass.json" && have_result=1
  if [ "$have_result" = 1 ]; then cat "$STATE/last-pass.json" >> "$LOG"; else echo "$(date -u +%FT%TZ) no result in the stream ($STREAM)" >> "$LOG"; fi
  # the state the session actually ran with: the generated settings turn fast mode off (scripts/factory-settings.mjs), but managed
  # settings and CLAUDE_CODE_* overrides outrank them, and fast mode spends credits the plan's usage does not cover
  FAST="$(node -e 'try { const p = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); process.stdout.write(p.fast_mode_state == null ? "" : String(p.fast_mode_state)) } catch {}' "$STATE/last-pass.json" 2>/dev/null)"
  [ -n "$FAST" ] && [ "$FAST" != off ] &&
    echo "$(date -u +%FT%TZ) fast mode was $FAST in session $SESSION: it draws from credits (check managed settings and CLAUDE_CODE_* overrides)" >> "$LOG"
  df_stream_throttle "$STREAM" "$LOG"
  node "$DIR/scripts/usage-ledger.mjs" ingest --stream "$STREAM" --state "$STATE" --pass "$STARTED" >> "$LOG" 2>&1 || true
  if [ "$have_result" = 1 ]; then
    HAVE_ANY=1
    SPENT="$(df_sum "$SPENT" "$(df_session_num total_cost_usd "$STATE/last-pass.json")")"
    TURNS="$(df_sum "$TURNS" "$(df_session_num num_turns "$STATE/last-pass.json")")"
  fi
  # a session that crashed, said nothing, errored or aborted is the end of the pass, whatever it claims it left behind: the next
  # pass reads the same queue rather than this one paying for a second context on a broken state
  clean=0
  if [ "$rc" = 0 ] && [ "$have_result" = 1 ] &&
    ! grep -Eq '"is_error" *: *true' "$STATE/last-pass.json" 2>/dev/null &&
    ! grep -q 'tick: aborted' "$STATE/last-pass.json" 2>/dev/null; then clean=1; fi
  [ "$clean" = 1 ] || break
  LEFT="$(df_session_left "$STATE/last-pass.json")"
  [ "$LEFT" -gt 0 ] 2>/dev/null || break
  if [ "$SESSION" -ge "$MAX_SESSIONS" ]; then
    echo "$(date -u +%FT%TZ) session ceiling reached ($MAX_SESSIONS) with $LEFT startable task(s) left: the next pass takes them" >> "$LOG"
    break
  fi
  # the gate decides again: a session each ticket long means the account's usage can move between them
  if ! df_usage_gate "$STATE" "$LOG"; then
    echo "$(date -u +%FT%TZ) usage: deferred ($DF_USAGE_REASON) after session $SESSION with $LEFT left" >> "$LOG"
    break
  fi
  echo "$(date -u +%FT%TZ) session $SESSION left $LEFT startable task(s): starting another" >> "$LOG"
done
df_prune_passes "$STATE/passes" '[0-9]'
# remember the frontier the pass looked at only when its last session ended cleanly (a crash or budget stop must not hide tickets).
# A pass that printed `tick: aborted <reason>` could not reach a tool it needs and looked at nothing: the next pass reads the same queue.
if [ "$clean" = 1 ]; then
  node "$DIR/scripts/frontier.mjs" commit >> "$LOG" 2>&1 || true
else
  node "$DIR/scripts/frontier.mjs" discard >> "$LOG" 2>&1 || true
fi
USAGE_END=""; [ "$DF_USAGE_ON" = 1 ] && USAGE_END="$(df_usage_read)"
# one record for the pass, over every session it ran: the cost and the turns of all of them, and each stream for the method report.
# A pass whose sessions reported nothing has nothing to total, and records the nulls it always did.
TOTAL_ARGS=()
[ "$HAVE_ANY" = 1 ] && TOTAL_ARGS=(--cost-usd "$SPENT" --turns "$TURNS")
[ "$SESSION" -gt 0 ] && TOTAL_ARGS+=(--sessions "$SESSION")
node "$DIR/scripts/run-record.mjs" pass --result-file "$STATE/last-pass.json" --started "$STARTED" --exit "$rc" \
  ${STREAM_ARGS[@]+"${STREAM_ARGS[@]}"} ${TOTAL_ARGS[@]+"${TOTAL_ARGS[@]}"} \
  --usage-start "$USAGE_START" --usage-end "$USAGE_END" >> "$LOG" 2>&1 || true
echo "$(date -u +%FT%TZ) pass end rc=$rc sessions=$SESSION" >> "$LOG"
exit $rc
