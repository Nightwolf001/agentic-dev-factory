// The reference, for the tests that hold its text to the code. Not a test file (node --test only runs *.test.mjs).
// docs/reference.md is the index; each topic is a file of its own under docs/reference/, in the order the index links them.
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const INDEX = 'docs/reference.md';

// The topic files the index links, in its order: ['docs/reference/overview.md', ...]
export function referenceTopics() {
	const index = fs.readFileSync(path.join(ROOT, INDEX), 'utf8');
	return [...index.matchAll(/\]\((reference\/[\w-]+\.md)\)/g)].map((m) => `docs/${m[1]}`);
}

// One topic (`readReference('settings')`), or with no topic the index and every topic file joined, so an assertion about the
// text holds wherever the text lives.
export function readReference(topic) {
	if (topic) return fs.readFileSync(path.join(ROOT, `docs/reference/${topic}.md`), 'utf8');
	return [INDEX, ...referenceTopics()].map((f) => fs.readFileSync(path.join(ROOT, f), 'utf8')).join('\n');
}
