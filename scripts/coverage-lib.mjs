// What the tests of a change reached. A coverage percentage for the whole repository says nothing about this change, so the
// report is about the lines the change added: of those, how many a test run executed. Pure functions over lcov text and
// `git diff -U0` text, so they are unit-tested.
import fs from 'node:fs';
import path from 'node:path';
import { globToRegExp } from './env-build-files.mjs';

// lcov: SF:<file>, DA:<line>,<hits> ..., end_of_record -> Map(file -> Map(line -> hits))
export function parseLcov(text) {
	const files = new Map();
	let cur = null;
	for (const raw of String(text).split('\n')) {
		const line = raw.trim();
		if (line.startsWith('SF:')) {
			const f = line.slice(3);
			cur = files.get(f) ?? new Map();
			files.set(f, cur);
		} else if (line.startsWith('DA:') && cur) {
			const [n, hits] = line.slice(3).split(',');
			const ln = Number(n);
			if (Number.isInteger(ln) && ln > 0) cur.set(ln, Math.max(cur.get(ln) ?? 0, Number(hits) || 0));
		} else if (line === 'end_of_record') cur = null;
	}
	return files;
}

// A path as git prints it in a diff header: a name with unusual characters is quoted, with C escapes and octal bytes ("b/\303\274.js").
function unquotePath(p) {
	if (!(p.startsWith('"') && p.endsWith('"') && p.length >= 2)) return p;
	const bytes = [];
	const text = p.slice(1, -1);
	for (let i = 0; i < text.length; i++) {
		const c = text[i];
		if (c !== '\\') bytes.push(...Buffer.from(c));
		else {
			const oct = /^[0-7]{1,3}/.exec(text.slice(i + 1));
			if (oct) {
				bytes.push(parseInt(oct[0], 8));
				i += oct[0].length;
			} else {
				const e = text[++i];
				bytes.push(...Buffer.from({ n: '\n', t: '\t', r: '\r', '"': '"', '\\': '\\' }[e] ?? e ?? ''));
			}
		}
	}
	return Buffer.from(bytes).toString('utf8');
}

// `git diff -U0` -> Map(file -> Set(line)) of the lines the change added. A line inside a hunk is counted by the hunk's own
// lengths, so an added line that reads "++ x" (shown as "+++ x") is not taken for the next file's header.
export function addedLines(diffText) {
	const out = new Map();
	let file = null;
	let oldLeft = 0;
	let newLeft = 0;
	for (const line of String(diffText).split('\n')) {
		if (oldLeft > 0 || newLeft > 0) {
			if (line.startsWith('+')) newLeft--;
			else if (line.startsWith('-')) oldLeft--;
			else if (line.startsWith(' ')) {
				oldLeft--;
				newLeft--;
			}
			continue;
		}
		if (line.startsWith('+++ ')) {
			const p = unquotePath(line.slice(4).replace(/\t.*$/, '').trim());
			file = p === '/dev/null' ? null : p.replace(/^b\//, '');
			if (file && !out.has(file)) out.set(file, new Set());
		} else if (line.startsWith('@@') && file) {
			const m = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
			if (!m) continue;
			const start = Number(m[2]);
			const count = m[3] === undefined ? 1 : Number(m[3]);
			oldLeft = m[1] === undefined ? 1 : Number(m[1]);
			newLeft = count;
			for (let i = 0; i < count; i++) out.get(file).add(start + i);
		}
	}
	for (const [f, set] of out) if (!set.size) out.delete(f);
	return out;
}

const strip = (p, root) => {
	let q = p.replace(/\\/g, '/');
	if (root && q.startsWith(root.replace(/\/$/, '') + '/')) q = q.slice(root.replace(/\/$/, '').length + 1);
	return q.replace(/^\.\//, '');
};

// The lcov entry for a repository file: the same path, else the longest one that is a path suffix of it (lcov written relative to
// a package folder) or of which it is a suffix. null when the file is not in the data.
export function lcovEntryFor(file, lcov, root) {
	let best = null;
	for (const key of lcov.keys()) {
		const k = strip(key, root);
		if (k === file) return key;
		if ((file.endsWith('/' + k) || k.endsWith('/' + file)) && (!best || k.length > strip(best, root).length)) best = key;
	}
	return best;
}

const isGlob = (p) => /[*?[]/.test(p);
const posix = (p) => p.replace(/\\/g, '/');

// Folders a coverage report is never looked for in: dependencies, version control, build output and the factory's own run state.
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '.next', '.venv', 'target', '.dev-factory']);
const skipped = (rel) => rel.split('/').some((part) => SKIP_DIRS.has(part));
export const MAX_WALK_ENTRIES = 200_000;

// The files under root/start, repository-relative, outside SKIP_DIRS, visiting at most budget.left entries (budget.hit is set
// when the cap stops it). A symbolic link, to a folder or a file, is skipped on purpose: a link back up the tree would loop, and a
// link out of it would read files that are not the repository's.
function walk(root, start, budget) {
	const out = [];
	const visit = (rel) => {
		let entries;
		try {
			entries = fs.readdirSync(path.join(root, rel), { withFileTypes: true });
		} catch {
			return;
		}
		for (const e of entries) {
			if (budget.left <= 0) {
				budget.hit = true;
				return;
			}
			budget.left--;
			if (SKIP_DIRS.has(e.name)) continue;
			const r = rel ? `${rel}/${e.name}` : e.name;
			if (e.isDirectory()) visit(r);
			else if (e.isFile()) out.push(r);
		}
	};
	visit(start);
	return out;
}

// The folder a glob's search starts at: its parts before the first one with a wildcard (packages/*/coverage/lcov.info -> packages).
const fixedPrefix = (glob) => {
	const parts = glob.split('/');
	const at = parts.findIndex(isGlob);
	return parts.slice(0, at < 0 ? parts.length - 1 : at).join('/');
};

// A pattern as a repository-relative path, or null when it points outside the repository (an absolute path elsewhere, or ../).
const inside = (root, raw) => {
	const rel = posix(path.relative(root, path.resolve(root, raw)));
	return rel === '..' || rel.startsWith('../') || path.isAbsolute(rel) ? null : rel;
};

// coverage.lcovPath as files: a path, a glob, or a list of them -> the lcov files that exist, repository-relative and sorted. A plain
// path is looked up directly; a glob is matched against a walk that starts at the glob's fixed folder (`list(start)` stands in for
// the walk in a test). Why something was not read (outside the repository, the walk's cap) is pushed onto notes.
export function lcovFiles({
	root,
	patterns,
	list,
	notes = [],
	maxEntries = MAX_WALK_ENTRIES,
	setting = 'coverage.lcovPath',
	what = 'coverage reports',
}) {
	const found = new Set();
	const budget = { left: maxEntries, hit: false };
	const walks = new Map();
	const filesUnder = (start) => {
		if (!walks.has(start))
			walks.set(
				start,
				(list ? list(start) : walk(root, start, budget)).map(posix).filter((f) => !skipped(f)),
			);
		return walks.get(start);
	};
	for (const raw of [patterns].flat().filter((p) => typeof p === 'string' && p)) {
		const p = inside(root, raw);
		if (p === null) {
			notes.push(`${raw} is outside the repository, so it is not read`);
			continue;
		}
		if (isGlob(p)) {
			const re = globToRegExp(p);
			for (const f of filesUnder(fixedPrefix(p))) if (re.test(f)) found.add(f);
		} else {
			try {
				// lstat: a linked report is not followed, for the same reason the walk skips links
				if (fs.lstatSync(path.join(root, p)).isFile()) found.add(p);
			} catch {
				/* not there: no data from it */
			}
		}
	}
	if (budget.hit) notes.push(`the search for ${what} stopped after ${maxEntries} entries: name the reports, or a narrower glob, in ${setting}`);
	return [...found].sort();
}

// The folder a report's relative paths are written from: the parent of its coverage/ folder (packages/api/coverage/lcov.info ->
// packages/api), else the report's own folder.
function packageOf(reportFile) {
	const parts = posix(reportFile).split('/').slice(0, -1);
	const at = parts.lastIndexOf('coverage');
	return (at >= 0 ? parts.slice(0, at) : parts).join('/');
}

const isFile = (abs) => {
	try {
		return fs.statSync(abs).isFile();
	} catch {
		return false;
	}
};

// Several lcov reports as one: Map(file -> Map(line -> hits)), the hits of one file and line summed across reports. A path under
// root is kept relative to it; a relative SF: is read from the report's package folder, so two packages that both write
// src/index.ts stay two files. When that is not a file, the path is kept as written, and lcovEntryFor's suffix match still applies.
export function mergeLcov(reports, { root = '', exists = isFile } = {}) {
	const out = new Map();
	const base = root ? posix(root).replace(/\/$/, '') : '';
	for (const { file, text } of reports) {
		const pkg = packageOf(file ?? '');
		for (const [sf, lines] of parseLcov(text)) {
			let key = posix(sf);
			if (base && key.startsWith(base + '/')) key = key.slice(base.length + 1);
			else if (!key.startsWith('/') && !/^[A-Za-z]:\//.test(key)) {
				const rel = path.posix.normalize(pkg ? `${pkg}/${key}` : key).replace(/^\.\//, '');
				key = !pkg || exists(path.join(root, rel)) ? rel : key.replace(/^\.\//, '');
			}
			const into = out.get(key) ?? new Map();
			out.set(key, into);
			for (const [ln, hits] of lines) into.set(ln, (into.get(ln) ?? 0) + hits);
		}
	}
	return out;
}

// -> compact ranges: [3,4,5,9] -> "3-5, 9"
export const ranges = (lines) => {
	const out = [];
	for (let i = 0; i < lines.length; ) {
		let j = i;
		while (lines[j + 1] === lines[j] + 1) j++;
		out.push(j > i ? `${lines[i]}-${lines[j]}` : String(lines[i]));
		i = j + 1;
	}
	return out.join(', ');
};

// testGlobs are more files that count as unit tests, added to unitGlobs rather than replacing them, so a repository whose tests
// have no .test. in their name (a Unity test in test/test_foo.c, a pytest-embedded pytest_foo.py) names them without restating
// the defaults.
export function classifyTestFile(file, { unitGlobs = [], functionalGlobs = [], testGlobs = [] } = {}) {
	if (functionalGlobs.map(globToRegExp).some((re) => re.test(file))) return 'functional';
	if ([...unitGlobs, ...testGlobs].map(globToRegExp).some((re) => re.test(file))) return 'unit';
	return null;
}

// ---- JUnit XML: test results a runner wrote, rather than counts the builder typed ----
// pytest (--junitxml, pytest-embedded included), PlatformIO (pio test --junit-output-path) and ctest (--output-junit) all write
// it. A small reader over the tags, with no dependency: comments, CDATA, the declaration and DOCTYPE are dropped first (a
// failure's CDATA can hold text that looks like a tag), then every tag is read in order and the nesting is checked, so a
// truncated file, which is what a crashed run leaves, is not read as a shorter passing one.

const ENTITIES = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };
export const xmlText = (s) =>
	String(s).replace(/&(#x[0-9A-Fa-f]+|#\d+|[A-Za-z]+);/g, (m, e) => {
		if (e[0] === '#') {
			const n = e[1] === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
			try {
				return String.fromCodePoint(n);
			} catch {
				return m;
			}
		}
		return ENTITIES[e] ?? m;
	});

const ATTR = /([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
const attrsOf = (text) => {
	const out = {};
	for (const m of text.matchAll(ATTR)) out[m[1]] = xmlText(m[2] ?? m[3]);
	return out;
};
const TAG = /<(\/?)([A-Za-z_][\w:.-]*)((?:\s+[^\s=/>]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>/g;
const count = (v) => (Number.isFinite(Number(v)) && Number(v) >= 0 ? Number(v) : 0);

// -> { suites, tests, failures, errors, skipped, failing: [name], declared: {failures, errors} } counted from the <testcase>
// elements, or null when the text is not a JUnit report (no <testsuites> or <testsuite> root, a tag left open, stray markup).
// A test case is an error when it holds <error>, else failed when it holds <failure>, else skipped when it holds <skipped>.
// declared is what the innermost suites' own failures and errors attributes say, kept to catch a suite that counts a failure
// none of its cases shows.
export function parseJunit(text) {
	const body = String(text)
		.replace(/^\uFEFF/, '')
		.replace(/<!--[\s\S]*?-->/g, '')
		.replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, '')
		.replace(/<\?[\s\S]*?\?>/g, '')
		.replace(/<!DOCTYPE[^>]*>/gi, '');
	const stack = [];
	const out = { suites: 0, tests: 0, failures: 0, errors: 0, skipped: 0, failing: [], declared: { failures: 0, errors: 0 } };
	let root = null;
	let last = 0;
	let tc = null;
	const suites = [];
	const allSuites = [];
	for (const m of body.matchAll(TAG)) {
		// between two tags there may be text, never another '<': one that is left means markup this reader did not take as a tag
		if (body.slice(last, m.index).includes('<')) return null;
		last = m.index + m[0].length;
		const [, close, name, attrText, selfClose] = m;
		if (close) {
			if (selfClose || stack.pop() !== name) return null;
			if (name === 'testcase' && tc) {
				const label = [tc.classname, tc.name].filter(Boolean).join('.') || '(unnamed)';
				if (tc.state === 'error') out.errors++;
				else if (tc.state === 'failure') out.failures++;
				else if (tc.state === 'skipped') out.skipped++;
				if (tc.state === 'error' || tc.state === 'failure') out.failing.push(label);
				tc = null;
			}
			if (name === 'testsuite') suites.pop();
			continue;
		}
		if (!root) {
			if (name !== 'testsuites' && name !== 'testsuite') return null;
			root = name;
		} else if (!stack.length) return null; // a second root element
		const attrs = attrsOf(attrText);
		if (name === 'testsuite') {
			out.suites++;
			// inner: holds no suite of its own; only those suites' counts are summed, so a parent's totals are not counted twice
			const s = { attrs, inner: true };
			if (suites.length) suites.at(-1).inner = false;
			allSuites.push(s);
			if (!selfClose) suites.push(s);
		} else if (name === 'testcase') {
			if (tc) return null; // a test case inside a test case
			out.tests++;
			tc = { name: attrs.name, classname: attrs.classname, state: null };
			if (selfClose) tc = null;
		} else if (tc && (name === 'error' || name === 'failure' || name === 'skipped')) {
			const rank = { skipped: 1, failure: 2, error: 3 };
			if (!tc.state || rank[name] > rank[tc.state]) tc.state = name;
		}
		if (!selfClose) stack.push(name);
	}
	if (!root || stack.length || /</.test(body.slice(last))) return null;
	for (const s of allSuites)
		if (s.inner) {
			out.declared.failures += count(s.attrs.failures);
			out.declared.errors += count(s.attrs.errors);
		}
	return out;
}

const MAX_FAILING_NAMED = 10;

// The JUnit files of one run as evidence: [{ file, text }] -> { files, totals, passing, failing, note }. It is passing only when
// every file found is a report, at least one test ran (not skipped), none failed or errored, and no suite declares a failure its
// cases do not show. A file that is not a report counts against it rather than being left out, because a crashed run leaves
// exactly that.
export function junitResults(reports, { patterns = [] } = {}) {
	const files = [];
	const totals = { suites: 0, tests: 0, failures: 0, errors: 0, skipped: 0 };
	const failing = [];
	let declaredOver = false;
	for (const { file, text } of reports) {
		const r = parseJunit(text);
		if (!r || !r.tests) {
			files.push({ path: file, evidence: false, why: r ? 'no test cases' : 'not a JUnit report' });
			continue;
		}
		const { suites, tests, failures, errors, skipped } = r;
		files.push({ path: file, evidence: true, suites, tests, failures, errors, skipped });
		for (const k of Object.keys(totals)) totals[k] += r[k];
		failing.push(...r.failing);
		if (r.declared.failures + r.declared.errors > r.failures + r.errors) declaredOver = true;
	}
	const bad = files.filter((f) => !f.evidence);
	const ran = totals.tests - totals.skipped;
	let note = null;
	const where = [patterns].flat().join(', ');
	if (!reports.length)
		note = `no JUnit results were found at ${where}: run the tests with JUnit output (pytest --junitxml, pio test --junit-output-path, ctest --output-junit), or check coverage.junitPath`;
	else if (bad.length)
		note = `${bad.map((f) => `${f.path} (${f.why})`).join(', ')} ${bad.length === 1 ? 'is' : 'are'} not evidence, and may be a run that stopped before it finished`;
	else if (!ran) note = 'every test case was skipped, so no test ran';
	else if (declaredOver) note = 'a suite declares more failures or errors than its test cases show';
	const passing = reports.length > 0 && !bad.length && ran > 0 && !totals.failures && !totals.errors && !declaredOver;
	return {
		source: 'junit',
		files,
		totals,
		passing,
		failing: failing.slice(0, MAX_FAILING_NAMED),
		moreFailing: Math.max(0, failing.length - MAX_FAILING_NAMED),
		note,
	};
}

export function resultsSummary(r) {
	const out = [];
	const t = r.totals;
	const read = r.files.filter((f) => f.evidence).length;
	if (read) {
		const verdict = r.passing ? 'passing' : 'not passing';
		out.push(
			`test results (JUnit, read from ${read} file${read === 1 ? '' : 's'}): ${t.tests} tests in ${t.suites} suite(s), ${t.failures} failed, ${t.errors} errors, ${t.skipped} skipped: ${verdict}`,
		);
	}
	if (r.failing.length) out.push(`  failed: ${r.failing.join(', ')}${r.moreFailing ? ` and ${r.moreFailing} more` : ''}`);
	if (r.note) out.push(r.note);
	if (!read && !r.note) out.push('no JUnit results were read');
	return out.join('\n');
}

// lcovText (one report) or lcov (reports merged by mergeLcov); sources names the reports read, for the reader.
export function report({
	diff,
	lcovText,
	lcov: merged,
	sources,
	root = '',
	lcovPath = 'coverage/lcov.info',
	unitGlobs = [],
	functionalGlobs = [],
	testGlobs = [],
	tests = null,
	results = null,
	warnings = [],
}) {
	const changed = addedLines(diff);
	const lcov = merged ?? (lcovText == null ? null : parseLcov(lcovText));
	const where = [lcovPath].flat().join(', ');
	const changedTests = { unit: 0, functional: 0 };
	for (const f of changed.keys()) {
		const k = classifyTestFile(f, { unitGlobs, functionalGlobs, testGlobs });
		if (k) changedTests[k]++;
	}
	const files = [];
	const notInLcov = [];
	const totals = { changed: 0, instrumented: 0, reached: 0 };
	for (const [file, lines] of changed) {
		totals.changed += lines.size;
		const entry = lcov ? lcovEntryFor(file, lcov, root) : null;
		if (!entry) {
			notInLcov.push(file);
			continue;
		}
		const da = lcov.get(entry);
		const exec = [...lines].filter((l) => da.has(l)).sort((a, b) => a - b);
		const reached = exec.filter((l) => da.get(l) > 0);
		const missing = exec.filter((l) => da.get(l) === 0);
		totals.instrumented += exec.length;
		totals.reached += reached.length;
		files.push({ file, changed: lines.size, instrumented: exec.length, reached: reached.length, missing: ranges(missing) });
	}
	totals.pct = totals.instrumented ? Math.round((totals.reached / totals.instrumented) * 1000) / 10 : null;
	// everything the reports instrumented, not only the change: the whole run's reach, for context
	const all = { lines: 0, hit: 0 };
	for (const da of lcov?.values() ?? [])
		for (const hits of da.values()) {
			all.lines++;
			if (hits > 0) all.hit++;
		}
	totals.all = { ...all, pct: all.lines ? Math.round((all.hit / all.lines) * 1000) / 10 : null };
	let note = null;
	if (!changed.size) note = 'the change adds no lines, so there is nothing to measure';
	else if (!lcov) note = `no coverage data was found at ${where}: run the coverage command first (coverage.command), or check coverage.lcovPath`;
	else if (!files.length)
		note = `none of the ${changed.size} changed file${changed.size === 1 ? '' : 's'} is in the coverage data (${where}): this report says nothing about the change. Either the tests were not run with coverage over these files, or the paths in the data are not these paths`;
	else if (!totals.instrumented)
		note = 'the changed lines are not executable code (comments, blank lines, types), so there is nothing a test could reach';
	return {
		files,
		notInLcov,
		totals,
		changedTests,
		tests,
		results,
		note,
		warnings,
		sources: sources ?? (lcov && lcovText != null ? [{ path: where, files: lcov.size }] : []),
	};
}

export function summary(r) {
	const out = [];
	if (r.tests?.unit || r.tests?.functional)
		for (const k of ['unit', 'functional'])
			if (r.tests[k])
				out.push(
					`${k} tests: ${r.tests[k].tests ?? '?'} in ${r.tests[k].suites ?? '?'} suite(s), ${r.tests[k].failed ?? 0} failed (reported by the builder)`,
				);
	if (r.results) out.push(resultsSummary(r.results));
	out.push(`test files changed: ${r.changedTests.unit} unit, ${r.changedTests.functional} functional`);
	if (r.note) out.push(r.note);
	for (const w of r.warnings ?? []) out.push(w);
	if (r.totals.instrumented) {
		out.push(`changed lines reached by a test run: ${r.totals.reached} of ${r.totals.instrumented} executable (${r.totals.pct}%)`);
		for (const f of r.files) if (f.missing) out.push(`  ${f.file}: ${f.reached}/${f.instrumented}, not reached: ${f.missing}`);
	}
	if (r.totals.all?.lines) {
		const n = r.sources?.length ?? 0;
		out.push(
			`all instrumented lines reached: ${r.totals.all.hit} of ${r.totals.all.lines} (${r.totals.all.pct}%)${n > 1 ? ` across ${n} reports` : ''}`,
		);
	}
	if (r.notInLcov.length && r.files.length) out.push(`not in the coverage data: ${r.notInLcov.join(', ')}`);
	return out.join('\n');
}
