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
# the Claude usage limit: a pass refused for it left the time passes may run again, and until then a pass would fail on its
# first request after the doctor, the fetch and MCP start-up (usage-limit.mjs removes a marker that has expired)
limit_line="$(node "$DIR/scripts/usage-limit.mjs" check --state "$STATE" --label pass 2>> "$LOG")"
if [ $? -eq 10 ]; then echo "$limit_line" >> "$LOG"; exit 0; fi
export DF_ACTIVE=1
export DF_OWNER_PID=$$

# single flight, with stale-lock recovery
. "$DIR/scripts/lock.sh"
df_lock_acquire "$STATE" "$LOG" pass || exit $?
trap 'df_lock_release "$STATE"' EXIT

# the old pointer only; agent bindings stay, since interactive sessions share this folder (a binding expires on its own)
rm -f "$STATE/active-run.json"
cd "$REPO" || exit 1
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
git fetch origin "$(node "$DIR/scripts/worktree.mjs" default-branch)" --quiet >> "$LOG" 2>&1 || true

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

# the settings this pass runs with: the base file plus the domains and MCP servers this repository enabled
# the worktree folder must exist before the settings name it, or the sandbox has no folder to allow writes in
mkdir -p "$(node "$DIR/scripts/worktree.mjs" root 2>/dev/null || echo "$REPO/../.worktrees")" 2>/dev/null || true
node "$DIR/scripts/factory-settings.mjs" "$STATE/settings.json" || { echo "$(date -u +%FT%TZ) could not build settings" >> "$LOG"; exit 1; }
# the MCP servers this pass starts from: the generated .devfactory/mcp.json, with the flags write-config chose
df_mcp_args "$REPO" "$LOG"

claude -p "/dev-factory:tick" \
  --plugin-dir "$DIR" \
  ${DF_MCP_ARGS[@]+"${DF_MCP_ARGS[@]}"} \
  --settings "$STATE/settings.json" \
  --permission-prompts none \
  --model "$(node "$DIR/scripts/config.mjs" get models.orchestrator)" \
  --effort "$(node "$DIR/scripts/config.mjs" get models.effort)" \
  --max-budget-usd "$(node "$DIR/scripts/config.mjs" get caps.maxBudgetUsd)" \
  --output-format json \
  --no-session-persistence > "$STATE/last-pass.json" 2>> "$LOG"
rc=$?
cat "$STATE/last-pass.json" >> "$LOG" 2>/dev/null
# remember the frontier this session looked at only when it ended cleanly (a crash or budget stop must not hide tickets). A
# pass that printed `tick: aborted <reason>` could not reach a tool it needs and looked at nothing: the next pass reads the same queue.
if [ "$rc" = 0 ] && ! grep -Eq '"is_error" *: *true' "$STATE/last-pass.json" 2>/dev/null && ! grep -q 'tick: aborted' "$STATE/last-pass.json" 2>/dev/null; then
  node "$DIR/scripts/frontier.mjs" commit >> "$LOG" 2>&1 || true
else
  node "$DIR/scripts/frontier.mjs" discard >> "$LOG" 2>&1 || true
fi
node "$DIR/scripts/run-record.mjs" pass --result-file "$STATE/last-pass.json" --started "$STARTED" --exit "$rc" >> "$LOG" 2>&1 || true
# refused by the usage limit: the passes wait until it resets (the time in the message, else an hour)
node "$DIR/scripts/usage-limit.mjs" record --result-file "$STATE/last-pass.json" --state "$STATE" >> "$LOG" 2>&1 || true
echo "$(date -u +%FT%TZ) pass end rc=$rc" >> "$LOG"
exit $rc
