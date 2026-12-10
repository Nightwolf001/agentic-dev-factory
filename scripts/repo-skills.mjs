// Lists the repository's own skills (.claude/skills/<name>/SKILL.md) with their descriptions, so setup can propose which
// phase each one belongs to (repoSkills.<phase>) instead of a person typing names into a settings file.
//   repo-skills.mjs list [--root DIR]   {"skills": [{"name","description","path"}]}
import fs from 'node:fs';
import path from 'node:path';
import { isMain } from './is-main.mjs';

// name and description from a SKILL.md front matter; a folder without one, or without a description, is still listed by name
export function skillInfo(text, folder) {
	const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1] ?? '';
	const field = (k) => {
		const m = new RegExp(`^${k}:\\s*(.*)$`, 'm').exec(fm);
		return m ? m[1].trim().replace(/^(['"])(.*)\1$/, '$2') : '';
	};
	return { name: field('name') || folder, description: field('description') };
}

export function listRepoSkills(root) {
	const dir = path.join(root, '.claude', 'skills');
	if (!fs.existsSync(dir)) return [];
	return fs
		.readdirSync(dir, { withFileTypes: true })
		.filter((d) => d.isDirectory() && fs.existsSync(path.join(dir, d.name, 'SKILL.md')))
		.map((d) => ({
			...skillInfo(fs.readFileSync(path.join(dir, d.name, 'SKILL.md'), 'utf8'), d.name),
			path: `.claude/skills/${d.name}/SKILL.md`,
		}))
		.sort((a, b) => a.name.localeCompare(b.name));
}

if (isMain(import.meta.url)) {
	const argv = process.argv.slice(2);
	if (argv[0] !== 'list') {
		console.error('usage: repo-skills.mjs list [--root DIR]');
		process.exit(3);
	}
	const i = argv.indexOf('--root');
	console.log(JSON.stringify({ skills: listRepoSkills(i === -1 ? process.cwd() : argv[i + 1]) }, null, 2));
}
