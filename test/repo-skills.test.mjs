import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { listRepoSkills, skillInfo } from '../scripts/repo-skills.mjs';

test("setup lists the repository's own skills with their descriptions, by folder name when the front matter has none", () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'df-repo-skills-'));
	const add = (name, text) => {
		fs.mkdirSync(path.join(root, '.claude/skills', name), { recursive: true });
		if (text !== null) fs.writeFileSync(path.join(root, '.claude/skills', name, 'SKILL.md'), text);
	};
	assert.deepEqual(listRepoSkills(root), [], 'no skills folder');
	add('migrations', '---\nname: strapi-migrations\ndescription: "Use when a task adds or changes a database migration"\n---\nbody');
	add('design-parity', '# no front matter');
	add('empty', null);
	assert.deepEqual(listRepoSkills(root), [
		{ name: 'design-parity', description: '', path: '.claude/skills/design-parity/SKILL.md' },
		{
			name: 'strapi-migrations',
			description: 'Use when a task adds or changes a database migration',
			path: '.claude/skills/migrations/SKILL.md',
		},
	]);
	assert.deepEqual(skillInfo("---\ndescription: 'Quoted'\n---", 'x'), { name: 'x', description: 'Quoted' });
});
