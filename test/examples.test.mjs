import './isolate-state.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { listCaseFiles, noBehaviourGlobsFor, uiGlobsFor } from '../bin/qa.mjs';
import { merge, validate } from '../scripts/config.mjs';
import { optionCatalog } from '../scripts/settings-lib.mjs';

// The example profiles under examples/: one repository per kind of stack, plus the machine layer. They are documentation a
// person copies, so each must be a configuration the factory accepts, and together they must show every option the settings
// page offers: a new setting cannot ship without an example, or a stated reason it has none.
const ROOT = path.resolve(import.meta.dirname, '..');
const EXAMPLES = path.join(ROOT, 'examples');
const defaults = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));
const STACKS = ['web', 'mobile', 'service', 'compose', 'monorepo', 'firmware', 'mixed-device'];
const readJson = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const project = (name) => readJson(path.join(EXAMPLES, name, '.devfactory/config.json'));
const machine = () => readJson(path.join(EXAMPLES, 'machine/config.json'));
const all = () => [...STACKS.map((s) => [s, project(s)]), ['machine', machine()]];
// a key the example writes down, null included: null is a value a person chooses (the repository's default branch, no command)
const isSet = (obj, dotted) => {
	let o = obj;
	for (const k of dotted.split('.')) {
		if (!o || typeof o !== 'object' || !Object.hasOwn(o, k)) return false;
		o = o[k];
	}
	return true;
};

// The "Not shown" list of examples/README.md: `- \`key\`: reason`, one per line.
function notShown() {
	const text = fs.readFileSync(path.join(EXAMPLES, 'README.md'), 'utf8');
	const start = text.indexOf('\n## Not shown\n');
	assert.ok(start >= 0, 'examples/README.md has a "Not shown" section');
	const next = text.indexOf('\n## ', start + 1);
	const section = text.slice(start, next < 0 ? undefined : next);
	return Object.fromEntries([...section.matchAll(/^-\s+`([\w.]+)`:\s*(.+)$/gm)].map((m) => [m[1], m[2].trim()]));
}

test('there is an example for every kind of stack, each with settings, QA profiles and cases', () => {
	for (const s of STACKS) {
		assert.ok(fs.existsSync(path.join(EXAMPLES, s, '.devfactory/config.json')), `${s}: config.json`);
		assert.ok(fs.existsSync(path.join(EXAMPLES, s, '.devfactory/qa.yaml')), `${s}: qa.yaml`);
	}
	assert.ok(fs.existsSync(path.join(EXAMPLES, 'machine/config.json')), 'the machine layer');
});

test('every example is a configuration config.mjs validate accepts', () => {
	for (const [name, data] of all()) assert.deepEqual(validate(merge(defaults, data), { env: {} }), [], name);
});

test('every example sets only real settings', () => {
	const options = Object.entries(optionCatalog().options);
	const maps = options.filter(([, o]) => o.type === 'map').map(([k]) => k);
	const keys = new Set(options.map(([k]) => k));
	const open = [...maps, 'mcp.servers', 'plugins.enabled'];
	const leaves = (obj, prefix = '') =>
		Object.entries(obj).flatMap(([k, v]) => {
			const key = prefix ? `${prefix}.${k}` : k;
			if (keys.has(key) || open.includes(key)) return [key];
			return v && typeof v === 'object' && !Array.isArray(v) ? leaves(v, key) : [key];
		});
	for (const [name, data] of all())
		for (const k of leaves(data)) assert.ok(keys.has(k) || open.includes(k), `${name} sets ${k}, which is not an option on the settings page`);
});

test('every example passes the QA profile reader and holds cases of the kinds its profiles walk', () => {
	const kindsFor = {
		web: ['ui'],
		mobile: ['ui'],
		service: ['api', 'worker'],
		compose: ['ui', 'api'],
		monorepo: ['ui', 'api'],
		firmware: ['fw'],
		'mixed-device': ['api', 'fw'],
	};
	for (const s of STACKS) {
		const root = path.join(EXAMPLES, s);
		const text = fs.readFileSync(path.join(root, '.devfactory/qa.yaml'), 'utf8');
		const profiles = [...text.matchAll(/^([a-z]+):\s*$/gm)].map((m) => m[1]);
		assert.ok(profiles.length > 0, `${s}: qa.yaml names a profile`);
		for (const p of profiles) {
			assert.ok(['web', 'mobile', 'service', 'firmware'].includes(p), `${s}: ${p} is a profile qa.mjs knows`);
			assert.ok(noBehaviourGlobsFor(root, p).length > 0, `${s}: ${p} has noBehaviourGlobs`);
			if (!['service', 'firmware'].includes(p)) assert.ok(uiGlobsFor(root, p).length > 0, `${s}: ${p} has uiGlobs`);
		}
		const keys = fs.readdirSync(path.join(root, '.devfactory/qa/cases'));
		assert.equal(keys.length, 1, `${s}: one task's cases`);
		const kinds = [...new Set(listCaseFiles(root, keys[0]).map((c) => c.kind))].sort();
		assert.deepEqual(kinds, [...kindsFor[s]].sort(), `${s}: the case files are of the kinds qa.mjs reads`);
	}
});

test('every option on the settings page is set in an example or listed as not shown, with a reason', () => {
	const examples = all().map(([, data]) => data);
	const skipped = notShown();
	const options = Object.keys(optionCatalog().options);
	const missing = options.filter((k) => !skipped[k] && !examples.some((e) => isSet(e, k)));
	assert.deepEqual(missing, [], `set these in an example under examples/, or list them under "Not shown" in examples/README.md`);
	// the list stays honest and small: real options, each with a reason, none of them also shown
	assert.ok(Object.keys(skipped).length <= 10, 'the not-shown list is for the few secrets-only or machine-only options');
	for (const [k, why] of Object.entries(skipped)) {
		assert.ok(options.includes(k), `${k} in the not-shown list is not an option`);
		assert.match(why, /^(machine-only|secrets-only)\b/, `${k}: the reason says machine-only or secrets-only`);
		assert.ok(!examples.some((e) => isSet(e, k)), `${k} is listed as not shown but an example sets it`);
	}
});
