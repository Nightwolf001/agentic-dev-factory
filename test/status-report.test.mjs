import './isolate-state.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { load, merge } from '../scripts/config.mjs';
import { statusReport, statusText } from '../scripts/status-report.mjs';

// The report a person reads. It is all script output, so none of it needs a model; what a section cannot read it says so about,
// and the rest of the report still prints.
const cfg = (over = {}) => merge(load(), over);
const compose = cfg({ environment: { type: 'compose' } });

const task = (key, over = {}) => ({
	key,
	title: `the work of ${key}`,
	state: 'ready',
	updated: new Date().toISOString(),
	labels: ['dev-factory'],
	type: 'task',
	blockedBy: [],
	...over,
});

// A source as frontier.mjs injects one: list() answers by the first state of the filter, and an unlabelled list from `untagged`.
const source = (byState = {}, extra = {}) => ({
	list: async ({ states, unlabelled } = {}) => (unlabelled ? byState.untagged ?? [] : byState[states?.[0]] ?? []),
	...extra,
});

const stubRun = (cmd, args = []) => {
	if (cmd === 'gh') return JSON.stringify([{ number: 7, title: 'APP-1 the work', headRefName: 'task/APP-1', isDraft: true, body: '' }]);
	if (cmd === 'docker') return 'df-app-APP-1  running(2)\nother-stack  running(1)\n';
	if (cmd === 'node' && args.some((a) => /boards\.mjs/.test(a))) return 'esp32s3-01  free\n';
	if (cmd === 'node' && args.some((a) => /wokwi-run\.mjs/.test(a))) return '12 of 50 minutes used in the last 30 days\n';
	return '';
};
const failingRun = (cmd, args = []) => {
	if (cmd === 'gh') throw new Error('gh: not logged in');
	if (cmd === 'docker') throw new Error('docker: daemon not running');
	return stubRun(cmd, args);
};

const claudeSettings = (doc) => {
	fs.writeFileSync(path.join(process.env.CLAUDE_CONFIG_DIR, 'settings.json'), JSON.stringify(doc));
};

test('every section prints, each with its own numbers', async () => {
	const text = statusText(
		await statusReport({
			config: compose,
			run: stubRun,
			source: source({ ready: [task('APP-1')], inProgress: [task('APP-2', { state: 'inProgress' })] }),
		}),
	);
	for (const heading of [/^Usage:/m, /^Frontier/m, /^Tasks in flight/m, /^Open PRs/m, /^Environments/m, /^Last tick/m])
		assert.match(text, heading, text);
	assert.match(text, /APP-1/, 'the ready task is named');
	assert.match(text, /APP-2/, 'the task in flight is named');
	assert.match(text, /df-app-APP-1/, 'only the factory stacks are listed');
	assert.doesNotMatch(text, /other-stack/, "another project's stack is not the factory's");
});

test('a section whose command fails prints as unavailable with its reason, and the others still print', async () => {
	const text = statusText(await statusReport({ config: compose, run: failingRun, source: source({ ready: [task('APP-1')] }) }));
	assert.match(text, /^Open PRs: unavailable \(.*not logged in.*\)/m, text);
	assert.match(text, /^Environments: unavailable \(.*daemon.*\)/m, text);
	assert.match(text, /^Frontier/m, 'a failure in one section does not stop the report');
	assert.match(text, /APP-1/);
});

test('a tracker the machine has no token for is unavailable, never an empty queue', async () => {
	const text = statusText(await statusReport({ config: cfg({ tasks: { source: 'notion' } }), run: stubRun, env: {} }));
	assert.match(text, /^Frontier: unavailable \(no Notion token/m, text);
	assert.match(text, /^Tasks in flight: unavailable \(no Notion token/m, 'an empty list would be a wrong answer, not an empty queue');
});

test('fast mode on in the user settings is reported with what it means', async () => {
	claudeSettings({ fastMode: true });
	const on = statusText(await statusReport({ config: compose, run: stubRun, source: source() }));
	assert.match(on, /^Fast mode: on in your Claude settings/m, on);
	assert.match(on, /credits/, 'the line says why it matters');
	assert.match(on, /scheduled passes/, 'and that the passes themselves are safe');

	claudeSettings({ fastMode: false });
	const off = statusText(await statusReport({ config: compose, run: stubRun, source: source() }));
	assert.doesNotMatch(off, /^Fast mode:/m, 'the usual case stays quiet');
});

test('a stray task older than the stall cap is flagged, and a blocked one carries its last comment', async () => {
	const old = new Date(Date.now() - 1000 * 60 * 60 * 4).toISOString();
	const text = statusText(
		await statusReport({
			config: compose,
			run: stubRun,
			source: source(
				{
					inProgress: [
						task('APP-3', { state: 'inProgress', updated: old }),
						task('APP-4', { state: 'inProgress', labels: ['dev-factory', 'factory-blocked'] }),
					],
				},
				{ comments: async () => [{ body: 'first' }, { body: 'needs a decision on the quote flow' }] },
			),
		}),
	);
	assert.match(text, /APP-3.*stray/, text);
	assert.match(text, /APP-4.*blocked/, text);
	assert.match(text, /needs a decision on the quote flow/, 'the newest comment of a blocked task is what a person needs');
});

test('the open-PR list is the factory’s own PRs; another person’s open PR is neither listed nor counted', async () => {
	const prs = [
		{ number: 7, title: 'APP-2 the work', headRefName: 'task/APP-2', baseRefName: 'main', isDraft: true, body: '' },
		{ number: 9, title: 'bump a dependency', headRefName: 'chore/bump', baseRefName: 'main', isDraft: false, body: '' },
	];
	const text = statusText(
		await statusReport({
			config: compose,
			run: (cmd, args) => (cmd === 'gh' ? JSON.stringify(prs) : stubRun(cmd, args)),
			source: source({ inProgress: [task('APP-2', { state: 'inProgress' })] }),
		}),
	);
	assert.match(text, /^1 of 3 /m, text);
	assert.match(text, /#7 .*APP-2/, 'the factory PR is listed');
	assert.doesNotMatch(text, /#9/, "a PR that carries no in-flight key is not the factory's");
	assert.match(text, /1 other open PR/, 'but the person is told it is there');
});

// The usage fields the old command spelled out by hand come from usage.mjs's own renderer, so the report and `dev-factory usage
// report` can never describe the same snapshot differently.
test('the usage section is the usage report itself, headroom and snapshot age included', async () => {
	const rep = await statusReport({ config: compose, run: stubRun, source: source() });
	assert.equal(statusText(rep).startsWith(rep.usage.text), true, 'it is included whole, not reformatted');
	assert.match(rep.usage.text, /^Usage: snapshot /m);
	assert.match(statusText(rep), /Scheduled passes only/, 'and the note about what is not counted stays');
});

test('ready tasks without the factory label get a line of their own with their keys, and no line when there are none', async () => {
	const untagged = [task('TASK-592', { labels: [] }), task('TASK-600', { labels: ['other'] })];
	const text = statusText(await statusReport({ config: compose, run: stubRun, source: source({ ready: [task('APP-1')], untagged }) }));
	assert.match(text, /^Ready, not tagged \(no pass picks these up\): TASK-592, TASK-600$/m, text);
	const none = statusText(await statusReport({ config: compose, run: stubRun, source: source({ ready: [task('APP-1')] }) }));
	assert.doesNotMatch(none, /not tagged/);
});

test('the untagged line says so when the source cannot answer', async () => {
	const src = source({}, { list: async ({ unlabelled } = {}) => (unlabelled ? Promise.reject(new Error('tracker down')) : []) });
	const text = statusText(await statusReport({ config: compose, run: stubRun, source: src }));
	assert.match(text, /^Ready, not tagged \(no pass picks these up\): unavailable \(.*tracker down.*\)$/m, text);
	const off = statusText(await statusReport({ config: cfg({ tasks: { source: 'notion' } }), run: stubRun, env: {} }));
	assert.match(off, /^Ready, not tagged \(no pass picks these up\): unavailable \(no Notion token/m, off);
});
