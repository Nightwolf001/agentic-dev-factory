import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { readReference } from './reference.mjs';

const dir = new URL('../agents/', import.meta.url);
const agents = fs.readdirSync(dir).filter((f) => /^factory-.*\.md$/.test(f));

test('every factory agent is told that its shell starts outside the worktree and where its hand-off files go', () => {
	assert.ok(agents.length >= 6);
	for (const f of agents) {
		const text = fs.readFileSync(new URL(f, dir), 'utf8');
		if (f === 'factory-researcher.md') {
			// the researcher has no shell: it is told where its tools start and that it has no shell, not about `cd`
			assert.match(text, /tools start in the scheduler's directory, not the worktree/, `${f}: says where its tools start`);
			assert.match(text, /You have no shell/, `${f}: says it has no shell`);
		} else {
			assert.match(text, /shell starts in the scheduler's directory, not the worktree/, `${f}: says where the shell starts`);
			assert.match(text, /a `cd` does not carry from one call to the next/, `${f}: says cd does not persist`);
		}
		// the reviewer records through qa.mjs and writes no hand-off file of its own
		if (f !== 'factory-reviewer.md') assert.match(text, /`<worktree>\/(\.dev-factory|docs)\//, `${f}: names the absolute hand-off path`);
	}
});

// A pass that finds unpushed commits in a blocked task's worktree refuses to touch it (worktree.mjs add, exit 3), so a builder that
// blocks pushes its branch first; the guard lets a builder push its own ticket branch in any phase.
test('the builder pushes the ticket branch before it writes blocked.json', () => {
	const builder = fs.readFileSync(new URL('factory-builder.md', dir), 'utf8');
	const implement = fs.readFileSync(new URL('../skills/implement/SKILL.md', import.meta.url), 'utf8');
	for (const [name, text] of [
		['factory-builder.md', builder],
		['skills/implement/SKILL.md', implement],
	]) {
		const rule = text.split('\n').find((l) => /before (you )?(write|writing) `?\.dev-factory\/blocked\.json/i.test(l));
		assert.ok(rule, `${name}: says what to do before writing blocked.json`);
		assert.match(rule, /git -c core\.hooksPath=\/dev\/null push origin <branch>/, `${name}: a plain push of the ticket branch, hooks off`);
		assert.doesNotMatch(rule, /--force|\s-f\b/, `${name}: never forced`);
	}
});

test('ship writes the decisions section from run.json', () => {
	const ship = fs.readFileSync(new URL('../skills/ship/SKILL.md', import.meta.url), 'utf8');
	const para = ship.split('\n').find((l) => l.includes('Decisions made without a person')) ?? '';
	assert.match(para, /`decisions` in `?\.dev-factory\/run\.json`?/);
	assert.doesNotMatch(para, /If the prompt passed you a decision/);
});

test('the spec reviewer treats a decision as a criterion and one outside the ticket scope as High', () => {
	const reviewer = fs.readFileSync(new URL('factory-reviewer.md', dir), 'utf8');
	const skill = fs.readFileSync(new URL('../skills/review/SKILL.md', import.meta.url), 'utf8');
	for (const [name, text] of [
		['factory-reviewer.md', reviewer],
		['review/SKILL.md', skill],
	]) {
		assert.match(text, /decision[^\n]*criterion/i, name);
		assert.match(text, /decision[^\n]*outside[^\n]*scope[^\n]*High/i, name);
	}
});

test('ship names the exact decisions heading auto-merge looks for', () => {
	const ship = fs.readFileSync(new URL('../skills/ship/SKILL.md', import.meta.url), 'utf8');
	assert.match(ship, /`## Decisions made without a person`/);
});

test('the researcher knows the criteria purpose and the criteria.md format, and ship lists assumed criteria as decisions', () => {
	const researcher = fs.readFileSync(new URL('factory-researcher.md', dir), 'utf8');
	assert.match(researcher, /`purpose` is `criteria`/);
	assert.match(researcher, /<worktree>\/docs\/plans\/<KEY>\/criteria\.md/);
	assert.match(researcher, /ASSUMED:\n- /);
	assert.match(researcher, /QUESTIONS:\n- /);
	assert.match(researcher, /`- none`/);
	const ship = fs.readFileSync(new URL('../skills/ship/SKILL.md', import.meta.url), 'utf8');
	assert.match(ship, /Assumed criterion:[^\n]*Decisions made without a person|Decisions made without a person[^\n]*Assumed criterion:/);
	assert.match(ship, /tasks\.confirmLabel/);
});

// Every role can reach the telemetry tools; who may read inside a run is telemetry.allowedRoles (default ["debugger"]), enforced by
// the MCP guard, so listing the tools widens nothing until a person adds a role.
test('every factory agent lists the Sentry and Axiom tools, in the plugin and the project form', () => {
	const names = ['mcp__plugin_dev-factory_sentry', 'mcp__plugin_dev-factory_axiom', 'mcp__sentry', 'mcp__axiom'];
	for (const f of agents) {
		const text = fs.readFileSync(new URL(f, dir), 'utf8');
		const tools = (text.match(/^tools: (.*)$/m)?.[1] ?? '').split(',').map((t) => t.trim());
		for (const n of names) assert.ok(tools.includes(n), `${f}: lists ${n}`);
	}
});

test('the reviewer names the peer axis and its three stages, reads the stage prompt, and never records a skip', () => {
	const reviewer = fs.readFileSync(new URL('factory-reviewer.md', dir), 'utf8');
	const skill = fs.readFileSync(new URL('../skills/review/SKILL.md', import.meta.url), 'utf8');
	assert.match(reviewer, /^description:[^\n]*peer step[^\n]*find, verify and recheck/m);
	assert.match(reviewer, /Axis `peer`[^\n]*stage \(`find`, `verify` or `recheck`\)[^\n]*prompt file/);
	assert.match(reviewer, /review run --worktree <worktree> --head <sha> -- <program> <args>/);
	assert.match(reviewer, /the scheduler records the skip, you never do/);
	assert.match(skill, /Only the recheck stage records the axis/);
	assert.match(skill, /Only a confirmed Critical or High finding blocks/);
	assert.match(skill, /Only the scheduler skips the step/);
	for (const stage of ['find', 'verify', 'recheck'])
		assert.ok(fs.statSync(new URL(`../skills/review/peer/${stage}.md`, import.meta.url)).size > 200, stage);
});

test('the standards checklist rates a test that mocks the unit under test, or would pass with the change reverted, as High', () => {
	const reviewer = fs.readFileSync(new URL('factory-reviewer.md', dir), 'utf8');
	const skill = fs.readFileSync(new URL('../skills/review/SKILL.md', import.meta.url), 'utf8');
	const section = skill.split(/^## /m).find((s) => s.startsWith('Test quality (standards step)')) ?? '';
	assert.ok(section, 'skills/review/SKILL.md has a "Test quality (standards step)" section');
	assert.match(section, /mocks the unit under test[^\n]*High/);
	assert.match(section, /would pass with the change reverted[^\n]*High/);
	assert.match(section, /only checks that a mock was called/);
	assert.match(section, /skipped or focused test/);
	assert.match(section, /peer step/, 'a claim that needs a run belongs to the peer step');
	assert.match(reviewer, /Test quality \(standards step\)/, 'the reviewer is pointed at the checklist');
});

// review run may take nine minutes; the Bash tool's default limit is two, and a tool call killed at its limit leaves the run behind
test('the verify prompt and the reviewer give review run a 600000 ms tool timeout, and the reference says what a killed call leaves', () => {
	const verify = fs.readFileSync(new URL('../skills/review/peer/verify.md', import.meta.url), 'utf8');
	const reviewer = fs.readFileSync(new URL('factory-reviewer.md', dir), 'utf8');
	const reference = readReference();
	assert.match(verify, /timeout[^\n]*600000/);
	assert.match(reviewer, /review run[^\n]*600000/);
	assert.match(reference, /600000[^\n]*process group[^\n]*(left|keeps)/);
});

// The flasher holds the board and nothing else: it has no editor, runs on a model the Agent tool takes, and answers with a verdict.
test('the flasher agent edits nothing, runs on a model the Agent tool takes, and returns a verdict, never a raw stream', async () => {
	const { AGENT_MODELS, ROLES } = await import('../scripts/config.mjs');
	const text = fs.readFileSync(new URL('factory-flasher.md', dir), 'utf8');
	const front = text.match(/^---\n([\s\S]*?)\n---\n/)?.[1] ?? '';
	assert.match(front, /^name: factory-flasher$/m);
	const tools = (front.match(/^tools: (.*)$/m)?.[1] ?? '').split(',').map((t) => t.trim());
	for (const t of ['Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'Agent']) assert.ok(!tools.includes(t), `no ${t}`);
	assert.ok(tools.includes('Bash'));
	assert.ok(AGENT_MODELS.includes(front.match(/^model: (.*)$/m)?.[1]), 'model is one the Agent tool takes');
	assert.ok(ROLES.includes('flasher'));
	for (const v of ['pass', 'fail', 'timeout', 'infra_error']) assert.match(text, new RegExp(`\`${v}\``), v);
	assert.match(text, /never the raw serial stream|never a raw stream/);
	assert.match(text, /spends none of the task's fix budget/);
	// every model setting names it, so it is dispatched with the person's choice
	const config = JSON.parse(fs.readFileSync(new URL('../config.json', import.meta.url), 'utf8'));
	assert.ok(AGENT_MODELS.includes(config.models.flasher));
});

test('the debugger decodes panics and stored core dumps and stays read-only', () => {
	const debuggerText = fs.readFileSync(new URL('factory-debugger.md', dir), 'utf8');
	const skill = fs.readFileSync(new URL('../skills/diagnose/SKILL.md', import.meta.url), 'utf8');
	assert.match(debuggerText, /addr2line -pfiaC -e <dir>\/build\/<app>\.elf/);
	assert.match(debuggerText, /idf\.py coredump-info --core <file>/);
	assert.match(debuggerText, /never the chip's own flash/);
	assert.match(skill, /## Firmware crashes/);
	assert.match(skill, /never flash, open a monitor or a serial port/);
	const tools = (debuggerText.match(/^tools: (.*)$/m)?.[1] ?? '').split(',').map((t) => t.trim());
	for (const t of ['Edit', 'Write']) assert.ok(!tools.includes(t), `the debugger has no ${t}`);
});
