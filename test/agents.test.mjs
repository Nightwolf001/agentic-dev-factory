import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';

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
		assert.match(rule, /git -C <worktree> push origin <branch>/, `${name}: a plain push of the ticket branch`);
		assert.doesNotMatch(rule, /--force|\s-f\b/, `${name}: never forced`);
	}
});
