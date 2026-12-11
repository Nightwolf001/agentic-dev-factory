# Sourced by the scripts that read many settings (bash 3.2). Each `config.mjs get` starts node, so the settings a script names up front are
# read in one start and kept in variables.
#   settings_load PATH...   read these settings (dotted paths), as config.mjs sees them from the current folder
#   setting PATH            one value as `config.mjs get` prints it, empty when unset. A path that was not loaded, or a script that has
#                           moved to another folder since (another folder can be another repository's settings), asks config.mjs
SETTINGS_DIR=""; SETTINGS_PATHS=""; SETTINGS_FROM="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
settings_load() {
  local out
  SETTINGS_DIR=""; SETTINGS_PATHS=""
  out="$(node "$SETTINGS_FROM/config.mjs" vars "$@" 2>/dev/null)" || return 0
  eval "$out"
  SETTINGS_PATHS=" $* "; SETTINGS_DIR="$PWD"
}
setting() {
  local name="SETTING_${1//./_}"
  if [ "$SETTINGS_DIR" = "$PWD" ]; then
    case "$SETTINGS_PATHS" in *" $1 "*) printf '%s' "${!name}"; return 0 ;; esac
  fi
  node "$SETTINGS_FROM/config.mjs" get "$1" 2>/dev/null || true
}
