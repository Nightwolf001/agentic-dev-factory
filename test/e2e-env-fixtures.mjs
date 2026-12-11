// What the e2e-env*.test.mjs files share. They are one subject in several files because the tests of one file run one after another.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { writeStub } from './stub.mjs';

export const SCRIPT = new URL('../scripts/e2e-env.sh', import.meta.url).pathname;

// A fake docker that records every call; `compose ls` lists one df-* project and `config --services` one service.
// `labels` is what `ps -a --filter label=... --format ...` prints: the owner and worktree labels of the project's first container.
// `env` adds variables to every run.
export function fixture(config = {}, { labels = '', env: more = {} } = {}) {
	const base = fs.mkdtempSync(path.join(os.tmpdir(), 'df-e2e-'));
	const bin = path.join(base, 'bin');
	const state = path.join(base, 'state');
	const worktree = path.join(base, 'wt');
	for (const d of [bin, state, path.join(worktree, '.devcontainer'), path.join(worktree, '.dev-factory'), path.join(state, 'live')])
		fs.mkdirSync(d, { recursive: true });
	fs.writeFileSync(path.join(worktree, '.devcontainer/docker-compose.yml'), 'services: {}\n');
	fs.writeFileSync(path.join(worktree, '.dev-factory/run.json'), '{}');
	fs.writeFileSync(path.join(worktree, 'dev-factory.config.json'), JSON.stringify(config));
	writeStub(
		path.join(bin, 'docker'),
		`#!/bin/bash
echo "$@" >> "${base}/docker.log"
case "$*" in
  *"compose ls"*) echo '[{"Name":"df-app-1"}]' ;;
  *"config --services"*) echo api ;;
  *"ps -a --filter"*"--format"*) cat "${base}/labels" ;;
  *"ps -aq"*) echo c1 ;;
  *" build"*|*" up -d"*|*" exec "*) exit 0 ;;
  *) exit 1 ;;
esac
`,
	);
	fs.writeFileSync(path.join(base, 'labels'), labels);
	const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, DF_STATE_DIR: state, DF_OWNER_PID: String(process.pid), ...more };
	const run = (...args) => spawnSync('bash', [SCRIPT, ...args], { env, encoding: 'utf8', cwd: worktree });
	const log = () => (fs.existsSync(path.join(base, 'docker.log')) ? fs.readFileSync(path.join(base, 'docker.log'), 'utf8') : '');
	return { base, state, worktree, run, log };
}

// The script records the worktree as `cd "$path" && pwd` prints it: the path as given, with a symlinked
// ancestor left in place. realpathSync would resolve it (macOS's temp folder /var is a link to
// /private/var), so the expectation asks the same shell builtin. The path travels as an argument, never
// inside the program text, so a quote, backslash or dollar sign in it stays inert.
export const loggedPath = (dir) => spawnSync('bash', ['-c', 'cd "$1" && pwd', '_', dir], { encoding: 'utf8' }).stdout.replace(/\n$/, '');

// ---- readiness: the process check's contract, and what a failure leaves behind ----

// fixture() with a healthy stack whose process check (`check-proc`) exits with the codes listed, one per run (the last one repeats),
// printing `check run <n>`. `cases` adds lines to the fake docker's case statement ahead of the defaults.
export function readyFixture({ setup = [], codes = ['0'], cases = '', env: more = {} } = {}) {
	const f = fixture({
		environment: { type: 'compose', composeFile: '.devcontainer/docker-compose.yml', service: 'app', processCheck: 'check-proc', setup },
	});
	fs.writeFileSync(path.join(f.base, 'codes'), codes.join('\n') + '\n');
	writeStub(
		path.join(f.base, 'bin/docker'),
		`#!/bin/bash
echo "$@" >> "${f.base}/docker.log"
case "$*" in
  *"config --services"*) echo app ;;
  *"ps -a --format json"*) echo '{"Service":"app","State":"running"}' ;;
${cases}
  *"bash -c check-proc"*)
    n=$(( $(cat "${f.base}/count" 2>/dev/null || echo 0) + 1 )); echo "$n" > "${f.base}/count"; echo "check run $n"
    code="$(sed -n "\${n}p" "${f.base}/codes")"; [ -n "$code" ] || code="$(tail -n 1 "${f.base}/codes")"; exit "$code" ;;
  *) exit 0 ;;
esac
`,
	);
	const env = { ...process.env, PATH: `${path.join(f.base, 'bin')}:${process.env.PATH}`, DF_STATE_DIR: f.state, DF_OWNER_PID: String(process.pid) };
	Object.assign(env, { DF_READY_TIMEOUT: '30', DF_CHECK_INTERVAL: '0' }, more);
	const run = (...args) => spawnSync('bash', [SCRIPT, ...args], { env, encoding: 'utf8', cwd: f.worktree });
	const count = () => Number(fs.existsSync(path.join(f.base, 'count')) ? fs.readFileSync(path.join(f.base, 'count'), 'utf8') : 0);
	const failure = () => JSON.parse(fs.readFileSync(path.join(f.worktree, '.dev-factory/env-failure.json'), 'utf8'));
	const failed = () => fs.existsSync(path.join(f.worktree, '.dev-factory/env-failure.json'));
	return { ...f, run, count, failure, failed };
}

// ---- --ports direct: the stack at its own address, reached from this machine ----

export const DIRECT_CFG = {
	environment: {
		type: 'compose',
		composeFile: '.devcontainer/docker-compose.yml',
		service: 'app',
		pingUrl: 'http://localhost:3000/api/health?token=SECRET',
		webBaseUrl: 'http://localhost:3000',
	},
};

// fixture() with a docker whose stack is healthy (so `up` gets through verify) and a fake curl for the probe from this machine:
// it logs its arguments to curl.log and prints the HTTP status held in the file curl-answer, as `-w '%{http_code}'` does; 000 is
// no connection, which real curl also reports with a non-zero exit. `answers` is true (200), false (000) or a status.
// `state` shares one state folder between fixtures; `env` adds variables to every run.
export function directFixture(config = DIRECT_CFG, { answers = true, ipAnswers, ip = '192.168.97.2', state, env: more = {} } = {}) {
	const f = fixture(config);
	writeStub(
		path.join(f.base, 'bin/docker'),
		`#!/bin/bash
echo "$@" >> "${f.base}/docker.log"
case "$*" in
  *"compose ls"*) echo '[{"Name":"df-app-1"}]' ;;
  *"config --services"*) echo api ;;
  *"ps -a --format json"*) echo '{"Service":"api","State":"running"}' ;;
  *"ps -aq"*) echo c1 ;;
  *"ps -q"*) echo c1 ;;
  *"inspect"*) printf '%s' "${ip ? ip + ' ' : ''}" ;;
  *) exit 0 ;;
esac
`,
	);
	writeStub(
		path.join(f.base, 'bin/curl'),
		`#!/bin/bash
echo "$@" >> "${f.base}/curl.log"
code="$(cat "${f.base}/curl-answer" 2>/dev/null)"
case "$*" in *"${ip}"*) [ -f "${f.base}/curl-answer-ip" ] && code="$(cat "${f.base}/curl-answer-ip")" ;; esac
printf '%s' "\${code:-000}"
[ "\${code:-000}" = 000 ] && exit 7
exit 0
`,
	);
	const answer = (a) => fs.writeFileSync(path.join(f.base, 'curl-answer'), a === true ? '200' : a === false ? '000' : String(a));
	answer(answers);
	if (ipAnswers !== undefined)
		fs.writeFileSync(path.join(f.base, 'curl-answer-ip'), ipAnswers === true ? '200' : ipAnswers === false ? '000' : String(ipAnswers));
	const stateDir = state ?? f.state;
	const env = {
		...process.env,
		PATH: `${path.join(f.base, 'bin')}:${process.env.PATH}`,
		DF_STATE_DIR: stateDir,
		DF_OWNER_PID: String(process.pid),
		DF_READY_TIMEOUT: '0',
	};
	delete env.DF_PING_URL;
	Object.assign(env, more);
	const run = (...args) => spawnSync('bash', [SCRIPT, ...args], { env, encoding: 'utf8', cwd: f.worktree });
	const record = () => JSON.parse(fs.readFileSync(path.join(f.worktree, '.dev-factory/env.json'), 'utf8'));
	const curlLog = () => (fs.existsSync(path.join(f.base, 'curl.log')) ? fs.readFileSync(path.join(f.base, 'curl.log'), 'utf8') : '');
	const locked = () => fs.existsSync(path.join(stateDir, 'ports.lock'));
	return { ...f, state: stateDir, env, run, record, curlLog, answer, locked };
}
export const withEnv = (more) => ({ environment: { ...DIRECT_CFG.environment, ...more } });

// ---- --ports direct --device: the stack at its own address for a simulator and an emulator ----

export const ROOT = path.resolve(path.dirname(SCRIPT), '..');

// directFixture() running a copy of the plugin whose mobile lane is a stub that logs its arguments to lane.log and exits with
// `laneExit`: the real lane needs a simulator or an emulator, and mobile.test.mjs covers it.
export function deviceFixture(opts = {}) {
	const f = directFixture(opts.directCfg ?? DIRECT_CFG, opts);
	const plugin = path.join(f.base, 'plugin');
	fs.cpSync(ROOT, plugin, { recursive: true, filter: (src) => !/\/(\.git|node_modules|test|docs)(\/|$)/.test(src) });
	// `laneStderr`: lines the stub lane prints on its standard error before it exits
	const stderr = (opts.laneStderr ?? []).map((l) => `echo ${JSON.stringify(l)} >&2\n`).join('');
	writeStub(path.join(plugin, 'scripts/mobile-env.sh'), `#!/bin/bash\necho "$@" >> "${f.base}/lane.log"\n${stderr}exit ${opts.laneExit ?? 0}\n`);
	const run = (...args) => spawnSync('bash', [path.join(plugin, 'scripts/e2e-env.sh'), ...args], { env: f.env, encoding: 'utf8', cwd: f.worktree });
	const lane = () => (fs.existsSync(path.join(f.base, 'lane.log')) ? fs.readFileSync(path.join(f.base, 'lane.log'), 'utf8') : '');
	return { ...f, run, lane };
}
