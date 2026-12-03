#!/usr/bin/env bash
# Signs the QA account in on the device with a Maestro sign-in flow the factory owns, without the account's values reaching the
# agent that runs it.
#
#   qa-login.sh [--worktree DIR] [--account NAME] [--app-id ID] [--device ID] [--maestro]
#
# The NAMES of the variables that hold the account come from the accounts model: with --account (what `qa-env.sh login NAME` passes),
# that account of qa.accounts (a ci account is refused outside CI); without it, .dev-factory/env.json (remote.userVar and
# remote.passwordVar, written by `e2e-env.sh up --remote ENV --account NAME`), which must be names an account declares. The values are
# read from this process's environment and handed to the Maestro CLI only through its environment (MAESTRO_QA_USER,
# MAESTRO_QA_PASSWORD), never as arguments, where `ps` would show them.
#
# The flow is the plugin's qa/maestro/login.yaml, or the account's maestroSignInFlow while it is as the default branch has it
# (scripts/qa-accounts.mjs flow); never one the caller names, because any flow Maestro runs here can reach the values. Nothing Maestro
# prints is shown or kept: the result is whether the account is signed in and, when not, the step that failed, with the values
# replaced by ***. The element ids are mobile.login in the settings; the app id is --app-id, DF_APP_ID or mobile.appId; the device is
# --device, else the one the environment recorded. --maestro is accepted and changes nothing: the sign-in is always Maestro's.
#
# Called from inside a worktree that holds a run, it works on that run only (--worktree inside it) and reads the settings as the
# owner keeps them; in a scheduled pass (DF_ACTIVE=1) it runs only from inside a run's worktree.
#
# Exit codes: 0 signed in, 1 the flow failed, 2 not set up (no account recorded, a variable unset, no app id, no device), 3 refused
# (a ci account outside CI or inside a run, a worktree outside the run, a sign-in flow that was changed).
set -uo pipefail
SELF_DIR="$(cd "$(dirname "$0")" && pwd)"
DIR="$(cd "$SELF_DIR/.." && pwd)"
WORKTREE="$(pwd -P)"; APP_ID="${DF_APP_ID:-}"; FLOW="$DIR/qa/maestro/login.yaml"; ACCOUNT=""; DEVICE=""
while [ $# -gt 0 ]; do
  case "$1" in
    --worktree) WORKTREE="$(cd "${2:-.}" && pwd -P)" || exit 2; shift 2 ;;
    --app-id) APP_ID="${2:-}"; shift 2 ;;
    --account) ACCOUNT="${2:-}"; shift 2 ;;
    --device) DEVICE="${2:-}"; shift 2 ;;
    --maestro) shift ;;
    *) echo "qa-login: unknown argument $1" >&2; exit 2 ;;
  esac
done
ENV_JSON="$WORKTREE/.dev-factory/env.json"
setup() { echo "qa-login: $*" >&2; exit 2; }
refuse() { echo "qa-login: $*" >&2; exit 3; }

# the run the caller works in: the nearest folder at or above its own directory that holds .dev-factory/run.json
run_root() { local d="$1"; while :; do [ -f "$d/.dev-factory/run.json" ] && { printf '%s' "$d"; return 0; }; [ "$d" = / ] && return 1; d="$(dirname "$d")"; done; }
ROOT="$(run_root "$(pwd -P)" || true)"
if [ -n "$ROOT" ]; then
  case "$WORKTREE/" in "$ROOT/"*) ;; *) refuse "the worktree $WORKTREE is outside the run this is called from ($ROOT)" ;; esac
elif [ "${DF_ACTIVE:-}" = 1 ]; then
  refuse "a scheduled pass signs in only from inside its worktree"
fi

[ -f "$ENV_JSON" ] || setup "no environment recorded in $ENV_JSON"
field() { node -e "try{const j=require('$ENV_JSON');process.stdout.write(String(('$1').split('.').reduce((o,k)=>o==null?undefined:o[k],j)??''))}catch(e){}"; }
accounts() { (cd "$WORKTREE" && node "$SELF_DIR/qa-accounts.mjs" "$@"); }
if [ -n "$ACCOUNT" ]; then
  printf '%s' "$ACCOUNT" | grep -Eq '^[A-Za-z0-9_-]+$' || setup "--account names a QA account (letters, digits, - and _)"
  json="$(accounts get "$ACCOUNT" 2>&1)"; rc=$?
  # a refusal (a ci account here) keeps its own exit code, 3
  [ "$rc" -eq 3 ] && refuse "${json#qa-accounts: }"
  [ "$rc" -eq 0 ] || setup "${json#qa-accounts: }"
  pick() { node -e 'process.stdout.write(String(JSON.parse(process.argv[1])[process.argv[2]] ?? ""))' "$json" "$1"; }
  USER_VAR="$(pick userVar)"; PASS_VAR="$(pick passwordVar)"
  own="$(accounts flow "$ACCOUNT" 2>&1)"; rc=$?
  [ "$rc" -eq 3 ] && refuse "${own#qa-accounts: }"
  [ "$rc" -eq 0 ] || setup "${own#qa-accounts: }"
  [ -n "$own" ] && FLOW="$own"
else
  USER_VAR="$(field remote.userVar)"; PASS_VAR="$(field remote.passwordVar)"
  [ -n "$USER_VAR" ] && [ -n "$PASS_VAR" ] || setup "the recorded environment has no QA account (start it with e2e-env.sh up --remote ENV --account NAME, or pass --account NAME)"
  # only the QA account variables an account declares (qa.accounts, or the older DF_REMOTE_<ENV>_<ACCOUNT>_USER and _PASSWORD): a
  # forged record must not make this read some other secret of the environment
  KNOWN="$(accounts vars 2>/dev/null || true)"
  for v in "$USER_VAR" "$PASS_VAR"; do
    printf '%s\n' "$v" | grep -Eq '^DF_REMOTE_[A-Z0-9_]+_(USER|PASSWORD)$' && continue
    printf '%s\n' "$KNOWN" | grep -qxF -- "$v" && continue
    setup "the recorded variable names are not DF_REMOTE_<ENV>_<ACCOUNT>_USER and _PASSWORD, nor those of a qa.accounts entry"
  done
fi
printf '%s\n%s\n' "$USER_VAR" "$PASS_VAR" | grep -Eqv '^[A-Za-z_][A-Za-z0-9_]*$' && setup "the account's variable names are not names"
[ -n "${!USER_VAR:-}" ] && [ -n "${!PASS_VAR:-}" ] || setup "$USER_VAR and $PASS_VAR are not both set in this environment"
[ -n "$APP_ID" ] || APP_ID="$(accounts setting mobile.appId 2>/dev/null || true)"
[ -n "$APP_ID" ] || setup "no app id: pass --app-id, set DF_APP_ID or mobile.appId"
[ -n "$DEVICE" ] || DEVICE="$(field device.udid)"; [ -n "$DEVICE" ] || DEVICE="$(field device.serial)"
[ -n "$DEVICE" ] || setup "no device: pass --device ID (list_devices) or start the mobile lane"
printf '%s' "$DEVICE" | grep -Eq '^[A-Za-z0-9._:-]+$' || setup "--device takes a device id (letters, digits, . _ : and -)"
[ -f "$FLOW" ] || setup "flow not found: $FLOW"
ui() { accounts setting "mobile.login.$1" 2>/dev/null || true; }

export MAESTRO_QA_USER="${!USER_VAR}" MAESTRO_QA_PASSWORD="${!PASS_VAR}" MAESTRO_APP_ID="$APP_ID"
export MAESTRO_LOGIN_USER_FIELD="${MAESTRO_LOGIN_USER_FIELD:-$(ui userField)}" MAESTRO_LOGIN_PASSWORD_FIELD="${MAESTRO_LOGIN_PASSWORD_FIELD:-$(ui passwordField)}"
export MAESTRO_LOGIN_SUBMIT="${MAESTRO_LOGIN_SUBMIT:-$(ui submit)}" MAESTRO_LOGIN_SUCCESS="${MAESTRO_LOGIN_SUCCESS:-$(ui success)}"

OUT="$(maestro --device "$DEVICE" test "$FLOW" 2>&1)"; rc=$?
if [ "$rc" -ne 0 ]; then
  # the first failed step, its values masked (as written, URL-encoded and JSON-escaped) and cut short; the rest is not shown
  STEP="$(printf '%s\n' "$OUT" | node -e '
    const vals=[process.env.MAESTRO_QA_USER,process.env.MAESTRO_QA_PASSWORD].filter(s=>s&&s.length>=3);
    const forms=[...new Set(vals.flatMap(s=>[s,encodeURIComponent(s),JSON.stringify(s).slice(1,-1)]))].sort((a,b)=>b.length-a.length);
    let t="";process.stdin.on("data",d=>t+=d).on("end",()=>{
      const line=t.split("\n").find(l=>/❌|\bFAILED\b/.test(l));
      if(!line)return;
      let s=line.replace(/^[\s║│|>]*/,"").replace(/❌/g,"").replace(/\.*\s*FAILED\s*$/,"").trim();
      for(const f of forms)s=s.split(f).join("***");
      process.stdout.write(s.slice(0,160));
    })')"
  if [ -n "$STEP" ]; then echo "qa-login: the sign-in flow failed at the step: $STEP" >&2
  else echo "qa-login: the sign-in flow failed (exit $rc)" >&2; fi
  exit 1
fi
echo "qa-login: signed in as the QA account ${ACCOUNT:+$ACCOUNT }($USER_VAR)" >&2
