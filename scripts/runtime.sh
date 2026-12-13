#!/usr/bin/env bash
# Where the factory is running and where it keeps things. Source it; do not run it.
#   df_runtime            local or cloud: DF_RUNTIME, else runtime.mode from the config, else detected
#                         (Claude Code on the web and GitHub Actions are cloud)
#   df_repo               the repository under work: DF_REPO, else the git top level of the current directory
#   df_main_repo          the main checkout of the repository under work, also from inside one of its worktrees
#   df_state_dir          the state of this repository's passes: DF_STATE_DIR, else the repository's own folder under the machine folder
#                         (~/.dev-factory/<slug>), so two repositories never share a pass lock, agent bindings or run records; outside a
#                         repository, the machine folder
#   df_ensure_state_dir D creates D and links the machine's secrets, launcher and plugin path into it (one copy of each)
#   df_machine_dir        ~/.dev-factory: the secrets (.env.local), the launcher, the pause switches, the locks on machine resources
#                         (host ports, devices, Metro ports) and every repository's folder
#   df_log_file JOB       DF_LOG, else the macOS log folder for a local Mac, else <state>/logs/JOB.log
#   df_slug REPO          a name for the repository, used in launchd labels and the pause switch
#   df_paused_file REPO   the pause switch file of the repository (see scripts/scheduler.sh), in the machine folder
#   df_job_paused_file REPO JOB   the pause switch of one job (tick or improve) of the repository
#   df_job_paused REPO JOB        true while that job's switch is set (or the older switch that paused both jobs), in the machine folder
#                                 or in the repository's own folder, where an older install put it
#   df_interval_minutes           minutes between scheduled ticks: DF_SCHEDULER_INTERVAL_MINUTES, else scheduler.intervalMinutes
#   df_load_env           secrets: <state>/.env.local, else the machine folder's, never a file inside the plugin directory
#   df_mcp_args REPO LOG  into DF_MCP_ARGS: the Claude arguments for the MCP servers of a pass (from mcp.mjs write-config)
# The usage of a pass (tick.sh and improve.sh; see "Usage-aware scheduling" in docs/reference/settings.md):
#   df_setting KEY DEFAULT        one setting through config.mjs, else DEFAULT
#   df_usage_gate STATE LOG [--improve]   refresh the usage snapshot and ask the gate: 0 to start (DF_USAGE_SLOTS exported), 1 when the
#                                 pass is deferred (DF_USAGE_REASON says why); with usage.enabled false, no probe and caps.maxConcurrent slots
#   df_usage_read                 the snapshot as usage.mjs read prints it, or nothing
#   df_usage_refresher LOG        refresh the snapshot every usage.pollMinutes in the background while the pass runs
#   df_ledger_watch STREAM STATE BUDGET LOG [SPENT]   usage-ledger.mjs watch on one session's stream, in the background, with what
#                                 the pass spent before it; it ends by itself once this
#                                 shell (the pass, $$) is gone, so a pass killed outright leaves no watcher polling forever
#   df_ledger_unwatch             stop the watcher (SIGTERM) and wait for it
#   df_usage_stop                 for the EXIT trap: stop the refresher (and its sleep) and the watcher
#   df_pass_budget N              caps.maxBudgetUsd x N, in decimal
#   df_stream_result STREAM OUT   the last {"type":"result"} line of the stream into OUT as one JSON object; 1 when there is none
#   df_stream_throttle STREAM LOG a stream whose last rate limit is `rejected` leaves the throttle in the snapshot (usage.mjs throttle)
#   df_prune_passes DIR PREFIX    keep the 20 newest PREFIX*.jsonl streams in DIR
#   df_session_left RESULT        the `left=<n>` a session's result line reports: startable tasks it did not take up; 0 when absent
#   df_session_num FIELD RESULT   a number from a session's result object (total_cost_usd, num_turns); 0 when absent or not a number
#   df_sum A B                    A + B, in decimal
#   df_session_budget TOTAL SPENT what the next session of the pass may spend; nothing when less than a dollar is left,
#                                 which is not enough to finish a ticket and would only pay for another base context
# DIR is the plugin directory and must be set by the caller.
df_runtime() {
  case "${DF_RUNTIME:-}" in local|cloud) echo "$DF_RUNTIME"; return ;; esac
  local mode; mode="$(node "$DIR/scripts/config.mjs" get runtime.mode 2>/dev/null)"
  case "$mode" in local|cloud) echo "$mode"; return ;; esac
  if [ "${CLAUDE_CODE_REMOTE:-}" = true ] || [ "${GITHUB_ACTIONS:-}" = true ]; then echo cloud; else echo local; fi
}
df_repo() { printf '%s' "${DF_REPO:-$(git rev-parse --show-toplevel 2>/dev/null)}"; }
# As machineDir in scripts/state-env.mjs: DF_STATE_DIR is the machine folder, unless it names a repository's own folder (a direct
# child of ~/.dev-factory, or a folder holding the link to the machine's bin or .env.local), whose machine folder is the one above it.
df_machine_dir() {
  local s="${DF_STATE_DIR:-}" home="$HOME/.dev-factory" up
  [ -n "$s" ] || { printf '%s' "$home"; return; }
  s="${s%/}"; up="$(dirname "$s")"
  if [ "$up" = "$home" ] || [ "$(readlink "$s/bin" 2>/dev/null)" = ../bin ] || [ "$(readlink "$s/.env.local" 2>/dev/null)" = ../.env.local ]; then printf '%s' "$up"; return; fi
  printf '%s' "$s"
}
# A worktree's top level is not the repository: its slug would give every worktree a state folder of its own.
df_main_repo() {
  local repo common; repo="$(df_repo)"; [ -n "$repo" ] || return 0
  if [ -z "${DF_REPO:-}" ]; then
    common="$(git -C "$repo" rev-parse --path-format=absolute --git-common-dir 2>/dev/null)"
    case "$common" in */.git) [ -d "${common%/.git}" ] && repo="${common%/.git}" ;; esac
  fi
  printf '%s' "$repo"
}
df_state_dir() {
  if [ -n "${DF_STATE_DIR:-}" ]; then printf '%s' "$DF_STATE_DIR"; return; fi
  local repo; repo="$(df_main_repo)"
  if [ -n "$repo" ]; then printf '%s/%s' "$(df_machine_dir)" "$(df_slug "$repo")"; return; fi
  df_machine_dir
}
# What is shared is linked, not copied, so one .env.local and one launcher serve every repository. A folder that is the machine
# folder itself, or one DF_STATE_DIR names outside it, gets no links.
df_ensure_state_dir() {
  local own="$1" machine shared; machine="$(df_machine_dir)"
  mkdir -p "$own" || return 1
  [ "$(dirname "$own")" = "$machine" ] || return 0
  for shared in .env.local bin plugin-dir; do
    if [ -e "$own/$shared" ] || [ -L "$own/$shared" ]; then continue; fi
    if [ -e "$machine/$shared" ]; then ln -s "../$shared" "$own/$shared" 2>/dev/null || true; fi
  done
  return 0
}
df_log_file() {
  if [ -n "${DF_LOG:-}" ]; then printf '%s' "$DF_LOG"; return; fi
  if [ "$(uname)" = Darwin ] && [ "$(df_runtime)" = local ]; then printf '%s' "$HOME/Library/Logs/dev-factory-$1.log"
  else printf '%s' "$(df_state_dir)/logs/$1.log"; fi
}
# A short name for a repository, unique to its path: launchd labels and the pause switch are per repository.
df_slug() { printf '%s-%s' "$(basename "$1" | tr -c 'A-Za-z0-9\n' '-' | sed 's/-*$//')" "$(printf '%s' "$1" | cksum | cut -d' ' -f1 | cut -c1-6)"; }
# The pause switch: while a job's file exists (df_job_paused_file), that job's scheduled passes (DF_SCHEDULED=1) do nothing; manual runs are unaffected.
# This one file is the older switch for both jobs; it is still honoured.
# The switches live in the machine folder; an older install put an isolated repository's in its own folder, so both are read.
df_paused_file() { printf '%s' "$(df_machine_dir)/paused.$(df_slug "$1")"; }
df_own_paused_file() { printf '%s' "$(df_machine_dir)/$(df_slug "$1")/paused.$(df_slug "$1")"; }
df_job_paused_file() { printf '%s.%s' "$(df_paused_file "$1")" "$2"; }
df_job_paused() {
  [ -f "$(df_job_paused_file "$1" "$2")" ] || [ -f "$(df_paused_file "$1")" ] || [ -f "$(df_own_paused_file "$1").$2" ] || [ -f "$(df_own_paused_file "$1")" ]
}
df_interval_minutes() {
  local m="${DF_SCHEDULER_INTERVAL_MINUTES:-}"
  [ -n "$m" ] || m="$(node "$DIR/scripts/config.mjs" get scheduler.intervalMinutes 2>/dev/null)"
  case "$m" in ''|*[!0-9]*) m=5 ;; esac
  # a leading zero is not octal here (08 would be an arithmetic error in the installer), and an absurd value is not a schedule
  m=$((10#${m:-5}))
  { [ "$m" -ge 1 ] && [ "$m" -le 1440 ]; } || m=5
  printf '%s' "$m"
}
df_load_env() {
  # Only the state folder: a run working in a clone of the plugin can write a file inside it, and the scheduler would load it.
  local f; f="$(df_state_dir)/.env.local"
  [ -f "$f" ] || f="$(df_machine_dir)/.env.local"
  [ -f "$f" ] && { set -a; . "$f"; set +a; }
  return 0
}
# The QA account values stay out of the session: an agent runs code as this user, so a value in its environment could be printed by
# any test it writes. Every variable a qa.accounts entry names, the older DF_REMOTE_<ENV>_<ACCOUNT>_USER and _PASSWORD pairs, and
# whatever the older remote accounts name, are removed before Claude starts; qa-env.sh, qa-login.sh and e2e-env.sh read the two
# values they need from the state folder's .env.local when they use them. Run it in the repository, after df_load_env.
# WOKWI_CLI_TOKEN goes the same way: every Wokwi run goes through scripts/wokwi-run.mjs, which reads it there, passes it to that run
# alone and logs the minutes it spent; a token in the session would let a run spend minutes no ledger sees. MEMFAULT_ORG_TOKEN too:
# only scripts/device-telemetry.mjs reads the fleet's telemetry, and it reads the token from the state folder itself.
df_strip_account_env() {
  local v
  for v in $(node "$DIR/scripts/qa-accounts.mjs" vars 2>/dev/null) $(compgen -e | grep -E '^DF_REMOTE_[A-Za-z0-9_]+_(USER|PASSWORD)$') WOKWI_CLI_TOKEN MEMFAULT_ORG_TOKEN; do
    case "$v" in [A-Za-z_]*) unset "$v" 2>/dev/null ;; esac
  done
  return 0
}
df_mcp_args() {
  # The Claude arguments for the MCP servers of a pass, into the array DF_MCP_ARGS: whatever `mcp.mjs write-config` prints, one per line
  # (the strict flag only when nothing wanted is outside the generated file). Its note goes to LOG. If it fails the pass goes on with
  # the legacy .mcp.json when there is one, and LOG says why: a pass must not stop for this.
  local repo="$1" log="$2" out err l why
  DF_MCP_ARGS=()
  err="$(mktemp "${TMPDIR:-/tmp}/df-mcp-err.XXXXXX" 2>/dev/null)" || err=/dev/null
  if out="$(cd "$repo" && node "$DIR/scripts/mcp.mjs" write-config 2>"$err")"; then
    [ -s "$err" ] && sed "s/^/$(date -u +%FT%TZ) mcp: /" "$err" >> "$log"
    while IFS= read -r l; do [ -n "$l" ] && DF_MCP_ARGS+=("$l"); done <<EOF
$out
EOF
  else
    why="$(tr "\n" " " < "$err")"
    echo "$(date -u +%FT%TZ) could not write the MCP config${why:+ ($why)}; using .mcp.json when present" >> "$log"
    DF_MCP_ARGS=(); [ -f "$repo/.mcp.json" ] && DF_MCP_ARGS=(--mcp-config "$repo/.mcp.json")
  fi
  [ "$err" = /dev/null ] || rm -f "$err"
  return 0
}

# ---- the usage of a pass ----
# Whether this claude takes --autocompact (newer Claude Code): an older one would refuse the flag and fail the whole session.
df_autocompact_supported() { claude --help 2>/dev/null | grep -q -- '--autocompact'; }
df_setting() {
  local v; v="$(node "$DIR/scripts/config.mjs" get "$1" 2>/dev/null)" && [ -n "$v" ] && { printf '%s' "$v"; return 0; }
  printf '%s' "$2"
}
df_usage_gate() {
  # The gate decides only whether this pass starts and how many new tasks it may take. A gate that breaks (an exit that is not 0, an
  # answer that is not its JSON) never blocks the factory: the pass starts with one slot, as when the usage is unknown. A refresh that
  # fails is not fatal either: it records its error in the snapshot and the gate reads that snapshot as stale or unknown.
  local state="$1" log="$2" flag="${3:-}" out rc why parsed start slots reason
  DF_USAGE_ON=0; DF_USAGE_REASON=""
  if [ "$(df_setting usage.enabled true)" = false ]; then
    DF_USAGE_SLOTS="$(df_setting caps.maxConcurrent 1)"; export DF_USAGE_SLOTS
    return 0
  fi
  DF_USAGE_ON=1
  node "$DIR/scripts/usage.mjs" refresh > /dev/null 2>> "$log" \
    || echo "$(date -u +%FT%TZ) usage: refresh failed; the gate reads the snapshot as it is" >> "$log"
  out="$(node "$DIR/scripts/usage.mjs" gate $flag 2> "$state/usage-gate.err")"; rc=$?
  why="$(tail -n 1 "$state/usage-gate.err" 2>/dev/null)"; cat "$state/usage-gate.err" >> "$log" 2>/dev/null; rm -f "$state/usage-gate.err"
  if [ "$rc" -ne 0 ]; then
    parsed=""; why="exit $rc${why:+: $why}"
  elif ! parsed="$(node -e '
    const g = JSON.parse(process.argv[1]);
    if (typeof g?.start !== "boolean") throw new Error("no start");
    const n = Number.isInteger(g.slots) && g.slots >= 0 ? g.slots : 1;
    process.stdout.write(`${g.start}|${n}|${String(g.reason ?? "").replace(/\s+/g, " ")}`);
  ' "$out" 2>/dev/null)"; then
    parsed=""; why="not JSON: $(printf '%s' "$out" | tr '\n' ' ' | cut -c1-120)"
  fi
  if [ -z "$parsed" ]; then
    echo "$(date -u +%FT%TZ) usage: gate failed ($why)" >> "$log"
    DF_USAGE_SLOTS=1; export DF_USAGE_SLOTS
    return 0
  fi
  IFS='|' read -r start slots reason <<GATE
$parsed
GATE
  DF_USAGE_REASON="$reason"
  [ "$start" = true ] || return 1
  DF_USAGE_SLOTS="$slots"; export DF_USAGE_SLOTS
  echo "$(date -u +%FT%TZ) usage: start ($reason; slots=$slots)" >> "$log"
  return 0
}
df_usage_read() { node "$DIR/scripts/usage.mjs" read 2>/dev/null || true; }
df_usage_refresher() {
  # One loop for the life of the pass. It stops by itself once the pass is gone (a pass killed outright runs no trap); on SIGTERM it
  # stops its sleep and exits, and a refresh already running finishes first (it holds the machine lock for 20 seconds at most).
  local log="$1" poll secs owner=$$
  poll="$(df_setting usage.pollMinutes 3)"
  secs="$(awk -v m="$poll" 'BEGIN { s = m * 60; if (!(s >= 0.1)) s = 180; printf "%g", s }')"
  (
    sp=""
    trap '[ -n "$sp" ] && kill "$sp" 2>/dev/null; exit 0' TERM
    while kill -0 "$owner" 2>/dev/null; do
      sleep "$secs" & sp=$!
      wait "$sp"; sp=""
      kill -0 "$owner" 2>/dev/null || break
      node "$DIR/scripts/usage.mjs" refresh > /dev/null 2>&1
    done
  ) > /dev/null 2>&1 &
  DF_USAGE_REFRESHER=$!
  echo "$(date -u +%FT%TZ) usage: refresher pid $DF_USAGE_REFRESHER (every ${secs}s)" >> "$log"
}
df_ledger_watch() {
  # SPENT, the fifth argument, is what earlier sessions of this pass spent: the budget and its 75% cushion are the pass's, so a
  # session that starts with most of it gone must not claim new work because its own stream is still cheap.
  local stream="$1" state="$2" budget="$3" log="$4" spent="${5:-0}"
  # an earlier pass's spend must not be read as this one's before the watcher writes its first figure
  rm -f "$state/pass-spend.json"
  node "$DIR/scripts/usage-ledger.mjs" watch --stream "$stream" --state "$state" --budget "$budget" --spent "$spent" --owner $$ >> "$log" 2>&1 &
  DF_LEDGER_WATCH=$!
  echo "$(date -u +%FT%TZ) ledger: watch pid $DF_LEDGER_WATCH (budget $budget, owner $$)" >> "$log"
}
df_ledger_unwatch() {
  [ -n "${DF_LEDGER_WATCH:-}" ] || return 0
  kill -TERM "$DF_LEDGER_WATCH" 2>/dev/null
  wait "$DF_LEDGER_WATCH" 2>/dev/null
  DF_LEDGER_WATCH=""
  return 0
}
df_usage_stop() {
  # The loop first: its trap stops its own sleep. A sleep it had running when it went goes by its parent's id.
  if [ -n "${DF_USAGE_REFRESHER:-}" ]; then
    kill -TERM "$DF_USAGE_REFRESHER" 2>/dev/null
    pkill -TERM -P "$DF_USAGE_REFRESHER" sleep 2>/dev/null
    DF_USAGE_REFRESHER=""
  fi
  if [ -n "${DF_LEDGER_WATCH:-}" ]; then kill -TERM "$DF_LEDGER_WATCH" 2>/dev/null; DF_LEDGER_WATCH=""; fi
  return 0
}
df_pass_budget() {
  local b; b="$(df_setting caps.maxBudgetUsd 40)"
  node -e '
    const b = Number(process.argv[1]); const n = Number(process.argv[2]);
    if (!(b > 0)) process.exit(1);
    process.stdout.write(String(Number((b * (n >= 1 ? n : 1)).toFixed(2))));
  ' "$b" "$1" 2>/dev/null || printf '%s' "$b"
}
df_stream_result() {
  node -e '
    const fs = require("fs");
    let last = null;
    for (const t of fs.readFileSync(process.argv[1], "utf8").split("\n")) {
      if (!t.trim()) continue;
      try { const l = JSON.parse(t); if (l && l.type === "result") last = l; } catch {}
    }
    if (!last) process.exit(1);
    fs.writeFileSync(process.argv[2], JSON.stringify(last) + "\n");
  ' "$1" "$2" 2>/dev/null
}
df_stream_throttle() {
  # Only the last rate limit the stream reports counts (a later `allowed` means the stop was lifted), from a rate_limit_event or from a
  # result or error that carries rate_limit_info. Only `rejected` is a throttle; its reset (epoch seconds there) goes in as given and
  # usage.mjs stores it as ISO. The pass's watcher has usually recorded the same throttle already: then this writes nothing.
  local stream="$1" log="$2" resets
  resets="$(node -e '
    const fs = require("fs");
    let last = null;
    for (const t of fs.readFileSync(process.argv[1], "utf8").split("\n")) {
      let l; try { l = JSON.parse(t); } catch { continue; }
      const info = l?.rate_limit_info ?? l?.error?.rate_limit_info;
      if (info && typeof info === "object") last = info;
    }
    if (last?.status !== "rejected") process.exit(1);
    const r = last.resetsAt ?? last.unifiedWindows?.[last.rateLimitType]?.resetsAt;
    if (r === undefined || r === null) process.exit(1);
    process.stdout.write(String(r));
  ' "$stream" 2>/dev/null)" || return 0
  echo "$(date -u +%FT%TZ) usage: the pass hit the usage limit (resets $resets)" >> "$log"
  node "$DIR/scripts/usage.mjs" throttle --status rejected --resets-at "$resets" > /dev/null 2>> "$log" \
    || echo "$(date -u +%FT%TZ) usage: could not record the throttle" >> "$log"
  return 0
}
df_prune_passes() {
  # PREFIX is a glob without spaces ([0-9] for the tick, improve- for the scan). The unit kept is the pass, not the file: a pass
  # runs one session or several and each has its own stream (<pass>.jsonl, <pass>-1.jsonl, ...), so counting files would cut the
  # history the improvement scan reads to a couple of passes. The newest 20 passes are kept, with every session of each.
  local dir="$1" prefix="$2" f
  [ -d "$dir" ] || return 0
  ( cd "$dir" && ls -t -- $prefix*.jsonl 2>/dev/null ) | node -e '
    const fs = require("fs");
    const keep = new Set();
    const lines = fs.readFileSync(0, "utf8").split("\n").filter(Boolean);
    for (const f of lines) {
      const pass = f.replace(/(-\d+)?\.jsonl$/, "");
      if (keep.size < 20) keep.add(pass);
      if (!keep.has(pass)) process.stdout.write(`${f}\n`);
    }
  ' 2>/dev/null | while IFS= read -r f; do rm -f "$dir/$f"; done
  return 0
}

# The work a session left behind, from its own result line: the pass starts another session while this is above 0. A session that
# does not report it (an older prompt, a crash) says 0, so the pass runs once, as it always did.
df_session_left() {
  node -e '
    const fs = require("fs");
    try {
      const p = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
      const m = /(?:^|[^A-Za-z-])left=(\d+)/.exec(String(p.result ?? ""));
      process.stdout.write(m ? m[1] : "0");
    } catch { process.stdout.write("0"); }
  ' "$1" 2>/dev/null || printf '0'
}
df_session_num() {
  node -e '
    const fs = require("fs");
    try {
      const v = Number(JSON.parse(fs.readFileSync(process.argv[2], "utf8"))[process.argv[1]]);
      process.stdout.write(Number.isFinite(v) ? String(v) : "0");
    } catch { process.stdout.write("0"); }
  ' "$1" "$2" 2>/dev/null || printf '0'
}
df_sum() {
  # six places, as the usage ledger keeps them: a cost of 0.41049 must not become 0.41, and binary addition must not leave 0.30000000000000004
  node -e 'process.stdout.write(String(Number(((Number(process.argv[1]) || 0) + (Number(process.argv[2]) || 0)).toFixed(6))))' "$1" "$2" 2>/dev/null ||
    printf '%s' "$1"
}
# A dollar is the floor: a session that cannot outlast its own base context is not worth starting.
DF_SESSION_FLOOR="${DF_SESSION_FLOOR:-1}"
df_session_budget() {
  node -e '
    const left = Number(((Number(process.argv[1]) || 0) - (Number(process.argv[2]) || 0)).toFixed(2));
    if (!(left >= Number(process.argv[3]))) process.exit(1);
    process.stdout.write(String(Number(left)));
  ' "$1" "$2" "$DF_SESSION_FLOOR" 2>/dev/null
}
