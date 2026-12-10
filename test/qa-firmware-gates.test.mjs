import './isolate-state.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { listEvidence, summaryText } from '../scripts/evidence-lib.mjs';
import { load, merge, validate } from '../scripts/config.mjs';
import { evaluate } from '../scripts/guard-lib.mjs';
import { plan } from '../scripts/wokwi-run.mjs';
import {
	HEAP_MARKER,
	QaError,
	crashBlock,
	done,
	fwCaseLines,
	fwCaseProject,
	heapReading,
	judgeSize,
	parseSizeDiff,
	qaFirmwareProjects,
	record,
	serialVerdict,
	sizeBudgetSet,
	start,
	verify,
} from '../bin/qa.mjs';

const g = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8' }).trim();
const refused = (fn, re) => assert.throws(fn, (e) => e instanceof QaError && re.test(e.message), `expected ${re}`);

// ---- fixtures: what esp-idf-size prints for a build compared with its base ----
// --format raw: the memory map dictionary, memory_types with used and used_diff, sections with size_diff
const RAW = JSON.stringify({
	version: '1.1',
	target: 'esp32s3',
	target_diff: 'esp32s3',
	image_size: 301234,
	image_size_diff: 1500,
	project_path: '/project/firmware',
	project_path_diff: '/project/.dev-factory/fw/base-src/firmware',
	memory_types: {
		'Flash Code': { size: 3342304, size_diff: 0, used: 180666, used_diff: 1200, sections: { '.flash.text': { size: 180666, size_diff: 1200 } } },
		'Flash Data': { size: 4194272, size_diff: 0, used: 48224, used_diff: 300, sections: { '.flash.rodata': { size: 48224, size_diff: 300 } } },
		DIRAM: {
			size: 341760,
			size_diff: 0,
			used: 70000,
			used_diff: 900,
			sections: {
				'.dram0.bss': { size: 12000, size_diff: 200 },
				'.dram0.data': { size: 9000, size_diff: 100 },
				'.iram0.text': { size: 49000, size_diff: 600 },
			},
		},
		'RTC FAST': { size: 8192, size_diff: 0, used: 100, used_diff: 50, sections: {} },
	},
});
// --format json2, when it carries a difference per memory type
const JSON2 = JSON.stringify({
	version: '1.2',
	total_size: 179712,
	layout: [
		{ name: 'Flash Code', total: 3342304, used: 80666, used_diff: -64, free: 3261638, parts: { '.text': { size: 80666, size_diff: -64 } } },
		{ name: 'IRAM', total: 131072, used: 51835, used_diff: 2048, free: 79237, parts: { '.text': { size: 50807, size_diff: 2048 } } },
		{ name: 'Flash Data', total: 4194272, used: 38224, used_diff: 0, free: 4156048, parts: { '.rodata': { size: 37968, size_diff: 0 } } },
		{ name: 'DRAM', total: 180736, used: 11236, used_diff: 512, free: 169500, parts: { '.data': { size: 8988, size_diff: 512 } } },
	],
});
const JSON2_NO_DIFF = JSON.stringify({ version: '1.2', layout: [{ name: 'DRAM', total: 180736, used: 11236, free: 169500, parts: {} }] });
// --format text (the default): rich's table, the signed difference after the size in each cell
const TEXT = `Project path: /project/firmware
Reference project path: /project/.dev-factory/fw/base-src/firmware
Difference is counted as CURRENT - REFERENCE
                               Memory Type Usage Summary
┏━━━━━━━━━━━━━━━━━━━━━━━┳━━━━━━━━━━━━━━━━━━━┳━━━━━━━━━━━━━━┳━━━━━━━━━━━━━━━━━━┳━━━━━━━━━━━━━━━━━┓
┃ Memory Type/Section   ┃ Used [bytes]      ┃ Used [%]     ┃ Remain [bytes]   ┃ Total [bytes]   ┃
┡━━━━━━━━━━━━━━━━━━━━━━━╇━━━━━━━━━━━━━━━━━━━╇━━━━━━━━━━━━━━╇━━━━━━━━━━━━━━━━━━╇━━━━━━━━━━━━━━━━━┩
│ Flash Code            │  80666   +4000    │ 2.41  +0.12  │ 3261638   -4000  │ 3342304       0 │
│    .text              │  80666   +4000    │ 2.41  +0.12  │                  │                 │
│ IRAM                  │  51835      0     │ 39.55     0  │   79237       0  │  131072       0 │
│    .text              │  50807      0     │ 38.76     0  │                  │                 │
│ Flash Data            │  38224    -100    │ 0.91  -0.01  │ 4156048    +100  │ 4194272       0 │
│ DRAM                  │  11236    +700    │ 6.22  +0.39  │  169500    -700  │  180736       0 │
│    .data              │   8988    +700    │ 4.97  +0.39  │                  │                 │
└───────────────────────┴───────────────────┴──────────────┴──────────────────┴─────────────────┘
Total image size: 179712 bytes (.bin may be padded larger)
`;
const TEXT_NO_DIFF = `┃ Memory Type/Section ┃ Used [bytes] ┃ Used [%] ┃ Remain [bytes] ┃ Total [bytes] ┃
│ DRAM                │        11236 │     6.22 │         169500 │        180736 │
`;

const BOOT = 'rst:0x1 (POWERON_RESET),boot:0x8 (SPI_FAST_FLASH_BOOT)\nI (31) boot: ESP-IDF v5.4.1 2nd stage bootloader\n';
const GOOD = `${BOOT}I (320) app: ready\n`;
const PANIC_RAW = `${GOOD}Guru Meditation Error: Core  0 panic'ed (LoadProhibited). Exception was unhandled.

Core  0 register dump:
PC      : 0x400d1234  PS      : 0x00060030  A0      : 0x800d5678  A1      : 0x3ffb1230
EXCVADDR: 0x00000000  LBEG    : 0x4000c2e0  LEND    : 0x4000c2f6  LCOUNT  : 0xffffffff

Backtrace: 0x400d1234:0x3ffb1230 0x400d5678:0x3ffb1250

ELF file SHA256: 0123456789abcdef

Rebooting...
`;
const PANIC_DECODED = `${GOOD}Guru Meditation Error: Core  0 panic'ed (LoadProhibited). Exception was unhandled.
Backtrace: 0x400d1234:0x3ffb1230 0x400d5678:0x3ffb1250
--- 0x400d1234: link_read at /project/firmware/main/link.c:88
--- 0x400d5678: app_main at /project/firmware/main/app_main.c:31

ELF file SHA256: 0123456789abcdef
`;
const DECODED = '0x400d1234: link_read at /project/firmware/main/link.c:88\n0x400d5678: app_main at /project/firmware/main/app_main.c:31\n';
const COREDUMP = `===============================================================
==================== ESP32 CORE DUMP START ====================

Crashed task handle: 0x3ffb5d34, name: 'main', GDB name: 'process 1073438004'
Crashed task is not in the interrupted state

================== CURRENT THREAD REGISTERS ===================
exccause       0x1c (LoadProhibitedCause)
pc             0x400d1234          0x400d1234 <link_read+20>

==================== CURRENT THREAD STACK =====================
#0  0x400d1234 in link_read () at /project/firmware/main/link.c:88
#1  0x400d5678 in app_main () at /project/firmware/main/app_main.c:31
===================== ESP32 CORE DUMP END =====================
`;

const FW_CASE = `# The link comes up after boot

Run pytest-embedded in fw on qemu, esp32s3.

## Expect

-   \`app: ready\`
`;

// A ticket branch whose diff changes `changed`, with one fw case for FW-2.
function fwRepo(changed = { 'firmware/main/app.c': 'int x;\n' }, caseText = FW_CASE) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'df-qa-gates-'));
	g(root, 'init', '-q', '-b', 'develop');
	g(root, 'config', 'user.email', 't@example.com');
	g(root, 'config', 'user.name', 't');
	fs.writeFileSync(path.join(root, '.gitignore'), '.dev-factory/\n');
	fs.writeFileSync(path.join(root, 'README.md'), '# device\n');
	g(root, 'add', '-A');
	g(root, 'commit', '-qm', 'base');
	g(root, 'update-ref', 'refs/remotes/origin/develop', 'HEAD');
	g(root, 'checkout', '-qb', 'task/FW-2-x');
	for (const [f, text] of Object.entries(changed)) {
		fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
		fs.writeFileSync(path.join(root, f), text);
	}
	const dir = path.join(root, '.factory/qa/cases/FW-2');
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(path.join(dir, 'link.fw.md'), caseText);
	g(root, 'add', '-A');
	g(root, 'commit', '-qm', 'change');
	return root;
}
const out = (root, name, text) => {
	const f = path.join(`${root}-out`, name);
	fs.mkdirSync(path.dirname(f), { recursive: true });
	fs.writeFileSync(f, text);
	return f;
};
const base = { base: 'origin/develop' };
const rec = (root, run, extra) =>
	record({ root, run, caseSlug: 'link.fw', status: 'pass', assertion: 'the link came up after boot', ...base, ...extra });
const manifest = (root, run) => JSON.parse(fs.readFileSync(path.join(root, '.dev-factory/qa', `run-${run}.json`), 'utf8'));

// ---- size ----

test('size reports: raw, json2 and the text table are read, and each region is summed from its memory types', () => {
	const raw = parseSizeDiff(RAW);
	assert.equal(raw.format, 'raw');
	// flash: Flash Code and Flash Data; DIRAM split by section, iram0 to iram, the rest to dram; RTC FAST counts to none
	assert.deepEqual(judgeSize(raw).deltas, { flash: 1500, dram: 300, iram: 600 });

	const j2 = parseSizeDiff(JSON2);
	assert.equal(j2.format, 'json2');
	assert.deepEqual(judgeSize(j2).deltas, { flash: -64, dram: 512, iram: 2048 });

	const text = parseSizeDiff(TEXT);
	assert.equal(text.format, 'text');
	assert.deepEqual(judgeSize(text).deltas, { flash: 3900, dram: 700, iram: 0 });
	assert.deepEqual(
		text.types.map((t) => [t.name, t.used, t.diff]),
		[
			['Flash Code', 80666, 4000],
			['IRAM', 51835, 0],
			['Flash Data', 38224, -100],
			['DRAM', 11236, 700],
		],
	);
	// a DIRAM row without its sections counts to both RAM regions
	const bare = { types: [{ name: 'DIRAM', used: 1, diff: 64, sections: [] }] };
	assert.deepEqual(judgeSize(bare).deltas, { flash: null, dram: 64, iram: 64 });
});

test('a report that compares with nothing, or is not a size report, is refused', () => {
	refused(() => parseSizeDiff(TEXT_NO_DIFF), /no difference column.*--diff/);
	refused(() => parseSizeDiff(JSON2_NO_DIFF), /json2 report carries no difference/);
	refused(() => parseSizeDiff(JSON.stringify({ ...JSON.parse(RAW), project_path_diff: '' })), /compares the build with nothing/);
	refused(() => parseSizeDiff('{ "x": 1 }'), /neither esp-idf-size raw/);
	refused(() => parseSizeDiff('{ broken'), /not valid JSON/);
	refused(() => parseSizeDiff('Project build complete.\n'), /neither esp-idf-size JSON nor its table/);
});

test('each region is judged against its own budget: within, over, unset, and a budgeted region the report lacks', () => {
	const raw = parseSizeDiff(RAW); // flash +1500, dram +300, iram +600
	assert.equal(judgeSize(raw, { flashBytes: 1500, dramBytes: 300, iramBytes: 600 }).ok, true, 'equal to the budget is within it');
	for (const [k, region, delta] of [
		['flashBytes', 'flash', 1500],
		['dramBytes', 'dram', 300],
		['iramBytes', 'iram', 600],
	]) {
		const v = judgeSize(raw, { flashBytes: null, dramBytes: null, iramBytes: null, [k]: delta - 1 });
		assert.equal(v.ok, false, region);
		assert.deepEqual(v.over, [{ region, delta, budget: delta - 1 }]);
		assert.match(v.reasons[0], new RegExp(`${region} grew by ${delta} bytes, over qa\\.firmware\\.sizeBudget\\.${k} ${delta - 1}`));
	}
	assert.equal(judgeSize(raw, {}).ok, true, 'no budget, no limit');
	// a shrinking region is always within budget, even a budget of 0
	assert.equal(judgeSize(parseSizeDiff(JSON2), { flashBytes: 0 }).ok, true);
	const noIram = { types: [{ name: 'DRAM', used: 1, diff: 10, sections: [] }] };
	const v = judgeSize(noIram, { iramBytes: 100 });
	assert.equal(v.ok, false);
	assert.match(v.reasons[0], /shows no iram figure/);
	assert.equal(sizeBudgetSet({ flashBytes: null, dramBytes: null, iramBytes: null }), false);
	assert.equal(sizeBudgetSet({ dramBytes: 0 }), true);
	assert.equal(sizeBudgetSet(null), false);
});

test('record --size keeps the figures; over budget a fw case does not pass, with the numbers', () => {
	const root = fwRepo();
	const m = start({ root, key: 'FW-2', profile: 'firmware' });
	const budget = { flashBytes: 1000, dramBytes: 4096, iramBytes: 4096 };
	refused(
		() => rec(root, m.run, { serial: out(root, 'a.log', GOOD), size: out(root, 'size.json', RAW), sizeBudget: budget }),
		/serial, JUnit and size evidence passed.*size\.json: fail, flash grew by 1500 bytes, over qa\.firmware\.sizeBudget\.flashBytes 1000/,
	);
	const s = manifest(root, m.run).evidence.find((e) => e.type === 'size');
	assert.equal(s.ok, false);
	assert.deepEqual(s.deltas, { flash: 1500, dram: 300, iram: 600 });
	const kept = JSON.parse(fs.readFileSync(path.join(root, s.file), 'utf8'));
	assert.equal(kept.format, 'raw');
	assert.deepEqual(kept.budget, budget);
	assert.ok(!JSON.stringify(kept).includes('.flash.text'), 'the figures are kept, not the whole dictionary');
	// a fail is recorded with it
	const f = record({ root, run: m.run, caseSlug: 'link.fw', status: 'fail', assertion: 'the build outgrew the flash budget', step: 2, ...base });
	assert.equal(f.case.status, 'fail');

	const ok = fwRepo();
	const m2 = start({ root: ok, key: 'FW-2', profile: 'firmware' });
	const r = rec(ok, m2.run, { serial: out(ok, 'b.log', GOOD), size: out(ok, 'size.txt', TEXT), sizeBudget: { flashBytes: 4096, dramBytes: 1024 } });
	assert.deepEqual(
		r.evidenceAdded.map((e) => e.type),
		['serial', 'size'],
	);
	// size evidence alone is a gate, not proof the firmware ran
	const lone = fwRepo();
	const m3 = start({ root: lone, key: 'FW-2', profile: 'firmware' });
	refused(() => rec(lone, m3.run, { size: out(lone, 's.json', RAW) }), /a pass needs at least one serial log/);
	// and it belongs to a fw case
	const web = fwRepo();
	fs.writeFileSync(path.join(web, '.factory/qa/cases/FW-2/login.api.md'), '# login answers\n');
	g(web, 'add', '-A');
	g(web, 'commit', '-qm', 'api case');
	const m4 = start({ root: web, key: 'FW-2', profile: 'firmware' });
	refused(
		() =>
			record({
				root: web,
				run: m4.run,
				caseSlug: 'login.api',
				status: 'fail',
				assertion: 'size on an api case',
				size: out(web, 'x.json', RAW),
				...base,
			}),
		/size, backtrace and core dump evidence belong to a \.fw\.md case/,
	);
});

test('verify requires a size check within budget for a firmware diff while the budget is set, and only then', () => {
	const budget = { flashBytes: 4096, dramBytes: null, iramBytes: null };
	const finish = (root, extra) => {
		const m = start({ root, key: 'FW-2', profile: 'firmware' });
		rec(root, m.run, { serial: out(root, `${m.run}.log`, GOOD), ...extra });
		done({ root, run: m.run });
		return m.run;
	};
	const root = fwRepo();
	const head = g(root, 'rev-parse', 'HEAD');
	const without = finish(root, {});
	refused(() => verify({ root, head, run: without, sizeBudget: budget, ...base }), /changes firmware.*qa\.firmware\.sizeBudget is set.*--size/);
	assert.equal(verify({ root, head, run: without, sizeBudget: { flashBytes: null }, ...base }).ok, true, 'no budget, no size check');
	assert.equal(verify({ root, head, run: without, ...base }).ok, true);

	const withSize = finish(root, { size: out(root, 'in.json', RAW), sizeBudget: budget });
	assert.equal(verify({ root, head, run: withSize, sizeBudget: budget, ...base }).ok, true);

	// a diff that touches no firmware file needs none
	const docs = fwRepo({ 'tools/report.py': 'print(1)\n' });
	const dh = g(docs, 'rev-parse', 'HEAD');
	const plain = finish(docs, {});
	assert.equal(verify({ root: docs, head: dh, run: plain, sizeBudget: budget, ...base }).ok, true);
});

// ---- heap ----

test('heap: the lowest marker or Wokwi sample is judged; above passes, below fails, none fails as a missing marker', () => {
	const lines = fwCaseLines(FW_CASE);
	const at = (n) => `${GOOD}I (900) app: ${HEAP_MARKER}=${n + 4000}\nI (990) app: ${HEAP_MARKER}=${n}\n`;
	assert.deepEqual(heapReading(at(60000)), { lowest: 60000, source: 'marker', readings: 2 });
	assert.equal(serialVerdict(at(60000), { ...lines, heapMinFree: 60000 }).verdict, 'pass');
	assert.deepEqual(serialVerdict(at(60000), { ...lines, heapMinFree: 60000 }).heap, { lowest: 60000, source: 'marker', min: 60000 });
	const low = serialVerdict(at(59999), { ...lines, heapMinFree: 60000 });
	assert.equal(low.verdict, 'fail');
	assert.match(low.reasons.join(), /lowest free heap is 59999 bytes \(DF_HEAP_MIN_FREE\), under qa\.firmware\.heapMinFreeBytes 60000/);
	const none = serialVerdict(GOOD, { ...lines, heapMinFree: 60000 });
	assert.equal(none.verdict, 'fail');
	assert.match(none.reasons.join(), /missing heap marker/);
	// off: nothing is asked of the log
	assert.equal(serialVerdict(GOOD, { ...lines, heapMinFree: null }).verdict, 'pass');
	assert.equal(serialVerdict(GOOD, { ...lines }).heap, null);

	// wokwi-cli's heap monitor: its free= samples and its failure line
	const wokwi = `${GOOD}[heap esp] 0.500s free=388008 min=382776\n[heap esp] 8.000s free=348944 min=347916\nHeap: 16 samples, free 388008 -> 348944, lowest 347916, 5209 bytes/s lost\n`;
	assert.equal(heapReading(wokwi).lowest, 348944);
	assert.equal(serialVerdict(wokwi, { ...lines, heapMinFree: 340000 }).verdict, 'pass');
	assert.equal(serialVerdict(wokwi, { ...lines, heapMinFree: 350000 }).verdict, 'fail');
	const below = `${GOOD}Error: free heap 348944 dropped below 350000 bytes at 8.000s\n`;
	assert.match(serialVerdict(below, { ...lines, heapMinFree: 350000, exitCode: 1 }).reasons.join(), /348944 bytes \(wokwi-cli heap monitor\)/);
});

test('a case may say the heap is not measured, with a reason; a short reason does not count', () => {
	const off = fwCaseLines(`${FW_CASE}\n## Heap\n\n-   not measured: the linux target has no ESP heap\n`);
	assert.equal(off.heapOff, 'the linux target has no ESP heap');
	const v = serialVerdict(GOOD, { ...off, heapMinFree: 60000 });
	assert.equal(v.verdict, 'pass');
	assert.deepEqual(v.heap, { off: 'the linux target has no ESP heap' });
	assert.equal(fwCaseLines(`${FW_CASE}\n## Heap\n\n-   not measured: n/a\n`).heapOff, null);
});

test('record judges the heap of a serial log with qa.firmware.heapMinFreeBytes', () => {
	const root = fwRepo();
	const m = start({ root, key: 'FW-2', profile: 'firmware' });
	refused(() => rec(root, m.run, { serial: out(root, 'a.log', GOOD), heapMinFree: 50000 }), /missing heap marker/);
	refused(
		() => rec(root, m.run, { serial: out(root, 'b.log', `${GOOD}${HEAP_MARKER}=1000\n`), heapMinFree: 50000, step: 2 }),
		/heap below the limit/,
	);
	const ok = fwRepo();
	const m2 = start({ root: ok, key: 'FW-2', profile: 'firmware' });
	const r = rec(ok, m2.run, { serial: out(ok, 'c.log', `${GOOD}${HEAP_MARKER}=81234\n`), heapMinFree: 50000 });
	assert.deepEqual(r.evidence.heap, { lowest: 81234, source: 'marker', min: 50000 });
});

// ---- crash evidence ----

test('the panic block of a crashed serial log is kept beside it, marked decoded or not, with a note to decode it', () => {
	assert.equal(crashBlock(GOOD), null);
	const raw = crashBlock(PANIC_RAW);
	assert.equal(raw.decoded, false);
	assert.match(raw.text, /^Guru Meditation[\s\S]*Backtrace: 0x400d1234[\s\S]*Rebooting\.\.\.\n$/);
	assert.ok(!raw.text.includes('app: ready'));
	assert.equal(crashBlock(PANIC_DECODED).decoded, true);

	const root = fwRepo();
	const m = start({ root, key: 'FW-2', profile: 'firmware' });
	const f = record({
		root,
		run: m.run,
		caseSlug: 'link.fw',
		status: 'fail',
		assertion: 'the firmware panicked reading the link',
		serial: out(root, 'p.log', PANIC_RAW),
		...base,
	});
	assert.deepEqual(
		f.evidenceAdded.map((e) => e.type),
		['serial', 'backtrace'],
	);
	assert.match(f.notes[0], /not decoded.*--backtrace/);
	const bt = manifest(root, m.run).evidence.find((e) => e.type === 'backtrace');
	assert.equal(bt.decoded, false);
	assert.equal(bt.source, 'serial');
	assert.match(fs.readFileSync(path.join(root, bt.file), 'utf8'), /Backtrace: 0x400d1234/);

	const dec = fwRepo();
	const m2 = start({ root: dec, key: 'FW-2', profile: 'firmware' });
	const d = record({
		root: dec,
		run: m2.run,
		caseSlug: 'link.fw',
		status: 'fail',
		assertion: 'the firmware panicked reading the link',
		serial: out(dec, 'd.log', PANIC_DECODED),
		...base,
	});
	assert.equal(d.notes, undefined);
	assert.equal(manifest(dec, m2.run).evidence.find((e) => e.type === 'backtrace').decoded, true);
});

test('--backtrace and --coredump are stored on a failed fw case, never pass one, and must be decoded text', () => {
	const root = fwRepo();
	const m = start({ root, key: 'FW-2', profile: 'firmware' });
	const fail = (extra) =>
		record({ root, run: m.run, caseSlug: 'link.fw', status: 'fail', assertion: 'the firmware panicked reading the link', ...base, ...extra });
	// supporting evidence never passes a case, alone or beside a passing log
	refused(() => rec(root, m.run, { backtrace: out(root, 'bt.txt', DECODED) }), /goes with --status fail, never with a pass/);
	refused(() => rec(root, m.run, { coredump: out(root, 'core.txt', COREDUMP), serial: out(root, 'ok.log', GOOD) }), /never with a pass/);
	refused(() => fail({ backtrace: out(root, 'raw.txt', 'Backtrace: 0x400d1234:0x3ffb1230\n') }), /no decoded frame/);
	refused(() => fail({ coredump: out(root, 'core.bin', Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0, 1, 2])) }), /binary file.*coredump-info/);
	refused(() => fail({ coredump: out(root, 'core2.txt', 'hello there, nothing to see\n') }), /not an info_corefile report/);
	const old = out(root, 'old.txt', DECODED);
	fs.utimesSync(old, new Date(Date.now() - 3600e3), new Date(Date.now() - 3600e3));
	refused(() => fail({ backtrace: old }), /predates this run/);

	const r = fail({ serial: out(root, 'p.log', PANIC_RAW), backtrace: out(root, 'bt2.txt', DECODED), coredump: out(root, 'core3.txt', COREDUMP) });
	assert.deepEqual(
		r.evidenceAdded.map((e) => e.type),
		['serial', 'backtrace', 'backtrace', 'coredump'],
	);
	const ev = manifest(root, m.run).evidence;
	assert.match(fs.readFileSync(path.join(root, ev.find((e) => e.type === 'coredump').file), 'utf8'), /CURRENT THREAD STACK/);
	assert.equal(ev.find((e) => e.type === 'backtrace' && e.source === 'file').decoded, true);
	assert.equal(done({ root, run: m.run }).verdict, 'fail');
	// the ticket summary quotes them
	const listing = listEvidence({ root, run: m.run });
	const text = summaryText({ root, run: m.run, listing, digest: null });
	assert.match(text, /link\.fw-1\.backtrace\.txt:\n0x400d1234: link_read at/);
	assert.match(text, /link\.fw-1\.coredump\.txt:\n=+/);
});

// ---- settings, runner and guard ----

test('qa.firmware settings: byte counts of 0 or more, or null', () => {
	const shipped = load();
	assert.deepEqual(shipped.qa.firmware, { sizeBudget: { flashBytes: null, dramBytes: null, iramBytes: null }, heapMinFreeBytes: null });
	const ok = validate(merge(shipped, { qa: { firmware: { sizeBudget: { flashBytes: 0, dramBytes: 2048 }, heapMinFreeBytes: 60000 } } }));
	assert.deepEqual(
		ok.filter((p) => p.includes('qa.firmware')),
		[],
	);
	for (const [bad, re] of [
		[{ sizeBudget: { flashBytes: -1 } }, /sizeBudget\.flashBytes must be a whole number/],
		[{ sizeBudget: { dramBytes: 1.5 } }, /sizeBudget\.dramBytes must be a whole number/],
		[{ sizeBudget: { iramBytes: '1k' } }, /sizeBudget\.iramBytes must be a whole number/],
		[{ heapMinFreeBytes: -5 }, /heapMinFreeBytes must be a whole number/],
		[{ sizeBudget: [1] }, /sizeBudget must be an object/],
	]) {
		const v = validate(merge(shipped, { qa: { firmware: bad } }));
		assert.ok(
			v.some((p) => re.test(p)),
			`${JSON.stringify(bad)}: ${v.join('; ')}`,
		);
	}
});

function wokwiTree() {
	const worktree = fs.mkdtempSync(path.join(os.tmpdir(), 'df-wokwi-heap-'));
	fs.mkdirSync(path.join(worktree, '.dev-factory'), { recursive: true });
	fs.writeFileSync(path.join(worktree, '.dev-factory/compose.fw.yml'), 'services: {}\n');
	fs.writeFileSync(path.join(worktree, '.dev-factory/env.json'), JSON.stringify({ project: 'df-fw-2', key: 'FW-2', type: 'wokwi' }));
	return worktree;
}

test('the Wokwi runner passes --heap-min-free from the setting, and refuses a looser limit by hand', () => {
	const worktree = wokwiTree();
	const cfg = (heap) => merge(load(), { environment: { type: 'wokwi', idf: { version: 'v5.4.1' } }, qa: { firmware: { heapMinFreeBytes: heap } } });
	const tail = (p) => p.argv.slice(p.argv.indexOf('wokwi-cli'));
	const on = plan({ worktree, command: ['wokwi-cli', '--timeout', '30000', '.'], cfg: cfg(60000) });
	assert.deepEqual(tail(on), ['wokwi-cli', '--heap-min-free', '60000', '--timeout', '30000', '.']);
	const off = plan({ worktree, command: ['wokwi-cli', '--timeout', '30000'], cfg: cfg(null) });
	assert.deepEqual(tail(off), ['wokwi-cli', '--timeout', '30000']);
	// a stricter limit by hand stays; a looser one is refused
	assert.deepEqual(tail(plan({ worktree, command: ['wokwi-cli', '--heap-min-free', '70000'], cfg: cfg(60000) })), [
		'wokwi-cli',
		'--heap-min-free',
		'70000',
	]);
	assert.throws(
		() => plan({ worktree, command: ['wokwi-cli', '--heap-min-free=1000'], cfg: cfg(60000) }),
		/looser than qa\.firmware\.heapMinFreeBytes 60000/,
	);
	// pytest-embedded is not given the flag: its cases rest on the firmware's marker
	const py = plan({ worktree, command: ['pytest', 'test/pytest_ui.py', '--embedded-services', 'idf,wokwi'], cfg: cfg(60000) });
	assert.ok(!py.argv.includes('--heap-min-free'));
});

test('the size, heap and crash commands the QA skill gives the builder pass its guard; writes to run state do not', async () => {
	const { PLUGIN_ROOT } = await import('../scripts/plugin-root.mjs');
	const fw = { role: 'builder', branch: 'task/FW-2-x', key: 'FW-2', containerOnly: true, service: 'fw', cwd: '/work/fw' };
	const exec = 'docker compose -f /work/fw/.dev-factory/compose.fw.yml -p df-fw-2 exec -T fw /opt/esp/entrypoint.sh';
	const allowed = (c) => assert.equal(evaluate(c, fw).deny, false, c);
	const denied = (c) => assert.equal(evaluate(c, fw).deny, true, c);
	for (const c of [
		`node "${PLUGIN_ROOT}/scripts/config.mjs" get qa.firmware.sizeBudget`,
		`node "${PLUGIN_ROOT}/scripts/config.mjs" get qa.firmware.heapMinFreeBytes`,
		'git merge-base HEAD origin/main',
		'mkdir -p .dev-factory/fw && git archive --format=tar -o .dev-factory/fw/base.tar 0123abc',
		`${exec} bash -c 'rm -rf .dev-factory/fw/base-src && mkdir -p .dev-factory/fw/base-src && tar -xf .dev-factory/fw/base.tar -C .dev-factory/fw/base-src && idf.py -C .dev-factory/fw/base-src/firmware -B /project/.dev-factory/fw/base-build build'`,
		`${exec} bash -c 'idf.py -C firmware build && idf.py -C firmware size --format raw --diff /project/.dev-factory/fw/base-build/link.map > .dev-factory/fw/size.json'`,
		`node "${PLUGIN_ROOT}/scripts/wokwi-run.mjs" run --worktree /work/fw -- wokwi-cli --timeout 30000 --expect-text 'app: ready' > .dev-factory/fw/link.log 2>&1`,
		`${exec} bash -c 'xtensa-esp32s3-elf-addr2line -pfiaC -e firmware/build/link.elf 0x400d1234 0x400d5678 > .dev-factory/fw/link.backtrace.txt'`,
		`sed -n '/CORE DUMP START/,/CORE DUMP END/p' .dev-factory/fw/link.log | sed '1d;$d' > .dev-factory/fw/link.b64`,
		`${exec} bash -c 'esp-coredump info_corefile -t b64 -c .dev-factory/fw/link.b64 firmware/build/link.elf > .dev-factory/fw/link.coredump.txt'`,
		`node "${PLUGIN_ROOT}/bin/qa.mjs" record --worktree /work/fw --run 1 --case link.fw --status pass --assertion "the link came up after boot" --serial .dev-factory/fw/link.log --exit-code 0 --size .dev-factory/fw/size.json`,
		`node "${PLUGIN_ROOT}/bin/qa.mjs" record --worktree /work/fw --run 1 --case link.fw --status fail --assertion "the firmware panicked reading the link" --serial .dev-factory/fw/link.log --backtrace .dev-factory/fw/link.backtrace.txt --coredump .dev-factory/fw/link.coredump.txt`,
	])
		allowed(c);
	denied(`${exec} bash -c 'idf.py size --format raw > .dev-factory/qa/size.json'`);
	// the documented commands are the ones the skill and the reference show
	const skill = fs.readFileSync(new URL('../skills/qa/SKILL.md', import.meta.url), 'utf8');
	for (const piece of [
		'git archive --format=tar -o .dev-factory/fw/base.tar <sha>',
		"idf.py -C <dir> size --format raw --diff /project/.dev-factory/fw/base-build/<app>.map > .dev-factory/fw/size.json'",
		'> .dev-factory/fw/<slug>.log 2>&1',
		'-pfiaC -e <dir>/build/<app>.elf <addr> <addr> > .dev-factory/fw/<slug>.backtrace.txt',
	])
		assert.ok(skill.includes(piece), piece);
});

// ---- a mixed repository: firmware projects of environment.firmware, each judged by its own budget and heap limit ----
const PROJECTS = [
	{ dir: 'firmware/main', type: 'idf', paths: [], toolchain: 'idf', sizeBudget: { flashBytes: 4096 }, heapMinFree: 50000 },
	{ dir: 'firmware/cyd', type: 'pio', paths: [], toolchain: 'pio', sizeBudget: { flashBytes: 4096 }, heapMinFree: 20000 },
];
const caseFor = (project) => `---\nproject: ${project}\n---\n${FW_CASE}`;

test("mixed: a fw case names its project in front matter, and its evidence is that project's, judged by its heap limit", () => {
	assert.equal(fwCaseProject(caseFor('./firmware/main/')), 'firmware/main');
	assert.equal(fwCaseProject(FW_CASE), null);
	assert.equal(fwCaseProject('# x\n---\nproject: firmware/main\n---\n'), null, 'only a block at the top');
	const root = fwRepo({ 'firmware/cyd/src/main.cpp': 'int y;\n' }, caseFor('firmware/cyd'));
	const m = start({ root, key: 'FW-2', profile: 'firmware' });
	// the cyd limit (20000), not the main one (50000) nor qa.firmware's
	const r = rec(root, m.run, { serial: out(root, 'c.log', `${GOOD}${HEAP_MARKER}=30000\n`), heapMinFree: 90000, firmware: PROJECTS });
	assert.deepEqual(r.evidence.heap, { lowest: 30000, source: 'marker', min: 20000 });
	assert.ok(manifest(root, m.run).evidence.every((e) => e.project === 'firmware/cyd'));
});

test('mixed: a case with no project in a repository of several is refused; --project names it; an undeclared one is refused', () => {
	const root = fwRepo({ 'firmware/main/app.c': 'int x;\n' });
	const m = start({ root, key: 'FW-2', profile: 'firmware' });
	refused(
		() => rec(root, m.run, { serial: out(root, 'a.log', GOOD), firmware: PROJECTS }),
		/names no firmware project and environment\.firmware has 2.*project: <folder>/,
	);
	refused(() => rec(root, m.run, { serial: out(root, 'b.log', GOOD), firmware: PROJECTS, project: 'server' }), /server is not a firmware project/);
	const ok = rec(root, m.run, { serial: out(root, 'c.log', `${GOOD}${HEAP_MARKER}=60000\n`), firmware: PROJECTS, project: 'firmware/main' });
	assert.equal(ok.evidence.heap.min, 50000);
	// with one project declared, a case needs no front matter
	const one = fwRepo({ 'firmware/main/app.c': 'int x;\n' });
	const m1 = start({ root: one, key: 'FW-2', profile: 'firmware' });
	assert.equal(rec(one, m1.run, { serial: out(one, 'd.log', `${GOOD}${HEAP_MARKER}=60000\n`), firmware: [PROJECTS[0]] }).evidence.heap.min, 50000);
	// a repository without environment.firmware is judged as before
	const plain = fwRepo();
	const m2 = start({ root: plain, key: 'FW-2', profile: 'firmware' });
	assert.equal(rec(plain, m2.run, { serial: out(plain, 'e.log', `${GOOD}${HEAP_MARKER}=60000\n`), heapMinFree: 40000 }).evidence.heap.min, 40000);
});

test('mixed: verify wants a size check of each touched ESP-IDF project whose budget is set, recorded on that project', () => {
	const root = fwRepo(
		{ 'firmware/main/app.c': 'int x;\n', 'firmware/cyd/src/main.cpp': 'int y;\n', 'server/app.ts': 'x\n' },
		caseFor('firmware/main'),
	);
	const head = g(root, 'rev-parse', 'HEAD');
	const finish = (extra) => {
		const m = start({ root, key: 'FW-2', profile: 'firmware' });
		rec(root, m.run, { serial: out(root, `${m.run}.log`, `${GOOD}${HEAP_MARKER}=60000\n`), firmware: PROJECTS, ...extra });
		done({ root, run: m.run });
		return m.run;
	};
	const without = finish({});
	refused(() => verify({ root, head, run: without, firmware: PROJECTS, ...base }), /firmware project firmware\/main .*size check of that project/);
	const withSize = finish({ size: out(root, 'main.json', RAW) });
	const v = verify({ root, head, run: withSize, firmware: PROJECTS, ...base });
	assert.equal(v.ok, true, 'the pio project has no idf.py size --diff, so it needs none');
	// the repository-level rule is not applied on top: qa.firmware.sizeBudget is the projects' default, not a second gate
	assert.equal(verify({ root, head, run: withSize, firmware: PROJECTS, sizeBudget: { flashBytes: 1 }, ...base }).ok, true);
});

test('mixed: qaFirmwareProjects reads each project with its own qa block over qa.firmware', () => {
	const c = merge(load(), {
		environment: {
			type: 'none',
			idf: { version: 'v5.4.1' },
			firmware: [
				{ dir: 'firmware/main', type: 'idf', qa: { heapMinFreeBytes: 50000 } },
				{ dir: 'firmware/cyd', type: 'pio', pio: { image: 'example/platformio:6.1.16' } },
			],
		},
		qa: { firmware: { sizeBudget: { flashBytes: 4096 }, heapMinFreeBytes: 10000 } },
	});
	const [main, cyd] = qaFirmwareProjects(c);
	assert.deepEqual([main.dir, main.toolchain, main.heapMinFree, main.sizeBudget.flashBytes], ['firmware/main', 'idf', 50000, 4096]);
	assert.deepEqual([cyd.dir, cyd.toolchain, cyd.heapMinFree], ['firmware/cyd', 'pio', 10000]);
	assert.deepEqual(qaFirmwareProjects(load()), []);
});

test('mixed: the Wokwi runner runs a wokwi project in its own service, from its own folder', () => {
	const worktree = wokwiTree();
	const cfg = merge(load(), {
		environment: {
			type: 'none',
			idf: { version: 'v5.4.1' },
			firmware: [
				{ dir: 'firmware/sim', type: 'wokwi' },
				{ dir: 'firmware/main', type: 'idf' },
			],
		},
	});
	const p = plan({ worktree, command: ['wokwi-cli', '--timeout', '30000'], cfg });
	const at = p.argv.indexOf('-w');
	assert.deepEqual(p.argv.slice(at, at + 3), ['-w', '/project/firmware/sim', 'fw-firmware-sim']);
	assert.throws(
		() => plan({ worktree, command: ['wokwi-cli'], project: 'firmware/main', cfg }),
		/firmware\/main is not a wokwi project \(its type is idf\)/,
	);
	assert.throws(() => plan({ worktree, command: ['wokwi-cli'], project: 'server', cfg }), /server is not a firmware project/);
});
