#!/usr/bin/env node
// The project-architecture standard against one repository (skills/project-architecture/SKILL.md).
//   architecture.mjs audit    [--root DIR] [--ref REF]   JSON {variant, marker, standardVersion, findings, ok}
//   architecture.mjs report   [--root DIR] [--ref REF]   the findings as a task description (markdown) for the adopt task
//   architecture.mjs status   [--root DIR]               one line for the doctor
//   architecture.mjs scaffold [--root DIR] [--key-prefix K,K] [--name N] [--test-command C] [--apply]
//       JSON {create: [paths]}: the files the standard needs that are missing; --apply writes them and never changes a file that exists
// --ref reads the tracked files at that commit (as the improve scan does with origin/<base>) instead of the working tree.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { audit, report, scaffold, statusLine } from './architecture-lib.mjs';

const git = (root, ...args) =>
	execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });

export function readRepo(root, ref = null) {
	if (ref) {
		const paths = git(root, 'ls-tree', '-r', '--name-only', ref).split('\n').filter(Boolean);
		const read = (p) => {
			try {
				return git(root, 'show', `${ref}:${p}`);
			} catch {
				return null;
			}
		};
		return { paths, read };
	}
	const paths = git(root, 'ls-files', '-z').split('\0').filter(Boolean);
	const read = (p) => {
		try {
			return fs.readFileSync(path.join(root, p), 'utf8');
		} catch {
			return null;
		}
	};
	return { paths, read };
}

function args(argv) {
	const a = { _: [] };
	for (let i = 0; i < argv.length; i++) {
		if (argv[i].startsWith('--')) {
			const k = argv[i].slice(2);
			a[k] = argv[i + 1] !== undefined && !argv[i + 1].startsWith('--') ? argv[++i] : true;
		} else a._.push(argv[i]);
	}
	return a;
}

export function main(argv) {
	const a = args(argv);
	const root = path.resolve(typeof a.root === 'string' ? a.root : process.cwd());
	const ref = typeof a.ref === 'string' ? a.ref : null;
	const cmd = a._[0];
	if (cmd === 'audit' || cmd === 'report' || cmd === 'status') {
		const { paths, read } = readRepo(root, cmd === 'status' ? null : ref);
		const result = audit(paths, read);
		if (cmd === 'audit') return JSON.stringify(result);
		if (cmd === 'report') return report(result).trimEnd();
		return statusLine(result);
	}
	if (cmd === 'scaffold') {
		const { paths } = readRepo(root);
		const keyPrefixes =
			typeof a['key-prefix'] === 'string'
				? a['key-prefix']
						.split(',')
						.map((s) => s.trim())
						.filter(Boolean)
				: [];
		const bad = keyPrefixes.find((k) => !/^[A-Za-z][A-Za-z0-9]*$/.test(k));
		if (bad) throw new Error(`--key-prefix ${bad}: a prefix is letters and digits, starting with a letter`);
		const plan = scaffold(paths, {
			keyPrefixes,
			...(typeof a.name === 'string' ? { name: a.name } : { name: path.basename(root) }),
			...(typeof a['test-command'] === 'string' ? { testCommand: a['test-command'] } : {}),
		});
		if (a.apply === true)
			for (const f of plan) {
				const dest = path.join(root, f.path);
				if (fs.existsSync(dest)) continue; // a file that appeared since the listing is a person's: never overwrite it
				fs.mkdirSync(path.dirname(dest), { recursive: true });
				fs.writeFileSync(dest, f.content, { flag: 'wx' });
			}
		return JSON.stringify({ create: plan.map((f) => f.path), applied: a.apply === true });
	}
	throw new Error('usage: architecture.mjs audit|report|status|scaffold [--root DIR] [--ref REF] [--key-prefix K,K] [--apply]');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	try {
		console.log(main(process.argv.slice(2)));
	} catch (e) {
		console.error(`architecture: ${String(e.stderr || e.message).trim()}`);
		process.exit(1);
	}
}
