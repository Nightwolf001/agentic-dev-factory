// What the scheduler*.test.mjs files share. They are one subject in several files because the tests of one file run one after another.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { writeStub } from './stub.mjs';

export const ROOT = new URL('../', import.meta.url).pathname.replace(/\/$/, '');
export const SCRIPT = path.join(ROOT, 'scripts/scheduler.sh');

// A repository, a home folder and stubs for launchctl and gh that remember what they were asked to do.
export function fixture(config = {}) {
	const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'df-sched-')));
	const repo = path.join(home, 'repo');
	const bin = path.join(home, 'bin');
	fs.mkdirSync(repo);
	fs.mkdirSync(bin);
	fs.mkdirSync(path.join(home, 'loaded'));
	spawnSync('git', ['init', '-q'], { cwd: repo });
	fs.writeFileSync(path.join(repo, 'dev-factory.config.json'), JSON.stringify(config));
	// launchctl: bootstrap loads a label, bootout unloads it, print succeeds only for a loaded one
	writeStub(
		path.join(bin, 'launchctl'),
		`#!/bin/sh
echo "launchctl $@" >> "$HOME/calls.log"
case "$1" in
  bootstrap) b=$(basename "$3" .plist); : > "$HOME/loaded/$b" ;;
  bootout) b=$(basename "$2"); [ -f "$HOME/loaded/$b" ] && rm "$HOME/loaded/$b" || exit 3 ;;
  print) b=$(basename "$2"); [ -f "$HOME/loaded/$b" ] || exit 113 ;;
esac
exit 0
`,
	);
	writeStub(
		path.join(bin, 'gh'),
		`#!/bin/sh
echo "gh $@" >> "$HOME/calls.log"
case "$*" in
  "workflow list"*) cat "$HOME/wf-state" 2>/dev/null ;;
  "workflow disable"*) echo disabled_manually > "$HOME/wf-state" ;;
  "workflow enable"*) echo active > "$HOME/wf-state" ;;
esac
exit 0
`,
	);
	// claude and plutil are stubs too: install.sh must not reach the network or touch the real plugin set
	// (claude lists no plugin as installed: plugins.mjs reads `plugin list --json`)
	for (const n of ['claude', 'plutil'])
		writeStub(path.join(bin, n), `#!/bin/sh\necho "$0 $@" >> "$HOME/calls.log"\ncase "$*" in "plugin list --json"*) echo '[]' ;; esac\nexit 0\n`);
	const env = {
		...process.env,
		HOME: home,
		PATH: `${bin}:${process.env.PATH}`,
		DF_STATE_DIR: path.join(home, 'state'),
		DF_REPO: repo,
		DF_RUNTIME: 'local',
		DF_SCHEDULER: 'launchd',
	};
	const run = (...args) => spawnSync('bash', [SCRIPT, ...args], { encoding: 'utf8', env, cwd: repo });
	const calls = () => (fs.existsSync(path.join(home, 'calls.log')) ? fs.readFileSync(path.join(home, 'calls.log'), 'utf8') : '');
	const agents = path.join(home, 'Library/LaunchAgents');
	// pretend the jobs were installed and loaded
	const install = () => {
		fs.mkdirSync(agents, { recursive: true });
		const slug = spawnSync('bash', ['-c', `DIR="${ROOT}"; . "${ROOT}/scripts/runtime.sh"; df_slug "${repo}"`], {
			encoding: 'utf8',
			env,
		}).stdout.trim();
		for (const j of ['tick', 'improve']) {
			fs.writeFileSync(path.join(agents, `com.dev-factory.${slug}.${j}.plist`), '<plist/>');
			fs.writeFileSync(path.join(home, 'loaded', `com.dev-factory.${slug}.${j}`), '');
		}
		return slug;
	};
	return { home, repo, env, run, calls, install, agents };
}

// ---- a pass that could not reach a tool keeps its frontier ----

// A machine on which the doctor passes: a git identity, a claude that lists the required plugins and answers with `claudeResult`.
// The stand-in claude answers the usage probe (started with --input-format stream-json) with the 5-hour percent in $HOME/usage-5h
// (10 when absent) and counts each probe in $HOME/probes.log. Any other call is a pass: it records its arguments, the DF_USAGE_SLOTS
// it was given and a session marker, sleeps $HOME/pass-sleep seconds when that file exists, and prints a stream-json pass:
// `opts.stream` (the lines as they are) or the one result line made from `claudeResult`.
export function passFixture(claudeResult, opts = {}) {
	const f = fixture({ tasks: { source: 'local' }, sources: { local: { dir: '.factory/tasks' } }, ...(opts.config ?? {}) });
	spawnSync('git', ['config', 'user.name', 'Dev One'], { cwd: f.repo });
	spawnSync('git', ['config', 'user.email', 'dev@example.com'], { cwd: f.repo });
	const out = path.join(f.home, 'claude-result.json');
	fs.writeFileSync(out, opts.stream ?? `${JSON.stringify({ type: 'result', ...claudeResult })}\n`);
	// opts.results: what each session after the first answers, in order. Without it every session answers claudeResult.
	(opts.results ?? []).forEach((r, i) =>
		fs.writeFileSync(
			path.join(f.home, `claude-result-${i + 2}.json`),
			typeof r === 'string' ? r : `${JSON.stringify({ type: 'result', ...r })}\n`,
		),
	);
	const probeAnswer = (pct) =>
		JSON.stringify({
			type: 'control_response',
			response: {
				subtype: 'success',
				request_id: 'u1',
				response: {
					subscription_type: 'max',
					rate_limits_available: true,
					rate_limits: {
						five_hour: { utilization: pct, resets_at: '2099-01-01T00:00:00Z' },
						seven_day: { utilization: 20, resets_at: '2099-01-02T00:00:00Z' },
					},
				},
			},
		});
	writeStub(
		path.join(f.home, 'bin/claude'),
		`#!/bin/sh
case "$1 $2" in
  "plugin list") echo "superpowers@claude-plugins-official frontend-design@claude-plugins-official code-simplifier@claude-plugins-official dev-factory@dev-factory"; exit 0 ;;
  "plugin marketplace") exit 0 ;;
esac
case "$1" in --version) echo "9.9.9"; exit 0 ;; --help) echo help >> "$HOME/help-calls"; cat "$HOME/claude-help" 2>/dev/null || echo "  --autocompact <auto|tokens>"; exit 0 ;; esac
for a in "$@"; do
  if [ "$a" = "--input-format" ]; then
    read -r line
    echo probe >> "$HOME/probes.log"
    pct=$(cat "$HOME/usage-5h" 2>/dev/null || echo 10)
    printf '%s\\n' '${probeAnswer('PCT')}' | sed "s/\\"PCT\\"/$pct/"
    exit 0
  fi
done
printf '%s\\n' "$@" > "${path.join(f.home, 'claude-args')}"
if [ "$1" = -p ]; then
  n=$(cat "$HOME/session-count" 2>/dev/null || echo 0); n=$((n + 1)); echo "$n" > "$HOME/session-count"
  printf '%s\n' "$@" > "$HOME/claude-args-$n"
  echo "\${DF_USAGE_SLOTS-unset}" > "$HOME/slots"
  echo "\${DF_DISK_LOW-unset}" > "$HOME/disk-low"
  : > "$HOME/session-started"
  env > "$HOME/session-env"
  [ -f "$HOME/pass-sleep" ] && sleep "$(cat "$HOME/pass-sleep")"
  [ -f "$HOME/before-session-$n" ] && . "$HOME/before-session-$n"
  if [ -f "$HOME/claude-result-$n.json" ]; then cat "$HOME/claude-result-$n.json"; exit 0; fi
fi
cat "${out}"
`,
	);
	writeStub(path.join(f.home, 'bin/gh'), '#!/bin/sh\nexit 0\n');
	const state = path.join(f.home, 'state');
	fs.mkdirSync(state, { recursive: true });
	Object.assign(f.env, {
		DF_PREFLIGHT: 'off',
		CLAUDE_CODE_OAUTH_TOKEN: 'x',
		DF_LOG: path.join(f.home, 'tick.log'),
		DF_SCHEDULER_INTERVAL_MINUTES: '',
	});
	const pending = path.join(state, 'frontier.pending.json');
	const committed = path.join(state, 'frontier.json');
	const tick = () => {
		fs.writeFileSync(pending, JSON.stringify({ fingerprint: 'abc', at: new Date().toISOString() }));
		return spawnSync('bash', [path.join(ROOT, 'scripts/tick.sh')], { encoding: 'utf8', env: f.env, cwd: f.repo, timeout: 90000 });
	};
	const sessions = () => Number(fs.readFileSync(path.join(f.home, 'session-count'), 'utf8').trim());
	const argsOf = (n) => fs.readFileSync(path.join(f.home, `claude-args-${n}`), 'utf8').split('\n');
	const argOf = (n, flag) => {
		const a = argsOf(n);
		return a[a.indexOf(flag) + 1];
	};
	return { ...f, pending, committed, tick, state, sessions, argsOf, argOf };
}

// ---- the pass starts from the generated MCP config ----

export const RESULT = { result: 'tick: claimed=0 resumed=0 shipped=0 blocked=0 merged=0 skipped=0', is_error: false, subtype: 'success' };

// ---- a state folder of its own per repository (install --isolate) ----

export const slugOf = (f) =>
	spawnSync('bash', ['-c', `DIR="${ROOT}"; . "${ROOT}/scripts/runtime.sh"; df_slug "${f.repo}"`], { encoding: 'utf8', env: f.env }).stdout.trim();
export const plistOf = (f, job) => fs.readFileSync(path.join(f.agents, `com.dev-factory.${slugOf(f)}.${job}.plist`), 'utf8');

// ---- the pass runs with the validated model and effort ----

// A copy of the plugin whose doctor always passes, so the pass script's own check is what is tested.
export function pluginWithoutDoctor() {
	const copy = path.join(fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'df-plugin-'))), 'plugin');
	fs.cpSync(ROOT, copy, { recursive: true, filter: (src) => !/\/(\.git|node_modules)$/.test(src) });
	fs.writeFileSync(path.join(copy, 'scripts/doctor.sh'), '#!/usr/bin/env bash\necho "ok    doctor stand-in"\nexit 0\n');
	return copy;
}
export const logOf = (f) => fs.readFileSync(f.env.DF_LOG, 'utf8');
