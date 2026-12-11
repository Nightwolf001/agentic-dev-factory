#!/usr/bin/env bash
# Isolated e2e environment per worktree, described by the `environment` block of the config:
#   type none      no environment: up/verify/down only record that, for repositories whose tests run on the host
#   type compose   a docker compose project named df-<key>: build, up, the `setup` commands inside `service`, a
#                  readiness poll of `pingUrl`, and an optional `processCheck` command that must exit 0
#   type idf, pio  the same compose project, from a compose file this script writes (.dev-factory/compose.fw.yml): one service,
#                  fw, running the pinned toolchain image (`config.mjs firmware-image`) with the worktree mounted at /project.
#                  Builds and host tests run there, so they never depend on a tool install or export script on this machine.
#                  Nothing is built and no port is published; verify also checks the toolchain answers (idf: the pinned version)
#   type qemu      the idf container, plus Espressif's QEMU for environment.qemu.target (installed into the container by up with
#                  idf_tools.py when the image lacks it, never under this machine's ~/.espressif); verify checks it answers
#   type wokwi     the idf (or environment.wokwi.toolchain pio) container, plus wokwi-cli at environment.wokwi.cliVersion (downloaded
#                  into the container by up). The token stays out of the container: scripts/wokwi-run.mjs passes it to the one
#                  run it starts and logs that run's minutes; verify checks the CLI answers and that the token is there to pass
#   type hil       the idf (or environment.hil.toolchain pio) container, plus a dev board of the bench (scripts/boards.mjs): up
#                  claims a free registered board matching environment.hil.chip (and environment.hil.board, a label or id) that
#                  is plugged in, under its machine-wide lock, and records it in env.json as boardLock {id, chip, port, usbSerial};
#                  no board free is exit 75, like the other caps. down (and scripts/cleanup.mjs) gives the board back; verify
#                  checks the lock folder still names this worktree. Flashing it is the flasher role's alone (firmware-guard.mjs)
#   environment.firmware (type none or compose: a repository that also holds firmware, one project per folder): the projects this
#                  task touches (--firmware DIR[,DIR], else run.json's firmwareProjects, which lane.mjs records) each get a toolchain
#                  service of their own, fw-<folder slug>, in .dev-factory/compose.fw.yml, in the same df-<key> project as the compose
#                  stack (with none, that file is the whole project). Each is the service its type above would run, on its own image
#                  and settings (the project's blocks over the repository's), with the worktree mounted at /project; env.json records
#                  each project's exec under `firmware`. A task that touches no project starts what it always did. A hil project
#                  claims its board as a hil environment does
#
#   e2e-env.sh up     [--worktree DIR] --key KEY [--ports canonical|direct|none] [--device] [--firmware DIR[,DIR]]   start and verify
#   e2e-env.sh verify [--worktree DIR]                        re-check the environment contract
#   e2e-env.sh down   [--worktree DIR]                        down -v and forget
#   e2e-env.sh sweep                                          remove df-* projects with no live owner
#
# --ports none (default) strips every published host port: services talk over the compose
# network, so any number of worktrees can coexist, but nothing on the host (a Playwright browser
# included) can reach the stack. --ports canonical keeps the published ports so the host can
# reach environment.webBaseUrl like a developer does; it takes a machine-wide lock, one such
# environment per Mac. --device alone implies canonical because the mobile app has the ports baked in.
# --ports direct strips the published ports as none does, and records the stack's own address instead: environment.webBaseUrl
# with its host replaced by environment.directHost ({service}.{project}.orb.local by default, the name an engine such as
# OrbStack gives each container). up probes that address itself from this machine (pingUrl stays the check inside the
# service) and counts any HTTP answer below 500 as reachable; no connection or a 5xx until the ready timeout fails, with no
# fallback. No lock: any number of direct environments coexist (they still count against the cap).
# --ports direct --device is the same stack for a simulator or an emulator: mode device, ports direct. An iOS simulator
# and this Mac resolve the name; an Android emulator's DNS cannot, so up also reads the IP address of the service's container,
# probes it the same way, and records it as directIp and directIpUrl (the base address with the IP as its host) beside webBaseUrl.
# Both hosts are in env.json's hosts, and mobile-env.sh picks the address for its platform.
#
# environment.hosts (name -> loopback or private address) becomes an extra_hosts entry on every service of the override, so the
# stack resolves those names; qa.mjs probe may reach a listed name while this machine resolves it to a private address.
#
# Remote QA: `up --remote ENV [--account NAME] [--device]` starts nothing. It checks that the deployed address in
# environments.ENV.remote.url answers, and records mode remote in env.json with the NAMES of the variables that hold the QA
# account (DF_REMOTE_<ENV>_<ACCOUNT>_USER and _PASSWORD, set by the owner in the state folder's .env.local), never their values.
# `down` only forgets the record; `verify` checks the address again. With --device the mobile lane runs against it.
#
# With DF_TAKEOVER=1 (the owner's, see scripts/takeover.mjs) busy canonical ports are freed by scripts/cleanup.mjs instead of refusing.
#
# Exit codes: 0 ok, 1 failure, 75 refused (cap or device lock held; retry on a later pass), 78 the mobile lane's native build
# failed (the machine or the build settings, not the ticket: the pass blocks at once).
set -uo pipefail

SELF_DIR="$(cd "$(dirname "$0")" && pwd)"
STATE_DIR="${DF_STATE_DIR:-$HOME/.dev-factory}"
# Host ports belong to the machine, not to one repository: a repository's own state folder (~/.dev-factory/<slug>) keeps the ports
# lock in the machine folder above it, so two repositories never publish the same canonical ports at once.
PORTS_DIR="$STATE_DIR"; [ "$(dirname "$STATE_DIR")" = "$HOME/.dev-factory" ] && PORTS_DIR="$HOME/.dev-factory"
# How many stacks may be live at once: one per task a pass builds (caps.maxConcurrent), and never fewer than 2, so a resumed task's
# stack and a fresh one fit beside each other even at the default of one task. DF_MAX_STACKS overrides it as given.
# The settings this script reads, in one start of node.
. "$SELF_DIR/settings-once.sh"
settings_load caps.maxConcurrent environment.type environment.firmware environment.composeFile environment.service environment.user \
  environment.pingUrl environment.webBaseUrl environment.processCheck environment.readyTimeout environment.checkTimeout \
  environment.directEnv environment.directHost environment.hosts environment.submodules environment.setup environment.idf.version \
  environment.qemu.target environment.wokwi.toolchain environment.wokwi.cliVersion environment.hil.toolchain environment.hil.chip \
  environment.hil.board environment.hil.python
MAX_STACKS="${DF_MAX_STACKS:-}"
if [ -z "$MAX_STACKS" ]; then
  MAX_STACKS="$(setting caps.maxConcurrent)"
  case "$MAX_STACKS" in ''|*[!0-9]*) MAX_STACKS=2 ;; esac
  [ "$MAX_STACKS" -lt 2 ] && MAX_STACKS=2
fi

# one value of the environment block; empty when unset
cfg() { setting "environment.$1"; }
ENV_TYPE="$(cfg type)"; ENV_TYPE="${ENV_TYPE:-none}"
# a firmware toolchain environment: its one service is always fw, and it serves nothing a ping could reach
FW=""; case "$ENV_TYPE" in idf|pio|qemu|wokwi|hil) FW="$ENV_TYPE" ;; esac
# the declared firmware projects of a mixed repository (environment.firmware, type none or compose), one JSON line each
FW_DECLARED=""
if [ -z "$FW" ]; then
  case "$(cfg firmware)" in ''|'[]') ;; *) FW_DECLARED="$(node "$SELF_DIR/config.mjs" firmware-projects 2>/dev/null || true)" ;; esac
fi
# what it builds with: idf or pio (qemu is ESP-IDF's own support, so idf; wokwi and hil are environment.<type>.toolchain, idf by default)
FW_TOOL=""
case "$FW" in idf|qemu) FW_TOOL=idf ;; pio) FW_TOOL=pio ;; wokwi|hil) FW_TOOL="$(cfg "$FW.toolchain")"; FW_TOOL="${FW_TOOL:-idf}" ;; esac
COMPOSE_REL="$(cfg composeFile)"; COMPOSE_REL="${COMPOSE_REL:-.devcontainer/docker-compose.yml}"
SERVICE="$(cfg service)"; SERVICE="${SERVICE:-app}"
[ -n "$FW" ] && SERVICE=fw
SERVICE_USER="$(cfg user)"
PING_URL="${DF_PING_URL:-$(cfg pingUrl)}"
[ -n "$FW" ] && PING_URL=""
WEB_BASE_URL="$(cfg webBaseUrl)"
PROCESS_CHECK="$(cfg processCheck)"
# type none serves nothing either: its only stack is the toolchain services of a mixed repository
[ "$ENV_TYPE" = none ] && { PING_URL=""; PROCESS_CHECK=""; }
# seconds to wait for a fresh stack to answer: DF_READY_TIMEOUT, else environment.readyTimeout, else 900 (a first start installs dependencies)
READY_TIMEOUT="${DF_READY_TIMEOUT:-$(cfg readyTimeout)}"; READY_TIMEOUT="${READY_TIMEOUT:-900}"
# seconds one run of the process check may take (bounded only where a `timeout` command exists), and the pause between runs
CHECK_TIMEOUT="$(cfg checkTimeout)"; CHECK_TIMEOUT="${CHECK_TIMEOUT:-120}"
CHECK_INTERVAL="${DF_CHECK_INTERVAL:-5}"; case "$CHECK_INTERVAL" in ''|*[!0-9]*) CHECK_INTERVAL=5 ;; esac
# `exec -T [-u user] service` as an array, so a user or service name with an odd character stays one word. Every call also
# gets </dev/null where it is not meant to read: `exec -T` reads standard input, and a loop over steps feeds it the steps.
EXEC_ARGS=(exec -T)
[ -n "$SERVICE_USER" ] && EXEC_ARGS+=(-u "$SERVICE_USER")
EXEC_ARGS+=("$SERVICE")

# While `up` runs, a failure also leaves .dev-factory/env-failure.json: {step, exitCode, reason, tail}. The pass compares its step
# and reason to tell a repeated failure from a new one; the last line of the output cannot, as the teardown often prints last.
# STEP names the phase, FAIL_CODE the exit code behind the failure (1 when none) and FAIL_TAIL a file whose last lines are the tail.
UP_RUNNING=0; STEP=""; FAIL_CODE=""; FAIL_TAIL=""; TAIL_LINES=30; SETUP_FAILED=""
write_failure() { # write_failure STEP CODE REASON [TAILFILE]
  mkdir -p "$RUN_DIR" 2>/dev/null || return 0
  DF_F_FILE="$RUN_DIR/env-failure.json" DF_F_STEP="$1" DF_F_CODE="$2" DF_F_REASON="$3" DF_F_TAIL="${4:-}" DF_F_LINES="$TAIL_LINES" node -e '
    const fs = require("fs"), e = process.env;
    let tail = "";
    try { if (e.DF_F_TAIL) tail = fs.readFileSync(e.DF_F_TAIL, "utf8").replace(/\n+$/, "").split("\n").slice(-Number(e.DF_F_LINES)).join("\n"); } catch (x) {}
    const code = /^[0-9]+$/.test(e.DF_F_CODE) ? Number(e.DF_F_CODE) : null;
    fs.writeFileSync(e.DF_F_FILE, JSON.stringify({ step: e.DF_F_STEP || "up", exitCode: code, reason: e.DF_F_REASON, tail }, null, 2));' 2>/dev/null || true
}
die()  { echo "e2e-env: $*" >&2; [ "$UP_RUNNING" = 1 ] && write_failure "$STEP" "${FAIL_CODE:-1}" "$*" "$FAIL_TAIL"; exit 1; }
refuse() { echo "e2e-env: $*" >&2; exit 75; }
log()  { echo "e2e-env: $*" >&2; }
# exit_meaning CODE: what an exit code says about how a command ended
exit_meaning() {
  case "$1" in
    137) printf 'killed (likely out of memory)' ;;
    143) printf 'terminated' ;;
    130) printf 'interrupted' ;;
    124) printf 'timed out' ;;
    *) printf 'exit %s' "$1" ;;
  esac
}

cmd="${1:-}"; [ -n "$cmd" ] && shift
WORKTREE="$(pwd)"; KEY=""; DEVICE=0; PORTS=none; PORTS_FLAG=""; REMOTE=""; ACCOUNT=""; FW_FLAG=""; FW_FLAG_SET=""
while [ $# -gt 0 ]; do
  case "$1" in
    --worktree) WORKTREE="$(cd "$2" && pwd)"; shift 2 ;;
    --key) KEY="$2"; shift 2 ;;
    --device) DEVICE=1; shift ;;
    --remote) REMOTE="${2:-}"; shift 2 ;;
    --account) ACCOUNT="${2:-}"; shift 2 ;;
    --firmware) FW_FLAG="${2:-}"; FW_FLAG_SET=1; shift 2 ;;
    --ports) case "${2:-}" in canonical|direct|none) PORTS="$2"; PORTS_FLAG="$2" ;; *) die "--ports must be canonical, direct or none" ;; esac; shift 2 ;;
    *) die "unknown argument: $1" ;;
  esac
done
# --device keeps the canonical ports (the app has them baked in) unless --ports direct asks for the stack's own address, in either order
if [ "$DEVICE" = 1 ] && [ "$PORTS_FLAG" != direct ]; then PORTS=canonical; fi
# a toolchain container serves nothing: no ports to publish or lock, and no app for a device lane
if [ -n "$FW" ] && [ -z "$REMOTE" ]; then
  [ "$DEVICE" = 1 ] && die "environment.type $FW has no device lane: --device is for a mobile app"
  [ "$PORTS" != none ] && log "environment.type $FW publishes no ports: --ports $PORTS is ignored"
  PORTS=none
fi

# the remote environment and account name reach variable names and config paths: letters, digits, - and _ only
if [ -n "$REMOTE" ] && ! printf '%s' "$REMOTE" | grep -Eq '^[A-Za-z0-9_-]+$'; then die "--remote must be an environment name (letters, digits, - and _)"; fi
if [ -n "$ACCOUNT" ] && { [ -z "$REMOTE" ] || ! printf '%s' "$ACCOUNT" | grep -Eq '^[A-Za-z0-9_-]+$'; }; then die "--account names a QA account of a --remote environment (letters, digits, - and _)"; fi

# the key reaches node -e snippets and docker project names: accept only a task key
if [ -n "$KEY" ] && ! printf '%s' "$KEY" | grep -Eq '^[A-Za-z][A-Za-z0-9]*-[0-9]+$'; then die "--key must look like TASK-123 (got '$KEY')"; fi

RUN_DIR="$WORKTREE/.dev-factory"
ENV_JSON="$RUN_DIR/env.json"
COMPOSE_FILE="$WORKTREE/$COMPOSE_REL"
OVERRIDE="$RUN_DIR/compose.override.yml"
FW_FILE="$RUN_DIR/compose.fw.yml"
[ -n "$FW" ] && COMPOSE_FILE="$FW_FILE"
FW_IMAGE=""

project_for() { echo "df-$(echo "$1" | tr '[:upper:]' '[:lower:]' | sed 's/[^a-z0-9_-]/-/g')"; }
# Values reach node as arguments and environment, never as text inside the program: a path or a setting with a quote in it must not
# become code. (A recorded value is data the run wrote; the script that reads it is the scheduler's.)
env_get() { ENV_JSON="$ENV_JSON" node -e "try{const j=JSON.parse(require('fs').readFileSync(process.env.ENV_JSON,'utf8'));process.stdout.write(String(j[process.argv[1]]??''))}catch(e){}" "$1"; }
# write_env key=value ...: the environment record, in the order given, with the time it was made
write_env() {
  ENV_JSON="$ENV_JSON" node -e 'const o={};for(const a of process.argv.slice(1)){const i=a.indexOf("=");o[a.slice(0,i)]=a.slice(i+1)}o.createdAt=new Date().toISOString();require("fs").writeFileSync(process.env.ENV_JSON,JSON.stringify(o,null,2))' "$@"
}
# a project name this script can have made: refuse to take down anything else, whatever env.json says
valid_project() { printf '%s' "$1" | grep -Eq '^df-[a-z0-9_-]+$'; }
env_get_path() { ENV_JSON="$ENV_JSON" node -e "try{const j=JSON.parse(require('fs').readFileSync(process.env.ENV_JSON,'utf8'));process.stdout.write(String(process.argv[1].split('.').reduce((o,k)=>o==null?undefined:o[k],j)??''))}catch(e){}" "$1"; }

# the -f arguments: the compose file, and the override when there is one (a firmware stack's file is written whole, so a
# leftover override from a compose type is never laid over it). A mixed repository adds its toolchain services' file when this
# task has one; with type none that file is the whole project.
compose_files() {
  if [ -n "$FW" ]; then COMPOSE_ARGS=(-f "$COMPOSE_FILE"); return 0; fi
  if [ "$ENV_TYPE" = none ]; then COMPOSE_ARGS=(-f "$FW_FILE"); return 0; fi
  COMPOSE_ARGS=(-f "$COMPOSE_FILE"); [ -f "$OVERRIDE" ] && COMPOSE_ARGS+=(-f "$OVERRIDE")
  [ -n "$FW_DECLARED" ] && [ -f "$FW_FILE" ] && COMPOSE_ARGS+=(-f "$FW_FILE")
  return 0
}
compose() { # compose <args...> using the recorded project
  local project="$1"; shift
  compose_files
  docker compose "${COMPOSE_ARGS[@]}" -p "$project" "$@"
}

# direct_env_lines DIRECT_URL: the YAML lines (under the service's `environment:`) for environment.directEnv, with {host} (the direct
# address's host name) and {origin} (its scheme, host and port) filled in. Values are written as text: compose interpolates $, so each
# becomes $$, and \ and " are escaped for the YAML double-quoted string. Exit 1, saying why, when the setting is not a map of names to text.
direct_env_lines() {
  node -e '
    const [raw, direct] = process.argv.slice(1);
    let map;
    try { map = JSON.parse(raw || "{}"); } catch (e) { map = null; }
    const ok = map && typeof map === "object" && !Array.isArray(map) && Object.entries(map).every(([k, v]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(k) && typeof v === "string" && !/[\0-\x1f\x7f]/.test(v));
    if (!ok) { console.error("environment.directEnv must map variable names (letters, digits and _) to text"); process.exit(1); }
    const u = new URL(direct);
    for (const [k, v] of Object.entries(map)) {
      const val = v.replaceAll("{host}", u.hostname).replaceAll("{origin}", u.origin).replace(/\$/g, "$$$$").replace(/\\/g, "\\\\").replace(/"/g, "\\\"");
      console.log("      " + k + ": \"" + val + "\"");
    }' "$(cfg directEnv)" "$1"
}

# hosts_lines: the YAML lines (under a service's `extra_hosts:`) for environment.hosts, one `- "name:address"` each (the list form,
# which compose merges with a list the compose file may already have). The check
# config.mjs validate makes is made again here, with the same test: a name is a host name and the address a loopback or private one,
# so the stack is never pointed at an address outside this machine or its private network. Exit 1, saying why, otherwise.
hosts_lines() {
  node -e '
    const [lib, raw] = process.argv.slice(1);
    import(require("url").pathToFileURL(lib).href).then(({ isPrivateAddress }) => {
      let map;
      try { map = JSON.parse(raw || "{}"); } catch (e) { map = null; }
      const name = /^(?=.{1,253}$)[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/;
      const ok = map && typeof map === "object" && !Array.isArray(map) &&
        Object.entries(map).every(([k, v]) => name.test(k) && !/^[0-9.]+$/.test(k) && isPrivateAddress(v));
      if (!ok) { console.error("environment.hosts must map host names to loopback or private addresses"); process.exit(1); }
      for (const [k, v] of Object.entries(map)) console.log("      - \"" + k + ":" + v + "\"");
    });' "$SELF_DIR/probe-lib.mjs" "$(cfg hosts)"
}

# Writes the override: no host ports and labels on every service, so isolated environments never collide on host ports and
# every object this script owns can be found by label. The owner (the pid mark_live records) and the worktree are labels too:
# a sweep run from another state folder has no live/ file for the stack, but it can read who owns it from the stack itself.
# environment.directEnv goes to environment.service of a direct stack, whose address it names, and to no other service or mode.
write_override() { # write_override [DIRECT_URL]
  mkdir -p "$RUN_DIR"
  local services owner wt env_lines="" host_lines=""
  if [ -n "$(cfg hosts | tr -d '{} \n')" ]; then
    host_lines="$(hosts_lines)" || die "environment.hosts is not usable (see above)"
  fi
  if [ "$PORTS" = direct ] && [ -n "${1:-}" ] && [ -n "$(cfg directEnv | tr -d '{} \n')" ]; then
    env_lines="$(direct_env_lines "$1")" || die "environment.directEnv is not usable (see above)"
  fi
  services="$(docker compose -f "$COMPOSE_FILE" config --services)" || die "compose file does not render"
  owner="${DF_OWNER_PID:-$PPID}"
  # compose interpolates every value of every -f file, so a literal $ is written $$; then, inside a YAML double-quoted string, \ and " are escaped
  wt="$(printf '%s' "$WORKTREE" | sed -e 's/\$/$$/g' -e 's/\\/\\\\/g' -e 's/"/\\"/g')"
  {
    echo "services:"
    for s in $services; do
      echo "  $s:"
      echo "    labels:"
      echo "      dev-factory: \"1\""
      echo "      dev-factory.owner: \"$owner\""
      echo "      dev-factory.worktree: \"$wt\""
      case "$PORTS" in none|direct) echo "    ports: !reset []" ;; esac
      if [ -n "$env_lines" ] && [ "$s" = "$SERVICE" ]; then echo "    environment:"; printf '%s\n' "$env_lines"; fi
      if [ -n "$host_lines" ]; then echo "    extra_hosts:"; printf '%s\n' "$host_lines"; fi
    done
  } > "$OVERRIDE"
}

# The compose file of a firmware stack, written whole: one service, fw, on the pinned image (pulled by up, so compose never
# fetches another), kept running by `tail -f /dev/null` in place of the image's entrypoint (a tool's entrypoint, such as pio,
# would exit at once), with init so it stops at once. The worktree is mounted at /project, the working directory, and the same
# owner and worktree labels as the override's let a sweep from any state folder tell who owns it. An idf image's tools are put
# on PATH by /opt/esp/entrypoint.sh, which every command runs through (FW_ENTRY). Git's own environment settings let it read the mount,
# not the image's IDF_GIT_SAFE_DIR: with that the entrypoint runs `git config` in /project, and git stops there (exit 128), because a
# worktree's .git file points at the repository's .git folder, which is outside the mount.
fw_service_yaml() { # fw_service_yaml SERVICE IMAGE TOOLCHAIN: one toolchain service of the compose file
  local owner wt
  owner="${DF_OWNER_PID:-$PPID}"
  wt="$(printf '%s' "$WORKTREE" | sed -e 's/\$/$$/g' -e 's/\\/\\\\/g' -e 's/"/\\"/g')"
  echo "  $1:"
  echo "    image: \"$2\""
  echo "    pull_policy: never"
  echo "    entrypoint: [\"tail\", \"-f\", \"/dev/null\"]"
  echo "    init: true"
  echo "    working_dir: /project"
  echo "    volumes:"
  echo "      - type: bind"
  echo "        source: \"$wt\""
  echo "        target: /project"
  if [ "$3" = idf ]; then echo "    environment:"; echo "      GIT_CONFIG_COUNT: \"1\""; echo "      GIT_CONFIG_KEY_0: \"safe.directory\""; echo "      GIT_CONFIG_VALUE_0: \"/project\""; fi
  echo "    labels:"
  echo "      dev-factory: \"1\""
  echo "      dev-factory.owner: \"$owner\""
  echo "      dev-factory.worktree: \"$wt\""
}
write_fw_compose() {
  mkdir -p "$RUN_DIR"
  if [ -n "$FW" ]; then
    {
      echo "# written by dev-factory (scripts/e2e-env.sh) for environment.type $FW; changed only through the settings"
      echo "services:"
      fw_service_yaml fw "$FW_IMAGE" "$FW_TOOL"
    } > "$COMPOSE_FILE"
    rm -f "$OVERRIDE"
    return 0
  fi
  # a mixed repository: one service per firmware project this task touches, each on its own image, the whole worktree mounted so a
  # project can include a folder beside it (a header shared with the server)
  local i=0
  {
    echo "# written by dev-factory (scripts/e2e-env.sh) for the firmware projects of environment.firmware this task touches"
    echo "services:"
    while [ "$i" -lt "$MIX_N" ]; do fw_service_yaml "${P_SVC[$i]}" "${P_IMAGE[$i]}" "${P_TOOL[$i]}"; i=$((i + 1)); done
  } > "$FW_FILE"
}
# what a command inside fw runs through: the idf image's entrypoint, which sources export.sh; nothing for pio
FW_ENTRY=""; [ "$FW_TOOL" = idf ] && FW_ENTRY=/opt/esp/entrypoint.sh
# the toolchain service the checks and installs below run in, as whom, and the release it must report: fw and the repository's
# settings, or one project of a mixed repository (use_project). environment.user is the compose stack's; a project's toolchain image
# runs as its own user.
FW_SVC=fw; FW_USER="$SERVICE_USER"; FW_IDF_WANT="$(cfg idf.version)"; FW_PROJECT=""
FW_EXEC=(exec -T); [ -n "$FW_USER" ] && FW_EXEC+=(-u "$FW_USER"); FW_EXEC+=("$FW_SVC")

# The QEMU a qemu environment runs: the C3 is a RISC-V core, the other chips Espressif's QEMU emulates are Xtensa (config.mjs
# QEMU_TARGETS; validate refuses any other target)
QEMU_TARGET=""; QEMU_ARCH=""
if [ "$FW" = qemu ]; then
  QEMU_TARGET="$(cfg qemu.target)"
  case "$QEMU_TARGET" in esp32c3) QEMU_ARCH=riscv32 ;; *) QEMU_ARCH=xtensa ;; esac
fi
WOKWI_CLI_VERSION=""; [ "$FW" = wokwi ] && { WOKWI_CLI_VERSION="$(cfg wokwi.cliVersion)"; WOKWI_CLI_VERSION="${WOKWI_CLI_VERSION#v}"; }
HIL_CHIP=""; HIL_BOARD=""; [ "$FW" = hil ] && { HIL_CHIP="$(cfg hil.chip)"; HIL_BOARD="$(cfg hil.board)"; }

# ---- The firmware projects of a mixed repository ----
# MIX_N projects, index by index in P_DIR, P_SVC, P_TYPE, P_TOOL, P_IMAGE, P_PROBLEM, P_QEMU, P_WOKWI, P_CHIP, P_BOARD and P_IDFV,
# as config.mjs firmware-projects resolves them (each project's settings over the repository's). Arrays of one value per index, as
# bash 3.2 has no associative arrays.
MIX_N=0
P_DIR=(); P_SVC=(); P_TYPE=(); P_TOOL=(); P_IMAGE=(); P_PROBLEM=(); P_QEMU=(); P_WOKWI=(); P_CHIP=(); P_BOARD=(); P_IDFV=()
# load_projects DIRS: the projects named (a comma list) into the arrays; 1, with the reason on stderr, when one is not declared
load_projects() {
  local lines line us; us="$(printf '\037')"
  MIX_N=0; P_DIR=(); P_SVC=(); P_TYPE=(); P_TOOL=(); P_IMAGE=(); P_PROBLEM=(); P_QEMU=(); P_WOKWI=(); P_CHIP=(); P_BOARD=(); P_IDFV=()
  [ -n "$1" ] || return 0
  lines="$(node "$SELF_DIR/config.mjs" firmware-projects --dirs "$1" 2>&1)" || { printf '%s\n' "${lines#config: }" >&2; return 1; }
  lines="$(printf '%s\n' "$lines" | node -e '
    const sep = String.fromCharCode(31);
    for (const l of require("fs").readFileSync(0, "utf8").split("\n").filter(Boolean)) {
      const p = JSON.parse(l), v = (x) => (x == null ? "" : String(x).replace(/[\x00-\x1f]/g, " "));
      console.log([p.dir, p.service, p.type, p.toolchain, p.image, p.problem, p.qemuTarget, p.wokwiCli, p.hilChip, p.hilBoard, p.idfVersion].map(v).join(sep) + sep);
    }')" || return 1
  while IFS="$us" read -r P_DIR[$MIX_N] P_SVC[$MIX_N] P_TYPE[$MIX_N] P_TOOL[$MIX_N] P_IMAGE[$MIX_N] P_PROBLEM[$MIX_N] P_QEMU[$MIX_N] P_WOKWI[$MIX_N] P_CHIP[$MIX_N] P_BOARD[$MIX_N] P_IDFV[$MIX_N] _rest; do
    MIX_N=$((MIX_N + 1))
  done <<EOF_PROJECTS
$lines
EOF_PROJECTS
  # a here-document of an empty string is one empty line
  [ "$MIX_N" = 1 ] && [ -z "${P_DIR[0]}" ] && MIX_N=0
  return 0
}
# use_project I: the globals the toolchain functions read (FW, FW_TOOL, FW_ENTRY, FW_SVC, FW_EXEC, QEMU_*, WOKWI_CLI_VERSION, HIL_*,
# FW_IDF_WANT, FW_PROJECT) set to project I's
use_project() {
  local i="$1"
  FW="${P_TYPE[$i]}"; FW_TOOL="${P_TOOL[$i]}"; FW_ENTRY=""; [ "$FW_TOOL" = idf ] && FW_ENTRY=/opt/esp/entrypoint.sh
  FW_SVC="${P_SVC[$i]}"; FW_USER=""; FW_EXEC=(exec -T "$FW_SVC"); FW_IDF_WANT="${P_IDFV[$i]}"; FW_PROJECT="${P_DIR[$i]}"
  QEMU_TARGET="${P_QEMU[$i]}"; QEMU_ARCH=""; [ "$FW" = qemu ] && { case "$QEMU_TARGET" in esp32c3) QEMU_ARCH=riscv32 ;; *) QEMU_ARCH=xtensa ;; esac; }
  WOKWI_CLI_VERSION="${P_WOKWI[$i]}"; HIL_CHIP="${P_CHIP[$i]}"; HIL_BOARD="${P_BOARD[$i]}"
}
# the folders this task's projects are: --firmware, else run.json's firmwareProjects (lane.mjs --record), as a comma list
wanted_projects() {
  if [ -n "$FW_FLAG_SET" ]; then printf '%s' "$FW_FLAG"; return 0; fi
  node -e 'try{const l=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).firmwareProjects;if(Array.isArray(l))process.stdout.write(l.filter((x)=>typeof x==="string"&&!x.includes(",")).join(","))}catch(e){}' "$RUN_DIR/run.json"
}
# the folders env.json recorded toolchain services for, as a comma list (only ever compared with, and checked against, the settings)
recorded_projects() {
  ENV_JSON="$ENV_JSON" node -e 'try{const f=JSON.parse(require("fs").readFileSync(process.env.ENV_JSON,"utf8")).firmware;if(f&&typeof f==="object")process.stdout.write(Object.keys(f).filter((x)=>!x.includes(",")).join(","))}catch(e){}'
}
# covers HAVE WANT: every folder of the comma list WANT is in HAVE
covers() { node -e 'const h=process.argv[1].split(",");process.exit(process.argv[2].split(",").filter(Boolean).every((d)=>h.includes(d))?0:1)' "$1" "$2"; }
# record_firmware PROJECT: each project's service, toolchain, image and exec, added to env.json as firmware {dir: {...}}
record_firmware() {
  local i=0 args=() ex
  while [ "$i" -lt "$MIX_N" ]; do
    ex="docker compose -f $(printf '%q' "$FW_FILE") -p $1 exec -T ${P_SVC[$i]}"; [ "${P_TOOL[$i]}" = idf ] && ex="$ex /opt/esp/entrypoint.sh"
    args+=("${P_DIR[$i]}" "${P_SVC[$i]}" "${P_TYPE[$i]}" "${P_TOOL[$i]}" "${P_IMAGE[$i]}" "$ex" "${P_QEMU[$i]}" "${P_WOKWI[$i]}")
    i=$((i + 1))
  done
  ENV_JSON="$ENV_JSON" DF_FW_FILE="$FW_FILE" node -e '
    const f = process.env.ENV_JSON, a = process.argv.slice(1);
    const j = JSON.parse(require("fs").readFileSync(f, "utf8"));
    j.firmwareComposeFile = process.env.DF_FW_FILE;
    j.firmware = {};
    for (let i = 0; i + 7 < a.length; i += 8) {
      const [dir, service, type, toolchain, image, exec, qemuTarget, wokwiCli] = a.slice(i, i + 8);
      j.firmware[dir] = { service, type, toolchain, image, exec, ...(qemuTarget ? { qemuTarget } : {}), ...(wokwiCli ? { wokwiCli } : {}) };
    }
    require("fs").writeFileSync(f, JSON.stringify(j, null, 2));' "${args[@]}"
}

# The board of a hil environment (scripts/boards.mjs). hil_claim: a free registered board matching environment.hil.chip and
# environment.hil.board, lent to this repository, plugged in, locked for this worktree (one it holds already comes first, so a
# resumed task keeps its board); BOARD_JSON is what boards.mjs printed. 75 when none is free, 1 when none is registered that matches.
# The repository's name is its main checkout's folder name, which a board's `projects` list names.
BOARD_JSON=""
hil_project() { local common; common="$(git -C "$WORKTREE" rev-parse --path-format=absolute --git-common-dir 2>/dev/null)" || return 0; basename "$(dirname "$common")"; }
hil_claim() {
  local rc
  BOARD_JSON="$(node "$SELF_DIR/boards.mjs" claim --worktree "$WORKTREE" --key "$KEY" --chip "$HIL_CHIP" --board "$HIL_BOARD" --project "$(hil_project)" --python "$(cfg hil.python)")"; rc=$?
  [ "$rc" = 0 ] && return 0
  local why; why="$(printf '%s' "$BOARD_JSON" | node -e 'try{process.stdout.write(String(JSON.parse(require("fs").readFileSync(0,"utf8")).reason||""))}catch(e){}')"
  [ "$rc" = 75 ] && refuse "${why:-no free board}"
  die "${why:-could not claim a board (boards.mjs exit $rc)}"
}
# record_board: the claimed board, added to env.json as boardLock. A record for the run to read; the guard and cleanup read the lock.
record_board() {
  ENV_JSON="$ENV_JSON" node -e '
    const f = process.env.ENV_JSON, b = JSON.parse(process.argv[1]);
    const j = JSON.parse(require("fs").readFileSync(f, "utf8"));
    j.boardLock = { id: b.id, chip: b.chip, role: b.role, port: b.port, usbSerial: b.usbSerial, ...(b.mac ? { usbLocation: b.usbLocation, mac: b.mac } : {}), lock: b.lock };
    require("fs").writeFileSync(f, JSON.stringify(j, null, 2));' "$BOARD_JSON"
}
# hil_release: every board this worktree holds goes back (down, and a failed up's teardown)
hil_release() { node "$SELF_DIR/boards.mjs" release --worktree "$WORKTREE" >/dev/null 2>&1 || true; }

# The emulator or simulator added to the toolchain container, once per start (the container's own filesystem: down removes it, and
# nothing lands in this machine's ~/.espressif or ~/.wokwi). qemu: idf_tools.py installs qemu-<arch> into the image's IDF_TOOLS_PATH
# when the image does not have it already (export.sh puts it on PATH for every later command). wokwi: the static linux build of
# wokwi-cli at the pinned release, from its GitHub releases, into /usr/local/bin (as root, so any environment.user can run it).
QEMU_INSTALL_SH='command -v "qemu-system-$1" >/dev/null 2>&1 && exit 0; python3 "$IDF_PATH/tools/idf_tools.py" --non-interactive install "qemu-$1"'
WOKWI_INSTALL_SH='v="$1"; wokwi-cli --version 2>/dev/null | grep -qF "$v" && exit 0
case "$(uname -m)" in x86_64|amd64) a=x64 ;; aarch64|arm64) a=arm64 ;; *) echo "wokwi-cli has no linux build for $(uname -m)" >&2; exit 1 ;; esac
u="https://github.com/wokwi/wokwi-cli/releases/download/v$v/wokwi-cli-linuxstatic-$a"
if command -v curl >/dev/null 2>&1; then curl -fsSL -o /usr/local/bin/wokwi-cli "$u"; else wget -q -O /usr/local/bin/wokwi-cli "$u"; fi || { echo "could not download $u" >&2; exit 1; }
chmod 755 /usr/local/bin/wokwi-cli'
fw_install() { # fw_install PROJECT: 0 when the emulator or simulator is there; STEP, FAIL_CODE and FAIL_TAIL say why otherwise
  local project="$1" rc out="$RUN_DIR/fw-install.out"
  case "$FW" in
    qemu)
      STEP="qemu install"; log "installing qemu-$QEMU_ARCH in $FW_SVC when the image lacks it"
      compose "$project" "${FW_EXEC[@]}" "$FW_ENTRY" bash -c "$QEMU_INSTALL_SH" qemu "$QEMU_ARCH" </dev/null 2>&1 | tee "$out" >&2; rc="${PIPESTATUS[0]}" ;;
    wokwi)
      STEP="wokwi-cli install"; log "installing wokwi-cli $WOKWI_CLI_VERSION in $FW_SVC"
      compose "$project" exec -T -u 0 "$FW_SVC" sh -c "$WOKWI_INSTALL_SH" wokwi "$WOKWI_CLI_VERSION" </dev/null 2>&1 | tee "$out" >&2; rc="${PIPESTATUS[0]}" ;;
    *) return 0 ;;
  esac
  [ "$rc" = 0 ] && return 0
  FAIL_CODE="$rc"; FAIL_TAIL="$out"; return 1
}

live_projects() { # one per line: projects with a live owner file whose pid is alive
  [ -d "$STATE_DIR/live" ] || return 0
  for f in "$STATE_DIR"/live/*; do
    [ -f "$f" ] || continue
    local pid; pid="$(sed -n 1p "$f")"
    if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then basename "$f"; fi
  done
}

mark_live()   { mkdir -p "$STATE_DIR/live"; printf '%s\n%s\n' "${DF_OWNER_PID:-$PPID}" "$WORKTREE" > "$STATE_DIR/live/$1"; }
forget_live() { rm -f "$STATE_DIR/live/$1"; }

# A fresh worktree has empty submodule directories. Populate each path listed in environment.submodules from the main
# checkout's copy when there is one (no network or SSH needed), so installs that link them as workspaces work.
init_submodules() {
  local sub common url
  for sub in $(node -e 'for (const p of JSON.parse(process.argv[1]||"[]")) console.log(p)' "$(cfg submodules)"); do
    [ -n "$(ls -A "$WORKTREE/$sub" 2>/dev/null)" ] && continue
    git -C "$WORKTREE" ls-files --error-unmatch "$sub" >/dev/null 2>&1 || continue
    common="$(git -C "$WORKTREE" rev-parse --path-format=absolute --git-common-dir)"
    url="$(git -C "$WORKTREE" config -f .gitmodules "submodule.$sub.url")"
    if [ -d "$common/modules/$sub" ]; then
      git -C "$WORKTREE" -c protocol.file.allow=always -c "submodule.$sub.url=$common/modules/$sub" submodule update --init "$sub" >&2 || return 1
      git -C "$WORKTREE/$sub" remote set-url origin "$url"
    else
      git -C "$WORKTREE" submodule update --init "$sub" >&2 || return 1
    fi
  done
}

# The ping inside the service, with whichever client the image has: curl, else wget (Alpine and BusyBox images), else node's fetch.
PING_SH='u="$1"; if command -v curl >/dev/null 2>&1; then exec curl -ksf --max-time 30 -o /dev/null "$u"; elif command -v wget >/dev/null 2>&1; then exec wget -q -O /dev/null "$u"; else exec node -e "fetch(process.argv[1]).then((r)=>process.exit(r.ok?0:1),()=>process.exit(1))" "$u"; fi'
ping_in_service() { compose "$1" "${EXEC_ARGS[@]}" sh -c "$PING_SH" ping "$PING_URL" </dev/null; }

# run_check PROJECT OUTFILE: one run of environment.processCheck inside the service, its output in OUTFILE, bounded by
# environment.checkTimeout where a `timeout` command exists (macOS has none unless coreutils is installed). Returns its exit code.
run_check() {
  local project="$1" out="$2" t
  compose_files
  t="$(command -v timeout 2>/dev/null || command -v gtimeout 2>/dev/null || true)"
  if [ -n "$t" ]; then "$t" "$CHECK_TIMEOUT" docker compose "${COMPOSE_ARGS[@]}" -p "$project" "${EXEC_ARGS[@]}" bash -c "$PROCESS_CHECK" </dev/null >"$out" 2>&1
  else docker compose "${COMPOSE_ARGS[@]}" -p "$project" "${EXEC_ARGS[@]}" bash -c "$PROCESS_CHECK" </dev/null >"$out" 2>&1; fi
}

# wait_verified PROJECT: until the stack is ready or READY_TIMEOUT passes. Ready is the ping inside the service (as the stack's own
# host names resolve there) and then the process check. The check's contract: exit 0 healthy, exit 100 it will never come up (stop
# at once), any other exit still starting (try again). On a failure STEP, FAIL_CODE and FAIL_TAIL say which and why, for die.
wait_verified() {
  local project="$1" end=$((SECONDS + READY_TIMEOUT)) rc=0 out="$RUN_DIR/check.out" what=ping
  : > "$out"
  while :; do
    what=ping
    if [ -z "$PING_URL" ] || ping_in_service "$project" >"$out" 2>&1; then
      what="process check"
      [ -n "$PROCESS_CHECK" ] || return 0
      run_check "$project" "$out"; rc=$?
      [ "$rc" = 0 ] && return 0
      if [ "$rc" = 100 ]; then
        STEP="process check"; FAIL_CODE=100; FAIL_TAIL="$out"
        log "the process check says the stack will never come up (exit 100); its last lines:"; tail -n 20 "$out" >&2
        die "the process check says the stack will never come up (exit 100): $PROCESS_CHECK"
      fi
    else rc=$?; fi
    if [ "$SECONDS" -ge "$end" ]; then
      STEP="$what"; FAIL_CODE="$rc"; FAIL_TAIL="$out"
      if [ "$what" = ping ]; then die "timed out waiting for the ping URL ($(url_shown "$PING_URL"), last: $(exit_meaning "$rc"))"; fi
      log "the process check's last lines:"; tail -n 20 "$out" >&2
      die "the process check did not pass within ${READY_TIMEOUT}s (last: $(exit_meaning "$rc")): $PROCESS_CHECK"
    fi
    sleep "$CHECK_INTERVAL"
  done
}

# direct_url BASEURL PROJECT: BASEURL with its host replaced by environment.directHost, {service} (environment.service) and
# {project} filled in; scheme, port, path and query kept. Exit 2 when BASEURL is not an http(s) address; exit 1, printing the
# host it made (printable characters only), when that is not a valid host name.
direct_url() {
  node -e '
    const [base, tpl, service, project] = process.argv.slice(1);
    let u;
    try { u = new URL(base); } catch (e) { process.exit(2); }
    if (!/^https?:$/.test(u.protocol)) process.exit(2);
    const host = tpl.replaceAll("{service}", service).replaceAll("{project}", project);
    const bad = () => { process.stdout.write(host.replace(/[^\x21-\x7e]/g, "?").slice(0, 200)); process.exit(1); };
    if (!/^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$/.test(host)) bad();
    const out = u.protocol + "//" + host + (u.port ? ":" + u.port : "") + (u.pathname === "/" ? "" : u.pathname) + u.search + u.hash;
    try { if (new URL(out).hostname !== host.toLowerCase()) bad(); } catch (e) { bad(); }
    process.stdout.write(out);' "$1" "$(cfg directHost)" "$SERVICE" "$2"
}
# url_shown URL: origin and path only, for logs and messages (a query can carry a token)
url_shown() { node -e 'try{const u=new URL(process.argv[1]);process.stdout.write(u.origin+(u.pathname==="/"?"":u.pathname))}catch(e){process.stdout.write("(not an address)")}' "$1"; }

# container_ip PROJECT: the IP address of environment.service's container on the stack's network; exit 1 when it has none
container_ip() {
  local id; id="$(compose "$1" ps -q "$SERVICE" 2>/dev/null | head -1)"
  [ -n "$id" ] || return 1
  docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}' "$id" 2>/dev/null | node -e '
    const ip = require("fs").readFileSync(0, "utf8").split(/\s+/).find((x) => /^\d{1,3}(\.\d{1,3}){3}$/.test(x));
    if (!ip) process.exit(1);
    process.stdout.write(ip);'
}
# ip_url BASEURL IP: BASEURL with its host replaced by IP; scheme, port, path and query kept
ip_url() {
  node -e '
    const [base, ip] = process.argv.slice(1);
    const u = new URL(base);
    process.stdout.write(u.protocol + "//" + ip + (u.port ? ":" + u.port : "") + (u.pathname === "/" ? "" : u.pathname) + u.search + u.hash);' "$1" "$2"
}
# record_ip IP IPURL DIRECTURL: the container address and both hosts a probe may reach, added to env.json
record_ip() {
  ENV_JSON="$ENV_JSON" node -e '
    const f = process.env.ENV_JSON, [ip, ipUrl, direct] = process.argv.slice(1);
    const j = JSON.parse(require("fs").readFileSync(f, "utf8"));
    Object.assign(j, { directIp: ip, directIpUrl: ipUrl, hosts: [new URL(direct).hostname, ip] });
    require("fs").writeFileSync(f, JSON.stringify(j, null, 2));' "$1" "$2" "$3"
}

# The probe from this machine checks reachability only, as remote_answers does: any HTTP answer below 500 means the engine routes
# to the stack (a login redirect, a 401 and a 404 all count); 000 (no connection) and 5xx do not. pingUrl is not used here: it
# stays the readiness check inside the service, and its query can carry a token.
direct_status() { # prints the HTTP status, 000 for no connection
  local code; code="$(curl -ks -o /dev/null -m 10 -w '%{http_code}' "$1" </dev/null 2>/dev/null)"
  case "$code" in [0-9][0-9][0-9]) printf '%s' "$code" ;; *) printf '000' ;; esac
}
direct_reachable() { case "$1" in 000|5*) return 1 ;; esac; return 0; }
DIRECT_CODE=000
wait_direct() { # wait_direct URL: until it answers below 500 or READY_TIMEOUT passes; the last status is left in DIRECT_CODE
  local url="$1" end=$((SECONDS + READY_TIMEOUT))
  while :; do
    DIRECT_CODE="$(direct_status "$url")"
    direct_reachable "$DIRECT_CODE" && return 0
    [ "$SECONDS" -ge "$end" ] && return 1
    sleep 5
  done
}

# DF_REMOTE_<ENV>_<ACCOUNT>_<KIND>: upper case, anything else becomes _
remote_var() { printf 'DF_REMOTE_%s_%s_%s' "$(printf '%s' "$1" | tr '[:lower:]-' '[:upper:]_')" "$(printf '%s' "$2" | tr '[:lower:]-' '[:upper:]_')" "$3"; }

# the deployed address answers with anything below 500 (a login page and a 401 both mean the service is there)
remote_answers() {
  local code; code="$(curl -ks -o /dev/null -m 20 -w '%{http_code}' "$1" 2>/dev/null)"
  case "$code" in 000|'') return 1 ;; 5*) return 1 ;; esac
  return 0
}

do_verify_remote() {
  local url; url="$(env_get_path remote.url)"
  [ -n "$url" ] || die "no remote address recorded in $ENV_JSON"
  remote_answers "$url" || { printf 'e2e-env: verify FAILED for the remote environment %s: the address does not answer\n' "$(env_get_path remote.env)" >&2; return 1; }
  node -e "const f='$ENV_JSON';const j=require(f);j.verifiedAt=new Date().toISOString();require('fs').writeFileSync(f,JSON.stringify(j,null,2))"
  log "verify ok: remote $(env_get_path remote.env)"
}

# fw_check: the problems with the toolchain in fw, one per line, nothing when it answers. idf: `idf.py --version` reports the
# release environment.idf.version pins (a leading v is ignored, and a suffix such as -dirty after it is the same release); pio:
# `pio --version` answers. Read again on every verify: the image is the settings', not what env.json says.
fw_check() {
  local project="$1" out rc want got
  if [ "$FW_TOOL" = idf ]; then
    out="$(compose "$project" "${FW_EXEC[@]}" "$FW_ENTRY" idf.py --version </dev/null 2>&1)"; rc=$?
    want="${FW_IDF_WANT#v}"
    got="$(printf '%s\n' "$out" | sed -n 's/.*ESP-IDF v\{0,1\}\([0-9][0-9A-Za-z.+-]*\).*/\1/p' | tail -n 1)"
    if [ "$rc" != 0 ]; then
      echo "idf.py --version failed in $FW_SVC ($(exit_meaning "$rc")): $(printf '%s\n' "$out" | tail -n 1 | cut -c1-200)"
    elif [ -z "$got" ]; then
      echo "idf.py --version in $FW_SVC printed no ESP-IDF version: $(printf '%s\n' "$out" | tail -n 1 | cut -c1-200)"
    else
      case "$got" in "$want"|"$want"-*) ;; *) echo "the toolchain in $FW_SVC is ESP-IDF v$got, but environment.idf.version pins v$want$([ -n "$FW_PROJECT" ] && echo " for $FW_PROJECT") (image $(fw_image_shown))" ;; esac
    fi
  else
    out="$(compose "$project" "${FW_EXEC[@]}" pio --version </dev/null 2>&1)"; rc=$?
    [ "$rc" = 0 ] || echo "pio --version failed in $FW_SVC ($(exit_meaning "$rc")): $(printf '%s\n' "$out" | tail -n 1 | cut -c1-200)"
  fi
  if [ "$FW" = qemu ]; then
    out="$(compose "$project" "${FW_EXEC[@]}" "$FW_ENTRY" "qemu-system-$QEMU_ARCH" --version </dev/null 2>&1)"; rc=$?
    [ "$rc" = 0 ] || echo "qemu-system-$QEMU_ARCH --version failed in $FW_SVC ($(exit_meaning "$rc")), so environment.qemu.target $QEMU_TARGET cannot run: $(printf '%s\n' "$out" | tail -n 1 | cut -c1-200) (an image without QEMU's libraries needs them added by an environment.setup step run as root)"
  fi
  if [ "$FW" = wokwi ]; then
    out="$(compose "$project" "${FW_EXEC[@]}" wokwi-cli --version </dev/null 2>&1)"; rc=$?
    if [ "$rc" != 0 ]; then echo "wokwi-cli --version failed in $FW_SVC ($(exit_meaning "$rc")): $(printf '%s\n' "$out" | tail -n 1 | cut -c1-200)"
    elif ! printf '%s\n' "$out" | grep -qF "$WOKWI_CLI_VERSION"; then echo "wokwi-cli in $FW_SVC is not $WOKWI_CLI_VERSION, the release environment.wokwi.cliVersion pins: $(printf '%s\n' "$out" | tail -n 1 | cut -c1-200)"; fi
    # the token's presence only, never its value: wokwi-run.mjs passes it to each run and the run fails without it
    node "$SELF_DIR/wokwi-run.mjs" token --worktree "$WORKTREE" >/dev/null 2>&1 || echo "WOKWI_CLI_TOKEN is not set: store it with dev-factory settings set secret:WOKWI_CLI_TOKEN (a Wokwi CI token, from the Wokwi CI dashboard)"
  fi
  return 0
}
fw_image_shown() { if [ -n "$FW_PROJECT" ]; then node "$SELF_DIR/config.mjs" firmware-image --project "$FW_PROJECT" 2>/dev/null || echo unknown; else node "$SELF_DIR/config.mjs" firmware-image 2>/dev/null || echo unknown; fi; }

do_verify() {
  if [ "$(env_get mode)" = remote ]; then do_verify_remote; return $?; fi
  if [ "$ENV_TYPE" = none ]; then
    [ -f "$ENV_JSON" ] || die "no environment recorded in $ENV_JSON"
    # a mixed repository's task with firmware has its toolchain services to check; any other has nothing
    [ -n "$(env_get project)" ] && [ -n "$FW_DECLARED" ] || return 0
  fi
  local project; project="$(env_get project)"
  [ -n "$project" ] || die "no environment recorded in $ENV_JSON"
  local problems=""
  add() { problems="$problems$1"$'\n'; }

  compose "$project" config -q 2>/dev/null || add "compose configuration does not render"

  local ps_out
  ps_out="$(compose "$project" ps -a --format json 2>/dev/null)" || add "docker compose ps failed"
  local svc_report
  svc_report="$(printf '%s\n' "$ps_out" | node -e '
    const lines=require("fs").readFileSync(0,"utf8").split("\n").filter(Boolean).map(l=>JSON.parse(l));
    const bad=lines.filter(s=>s.State!=="running"||(s.Health&&s.Health!=="healthy"));
    if(lines.length===0)console.log("no services found");
    for(const s of bad)console.log(`service ${s.Service}: state=${s.State} health=${s.Health||"-"}`);')"
  [ -n "$svc_report" ] && add "$svc_report"

  if [ -n "$PROCESS_CHECK" ]; then
    local check_rc check_out; check_out="$(mktemp "${TMPDIR:-/tmp}/df-check.XXXXXX")"
    run_check "$project" "$check_out"; check_rc=$?
    if [ "$check_rc" != 0 ]; then
      add "process check failed ($(exit_meaning "$check_rc")): $PROCESS_CHECK"
      [ -s "$check_out" ] && add "$(tail -n 20 "$check_out" | sed 's/^/    /')"
    fi
    rm -f "$check_out"
  fi
  if [ -n "$PING_URL" ]; then
    ping_in_service "$project" || add "ping failed: $(url_shown "$PING_URL")"
  fi
  if [ -n "$FW" ]; then
    local fw_problems; fw_problems="$(fw_check "$project")"
    [ -n "$fw_problems" ] && add "$fw_problems"
  fi
  # the projects env.json names are checked with the settings' values for each, never env.json's (the run can write it)
  local mixed_hil=""
  if [ -n "$FW_DECLARED" ] && [ -n "$(recorded_projects)" ]; then
    local load_err; load_err="$(load_projects "$(recorded_projects)" 2>&1)" || add "the firmware projects env.json records are not all in environment.firmware: $load_err"
    load_projects "$(recorded_projects)" 2>/dev/null || MIX_N=0
    local i=0 p_problems
    while [ "$i" -lt "$MIX_N" ]; do
      p_problems="$( use_project "$i"; fw_check "$project" )"
      [ -n "$p_problems" ] && add "$p_problems"
      [ "${P_TYPE[$i]}" = hil ] && mixed_hil=1
      i=$((i + 1))
    done
  fi
  # the board is read from the lock folder, which the run cannot write, never from env.json's boardLock, which it can
  if [ "$FW" = hil ] || [ -n "$mixed_hil" ]; then
    local held; held="$(node "$SELF_DIR/boards.mjs" held --worktree "$WORKTREE" --any-owner 2>/dev/null)"
    case "$held" in *'"id"'*) ;; *) add "this worktree holds no board of the bench (its lock is gone, or another run took it over): run up again to claim one" ;; esac
  fi
  # the direct address is worked out again from the settings, never read back from env.json, which the run can write
  if [ "$(env_get mode)" = direct ] || [ "$(env_get ports)" = direct ]; then
    local addr code ip
    if ! valid_project "$project"; then
      add "the recorded project is not one this script makes (df-<key>): no direct address was probed"
    elif ! addr="$(direct_url "$WEB_BASE_URL" "$project")"; then
      add "environment.webBaseUrl and environment.directHost do not make a direct address"
    else
      code="$(direct_status "$addr")"
      if [ "$code" = 000 ]; then add "direct address does not answer: $(url_shown "$addr")"
      elif ! direct_reachable "$code"; then add "direct address answered HTTP $code: $(url_shown "$addr")"; fi
      # a device stack is also reached by its container's IP, which an Android emulator needs: read again, not trusted from env.json
      if [ "$(env_get mode)" = device ]; then
        if ! ip="$(container_ip "$project")"; then add "could not read the IP address of the service $SERVICE"
        else
          addr="$(ip_url "$WEB_BASE_URL" "$ip")"; code="$(direct_status "$addr")"
          if [ "$code" = 000 ]; then add "container address does not answer: $(url_shown "$addr")"
          elif ! direct_reachable "$code"; then add "container address answered HTTP $code: $(url_shown "$addr")"; fi
        fi
      fi
    fi
  fi

  if [ -n "$problems" ]; then
    printf 'e2e-env: verify FAILED for %s\n%s' "$project" "$problems" >&2
    return 1
  fi
  ENV_JSON="$ENV_JSON" node -e "const f=process.env.ENV_JSON;const j=JSON.parse(require('fs').readFileSync(f,'utf8'));j.verifiedAt=new Date().toISOString();require('fs').writeFileSync(f,JSON.stringify(j,null,2))"
  log "verify ok: $project"
}

do_up_none() {
  mkdir -p "$RUN_DIR"
  write_env project= key="$KEY" worktree="$WORKTREE" mode=none ports=none webBaseUrl="$WEB_BASE_URL"
  log "no environment configured (environment.type is none): tests run on the host"
}

# Published host ports of the compose file that something already listens on, one per line. A stack that publishes fixed
# ports (3000, 1337...) cannot start next to a developer's own copy of it, and compose says so only after a long build.
busy_ports() {
  docker compose -f "$COMPOSE_FILE" config --format json 2>/dev/null | node -e '
    let t="";process.stdin.on("data",d=>t+=d).on("end",async()=>{
      const ports=[];
      try{for(const s of Object.values(JSON.parse(t).services||{}))for(const p of s.ports||[]){
        const n=Number(typeof p==="object"?p.published:String(p).split(":").slice(-2)[0]);if(n)ports.push(n)}}catch(e){}
      const net=require("net");
      for(const n of [...new Set(ports)])await new Promise(r=>{const s=net.createServer();
        s.once("error",e=>{if(e.code==="EADDRINUSE")console.log(n);r()});s.once("listening",()=>s.close(()=>r()));s.listen(n)})})'
}

mode_rank() { case "$1" in device) echo 3 ;; canonical) echo 2 ;; direct) echo 1 ;; *) echo 0 ;; esac; }
# the mode this run asks for
want_mode() { if [ "$DEVICE" = 1 ]; then echo device; else case "$PORTS" in canonical|direct) echo "$PORTS" ;; *) echo isolated ;; esac; fi; }

# environment.setup: each entry is a command (a string, which may span lines) or {"run": "...", "user": "root"} to run as
# another user than environment.user. Every step runs in full: the steps are read by index, not from a stream the first
# `exec` would consume.
setup_field() { # setup_field INDEX run|user
  node -e '
    const e = JSON.parse(process.argv[1] || "[]")[Number(process.argv[2])];
    const v = typeof e === "string" ? (process.argv[3] === "run" ? e : "") : (e && e[process.argv[3]]) || "";
    process.stdout.write(String(v));' "$(cfg setup)" "$1" "$2"
}
# A failing step is named with what its exit code means (137 is usually the out-of-memory killer), the last lines of its output and
# `compose ps -a`, and sets STEP, FAIL_CODE and FAIL_TAIL for die.
run_setup() {
  local project="$1" count i step user args rc out="$RUN_DIR/setup.out" first
  count="$(node -e 'process.stdout.write(String(JSON.parse(process.argv[1]||"[]").length))' "$(cfg setup)")"
  i=0
  while [ "$i" -lt "$count" ]; do
    step="$(setup_field "$i" run)"; user="$(setup_field "$i" user)"
    i=$((i + 1))
    [ -n "$step" ] || continue
    args=("${EXEC_ARGS[@]}")
    if [ -n "$user" ]; then args=(exec -T -u "$user" "$SERVICE"); fi
    first="$(printf '%s' "$step" | head -n 1)"
    log "setup: $first$([ "$(printf '%s' "$step" | wc -l)" -gt 0 ] && echo ' ...')"
    compose "$project" "${args[@]}" bash -c "$step" </dev/null 2>&1 | tee "$out" >&2
    rc="${PIPESTATUS[0]}"
    if [ "$rc" != 0 ]; then
      STEP="setup $i"; FAIL_CODE="$rc"; FAIL_TAIL="$out"
      log "step $i failed ($(exit_meaning "$rc")): $first"
      log "its last $TAIL_LINES lines:"; tail -n "$TAIL_LINES" "$out" >&2
      log "compose ps -a:"; compose "$project" ps -a </dev/null >&2 2>&1 || true
      SETUP_FAILED="step $i failed ($(exit_meaning "$rc")): $first"
      return 1
    fi
  done
}

# mobile_up: the device lane (scripts/mobile-env.sh up). Exit 75 (its Metro port is held by something it did not start) is passed
# on as a refusal with no `down`: the lane started nothing, gave its claims back itself, and the sweep of `down` could stop that
# other Metro when it works in this worktree (a person's own). 78 (the native build failed: the machine or the build settings,
# not the ticket) is passed on as 78, recorded in env-failure.json, so the pass blocks at once. Any other lane that fails is
# stopped again (Metro and what it started would keep their port), and its last `mobile-env:` line is the reason recorded.
LANE_STARTED=0
mobile_down() { if [ "$LANE_STARTED" = 1 ]; then bash "$SELF_DIR/mobile-env.sh" down --worktree "$WORKTREE"; LANE_STARTED=0; fi; return 0; }
mobile_up() {
  local rc=0 out="$RUN_DIR/mobile-lane.out" last
  LANE_STARTED=1
  # the lane's standard error is shown as it runs and kept for the failure record; its standard output stays standard output
  { ( cd "$WORKTREE" && bash "$SELF_DIR/mobile-env.sh" up --worktree "$WORKTREE" ) 2>&1 1>&3 | tee "$out" >&2; rc="${PIPESTATUS[0]}"; } 3>&1
  [ "$rc" = 0 ] && return 0
  if [ "$rc" = 75 ]; then LANE_STARTED=0; refuse "Metro port busy"; fi
  mobile_down
  if [ "$rc" = 78 ]; then
    local reason="native build failed: a problem with this machine's toolchain or the build settings, not the ticket"
    log "$reason"
    write_failure "mobile lane" 78 "$reason" "$out"
    exit 78
  fi
  last="$(grep '^mobile-env: ' "$out" 2>/dev/null | tail -n 1 | sed 's/^mobile-env: //' | tr -d '\r' | cut -c1-300)"
  FAIL_CODE="$rc"; FAIL_TAIL="$out"; die "mobile lane failed ($(exit_meaning "$rc"))${last:+: $last}"
}

do_up_remote() {
  local url accounts account="" userVar="" passVar="" host
  url="$(node "$SELF_DIR/config.mjs" get "environments.$REMOTE.remote.url" 2>/dev/null)"
  [ -n "$url" ] || die "environments.$REMOTE.remote.url is not set: there is no remote environment called $REMOTE"
  # an address with a user or password in it would be logged, recorded in env.json and sent to every probe: credentials are variables
  node -e 'try{const u=new URL(process.argv[1]);process.exit(/^https?:$/.test(u.protocol)&&!u.username&&!u.password?0:1)}catch(e){process.exit(1)}' "$url" || die "environments.$REMOTE.remote.url must be an http(s) address with no user or password in it (the QA account is DF_REMOTE_<ENV>_<ACCOUNT>_USER and _PASSWORD)"
  # the accounts model (scripts/qa-accounts.mjs): a qa.accounts entry of that name for a deployed environment, else the older
  # environments.ENV.remote.accounts pair DF_REMOTE_<ENV>_<ACCOUNT>_USER and _PASSWORD; prints "<userVar> <passwordVar> <account>"
  local picked
  picked="$(node "$SELF_DIR/qa-accounts.mjs" remote-vars "$REMOTE" "$ACCOUNT" 2>&1)" || die "${picked#qa-accounts: }"
  if [ -n "$picked" ]; then
    userVar="${picked%% *}"; picked="${picked#* }"; passVar="${picked%% *}"; account="${picked#* }"
    # names only in the message: the values never appear in output. They are read from the state folder's .env.local (a scheduled
    # pass keeps them out of its environment) only to see that both are there, and dropped at once
    . "$SELF_DIR/account-values.sh"
    df_account_context "$(pwd -P)" "$WORKTREE" || die "could not read the QA accounts settings"
    local have=1 v
    df_account_value "$userVar" v || have=""
    df_account_value "$passVar" v || have=""
    v=""
    [ -n "$have" ] || die "the QA account $account for $REMOTE has no credentials here: set $userVar and $passVar in the state folder's .env.local"
  fi
  remote_answers "$url" || die "the remote environment $REMOTE does not answer at its address (environments.$REMOTE.remote.url)"
  host="$(node -e 'console.log(new URL(process.argv[1]).host)' "$url")"
  mkdir -p "$RUN_DIR"
  DF_R_ENV="$REMOTE" DF_R_URL="$url" DF_R_ACCOUNT="$account" DF_R_USERVAR="$userVar" DF_R_PASSVAR="$passVar" DF_R_HOST="$host" DF_R_KEY="$KEY" DF_R_WT="$WORKTREE" DF_R_DEVICE="$DEVICE" ENV_JSON="$ENV_JSON" node -e '
    const e=process.env;
    const j={project:"",key:e.DF_R_KEY,worktree:e.DF_R_WT,mode:"remote",ports:"none",device:e.DF_R_DEVICE==="1",webBaseUrl:e.DF_R_URL,hosts:[e.DF_R_HOST],
      remote:{env:e.DF_R_ENV,url:e.DF_R_URL,account:e.DF_R_ACCOUNT||null,userVar:e.DF_R_USERVAR||null,passwordVar:e.DF_R_PASSVAR||null},
      secretEnv:e.DF_R_PASSVAR?[e.DF_R_PASSVAR]:[],createdAt:new Date().toISOString()};
    require("fs").writeFileSync(e.ENV_JSON,JSON.stringify(j,null,2))'
  log "remote environment $REMOTE: $(node -e 'const u=new URL(process.argv[1]);console.log(u.origin+u.pathname)' "$url") answers${account:+; QA account $account ($userVar, $passVar)}"
  if [ "$DEVICE" = 1 ]; then
    STEP="mobile lane"; mobile_up
  fi
}

do_up() {
  [ -n "$KEY" ] || die "up needs --key KEY"
  # a record of an earlier start's failure is not this one's
  rm -f "$RUN_DIR/env-failure.json"
  UP_RUNNING=1; STEP=settings
  [ -n "$REMOTE" ] && { STEP=remote; do_up_remote; return 0; }
  # a mixed repository: the firmware projects this task touches, each declared, in the checkout, and with an image it can pin
  if [ -n "$FW_DECLARED" ]; then
    local wanted load_err i=0
    wanted="$(wanted_projects)"
    load_err="$(load_projects "$wanted" 2>&1)" || die "--firmware or run.json names a folder that is not a firmware project: ${load_err}"
    load_projects "$wanted"
    while [ "$i" -lt "$MIX_N" ]; do
      [ -d "$WORKTREE/${P_DIR[$i]}" ] || die "the firmware project ${P_DIR[$i]} of environment.firmware is not a folder of this checkout"
      [ -n "${P_PROBLEM[$i]}" ] && die "firmware project ${P_DIR[$i]}: ${P_PROBLEM[$i]}"
      case "${P_TYPE[$i]}:${P_QEMU[$i]}" in qemu:esp32|qemu:esp32s3|qemu:esp32c3|idf:*|pio:*|wokwi:*|hil:*) ;; *) die "firmware project ${P_DIR[$i]}: qemu.target must be esp32, esp32s3 or esp32c3 (the chips Espressif's QEMU emulates)" ;; esac
      if [ "${P_TYPE[$i]}" = wokwi ] && ! printf '%s' "${P_WOKWI[$i]}" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$'; then die "firmware project ${P_DIR[$i]}: wokwi.cliVersion must be a wokwi-cli release such as 0.29.1 (never latest)"; fi
      [ "${P_TYPE[$i]}" = hil ] && [ -z "${P_CHIP[$i]}" ] && die "firmware project ${P_DIR[$i]}: hil.chip is required for a hil project"
      i=$((i + 1))
    done
    [ "$MIX_N" -gt 0 ] && [ "$ENV_TYPE" = none ] && { DEVICE=0; PORTS=none; }
  fi
  [ "$ENV_TYPE" = none ] && [ "$MIX_N" = 0 ] && { do_up_none; return 0; }
  if [ -n "$FW" ]; then
    FW_IMAGE="$(node "$SELF_DIR/config.mjs" firmware-image 2>&1)" || die "${FW_IMAGE#config: }"
    # what the emulator or simulator needs before anything starts (config.mjs validate says the same)
    case "$FW:$QEMU_TARGET" in qemu:esp32|qemu:esp32s3|qemu:esp32c3|idf:*|pio:*|wokwi:*|hil:*) ;; *) die "environment.qemu.target must be esp32, esp32s3 or esp32c3 (the chips Espressif's QEMU emulates)" ;; esac
    if [ "$FW" = wokwi ] && ! printf '%s' "$WOKWI_CLI_VERSION" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$'; then die "environment.wokwi.cliVersion must be a wokwi-cli release such as 0.29.1 (never latest)"; fi
    [ "$FW" = hil ] && [ -z "$HIL_CHIP" ] && die "environment.hil.chip is required when environment.type is hil: the chip the firmware is built for, so no board of another chip is claimed"
  elif [ "$ENV_TYPE" = compose ]; then
    [ -f "$COMPOSE_FILE" ] || die "missing $COMPOSE_FILE (run from a worktree of the repository)"
    # a toolchain file of an earlier task's projects is not this one's
    [ "$MIX_N" = 0 ] && rm -f "$FW_FILE"
  fi
  local project; project="$(project_for "$KEY")"
  local direct="" rc
  if [ "$PORTS" = direct ]; then
    [ -n "$WEB_BASE_URL" ] || die "--ports direct needs environment.webBaseUrl (the address a browser would use, with its port)"
    direct="$(direct_url "$WEB_BASE_URL" "$project")" || {
      rc=$?
      [ "$rc" = 2 ] && die "environment.webBaseUrl must be an http(s) address for --ports direct"
      die "environment.directHost ($(cfg directHost)) with {service} = environment.service ($SERVICE) and {project} = $project makes $direct, which is not a valid host name: a service name with _ (or another character a host name cannot have) is not a valid host label, so put the name of the service that serves the web in environment.directHost instead (web.{project}.orb.local)"
    }
  fi

  # Idempotent: a resumed ticket finds its stack still healthy and just takes ownership of it again. A stack started with
  # fewer ports than this run needs (isolated < direct < canonical < device) is not reused: a browser or device ticket would
  # find no address, no ports or no simulator. It is taken down and replaced.
  local recorded; recorded="$(env_get project)"
  local want have
  want="$(mode_rank "$(want_mode)")"
  have="$(mode_rank "$(env_get mode)")"
  # a device stack also has to be the kind of ports the run asked for: a canonical one holds the lock a direct run must not take
  local replace=0
  if [ "$have" -lt "$want" ]; then replace=1
  elif [ "$DEVICE" = 1 ] && [ "$(env_get mode)" = device ] && [ "$(env_get ports)" != "$PORTS" ]; then replace=1; fi
  # a resumed task that now touches a firmware project its stack has no toolchain service for gets a stack with all of them
  local fw_wanted="" fw_have=""
  if [ "$MIX_N" -gt 0 ]; then
    fw_wanted="$(i=0; while [ "$i" -lt "$MIX_N" ]; do printf '%s,' "${P_DIR[$i]}"; i=$((i + 1)); done)"
    fw_have="$(recorded_projects)"
    covers "$fw_have" "$fw_wanted" || replace=2
  fi
  if [ "$recorded" = "$project" ] && [ "$replace" = 2 ]; then
    log "recorded stack has the firmware projects [$fw_have], this run needs [${fw_wanted%,}]: replacing $project"
    do_down_quiet "$project"
    rm -f "$ENV_JSON"
    recorded=""
  elif [ "$recorded" = "$project" ] && [ "$replace" = 1 ]; then
    log "recorded stack is $(env_get mode) with ports $(env_get ports), this run needs $(want_mode) with ports $PORTS: replacing $project"
    do_down_quiet "$project"
    rm -f "$ENV_JSON"
    recorded=""
  fi
  if [ "$recorded" = "$project" ] && ( UP_RUNNING=0; do_verify ) >/dev/null 2>&1; then
    STEP="mobile lane"
    if [ "$FW" = hil ]; then STEP=board; hil_claim; record_board; fi
    if [ "$MIX_N" -gt 0 ]; then
      local j=0
      while [ "$j" -lt "$MIX_N" ]; do
        if [ "${P_TYPE[$j]}" = hil ]; then ( use_project "$j"; STEP=board; hil_claim; record_board ) || exit $?; fi
        j=$((j + 1))
      done
    fi
    mark_live "$project"
    case "$(env_get mode)" in
      device|canonical) [ "$(env_get ports)" = direct ] || { mkdir -p "$PORTS_DIR/ports.lock"; echo "${DF_OWNER_PID:-$PPID}" > "$PORTS_DIR/ports.lock/owner"; } ;;
    esac
    [ "$(env_get mode)" = device ] && mobile_up
    log "ready (reused, $(env_get mode)): $project"
    return 0
  fi

  local live_count; live_count="$(live_projects | grep -c . || true)"
  [ "$live_count" -ge "$MAX_STACKS" ] && refuse "$live_count environments already live (cap $MAX_STACKS)"
  if [ "$PORTS" = canonical ]; then
    local busy p who=""; busy="$(busy_ports | tr '\n' ' ')"
    if [ -n "$busy" ] && node "$SELF_DIR/takeover.mjs"; then
      log "takeover is on: freeing host port(s) $busy"
      node "$SELF_DIR/cleanup.mjs" --worktree "$WORKTREE" --ports "$(echo $busy | tr ' ' ',')" >&2 || true
      busy="$(busy_ports | tr '\n' ' ')"
    fi
    if [ -n "$busy" ]; then
      for p in $busy; do who="$who $p$(lsof -nP -iTCP:"$p" -sTCP:LISTEN 2>/dev/null | awk 'NR==2{printf " (%s, pid %s)", $1, $2}')"; done
      refuse "host port(s) already in use:$who. Something else is running this stack's ports (your own docker compose or dev servers): stop it, or have the owner set DF_TAKEOVER=1 so the run may stop it, then retry"
    fi
    mkdir -p "$STATE_DIR"
    mkdir "$PORTS_DIR/ports.lock" 2>/dev/null || {
      local holder; holder="$(cat "$PORTS_DIR/ports.lock/owner" 2>/dev/null || true)"
      if [ -n "$holder" ] && ! kill -0 "$holder" 2>/dev/null; then rm -rf "$PORTS_DIR/ports.lock"; mkdir "$PORTS_DIR/ports.lock"
      else refuse "canonical-ports environment lock held by pid ${holder:-unknown}"; fi
    }
    echo "${DF_OWNER_PID:-$PPID}" > "$PORTS_DIR/ports.lock/owner"
  fi

  local web=""
  # a board before anything starts: with none free the start is refused (75) and nothing is left to take down
  if [ "$FW" = hil ]; then STEP=board; hil_claim; log "claimed board $(printf '%s' "$BOARD_JSON" | node -e 'const b=JSON.parse(require("fs").readFileSync(0,"utf8"));process.stdout.write(b.id+" ("+b.chip+", "+b.port+")")')"; fi
  # a hil project of a mixed repository claims its board the same way (validate allows one); BOARD_JSON is kept for record_board
  local mixed_board="" k=0
  while [ "$k" -lt "$MIX_N" ]; do
    if [ "${P_TYPE[$k]}" = hil ]; then
      STEP=board; mixed_board="$( use_project "$k"; hil_claim >/dev/null; printf '%s' "$BOARD_JSON" )" || exit $?
      BOARD_JSON="$mixed_board"
      log "claimed board for ${P_DIR[$k]}: $(printf '%s' "$BOARD_JSON" | node -e 'const b=JSON.parse(require("fs").readFileSync(0,"utf8"));process.stdout.write(b.id+" ("+b.chip+", "+b.port+")")')"
    fi
    k=$((k + 1))
  done
  if [ -n "$FW" ]; then
    write_fw_compose
    # the command a builder runs a build or a host test with, as the skill and the guard's refusal name it
    write_env project="$project" key="$KEY" worktree="$WORKTREE" composeFile="$COMPOSE_FILE" override="" \
      mode="$(want_mode)" ports="$PORTS" webBaseUrl="" type="$FW" toolchain="$FW_TOOL" image="$FW_IMAGE" service=fw \
      ${QEMU_TARGET:+qemuTarget="$QEMU_TARGET"} ${WOKWI_CLI_VERSION:+wokwiCli="$WOKWI_CLI_VERSION"} \
      exec="docker compose -f $(printf '%q' "$COMPOSE_FILE") -p $project exec -T${SERVICE_USER:+ -u $(printf '%q' "$SERVICE_USER")} fw${FW_ENTRY:+ $FW_ENTRY}"
    [ "$FW" = hil ] && record_board
  elif [ "$ENV_TYPE" = none ]; then
    # a mixed repository of type none: the toolchain services are the whole project
    write_fw_compose
    write_env project="$project" key="$KEY" worktree="$WORKTREE" composeFile="$FW_FILE" override="" \
      mode=none ports=none webBaseUrl="" type=none
    record_firmware "$project"
    [ -n "$mixed_board" ] && record_board
  else
    write_override "$direct"
    case "$PORTS" in canonical) web="$WEB_BASE_URL" ;; direct) web="$direct" ;; esac
    write_env project="$project" key="$KEY" worktree="$WORKTREE" composeFile="$COMPOSE_FILE" override="$OVERRIDE" \
      mode="$(want_mode)" ports="$PORTS" webBaseUrl="$web"
    if [ "$MIX_N" -gt 0 ]; then write_fw_compose; record_firmware "$project"; [ -n "$mixed_board" ] && record_board; fi
  fi
  mark_live "$project"

  local ok=0
  trap '[ "$ok" = 1 ] || { log "up failed, tearing down $project"; mobile_down; do_down_quiet "$project"; }' EXIT
  # files the ticket itself already changed (an adopted worktree) are not the environment's rewrites: note them before anything runs
  node "$SELF_DIR/env-build-files.mjs" snapshot --worktree "$WORKTREE" >&2 || true
  STEP=submodules
  init_submodules || die "could not populate the submodules listed in environment.submodules"
  log "starting $project (ports $PORTS$([ "$DEVICE" = 1 ] && echo ", device"))"
  local out="$RUN_DIR/compose.out"
  if [ -n "$FW" ]; then
    # nothing to build: the pinned image is pulled once, when this machine does not have it yet
    STEP=pull
    if ! docker image inspect "$FW_IMAGE" >/dev/null 2>&1; then
      log "pulling $FW_IMAGE"
      docker pull "$FW_IMAGE" 2>&1 | tee "$out" >&2; rc="${PIPESTATUS[0]}"
      [ "$rc" = 0 ] || { FAIL_CODE="$rc"; FAIL_TAIL="$out"; die "could not pull $FW_IMAGE ($(exit_meaning "$rc")): check the name and tag, or run docker pull $FW_IMAGE"; }
    fi
  elif [ "$ENV_TYPE" = compose ]; then
    STEP=build
    compose "$project" build 2>&1 | tee "$out" >&2; rc="${PIPESTATUS[0]}"
    [ "$rc" = 0 ] || { FAIL_CODE="$rc"; FAIL_TAIL="$out"; die "compose build failed ($(exit_meaning "$rc"))"; }
  fi
  # each firmware project's pinned image, pulled once when this machine does not have it yet
  local m=0 img
  while [ "$m" -lt "$MIX_N" ]; do
    img="${P_IMAGE[$m]}"; STEP=pull
    if ! docker image inspect "$img" >/dev/null 2>&1; then
      log "pulling $img for ${P_DIR[$m]}"
      docker pull "$img" 2>&1 | tee "$out" >&2; rc="${PIPESTATUS[0]}"
      [ "$rc" = 0 ] || { FAIL_CODE="$rc"; FAIL_TAIL="$out"; die "could not pull $img for the firmware project ${P_DIR[$m]} ($(exit_meaning "$rc")): check the name and tag, or run docker pull $img"; }
    fi
    m=$((m + 1))
  done
  STEP=up
  compose "$project" up -d 2>&1 | tee "$out" >&2; rc="${PIPESTATUS[0]}"
  [ "$rc" = 0 ] || { FAIL_CODE="$rc"; FAIL_TAIL="$out"; die "compose up failed ($(exit_meaning "$rc"))"; }
  if [ -n "$FW" ]; then
    fw_install "$project" || die "$STEP failed ($(exit_meaning "$FAIL_CODE")): see the lines above"
  fi
  local n=0
  while [ "$n" -lt "$MIX_N" ]; do
    ( use_project "$n"; fw_install "$project" ) || { STEP="${P_DIR[$n]}: install"; FAIL_TAIL="$RUN_DIR/fw-install.out"; die "the emulator or simulator of the firmware project ${P_DIR[$n]} could not be installed: see the lines above"; }
    n=$((n + 1))
  done
  STEP=setup
  # environment.setup is the compose stack's: type none has no service to run it in
  [ "$ENV_TYPE" = none ] || run_setup "$project" || die "setup $SETUP_FAILED"
  FAIL_CODE=""; FAIL_TAIL=""
  # setup steps may refresh lockfiles: seal them so QA does not read them as the ticket's edits
  node "$SELF_DIR/env-build-files.mjs" seal --worktree "$WORKTREE" >&2 || true
  # direct ports picked for concurrency on an engine that may not serve the direct address: say so before the wait that would time out
  if [ "$PORTS" = direct ]; then
    local ports_warning
    if [ "$DEVICE" = 1 ]; then ports_warning="$(node "$SELF_DIR/ports-mode.mjs" --warning --device 2>/dev/null || true)"
    else ports_warning="$(node "$SELF_DIR/ports-mode.mjs" --warning 2>/dev/null || true)"; fi
    [ -n "$ports_warning" ] && log "$ports_warning"
  fi
  wait_verified "$project"
  FAIL_CODE=""; FAIL_TAIL=""
  STEP="direct address"
  if [ "$PORTS" = direct ]; then
    local shown; shown="$(url_shown "$direct")"
    log "probing the direct address from this machine: $shown"
    if ! wait_direct "$direct"; then
      [ "$DIRECT_CODE" = 000 ] && die "the engine did not make the stack reachable from this machine: $shown did not answer within ${READY_TIMEOUT}s (environment.directHost is $(cfg directHost); an engine that does not name containers that way needs another value)"
      die "the stack is reachable at its direct address but not serving: $shown still answered HTTP $DIRECT_CODE after ${READY_TIMEOUT}s"
    fi
    if [ "$DEVICE" = 1 ]; then
      local ip ipurl ipshown
      STEP="container address"
      ip="$(container_ip "$project")" || die "could not read the IP address of the service $SERVICE (docker inspect): an Android emulator reaches a direct stack only by that address"
      ipurl="$(ip_url "$WEB_BASE_URL" "$ip")"; ipshown="$(url_shown "$ipurl")"
      log "probing the container address from this machine: $ipshown"
      if ! wait_direct "$ipurl"; then
        [ "$DIRECT_CODE" = 000 ] && die "the stack answers by name but its container address $ipshown did not answer within ${READY_TIMEOUT}s: an Android emulator reaches a direct stack only by that address (its DNS cannot see the name)"
        die "the container address $ipshown answered HTTP $DIRECT_CODE after ${READY_TIMEOUT}s: an Android emulator reaches a direct stack only by that address"
      fi
      record_ip "$ip" "$ipurl" "$direct"
    fi
  fi
  if [ "$DEVICE" = 1 ]; then
    STEP="mobile lane"
    mobile_up
  fi
  STEP=verify
  do_verify || die "environment did not meet the contract"
  ok=1
  trap - EXIT
  log "ready: $project"
}

# do_down_quiet PROJECT: every caller runs it while env.json still records the stack being taken down (do_down and the
# replace path remove the record after it; the EXIT trap of up runs after write_env), so the recorded mode says whether the
# stack held the ports lock: only a canonical or device stack takes it. The same owner pid can hold the lock for a canonical
# stack elsewhere, and a direct or isolated stack going down must not release that.
do_down_quiet() {
  local project="$1"
  compose "$project" down -v --remove-orphans >/dev/null 2>&1 || \
    docker ps -aq --filter "label=com.docker.compose.project=$project" | xargs -r docker rm -f >/dev/null 2>&1
  forget_live "$project"
  { [ "$FW" = hil ] || [ -n "$(env_get_path boardLock.id)" ]; } && hil_release
  case "$(env_get mode)" in
    canonical|device)
      [ "$(env_get ports)" != direct ] && [ -d "$PORTS_DIR/ports.lock" ] && [ "$(cat "$PORTS_DIR/ports.lock/owner" 2>/dev/null)" = "${DF_OWNER_PID:-$PPID}" ] && rm -rf "$PORTS_DIR/ports.lock" ;;
  esac
  return 0
}

do_down() {
  local project; project="$(env_get project)"
  if [ -z "$project" ]; then
    # a remote environment started nothing: only the record and, with --device, the dev server are ours
    [ "$(env_get device)" = true ] && bash "$SELF_DIR/mobile-env.sh" down --worktree "$WORKTREE"
    [ -f "$ENV_JSON" ] && rm -f "$ENV_JSON"
    log "nothing to take down for this worktree"; return 0
  fi
  # env.json is written by the run, so it is not trusted to name what to remove: only a project this script makes (df-<key>)
  valid_project "$project" || die "refusing to take down '$(printf '%s' "$project" | cut -c1-40)': not a project this script started (df-<key>); env.json was not used"
  [ "$(env_get mode)" = "device" ] && bash "$SELF_DIR/mobile-env.sh" down --worktree "$WORKTREE"
  do_down_quiet "$project"
  rm -f "$ENV_JSON"
  [ -n "$FW" ] && rm -f "$COMPOSE_FILE"
  [ -n "$FW_DECLARED" ] && rm -f "$FW_FILE"
  log "down: $project"
}

# A stack whose worktree still exists and whose run.json changed within SPARE_MINUTES belongs to a ticket
# that is about to be resumed (its pass died, the work did not); sweeping it would resume against nothing.
SPARE_MINUTES="${DF_SWEEP_SPARE_MINUTES:-180}"
fresh_worktree() { # a worktree that still exists and whose run.json changed within SPARE_MINUTES
  local wt="$1"
  [ -n "$wt" ] && [ -f "$wt/.dev-factory/run.json" ] && [ -n "$(find "$wt/.dev-factory/run.json" -mmin "-$SPARE_MINUTES" 2>/dev/null)" ]
}
fresh_stray() { fresh_worktree "$(sed -n 2p "$STATE_DIR/live/$1" 2>/dev/null)"; }

# A stack that names its owner on its own containers is in use when that owner's pid is alive, or when its worktree is still
# being worked on. This holds from any state folder, which the live/ file does not. No labels (a stack started before they
# existed) or a docker that does not answer: not in use by this rule, so the live-file rule alone decides. Limits: the owner label
# is written when the stack is created and is not updated when a resumed ticket reuses it, so after a resume the worktree check
# is what protects it from a sweep in another state folder (the live file still protects it in its own); and kill -0 treats a pid
# of another user as dead, while a reused pid keeps a dead stack until that pid exits, the same convention live_projects uses.
labelled_in_use() {
  local first owner wt
  first="$(docker ps -a --filter "label=com.docker.compose.project=$1" --format '{{.Label "dev-factory.owner"}}|{{.Label "dev-factory.worktree"}}' 2>/dev/null | sed -n 1p)"
  owner="${first%%|*}"; wt=""
  case "$first" in *'|'*) wt="${first#*|}" ;; esac
  case "$owner" in ''|*[!0-9]*|0) ;; *) kill -0 "$owner" 2>/dev/null && return 0 ;; esac
  fresh_worktree "$wt"
}

do_sweep() {
  command -v docker >/dev/null 2>&1 || { log "docker not installed, nothing to sweep"; return 0; }
  local live; live="$(live_projects)"
  local projects
  projects="$(docker compose ls -a --format json 2>/dev/null | node -e 'let t="";process.stdin.on("data",d=>t+=d).on("end",()=>{try{for(const p of JSON.parse(t))if(p.Name.startsWith("df-"))console.log(p.Name)}catch(e){}})')"
  local swept=0
  for p in $projects; do
    if ! printf '%s\n' "$live" | grep -qx "$p" && ! fresh_stray "$p" && ! labelled_in_use "$p"; then
      log "sweeping orphan $p"
      docker ps -aq --filter "label=com.docker.compose.project=$p" | xargs -r docker rm -f >/dev/null 2>&1
      docker network ls -q --filter "label=com.docker.compose.project=$p" | xargs -r docker network rm >/dev/null 2>&1
      docker volume ls -q --filter "label=com.docker.compose.project=$p" | xargs -r docker volume rm >/dev/null 2>&1
      forget_live "$p"; swept=$((swept + 1))
    fi
  done
  if [ -d "$PORTS_DIR/ports.lock" ]; then
    local holder; holder="$(cat "$PORTS_DIR/ports.lock/owner" 2>/dev/null || true)"
    if [ -z "$holder" ] || ! kill -0 "$holder" 2>/dev/null; then rm -rf "$PORTS_DIR/ports.lock"; log "released stale ports lock"; fi
  fi
  log "sweep done ($swept removed)"
}

case "$cmd" in
  up) do_up ;;
  verify) do_verify ;;
  down) do_down ;;
  sweep) do_sweep ;;
  *) echo "usage: e2e-env.sh up|verify|down|sweep [--worktree DIR] [--key KEY] [--ports canonical|direct|none] [--device] [--firmware DIR[,DIR]] [--remote ENV [--account NAME]]" >&2; exit 3 ;;
esac
