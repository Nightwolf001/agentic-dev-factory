import './isolate-state.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { ENV_OVERRIDES } from '../scripts/config.mjs';
import { editText, optionCatalog } from '../scripts/settings-lib.mjs';

const read = (f) => fs.readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');
const config = JSON.parse(read('config.json'));
const catalog = optionCatalog();

const GROUPS = [
	'MCP servers',
	'Plugins',
	'Secrets',
	'Tasks',
	'Sources',
	'Models',
	'Caps and budgets',
	'Usage',
	'Git and pull requests',
	'Environment',
	'Mobile lane',
	'Telemetry',
	'Review and QA',
	'Self-improvement',
	'Sandbox',
	'Runtime',
];
const TYPES = ['boolean', 'number', 'string', 'list', 'map'];
// built from the catalogs, not from options: the page makes these rows itself
const NOT_OPTIONS = new Set(['mcp.servers', 'plugins.enabled']);
const maps = new Set(Object.keys(catalog.options).filter((k) => catalog.options[k].type === 'map'));

function dig(obj, dotted) {
	return dotted.split('.').reduce((o, k) => (o && typeof o === 'object' ? o[k] : undefined), obj);
}
function leaves(obj, prefix = '') {
	return Object.entries(obj).flatMap(([k, v]) => {
		const key = prefix ? `${prefix}.${k}` : k;
		if (NOT_OPTIONS.has(key)) return [];
		return v && typeof v === 'object' && !Array.isArray(v) && !maps.has(key) ? leaves(v, key) : [key];
	});
}

test('every leaf of config.json is an option or lies inside a map option', () => {
	const missing = leaves(config).filter((k) => !(k in catalog.options));
	assert.deepEqual(missing, [], `settings without an entry in settings/options.json: ${missing.join(', ')}`);
});

test('every option names a key config.json has, and its type fits the default', () => {
	for (const [key, o] of Object.entries(catalog.options)) {
		const value = dig(config, key);
		assert.notEqual(value, undefined, `${key} is not in config.json`);
		assert.ok(TYPES.includes(o.type), `${key} has type ${o.type}`);
		assert.ok(!NOT_OPTIONS.has(key), `${key} is built from a catalog, not an option`);
		if (o.type === 'map') assert.ok(value && typeof value === 'object' && !Array.isArray(value), `${key} is a map, so an object in the defaults`);
		else if (Array.isArray(value)) assert.equal(o.type, 'list', `${key} defaults to an array, so it is a list`);
		else if (value !== null) assert.equal(o.type, typeof value, `${key} defaults to a ${typeof value}`);
	}
});

test('every option has a short title, a scope hint and a group', () => {
	for (const [key, o] of Object.entries(catalog.options)) {
		assert.ok(typeof o.title === 'string' && o.title.length > 0 && o.title.length <= 60, `${key} has a title of at most 60 characters`);
		assert.ok(['user', 'project'].includes(o.scopeHint), `${key} has a scope hint`);
		// the bench's Python is a path on the machine the boards are plugged into, so it is set for the user, not the repository
		const user = /^(models\.|runtime\.|usage\.)/.test(key) || key === 'alerts.notify' || key === 'environment.hil.python';
		assert.equal(o.scopeHint, user ? 'user' : 'project', `${key} scope hint`);
	}
});

test("every env override in config.mjs's ENV_OVERRIDES is on its option, and every option's env is an override", () => {
	for (const [key, name] of Object.entries(ENV_OVERRIDES)) assert.equal(catalog.options[key]?.env, name, `${key} should carry ${name}`);
	for (const [key, o] of Object.entries(catalog.options)) if (o.env !== undefined) assert.equal(ENV_OVERRIDES[key], o.env, `${key} env`);
});

test('groups are the listed sixteen and every option belongs to one of them', () => {
	assert.deepEqual(catalog.groups, GROUPS);
	for (const [key, o] of Object.entries(catalog.options)) assert.ok(GROUPS.includes(o.group), `${key} is in the unknown group ${o.group}`);
	for (const g of ['MCP servers', 'Plugins', 'Secrets'])
		assert.deepEqual(
			Object.entries(catalog.options).filter(([, o]) => o.group === g),
			[],
			`${g} is built from the catalogs and holds no options`,
		);
});

test('Sources holds every sources.* key and nothing else', () => {
	for (const [key, o] of Object.entries(catalog.options)) assert.equal(o.group === 'Sources', key.startsWith('sources.'), key);
});

test('the maps are the objects whose keys a project names itself', () => {
	assert.deepEqual(
		[...maps].sort(),
		[
			'environment.directEnv',
			'environment.hosts',
			'environments',
			'git.branchTypes',
			'models.efforts',
			'pr.categoryByBranchType',
			'pr.sizeLabels',
			'repoSkills',
			'review.specialistAxes',
			'sources.github.states',
			'sources.jira.states',
			'sources.local.states',
			'sources.notion.properties',
			'sources.notion.states',
		].sort(),
	);
});

test('optionCatalog returns a copy, so a caller cannot change the catalogue', () => {
	const a = optionCatalog();
	a.groups.push('x');
	delete a.options['tasks.source'];
	assert.equal(optionCatalog().groups.length, 16);
	assert.ok('tasks.source' in optionCatalog().options);
});

test('caps.maxStackedPrs is an option in Caps and budgets, a number with the env DF_MAX_STACKED_PRS and a default of 10', () => {
	const o = catalog.options['caps.maxStackedPrs'];
	assert.ok(o, 'in settings/options.json');
	assert.equal(o.group, 'Caps and budgets');
	assert.equal(o.type, 'number');
	assert.ok(o.title);
	assert.equal(o.env, 'DF_MAX_STACKED_PRS');
	assert.equal(dig(config, 'caps.maxStackedPrs'), 10);
});

test('autoMerge.allowDecisions is a project boolean in Git and pull requests, off by default', () => {
	const o = catalog.options['autoMerge.allowDecisions'];
	assert.ok(o, 'in settings/options.json');
	assert.equal(o.group, 'Git and pull requests');
	assert.equal(o.type, 'boolean');
	assert.equal(o.title, 'Auto-merge PRs that carry agent decisions');
	assert.equal(o.scopeHint, 'project');
	assert.equal(dig(config, 'autoMerge.allowDecisions'), false);
});

test('the missing-criteria options are project settings in Tasks and Caps, off (block) by default', () => {
	const mode = catalog.options['tasks.missingCriteria'];
	assert.ok(mode, 'tasks.missingCriteria in settings/options.json');
	assert.equal(mode.group, 'Tasks');
	assert.equal(mode.type, 'string');
	assert.match(mode.title, /block, propose or assume/);
	assert.equal(mode.env, 'DF_MISSING_CRITERIA');
	assert.equal(dig(config, 'tasks.missingCriteria'), 'block');
	const label = catalog.options['tasks.confirmLabel'];
	assert.ok(label, 'tasks.confirmLabel in settings/options.json');
	assert.equal(label.group, 'Tasks');
	assert.equal(label.type, 'string');
	assert.equal(dig(config, 'tasks.confirmLabel'), 'factory-confirm');
	const cap = catalog.options['caps.maxAssumed'];
	assert.ok(cap, 'caps.maxAssumed in settings/options.json');
	assert.equal(cap.type, 'number');
	assert.equal(cap.env, 'DF_MAX_ASSUMED');
	assert.equal(dig(config, 'caps.maxAssumed'), 2);
	for (const o of [mode, label, cap]) {
		assert.ok(o.title);
		assert.equal(o.scopeHint, 'project');
	}
});

test('the partial-PR options are project settings in Tasks, off by default', () => {
	const on = catalog.options['blocked.publishPartial'];
	assert.ok(on, 'blocked.publishPartial in settings/options.json');
	assert.equal(on.type, 'boolean');
	assert.equal(dig(config, 'blocked.publishPartial'), false);
	const label = catalog.options['blocked.partialLabel'];
	assert.ok(label, 'blocked.partialLabel in settings/options.json');
	assert.equal(label.type, 'string');
	assert.equal(dig(config, 'blocked.partialLabel'), 'factory-wip');
	for (const o of [on, label]) {
		assert.equal(o.group, catalog.options['blocked.agentDecides'].group);
		assert.ok(o.title);
		assert.equal(o.scopeHint, 'project');
	}
});

test('plan.signOffLabel is a project string in Tasks, needs-signoff by default', () => {
	const o = catalog.options['plan.signOffLabel'];
	assert.ok(o, 'plan.signOffLabel in settings/options.json');
	assert.equal(o.group, 'Tasks');
	assert.equal(o.type, 'string');
	assert.equal(o.scopeHint, 'project');
	assert.ok(o.title);
	assert.equal(dig(config, 'plan.signOffLabel'), 'needs-signoff');
});

test('mobile.lane is a project setting in Mobile lane, hints by default', () => {
	const o = catalog.options['mobile.lane'];
	assert.ok(o, 'mobile.lane in settings/options.json');
	assert.equal(o.group, 'Mobile lane');
	assert.equal(o.type, 'string');
	assert.match(o.title, /hints or classify/);
	assert.equal(o.scopeHint, 'project');
	assert.equal(dig(config, 'mobile.lane'), 'hints');
});

test('coverage.lcovPath is a list, and an older string value is still shown for editing', () => {
	assert.equal(catalog.options['coverage.lcovPath'].type, 'list');
	assert.deepEqual(dig(config, 'coverage.lcovPath'), ['coverage/lcov.info']);
	assert.equal(editText({ id: 'coverage.lcovPath', type: 'list', value: 'coverage/lcov.info' }), 'coverage/lcov.info');
	assert.equal(editText({ id: 'coverage.lcovPath', type: 'list', value: ['a/lcov.info', 'b/*.info'] }), 'a/lcov.info, b/*.info');
});

test('report.publish and report.command are project strings in Review and QA', () => {
	for (const [key, title] of [
		['report.publish', 'Where the QA report is published'],
		['report.command', 'Report publish command'],
	]) {
		const o = catalog.options[key];
		assert.ok(o, `${key} in settings/options.json`);
		assert.equal(o.group, 'Review and QA');
		assert.equal(o.type, 'string');
		assert.equal(o.title, title);
		assert.equal(o.scopeHint, 'project');
	}
	assert.equal(dig(config, 'report.publish'), 'pr-comment');
	assert.equal(dig(config, 'report.command'), null);
	const env = catalog.options['report.commandEnv'];
	assert.equal(env?.type, 'list');
	assert.equal(env.group, 'Review and QA');
	assert.equal(env.scopeHint, 'project');
	assert.deepEqual(dig(config, 'report.commandEnv'), []);
});

test('scheduler.wake is a project boolean in Runtime, off by default, with the env DF_SCHEDULER_WAKE', () => {
	const o = catalog.options['scheduler.wake'];
	assert.ok(o, 'scheduler.wake in settings/options.json');
	assert.equal(o.group, 'Runtime');
	assert.equal(o.type, 'boolean');
	assert.ok(o.title);
	assert.equal(o.scopeHint, 'project');
	assert.equal(o.env, 'DF_SCHEDULER_WAKE');
	assert.equal(dig(config, 'scheduler.wake'), false);
});

test('the failing-check options: review.fixFailedChecks off and caps.maxCiFixRounds 2, both project settings', () => {
	const on = catalog.options['review.fixFailedChecks'];
	assert.ok(on, 'review.fixFailedChecks in settings/options.json');
	assert.equal(on.group, 'Review and QA');
	assert.equal(on.type, 'boolean');
	assert.equal(on.env, 'DF_FIX_FAILED_CHECKS');
	assert.equal(dig(config, 'review.fixFailedChecks'), false);
	const cap = catalog.options['caps.maxCiFixRounds'];
	assert.ok(cap, 'caps.maxCiFixRounds in settings/options.json');
	assert.equal(cap.group, 'Caps and budgets');
	assert.equal(cap.type, 'number');
	assert.equal(cap.env, 'DF_MAX_CI_FIX_ROUNDS');
	assert.equal(dig(config, 'caps.maxCiFixRounds'), 2);
	for (const o of [on, cap]) {
		assert.ok(o.title);
		assert.equal(o.scopeHint, 'project');
	}
});

test('tasks.stackOnAnyPr is a project boolean in Tasks, off by default, with the env DF_STACK_ON_ANY_PR', () => {
	const o = catalog.options['tasks.stackOnAnyPr'];
	assert.ok(o, 'tasks.stackOnAnyPr in settings/options.json');
	assert.equal(o.group, 'Tasks');
	assert.equal(o.type, 'boolean');
	assert.ok(o.title);
	assert.equal(o.scopeHint, 'project');
	assert.equal(o.env, 'DF_STACK_ON_ANY_PR');
	assert.equal(dig(config, 'tasks.stackOnAnyPr'), false);
});

test('the peer review options: review.peer.enabled off and review.peer.promptsFrom null, both project settings in Review and QA', () => {
	const on = catalog.options['review.peer.enabled'];
	const from = catalog.options['review.peer.promptsFrom'];
	assert.ok(on, 'review.peer.enabled in settings/options.json');
	assert.ok(from, 'review.peer.promptsFrom in settings/options.json');
	assert.equal(on.type, 'boolean');
	assert.equal(from.type, 'string');
	for (const o of [on, from]) {
		assert.equal(o.group, 'Review and QA');
		assert.ok(o.title);
		assert.equal(o.scopeHint, 'project');
	}
	assert.equal(dig(config, 'review.peer.enabled'), false);
	assert.equal(dig(config, 'review.peer.promptsFrom'), null);
});

test('scheduler.wakeWorkflows is a project list in Runtime, empty by default', () => {
	const o = catalog.options['scheduler.wakeWorkflows'];
	assert.ok(o, 'scheduler.wakeWorkflows in settings/options.json');
	assert.equal(o.group, 'Runtime');
	assert.equal(o.type, 'list');
	assert.ok(o.title);
	assert.equal(o.scopeHint, 'project');
	assert.deepEqual(dig(config, 'scheduler.wakeWorkflows'), []);
});
