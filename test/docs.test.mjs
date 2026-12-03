import './isolate-state.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { COMMANDS } from '../scripts/cli.mjs';
import { anchors } from './patterns.mjs';
import { readReference, referenceTopics } from './reference.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
// Design and plan documents describe commands before they exist, so they are not held to the real command list.
const docs = () =>
	execFileSync('git', ['-C', ROOT, 'ls-files', '-z', '*.md'], { encoding: 'utf8' })
		.split('\0')
		.filter(Boolean)
		.filter((f) => f !== 'docs/fork-improvements-to-port.md' && !f.startsWith('docs/superpowers/') && fs.existsSync(path.join(ROOT, f)));
const text = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
// markdown without fenced code, so a shell example is not read as prose
const noFences = (t) => t.replace(/^```[\s\S]*?^```/gm, '');

test('every `dev-factory <x>` command the documentation shows is a real subcommand', () => {
	const known = new Set([...Object.keys(COMMANDS), 'path']);
	const bad = [];
	for (const f of docs()) {
		// a command is shown in code: in backticks or in a fenced block. "the dev-factory flow" in a sentence is the product's name.
		const code = [...text(f).matchAll(/`([^`\n]*)`/g)].map((m) => m[1]).concat(text(f).match(/^```[\s\S]*?^```/gm) ?? []);
		// `dev-factory fix` is the phrase of a fix comment (tasks.fixComment), and an error message quotes the product's name
		for (const span of code)
			for (const m of span.matchAll(/(?<![\w/.-])dev-factory ([a-z][a-z-]*)\b(?!\.json|\.config|\.qa)/g))
				if (!known.has(m[1]) && !['fix', 'plugin'].includes(m[1])) bad.push(`${f}: dev-factory ${m[1]}`);
	}
	assert.deepEqual(bad, []);
	for (const c of ['doctor', 'install', 'update', 'import-env', 'tick', 'scheduler', 'cleanup', 'qa', 'config']) assert.ok(known.has(c), c);
});

test('the commands the README and the reference present in code blocks run a real subcommand', () => {
	const known = new Set([...Object.keys(COMMANDS), 'path']);
	const readme = text('README.md') + '\n' + readReference();
	const bad = [];
	for (const block of readme.match(/^```(?:bash|sh|shell|zsh|console)?[ \t]*\n[\s\S]*?^```[ \t]*$/gm) ?? [])
		for (const line of block.split('\n')) {
			const m = /^\s*(?:\$ )?dev-factory ([a-z][a-z-]*)/.exec(line);
			if (m && !known.has(m[1])) bad.push(line.trim());
		}
	assert.deepEqual(bad, []);
});

test('relative links and anchors in the documentation resolve', () => {
	const bad = [];
	for (const f of docs()) {
		const t = noFences(text(f)).replace(/`[^`\n]*`/g, ''); // a link inside code is an example, not a link
		const own = anchors(t);
		for (const m of t.matchAll(/\[[^\]]*\]\(([^)\s]+)\)/g)) {
			const href = m[1];
			if (/^[a-z][a-z0-9+.-]*:/i.test(href)) continue; // https:, mailto:
			const [file, anchor] = href.split('#');
			let target = f;
			if (file) {
				target = path.normalize(path.join(path.dirname(f), file));
				if (!fs.existsSync(path.join(ROOT, target))) {
					bad.push(`${f}: ${href} (no such file)`);
					continue;
				}
			}
			if (anchor && target.endsWith('.md')) {
				const set = target === f ? own : anchors(noFences(text(target)));
				if (!set.has(anchor.toLowerCase())) bad.push(`${f}: ${href} (no such heading)`);
			}
		}
	}
	assert.deepEqual(bad, []);
});

test('the contributor guide keeps the sections a new contributor needs, and its commands are the real checks', () => {
	const t = text('CONTRIBUTING.md');
	for (const h of ['## The loop', '## The checks', '## Rules that are easy to break', '## Versions']) assert.ok(t.includes(h), h);
	for (const cmd of ['node --test test/*.test.mjs', 'prettier@3.2.5 --check', 'bash scripts/lint-vocabulary.sh', 'claude plugin validate .'])
		assert.ok(t.includes(cmd), cmd);
	assert.match(t, /AGENTS\.md/);
	assert.match(text('AGENTS.md'), /npx prettier@3\.2\.5 --check/);
});

test('the README stays short and points at the reference for the details', () => {
	const t = text('README.md');
	assert.ok(t.split('\n').length <= 150, 'the README is a quick start, the details go in docs/reference.md');
	assert.match(t, /\(docs\/reference\.md\)/);
	assert.match(t, /claude plugin install dev-factory@dev-factory --scope user/);
});

test('the README names every script a command or skill tells an agent to run, and every one exists', () => {
	const missing = [];
	for (const f of docs().filter((d) => /^(commands|skills|agents)\//.test(d))) {
		for (const m of text(f).matchAll(/\$\{CLAUDE_PLUGIN_ROOT\}\/((?:scripts|bin)\/[\w.-]+)/g))
			if (!fs.existsSync(path.join(ROOT, m[1]))) missing.push(`${f}: ${m[1]}`);
	}
	assert.deepEqual(missing, []);
});

test('the reference lists the models and efforts config.mjs accepts', async () => {
	const { AGENT_MODELS, EFFORTS, SESSION_ALIASES, LONG_CONTEXT_ALIASES } = await import('../scripts/config.mjs');
	const ref = readReference('settings');
	const line = (label) => ref.split('\n').find((l) => l.includes(label)) ?? '';
	// the list is the line's first sentence; the rest explains it
	const listed = (l) => [...l.split('. ')[0].matchAll(/`([^`]+)`/g)].map((m) => m[1]);
	assert.deepEqual(listed(line('Agent models:')), AGENT_MODELS);
	assert.deepEqual(listed(line('Session models:')), [...SESSION_ALIASES, ...LONG_CONTEXT_ALIASES.map((a) => `${a}[1m]`)]);
	assert.deepEqual(listed(line('Effort levels:')), EFFORTS);
});

test('reference.md says where usage.json lives and to turn usage off for cloud and API-key runs', () => {
	const ref = readReference('settings');
	assert.match(ref, /`usage\.json` lives in the machine folder/);
	assert.match(ref, /API key or in a cloud environment[^\n]*no rate limits[^\n]*`usage\.enabled: false`/);
	assert.match(ref, /errs low/);
	assert.doesNotMatch(ref, /it errs high/);
});

// An agent loads the one topic it needs, so the reference is an index plus a file per topic: every topic file is linked from the
// index with a one-line summary, and each points back to it.
test('docs/reference.md is the index of docs/reference/, and every topic file is linked from it', () => {
	const linked = referenceTopics();
	const files = fs
		.readdirSync(path.join(ROOT, 'docs/reference'))
		.filter((f) => f.endsWith('.md'))
		.map((f) => `docs/reference/${f}`);
	assert.deepEqual([...linked].sort(), files.sort());
	assert.ok(linked.length >= 10, 'one file per topic');
	for (const f of files) assert.match(text(f), /^# dev-factory reference: .+\n\nPart of the \[dev-factory reference\]\(\.\.\/reference\.md\)\./, f);
	assert.ok(text('docs/reference.md').split('\n').length <= 60, 'the index stays an index');
});
