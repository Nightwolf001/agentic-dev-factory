import './isolate-state.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { execFileSync, spawnSync } from 'node:child_process';
import {
	findRepoConfig,
	firmwareImage,
	firmwareProjects,
	firmwareService,
	firmwareToolchain,
	get,
	isLegacyConfig,
	layers,
	load,
	merge,
	notices,
	pinnedImage,
	projectConfig,
	requiredServers,
	setIn,
	sourceOf,
	touchedFirmwareProjects,
	userConfigFile,
	validate,
} from '../scripts/config.mjs';

test('shipped config is valid', () => assert.deepEqual(validate(load()), []));

test('the shipped defaults name no organisation, site or project', () => {
	const text = fs.readFileSync(new URL('../config.json', import.meta.url), 'utf8');
	assert.doesNotMatch(text, /olarm|atlassian\.net|@/i);
	const c = load();
	assert.equal(c.sources.jira.site, null);
	assert.deepEqual(c.sources.jira.projects, []);
	assert.equal(c.git.baseBranch, null, 'the base branch is the repository default unless configured');
	assert.deepEqual(c.pr.areaLabels, []);
});

test('the default task source needs no account: local files', () => {
	assert.equal(load().tasks.source, 'local');
	assert.deepEqual(validate(load()), []);
});

test('validate names missing keys and rejects an unknown source', () => {
	const c = load();
	delete c.caps.maxFixRounds;
	c.tasks.source = 'trello';
	const p = validate(c);
	assert.ok(p.includes('missing caps.maxFixRounds'));
	assert.ok(p.some((x) => /tasks\.source must be one of local, github, notion, jira/.test(x)));
});

test('each source asks only for what it needs', () => {
	const c = load();
	c.tasks.source = 'jira';
	let p = validate(c);
	assert.ok(p.includes('missing sources.jira.site') && p.includes('missing sources.jira.cloudId') && p.includes('missing sources.jira.projects'));
	c.sources.jira = { ...c.sources.jira, site: 'example.atlassian.net', cloudId: 'abc', projects: ['app'] };
	assert.ok(validate(c).some((x) => /upper-case/.test(x)));
	c.sources.jira.projects = ['APP'];
	assert.deepEqual(validate(c), []);
	c.tasks.source = 'notion';
	p = validate(c);
	assert.ok(p.includes('missing sources.notion.databaseId'));
	c.tasks.source = 'github';
	assert.deepEqual(validate(c), [], 'github needs nothing beyond gh');
	c.sources.github.repo = 'not a repo';
	assert.ok(validate(c).some((x) => /owner\/name/.test(x)));
});

test('the repository config merges over the defaults, objects key by key and arrays whole', () => {
	const merged = merge(load(), { tasks: { source: 'github' }, pr: { areaLabels: [{ path: 'api/', label: 'api' }] }, git: { baseBranch: 'main' } });
	assert.equal(merged.tasks.source, 'github');
	assert.equal(merged.tasks.label, 'dev-factory', 'untouched keys keep their default');
	assert.deepEqual(merged.pr.areaLabels, [{ path: 'api/', label: 'api' }]);
	assert.equal(merged.git.baseBranch, 'main');
});

test('the nearest dev-factory.config.json above the working directory is found, or DF_CONFIG names one', () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'df-cfg-'));
	const deep = path.join(root, 'a', 'b');
	fs.mkdirSync(deep, { recursive: true });
	assert.equal(findRepoConfig(deep, {}), null);
	fs.writeFileSync(path.join(root, 'dev-factory.config.json'), '{}');
	assert.equal(findRepoConfig(deep, {}), path.join(root, 'dev-factory.config.json'));
	const other = path.join(root, 'other.json');
	fs.writeFileSync(other, '{}');
	assert.equal(findRepoConfig(deep, { DF_CONFIG: other }), other);
});

test('source.* reads the active source, and DF_TASK_SOURCE switches it', () => {
	const config = load();
	assert.equal(get('source.states.inProgress', { config, env: {} }), 'in-progress');
	assert.equal(get('source.states.inProgress', { config, env: { DF_TASK_SOURCE: 'github' } }), 'df:in-progress');
	assert.equal(get('tasks.source', { config, env: { DF_TASK_SOURCE: 'notion' } }), 'notion');
});

test('environment overrides keep the base type', () => {
	const config = load();
	assert.equal(get('caps.maxConcurrent', { config, env: { DF_MAX_CONCURRENT: '2' } }), 2);
	assert.deepEqual(get('sources.jira.projects', { config, env: { DF_JIRA_PROJECTS: 'A1, B2' } }), ['A1', 'B2']);
	assert.equal(get('models.builder', { config, env: {} }), 'sonnet');
});

test('the hardware review axis is a known specialist axis, triggered only by KiCad files', () => {
	const c = load();
	assert.deepEqual(c.review.specialistAxes.hardware, ['**/*.kicad_*']);
	assert.deepEqual(validate(c), []);
	c.review.specialistAxes.hardware = [];
	assert.deepEqual(validate(c), []);
	c.review.specialistAxes.hardware = '*.kicad_sch';
	assert.ok(validate(c).includes('review.specialistAxes.hardware must be a list of globs'));
});

test('the firmware review axis is a known specialist axis with shipped globs', () => {
	const c = load();
	assert.ok(c.review.specialistAxes.firmware.includes('**/sdkconfig*'));
	assert.deepEqual(validate(c), []);
	c.review.specialistAxes.firmware = ['hw/**/*.h'];
	assert.deepEqual(validate(c), []);
	c.review.specialistAxes.firmware = 'sdkconfig';
	assert.ok(validate(c).includes('review.specialistAxes.firmware must be a list of globs'));
});

test('new blocks are validated', () => {
	const c = load();
	c.review.specialistAxes.bogus = ['x'];
	c.debug.maxDebugRounds = -1;
	c.telemetry.scrubPatterns = ['('];
	c.environment.type = 'vm';
	delete c.environments.dev;
	const p = validate(c);
	assert.ok(p.some((x) => /specialistAxes\.bogus/.test(x)));
	assert.ok(p.includes('debug.maxDebugRounds must be a non-negative integer'));
	assert.ok(p.some((x) => /invalid pattern/.test(x)));
	assert.ok(p.includes('environment.type must be none, compose, idf, pio, qemu, wokwi or hil'));
	assert.ok(p.includes('missing environments.dev'));
});

test('a compose environment names its service', () => {
	const c = load();
	c.environment = { type: 'compose', composeFile: 'c.yml', service: null };
	assert.ok(validate(c).includes('environment.service is required when environment.type is compose'));
});

// A firmware environment runs its builds in one pinned image: the version or the tag must say exactly which, never latest.
test('an idf environment needs a pinned ESP-IDF version, and an idf image override must be pinned too', () => {
	const fw = (environment) => {
		const c = load();
		c.environment = { ...c.environment, ...environment };
		return validate(c);
	};
	for (const version of ['v5.4.1', '5.4.1', 'v6.0', '5.3']) {
		assert.deepEqual(fw({ type: 'idf', idf: { version, image: null } }), [], version);
		assert.equal(firmwareImage({ environment: { type: 'idf', idf: { version } } }).image, `espressif/idf:v${version.replace(/^v/, '')}`);
	}
	for (const version of [null, 'latest', 'v5', 'release-v5.4', 'v5.4.1-rc', 'v5.4.x', 5.4]) {
		const p = fw({ type: 'idf', idf: { version, image: null } });
		assert.ok(
			p.some((x) => /^environment\.idf\.version must be an ESP-IDF release such as v5\.4\.1, 5\.4\.1 or v6\.0/.test(x)),
			`${version}: ${p}`,
		);
	}
	assert.deepEqual(fw({ type: 'idf', idf: { version: 'v5.4.1', image: 'mirror.local:5000/espressif/idf:v5.4.1' } }), []);
	assert.ok(fw({ type: 'idf', idf: { version: 'v5.4.1', image: 'espressif/idf:latest' } }).some((x) => /environment\.idf\.image must be/.test(x)));
	assert.ok(fw({ type: 'idf', idf: { version: 'v5.4.1', image: 'espressif/idf' } }).some((x) => /environment\.idf\.image must be/.test(x)));
	// a value set for a type not in use is still checked, so changing the type later cannot bring in a bad one
	assert.ok(fw({ type: 'none', idf: { version: 'latest', image: null } }).some((x) => /environment\.idf\.version must be/.test(x)));
	// the setup steps run in fw, so they are checked as for compose
	assert.ok(fw({ type: 'idf', idf: { version: 'v5.4.1', image: null }, setup: [42] }).some((x) => /environment\.setup must be a list/.test(x)));
});

test('a pio environment needs its own image, pinned by a tag that is not latest or by a digest', () => {
	const fw = (image) => {
		const c = load();
		c.environment = { ...c.environment, type: 'pio', pio: { image } };
		return validate(c);
	};
	for (const image of ['example/platformio:6.1.16', 'registry.local:5000/team/pio:2024.1', `example/pio@sha256:${'a'.repeat(64)}`])
		assert.deepEqual(fw(image), [], image);
	for (const image of [null, '', 'example/platformio', 'example/platformio:latest', 'registry.local:5000/pio', 'bad image:1', 'x@sha256:short']) {
		const p = fw(image);
		assert.ok(
			p.some((x) => /^environment\.pio\.image must name a PlatformIO image with a tag that is not latest/.test(x)),
			`${image}: ${p}`,
		);
	}
	assert.equal(pinnedImage('host:5000/name'), false, 'a registry port is not a tag');
	assert.equal(pinnedImage('host:5000/name:1.0'), true);
});

// qemu and wokwi are toolchain containers too: qemu runs on the idf image for one of the chips Espressif's QEMU emulates, wokwi on the
// idf or pio one with a pinned wokwi-cli. Their keys are checked whether or not the type is in use.
test('a hil environment needs the chip its boards are; a board label and the toolchain are checked whether or not the type is in use', () => {
	const fw = (environment) => {
		const c = load();
		c.environment = { ...c.environment, ...environment, hil: { ...c.environment.hil, ...environment.hil } };
		return validate(c);
	};
	assert.deepEqual(fw({ type: 'hil', idf: { version: 'v5.4.1' }, hil: { chip: 'esp32s3' } }), []);
	assert.deepEqual(fw({ type: 'hil', idf: { version: 'v5.4.1' }, hil: { chip: 'esp32c6', board: 'dfr1154' } }), []);
	assert.ok(
		fw({ type: 'hil', idf: { version: 'v5.4.1' } }).some((x) =>
			/environment\.hil\.chip must be one of esp32, .*: it is required when environment\.type is hil/.test(x),
		),
	);
	assert.ok(fw({ type: 'hil', idf: { version: 'v5.4.1' }, hil: { chip: 'esp8266' } }).some((x) => /environment\.hil\.chip must be one of/.test(x)));
	assert.ok(
		fw({ type: 'none', hil: { chip: 'ESP32' } }).some((x) => /environment\.hil\.chip/.test(x)),
		'set but malformed',
	);
	assert.deepEqual(fw({ type: 'none' }), [], 'the shipped hil defaults are valid while unused');
	assert.ok(
		fw({ type: 'hil', idf: { version: 'v5.4.1' }, hil: { chip: 'esp32', board: 'Bad Label' } }).some((x) =>
			/environment\.hil\.board must be/.test(x),
		),
	);
	assert.ok(fw({ type: 'none', hil: { toolchain: 'arduino' } }).some((x) => /environment\.hil\.toolchain must be idf or pio/.test(x)));
	assert.ok(
		fw({ type: 'hil', idf: { version: 'v5.4.1' }, hil: { chip: 'esp32', toolchain: 'arduino' } }).some((x) =>
			/environment\.hil\.toolchain must be idf or pio/.test(x),
		),
	);
	assert.equal(firmwareToolchain({ environment: { type: 'hil' } }), 'idf');
	assert.equal(firmwareToolchain({ environment: { type: 'hil', hil: { toolchain: 'pio' } } }), 'pio');
	assert.equal(firmwareImage({ environment: { type: 'hil', idf: { version: 'v5.4.1' } } }).image, 'espressif/idf:v5.4.1');
	assert.equal(
		firmwareImage({ environment: { type: 'hil', hil: { toolchain: 'pio' }, pio: { image: 'example/platformio:6.1.16' } } }).image,
		'example/platformio:6.1.16',
	);
});

test('a qemu environment needs an idf pin and a chip QEMU emulates; a wokwi one a pinned CLI, a toolchain and a folder inside the repository', () => {
	const fw = (environment) => {
		const c = load();
		c.environment = { ...c.environment, ...environment };
		return validate(c);
	};
	for (const target of ['esp32', 'esp32s3', 'esp32c3'])
		assert.deepEqual(fw({ type: 'qemu', idf: { version: 'v5.4.1' }, qemu: { target } }), [], target);
	for (const target of [null, 'esp32c6', 'ESP32', 'linux']) {
		const p = fw({ type: 'qemu', idf: { version: 'v5.4.1' }, qemu: { target } });
		assert.ok(
			p.some((x) => /^environment\.qemu\.target must be one of esp32, esp32s3, esp32c3/.test(x)),
			`${target}: ${p}`,
		);
	}
	assert.ok(fw({ type: 'qemu', idf: { version: 'latest' }, qemu: { target: 'esp32' } }).some((x) => /environment\.idf\.version must be/.test(x)));
	assert.equal(firmwareImage({ environment: { type: 'qemu', idf: { version: '5.4.1' } } }).image, 'espressif/idf:v5.4.1', 'the idf image');
	assert.ok(
		fw({ type: 'none', qemu: { target: 'esp32h2' } }).some((x) => /environment\.qemu\.target/.test(x)),
		'checked when not in use',
	);

	assert.deepEqual(fw({ type: 'wokwi', idf: { version: 'v5.4.1' } }), [], 'the shipped wokwi defaults are valid');
	assert.equal(firmwareToolchain({ environment: { type: 'wokwi' } }), 'idf');
	assert.equal(firmwareToolchain({ environment: { type: 'qemu' } }), 'idf');
	const pio = {
		type: 'wokwi',
		pio: { image: 'example/platformio:6.1.16' },
		wokwi: { toolchain: 'pio', cliVersion: 'v0.29.1', projectDir: 'firmware/cyd', monthlyMinutes: 500 },
	};
	assert.deepEqual(fw(pio), []);
	assert.equal(firmwareImage({ environment: pio }).image, 'example/platformio:6.1.16');
	assert.ok(
		fw({ ...pio, pio: { image: null } }).some((x) => /environment\.pio\.image must name/.test(x)),
		'pio needs its image',
	);
	assert.ok(fw({ ...pio, wokwi: { toolchain: 'arduino' } }).some((x) => /environment\.wokwi\.toolchain must be idf or pio/.test(x)));
	for (const cliVersion of ['latest', 'main', '0.29', null])
		assert.ok(
			fw({ type: 'wokwi', idf: { version: 'v5.4.1' }, wokwi: { cliVersion } }).some((x) => /environment\.wokwi\.cliVersion must be/.test(x)),
			String(cliVersion),
		);
	for (const projectDir of ['/abs', '../up', 'a/../../b', ''])
		assert.ok(
			fw({ type: 'wokwi', idf: { version: 'v5.4.1' }, wokwi: { cliVersion: '0.29.1', projectDir } }).some((x) =>
				/environment\.wokwi\.projectDir must be/.test(x),
			),
			projectDir,
		);
	for (const monthlyMinutes of [-1, 1.5, '50'])
		assert.ok(
			fw({ type: 'none', wokwi: { monthlyMinutes } }).some((x) => /environment\.wokwi\.monthlyMinutes must be/.test(x)),
			String(monthlyMinutes),
		);
	// the setup steps run in fw for these too
	assert.ok(
		fw({ type: 'qemu', idf: { version: 'v5.4.1' }, qemu: { target: 'esp32' }, setup: [42] }).some((x) =>
			/environment\.setup must be a list/.test(x),
		),
	);
});

test('config.mjs firmware-image prints the pinned image, or the reason there is none', () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'df-fw-image-'));
	fs.mkdirSync(path.join(dir, '.devfactory'));
	const cli = path.join(import.meta.dirname, '..', 'scripts', 'config.mjs');
	const at = (environment) => {
		fs.writeFileSync(path.join(dir, '.devfactory', 'config.json'), JSON.stringify({ environment }));
		return spawnSync(process.execPath, [cli, 'firmware-image'], { cwd: dir, encoding: 'utf8' });
	};
	const idf = at({ type: 'idf', idf: { version: '5.4.1' } });
	assert.equal(idf.status, 0, idf.stderr);
	assert.equal(idf.stdout.trim(), 'espressif/idf:v5.4.1');
	assert.equal(at({ type: 'pio', pio: { image: 'example/platformio:6.1.16' } }).stdout.trim(), 'example/platformio:6.1.16');
	const none = at({ type: 'none' });
	assert.equal(none.status, 1);
	assert.match(none.stderr, /environment\.type none has no toolchain image/);
});

test('resume cap overrides as a number', () => {
	assert.equal(get('caps.maxResumes', { config: load(), env: { DF_MAX_RESUMES: '3' } }), 3);
});

test('states, done set and bug types are configurable for any workflow', () => {
	const c = load();
	c.tasks.source = 'jira';
	c.sources.jira = { ...c.sources.jira, site: 's', cloudId: 'c', projects: ['APP'] };
	c.sources.jira.states.done = [];
	assert.ok(validate(c).some((x) => /states\.done must be a non-empty list/.test(x)));
	c.sources.jira.states.done = ['UAT', 'Done'];
	c.tasks.bugTypes = [];
	assert.ok(validate(c).some((x) => /bugTypes must be a non-empty list/.test(x)));
});

test('the placeholder key must look like a task key', () => {
	const c = load();
	c.tasks.placeholderKey = 'nokey';
	assert.ok(validate(c).some((x) => /placeholderKey/.test(x)));
});

test('every remote host an MCP server in the catalog registers is allowed through the scheduled sandbox once enabled', async () => {
	const { build } = await import('../scripts/factory-settings.mjs');
	const { catalog } = await import('../scripts/mcp.mjs');
	const cat = catalog();
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'df-mcp-'));
	const mcpFile = path.join(dir, '.mcp.json');
	fs.writeFileSync(mcpFile, JSON.stringify({ mcpServers: Object.fromEntries(Object.entries(cat).map(([id, s]) => [id, s.config])) }));
	const allowed = build({ cfg: load(), mcpFile, want: [], cat }).sandbox.network.allowedDomains;
	const ok = (h) => allowed.some((d) => d === h || (d.startsWith('*.') && h.endsWith(d.slice(1))));
	for (const [id, s] of Object.entries(cat)) if (s.config.url) assert.equal(ok(new URL(s.config.url).hostname), true, `${id}: ${s.config.url}`);
	// and nothing is opened for a server that is not enabled
	fs.writeFileSync(mcpFile, JSON.stringify({ mcpServers: {} }));
	const none = build({ cfg: load(), mcpFile, want: [], cat }).sandbox.network.allowedDomains;
	assert.equal(none.includes('mcp.sentry.dev'), false);
});

test('the keys the scheduler scripts read are required, and the stall window must be a number', () => {
	const without = (path) => {
		const c = structuredClone(load());
		const keys = path.split('.');
		const last = keys.pop();
		delete keys.reduce((o, k) => o[k], c)[last];
		return c;
	};
	for (const key of ['caps.stallMinutes', 'models.effort', 'models.efforts.improver'])
		assert.ok(validate(without(key)).includes(`missing ${key}`), key);
	const bad = structuredClone(load());
	bad.caps.stallMinutes = '90m';
	assert.deepEqual(validate(bad), ['caps.stallMinutes must be a non-negative integer']);
});

test('the QA fix budget ships as three and must be a non-negative integer', () => {
	const c = structuredClone(load());
	assert.equal(c.caps.maxQaFixAttempts, 3);
	assert.deepEqual(validate(c), []);
	c.caps.maxQaFixAttempts = 0;
	assert.deepEqual(validate(c), [], 'zero is a budget: the first walk and no fix after it');
	for (const bad of ['five', -1, 2.5]) {
		c.caps.maxQaFixAttempts = bad;
		assert.deepEqual(validate(c), ['caps.maxQaFixAttempts must be a non-negative integer'], String(bad));
	}
});

test('git.agentAttribution defaults to false and must be a boolean', () => {
	const c = load();
	assert.equal(c.git.agentAttribution, false);
	c.git.agentAttribution = 'no';
	assert.ok(validate(c).includes('git.agentAttribution must be true or false'));
});

test('environment.readyTimeout and environment.preCommit are validated, and default to 900 seconds and nothing', () => {
	const c = load();
	assert.equal(c.environment.readyTimeout, 900);
	assert.equal(c.environment.preCommit, null);
	c.environment.readyTimeout = '15m';
	c.environment.preCommit = '';
	const p = validate(c);
	assert.ok(p.includes('environment.readyTimeout must be a non-negative integer'));
	assert.ok(p.includes('environment.preCommit must be a command or null'));
});

test('blocked.agentDecides is off by default, is a boolean, and DF_AGENT_DECIDES switches it for one run', () => {
	assert.equal(get('blocked.agentDecides', { config: load(), env: {} }), false);
	assert.equal(get('blocked.agentDecides', { config: load(), env: { DF_AGENT_DECIDES: '1' } }), true);
	assert.equal(get('caps.maxDecisions', { config: load(), env: {} }), 1);
	assert.deepEqual(validate(merge(load(), { blocked: { agentDecides: true } })), []);
	assert.ok(validate(merge(load(), { blocked: { agentDecides: 'yes' } })).some((p) => p.includes('blocked.agentDecides')));
	assert.ok(validate(merge(load(), { caps: { maxDecisions: -1 } })).some((p) => p.includes('caps.maxDecisions')));
});

test('config.mjs agent prints the model and effort a role runs with, so the settings reach every dispatch', async () => {
	const { agentSettings, ROLES } = await import('../scripts/config.mjs');
	const cfg = load();
	assert.deepEqual(agentSettings('builder', { config: cfg, env: {} }), { model: 'sonnet', effort: 'high' });
	assert.deepEqual(agentSettings('researcher', { config: cfg, env: {} }), { model: 'haiku', effort: 'low' });
	assert.deepEqual(agentSettings('debugger', { config: cfg, env: {} }), { model: 'sonnet', effort: 'high' });
	const custom = merge(cfg, { models: { reviewer: 'opus', effort: 'medium', efforts: { builder: 'max' } } });
	assert.deepEqual(
		agentSettings('reviewer', { config: custom, env: {} }),
		{ model: 'opus', effort: 'medium' },
		'a role without its own effort follows models.effort',
	);
	assert.equal(agentSettings('builder', { config: custom, env: {} }).effort, 'max', 'models.efforts.<role> wins');
	assert.equal(
		agentSettings('builder', { config: cfg, env: { DF_BUILDER_MODEL: 'haiku' } }).model,
		'haiku',
		'an environment override reaches the dispatch',
	);
	for (const role of ROLES) assert.ok(agentSettings(role, { config: cfg, env: {} }).model, role);
	assert.throws(() => agentSettings('wizard', { config: cfg }), /no such agent role/);
	const { spawnSync } = await import('node:child_process');
	const r = spawnSync('node', [new URL('../scripts/config.mjs', import.meta.url).pathname, 'agent', 'reviewer'], { encoding: 'utf8' });
	assert.equal(r.status, 0);
	assert.equal(typeof JSON.parse(r.stdout).model, 'string');
	assert.equal(spawnSync('node', [new URL('../scripts/config.mjs', import.meta.url).pathname, 'agent', 'nope'], { encoding: 'utf8' }).status, 3);
	for (const f of ['tick', 'build', 'quick', 'improve', 'validate'])
		assert.match(
			fs.readFileSync(new URL(`../commands/${f}.md`, import.meta.url), 'utf8'),
			/config\.mjs" agent <role>/,
			`${f}.md passes the settings to its dispatches`,
		);
});

test('scheduler.intervalMinutes and alerts.notify are validated', () => {
	assert.equal(load().scheduler.intervalMinutes, 5);
	assert.equal(load().alerts.notify, false);
	assert.deepEqual(validate(merge(load(), { scheduler: { intervalMinutes: 5 }, alerts: { notify: true } })), []);
	for (const bad of [0, 1441, 2.5, '5'])
		assert.match(validate(merge(load(), { scheduler: { intervalMinutes: bad } })).join('\n'), /scheduler\.intervalMinutes/);
	assert.match(validate(merge(load(), { alerts: { notify: 'yes' } })).join('\n'), /alerts\.notify/);
});

test('repository skills per phase, the reviewer’s reading list and skipping commit hooks are settings with validation', () => {
	assert.deepEqual(load().repoSkills, { implement: [], qa: [], review: [], ship: [], diagnose: [] });
	assert.deepEqual(load().review.readFirst, []);
	assert.equal(load().git.skipCommitHooks, false);
	assert.deepEqual(
		validate(
			merge(load(), {
				repoSkills: { implement: ['repo-rules', 'acme:testing'] },
				review: { readFirst: ['docs/architecture.md', 'CONVENTIONS.md'] },
				git: { skipCommitHooks: true },
			}),
		),
		[],
	);
	for (const [over, re] of [
		[{ repoSkills: { deploy: ['x'] } }, /repoSkills\.deploy is not a phase/],
		[{ repoSkills: { qa: 'x' } }, /repoSkills\.qa must be a list/],
		[{ repoSkills: { qa: ['a b'] } }, /repoSkills\.qa must be a list/],
		[{ repoSkills: { qa: ['x; rm'] } }, /repoSkills\.qa/],
		[{ review: { readFirst: ['/etc/passwd'] } }, /review\.readFirst/],
		[{ review: { readFirst: ['../outside.md'] } }, /review\.readFirst/],
		[{ review: { readFirst: 'docs/a.md' } }, /review\.readFirst/],
		[{ git: { skipCommitHooks: 'yes' } }, /git\.skipCommitHooks/],
	])
		assert.match(validate(merge(load(), over)).join('\n'), re, JSON.stringify(over));
});

test('every phase skill and the reviewer tell the agent to read what the repository added', () => {
	for (const phase of ['implement', 'qa', 'review', 'ship', 'diagnose'])
		assert.match(
			fs.readFileSync(new URL(`../skills/${phase}/SKILL.md`, import.meta.url), 'utf8'),
			new RegExp(`config\\.mjs" get repoSkills\\.${phase}`),
			phase,
		);
	assert.match(fs.readFileSync(new URL('../skills/review/SKILL.md', import.meta.url), 'utf8'), /get review\.readFirst/);
	assert.match(fs.readFileSync(new URL('../agents/factory-reviewer.md', import.meta.url), 'utf8'), /get review\.readFirst/);
	assert.match(fs.readFileSync(new URL('../skills/implement/SKILL.md', import.meta.url), 'utf8'), /git\.skipCommitHooks[\s\S]*commit with `-n`/);
	assert.match(
		fs.readFileSync(new URL('../skills/ship/SKILL.md', import.meta.url), 'utf8'),
		/--no-verify.*git\.skipCommitHooks|git\.skipCommitHooks.*--no-verify/,
	);
});

// A shipped config with one dotted setting replaced.
function withSetting(dotted, value, also = {}) {
	const c = structuredClone(load());
	Object.assign((c.environment ??= {}), also);
	const keys = dotted.split('.');
	let at = c;
	for (const k of keys.slice(0, -1)) at = at[k] ??= {};
	at[keys.at(-1)] = value;
	return validate(c);
}

const COMPOSE = { type: 'compose', composeFile: 'c.yml', service: 'app' };

test('environment.setup is a list of commands, each a string or {run, user}', () => {
	assert.deepEqual(withSetting('environment.setup', ['npm ci', { run: 'make', user: 'node' }, { run: 'echo\necho' }], COMPOSE), []);
	for (const bad of ['npm ci', [{ user: 'root' }], [{ run: 3 }], [{ run: 'x', user: 7 }], [null], [['a']]])
		assert.ok(
			withSetting('environment.setup', bad, COMPOSE).some((p) => /environment\.setup must be a list of commands/.test(p)),
			JSON.stringify(bad),
		);
});

test('environment.buildFiles is a list of globs', () => {
	assert.deepEqual(withSetting('environment.buildFiles', ['package-lock.json', '**/Pods/*']), []);
	for (const bad of ['x', [''], [1], {}])
		assert.ok(
			withSetting('environment.buildFiles', bad).some((p) => /environment\.buildFiles must be a list of globs/.test(p)),
			JSON.stringify(bad),
		);
});

test('environment.directHost defaults to the engine naming and is a host name with {service} and {project}', () => {
	assert.equal(load().environment.directHost, '{service}.{project}.orb.local');
	assert.deepEqual(validate(load()), []);
	for (const good of ['{service}.{project}.orb.local', 'stack.test', '{project}.example.dev'])
		assert.deepEqual(withSetting('environment.directHost', good), [], good);
	for (const bad of ['{host}.x', 'bad host', 'a/b', '', 5, '.leading.dot', '{service}.{project}.'])
		assert.ok(
			withSetting('environment.directHost', bad).some((p) => p.includes('environment.directHost')),
			JSON.stringify(bad),
		);
});

test('environment.directEnv defaults to nothing and is a map of variable names to text with {host} and {origin}', () => {
	assert.deepEqual(load().environment.directEnv, {});
	assert.deepEqual(validate(load()), []);
	for (const good of [{}, { A_B1: 'http://{host}:1337' }, { CORS_ORIGIN: '{origin},http://{host}:3000' }, { _X: 'plain', Y: '' }])
		assert.deepEqual(withSetting('environment.directEnv', good), [], JSON.stringify(good));
	for (const bad of [
		[],
		'x',
		5,
		{ 'bad-name': 'x' },
		{ '1A': 'x' },
		{ 'A B': 'x' },
		{ A: 5 },
		{ A: null },
		{ A: 'line\nbreak' },
		{ A: 'nul\0' },
		{ A: 'http://{unknown}' },
		{ A: 'x'.repeat(2001) },
	])
		assert.ok(
			withSetting('environment.directEnv', bad).some((p) => p.includes('environment.directEnv')),
			JSON.stringify(bad),
		);
});

test('tasks.missingCriteria is block by default and refuses anything but block, propose or assume', () => {
	assert.equal(get('tasks.missingCriteria', { config: load(), env: {} }), 'block');
	assert.equal(get('tasks.missingCriteria', { config: load(), env: { DF_MISSING_CRITERIA: 'assume' } }), 'assume');
	for (const ok of ['block', 'propose', 'assume']) assert.deepEqual(withSetting('tasks.missingCriteria', ok), []);
	for (const bad of ['guess', '', true, null, 'Assume'])
		assert.ok(
			withSetting('tasks.missingCriteria', bad).some((p) => /tasks\.missingCriteria must be block, propose or assume/.test(p)),
			JSON.stringify(bad),
		);
});

test('tasks.confirmLabel is a label name that differs from every other factory label', () => {
	assert.equal(load().tasks.confirmLabel, 'factory-confirm');
	assert.deepEqual(withSetting('tasks.confirmLabel', 'needs-confirming'), []);
	for (const bad of ['has space', '', 7])
		assert.ok(
			withSetting('tasks.confirmLabel', bad).some((p) => /tasks\.confirmLabel must be a label name/.test(p)),
			JSON.stringify(bad),
		);
	for (const other of ['tasks.label', 'tasks.blockedLabel', 'tasks.questionLabel', 'autoMerge.label']) {
		const same = other.split('.').reduce((o, k) => o[k], load());
		assert.ok(
			withSetting('tasks.confirmLabel', same.toUpperCase()).some((p) => /tasks\.confirmLabel must differ from/.test(p)),
			other,
		);
	}
});

test('caps.maxAssumed is 2 by default, a non-negative integer, and DF_MAX_ASSUMED overrides it', () => {
	assert.equal(get('caps.maxAssumed', { config: load(), env: {} }), 2);
	assert.equal(get('caps.maxAssumed', { config: load(), env: { DF_MAX_ASSUMED: '5' } }), 5);
	assert.deepEqual(withSetting('caps.maxAssumed', 0), []);
	for (const bad of [-1, 1.5, '2'])
		assert.ok(
			withSetting('caps.maxAssumed', bad).some((p) => p.includes('caps.maxAssumed')),
			JSON.stringify(bad),
		);
});

test('blocked.publishPartial is off by default and blocked.partialLabel is a distinct label name', () => {
	assert.equal(load().blocked.publishPartial, false);
	assert.equal(load().blocked.partialLabel, 'factory-wip');
	assert.deepEqual(withSetting('blocked.publishPartial', true), []);
	for (const bad of ['yes', 1, null])
		assert.ok(
			withSetting('blocked.publishPartial', bad).some((p) => /blocked\.publishPartial must be true or false/.test(p)),
			JSON.stringify(bad),
		);
	for (const bad of ['has space', '', 3])
		assert.ok(
			withSetting('blocked.partialLabel', bad).some((p) => /blocked\.partialLabel must be a label name/.test(p)),
			JSON.stringify(bad),
		);
	for (const other of ['tasks.label', 'tasks.blockedLabel', 'tasks.questionLabel', 'tasks.confirmLabel', 'autoMerge.label']) {
		const same = other.split('.').reduce((o, k) => o[k], load());
		assert.ok(
			withSetting('blocked.partialLabel', same).some((p) => /blocked\.partialLabel must differ from/.test(p)),
			other,
		);
	}
});

test('plan.signOffLabel is needs-signoff by default and a label name distinct from every label the factory acts on', () => {
	assert.equal(load().plan.signOffLabel, 'needs-signoff');
	assert.deepEqual(withSetting('plan.signOffLabel', 'arch-review'), []);
	for (const bad of ['has space', '', 3, null])
		assert.ok(
			withSetting('plan.signOffLabel', bad).some((p) => /plan\.signOffLabel must be a label name/.test(p)),
			JSON.stringify(bad),
		);
	for (const other of [
		'tasks.label',
		'tasks.blockedLabel',
		'tasks.questionLabel',
		'tasks.confirmLabel',
		'autoMerge.label',
		'blocked.partialLabel',
	]) {
		const same = other
			.split('.')
			.reduce((o, k) => o[k], load())
			.toUpperCase();
		assert.ok(
			withSetting('plan.signOffLabel', same).some((p) => /plan\.signOffLabel must differ from/.test(p)),
			other,
		);
	}
});

test('mobile.lane is hints by default and takes only hints or classify', () => {
	assert.equal(load().mobile.lane, 'hints');
	for (const ok of ['hints', 'classify']) assert.deepEqual(withSetting('mobile.lane', ok), []);
	for (const bad of ['auto', '', null, 1])
		assert.ok(
			withSetting('mobile.lane', bad).some((p) => /mobile\.lane must be hints or classify/.test(p)),
			JSON.stringify(bad),
		);
});

test('tasks.questionLabel is a label name that differs from the blocked label', () => {
	assert.deepEqual(withSetting('tasks.questionLabel', 'needs-answer'), []);
	for (const bad of ['has space', 'semi;colon', '', 7])
		assert.ok(
			withSetting('tasks.questionLabel', bad).some((p) => /tasks\.questionLabel must be a label name/.test(p)),
			JSON.stringify(bad),
		);
	const same = load().tasks.blockedLabel;
	assert.ok(withSetting('tasks.questionLabel', same).some((p) => /must differ from tasks\.blockedLabel/.test(p)));
});

test('guard.trackerHosts is a list of host names, empty by default', () => {
	assert.deepEqual(load().guard.trackerHosts, []);
	assert.deepEqual(withSetting('guard.trackerHosts', ['jira.internal.example', 'tracker.example.org']), []);
	for (const bad of ['jira.example', ['https://jira.example'], ['host with space'], ['a/b'], [3]])
		assert.ok(
			withSetting('guard.trackerHosts', bad).some((p) => /guard\.trackerHosts must be a list of host names/.test(p)),
			JSON.stringify(bad),
		);
});

test('tasks.ignoreCommentAuthors is a list of author ids or names, empty by default', () => {
	assert.deepEqual(load().tasks.ignoreCommentAuthors, []);
	assert.deepEqual(withSetting('tasks.ignoreCommentAuthors', ['acc-1', 'Automation Bot']), []);
	for (const bad of ['acc-1', [''], [3], {}])
		assert.ok(
			withSetting('tasks.ignoreCommentAuthors', bad).some((p) => /tasks\.ignoreCommentAuthors must be a list/.test(p)),
			JSON.stringify(bad),
		);
});

// ---- layers: defaults, the user's file, the project's file, DF_CONFIG and the DF_* variables ----

const SCRIPT = new URL('../scripts/config.mjs', import.meta.url).pathname;
const tmp = (prefix) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
const put = (root, rel, data) => {
	fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
	fs.writeFileSync(path.join(root, rel), typeof data === 'string' ? data : JSON.stringify(data));
};
// A repository and an empty machine state folder; `opts` is what the functions take.
function world() {
	const repo = tmp('df-layers-');
	execFileSync('git', ['init', '-q', repo]);
	const state = tmp('df-state-');
	return { repo, state, opts: { from: repo, env: { DF_STATE_DIR: state } } };
}
const childEnv = (state, extra = {}) => {
	const env = { ...process.env, DF_STATE_DIR: state, ...extra };
	for (const k of ['DF_CONFIG', 'DF_PROJECT_CONFIG', 'DF_PROJECT_QA']) if (!(k in extra)) delete env[k];
	return env;
};
const quote = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

test('the user layer is read from DF_STATE_DIR, or ~/.dev-factory', () => {
	assert.equal(userConfigFile({ DF_STATE_DIR: '/x/state' }), path.join('/x/state', 'config.json'));
	assert.equal(userConfigFile({}), path.join(os.homedir(), '.dev-factory', 'config.json'));
});

test('the user layer sits between defaults and project', () => {
	const { repo, state, opts } = world();
	put(state, 'config.json', { models: { effort: 'low' }, caps: { maxConcurrent: 3 } });
	put(repo, '.devfactory/config.json', { caps: { maxConcurrent: 1 } });
	const config = load(undefined, opts);
	assert.equal(get('models.effort', { config, env: opts.env }), 'low');
	assert.equal(get('caps.maxConcurrent', { config, env: opts.env }), 1);
	assert.equal(config.tasks.label, 'dev-factory', 'untouched keys keep their default');
	assert.equal(sourceOf('models.effort', opts), 'user');
	assert.equal(sourceOf('caps.maxConcurrent', opts), 'project');
	assert.equal(sourceOf('tasks.label', opts), 'default');
	assert.deepEqual(
		layers(opts).map((l) => l.name),
		['defaults', 'user', 'project'],
	);
});

test('load() with no argument reads the layers of the process: its DF_STATE_DIR and working folder', () => {
	assert.equal(process.env.DF_STATE_DIR !== undefined, true);
	const before = load().caps.maxConcurrent;
	const saved = process.env.DF_STATE_DIR;
	const { state } = world();
	put(state, 'config.json', { caps: { maxConcurrent: before + 10 } });
	try {
		process.env.DF_STATE_DIR = state;
		assert.equal(load().caps.maxConcurrent, before + 10);
	} finally {
		process.env.DF_STATE_DIR = saved;
	}
});

test('layers always has three entries; a missing file is an empty layer with no file', () => {
	const { opts } = world();
	const ls = layers(opts);
	assert.equal(ls.length, 3);
	assert.deepEqual([ls[1].file, ls[1].data, ls[2].file, ls[2].data], [null, {}, null, {}]);
	assert.ok(ls[0].file && ls[0].data.tasks, 'the defaults are the plugin config.json');
});

test('DF_CONFIG replaces the project layer, and sourceOf says file; a DF_* variable wins over every layer', () => {
	const { repo, state } = world();
	put(repo, '.devfactory/config.json', { caps: { maxConcurrent: 1 } });
	put(state, 'config.json', { caps: { maxOpenPrs: 7 } });
	const other = path.join(tmp('df-file-'), 'c.json');
	fs.writeFileSync(other, JSON.stringify({ caps: { maxConcurrent: 9 } }));
	const env = { DF_STATE_DIR: state, DF_CONFIG: other };
	const config = load(undefined, { from: repo, env });
	assert.equal(config.caps.maxConcurrent, 9);
	assert.equal(config.caps.maxOpenPrs, 7, 'the user layer still applies under DF_CONFIG');
	assert.equal(sourceOf('caps.maxConcurrent', { from: repo, env }), 'file');
	assert.equal(sourceOf('caps.maxOpenPrs', { from: repo, env }), 'user');
	assert.equal(sourceOf('caps.maxConcurrent', { from: repo, env: { ...env, DF_MAX_CONCURRENT: '4' } }), 'DF_MAX_CONCURRENT');
	assert.equal(sourceOf('models.effort', { from: repo, env: { DF_STATE_DIR: state, DF_EFFORT: 'low' } }), 'DF_EFFORT');
	assert.equal(sourceOf('models.effort', { from: repo, env: { DF_STATE_DIR: state, DF_EFFORT: '' } }), 'default', 'an empty variable is not set');
});

test('the new project file wins over the legacy one in the same folder, with a notice', () => {
	const { repo, opts } = world();
	put(repo, 'dev-factory.config.json', { caps: { maxConcurrent: 5 } });
	put(repo, '.devfactory/config.json', { caps: { maxOpenPrs: 2 } });
	assert.equal(findRepoConfig(repo, {}), path.join(repo, '.devfactory/config.json'));
	const config = load(undefined, opts);
	assert.equal(config.caps.maxOpenPrs, 2);
	assert.equal(config.caps.maxConcurrent, load(undefined, world().opts).caps.maxConcurrent, 'the legacy file is not merged');
	const n = notices(opts);
	assert.equal(n.length, 1);
	assert.match(n[0], /is ignored/);
	assert.equal(n[0], `${repo}/dev-factory.config.json is ignored: ${repo}/.devfactory/config.json is used`);
});

test('the legacy file alone is still read, with a notice', () => {
	const { repo, opts } = world();
	put(repo, 'dev-factory.config.json', { caps: { maxConcurrent: 5 } });
	assert.equal(findRepoConfig(repo, {}), path.join(repo, 'dev-factory.config.json'));
	assert.equal(isLegacyConfig(path.join(repo, 'dev-factory.config.json')), true);
	assert.equal(isLegacyConfig(path.join(repo, '.devfactory/config.json')), false);
	assert.equal(load(undefined, opts).caps.maxConcurrent, 5);
	assert.equal(sourceOf('caps.maxConcurrent', opts), 'project');
	const n = notices(opts);
	assert.equal(n.length, 1);
	assert.match(n[0], /run dev-factory migrate/);
	assert.equal(n[0], `${repo}/dev-factory.config.json is the old location: run dev-factory migrate`);
});

test('no notice without a project file or under DF_CONFIG; a file found above the working folder counts', () => {
	const { repo, state, opts } = world();
	assert.deepEqual(notices(opts), []);
	put(repo, 'dev-factory.config.json', {});
	const deep = path.join(repo, 'a', 'b');
	fs.mkdirSync(deep, { recursive: true });
	assert.equal(notices({ from: deep, env: opts.env }).length, 1);
	const other = path.join(repo, 'other.json');
	fs.writeFileSync(other, '{}');
	assert.deepEqual(notices({ from: deep, env: { DF_STATE_DIR: state, DF_CONFIG: other } }), []);
});

test('an unreadable layer names its file', () => {
	const { state, opts } = world();
	put(state, 'config.json', '{ nope');
	assert.throws(
		() => load(undefined, opts),
		(e) => e.message.includes(path.join(state, 'config.json')),
	);
});

test('load(file) still reads that file as it is, without layers', () => {
	const file = path.join(tmp('df-asis-'), 'x.json');
	fs.writeFileSync(file, '{"a":1}');
	assert.deepEqual(load(file), { a: 1 });
});

test('setIn project writes .devfactory/config.json and never the legacy file', () => {
	const { repo, opts } = world();
	put(repo, 'dev-factory.config.json', { caps: { maxConcurrent: 5 } });
	const legacyBefore = fs.readFileSync(path.join(repo, 'dev-factory.config.json'), 'utf8');
	const file = setIn('project', 'mcp.servers.context7', true, opts);
	assert.equal(file, path.join(repo, '.devfactory/config.json'));
	assert.equal(fs.readFileSync(path.join(repo, 'dev-factory.config.json'), 'utf8'), legacyBefore);
	const text = fs.readFileSync(file, 'utf8');
	assert.ok(text.endsWith('\n') && text.includes('\n\t'), 'tab indent and a trailing newline');
	assert.equal(JSON.parse(text).mcp.servers.context7, true);
	assert.equal(JSON.parse(text).caps.maxConcurrent, 5, 'the first write carries the legacy settings over, so they are not lost');
	assert.ok(fs.existsSync(path.join(repo, '.devfactory/.gitignore')));
	setIn('project', 'mcp.servers.sentry', true, opts);
	assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).mcp.servers, { context7: true, sentry: true });
});

test('setIn replaces the settings file whole, so a reader never sees half of it, and keeps its mode', () => {
	const { opts } = world();
	const file = setIn('project', 'mcp.servers.context7', true, opts);
	fs.chmodSync(file, 0o600);
	const before = fs.statSync(file).ino;
	setIn('project', 'mcp.servers.sentry', true, opts);
	assert.notEqual(fs.statSync(file).ino, before, 'a new file was renamed into place, not the old one rewritten');
	assert.equal(fs.statSync(file).mode & 0o777, 0o600);
	assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).mcp.servers, { context7: true, sentry: true });
	assert.deepEqual(
		fs.readdirSync(path.dirname(file)).filter((n) => n.includes('.tmp')),
		[],
		'no temporary file is left behind',
	);
});

test('setIn user writes the user file in the state folder and creates the folder', () => {
	const { state } = world();
	const env = { DF_STATE_DIR: path.join(state, 'sub') };
	const file = setIn('user', 'models.effort', 'low', { env });
	assert.equal(file, path.join(state, 'sub', 'config.json'));
	assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { models: { effort: 'low' } });
});

test('setIn with undefined prunes empty objects', () => {
	const { opts } = world();
	const file = setIn('project', 'mcp.servers.context7', true, opts);
	assert.equal(setIn('project', 'mcp.servers.context7', undefined, opts), file);
	assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), {});
	assert.equal(setIn('project', 'never.set', undefined, opts), file, 'deleting what is not there is not an error');
});

test('setIn keeps its siblings, replaces a non-object on the way and refuses a prototype key', () => {
	const { opts } = world();
	const file = setIn('project', 'a.b', 1, opts);
	setIn('project', 'a.c', 2, opts);
	setIn('project', 'a.b.x', 3, opts);
	assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { a: { b: { x: 3 }, c: 2 } });
	setIn('project', 'a.b.x', undefined, opts);
	assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { a: { c: 2 } });
	assert.throws(() => setIn('project', '__proto__.x', 1, opts), /not a valid setting path/);
	assert.throws(() => setIn('team', 'a', 1, opts), /layer must be user or project/);
	assert.equal({}.x, undefined);
});

test('setIn project outside a git repository says so', () => {
	const dir = tmp('df-nogit-');
	assert.throws(() => setIn('project', 'a', 1, { from: dir, env: { DF_STATE_DIR: dir } }), /not inside a git repository/);
});

test('requiredServers: playwright always, maestro once a mobile app is configured', () => {
	assert.deepEqual(requiredServers(load()), ['playwright']);
	assert.deepEqual(requiredServers(merge(load(), { mobile: { appDir: 'apps/mobile' } })), ['playwright', 'maestro']);
});

test('requiredServers reads the catalog flags, then adds maestro for a mobile app', () => {
	const cat = { alpha: { required: true }, beta: {}, maestro: {}, gamma: { required: true } };
	assert.deepEqual(requiredServers(load(), cat), ['alpha', 'gamma']);
	assert.deepEqual(requiredServers(merge(load(), { mobile: { appDir: 'apps/mobile' } }), cat), ['alpha', 'gamma', 'maestro']);
	assert.deepEqual(requiredServers(load(), { playwright: { required: true } }), ['playwright'], 'the flags decide, not a built-in list');
});

test('validate rejects an unknown server, a non-boolean and a required server set to false', () => {
	const bad = merge(load(), { mcp: { servers: { nope: true, sentry: 'yes', playwright: false } } });
	const p = validate(bad);
	assert.ok(p.includes('mcp.servers.nope is not a catalog server'), p.join('\n'));
	assert.ok(p.includes('mcp.servers.sentry must be true or false'), p.join('\n'));
	assert.ok(p.includes('mcp.servers.playwright is required and cannot be false'), p.join('\n'));
	assert.deepEqual(validate(merge(load(), { mcp: { servers: { playwright: true, sentry: true, maestro: false } } })), []);
	assert.deepEqual(validate(merge(load(), { mcp: { servers: 'all' } })), ['mcp.servers must be an object of server ids to true or false']);
});

test('maestro cannot be false once a mobile app is configured', () => {
	const c = merge(load(), { mobile: { appDir: 'apps/mobile' }, mcp: { servers: { maestro: false } } });
	assert.ok(validate(c).includes('mcp.servers.maestro is required and cannot be false'));
});

test('validate checks plugins.enabled against plugins.json, and refuses the required plugin set to false', () => {
	const plugins = JSON.parse(fs.readFileSync(new URL('../plugins.json', import.meta.url), 'utf8')).plugins;
	const required = plugins.find((p) => p.required).id;
	const optional = plugins.find((p) => !p.required).id;
	const p = validate(merge(load(), { plugins: { enabled: { [required]: false, [optional]: 'on', 'ghost@nowhere': true } } }));
	assert.ok(p.includes(`plugins.enabled.${required} is required and cannot be false`), p.join('\n'));
	assert.ok(p.includes(`plugins.enabled.${optional} must be true or false`), p.join('\n'));
	assert.ok(p.includes('plugins.enabled.ghost@nowhere is not a known plugin'), p.join('\n'));
	assert.deepEqual(validate(merge(load(), { plugins: { enabled: { [required]: true, [optional]: false } } })), []);
	assert.deepEqual(validate(merge(load(), { plugins: { enabled: [] } })), ['plugins.enabled must be an object of plugin ids to true or false']);
});

test('a required server set to false in any one layer fails validation, even when a later layer says true', () => {
	const { repo, state, opts } = world();
	put(state, 'config.json', { mcp: { servers: { playwright: false } } });
	put(repo, '.devfactory/config.json', { mcp: { servers: { playwright: true } } });
	assert.equal(load(undefined, opts).mcp.servers.playwright, true);
	const r = spawnSync('node', [SCRIPT, 'validate'], { cwd: repo, encoding: 'utf8', env: childEnv(state) });
	assert.equal(r.status, 1, r.stdout + r.stderr);
	assert.match(r.stderr, /mcp\.servers\.playwright is required and cannot be false/);
});

test('the defaults carry an empty mcp.servers, plugins.enabled and plugins.keepInPasses', () => {
	const c = JSON.parse(fs.readFileSync(new URL('../config.json', import.meta.url), 'utf8'));
	assert.deepEqual(c.mcp, { servers: {} });
	assert.deepEqual(c.plugins, { enabled: {}, keepInPasses: [] });
});

test('config validate prints each notice as a note on stderr and keeps the exit code', () => {
	const { repo, state } = world();
	put(repo, 'dev-factory.config.json', {});
	const ok = spawnSync('node', [SCRIPT, 'validate'], { cwd: repo, encoding: 'utf8', env: childEnv(state) });
	assert.equal(ok.status, 0, ok.stderr);
	assert.match(ok.stdout, /config: ok/);
	assert.match(ok.stderr, new RegExp(`^note: ${quote(repo)}/dev-factory\\.config\\.json is the old location: run dev-factory migrate$`, 'm'));
	put(repo, '.devfactory/config.json', { caps: { maxResumes: -1 } });
	const bad = spawnSync('node', [SCRIPT, 'validate'], { cwd: repo, encoding: 'utf8', env: childEnv(state) });
	assert.equal(bad.status, 1);
	assert.match(bad.stderr, /caps\.maxResumes/);
	assert.match(bad.stderr, /^note: .* is ignored: /m);
});

const b64 = (s) => Buffer.from(s).toString('base64');
const run = (repo, state, args, extra = {}) =>
	spawnSync('node', [SCRIPT, 'write-from-env', ...args], { cwd: repo, encoding: 'utf8', env: childEnv(state, extra) });

test('write-from-env writes the project config from base64 and the QA profiles from raw YAML', () => {
	const { repo, state } = world();
	const config = JSON.stringify({ tasks: { source: 'github' } });
	const yaml = 'profiles:\n  web:\n    paths: ["src/**"]\n';
	const r = run(repo, state, [], { DF_PROJECT_CONFIG: b64(config), DF_PROJECT_QA: yaml });
	assert.equal(r.status, 0, r.stderr);
	assert.deepEqual(JSON.parse(fs.readFileSync(path.join(repo, '.devfactory/config.json'), 'utf8')), { tasks: { source: 'github' } });
	assert.equal(fs.readFileSync(path.join(repo, '.devfactory/qa.yaml'), 'utf8'), yaml);
	assert.ok(fs.existsSync(path.join(repo, '.devfactory/.gitignore')));
});

test('write-from-env takes raw JSON and base64 YAML as well', () => {
	const { repo, state } = world();
	const yaml = '# comment\nprofiles: {}\n';
	const r = run(repo, state, [], { DF_PROJECT_CONFIG: '{"caps":{"maxConcurrent":2}}', DF_PROJECT_QA: b64(yaml) });
	assert.equal(r.status, 0, r.stderr);
	assert.equal(JSON.parse(fs.readFileSync(path.join(repo, '.devfactory/config.json'), 'utf8')).caps.maxConcurrent, 2);
	assert.equal(fs.readFileSync(path.join(repo, '.devfactory/qa.yaml'), 'utf8'), yaml);
});

test('write-from-env --if-set with neither variable set exits 0 and writes nothing; without it an unset variable exits 1', () => {
	const { repo, state } = world();
	const quiet = run(repo, state, ['--if-set']);
	assert.equal(quiet.status, 0);
	assert.equal(quiet.stderr, '');
	assert.equal(fs.existsSync(path.join(repo, '.devfactory')), false);
	const loud = run(repo, state, []);
	assert.equal(loud.status, 1);
	assert.match(loud.stderr, /DF_PROJECT_CONFIG/);
	assert.equal(fs.existsSync(path.join(repo, '.devfactory/config.json')), false);
});

test('write-from-env --if-set writes only the file whose variable is set', () => {
	const { repo, state } = world();
	const r = run(repo, state, ['--if-set'], { DF_PROJECT_QA: 'profiles: {}\n' });
	assert.equal(r.status, 0, r.stderr);
	assert.equal(fs.existsSync(path.join(repo, '.devfactory/config.json')), false);
	assert.equal(fs.readFileSync(path.join(repo, '.devfactory/qa.yaml'), 'utf8'), 'profiles: {}\n');
});

test('write-from-env refuses invalid JSON and writes nothing', () => {
	const { repo, state } = world();
	for (const bad of ['{ nope', b64('not json'), b64('[1,2]')]) {
		const r = run(repo, state, [], { DF_PROJECT_CONFIG: bad, DF_PROJECT_QA: 'profiles: {}\n' });
		assert.equal(r.status, 1, bad);
		assert.match(r.stderr, /DF_PROJECT_CONFIG/);
	}
	assert.equal(fs.existsSync(path.join(repo, '.devfactory/qa.yaml')), false, 'nothing is written when one value is invalid');
});

// The start hook runs this on every session: a problem must never fail the session, and standard output of a start hook is added
// to the model's context, so it says nothing there.
test('write-from-env --if-set turns every problem into a note on stderr and exits 0', () => {
	const { repo, state } = world();
	for (const bad of ['{ nope', b64('not json'), b64('[1,2]')]) {
		const r = run(repo, state, ['--if-set'], { DF_PROJECT_CONFIG: bad, DF_PROJECT_QA: 'profiles: {}\n' });
		assert.equal(r.status, 0, bad);
		assert.match(r.stderr, /^note: DF_PROJECT_CONFIG /m);
		assert.equal(r.stdout, '');
		assert.doesNotMatch(r.stderr, /\n\s+at /, 'no stack trace');
	}
	assert.equal(fs.existsSync(path.join(repo, '.devfactory/qa.yaml')), false, 'nothing is written when one value is invalid');
	const dir = tmp('df-nogit-');
	const none = run(dir, dir, ['--if-set'], { DF_PROJECT_CONFIG: '{}' });
	assert.equal(none.status, 0);
	assert.match(none.stderr, /^note: not inside a git repository/m);
	assert.equal(none.stdout, '');
});

test('write-from-env --if-set puts what it wrote on stderr too, and an unwritable folder is a note', { skip: process.getuid?.() === 0 }, () => {
	const { repo, state } = world();
	const ok = run(repo, state, ['--if-set'], { DF_PROJECT_CONFIG: '{"caps":{"maxConcurrent":2}}' });
	assert.equal(ok.status, 0, ok.stderr);
	assert.equal(ok.stdout, '', 'stdout of a start hook reaches the model');
	assert.match(ok.stderr, /config: wrote .*config\.json/);
	const locked = world();
	fs.chmodSync(locked.repo, 0o555);
	try {
		const r = run(locked.repo, locked.state, ['--if-set'], { DF_PROJECT_CONFIG: '{"a":1}' });
		assert.equal(r.status, 0, r.stderr);
		assert.match(r.stderr, /^note: .*(EACCES|permission)/im);
		assert.doesNotMatch(r.stderr, /\n\s+at /);
		assert.equal(r.stdout, '');
		const strict = run(locked.repo, locked.state, [], { DF_PROJECT_CONFIG: '{"a":1}' });
		assert.equal(strict.status, 1, 'without --if-set a failure still fails');
		assert.doesNotMatch(strict.stderr, /\n\s+at /);
	} finally {
		fs.chmodSync(locked.repo, 0o755);
	}
});

test('write-from-env keeps an existing file and exits 1, unless --force', () => {
	const { repo, state } = world();
	put(repo, '.devfactory/config.json', '{"keep":true}');
	const kept = run(repo, state, [], { DF_PROJECT_CONFIG: '{"new":true}', DF_PROJECT_QA: 'profiles: {}\n' });
	assert.equal(kept.status, 1);
	assert.match(kept.stderr, /exists/);
	assert.equal(fs.readFileSync(path.join(repo, '.devfactory/config.json'), 'utf8'), '{"keep":true}');
	const forced = run(repo, state, ['--force'], { DF_PROJECT_CONFIG: '{"new":true}', DF_PROJECT_QA: 'profiles: {}\n' });
	assert.equal(forced.status, 0, forced.stderr);
	assert.deepEqual(JSON.parse(fs.readFileSync(path.join(repo, '.devfactory/config.json'), 'utf8')), { new: true });
});

test('write-from-env outside a git repository says so', () => {
	const dir = tmp('df-nogit-');
	const r = run(dir, dir, [], { DF_PROJECT_CONFIG: '{}', DF_PROJECT_QA: 'a: 1\n' });
	assert.equal(r.status, 1);
	assert.match(r.stderr, /not inside a git repository/);
});

test('sourceOf resolves source. paths against every layer, as get() does', () => {
	const { repo, state, opts } = world();
	put(repo, '.devfactory/config.json', { tasks: { source: 'github' }, sources: { github: { states: { inProgress: 'wip' } } } });
	assert.equal(get('source.states.inProgress', { config: load(undefined, opts), env: opts.env }), 'wip');
	assert.equal(sourceOf('source.states.inProgress', opts), 'project');
	put(state, 'config.json', { sources: { github: { states: { done: ['shipped'] } } } });
	assert.equal(sourceOf('source.states.done', opts), 'user');
	assert.equal(sourceOf('source.states.inReview', opts), 'default');
	assert.equal(sourceOf('source.states.inProgress', { ...opts, env: { ...opts.env, DF_TASK_SOURCE: 'local' } }), 'default');
});

test('write-from-env --if-set keeps existing files, notes it on stderr and exits 0; without --if-set it exits 1', () => {
	const { repo, state } = world();
	put(repo, '.devfactory/config.json', '{"keep":true}');
	put(repo, '.devfactory/qa.yaml', 'keep: 1\n');
	const set = { DF_PROJECT_CONFIG: '{"new":true}', DF_PROJECT_QA: 'profiles: {}\n' };
	const r = run(repo, state, ['--if-set'], set);
	assert.equal(r.status, 0, r.stderr);
	assert.equal(fs.readFileSync(path.join(repo, '.devfactory/config.json'), 'utf8'), '{"keep":true}');
	assert.equal(fs.readFileSync(path.join(repo, '.devfactory/qa.yaml'), 'utf8'), 'keep: 1\n');
	for (const f of ['config.json', 'qa.yaml'])
		assert.match(r.stderr, new RegExp(`^note: ${quote(path.join(repo, '.devfactory', f))} exists, kept \\(use --force to replace it\\)$`, 'm'));
	assert.equal(run(repo, state, [], set).status, 1);
	assert.equal(run(repo, state, ['--if-set', '--force'], set).status, 0);
	assert.deepEqual(JSON.parse(fs.readFileSync(path.join(repo, '.devfactory/config.json'), 'utf8')), { new: true });
});

test('write-from-env reports a file it wrote on stdout even when another one was kept', () => {
	const { repo, state } = world();
	put(repo, '.devfactory/config.json', '{"keep":true}');
	const r = run(repo, state, [], { DF_PROJECT_CONFIG: '{"new":true}', DF_PROJECT_QA: 'profiles: {}\n' });
	assert.equal(r.status, 1);
	assert.match(r.stdout, /config: wrote .*qa\.yaml/);
	assert.doesNotMatch(r.stderr, /wrote/);
});

test('autoMerge defaults to off, the auto-merge label, the small bucket and squash, and refuses decisions', () => {
	const c = load();
	assert.deepEqual(c.autoMerge, { enabled: false, label: 'auto-merge', maxSize: 'small', method: 'squash', allowDecisions: false });
	assert.deepEqual(validate(c), []);
});

test('autoMerge settings are validated', () => {
	assert.ok(withSetting('autoMerge.enabled', 'yes').some((p) => /autoMerge\.enabled must be true or false/.test(p)));
	for (const bad of ['yes', 'true', 1, null])
		assert.ok(
			withSetting('autoMerge.allowDecisions', bad).some((p) => /autoMerge\.allowDecisions must be true or false/.test(p)),
			String(bad),
		);
	assert.ok(withSetting('autoMerge.method', 'fast-forward').some((p) => /autoMerge\.method must be one of squash, merge, rebase/.test(p)));
	assert.ok(withSetting('autoMerge.maxSize', 'huge').some((p) => /autoMerge\.maxSize must name a pr\.sizeLabels bucket/.test(p)));
	assert.ok(
		withSetting('autoMerge.maxSize', 'large').some((p) => /needs a line bound/.test(p)),
		'the unbounded bucket is refused',
	);
	for (const bad of ['', 'dev-factory', 'factory-blocked', 'factory-question', 'Dev-Factory', 'FACTORY-BLOCKED'])
		assert.ok(
			withSetting('autoMerge.label', bad).some((p) => /autoMerge\.label must be a label name/.test(p)),
			bad,
		);
});

test('autoMerge accepts every method, and any bounded bucket of a custom pr.sizeLabels', () => {
	const mine = (p) => /^autoMerge\./.test(p);
	const c = structuredClone(load());
	for (const method of ['merge', 'rebase']) {
		Object.assign(c.autoMerge, { maxSize: 'medium', method });
		assert.deepEqual(validate(c).filter(mine), [], method);
	}
	c.autoMerge.method = 'squash';
	c.pr.sizeLabels = { tiny: 20, big: null };
	c.autoMerge.maxSize = 'tiny';
	assert.deepEqual(validate(c).filter(mine), []);
	c.autoMerge.maxSize = 'big';
	assert.ok(validate(c).some((p) => /needs a line bound/.test(p)));
});

const NOT_OBJECTS = { null: 'null', array: '[]', number: '3', string: '"text"' };

function layerFixture() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'df-layer-'));
	const state = path.join(dir, 'state');
	fs.mkdirSync(state);
	return { dir, state, userFile: path.join(state, 'config.json'), projectFile: path.join(dir, 'project.json') };
}

test('a settings layer that is not a JSON object is refused and names the file', () => {
	for (const [what, text] of Object.entries(NOT_OBJECTS)) {
		const { dir, state, userFile, projectFile } = layerFixture();
		fs.writeFileSync(userFile, text);
		assert.throws(
			() => layers({ from: dir, env: { DF_STATE_DIR: state } }),
			(e) => e.message.includes(userFile) && e.message.includes('a settings file must be a JSON object'),
			`user layer: ${what}`,
		);
		fs.rmSync(userFile);
		fs.writeFileSync(projectFile, text);
		assert.throws(
			() => layers({ from: dir, env: { DF_STATE_DIR: state, DF_CONFIG: projectFile } }),
			(e) => e.message.includes(projectFile) && e.message.includes('a settings file must be a JSON object'),
			`project layer: ${what}`,
		);
	}
});

test('an empty object layer still loads', () => {
	const { dir, state, userFile, projectFile } = layerFixture();
	fs.writeFileSync(userFile, '{}');
	fs.writeFileSync(projectFile, '{}');
	const ls = layers({ from: dir, env: { DF_STATE_DIR: state, DF_CONFIG: projectFile } });
	assert.deepEqual(ls[1].data, {});
	assert.deepEqual(ls[2].data, {});
	assert.equal(ls[0].data.tasks.source, 'local', 'the defaults beneath are intact');
});

test('a settings layer with a JSON syntax error still reports the parse error under its file', () => {
	const { dir, state, userFile } = layerFixture();
	fs.writeFileSync(userFile, '{ nope');
	assert.throws(
		() => layers({ from: dir, env: { DF_STATE_DIR: state } }),
		(e) => e.message.startsWith(`${userFile}: `) && !/must be a JSON object/.test(e.message),
	);
});

test('setIn refuses to write into a settings file that is not a JSON object and leaves it untouched', () => {
	for (const [what, text] of Object.entries(NOT_OBJECTS)) {
		const { dir, state, userFile } = layerFixture();
		fs.writeFileSync(userFile, text);
		assert.throws(
			() => setIn('user', 'caps.maxFixRounds', 2, { from: dir, env: { DF_STATE_DIR: state } }),
			(e) => e.message.includes(userFile) && e.message.includes('a settings file must be a JSON object'),
			what,
		);
		assert.equal(fs.readFileSync(userFile, 'utf8'), text, `${what}: bytes unchanged`);
	}
});

test('caps.maxStackedPrs defaults to 10, takes DF_MAX_STACKED_PRS, and must be a positive integer', () => {
	const c = load();
	assert.equal(c.caps.maxStackedPrs, 10);
	assert.equal(get('caps.maxStackedPrs', { config: c, env: { DF_MAX_STACKED_PRS: '4' } }), 4);
	for (const bad of [0, -1, 2.5, '10', null]) {
		assert.ok(
			validate({ ...c, caps: { ...c.caps, maxStackedPrs: bad } }).some((p) => /caps\.maxStackedPrs must be a positive integer/.test(p)),
			String(bad),
		);
	}
	assert.deepEqual(validate({ ...c, caps: { ...c.caps, maxStackedPrs: 1 } }), []);
});

test('pr.keepUpToDate defaults to true and must be true or false', () => {
	const c = load();
	assert.equal(c.pr.keepUpToDate, true);
	for (const bad of ['true', 1, null]) {
		assert.ok(
			validate({ ...c, pr: { ...c.pr, keepUpToDate: bad } }).some((p) => /pr\.keepUpToDate must be true or false/.test(p)),
			String(bad),
		);
	}
	assert.deepEqual(validate({ ...c, pr: { ...c.pr, keepUpToDate: false } }), []);
});

test('pr.sharedBranches defaults to an empty list and must be a list of branch names', () => {
	const c = load();
	assert.deepEqual(c.pr.sharedBranches, []);
	for (const bad of ['staging', [''], ['ok', 3], null, ['has space']]) {
		assert.ok(
			validate({ ...c, pr: { ...c.pr, sharedBranches: bad } }).some((p) => /pr\.sharedBranches must be a list of branch names/.test(p)),
			JSON.stringify(bad),
		);
	}
	assert.deepEqual(validate({ ...c, pr: { ...c.pr, sharedBranches: ['staging', 'qa'] } }), []);
});

test('plugins.keepInPasses defaults to an empty list and must be a list of plugin ids', () => {
	const c = load();
	assert.deepEqual(c.plugins.keepInPasses, []);
	for (const bad of ['a@m', ['no-marketplace'], ['a@m', 3], null, ['has space@m'], ['a@b@c']]) {
		assert.ok(
			validate({ ...c, plugins: { ...c.plugins, keepInPasses: bad } }).some((p) =>
				/plugins\.keepInPasses must be a list of plugin ids/.test(p),
			),
			JSON.stringify(bad),
		);
	}
	assert.deepEqual(validate({ ...c, plugins: { ...c.plugins, keepInPasses: ['a@m', 'lint-tools@my-marketplace'] } }), []);
});

// ---- model and effort values ----

const CONFIG_MJS = new URL('../scripts/config.mjs', import.meta.url).pathname;
const withModels = (models) => merge(load(), { models });
const problemsFor = (models, env = {}) => validate(withModels(models), { env });

test('the allowed models and efforts are the ones Claude Code takes on each path', async () => {
	const { AGENT_MODELS, EFFORTS, isSessionModel } = await import('../scripts/config.mjs');
	assert.deepEqual(AGENT_MODELS, ['sonnet', 'opus', 'haiku', 'fable']);
	assert.deepEqual(EFFORTS, ['low', 'medium', 'high', 'xhigh', 'max']);
	for (const m of [
		'sonnet',
		'opus',
		'haiku',
		'fable',
		'best',
		'opusplan',
		'opus[1m]',
		'sonnet[1m]',
		'fable[1m]',
		'claude-opus-5-5',
		'claude-sonnet-4-6[1m]',
	])
		assert.equal(isSessionModel(m), true, m);
	for (const m of ['fabel', '', 'Opus', 'gpt-5', 'opus[2m]', 'haiku[1m]', 'opus ', 'claude opus', 'claude-opus;rm', 5, null])
		assert.equal(isSessionModel(m), false, String(m));
});

test('validate refuses a model or effort no path accepts, and names the key and the value', () => {
	const cases = [
		[{ builder: 'fabel' }, /^models\.builder is "fabel": .*sonnet, opus, haiku, fable/],
		[{ reviewer: '' }, /^models\.reviewer is "": /],
		[{ debugger: 5 }, /^models\.debugger is 5: /],
		[{ orchestrator: 'fabel' }, /^models\.orchestrator is "fabel": .*claude --model/],
		[{ effort: 'ultra' }, /^models\.effort is "ultra": not an effort level \(low, medium, high, xhigh, max\)/],
		[{ effort: 'med' }, /^models\.effort is "med": not an effort level/],
		[{ efforts: { reviewer: 'med' } }, /^models\.efforts\.reviewer is "med": not an effort level/],
		[{ efforts: { wizard: 'max' } }, /^models\.efforts\.wizard is not a role/],
		[{ wizard: 'opus' }, /^models\.wizard is not a setting/],
	];
	for (const [models, re] of cases) {
		const p = problemsFor(models);
		assert.equal(p.length, 1, `${JSON.stringify(models)}: ${p.join(' | ')}`);
		assert.match(p[0], re);
	}
	assert.deepEqual(problemsFor({ efforts: { orchestrator: 'low', builder: 'max', reviewer: 'xhigh' } }), [], 'every role may have an effort');
});

test('a full model id or a session alias is refused for a dispatched role and accepted for the scheduled pass', () => {
	for (const m of ['claude-opus-5-5', 'opus[1m]', 'best', 'opusplan']) {
		const p = problemsFor({ builder: m });
		assert.equal(p.length, 1, m);
		assert.match(p[0], /the Agent tool takes only sonnet, opus, haiku or fable/, m);
		assert.deepEqual(problemsFor({ orchestrator: m }), [], `${m} is a claude --model value`);
	}
	assert.match(problemsFor({ promoter: 'claude-haiku-4-5' })[0], /^models\.promoter is "claude-haiku-4-5"/);
});

test('a null promoter is missing, not a silent fall back to the builder model', async () => {
	const { agentSettings } = await import('../scripts/config.mjs');
	assert.ok(problemsFor({ promoter: null }).includes('missing models.promoter'));
	const cfg = withModels({ promoter: null, builder: 'opus' });
	assert.throws(() => agentSettings('promoter', { config: cfg, env: {} }), /promoter: models\.promoter is not set/);
});

test('validate checks the DF_* model and effort variables and names the variable', () => {
	const cases = [
		[{ DF_MODEL: 'fabel' }, /^DF_MODEL=fabel \(models\.orchestrator\): /],
		[{ DF_EFFORT: 'ultra' }, /^DF_EFFORT=ultra \(models\.effort\): not an effort level/],
		[{ DF_BUILDER_MODEL: 'claude-opus-5-5' }, /^DF_BUILDER_MODEL=claude-opus-5-5 \(models\.builder\): .*Agent tool takes only/],
		[{ DF_REVIEWER_MODEL: 'fabel' }, /^DF_REVIEWER_MODEL=fabel/],
		[{ DF_DEBUGGER_MODEL: 'fabel' }, /^DF_DEBUGGER_MODEL=fabel/],
	];
	for (const [env, re] of cases) {
		const p = validate(load(), { env });
		assert.equal(p.length, 1, `${JSON.stringify(env)}: ${p.join(' | ')}`);
		assert.match(p[0], re);
	}
	assert.deepEqual(validate(load(), { env: { DF_MODEL: '', DF_EFFORT: '' } }), [], 'an empty variable is unset');
	assert.deepEqual(validate(load(), { env: { DF_MODEL: 'opus[1m]', DF_EFFORT: 'max', DF_BUILDER_MODEL: 'opus' } }), []);
});

test('validate of the layers names the layer a bad model or effort came from', () => {
	const { repo, state, opts } = world();
	put(state, 'config.json', { models: { effort: 'ultra' } });
	put(repo, '.devfactory/config.json', { models: { builder: 'fabel' } });
	const r = spawnSync('node', [CONFIG_MJS, 'validate'], { cwd: repo, env: childEnv(state), encoding: 'utf8' });
	assert.equal(r.status, 1);
	assert.match(r.stderr, /models\.effort is "ultra" \(user\): not an effort level/);
	assert.match(r.stderr, /models\.builder is "fabel" \(project\): /);
	const env = spawnSync('node', [CONFIG_MJS, 'validate'], {
		cwd: opts.from,
		env: childEnv(tmp('df-state-'), { DF_EFFORT: 'ultra' }),
		encoding: 'utf8',
	});
	assert.equal(env.status, 1);
	assert.match(env.stderr, /DF_EFFORT=ultra \(models\.effort\)/);
});

test('agent <role> refuses an invalid resolved model or effort and names the role; orchestrator and improve-scan resolve', async () => {
	const { agentSettings } = await import('../scripts/config.mjs');
	const cfg = load();
	assert.deepEqual(agentSettings('orchestrator', { config: cfg, env: {} }), { model: 'sonnet', effort: 'high' });
	assert.deepEqual(agentSettings('improve-scan', { config: cfg, env: {} }), { model: 'sonnet', effort: 'high' });
	assert.deepEqual(agentSettings('orchestrator', { config: withModels({ orchestrator: 'opus[1m]', efforts: { orchestrator: 'max' } }), env: {} }), {
		model: 'opus[1m]',
		effort: 'max',
	});
	assert.equal(agentSettings('orchestrator', { config: cfg, env: { DF_MODEL: 'opus', DF_EFFORT: 'low' } }).effort, 'low');
	assert.equal(
		agentSettings('reviewer', { config: withModels({ efforts: { reviewer: 'xhigh' } }), env: {} }).effort,
		'xhigh',
		'the per-role effort still wins',
	);
	assert.throws(
		() => agentSettings('builder', { config: withModels({ builder: 'fabel' }), env: {} }),
		/^Error: builder: models\.builder is "fabel"/,
	);
	assert.throws(
		() => agentSettings('builder', { config: cfg, env: { DF_EFFORT: 'ultra' } }),
		/builder: DF_EFFORT=ultra \(models\.effort\): not an effort level/,
	);
	assert.throws(() => agentSettings('builder', { config: cfg, env: { DF_BUILDER_MODEL: 'opus[1m]' } }), /builder: DF_BUILDER_MODEL=opus\[1m\]/);
	assert.throws(() => agentSettings('orchestrator', { config: cfg, env: { DF_MODEL: 'fabel' } }), /orchestrator: DF_MODEL=fabel/);
	assert.throws(() => agentSettings('reviewer', { config: withModels({ reviewer: '' }), env: {} }), /reviewer: models\.reviewer is ""/);

	const { repo, state } = world();
	const ok = spawnSync('node', [CONFIG_MJS, 'agent', 'orchestrator'], { cwd: repo, env: childEnv(state), encoding: 'utf8' });
	assert.equal(ok.status, 0, ok.stderr);
	assert.deepEqual(JSON.parse(ok.stdout), { model: 'sonnet', effort: 'high' });
	put(repo, '.devfactory/config.json', { models: { builder: 'fabel' } });
	const bad = spawnSync('node', [CONFIG_MJS, 'agent', 'builder'], { cwd: repo, env: childEnv(state), encoding: 'utf8' });
	assert.equal(bad.status, 1);
	assert.equal(bad.stdout, '', 'nothing a command could pass on');
	assert.match(bad.stderr, /builder: models\.builder is "fabel" \(project\): /);
});

test('config.mjs models prints one row per operation with model, effort and where each came from', async () => {
	const { modelRows } = await import('../scripts/config.mjs');
	const { repo, state, opts } = world();
	put(state, 'config.json', { models: { reviewer: 'opus' } });
	put(repo, '.devfactory/config.json', { models: { efforts: { reviewer: 'xhigh' } } });
	const rows = modelRows({ ...opts, env: { ...opts.env, DF_EFFORT: 'medium' } });
	const by = Object.fromEntries(rows.map((r) => [r.operation, r]));
	assert.deepEqual(
		rows.map((r) => r.operation),
		[
			'scheduled pass',
			'improve scan',
			'builder',
			'reviewer',
			'debugger',
			'researcher',
			'blocked-task decision',
			'improver',
			'promoter',
			'flasher',
		],
	);
	assert.deepEqual(
		[by.reviewer.model, by.reviewer.modelSource, by.reviewer.effort, by.reviewer.effortSource],
		['opus', 'user', 'xhigh', 'project'],
	);
	assert.deepEqual(
		[by.builder.model, by.builder.modelSource, by.builder.effort, by.builder.effortSource],
		['sonnet', 'default', 'medium', 'DF_EFFORT'],
	);
	assert.equal(by.researcher.effortSource, 'default', 'the shipped per-role effort wins over DF_EFFORT');
	assert.deepEqual(
		[by['blocked-task decision'].model, by['blocked-task decision'].effort],
		['sonnet', 'low'],
		'researcher agent on the builder model',
	);
	assert.equal(
		rows.every((r) => r.problem === null),
		true,
	);
	assert.ok(by.reviewer.warning && /xhigh/.test(by.reviewer.warning), 'xhigh may be lowered by Claude Code');
	assert.equal(by.builder.warning, null);

	const out = spawnSync('node', [CONFIG_MJS, 'models'], { cwd: repo, env: childEnv(state), encoding: 'utf8' });
	assert.equal(out.status, 0, out.stderr);
	assert.match(out.stdout, /^operation\s+role\s+model\s+source\s+effort\s+source/m);
	assert.match(out.stdout, /^reviewer\s+reviewer\s+opus\s+user\s+xhigh\s+project/m);
	assert.match(out.stdout, /^scheduled pass\s+orchestrator\s+sonnet\s+default\s+high\s+default/m);
	assert.match(out.stdout, /interactive commands/);
	put(repo, '.devfactory/config.json', { models: { builder: 'fabel' } });
	const bad = spawnSync('node', [CONFIG_MJS, 'models', '--doctor'], { cwd: repo, env: childEnv(state), encoding: 'utf8' });
	assert.equal(bad.status, 1);
	assert.match(bad.stdout, /^FAIL builder: models\.builder is "fabel" \(project\)/m);
	assert.match(bad.stdout, /^ok   scheduled pass: model sonnet \(default\), effort high \(default\)/m);
});

// Bedrock, Vertex and gateway ids reach `claude -p --model` as they are; the Agent tool still takes only the four aliases.
for (const [form, id] of [
	['a Bedrock inference profile', 'us.anthropic.claude-opus-4-5-20251101-v1:0'],
	['a Bedrock model id', 'anthropic.claude-sonnet-4-5-20250929-v1:0'],
	['a Bedrock ARN', 'arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/claude-opus-abc123'],
	['a Vertex id', 'claude-opus-4-1@20250805'],
	['a gateway id', 'anthropic/claude-opus-4-5'],
]) {
	test(`${form} is a session model for the scheduled pass and is refused for a dispatched role`, async () => {
		const { isSessionModel } = await import('../scripts/config.mjs');
		assert.equal(isSessionModel(id), true, id);
		assert.deepEqual(problemsFor({ orchestrator: id }), [], id);
		assert.deepEqual(validate(load(), { env: { DF_MODEL: id } }), [], `DF_MODEL=${id}`);
		const p = problemsFor({ builder: id });
		assert.equal(p.length, 1, id);
		assert.match(p[0], /the Agent tool takes only sonnet, opus, haiku or fable/);
	});
}

test('a consumer that runs every role on opus with its own efforts validates and resolves for every role', async () => {
	const { agentSettings, ROLES, SESSION_ROLES } = await import('../scripts/config.mjs');
	const efforts = {
		builder: 'high',
		reviewer: 'high',
		debugger: 'high',
		researcher: 'high',
		improver: 'medium',
		promoter: 'medium',
		flasher: 'low',
	};
	const models = { effort: 'medium', efforts };
	for (const k of ['orchestrator', ...ROLES]) models[k] = 'opus';
	const cfg = withModels(models);
	assert.deepEqual(validate(cfg, { env: {} }), []);
	const roles = [...ROLES, ...SESSION_ROLES];
	assert.equal(roles.length, 9);
	for (const role of roles) {
		const want = role === 'orchestrator' ? 'medium' : efforts[role === 'improve-scan' ? 'improver' : role];
		assert.deepEqual(agentSettings(role, { config: cfg, env: {} }), { model: 'opus', effort: want }, role);
	}
});

// ---- usage.* ----

const withUsage = (usage) => merge(load(), { usage });

test('the usage defaults are the owner-approved ones and the shipped block is valid', () => {
	const u = load().usage;
	assert.deepEqual(u, { enabled: true, factoryShare: 85, mode: 'standard', pollMinutes: 3, taskEstimatePct: 8, taskEstimateWeekPct: 1.5 });
	assert.deepEqual(validate(load()), []);
});

test('config validate rejects usage.mode "fast", naming usage.mode', () => {
	const p = validate(withUsage({ mode: 'fast' }), { env: {} });
	assert.equal(p.length, 1, p.join(' | '));
	assert.match(p[0], /^usage\.mode is "fast": .*standard.*even/);
	assert.deepEqual(validate(withUsage({ mode: 'even' }), { env: {} }), []);
});

test('config validate rejects usage.factoryShare 120 and -1, and other bad numbers', () => {
	for (const bad of [120, -1, 'x', null, NaN]) {
		const p = validate(withUsage({ factoryShare: bad }), { env: {} });
		assert.equal(p.length, 1, String(bad));
		assert.match(p[0], /^usage\.factoryShare is /, String(bad));
	}
	for (const ok of [0, 50, 85, 100]) assert.deepEqual(validate(withUsage({ factoryShare: ok }), { env: {} }), [], String(ok));
	for (const k of ['pollMinutes', 'taskEstimatePct', 'taskEstimateWeekPct'])
		for (const bad of [0, -2, 'x'])
			assert.match(validate(withUsage({ [k]: bad }), { env: {} })[0] ?? '', new RegExp(`^usage\\.${k} is `), `${k} ${bad}`);
	assert.match(validate(withUsage({ enabled: 'yes' }), { env: {} })[0] ?? '', /^usage\.enabled is "yes": .*true or false/);
	assert.match(validate(withUsage({ wizard: 1 }), { env: {} })[0] ?? '', /^usage\.wizard is not a setting/);
});

test('DF_USAGE_MODE, DF_USAGE_SHARE and DF_USAGE_ENABLED override the usage settings, and a bad value names the variable', () => {
	const config = load();
	assert.equal(get('usage.mode', { config, env: {} }), 'standard');
	assert.equal(get('usage.mode', { config, env: { DF_USAGE_MODE: 'even' } }), 'even');
	assert.equal(get('usage.factoryShare', { config, env: { DF_USAGE_SHARE: '70' } }), 70);
	assert.equal(get('usage.enabled', { config, env: { DF_USAGE_ENABLED: 'false' } }), false);
	const p = validate(load(), { env: { DF_USAGE_MODE: 'fast', DF_USAGE_SHARE: '120', DF_USAGE_ENABLED: 'maybe' } });
	assert.equal(p.length, 3, p.join(' | '));
	assert.ok(p.some((x) => /^DF_USAGE_MODE=fast \(usage\.mode\): /.test(x)));
	assert.ok(p.some((x) => /^DF_USAGE_SHARE=120 \(usage\.factoryShare\): /.test(x)));
	assert.ok(p.some((x) => /^DF_USAGE_ENABLED=maybe \(usage\.enabled\): /.test(x)));
	assert.deepEqual(validate(load(), { env: { DF_USAGE_MODE: 'even', DF_USAGE_SHARE: '70', DF_USAGE_ENABLED: '0' } }), []);
});

test('a bad usage value in a layer names the layer', () => {
	const state = fs.mkdtempSync(path.join(os.tmpdir(), 'df-usage-cfg-'));
	fs.writeFileSync(path.join(state, 'config.json'), JSON.stringify({ usage: { mode: 'fast' } }));
	const p = validate(undefined, { env: { DF_STATE_DIR: state } });
	assert.ok(
		p.some((x) => /^usage\.mode is "fast" \(user\): /.test(x)),
		p.join(' | '),
	);
});

test('coverage.lcovPath must be a path or a list of paths', () => {
	const withLcov = (lcovPath) => validate(merge(load(), { coverage: { lcovPath } }), { env: {} });
	assert.deepEqual(load().coverage.lcovPath, ['coverage/lcov.info']);
	assert.deepEqual(withLcov('coverage/lcov.info'), [], 'a string is still read');
	assert.deepEqual(withLcov(['coverage/lcov.info', 'packages/*/coverage/lcov.info']), []);
	for (const bad of ['', [], [''], ['a', 3], 5, { a: 1 }])
		assert.match(withLcov(bad).join('\n'), /coverage\.lcovPath must be a path or a list of paths/, JSON.stringify(bad));
});

const withReport = (report, tasks = {}) => validate(merge(load(), { report, tasks }), { env: {} });

test('report.publish defaults to pr-comment and must be one of the four', () => {
	assert.deepEqual(load().report, { publish: 'pr-comment', command: null, commandEnv: [] });
	assert.deepEqual(withReport({}), []);
	for (const bad of ['comment', '', null, 3, 'PR-comment'])
		assert.match(
			withReport({ publish: bad }).join('\n'),
			/report\.publish must be one of pr-comment, attachment, notion-page, command/,
			String(bad),
		);
});

test('report.publish attachment needs the jira source and notion-page the notion source', () => {
	assert.match(withReport({ publish: 'attachment' }).join('\n'), /report\.publish attachment needs tasks\.source jira/);
	assert.match(withReport({ publish: 'notion-page' }).join('\n'), /report\.publish notion-page needs tasks\.source notion/);
	assert.doesNotMatch(withReport({ publish: 'attachment' }, { source: 'jira' }).join('\n'), /report\./);
	assert.doesNotMatch(withReport({ publish: 'notion-page' }, { source: 'notion' }).join('\n'), /report\./);
});

test('report.command is required for command, and is a command or null', () => {
	assert.match(withReport({ publish: 'command' }).join('\n'), /report\.command is required when report\.publish is command/);
	assert.deepEqual(withReport({ publish: 'command', command: 'bin/publish-report' }), []);
	for (const bad of ['', 3, ['a']])
		assert.match(withReport({ command: bad }).join('\n'), /report\.command must be a command or null/, JSON.stringify(bad));
});

test('report.commandEnv is a list of variable names, empty by default', () => {
	assert.deepEqual(withReport({ commandEnv: ['REPORT_TOKEN', 'S3_BUCKET'] }), []);
	for (const bad of ['REPORT_TOKEN', ['A=B'], ['1X'], [''], [3], null])
		assert.match(
			withReport({ commandEnv: bad }).join('\n'),
			/report\.commandEnv must be a list of environment variable names/,
			JSON.stringify(bad),
		);
});

test('review.fixFailedChecks is off by default and caps.maxCiFixRounds is a positive integer, 2 by default', () => {
	assert.equal(get('review.fixFailedChecks', { config: load(), env: {} }), false);
	assert.equal(get('review.fixFailedChecks', { config: load(), env: { DF_FIX_FAILED_CHECKS: 'true' } }), true);
	assert.equal(get('caps.maxCiFixRounds', { config: load(), env: {} }), 2);
	assert.equal(get('caps.maxCiFixRounds', { config: load(), env: { DF_MAX_CI_FIX_ROUNDS: '4' } }), 4);
	assert.deepEqual(withSetting('review.fixFailedChecks', true), []);
	assert.deepEqual(withSetting('caps.maxCiFixRounds', 1), []);
	for (const bad of ['yes', 1, null])
		assert.ok(
			withSetting('review.fixFailedChecks', bad).some((p) => /review\.fixFailedChecks must be true or false/.test(p)),
			JSON.stringify(bad),
		);
	for (const bad of [0, -1, 1.5, '2'])
		assert.ok(
			withSetting('caps.maxCiFixRounds', bad).some((p) => /caps\.maxCiFixRounds must be a positive integer/.test(p)),
			JSON.stringify(bad),
		);
});

test('review.peer.enabled must be true or false, and is off by default', () => {
	assert.equal(get('review.peer.enabled', { config: load(), env: {} }), false);
	assert.equal(get('review.peer.promptsFrom', { config: load(), env: {} }), null);
	assert.deepEqual(withSetting('review.peer.enabled', true), []);
	for (const bad of ['yes', 1, null])
		assert.ok(
			withSetting('review.peer.enabled', bad).some((p) => /review\.peer\.enabled must be true or false/.test(p)),
			JSON.stringify(bad),
		);
});

test('improvement.ruleKeys is on by default and improvement.docsCheck is null, "off" or a one-line command', () => {
	assert.equal(get('improvement.ruleKeys', { config: load(), env: {} }), true);
	assert.equal(get('improvement.docsCheck', { config: load(), env: {} }), null);
	assert.deepEqual(withSetting('improvement.ruleKeys', false), []);
	for (const bad of ['no', 0, null])
		assert.ok(
			withSetting('improvement.ruleKeys', bad).some((p) => /improvement\.ruleKeys must be true or false/.test(p)),
			JSON.stringify(bad),
		);
	for (const ok of [null, 'off', 'node scripts/docs-check.mjs', 'yarn docs']) assert.deepEqual(withSetting('improvement.docsCheck', ok), [], ok);
	for (const bad of ['', '  ', 'a\nb', 3, true, ['x'], 'x'.repeat(501)])
		assert.ok(
			withSetting('improvement.docsCheck', bad).some((p) => /improvement\.docsCheck must be/.test(p)),
			JSON.stringify(bad),
		);
});

test('review.peer.promptsFrom must be null or a relative path inside the repository', () => {
	for (const ok of [null, 'review/peer', '.devfactory/peer', 'prompts']) assert.deepEqual(withSetting('review.peer.promptsFrom', ok), [], ok);
	for (const bad of ['', '../peer', 'a/../../b', '/etc/peer', 3, ['x'], true])
		assert.ok(
			withSetting('review.peer.promptsFrom', bad).some((p) =>
				/review\.peer\.promptsFrom must be null or a folder inside the repository \(a relative path, no \.\.\)/.test(p),
			),
			JSON.stringify(bad),
		);
});

test('scheduler.wakeWorkflows is an empty list by default: workflow names, never the tick workflow itself', () => {
	assert.deepEqual(load().scheduler.wakeWorkflows, []);
	assert.deepEqual(withSetting('scheduler.wakeWorkflows', ['CI', 'E2E tests']), []);
	for (const bad of ['CI', [''], [3], ['a\nb'], ['dev-factory tick'], ['x'.repeat(201)]])
		assert.ok(
			withSetting('scheduler.wakeWorkflows', bad).some((p) => p.includes('scheduler.wakeWorkflows')),
			JSON.stringify(bad),
		);
});

test('qa.bench is off by default with a threshold of 1.25, and both are validated', () => {
	const c = load();
	assert.equal(c.qa.bench, false);
	assert.equal(c.qa.benchThreshold, 1.25);
	c.qa.bench = 'yes';
	c.qa.benchThreshold = 0.9;
	const p = validate(c).join('\n');
	assert.match(p, /qa\.bench must be true or false/);
	assert.match(p, /qa\.benchThreshold must be a number of at least 1/);
});

test('environment.hosts maps host names to loopback or private addresses, and nothing else', () => {
	const c = load();
	assert.deepEqual(c.environment.hosts, {}, 'empty by default');
	c.environment.hosts = { 'api.local': '127.0.0.1', 'db.internal': '10.1.2.3', 'cache-1': '172.20.0.5', lan: '192.168.1.9', v6: '::1' };
	assert.deepEqual(validate(c), []);
	for (const [hosts, re] of [
		[{ 'api.local': '8.8.8.8' }, /loopback or private/],
		[{ 'api.local': '172.32.0.1' }, /loopback or private/],
		[{ 'api.local': '2001:db8::1' }, /loopback or private/],
		[{ 'api.local': 'localhost' }, /loopback or private/],
		[{ 'bad name!': '127.0.0.1' }, /host name/],
		[{ '10.0.0.1': '127.0.0.1' }, /host name/],
		[['api.local'], /must map/],
	]) {
		c.environment.hosts = hosts;
		assert.ok(
			validate(c).some((p) => p.startsWith('environment.hosts') && re.test(p)),
			`${JSON.stringify(hosts)}: ${validate(c).join('; ')}`,
		);
	}
});

// e2e-env.sh's hosts_lines, run on its own: the override's extra_hosts lines, with the same refusal validate makes
test('e2e-env.sh writes environment.hosts as extra_hosts lines and refuses a public address', () => {
	const scripts = new URL('../scripts/', import.meta.url).pathname;
	const run = (hosts) =>
		spawnSync('bash', ['-c', 'cfg() { printf "%s" "$HOSTS"; }; eval "$(sed -n "$PICK" "$SELF_DIR/e2e-env.sh")"; hosts_lines'], {
			encoding: 'utf8',
			env: { ...process.env, SELF_DIR: scripts, HOSTS: JSON.stringify(hosts), PICK: '/^hosts_lines() {/,/^}/p' },
		});
	const ok = run({ 'api.local': '127.0.0.1', v6: '::1' });
	assert.equal(ok.status, 0, ok.stderr);
	assert.equal(ok.stdout, '      - "api.local:127.0.0.1"\n      - "v6:::1"\n');
	const bad = run({ 'api.local': '8.8.8.8' });
	assert.equal(bad.status, 1);
	assert.match(bad.stderr, /loopback or private/);
});

test('models.builderContextWindow ships as 400000 and takes null or a token count of 100000 or more', () => {
	assert.equal(load().models.builderContextWindow, 400000);
	assert.deepEqual(validate(merge(load(), { models: { builderContextWindow: null } })), []);
	assert.deepEqual(validate(merge(load(), { models: { builderContextWindow: 1000000 } })), []);
	for (const bad of [99999, '400k', 250000.5, -1])
		assert.match(
			validate(merge(load(), { models: { builderContextWindow: bad } })).join('\n'),
			/models\.builderContextWindow must be null or a whole number of tokens, 100000 or more/,
			String(bad),
		);
});

test('sandbox.presets takes only known preset names', () => {
	assert.deepEqual(validate(merge(load(), { sandbox: { presets: ['esp'] } })), []);
	assert.deepEqual(validate(merge(load(), { sandbox: { presets: ['esp', 'wokwi'] } })), []);
	assert.ok(validate(merge(load(), { sandbox: { presets: ['espressif-typo'] } })).some((x) => /sandbox\.presets/.test(x)));
	assert.ok(validate(merge(load(), { sandbox: { presets: 'esp' } })).some((x) => /sandbox\.presets/.test(x)));
});

// A mixed repository: a server on the host (type none) or in a compose stack, and firmware projects by folder
const withFirmware = (firmware, more = {}) => {
	const c = load();
	c.environment = { ...c.environment, type: 'none', idf: { version: 'v5.4.1', image: null }, ...more, firmware };
	return c;
};
const MIXED = [
	{ dir: 'firmware/main-dfr1154', type: 'idf', paths: ['shared/screen_link/**'], qa: { heapMinFreeBytes: 60000 } },
	{ dir: './firmware/screen-cyd/', type: 'pio', pio: { image: 'example/platformio:6.1.16' } },
];

test('environment.firmware: a valid list passes, with type none or compose, and each project reads its own settings', () => {
	assert.deepEqual(validate(withFirmware(MIXED)), []);
	assert.deepEqual(validate(withFirmware(MIXED, { type: 'compose', composeFile: 'docker-compose.yml', service: 'api' })), []);
	assert.deepEqual(validate(withFirmware([])), [], 'the shipped empty list');
	const c = withFirmware(MIXED);
	const [main, cyd] = firmwareProjects(c);
	assert.equal(cyd.dir, 'firmware/screen-cyd', 'the folder is cleaned');
	assert.equal(main.service, 'fw-firmware-main-dfr1154');
	assert.equal(firmwareService('Devices/CYD_2'), 'fw-devices-cyd-2');
	assert.equal(firmwareImage(projectConfig(c, main)).image, 'espressif/idf:v5.4.1', 'the repository pin when the project has none');
	assert.equal(firmwareImage(projectConfig(c, cyd)).image, 'example/platformio:6.1.16');
	assert.equal(firmwareToolchain(projectConfig(c, cyd)), 'pio');
	assert.equal(projectConfig(c, main).qa.firmware.heapMinFreeBytes, 60000, 'the project qa block over qa.firmware');
	const own = projectConfig(withFirmware([{ dir: 'fw/s3', type: 'idf', idf: { version: 'v5.3.2' } }]), {
		dir: 'fw/s3',
		type: 'idf',
		idf: { version: 'v5.3.2' },
	});
	assert.equal(firmwareImage(own).image, 'espressif/idf:v5.3.2', 'a project pin over the repository one');
	const wokwi = projectConfig(c, { dir: 'fw/sim', type: 'wokwi' });
	assert.equal(wokwi.environment.wokwi.projectDir, 'fw/sim', "a wokwi project's simulator files are in its own folder");
});

test('environment.firmware: folders, types, overlaps and required per-type settings are checked', () => {
	const has = (firmware, re, more) => {
		const p = validate(withFirmware(firmware, more));
		assert.ok(
			p.some((x) => re.test(x)),
			`${JSON.stringify(firmware)}: ${p.join(' | ')}`,
		);
	};
	has({ dir: 'x', type: 'idf' }, /environment\.firmware must be a list/);
	for (const dir of ['/abs/fw', '../fw', '.', '', 'fw/*']) has([{ dir, type: 'idf' }], /dir must be a folder inside the repository/);
	has([{ dir: 'fw', type: 'esp' }], /type must be one of idf, pio, qemu, wokwi, hil/);
	has([{ dir: 'fw', type: 'idf', board: 'x' }], /board is not a project setting/);
	has(
		[
			{ dir: 'fw', type: 'idf' },
			{ dir: 'fw/sub', type: 'pio', pio: { image: 'a/b:1' } },
		],
		/overlaps fw/,
	);
	has(
		[
			{ dir: 'fw', type: 'idf' },
			{ dir: 'fw/', type: 'idf' },
		],
		/overlaps fw/,
	);
	has(
		[
			{ dir: 'a-b', type: 'idf' },
			{ dir: 'a/b', type: 'idf' },
		],
		/same service name fw-a-b/,
	);
	has([{ dir: 'fw', type: 'idf', idf: { version: 'latest' } }], /environment\.firmware\[0\] \(fw\): environment\.idf\.version must be/);
	has([{ dir: 'fw', type: 'pio' }], /\(fw\): environment\.pio\.image must name/);
	has([{ dir: 'fw', type: 'qemu' }], /\(fw\): qemu\.target must be one of/);
	has([{ dir: 'fw', type: 'wokwi', wokwi: { cliVersion: 'latest' } }], /\(fw\): wokwi\.cliVersion must be/);
	has([{ dir: 'fw', type: 'hil' }], /\(fw\): hil\.chip must be one of/);
	has(
		[
			{ dir: 'a', type: 'hil', hil: { chip: 'esp32' } },
			{ dir: 'b', type: 'hil', hil: { chip: 'esp32' } },
		],
		/may hold one hil project/,
	);
	has([{ dir: 'fw', type: 'idf', paths: ['../x'] }], /paths must be a list of globs inside the repository/);
	has([{ dir: 'fw', type: 'idf', qa: { sizeBudget: { flashBytes: -1 } } }], /qa\.sizeBudget must be an object/);
	has([{ dir: 'fw', type: 'idf', qa: { heapMinFreeBytes: 'lots' } }], /qa\.heapMinFreeBytes must be a whole number/);
	// a firmware environment.type is one project already
	const c = load();
	c.environment = { ...c.environment, type: 'idf', idf: { version: 'v5.4.1' }, firmware: [{ dir: 'fw', type: 'idf' }] };
	assert.ok(validate(c).some((x) => /environment\.firmware is for a repository whose environment\.type is none or compose/.test(x)));
});

test('environment.firmware: the files of a task map to the projects they belong to, and other firmware is outside', () => {
	const c = withFirmware(MIXED);
	const isFirmware = (f) => f.startsWith('firmware/') || /sdkconfig/.test(f);
	const toRegExp = (g) => new RegExp(`^${g.replace(/\*\*/g, '.*')}$`);
	const t = touchedFirmwareProjects(
		c,
		['server/src/a.ts', 'shared/screen_link/frame.h', 'firmware/old/sdkconfig', './firmware/screen-cyd/platformio.ini'],
		{
			isFirmware,
			toRegExp,
		},
	);
	assert.deepEqual(t.projects, ['firmware/main-dfr1154', 'firmware/screen-cyd']);
	assert.deepEqual(t.outside, ['firmware/old/sdkconfig']);
});

test('config.mjs firmware-projects and firmware-image --project resolve each project for the scripts', () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'df-fwproj-'));
	const conf = path.join(dir, 'config.json');
	fs.writeFileSync(conf, JSON.stringify({ environment: withFirmware(MIXED).environment }));
	const env = { ...process.env, DF_CONFIG: conf };
	const cli = (...args) =>
		spawnSync(process.execPath, [new URL('../scripts/config.mjs', import.meta.url).pathname, ...args], { env, encoding: 'utf8' });
	const all = cli('firmware-projects');
	assert.equal(all.status, 0, all.stderr);
	const lines = all.stdout
		.trim()
		.split('\n')
		.map((l) => JSON.parse(l));
	assert.deepEqual(
		lines.map((l) => [l.dir, l.service, l.type, l.toolchain, l.image]),
		[
			['firmware/main-dfr1154', 'fw-firmware-main-dfr1154', 'idf', 'idf', 'espressif/idf:v5.4.1'],
			['firmware/screen-cyd', 'fw-firmware-screen-cyd', 'pio', 'pio', 'example/platformio:6.1.16'],
		],
	);
	const one = cli('firmware-projects', '--dirs', 'firmware/screen-cyd');
	assert.equal(one.stdout.trim().split('\n').length, 1);
	const bad = cli('firmware-projects', '--dirs', 'server');
	assert.equal(bad.status, 1);
	assert.match(bad.stderr, /not a firmware project of environment\.firmware: server/);
	assert.equal(cli('firmware-image', '--project', 'firmware/screen-cyd').stdout.trim(), 'example/platformio:6.1.16');
	assert.equal(cli('firmware-toolchain', '--project', 'firmware/main-dfr1154').stdout.trim(), 'idf');
	assert.equal(cli('firmware-image', '--project', 'nope').status, 1);
});

test('scheduler.ticketsPerSession is a whole number from 1 to 10, and the message names the key', () => {
	const c = structuredClone(load());
	assert.equal(c.scheduler.ticketsPerSession, 1, 'one ticket a session by default: the context ends with the ticket');
	assert.deepEqual(validate(c), []);
	for (const good of [1, 3, 10]) {
		c.scheduler.ticketsPerSession = good;
		assert.deepEqual(validate(c), [], String(good));
	}
	for (const bad of [0, -1, 11, 2.5, '2', null]) {
		c.scheduler.ticketsPerSession = bad;
		assert.deepEqual(validate(c), ['scheduler.ticketsPerSession must be a whole number of tickets from 1 to 10'], String(bad));
	}
});
