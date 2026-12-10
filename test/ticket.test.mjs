import './isolate-state.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { lintTicket } from '../scripts/ticket-lib.mjs';

const full = `## Summary
Do the thing.

## Acceptance criteria
- Given a user with no devices, the list shows the empty state
- The empty state has a testID

## Out of scope
- Redesign of the list

## Testing decisions
- First red test: render the screen with an empty list
`;

test('a complete ticket passes lenient and strict lint', () => {
	assert.deepEqual(lintTicket(full), []);
	assert.deepEqual(lintTicket(full, { strict: true }), []);
});

test('missing acceptance criteria is the claim blocker', () => {
	assert.match(lintTicket('## Summary\nDo the thing.')[0], /needs acceptance criteria/);
	assert.match(lintTicket('## Acceptance criteria\n\n## Out of scope\n- x')[0], /needs acceptance criteria/);
});

test('jira style headings and bold labels are understood', () => {
	assert.deepEqual(lintTicket('h2. Acceptance Criteria\n* The toast shows in Italian\n'), []);
	assert.deepEqual(lintTicket('**Acceptance criteria**\n1. The toast shows in Italian\n'), []);
	assert.deepEqual(lintTicket('Acceptance criteria:\n- The toast shows in Italian\n'), []);
});

test('strict lint also wants scope limits and a testing decision', () => {
	const p = lintTicket('## Acceptance criteria\n- The toast shows in Italian\n', { strict: true });
	assert.equal(p.length, 2);
});

test('items after another heading do not count as criteria', () => {
	assert.equal(lintTicket('## Acceptance criteria\n## Notes\n- not a criterion here at all\n').length, 1);
});

const criteria = 'ASSUMED:\n- The list shows an empty state with a testID\n\nQUESTIONS:\n- Should the empty state link to setup?\n';
const bare = '## Summary\nShow something when the list is empty.\n';

test('a description without criteria passes with a criteria file that has ASSUMED items', async () => {
	const { criteriaFrom } = await import('../scripts/ticket-lib.mjs');
	assert.match(lintTicket(bare)[0], /needs acceptance criteria/);
	assert.deepEqual(lintTicket(bare, { criteria }), []);
	assert.equal(criteriaFrom(bare, { criteria }), 'file');
	assert.deepEqual(lintTicket(bare, { criteria: '## ASSUMED:\n- one thing to check\n\n## QUESTIONS:\n- none\n' }), []);
});

test('an empty ASSUMED section, or a criteria file missing a heading, does not', async () => {
	const { criteriaFrom } = await import('../scripts/ticket-lib.mjs');
	for (const c of [
		'ASSUMED:\n\nQUESTIONS:\n- what is empty?\n',
		'ASSUMED:\n- a thing that can be checked\n',
		'QUESTIONS:\n- none\n',
		'ASSUMED:\nprose that is no list item at all\nQUESTIONS:\n- none\n',
		'',
	]) {
		assert.match(lintTicket(bare, { criteria: c })[0] ?? '', /needs acceptance criteria/, JSON.stringify(c));
		assert.equal(criteriaFrom(bare, { criteria: c }), null);
	}
});

test('a description with its own criteria reports criteriaFrom description and ignores the file', async () => {
	const { criteriaFrom } = await import('../scripts/ticket-lib.mjs');
	assert.equal(criteriaFrom(full, { criteria }), 'description');
	assert.equal(criteriaFrom(full, { criteria: 'nonsense' }), 'description');
	assert.deepEqual(lintTicket(full, { criteria: 'nonsense' }), []);
});

test('strict checks still read the description when a criteria file is given', () => {
	const p = lintTicket('## Summary\nx\n', { strict: true, criteria });
	assert.equal(p.length, 2);
	assert.ok(p.every((x) => !/acceptance criteria/.test(x)));
});

test('without a criteria file the lint is unchanged', () => {
	for (const text of [full, '## Summary\nDo the thing.', '## Acceptance criteria\n\n## Out of scope\n- x', ''])
		for (const strict of [false, true]) assert.deepEqual(lintTicket(text, { strict, criteria: null }), lintTicket(text, { strict }));
});

test('parseCriteria reads the ASSUMED and QUESTIONS items, and a "none" question is no question', async () => {
	const { parseCriteria } = await import('../scripts/ticket-lib.mjs');
	assert.deepEqual(parseCriteria(criteria), {
		assumed: ['The list shows an empty state with a testID'],
		questions: ['Should the empty state link to setup?'],
		complete: true,
	});
	assert.deepEqual(parseCriteria('ASSUMED:\n- a\nQUESTIONS:\n- none\n'), { assumed: ['a'], questions: [], complete: true });
	assert.equal(parseCriteria('ASSUMED:\n- a\n').complete, false);
});

test('parseCriteria keeps at most MAX_ASSUMED items, each short enough to be a run.json decision', async () => {
	const { parseCriteria, MAX_ASSUMED_ITEMS, MAX_ASSUMED_TEXT } = await import('../scripts/ticket-lib.mjs');
	const { MAX_DECISION_TEXT } = await import('../scripts/run-context.mjs');
	const many = `ASSUMED:\n${Array.from({ length: 40 }, (_, i) => `- item ${i} ${'x'.repeat(900)}`).join('\n')}\nQUESTIONS:\n- none\n`;
	const c = parseCriteria(many);
	assert.equal(c.assumed.length, MAX_ASSUMED_ITEMS);
	assert.ok(c.truncated);
	for (const a of c.assumed) {
		assert.ok(a.length <= MAX_ASSUMED_TEXT);
		assert.ok(`Assumed criterion: ${a}`.length <= MAX_DECISION_TEXT);
		assert.ok(a.endsWith('…'));
	}
	assert.equal(parseCriteria('ASSUMED:\n- a\nQUESTIONS:\n- none\n').truncated, undefined);
});

test('qa.mjs ticket blocked-by reads dependencies from any tracker description as task keys', async () => {
	const { spawnSync } = await import('node:child_process');
	const fs = await import('node:fs');
	const os = await import('node:os');
	const path = await import('node:path');
	const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'df-ticket-')), 'd.md');
	fs.writeFileSync(file, '## Summary\nx\n\nBlocked by: #12, app-4, nonsense\n');
	const qa = new URL('../bin/qa.mjs', import.meta.url).pathname;
	const r = spawnSync('node', [qa, 'ticket', 'blocked-by', '--file', file], { encoding: 'utf8' });
	assert.equal(r.status, 0, r.stderr);
	assert.deepEqual(JSON.parse(r.stdout).blockedBy, ['GH-12', 'APP-4']);
});

test('a Remote-QA line asks for the deployed environment, with an optional account', async () => {
	const { parseRemoteQa } = await import('../scripts/ticket-lib.mjs');
	assert.deepEqual(parseRemoteQa('Summary\n\nRemote-QA: staging\n\nAcceptance criteria'), { env: 'staging', account: null });
	assert.deepEqual(parseRemoteQa('Remote-QA: staging (account: reviewer)'), { env: 'staging', account: 'reviewer' });
	assert.deepEqual(parseRemoteQa('- **Remote-QA:** `preprod`'), { env: 'preprod', account: null });
	assert.deepEqual(parseRemoteQa('remote qa: prod, account admin'), { env: 'prod', account: 'admin' });
	assert.equal(parseRemoteQa('We should run QA remotely sometime.'), null);
	assert.equal(parseRemoteQa('Remote-QA: staging; rm -rf /'), null, 'a line that does not look like names is no request');
	assert.equal(parseRemoteQa('Remote-QA: $(whoami)'), null);
	assert.equal(parseRemoteQa(''), null);
});

test('an Areas line names folders, docs/agents feature docs or new areas, never a file', async () => {
	const { parseAreas, lintTicket } = await import('../scripts/ticket-lib.mjs');
	assert.deepEqual(parseAreas('Summary\n\nAreas: clients/web-app/, `docs/agents/payments.md`, new:invoices\n'), [
		'clients/web-app/',
		'docs/agents/payments.md',
		'new:invoices',
	]);
	assert.deepEqual(parseAreas('- **Areas:** services/api/'), ['services/api/']);
	assert.deepEqual(parseAreas('Areas: none'), []);
	assert.deepEqual(parseAreas('no line here'), []);
	const body = (areas) => `Summary\n\n## Acceptance criteria\n- the list shows totals\n\nAreas: ${areas}\n`;
	assert.deepEqual(lintTicket(body('clients/web-app/, docs/agents/payments.md, new:invoices')), []);
	for (const bad of ['src/app.ts', 'clients/web-app', '../x/', '/abs/', 'docs/other.md'])
		assert.match(lintTicket(body(bad)).join(), /never a file/, bad);
});
