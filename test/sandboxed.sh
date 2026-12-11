#!/usr/bin/env bash
# Runs the suite in a sandbox on a copy of this checkout (macOS): the way to run it on a machine where the factory is live.
#   test/sandboxed.sh [--pattern REGEX] [--tap FILE] [test files...]      default: every test/*.test.mjs
# The copy holds the tracked files as they are now and the new ones that are not ignored, and is removed at the end. Prints the totals,
# the failed tests and the time; exits with the runner's status. A few tests need to start a sandbox or read the process list of the
# machine themselves, and fail in here: compare with a run on the base branch.
set -uo pipefail
[ "$(uname)" = Darwin ] || { echo "sandboxed.sh needs macOS (sandbox-exec); elsewhere run: node --test test/*.test.mjs" >&2; exit 3; }
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PATTERN=""; TAP=""
while [ $# -gt 0 ]; do
  case "$1" in
    --pattern) PATTERN="${2:-}"; shift 2 ;;
    --tap) TAP="${2:-}"; shift 2 ;;
    -*) echo "usage: test/sandboxed.sh [--pattern REGEX] [--tap FILE] [test files...]" >&2; exit 3 ;;
    *) break ;;
  esac
done
NODE="$(command -v node)" || { echo "node is not on PATH" >&2; exit 3; }
# short, because a unix socket path holds about 100 characters, and real, because the sandbox compares real paths
WORK="$(mktemp -d /private/tmp/df-suite.XXXXXX)" || exit 1
CANARY=""
trap '[ -n "$CANARY" ] && kill "$CANARY" 2>/dev/null; rm -rf "$WORK"' EXIT
trap 'exit 130' INT; trap 'exit 143' TERM
mkdir "$WORK/home" "$WORK/tmp"
git clone -q "$ROOT" "$WORK/src" || exit 1
( cd "$ROOT" && git ls-files -z --deleted ) | ( cd "$WORK/src" && xargs -0 rm -f )
( cd "$ROOT" && git ls-files -z --modified --others --exclude-standard | while IFS= read -r -d '' f; do [ -e "$f" ] && printf '%s\0' "$f"; done | tar --null -T - -cf - ) | tar -xf - -C "$WORK/src"
git -C "$WORK/src" add -A
# a process outside the sandbox, in a group of its own, that a test tries to stop and must not be able to
set -m; sleep 86400 >/dev/null 2>&1 & CANARY=$!; set +m
[ $# -gt 0 ] || { cd "$WORK/src" || exit 1; set -- test/*.test.mjs; }
cd "$WORK/src" || exit 1
OUT="$WORK/out.tap"; START=$(date +%s)
sandbox-exec -D WORK="$WORK" -D STATE="$HOME/.dev-factory" -D CLAUDE="$HOME/.claude" -D CLAUDE_JSON="$HOME/.claude.json" -f "$ROOT/test/sandbox/suite.sb" \
  env -i HOME="$WORK/home" TMPDIR="$WORK/tmp" PATH="$(dirname "$NODE"):/usr/bin:/bin" SUITE_CANARY="$CANARY" \
  node --test --test-reporter=tap ${PATTERN:+--test-name-pattern="$PATTERN"} "$@" > "$OUT" 2>&1
RC=$?
grep -E '^ *not ok ' "$OUT" | grep -v '# TODO' | sed 's/^ *//' | sort -u
grep -E '^# (tests|pass|fail|cancelled|skipped) ' "$OUT"
echo "# $(( $(date +%s) - START )) s"
[ -z "$TAP" ] || cp "$OUT" "$TAP"
exit $RC
