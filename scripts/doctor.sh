#!/usr/bin/env bash
# Machine preflight. Usage: doctor.sh [--ci] [--lenient] [--wizard] (in any order)
set -uo pipefail
CI=0; LENIENT=0; WIZARD=0
for a in "$@"; do case "$a" in --ci) CI=1 ;; --lenient) LENIENT=1 ;; --wizard) WIZARD=1 ;; esac; done
[ "$CI" = 1 ] && LENIENT=1
DIR="$(cd "$(dirname "$0")/.." && pwd)"
. "$DIR/scripts/runtime.sh"
REPO="$(df_repo)"; REPO="${REPO:-$PWD}"; RUNTIME="$(df_runtime)"
# what the shell exported before the secrets file is read: a token Claude itself expands has to be among these
DF_SHELL_ENV_NAMES="$(compgen -e | tr '\n' ' ')"; export DF_SHELL_ENV_NAMES
df_load_env   # the machine secrets file, so a token kept there counts as set (as it does for a scheduled pass)
if [ "$WIZARD" = 1 ]; then exec bash "$DIR/scripts/wizard.sh"; fi
fail=0
ok()   { printf 'ok    %s\n' "$1"; }
bad()  { printf 'FAIL  %s\n' "$1"; fail=1; }
warn() { printf 'warn  %s\n' "$1"; }

. "$DIR/scripts/settings-once.sh"
settings_load tasks.source environment.type environment.hil.board environment.hil.chip mobile.appDir sources.local.dir usage.enabled
cfg() { setting "$1"; }
SOURCE="$(cfg tasks.source)"; ENV_TYPE="$(cfg environment.type)"
ok "plugin at $DIR; repository $REPO; runtime $RUNTIME"

have_full="$(node -v 2>/dev/null | sed 's/^v//')"; have="${have_full%%.*}"
if [ -f "$REPO/.nvmrc" ]; then
  want="$(tr -d ' \r\n' < "$REPO/.nvmrc" | sed 's/^v//')"
  case "$want" in
    [0-9]*)
      if [ "$have" != "${want%%.*}" ]; then bad "node $have_full but .nvmrc wants $want (nvm use)"
      elif [ "$want" != "$have_full" ] && [ "$want" != "$have" ]; then ok "node $have_full (.nvmrc says $want: same major)"
      else ok "node $have_full matches .nvmrc"; fi ;;
    *) command -v node >/dev/null && ok "node $have_full (.nvmrc says $want, not a version number: not compared)" || bad "node not installed" ;;
  esac
else
  command -v node >/dev/null && ok "node v$have_full" || bad "node not installed"
fi
command -v git >/dev/null && ok "git present" || bad "git not installed"
gid="$(git -C "$REPO" config user.name 2>/dev/null) <$(git -C "$REPO" config user.email 2>/dev/null)>"
if [ "$gid" = " <>" ]; then bad "git user.name and user.email are not set: commits would have no author (git config --global user.name ...)"
elif printf '%s' "$gid" | grep -qiE 'claude|anthropic'; then bad "git identity is an agent ($gid): set your own user.name and user.email"
else ok "commits are made as $gid"; fi
command -v claude >/dev/null && ok "claude $(claude --version 2>/dev/null | head -1)" || bad "claude not installed"
# models.builderContextWindow reaches the pass through claude --autocompact, which an older Claude Code does not have
window="$(df_setting models.builderContextWindow "")"
if [ -n "$window" ] && command -v claude >/dev/null; then
  if df_autocompact_supported; then ok "claude takes --autocompact (models.builderContextWindow $window)"
  else warn "this claude has no --autocompact: models.builderContextWindow is not applied (update Claude Code)"; fi
  [ -n "${CLAUDE_CODE_AUTO_COMPACT_WINDOW:-}" ] &&
    warn "CLAUDE_CODE_AUTO_COMPACT_WINDOW=$CLAUDE_CODE_AUTO_COMPACT_WINDOW is set and overrides models.builderContextWindow"
fi
# one retry: a scheduled pass that starts while the network is still waking would otherwise fail on a blip
if gh auth status >/dev/null 2>&1 || { sleep "${DF_GH_RETRY_SECONDS:-2}"; gh auth status >/dev/null 2>&1; }; then ok "gh authenticated (pull requests)"; else bad "gh not authenticated (gh auth login)"; fi

if [ "$ENV_TYPE" = compose ]; then
  # both Docker Desktop and OrbStack answer to `docker`; the context says which engine this is
  if docker info >/dev/null 2>&1; then
    dctx="$(docker context show 2>/dev/null | head -1)"
    ok "docker reachable (context ${dctx:-unknown})"
  else bad "docker daemon unreachable: start OrbStack or Docker Desktop"; fi
  if docker compose version >/dev/null 2>&1; then
    cv="$(docker compose version --short 2>/dev/null | sed 's/^v//')"
    # the isolated environments strip published ports with `ports: !reset []`, which needs Compose 2.24
    if [ -n "$cv" ] && [ "$(printf '%s\n2.24.0\n' "$cv" | sort -V | head -1)" != 2.24.0 ]; then bad "docker compose $cv is older than 2.24 (needed to isolate ports): update Docker"
    else ok "docker compose ${cv:-present}"; fi
  else bad "docker compose missing"; fi
elif [ "$ENV_TYPE" = idf ] || [ "$ENV_TYPE" = pio ] || [ "$ENV_TYPE" = qemu ] || [ "$ENV_TYPE" = wokwi ] || [ "$ENV_TYPE" = hil ]; then
  # a firmware environment builds and tests in its pinned toolchain image: docker has to answer and the image be here already,
  # since a pass that pulled several gigabytes would spend its time on that (and a sandboxed one may not reach the registry)
  if ! command -v docker >/dev/null 2>&1; then bad "docker not installed: environment.type $ENV_TYPE builds in a toolchain container (install OrbStack or Docker Desktop)"
  elif ! docker info >/dev/null 2>&1; then bad "docker daemon unreachable: start OrbStack or Docker Desktop (environment.type $ENV_TYPE builds in a toolchain container)"
  else
    dctx="$(docker context show 2>/dev/null | head -1)"
    ok "docker reachable (context ${dctx:-unknown})"
    docker compose version >/dev/null 2>&1 && ok "docker compose present" || bad "docker compose missing: update Docker"
    if fw_image="$(node "$DIR/scripts/config.mjs" firmware-image 2>&1)"; then
      if docker image inspect "$fw_image" >/dev/null 2>&1; then ok "toolchain image $fw_image present"; FW_IMAGE_PRESENT=1
      else bad "toolchain image $fw_image is not on this machine: docker pull $fw_image"; fi
    else bad "no toolchain image: ${fw_image#config: }"; fi
  fi
  # an idf toolchain (idf, qemu, and wokwi building with idf): the release the toolchain really has against environment.idf.version,
  # and Espressif's support for the pinned release
  if [ "$(node "$DIR/scripts/config.mjs" firmware-toolchain 2>/dev/null)" = idf ]; then
    IDF_ARGS=(--repo "$REPO"); [ "$LENIENT" = 1 ] && IDF_ARGS+=(--lenient); [ "${FW_IMAGE_PRESENT:-0}" = 1 ] && IDF_ARGS+=(--image-present)
    while IFS= read -r line; do
      case "$line" in ok*) ok "${line#ok }" ;; warn*) warn "${line#warn }" ;; FAIL*) bad "${line#FAIL }" ;; esac
    done < <(node "$DIR/scripts/idf-support.mjs" doctor "${IDF_ARGS[@]}" 2>/dev/null | sed 's/^ok   */ok /;s/^warn  */warn /;s/^FAIL  */FAIL /')
  fi
  # wokwi: the token the runner passes to each run (its presence, never its value) and the minutes spent against the plan
  if [ "$ENV_TYPE" = wokwi ]; then
    if node "$DIR/scripts/wokwi-run.mjs" token >/dev/null 2>&1; then ok "WOKWI_CLI_TOKEN set (wokwi environment)"
    else bad "WOKWI_CLI_TOKEN not set: a wokwi environment cannot run the simulator (dev-factory settings set secret:WOKWI_CLI_TOKEN, a token from the Wokwi CI dashboard)"; fi
    wline="$(node "$DIR/scripts/wokwi-run.mjs" minutes --lines 2>/dev/null)"
    case "$wline" in ok\ *) ok "${wline#ok }" ;; warn\ *) warn "${wline#warn }" ;; esac
  fi
  # hil: the bench must have a board of the chip (and label) for this repository to claim
  if [ "$ENV_TYPE" = hil ]; then
    bench="$(node "$DIR/scripts/boards.mjs" free --json --chip "$(cfg environment.hil.chip)" --board "$(cfg environment.hil.board)" --project "$(basename "$REPO")" 2>/dev/null)"
    matching="$(printf '%s' "$bench" | node -e 'try{process.stdout.write(String(JSON.parse(require("fs").readFileSync(0,"utf8")).matching))}catch(e){process.stdout.write("0")}')"
    free="$(printf '%s' "$bench" | node -e 'try{process.stdout.write(String(JSON.parse(require("fs").readFileSync(0,"utf8")).free))}catch(e){process.stdout.write("0")}')"
    if [ "$matching" = 0 ]; then bad "no board of the bench matches environment.hil.chip $(cfg environment.hil.chip)$([ -n "$(cfg environment.hil.board)" ] && echo " and environment.hil.board $(cfg environment.hil.board)"): a person registers one with dev-factory boards add (see the Hardware bench section of docs/reference/environments.md)"
    else ok "hardware bench: $matching board(s) match, $free free"; fi
    # a board the recovery ladder could not bring back waits for a person
    offline="$(printf '%s' "$bench" | node -e 'try{process.stdout.write(String(JSON.parse(require("fs").readFileSync(0,"utf8")).offline||0))}catch(e){process.stdout.write("0")}')"
    if [ "$offline" != 0 ]; then warn "hardware bench: $offline board(s) offline after a failed recovery: dev-factory boards list shows why; once fixed, dev-factory boards online --id <id>"; fi
  fi
else
  FW_PROJECTS="$(node "$DIR/scripts/config.mjs" firmware-projects 2>/dev/null || true)"
  if [ -z "$FW_PROJECTS" ]; then ok "environment.type is ${ENV_TYPE:-none}: tests run on the host, no docker needed"
  else ok "environment.type is ${ENV_TYPE:-none}: tests run on the host, the firmware projects of environment.firmware in their toolchain containers"; fi
fi

# A mixed repository (environment.firmware, type none or compose): each firmware project builds in its own pinned toolchain image,
# so docker has to answer (compose checked it above), each image be here already, each folder be in the checkout, and each ESP-IDF
# project's pin be the release its toolchain has and one Espressif still supports. A wokwi project needs the token, a hil project a
# board of its chip.
FW_PROJECTS="${FW_PROJECTS:-}"
[ "$ENV_TYPE" = compose ] && FW_PROJECTS="$(node "$DIR/scripts/config.mjs" firmware-projects 2>/dev/null || true)"
if [ -n "$FW_PROJECTS" ]; then
  fw_docker=1
  if [ "$ENV_TYPE" != compose ]; then
    if ! command -v docker >/dev/null 2>&1; then bad "docker not installed: the firmware projects of environment.firmware build in toolchain containers (install OrbStack or Docker Desktop)"; fw_docker=0
    elif ! docker info >/dev/null 2>&1; then bad "docker daemon unreachable: start OrbStack or Docker Desktop (the firmware projects of environment.firmware build in toolchain containers)"; fw_docker=0
    else
      dctx="$(docker context show 2>/dev/null | head -1)"
      ok "docker reachable (context ${dctx:-unknown})"
      docker compose version >/dev/null 2>&1 && ok "docker compose present" || bad "docker compose missing: update Docker"
    fi
  fi
  us="$(printf '\037')"
  while IFS="$us" read -r p_dir p_type p_tool p_image p_problem p_chip p_board _rest; do
    [ -n "$p_dir" ] || continue
    if [ -d "$REPO/$p_dir" ]; then ok "firmware project $p_dir ($p_type) is a folder of the repository"
    else bad "firmware project $p_dir of environment.firmware is not a folder of $REPO: fix its dir"; fi
    p_present=0
    if [ -n "$p_problem" ]; then bad "firmware project $p_dir: $p_problem"
    elif [ "$fw_docker" = 1 ]; then
      if docker image inspect "$p_image" >/dev/null 2>&1; then ok "firmware project $p_dir: toolchain image $p_image present"; p_present=1
      else bad "firmware project $p_dir: toolchain image $p_image is not on this machine: docker pull $p_image"; fi
    fi
    if [ "$p_tool" = idf ] && [ -z "$p_problem" ]; then
      IDF_ARGS=(--repo "$REPO" --project "$p_dir"); [ "$LENIENT" = 1 ] && IDF_ARGS+=(--lenient); [ "$p_present" = 1 ] && IDF_ARGS+=(--image-present)
      while IFS= read -r line; do
        case "$line" in ok*) ok "$p_dir: ${line#ok }" ;; warn*) warn "$p_dir: ${line#warn }" ;; FAIL*) bad "$p_dir: ${line#FAIL }" ;; esac
      done < <(node "$DIR/scripts/idf-support.mjs" doctor "${IDF_ARGS[@]}" 2>/dev/null | sed 's/^ok   */ok /;s/^warn  */warn /;s/^FAIL  */FAIL /')
    fi
    if [ "$p_type" = wokwi ]; then
      if node "$DIR/scripts/wokwi-run.mjs" token >/dev/null 2>&1; then ok "WOKWI_CLI_TOKEN set (wokwi project $p_dir)"
      else bad "WOKWI_CLI_TOKEN not set: the wokwi project $p_dir cannot run the simulator (dev-factory settings set secret:WOKWI_CLI_TOKEN, a token from the Wokwi CI dashboard)"; fi
    fi
    if [ "$p_type" = hil ]; then
      matching="$(node "$DIR/scripts/boards.mjs" free --json --chip "$p_chip" --board "$p_board" --project "$(basename "$REPO")" 2>/dev/null | node -e 'try{process.stdout.write(String(JSON.parse(require("fs").readFileSync(0,"utf8")).matching))}catch(e){process.stdout.write("0")}')"
      if [ "$matching" = 0 ]; then bad "no board of the bench matches the hil project $p_dir (chip $p_chip${p_board:+, board $p_board}): a person registers one with dev-factory boards add (see the Hardware bench section of docs/reference/environments.md)"
      else ok "hardware bench: $matching board(s) match the hil project $p_dir"; fi
    fi
  done < <(printf '%s\n' "$FW_PROJECTS" | node -e '
    const sep = String.fromCharCode(31);
    for (const l of require("fs").readFileSync(0, "utf8").split("\n").filter(Boolean)) {
      const p = JSON.parse(l), v = (x) => (x == null ? "" : String(x).replace(/[\x00-\x1f]/g, " "));
      console.log([p.dir, p.type, p.toolchain, p.image, p.problem, p.hilChip, p.hilBoard].map(v).join(sep) + sep);
    }')
fi

# the task source: what it needs on this machine
case "$SOURCE" in
  local) ok "task source: local files in $(cfg sources.local.dir)" ;;
  github) ok "task source: GitHub issues (via gh)" ;;
  jira)
    [ -n "${JIRA_API_TOKEN:-}" ] && [ -n "${JIRA_EMAIL:-}" ] && ok "Jira API token set (preflight and unattended runs)" || warn "no JIRA_API_TOKEN/JIRA_EMAIL: the scheduler cannot preflight (set them in .env.local)" ;;
  notion)
    [ -n "${NOTION_TOKEN:-}" ] && ok "Notion token set (preflight and unattended runs)" || warn "no NOTION_TOKEN: the scheduler cannot preflight (set it in .env.local)" ;;
  *) bad "tasks.source '$SOURCE' is not one of local, github, notion, jira" ;;
esac

case "${DF_TAKEOVER:-}" in 1|true|yes|on|TRUE|YES|ON|True|Yes|On) warn "DF_TAKEOVER is on: agents may stop any process, container or simulator that blocks a run (never the shell, Claude or the terminal)" ;; esac
[ -f "$DIR/.env.local" ] && warn "$DIR/.env.local is ignored: secrets are read only from $(df_state_dir)/.env.local (move the values there and delete this file)"

if [ "$CI" = 0 ]; then
  if [ "$(cfg mobile.appDir)" != "" ]; then
    command -v xcrun >/dev/null && xcrun simctl list runtimes 2>/dev/null | grep -q iOS && ok "iOS simulator runtime" || warn "no iOS simulator runtime (mobile lane disabled)"
    command -v maestro >/dev/null && ok "maestro $(maestro --version 2>/dev/null | head -1)" || warn "maestro missing (mobile lane disabled)"
    # Maestro is a Java program: a machine without a runtime fails at the first flow
    if command -v maestro >/dev/null; then java -version >/dev/null 2>&1 && ok "java runtime (Maestro needs one)" || warn "no java runtime: Maestro cannot run a flow (install a JDK)"; fi
    # the Android lane: only reported, since iOS is the default
    SDK="${ANDROID_SDK_ROOT:-${ANDROID_HOME:-$HOME/Library/Android/sdk}}"
    if command -v adb >/dev/null || [ -x "$SDK/platform-tools/adb" ]; then
      ok "Android: adb present"
      { command -v emulator >/dev/null || [ -x "$SDK/emulator/emulator" ]; } && ok "Android: emulator present" || warn "Android: no emulator binary (set ANDROID_SDK_ROOT); the Android lane is disabled"
    else warn "Android SDK not found (adb): the Android lane is disabled; iOS tickets are not affected"; fi
  fi
  # remote QA: every account of every remote environment needs its two variables, by name
  while read -r renv racct; do
    [ -n "$racct" ] || continue
    u="$(printf 'DF_REMOTE_%s_%s_USER' "$renv" "$racct" | tr '[:lower:]-' '[:upper:]_')"; p="$(printf 'DF_REMOTE_%s_%s_PASSWORD' "$renv" "$racct" | tr '[:lower:]-' '[:upper:]_')"
    if [ -n "${!u:-}" ] && [ -n "${!p:-}" ]; then ok "remote QA account $racct for $renv: $u and $p are set"
    else warn "remote QA account $racct for $renv: set $u and $p in $(df_state_dir)/.env.local (a remote ticket cannot sign in without them)"; fi
  done < <(node -e 'try{const c=require("child_process").execFileSync("node",[process.argv[1],"get","environments"],{encoding:"utf8"});for(const [n,e] of Object.entries(JSON.parse(c)))for(const a of e?.remote?.accounts??[])console.log(n,a)}catch(e){}' "$DIR/scripts/config.mjs")
  ENVF="$(df_state_dir)/.env.local"
  if [ -f "$ENVF" ]; then
    ok "$ENVF present"
    [ "$(stat -f %Lp "$ENVF" 2>/dev/null || stat -c %a "$ENVF" 2>/dev/null)" = 600 ] || warn "$ENVF should be mode 600 (chmod 600 $ENVF)"
  else warn "$ENVF missing (only needed for unattended runs and tracker API tokens; copy .env.example from the plugin)"; fi
else
  if [ -n "${CLAUDE_CODE_OAUTH_TOKEN:-}${ANTHROPIC_API_KEY:-}" ]; then ok "claude credential in env"
  elif [ "${CLAUDE_CODE_REMOTE:-}" = true ]; then ok "Claude Code on the web supplies the login"
  else bad "no CLAUDE_CODE_OAUTH_TOKEN or ANTHROPIC_API_KEY (claude setup-token; in GitHub Actions a repository secret)"; fi
fi

for pl in $(node -e 'for(const x of require(process.argv[1]).plugins) if(x.required) console.log(x.id)' "$DIR/plugins.json"); do
  claude plugin list 2>/dev/null | grep -q "$pl" && ok "plugin $pl" || bad "plugin $pl not installed (claude plugin install superpowers@claude-plugins-official, or: dev-factory install --apply)"
done

# optional plugins are reported, not required: say what a missing one costs and how to add it
for pl in $(node -e 'for(const x of require(process.argv[1]).plugins) if(!x.required) console.log(x.id)' "$DIR/plugins.json"); do
  claude plugin list 2>/dev/null | grep -q "$pl" && ok "optional plugin $pl" || warn "optional plugin $pl is not installed (dev-factory install --apply installs it; DF_INSTALL_OPTIONAL=0 skips optional plugins)"
done

# a scheduled job needs a real terminal type and a UTF-8 locale (project scripts that call tput or pod install fail without them)
if [ "$(uname)" = Darwin ] && [ "$CI" = 0 ]; then
  for job in tick improve; do
    pl="$HOME/Library/LaunchAgents/com.dev-factory.$(df_slug "$REPO").$job.plist"
    [ -f "$pl" ] || continue
    miss=""
    for k in TERM LANG LC_ALL; do grep -q "<key>$k</key>" "$pl" || miss="$miss $k"; done
    grep -A1 '<key>WorkingDirectory</key>' "$pl" | grep -q "$(df_state_dir)" || miss="$miss WorkingDirectory"
    [ -z "$miss" ] && ok "scheduled job $job has TERM, LANG, LC_ALL and the state folder as working directory" || warn "the installed $job job lacks:$miss (dev-factory install --apply --load renders it again)"
  done
fi
alert="$(node "$DIR/scripts/preflight-alert.mjs" show 2>/dev/null)"
[ -z "$alert" ] || warn "$alert"

# the subscription usage the scheduler sizes passes by: a doctor run is the owner's, so it may probe (usage.mjs refresh, which skips a snapshot
# younger than usage.pollMinutes), then reads what is on record. Only warnings: with no usage figure the scheduler runs one task at a time.
[ "$(cfg usage.enabled)" = false ] || node "$DIR/scripts/usage.mjs" refresh >/dev/null 2>&1
while IFS= read -r line; do
  case "$line" in ok*) ok "${line#ok }" ;; warn*) warn "${line#warn }" ;; esac
done < <(node "$DIR/scripts/usage.mjs" report --doctor 2>/dev/null)

# MCP servers are all optional: report what is in use, wherever it is configured, and say what a missing one costs
MCP_FILE="${DF_MCP_FILE:-$REPO/.mcp.json}"
MCP_ARGS=(); [ "$LENIENT" = 1 ] && MCP_ARGS=(--lenient)
# before a pass (--ci) a server Claude does not list is started from the generated .devfactory/mcp.json, so it is not missing
[ "$CI" = 1 ] && MCP_ARGS+=(--pass)
while IFS= read -r line; do
  case "$line" in ok*) ok "${line#ok }" ;; warn*) warn "${line#warn }" ;; FAIL*) bad "${line#FAIL }" ;; esac
done < <(DF_MCP_FILE="$MCP_FILE" node "$DIR/scripts/mcp.mjs" doctor ${MCP_ARGS[@]+"${MCP_ARGS[@]}"} 2>/dev/null | sed 's/^ok   */ok /;s/^warn  */warn /;s/^FAIL  */FAIL /')
# the variables the servers in use read: one line each, set or empty (never the value)
while IFS= read -r line; do
  case "$line" in ok*) ok "${line#ok }" ;; warn*) warn "${line#warn }" ;; FAIL*) bad "${line#FAIL }" ;; esac
done < <(node "$DIR/scripts/mcp.mjs" secrets --lines ${MCP_ARGS[@]+"${MCP_ARGS[@]}"} 2>/dev/null | sed 's/^ok   */ok /;s/^warn  */warn /;s/^FAIL  */FAIL /')
# a Context7 key the server is started with but Context7 refuses shows as connected in claude mcp list: one library search proves
# it. Before a scheduled pass (--ci, which passes --pass and --lenient) a good answer is reused for six hours, and a refused key is a
# warning: the agents lose their docs, the pass still runs
while IFS= read -r line; do
  case "$line" in ok*) ok "${line#ok }" ;; warn*) warn "${line#warn }" ;; FAIL*) bad "${line#FAIL }" ;; esac
done < <(node "$DIR/scripts/context7-check.mjs" doctor ${MCP_ARGS[@]+"${MCP_ARGS[@]}"} 2>/dev/null | sed 's/^ok   */ok /;s/^warn  */warn /;s/^FAIL  */FAIL /')
# a device telemetry source (telemetry.device.source): its token is set; a doctor run by hand also makes one small read to prove it,
# a pass's doctor (--ci) never reaches the source, and a missing token only warns there (only post-merge validation needs it)
DT_ARGS=(); [ "$LENIENT" = 1 ] && DT_ARGS+=(--lenient); [ "$CI" = 0 ] && DT_ARGS+=(--live)
while IFS= read -r line; do
  case "$line" in ok*) ok "${line#ok }" ;; warn*) warn "${line#warn }" ;; FAIL*) bad "${line#FAIL }" ;; esac
done < <(node "$DIR/scripts/device-telemetry.mjs" doctor ${DT_ARGS[@]+"${DT_ARGS[@]}"} 2>/dev/null)
# the first problem goes in the FAIL line itself, so a pass alert (which quotes the first FAIL) names the bad key
vout="$(node "$DIR/scripts/config.mjs" validate 2>&1)"; vrc=$?
vproblems="$(printf '%s\n' "$vout" | grep -v '^note: ' | grep -v '^config: ok$' | grep -v '^$')"
if [ "$vrc" -eq 0 ]; then ok "config.json valid"
else
  bad "config.json invalid: $(printf '%s\n' "$vproblems" | head -n 1) (dev-factory config validate)"
  printf '%s\n' "$vproblems" | tail -n +2 | while IFS= read -r line; do [ -n "$line" ] && printf 'FAIL  config: %s\n' "$line"; done
fi
while IFS= read -r line; do
  case "$line" in note:*) warn "${line#note: }" ;; esac
done <<EOF
$vout
EOF
# the model and effort of every operation and where each comes from; xhigh or max is a warning, since Claude Code may lower it.
# When validate failed it has named every bad value already, so the rows that repeat it are left out.
while IFS= read -r line; do
  case "$line" in ok*) ok "${line#ok }" ;; warn*) warn "${line#warn }" ;; FAIL*) [ "$vrc" -eq 0 ] && bad "${line#FAIL }" ;; esac
done < <(node "$DIR/scripts/config.mjs" models --doctor 2>/dev/null | sed 's/^ok   */ok /;s/^warn  */warn /;s/^FAIL  */FAIL /')
bash "$DIR/scripts/lint-vocabulary.sh" >/dev/null && ok "vocabulary lint" || bad "vocabulary lint"
exit $fail
