#!/usr/bin/env bash
# Signs a QA account in to the web app with Playwright, without the account's values reaching the agent that runs it, and keeps
# the session for the web cases.
#
#   qa-web-login.sh --worktree DIR --account NAME          (what `qa-env.sh login NAME --web` runs)
#
# The values are read from the state folder's .env.local (scripts/account-values.sh) and handed to a sign-in script in a process
# of its own, started with an empty environment and a fixed list: PATH (a fixed safe value and node's folder), HOME, TMPDIR (a
# private folder), the account as QA_SIGNIN_USER and QA_SIGNIN_PASSWORD, and the page and selectors from the account's `web`
# settings (qa.accounts[].web, defaults in scripts/qa-accounts.mjs). The address is web.url, or a path on the address the
# environment recorded (.dev-factory/env.json webBaseUrl); it never comes from the caller. The script is the plugin's
# qa/playwright/sign-in.mjs, or the account's webSignInScript while it is as the remote's default branch has it. Playwright is the
# package qa.playwrightPath names (scripts/qa-accounts.mjs playwright).
#
# It writes the session (cookies and local storage) to <worktree>/.dev-factory/qa/auth/<account>.json, mode 600, and prints only
# whether the account is signed in and, when not, the failing step with the values replaced by ***. The session is reachable by
# the agent (it expires); the password is not.
#
# Exit codes: 0 signed in, 1 the sign-in failed, 2 not set up, 3 refused (a ci account outside CI or inside a run, a changed script,
# a Playwright a run could have written).
set -uo pipefail
for f in $(compgen -A function); do unset -f "$f"; done
unset NODE_OPTIONS NODE_PATH NODE_REPL_EXTERNAL_MODULE CDPATH GLOBIGNORE
SELF_DIR="$(cd "$(dirname "$0")" && pwd)"
DIR="$(cd "$SELF_DIR/.." && pwd)"
. "$SELF_DIR/account-values.sh"
CALLER="$(pwd -P)"; WORKTREE="$CALLER"; ACCOUNT=""
while [ $# -gt 0 ]; do
  case "$1" in
    --worktree) WORKTREE="$(cd "${2:-.}" && pwd -P)" || exit 2; shift 2 ;;
    --account) ACCOUNT="${2:-}"; shift 2 ;;
    --web) shift ;;
    *) echo "qa-web-login: unknown argument $1 (the address and the account come from the settings)" >&2; exit 2 ;;
  esac
done
setup() { echo "qa-web-login: $*" >&2; exit 2; }
refuse() { echo "qa-web-login: $*" >&2; exit 3; }

run_root() { local d="$1"; while :; do [ -f "$d/.dev-factory/run.json" ] && { printf '%s' "$d"; return 0; }; [ "$d" = / ] && return 1; d="$(dirname "$d")"; done; }
ROOT="$(run_root "$CALLER" || true)"
if [ -n "$ROOT" ]; then
  case "$WORKTREE/" in "$ROOT/"*) ;; *) refuse "the worktree $WORKTREE is outside the run this is called from ($ROOT)" ;; esac
elif [ "${DF_ACTIVE:-}" = 1 ]; then
  refuse "a scheduled pass signs in only from inside its worktree"
fi
df_account_context "$CALLER" "$WORKTREE" || setup "could not read the QA accounts settings"
[ "$DF_ACC_TRUSTED" = true ] && [ -z "$ROOT" ] && refuse "this repository has a factory run: sign in only from inside its worktree"

printf '%s' "$ACCOUNT" | grep -Eq '^[A-Za-z0-9_-]+$' || setup "--account names a QA account (letters, digits, - and _)"
accounts() { (cd "$WORKTREE" && node "$SELF_DIR/qa-accounts.mjs" --caller "$CALLER" "$@"); }
outcome() { case "$2" in 0) ;; 3) refuse "${1#qa-accounts: }" ;; *) setup "${1#qa-accounts: }" ;; esac; }
json="$(accounts get "$ACCOUNT" 2>&1)"; outcome "$json" $?
pick() { node -e 'process.stdout.write(String(JSON.parse(process.argv[1])[process.argv[2]] ?? ""))' "$1" "$2"; }
USER_VAR="$(pick "$json" userVar)"; PASS_VAR="$(pick "$json" passwordVar)"
printf '%s\n%s\n' "$USER_VAR" "$PASS_VAR" | grep -Eqv '^[A-Za-z_][A-Za-z0-9_]*$' && setup "the account's variable names are not names"
SCRIPT="$(accounts webscript "$ACCOUNT" 2>&1)"; outcome "$SCRIPT" $?
[ -n "$SCRIPT" ] || SCRIPT="$DIR/qa/playwright/sign-in.mjs"
WEB="$(accounts web "$ACCOUNT" 2>&1)"; outcome "$WEB" $?
PLAYWRIGHT="$(accounts playwright 2>&1)"; outcome "$PLAYWRIGHT" $?

# the address: web.url as it is, or a path on the address the environment recorded
URL="$(pick "$WEB" url)"
case "$URL" in
  /*)
    BASE="$(node -e 'try{process.stdout.write(String(require(process.argv[1]).webBaseUrl??""))}catch(e){}' "$WORKTREE/.dev-factory/env.json")"
    [ -n "$BASE" ] || setup "the web sign-in page is a path ($URL) and the environment recorded no address: start it with e2e-env.sh up, or set web.url"
    URL="$(node -e 'try{const u=new URL(process.argv[2],process.argv[1]);if(!/^https?:$/.test(u.protocol)||u.username||u.password)process.exit(1);process.stdout.write(u.href)}catch(e){process.exit(1)}' "$BASE" "$URL")" || setup "the recorded address is not an http(s) address"
    ;;
esac

df_account_value "$USER_VAR" QA_USER_VAL && df_account_value "$PASS_VAR" QA_PASS_VAL || setup "$USER_VAR and $PASS_VAR are not both set in the state folder's .env.local"
NODE_BIN="$(command -v node)"; NODE_DIR="$(dirname "$NODE_BIN")"
SAFE_PATH="/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin"
U_SEL="$(pick "$WEB" userSelector)"; P_SEL="$(pick "$WEB" passwordSelector)"; S_SEL="$(pick "$WEB" submitSelector)"; OK_SEL="$(pick "$WEB" successSelector)"

TMP_BASE="${TMPDIR:-/tmp}"
OUTDIR="$(mktemp -d "${TMP_BASE%/}/df-web-sign-in.XXXXXX")" || setup "could not make a private folder"
chmod 700 "$OUTDIR"
trap 'rm -rf "$OUTDIR"' EXIT

OUT="$(
  for v in $(compgen -e); do unset "$v" 2>/dev/null; done
  export PATH="$NODE_DIR:$SAFE_PATH" HOME="$DF_ACC_HOME" TMPDIR="$OUTDIR"
  export QA_SIGNIN_USER="$QA_USER_VAL" QA_SIGNIN_PASSWORD="$QA_PASS_VAL" QA_SIGNIN_URL="$URL" QA_SIGNIN_PLAYWRIGHT="$PLAYWRIGHT"
  export QA_SIGNIN_USER_SELECTOR="$U_SEL" QA_SIGNIN_PASSWORD_SELECTOR="$P_SEL" QA_SIGNIN_SUBMIT_SELECTOR="$S_SEL" QA_SIGNIN_SUCCESS_SELECTOR="$OK_SEL"
  export QA_SIGNIN_STATE="$OUTDIR/state.json"
  cd "$OUTDIR" && "$NODE_BIN" "$SCRIPT" 2>&1
)"; rc=$?
mask() { DF_M_U="$QA_USER_VAL" DF_M_P="$QA_PASS_VAL" node -e '
  const vals=[process.env.DF_M_U,process.env.DF_M_P].filter(s=>s&&s.length>=3);
  const forms=[...new Set(vals.flatMap(s=>[s,encodeURIComponent(s),JSON.stringify(s).slice(1,-1)]))].sort((a,b)=>b.length-a.length);
  let t="";process.stdin.on("data",d=>t+=d).on("end",()=>{for(const f of forms)t=t.split(f).join("***");process.stdout.write(t.slice(0,200))})'; }
if [ "$rc" -ne 0 ] || [ ! -s "$OUTDIR/state.json" ]; then
  STEP="$(printf '%s\n' "$OUT" | grep -m1 '^FAILED ' | sed 's/^FAILED //' | mask)"
  if [ -n "$STEP" ]; then echo "qa-web-login: the sign-in failed at the step: $STEP" >&2
  else echo "qa-web-login: the sign-in failed (exit $rc)" >&2; fi
  exit 1
fi
AUTH_DIR="$WORKTREE/.dev-factory/qa/auth"
mkdir -p "$AUTH_DIR" && chmod 700 "$AUTH_DIR"
( umask 077; cp "$OUTDIR/state.json" "$AUTH_DIR/$ACCOUNT.json" ) && chmod 600 "$AUTH_DIR/$ACCOUNT.json" || setup "could not write $AUTH_DIR/$ACCOUNT.json"
echo "qa-web-login: signed in as the QA account $ACCOUNT ($USER_VAR); the session is .dev-factory/qa/auth/$ACCOUNT.json" >&2
