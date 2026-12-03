# Sourced by qa-env.sh, qa-login.sh and e2e-env.sh: the two values of a QA account, read when they are used. A scheduled pass drops
# every account variable from its environment before Claude starts (df_strip_account_env in scripts/runtime.sh), so an agent's
# processes never hold one, and the pass's sandbox denies reading the files they are in; these scripts are the ones the sandbox lets
# read them. Nothing here prints a value: it lands in a variable of the calling script.
#
#   df_account_context CALLER WORKTREE   asks scripts/qa-accounts.mjs (in WORKTREE, called from CALLER) whom to trust; sets
#                                        DF_ACC_TRUSTED (true or false), DF_ACC_HOME, DF_ACC_ENV_FILE and DF_ACC_ENV_FALLBACK
#   df_account_value NAME OUTVAR         the value of NAME into the variable OUTVAR; status 1 when it is nowhere
#
# Trusted (in a run or a pass, decided from the disk): the value comes from the state folder's .env.local only, never from the
# environment. Otherwise (a person at the keyboard) a value already in the environment is used first.
# Needs SELF_DIR (the scripts folder). bash 3.2: no associative arrays, no mapfile.

df_account_context() {
  local json
  json="$(cd "$2" && node "$SELF_DIR/qa-accounts.mjs" --caller "$1" context 2>/dev/null)" || return 1
  { IFS= read -r DF_ACC_TRUSTED; IFS= read -r DF_ACC_HOME; IFS= read -r DF_ACC_ENV_FILE; IFS= read -r DF_ACC_ENV_FALLBACK; } <<EOF
$(node -e 'const j=JSON.parse(process.argv[1]);process.stdout.write([j.trusted,j.home,j.envFile,j.envFallback].join("\n"))' "$json")
EOF
  return 0
}

# NAME=value or export NAME=value, the last one in the file winning as when the file is sourced; a value in matching quotes loses
# them, and an unquoted value loses a trailing # comment. Nothing is expanded.
df_account_value() {
  local name="$1" out="$2" f line val="" found="" re q
  re='^[[:space:]]*(export[[:space:]]+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$'
  if [ "${DF_ACC_TRUSTED:-true}" != true ] && [ -n "${!name:-}" ]; then
    printf -v "$out" '%s' "${!name}"
    return 0
  fi
  for f in "${DF_ACC_ENV_FILE:-}" "${DF_ACC_ENV_FALLBACK:-}"; do
    [ -n "$f" ] && [ -f "$f" ] || continue
    while IFS= read -r line || [ -n "$line" ]; do
      if [[ "$line" =~ $re ]] && [ "${BASH_REMATCH[2]}" = "$name" ]; then val="${BASH_REMATCH[3]}"; found=1; fi
    done < "$f"
    [ -n "$found" ] && break
  done
  [ -n "$found" ] || { printf -v "$out" '%s' ''; return 1; }
  q='^"(.*)"[[:space:]]*(#.*)?$'
  if [[ "$val" =~ $q ]]; then val="${BASH_REMATCH[1]}"
  else
    q="^'(.*)'[[:space:]]*(#.*)?\$"
    if [[ "$val" =~ $q ]]; then val="${BASH_REMATCH[1]}"
    else
      q='^(.*[^[:space:]])[[:space:]]+#.*$'
      [[ "$val" =~ $q ]] && val="${BASH_REMATCH[1]}"
      q='^(.*[^[:space:]])[[:space:]]*$'
      [[ "$val" =~ $q ]] && val="${BASH_REMATCH[1]}"
    fi
  fi
  printf -v "$out" '%s' "$val"
  [ -n "$val" ]
}
