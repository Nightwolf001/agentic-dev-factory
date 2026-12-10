import './isolate-state.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { STRIDE, TEMPLATE_DIR, checkPlan, copyTemplate, parseYaml, tableRows } from '../scripts/device-plan.mjs';

// The device plan of /dev-factory:plan --device: the template a plan starts from, the filled example a planner follows, and the
// cross-file checks a plan must pass before it is opened for a person's sign-off.
const ROOT = path.resolve(import.meta.dirname, '..');
const EXAMPLE = path.join(ROOT, 'examples/firmware/docs/device');
const SCRIPT = path.join(ROOT, 'scripts/device-plan.mjs');
const scratch = () => fs.mkdtempSync(path.join(os.tmpdir(), 'device-plan-'));
const yamlFiles = (dir) => fs.readdirSync(dir).filter((f) => f.endsWith('.yaml'));

// A copy of the example with one file changed, so each check is seen to fail on the one thing it is about.
function exampleWith(file, change) {
	const dir = path.join(scratch(), 'device');
	fs.cpSync(EXAMPLE, dir, { recursive: true });
	const p = path.join(dir, file);
	fs.writeFileSync(p, change(fs.readFileSync(p, 'utf8')));
	return checkPlan(dir).problems;
}
const hasProblem = (problems, re) =>
	assert.ok(
		problems.some((p) => re.test(p)),
		`expected ${re} in ${JSON.stringify(problems)}`,
	);

test('parseYaml reads the subset the plan files use', () => {
	const doc = parseYaml(
		[
			'# a comment',
			'board: main # trailing comment',
			'chip: esp32s3',
			'pins:',
			'  17:',
			'    function: UART1_TX',
			"    notes: 'it''s the link: main to display'",
			'  4:',
			'    function: "I2S # not a comment"',
			'list:',
			'  - id: A',
			'    tags: [one, "two, three", 3]',
			'  - plain',
			'  -',
			'    nested: true',
			'same_indent:',
			'- 1.5',
			'- null',
			'empty:',
		].join('\n'),
	);
	assert.deepEqual(doc, {
		board: 'main',
		chip: 'esp32s3',
		pins: { 17: { function: 'UART1_TX', notes: "it's the link: main to display" }, 4: { function: 'I2S # not a comment' } },
		list: [{ id: 'A', tags: ['one', 'two, three', 3] }, 'plain', { nested: true }],
		same_indent: [1.5, null],
		empty: null,
	});
	assert.equal(parseYaml('# only comments\n'), null);
	for (const [bad, why] of [
		['a: 1\na: 2', /duplicate key a/],
		['a:\n\tb: 1', /tabs/],
		['a: 1\n  b: 2', /unexpected indentation/],
		['text: |\n  more', /not supported/],
		['a: [1, [2]]', /nested flow/],
		['a: "open', /bad double-quoted/],
		['just words', /expected "key: value"/],
	])
		assert.throws(() => parseYaml(bad), why, bad);
});

test('tableRows reads the first table under a heading, without the backticks of code spans', () => {
	const md = '# T\n\n## Signals\n\n| Signal | GPIO |\n| --- | ---: |\n| `a` | 17 |\n| b | 4 |\n\ntext\n\n## Other\n\n| X |\n| - |\n| y |\n';
	assert.deepEqual(tableRows(md, 'Signals'), [
		{ Signal: 'a', GPIO: '17' },
		{ Signal: 'b', GPIO: '4' },
	]);
	assert.deepEqual(tableRows(md, 'Other'), [{ X: 'y' }]);
	assert.equal(tableRows(md, 'Missing'), null);
	assert.deepEqual(tableRows('no table'), []);
});

test('every YAML file of the template and the example parses, and the pinmux files are keyed by GPIO number', () => {
	for (const dir of [TEMPLATE_DIR, EXAMPLE]) {
		const files = yamlFiles(dir);
		assert.ok(files.includes('requirements.yaml') && files.includes('power_budget.yaml') && files.includes('pinmux.yaml'), dir);
		for (const f of files) assert.doesNotThrow(() => parseYaml(fs.readFileSync(path.join(dir, f), 'utf8')), `${dir}/${f}`);
		for (const f of files.filter((n) => n.startsWith('pinmux'))) {
			const doc = parseYaml(fs.readFileSync(path.join(dir, f), 'utf8'));
			assert.ok(doc.board && doc.chip && doc.module, `${f}: board, chip and module`);
			assert.ok(Object.keys(doc.pins).length > 0, `${f}: pins`);
			for (const gpio of Object.keys(doc.pins)) assert.match(gpio, /^\d+$/, `${f}: ${gpio} is a GPIO number`);
		}
	}
});

test('the template holds every file a plan needs, each left with FILL-IN for the planner', () => {
	const files = fs.readdirSync(TEMPLATE_DIR, { recursive: true }).map(String).sort();
	for (const f of [
		'README.md',
		'requirements.yaml',
		'architecture.md',
		'power_budget.yaml',
		'pinmux.yaml',
		'threat-model.md',
		path.join('adr', '0001-title-of-the-decision.md'),
		path.join('icd', 'interface-name.md'),
	])
		assert.ok(files.includes(f), f);
	const r = checkPlan(TEMPLATE_DIR);
	assert.equal(r.ok, false, 'an unfilled template is not a plan');
	hasProblem(r.problems, /requirements\.yaml: still holds FILL-IN/);
	// its structure is already what the check reads: no parse error, no missing file or section
	assert.ok(!r.problems.some((p) => /not valid YAML|missing|no "## |no ```mermaid|no "Interface:/.test(p)), r.problems.join('\n'));
});

test('the worked example passes the check, and its files agree with each other', () => {
	const r = checkPlan(EXAMPLE);
	assert.deepEqual(r.problems, []);
	assert.equal(r.ok, true);
	assert.deepEqual(r.summary.boards.sort(), ['display', 'main']);
	assert.deepEqual(r.summary.interfaces, ['IF-LINK']);
	assert.ok(r.summary.adrs >= 2 && r.summary.requirements >= 5 && r.summary.threats >= STRIDE.length);
	assert.ok(r.summary.batteryHours >= 10, 'the battery lasts the required 10 hours');
	// the screen link's six frame types are the ones the firmware example's QA case round-trips
	const icd = fs.readFileSync(path.join(EXAMPLE, 'icd/screen-link.md'), 'utf8');
	assert.equal(tableRows(icd, 'Messages').length, 6);
	assert.match(
		fs.readFileSync(path.join(ROOT, 'examples/firmware/.devfactory/qa/cases/FW-3/screen-link-frame-roundtrip.fw.md'), 'utf8'),
		/round trip ok for 6 frame types/,
	);
	// both ends of each link signal are pins of their board, with the opposite direction
	for (const signal of ['link_m2d', 'link_d2m']) {
		const rows = tableRows(icd, 'Signals').filter((r) => r.Signal === signal);
		assert.deepEqual(rows.map((r) => r.Direction).sort(), ['in', 'out'], signal);
	}
});

test('the check finds an ICD pin the pinmux does not have, or one with another signal or direction', () => {
	hasProblem(
		exampleWith('icd/screen-link.md', (t) => t.replace(/(\| link_m2d\s*\| main\s*\|\s*)17/, '$121')),
		/GPIO 21 is not in pinmux\.yaml/,
	);
	hasProblem(
		exampleWith('pinmux.display.yaml', (t) => t.replace('signal: link_m2d', 'signal: link_rx')),
		/signal link_m2d: pinmux\.display\.yaml names GPIO 16 link_rx/,
	);
	hasProblem(
		exampleWith('icd/screen-link.md', (t) => t.replace(/(\| link_d2m\s*\| main\s*\|\s*18\s*\|\s*)in /, '$1out')),
		/direction out, but pinmux\.yaml says in/,
	);
	hasProblem(
		exampleWith('icd/screen-link.md', (t) => t.replace(/(\| link_d2m\s*\| )display/, '$1lid')),
		/board lid has no pinmux/,
	);
	hasProblem(
		exampleWith('pinmux.yaml', (t) => t.replace('  13:\n', '  13x:\n')),
		/pin 13x is not a GPIO number/,
	);
	hasProblem(
		exampleWith('pinmux.yaml', (t) => t.replace('signal: amp_sd', 'signal: link_m2d')),
		/signal link_m2d is on GPIO 10 and GPIO 17/,
	);
});

test('the check finds a power budget that disagrees with the requirements or does not fit its supply', () => {
	hasProblem(
		exampleWith('power_budget.yaml', (t) => t.replace('requirement: REQ-AUD-001', 'requirement: REQ-AUD-404')),
		/microphone: requirement REQ-AUD-404 is not in requirements\.yaml/,
	);
	hasProblem(
		exampleWith('power_budget.yaml', (t) => t.replace('rail: 3v3_disp\n    typical_ma: 8', 'rail: 5v\n    typical_ma: 8')),
		/rail 5v is not listed/,
	);
	hasProblem(
		exampleWith('power_budget.yaml', (t) => t.replace('board: display', 'board: lid')),
		/board lid has no pinmux file/,
	);
	// the display rail feeds from 3v3, so its peaks count there too: 310 + 341.1 mA over 1000 less 20% only with a smaller regulator
	hasProblem(
		exampleWith('power_budget.yaml', (t) => t.replace('max_ma: 1000', 'max_ma: 800')),
		/rail 3v3: 651\.1 mA at peak is over 800 mA less 20% headroom/,
	);
	hasProblem(
		exampleWith('power_budget.yaml', (t) => t.replace('budget_ma: 2000', 'budget_ma: 1200')),
		/1101\.1 mA of peaks together is over/,
	);
	hasProblem(
		exampleWith('power_budget.yaml', (t) => t.replace('battery_mah: 2000', 'battery_mah: 1500')),
		/h on a charge .* is below battery_hours_min 10/,
	);
	hasProblem(
		exampleWith('power_budget.yaml', (t) => t.replace('peak_ma: 340', 'peak_ma: 34')),
		/main_mcu: peak_ma is below typical_ma/,
	);
	hasProblem(
		exampleWith('requirements.yaml', (t) => t.replace('verification: wokwi', 'verification: maybe')),
		/REQ-DSP-001: verification must be/,
	);
	hasProblem(
		exampleWith('requirements.yaml', (t) => t.replace('id: REQ-AUD-002', 'id: REQ-AUD-001')),
		/REQ-AUD-001 is listed twice/,
	);
});

test('the check finds a decision record, diagram or threat model that is incomplete', () => {
	hasProblem(
		exampleWith('adr/0002-cobs-framing-with-crc16.md', (t) => t.replace('## Considered Options', '## Options')),
		/0002-cobs-framing-with-crc16\.md: no "## Considered Options" section/,
	);
	hasProblem(
		exampleWith('adr/0001-two-controllers-linked-by-uart.md', (t) => t.replace('status: proposed', 'status: maybe')),
		/status must be/,
	);
	hasProblem(
		exampleWith('architecture.md', (t) => t.replace(/Container\(display,[^\n]*\n/, '').replace(/display/g, 'screen')),
		/does not show board display/,
	);
	hasProblem(
		exampleWith('architecture.md', (t) => t.replace('```mermaid', '```text')),
		/no ```mermaid diagram/,
	);
	hasProblem(
		exampleWith('threat-model.md', (t) => t.replace(/\| Repudiation(\s*)\|/, '| Tampering$1|')),
		/no threat of the Repudiation kind/,
	);
	hasProblem(
		exampleWith('threat-model.md', (t) => t.replace(/\| IF-LINK(\s*)\|/g, '| Screen cable$1|')),
		/interface IF-LINK has no threat listed/,
	);
	hasProblem(
		exampleWith('threat-model.md', (t) => t.replace('| medium: the log is local', '| unknown: the log is local')),
		/T-08: residual risk must start low, medium or high/,
	);
	hasProblem(
		exampleWith('README.md', (t) => `${t}\nFILL-IN later\n`),
		/README\.md: still holds FILL-IN placeholders/,
	);
});

test('copy writes the template into a folder and refuses one that already holds a plan', () => {
	const to = path.join(scratch(), 'docs/device');
	const copied = copyTemplate(to);
	assert.ok(copied.includes('requirements.yaml') && copied.includes(path.join('adr', '0001-title-of-the-decision.md')));
	for (const f of copied) assert.equal(fs.readFileSync(path.join(to, f), 'utf8'), fs.readFileSync(path.join(TEMPLATE_DIR, f), 'utf8'), f);
	fs.writeFileSync(path.join(to, 'requirements.yaml'), 'requirements: []\n');
	assert.throws(() => copyTemplate(to), /already holds .*requirements\.yaml/);
	assert.equal(fs.readFileSync(path.join(to, 'requirements.yaml'), 'utf8'), 'requirements: []\n', "a person's file is never overwritten");
});

test('the CLI prints the verdict as JSON and exits 0, 1 or 3', () => {
	const cli = (...args) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' });
	const ok = cli('check', '--dir', EXAMPLE);
	assert.equal(ok.status, 0, ok.stderr);
	assert.equal(JSON.parse(ok.stdout).ok, true);
	const unfilled = cli('check', '--dir', TEMPLATE_DIR);
	assert.equal(unfilled.status, 1);
	assert.equal(JSON.parse(unfilled.stdout).ok, false);
	const to = path.join(scratch(), 'plan');
	const copy = cli('copy', '--to', to);
	assert.equal(copy.status, 0, copy.stderr);
	assert.ok(JSON.parse(copy.stdout).copied.includes('threat-model.md'));
	assert.equal(cli('copy', '--to', to).status, 1, 'a second copy is refused');
	for (const bad of [[], ['check'], ['nope', '--dir', to], ['check', '--dir']]) assert.equal(cli(...bad).status, 3, bad.join(' '));
});
