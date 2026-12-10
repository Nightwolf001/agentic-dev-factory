#!/usr/bin/env node
// docs-check: checks a repository's agent docs against the project-architecture standard of the dev-factory plugin.
// This one file is copied into a repository's scripts/ so its CI runs without the plugin; keep it self-contained (Node only,
// no imports outside node:). The audit compares CHECKER_VERSION with the plugin's copy to find an old one.
//
// Run from anywhere inside the repository: `node scripts/docs-check.mjs` prints one line per violation and exits 1, or prints
// nothing and exits 0. The limits, the task-key prefixes and the exemptions come from agents-standard.json at the root.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const CHECKER_VERSION = 1;

export const DEFAULT_LIMITS = {
	root: { lines: 150, bytes: 16000, lineLength: 1200 },
	component: { lines: 200, bytes: 20000, lineLength: 1200 },
	feature: { lines: 300, bytes: 30000, lineLength: 0 },
};

const isAgents = (p) => p === 'AGENTS.md' || p.endsWith('/AGENTS.md');
const isFeatureDoc = (p) => /^docs\/agents\/.+\.md$/.test(p);
const dirOf = (p) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/') + 1) : '');
const layerOf = (p) => (p === 'AGENTS.md' ? 'root' : isAgents(p) ? 'component' : isFeatureDoc(p) ? 'feature' : null);
const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function lineList(content) {
	const lines = content.split(/\r?\n/);
	if (lines.length && lines[lines.length - 1] === '') lines.pop();
	return lines;
}

// A feature doc is named in an AGENTS.md by its path, or by its path without the leading docs/ (as the promoter accepts).
export const isIndexed = (p, indexText) => indexText.includes(p) || indexText.includes(p.replace(/^docs\//, ''));

export function limitsFor(marker = {}) {
	const out = {};
	for (const [layer, base] of Object.entries(DEFAULT_LIMITS)) out[layer] = { ...base, ...(marker?.limits?.[layer] ?? {}) };
	return out;
}

/**
 * @param {{path: string, content: string}[]} files every tracked file the check should see (non-markdown is ignored)
 * @param {object} marker agents-standard.json: { taskKeyPrefixes?: string[], limits?: {root|component|feature: {lines, bytes, lineLength}}, exempt?: string[] }
 * @returns {{rule: string, path: string, line?: number, detail: string}[]}
 */
export function checkDocs(files, marker = {}) {
	const limits = limitsFor(marker);
	const exempt = new Set(Array.isArray(marker?.exempt) ? marker.exempt : []);
	const prefixes = (Array.isArray(marker?.taskKeyPrefixes) ? marker.taskKeyPrefixes : []).filter((k) => /^[A-Za-z][A-Za-z0-9]*$/.test(k));
	const keyRe = prefixes.length ? new RegExp(`\\b(?:${prefixes.map(escape).join('|')})-\\d+\\b`, 'g') : null;
	const docs = files.filter((f) => layerOf(f.path)).sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
	const indexText = docs
		.filter((f) => isAgents(f.path))
		.map((f) => f.content)
		.join('\n');
	const out = [];
	for (const { path, content } of docs) {
		const layer = layerOf(path);
		const lines = lineList(content);
		if (keyRe)
			lines.forEach((text, i) => {
				for (const m of text.matchAll(keyRe))
					out.push({ rule: 'task-key', path, line: i + 1, detail: `task key ${m[0]}; describe the behaviour, keys belong in docs/plans/` });
			});
		if (!exempt.has(path)) {
			const lim = limits[layer];
			if (lim.lines && lines.length > lim.lines)
				out.push({ rule: 'lines', path, detail: `${lines.length} lines, over the ${layer} limit of ${lim.lines}` });
			const bytes = Buffer.byteLength(content, 'utf8');
			if (lim.bytes && bytes > lim.bytes) out.push({ rule: 'bytes', path, detail: `${bytes} bytes, over the ${layer} limit of ${lim.bytes}` });
			if (lim.lineLength) {
				const i = lines.findIndex((l) => l.length > lim.lineLength);
				if (i >= 0)
					out.push({ rule: 'line-length', path, line: i + 1, detail: `a line of ${lines[i].length} characters, over ${lim.lineLength}` });
			}
		}
		if (layer === 'feature' && !isIndexed(path, indexText))
			out.push({ rule: 'unindexed', path, detail: 'not named in any AGENTS.md, so no agent finds it' });
	}
	const paths = new Set(files.map((f) => f.path));
	for (const p of paths)
		if (/(^|\/)CLAUDE\.md$/.test(p) && paths.has(`${dirOf(p)}AGENTS.md`))
			out.push({ rule: 'claude-beside-agents', path: p, detail: 'a CLAUDE.md beside an AGENTS.md; keep one file, AGENTS.md' });
	return out;
}

export const formatViolation = (v) => `${v.path}${v.line ? `:${v.line}` : ''}: ${v.detail}`;

function main() {
	let root;
	try {
		root = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
	} catch {
		console.error('docs-check: not inside a git repository');
		process.exit(1);
	}
	const markerPath = join(root, 'agents-standard.json');
	let marker = {};
	if (existsSync(markerPath)) {
		try {
			marker = JSON.parse(readFileSync(markerPath, 'utf8'));
		} catch (e) {
			console.error(`docs-check: agents-standard.json is not valid JSON: ${e.message}`);
			process.exit(1);
		}
	}
	const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
		.split('\0')
		.filter((p) => /\.md$/i.test(p));
	const files = [];
	for (const p of tracked) {
		try {
			files.push({ path: p, content: readFileSync(join(root, p), 'utf8') });
		} catch (e) {
			if (e.code !== 'ENOENT') throw e; // deleted in the working tree, not yet staged
		}
	}
	const violations = checkDocs(files, marker);
	for (const v of violations) console.error(formatViolation(v));
	if (violations.length) {
		console.error(`\ndocs-check: ${violations.length} violation(s) of the agent-doc rules (see the root AGENTS.md).`);
		process.exitCode = 1;
	}
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
