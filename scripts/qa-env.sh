#!/usr/bin/env bash
# The one entry point to the QA accounts (`qa.accounts`, see scripts/qa-accounts.mjs). Values never pass through it as arguments
# and never appear in its output: each account names the variables that hold its user and password, set in the state folder's
# .env.local (or the CI secrets), and this script hands them on only through the environment.
#
#   qa-env.sh list                                  names, environments and roles; never a value, and no ci account unless CI is
#                                                   set outside a factory run
#   qa-env.sh login NAME [--maestro] [--device ID] [--worktree DIR] | login NAME --web [--worktree DIR]
#                                                   sign the account in on the device with the Maestro CLI and a sign-in flow the
#                                                   factory owns (scripts/qa-login.sh with --account); prints only whether it worked
#                                                   and the failing step. Production accounts sign in; they are never seeded
#                                                   With --web: sign it in to the web app with Playwright in a clean process
#                                                   (scripts/qa-web-login.sh) and keep the session in .dev-factory/qa/auth/NAME.json
#   qa-env.sh seed NAME [--worktree DIR]            run environment.seedCommand in the worktree with the account's variables in its
#                                                   environment; a local account on a local stack only (production is read-only)
#
# The seed command also gets DF_QA_ACCOUNT (the account's name), DF_QA_USER_VAR and DF_QA_PASSWORD_VAR (the variable NAMES), so
# one command can serve every account. What it prints passes through a filter that replaces the values with ***.
#
# A ci account is refused inside a worktree that holds a run (.dev-factory/run.json), whatever CI and DF_ACTIVE say. Called from
# inside such a worktree, login and seed work on that run only (--worktree inside it) and read the settings as the owner keeps them
# (qa-accounts.mjs ignores DF_CONFIG there); in a scheduled pass (DF_ACTIVE=1) they run only from inside a run's worktree.
#
# Exit codes: 0 ok, 1 the command failed, 2 not set up (unknown account, variable unset, no seed command), 3 refused.
set -uo pipefail
# a function the caller exported (BASH_FUNC_node%%, a "maestro" or "git") never stands in for a program here
for f in $(compgen -A function); do unset -f "$f"; done
# nor does a preload the caller set for the node and git this runs (the values pass through them)
unset NODE_OPTIONS NODE_PATH NODE_REPL_EXTERNAL_MODULE CDPATH GLOBIGNORE
SELF_DIR="$(cd "$(dirname "$0")" && pwd)"
. "$SELF_DIR/account-values.sh"
cmd="${1:-}"; [ $# -gt 0 ] && shift
CALLER="$(pwd -P)"; NAME=""; WORKTREE="$CALLER"; PASS=(); WEB=""
case "$cmd" in login|seed) NAME="${1:-}"; [ $# -gt 0 ] && shift ;; esac
while [ $# -gt 0 ]; do
  case "$1" in
    --worktree) WORKTREE="$(cd "${2:-.}" && pwd -P)" || exit 2; shift 2 ;;
    --device) PASS+=(--device "${2:-}"); shift 2 ;;
    --maestro) shift ;;
    --web) WEB=1; shift ;;
    *) echo "qa-env: unknown argument $1" >&2; exit 2 ;;
  esac
done
setup() { echo "qa-env: $*" >&2; exit 2; }
refuse() { echo "qa-env: $*" >&2; exit 3; }

# the run the caller works in: the nearest folder at or above its own directory that holds .dev-factory/run.json
run_root() { local d="$1"; while :; do [ -f "$d/.dev-factory/run.json" ] && { printf '%s' "$d"; return 0; }; [ "$d" = / ] && return 1; d="$(dirname "$d")"; done; }
case "$cmd" in
  login|seed)
    ROOT="$(run_root "$(pwd -P)" || true)"
    if [ -n "$ROOT" ]; then
      case "$WORKTREE/" in "$ROOT/"*) ;; *) refuse "the worktree $WORKTREE is outside the run this is called from ($ROOT)" ;; esac
    elif [ "${DF_ACTIVE:-}" = 1 ]; then
      refuse "a scheduled pass uses the QA accounts only from inside its worktree"
    fi
    df_account_context "$CALLER" "$WORKTREE" || setup "could not read the QA accounts settings"
    # a repository with an agent's run in it: the accounts are used only from inside such a run
    [ "$DF_ACC_TRUSTED" = true ] && [ -z "$ROOT" ] && refuse "this repository has a factory run: the QA accounts are used only from inside its worktree"
    ;;
esac

# account NAME -> JSON of its names (qa-accounts.mjs refuses a ci account outside CI with exit 3)
account() {
  local out rc
  out="$(cd "$WORKTREE" && node "$SELF_DIR/qa-accounts.mjs" --caller "$CALLER" get "$1" 2>&1)"; rc=$?
  case "$rc" in 0) printf '%s' "$out" ;; 3) refuse "${out#qa-accounts: }" ;; *) setup "${out#qa-accounts: }" ;; esac
}
field() { node -e 'process.stdout.write(String(JSON.parse(process.argv[1])[process.argv[2]] ?? ""))' "$1" "$2"; }

case "$cmd" in
  list)
    (cd "$WORKTREE" && node "$SELF_DIR/qa-accounts.mjs" --caller "$CALLER" list)
    ;;
  login)
    printf '%s' "$NAME" | grep -Eq '^[A-Za-z0-9_-]+$' || setup "login needs an account name (qa-env.sh list)"
    account "$NAME" >/dev/null || exit $?
    # a web sign-in keeps the session for the web cases; a device sign-in leaves the app signed in
    [ -n "$WEB" ] && { cd "$CALLER" && exec bash "$SELF_DIR/qa-web-login.sh" --worktree "$WORKTREE" --account "$NAME"; }
    cd "$CALLER" && exec bash "$SELF_DIR/qa-login.sh" --worktree "$WORKTREE" --account "$NAME" ${PASS[@]+"${PASS[@]}"}
    ;;
  seed)
    printf '%s' "$NAME" | grep -Eq '^[A-Za-z0-9_-]+$' || setup "seed needs an account name (qa-env.sh list)"
    json="$(account "$NAME")" || exit $?
    env="$(field "$json" env)"
    [ "$env" = production ] && refuse "$NAME is a production account: production accounts are read-only and are never seeded"
    [ "$env" = local ] || refuse "$NAME is a $env account: seed runs on a local stack only, and the factory never creates accounts on a deployed environment"
    mode="$(node -e 'try{process.stdout.write(String(require(process.argv[1]).mode??""))}catch(e){}' "$WORKTREE/.dev-factory/env.json")"
    [ "$mode" = remote ] && refuse "the worktree's environment is remote: seed runs on a local stack only"
    SEED="$(cd "$WORKTREE" && node "$SELF_DIR/qa-accounts.mjs" --caller "$CALLER" setting environment.seedCommand 2>/dev/null || true)"
    [ -n "$SEED" ] || setup "no seed command: set environment.seedCommand"
    USER_VAR="$(field "$json" userVar)"; PASS_VAR="$(field "$json" passwordVar)"
    printf '%s\n%s\n' "$USER_VAR" "$PASS_VAR" | grep -Eqv '^[A-Za-z_][A-Za-z0-9_]*$' && setup "the account's variable names are not names"
    # the values from the state folder's .env.local (a person's own environment first, outside a run)
    df_account_value "$USER_VAR" U_VAL && df_account_value "$PASS_VAR" P_VAL || setup "$USER_VAR and $PASS_VAR are not both set in the state folder's .env.local"
    export DF_QA_ACCOUNT="$NAME" DF_QA_USER_VAR="$USER_VAR" DF_QA_PASSWORD_VAR="$PASS_VAR" "$USER_VAR=$U_VAL" "$PASS_VAR=$P_VAL"
    unset U_VAL P_VAL
    # the filter reads the names from its arguments and the values from its own environment
    # each value as written, URL-encoded and JSON-escaped
    mask() { node -e '
      const vals=process.argv.slice(1).map(n=>process.env[n]).filter(s=>s&&s.length>=3);
      const forms=[...new Set(vals.flatMap(s=>[s,encodeURIComponent(s),JSON.stringify(s).slice(1,-1)]))].sort((a,b)=>b.length-a.length);
      let t="";process.stdin.on("data",d=>t+=d).on("end",()=>{for(const s of forms)t=t.split(s).join("***");process.stdout.write(t)})' "$USER_VAR" "$PASS_VAR"; }
    OUT="$(cd "$WORKTREE" && bash -c "$SEED" 2>&1)"; rc=$?
    printf '%s\n' "$OUT" | mask
    [ "$rc" -eq 0 ] || { echo "qa-env: the seed command failed (exit $rc)" >&2; exit 1; }
    echo "qa-env: seeded the QA account $NAME" >&2
    ;;
  *)
    echo "usage: qa-env.sh list | login NAME [--maestro] [--device ID] [--worktree DIR] | login NAME --web [--worktree DIR] | seed NAME [--worktree DIR]" >&2
    exit 2
    ;;
esac
