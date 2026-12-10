import './isolate-state.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { IDF_RELEASES, actualRelease, branchOf, doctorLines, parseIdfVersion, sameRelease, supportStatus } from '../scripts/idf-support.mjs';

const at = (iso) => new Date(`${iso}T12:00:00Z`);
const repoDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'df-idf-'));
const idf = (version, image) => ({ environment: { type: 'idf', idf: { version, ...(image ? { image } : {}) } } });
// a docker that answers nothing: a test that needs it to answer passes its own run
const refuse = () => {
	throw new Error('no docker in this test');
};

test('the table holds every branch from v4.4 to v6.0, each ending about 30 months after its release', () => {
	assert.deepEqual(Object.keys(IDF_RELEASES), ['4.4', '5.0', '5.1', '5.2', '5.3', '5.4', '5.5', '6.0']);
	for (const [branch, r] of Object.entries(IDF_RELEASES)) {
		const months = (new Date(r.end) - new Date(r.released)) / (30.44 * 86400000);
		assert.ok(months > 29 && months < 32, `${branch}: ${months.toFixed(1)} months`);
	}
});

test('versions are read the way verify reads them', () => {
	assert.equal(branchOf('v5.4.1'), '5.4');
	assert.equal(branchOf('6.0'), '6.0');
	assert.equal(parseIdfVersion('Executing action\nESP-IDF v5.4.1-dirty\n'), '5.4.1-dirty');
	assert.equal(parseIdfVersion('bash: idf.py: command not found'), null);
	assert.ok(sameRelease('v5.4.1', '5.4.1'));
	assert.ok(sameRelease('5.4.1', 'v5.4.1-dirty'));
	assert.ok(!sameRelease('v5.4', '5.4.1'), 'a pin of v5.4 is that release, not any 5.4.x');
	assert.ok(!sameRelease('v5.4.1', '5.4.10'));
});

test('a supported release is ok, one within 6 months of its end a warning, and one past it a FAIL that names a supported release', () => {
	const ok = supportStatus('v5.5.1', at('2026-12-10'));
	assert.equal(ok.level, 'ok');
	assert.match(ok.text, /ESP-IDF v5\.5 is supported by Espressif until 2028-01-21/);

	const near = supportStatus('v5.3.2', at('2026-12-10'));
	assert.equal(near.level, 'warn');
	assert.match(near.text, /leaves Espressif's support on 2027-01-25: move environment\.idf\.version to .* v6\.0\.x/);
	assert.equal(supportStatus('v5.3.2', at('2026-07-24')).level, 'ok', 'six months and a day before the end');
	assert.equal(supportStatus('v5.3.2', at('2026-07-25')).level, 'warn');

	const out = supportStatus('v5.2.3', at('2026-12-10'));
	assert.equal(out.level, 'fail');
	assert.match(out.text, /ESP-IDF v5\.2 \(environment\.idf\.version v5\.2\.3\) is out of support since 2026-09-11.*the newest v6\.0\.x/);
	assert.equal(supportStatus('v5.2.3', at('2026-09-11')).level, 'warn', 'the last day is still supported');
	assert.equal(supportStatus('v4.4', at('2026-12-10'), { lenient: true }).level, 'warn', 'before a pass it is a warning');
});

test('a branch the table does not hold is a warning, never reported as supported', () => {
	const r = supportStatus('v7.1', at('2026-12-10'));
	assert.equal(r.level, 'warn');
	assert.match(r.text, /ESP-IDF v7\.1 is not in the factory's table/);
});

test('the release comes from a live fw container first, then the image tag, then its version label', () => {
	const repo = repoDir();
	// no container record, the default image: its tag is the pin
	assert.deepEqual(actualRelease({ image: 'espressif/idf:v5.4.1', imagePresent: true, repo, run: refuse }), {
		release: '5.4.1',
		from: 'the tag of espressif/idf:v5.4.1',
	});
	// the image is not here: nothing to read
	assert.match(actualRelease({ image: 'espressif/idf:v5.4.1', imagePresent: false, repo, run: refuse }).problem, /not here/);
	// a mirror tagged by date: its label
	const calls = [];
	const label = (cmd, args) => {
		calls.push([cmd, ...args]);
		return '5.4.2\n';
	};
	assert.deepEqual(actualRelease({ image: 'mirror.example/idf:2026-11', imagePresent: true, repo, run: label }), {
		release: '5.4.2',
		from: 'the org.opencontainers.image.version label of mirror.example/idf:2026-11',
	});
	assert.equal(calls[0][0], 'docker');
	assert.deepEqual(calls[0].slice(1, 3), ['image', 'inspect']);
	// no label either: unknown, and no container is started to find out
	const none = actualRelease({ image: 'mirror.example/idf:2026-11', imagePresent: true, repo, run: () => '<no value>\n' });
	assert.match(none.problem, /cannot be read without starting it/);
	// a live container wins over the tag
	fs.mkdirSync(path.join(repo, '.dev-factory'));
	fs.writeFileSync(
		path.join(repo, '.dev-factory', 'env.json'),
		JSON.stringify({ type: 'idf', exec: 'docker compose -p df-x exec -T fw /opt/esp/entrypoint.sh' }),
	);
	const seen = [];
	const live = actualRelease({
		image: 'espressif/idf:v5.4.1',
		imagePresent: true,
		repo,
		run: (cmd, args) => {
			seen.push(args.join(' '));
			return 'ESP-IDF v5.4.0\n';
		},
	});
	assert.deepEqual(live, { release: '5.4.0', from: 'idf.py --version in the running fw container' });
	assert.match(seen[0], /exec -T fw \/opt\/esp\/entrypoint\.sh idf\.py --version/);
	// the container is down: back to the tag
	assert.equal(actualRelease({ image: 'espressif/idf:v5.4.1', imagePresent: true, repo, run: refuse }).release, '5.4.1');
});

test('doctor lines: a match is ok, a mismatch a FAIL with the fix, and another environment type prints nothing', () => {
	const repo = repoDir();
	const now = at('2026-12-10');
	const match = doctorLines({ config: idf('v6.0'), repo, imagePresent: true, now, run: refuse });
	assert.deepEqual(
		match.map((l) => l.level),
		['ok', 'ok'],
	);
	assert.match(match[1].text, /ESP-IDF v6\.0 \(the tag of espressif\/idf:v6\.0\) matches environment\.idf\.version v6\.0/);

	const mirror = doctorLines({ config: idf('v6.0', 'mirror.example/idf:v5.5.1'), repo, imagePresent: true, now, run: refuse });
	assert.equal(mirror[1].level, 'fail');
	assert.match(
		mirror[1].text,
		/ESP-IDF v5\.5\.1 \(the tag of mirror\.example\/idf:v5\.5\.1\) is not the v6\.0 environment\.idf\.version pins.*set environment\.idf\.image/,
	);

	const old = doctorLines({ config: idf('v5.1.4'), repo, imagePresent: false, now, run: refuse });
	assert.equal(old[0].level, 'fail');
	assert.equal(old[1].level, 'warn', 'without the image the release is not checked, and says so');

	assert.deepEqual(doctorLines({ config: { environment: { type: 'pio', pio: { image: 'x/pio:6.1.16' } } }, repo, now, run: refuse }), []);
	assert.deepEqual(doctorLines({ config: {}, repo, now, run: refuse }), []);
});
