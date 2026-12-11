// What the mobile*.test.mjs files share. They are one subject in several files because the tests of one file run one after another.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { writeStub } from './stub.mjs';

export const ROOT = path.resolve(import.meta.dirname, '..');
export const MOBILE = path.join(ROOT, 'scripts/mobile-env.sh');
// the machine's own lsof, found before the stubs go first on PATH: the stubs answer the port questions and pass the read-only
// question of a process's working folder (-d cwd) to it, so teardown can tell a Metro this run started from anything else
export const REAL_LSOF = spawnSync('bash', ['-c', 'command -v lsof'], { encoding: 'utf8' }).stdout.trim();
export const cwdFromRealLsof = REAL_LSOF ? `exec "${REAL_LSOF}" "$@"` : 'exit 0';

// ---- the lane, with stubs for the tools ----

export function lane({ platform, mobile = {}, env = {}, record = {} } = {}) {
	const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'df-lane-')));
	const bin = path.join(home, 'bin');
	const wt = path.join(home, 'wt');
	fs.mkdirSync(bin);
	fs.mkdirSync(path.join(wt, 'app/ios'), { recursive: true });
	fs.mkdirSync(path.join(wt, 'app/android/app'), { recursive: true });
	fs.mkdirSync(path.join(wt, '.dev-factory'));
	fs.writeFileSync(path.join(wt, 'app/ios/Podfile.lock'), 'PODS\n');
	fs.writeFileSync(path.join(wt, 'app/android/build.gradle'), 'android {}\n');
	fs.writeFileSync(path.join(wt, '.dev-factory/env.json'), JSON.stringify({ project: 'df-app-1', mode: 'device', ...record }));
	fs.writeFileSync(path.join(wt, '.dev-factory/run.json'), JSON.stringify({ key: 'APP-1', ...(platform ? { platform } : {}) }));
	const calls = path.join(home, 'calls.log');
	fs.writeFileSync(
		path.join(wt, 'dev-factory.config.json'),
		JSON.stringify({
			mobile: {
				appDir: 'app',
				install: null,
				pods: null,
				prepare: null,
				androidAvd: 'Pixel_API_34',
				start: `bash -c 'echo "metro $*" >> "${calls}"; sleep 60' x`,
				build: `echo "ios-build {udid} {port}" >> "${calls}"`,
				androidBuild: `echo "android-build {serial} {port}" >> "${calls}"`,
				androidReversePorts: [3000],
				...mobile,
			},
		}),
	);
	const stub = (name, body) => writeStub(path.join(bin, name), `#!/bin/bash\n${body}\n`);
	const devices = path.join(home, 'adb-devices');
	stub(
		'adb',
		`echo "adb $*" >> "${calls}"
case "$1" in
  devices) echo "List of devices attached"; cat "${devices}" 2>/dev/null ;;
  -s) shift; s="$1"; shift
    case "$1 $2" in
      "emu avd") cat "${home}/avd-$s" 2>/dev/null; echo OK ;;
      "shell getprop") echo 1 ;;
      "reverse "*) : ;;
      "emu kill") : ;;
    esac ;;
esac
exit 0`,
	);
	stub(
		'emulator',
		`case "$1" in
  -list-avds) echo Pixel_API_34; echo Other_AVD ;;
  -avd) echo "emulator $*" >> "${calls}"; n=$(grep -c . "${devices}" 2>/dev/null); s="emulator-$((5554 + 2 * \${n:-0}))"; echo "$s device" >> "${devices}"; echo "$2" > "${home}/avd-$s" ;;
esac
exit 0`,
	);
	stub('curl', 'case "$*" in *"/status"*) echo packager-status:running ;; *) : ;; esac; echo "curl $*" >> "' + calls + '"; exit 0');
	stub('lsof', `echo "$*" >> "${home}/lsof.log"; case "$*" in *"-d cwd"*) ${cwdFromRealLsof} ;; esac; exit 0`);
	// the proxy to a container port: the sandbox the tests run in has no network, so a stub that answers with a host port
	stub(
		'proxy',
		`echo "proxy $*" >> "${calls}"; while [ $# -gt 0 ]; do [ "$1" = --port-file ] && f="$2"; shift; done; n=$(ls "${home}"/proxy-port-* 2>/dev/null | wc -l | tr -d ' '); touch "${home}/proxy-port-$n"; echo $((41001 + n)) > "$f"; exec sleep 60`,
	);
	stub('xcodebuild', `echo "Xcode \${DF_TEST_XCODE:-15.4}"`);
	stub(
		'xcrun',
		`echo "xcrun $*" >> "${calls}"
case "$1 $2" in
  "simctl list") echo '{"devices":{"com.apple.CoreSimulator.SimRuntime.iOS-17-5":[{"name":"iPhone 16","udid":"UDID-1","state":"Booted","deviceTypeIdentifier":"com.apple.CoreSimulator.SimDeviceType.iPhone-16"}'"$(cat "${home}/created" 2>/dev/null)"']}}' ;;
  "simctl create") n=$(( $(grep -c udid "${home}/created" 2>/dev/null || echo 0) + 2 )); printf ',{"name":"%s","udid":"UDID-%s","state":"Shutdown","deviceTypeIdentifier":"%s"}' "$3" "$n" "$4" >> "${home}/created"; echo "UDID-$n" ;;
  "simctl get_app_container") [ -f "${home}/installed-$3" ]; exit $? ;;
esac
exit 0`,
	);
	const runEnv = {
		...process.env,
		PATH: `${bin}:${process.env.PATH}`,
		HOME: home,
		DF_STATE_DIR: path.join(home, 'state'),
		DF_MOBILE_PLATFORM: '',
		ANDROID_SDK_ROOT: path.join(home, 'sdk'),
		DF_PORT_PROXY: path.join(bin, 'proxy'),
		...env,
	};
	const run = (...a) => spawnSync('bash', [MOBILE, ...a, '--worktree', wt], { encoding: 'utf8', env: runEnv, cwd: wt, timeout: 60000 });
	// a second worktree of the same repository on the same machine: another task built at the same time
	const another = (name) => {
		const w = path.join(home, name);
		fs.cpSync(wt, w, { recursive: true });
		for (const f of ['metro.pid', 'emulator.pid']) fs.rmSync(path.join(w, '.dev-factory', f), { force: true });
		fs.writeFileSync(path.join(w, '.dev-factory/env.json'), JSON.stringify({ project: `df-${name}`, mode: 'device', ...record }));
		return {
			wt: w,
			run: (...a) => spawnSync('bash', [MOBILE, ...a, '--worktree', w], { encoding: 'utf8', env: runEnv, cwd: w, timeout: 60000 }),
			envJson: () => JSON.parse(fs.readFileSync(path.join(w, '.dev-factory/env.json'), 'utf8')),
		};
	};
	const log = () => (fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8') : '');
	const envJson = () => JSON.parse(fs.readFileSync(path.join(wt, '.dev-factory/env.json'), 'utf8'));
	return { home, wt, run, log, envJson, devices, runEnv, another, state: path.join(home, 'state') };
}

// ---- a direct stack: the app's API address differs by platform ----

export const DIRECT_RECORD = {
	ports: 'direct',
	webBaseUrl: 'http://app.df-app-1.orb.local:3000',
	directIp: '192.168.97.2',
	directIpUrl: 'http://192.168.97.2:3000',
};
// the stubs' log is known only once the lane exists, so the commands name it through $CALLS, which the lane exports
export const withCalls = (l) => ({ ...l.runEnv, CALLS: path.join(l.home, 'calls.log') });
