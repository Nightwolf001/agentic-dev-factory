// The device plan of `/dev-factory:plan --device`: the template under templates/device-plan/ copied into a repository, and the
// checks a filled plan must pass before it is opened as a draft PR for a person's sign-off (plan.signOffLabel, which auto-merge
// refuses). The checks are structural and cross-file only (ids, references, sums), plus the pin rules of scripts/pin-lint.mjs on
// each pinmux file, so a plan whose files disagree with each other or that puts a signal on a pin the chip reserves is caught
// before a person spends time on it; whether the architecture is right is the person's call, never this script's.
//
//   device-plan.mjs copy --to DIR     copy the template into DIR (refuses a file that is already there); prints {"copied":[...]}
//   device-plan.mjs check --dir DIR   check a filled plan; prints {"ok","problems","summary"}
//   Exit 0 ok, 1 problems (or a failure, with the message), 3 bad usage.
//
// The YAML files keep to a small subset (block mappings and lists, one-line scalars, [a, b] lists, # comments) read by parseYaml,
// because the plugin carries no dependencies.
import fs from 'node:fs';
import path from 'node:path';
import { isMain } from './is-main.mjs';
import { lintPins, readPinmux } from './pin-lint.mjs';

export const TEMPLATE_DIR = path.resolve(import.meta.dirname, '../templates/device-plan');
export const VERIFICATION = ['host-test', 'qemu', 'wokwi', 'hil', 'person'];
export const PRIORITY = ['must', 'should', 'could', 'wont'];
export const DIRECTION = ['in', 'out', 'inout', 'analog'];
export const PULL = ['none', 'up', 'down', 'external-up', 'external-down'];
export const STRIDE = ['Spoofing', 'Tampering', 'Repudiation', 'Information disclosure', 'Denial of service', 'Elevation of privilege'];
const ADR_STATUS = ['proposed', 'accepted', 'rejected', 'deprecated', 'superseded'];
const MADR_SECTIONS = ['Context and Problem Statement', 'Considered Options', 'Decision Outcome'];
// what the template leaves for the plan to fill in; a plan still holding one is not ready for a person
const PLACEHOLDER = /\bFILL-IN\b/;

// ---- a YAML subset ----

const yamlError = (n, what) => new Error(`line ${n}: ${what}`);

// Cut a # comment: at the start, or after a space, outside quotes.
function stripComment(line) {
	let quote = null;
	for (let i = 0; i < line.length; i++) {
		const c = line[i];
		if (quote) {
			if (c === quote) quote = null;
		} else if (c === '"' || c === "'") quote = c;
		else if (c === '#' && (i === 0 || /\s/.test(line[i - 1]))) return line.slice(0, i).trimEnd();
	}
	return line.trimEnd();
}

function splitFlow(inner, n) {
	const parts = [];
	let quote = null;
	let cur = '';
	for (const c of inner) {
		if (quote) {
			if (c === quote) quote = null;
		} else if (c === '"' || c === "'") quote = c;
		else if (c === ',') {
			parts.push(cur.trim());
			cur = '';
			continue;
		} else if ('[]{}'.includes(c)) throw yamlError(n, 'nested flow collections are not supported');
		cur += c;
	}
	if (quote) throw yamlError(n, 'unclosed quote');
	if (cur.trim() !== '' || parts.length) parts.push(cur.trim());
	return parts;
}

function scalar(text, n) {
	const t = text.trim();
	if (t.startsWith('"')) {
		if (!/^"(?:[^"\\]|\\.)*"$/.test(t)) throw yamlError(n, `bad double-quoted string: ${t}`);
		return JSON.parse(t);
	}
	if (t.startsWith("'")) {
		if (!/^'(?:[^']|'')*'$/.test(t)) throw yamlError(n, `bad single-quoted string: ${t}`);
		return t.slice(1, -1).replace(/''/g, "'");
	}
	if (t.startsWith('[')) {
		if (!t.endsWith(']')) throw yamlError(n, `unclosed list: ${t}`);
		return splitFlow(t.slice(1, -1), n).map((p) => scalar(p, n));
	}
	if (t === '{}') return {};
	if (/^[{|>&*!%@`]/.test(t)) throw yamlError(n, `not supported here (quote it on one line): ${t}`);
	if (/^(true|false)$/.test(t)) return t === 'true';
	if (/^(null|~)$/.test(t)) return null;
	if (/^-?\d+(\.\d+)?$/.test(t)) return Number(t);
	return t;
}

// key: value, where the colon is followed by a space or ends the line (so a time or a URL in a value is not a key)
const KEY_LINE = /^("(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[^\s"'#\-[{][^:#]*?|-[^\s:#][^:#]*?)\s*:(?:\s+(.*))?$/;
const isItem = (t) => t === '-' || t.startsWith('- ');

export function parseYaml(text) {
	const lines = [];
	for (const [i, raw] of String(text ?? '')
		.split(/\r?\n/)
		.entries()) {
		const lead = /^[ \t]*/.exec(raw)[0];
		const body = stripComment(raw);
		if (body.trim() === '' || body.trim() === '---') continue;
		if (lead.includes('\t')) throw yamlError(i + 1, 'indent with spaces, not tabs');
		lines.push({ n: i + 1, indent: body.length - body.trimStart().length, text: body.trim() });
	}
	let pos = 0;
	const block = () => (isItem(lines[pos].text) ? seq(lines[pos].indent) : map(lines[pos].indent));
	// the value of `key:` with nothing after it: a deeper block, a list at the key's own indent (YAML allows both), or null
	const nested = (indent) => {
		if (pos >= lines.length) return null;
		if (lines[pos].indent > indent) return block();
		if (lines[pos].indent === indent && isItem(lines[pos].text)) return seq(indent);
		return null;
	};
	function seq(indent) {
		const out = [];
		while (pos < lines.length && lines[pos].indent === indent && isItem(lines[pos].text)) {
			const line = lines[pos];
			const rest = line.text.slice(1).trimStart();
			if (rest === '') {
				pos++;
				out.push(pos < lines.length && lines[pos].indent > indent ? block() : null);
			} else if (KEY_LINE.test(rest) || isItem(rest)) {
				// `- key: value` opens a mapping (or a list) whose column is where the text after the dash starts
				lines[pos] = { n: line.n, indent: indent + line.text.length - rest.length, text: rest };
				out.push(block());
			} else {
				out.push(scalar(rest, line.n));
				pos++;
			}
		}
		if (pos < lines.length && lines[pos].indent > indent) throw yamlError(lines[pos].n, 'unexpected indentation');
		return out;
	}
	function map(indent) {
		const out = {};
		while (pos < lines.length && lines[pos].indent === indent && !isItem(lines[pos].text)) {
			const line = lines[pos];
			const m = KEY_LINE.exec(line.text);
			if (!m) throw yamlError(line.n, `expected "key: value", got ${line.text}`);
			const key = String(scalar(m[1], line.n));
			if (Object.hasOwn(out, key)) throw yamlError(line.n, `duplicate key ${key}`);
			pos++;
			out[key] = m[2] === undefined || m[2].trim() === '' ? nested(indent) : scalar(m[2], line.n);
		}
		if (pos < lines.length && lines[pos].indent > indent) throw yamlError(lines[pos].n, 'unexpected indentation');
		if (pos < lines.length && lines[pos].indent === indent) throw yamlError(lines[pos].n, 'a list item where a key was expected');
		return out;
	}
	if (!lines.length) return null;
	const value = block();
	if (pos < lines.length) throw yamlError(lines[pos].n, 'unexpected indentation');
	return value;
}

// ---- markdown ----

// The rows of the first table under a `## heading` (or of the first table in the file when heading is null), as objects keyed by
// the header cells. Code spans keep their text without the backticks.
export function tableRows(markdown, heading = null) {
	let text = String(markdown ?? '');
	if (heading) {
		const at = text.search(new RegExp(`^##\\s+${heading.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`, 'mi'));
		if (at < 0) return null;
		const next = text.slice(at + 1).search(/^##\s/m);
		text = text.slice(at, next < 0 ? undefined : at + 1 + next);
	}
	const lines = text.split('\n');
	const start = lines.findIndex((l, i) => /^\s*\|/.test(l) && /^\s*\|[\s|:-]+\|\s*$/.test(lines[i + 1] ?? ''));
	if (start < 0) return [];
	const cells = (l) =>
		l
			.trim()
			.replace(/^\||\|$/g, '')
			.split('|')
			.map((c) => c.trim().replace(/`/g, ''));
	const head = cells(lines[start]);
	const rows = [];
	for (const l of lines.slice(start + 2)) {
		if (!/^\s*\|/.test(l)) break;
		const c = cells(l);
		rows.push(Object.fromEntries(head.map((h, i) => [h, c[i] ?? ''])));
	}
	return rows;
}

function frontMatter(markdown) {
	const m = /^---\n([\s\S]*?)\n---\n/.exec(String(markdown ?? ''));
	return m ? parseYaml(m[1]) ?? {} : null;
}

// ---- the checks ----

const list = (v) => (Array.isArray(v) ? v : []);
const text = (v) => typeof v === 'string' && v.trim() !== '';
const num = (v) => typeof v === 'number' && Number.isFinite(v);
const round = (n, d = 1) => Math.round(n * 10 ** d) / 10 ** d;

function filesIn(dir, re) {
	try {
		return fs
			.readdirSync(dir)
			.filter((f) => re.test(f))
			.sort();
	} catch {
		return [];
	}
}

// Every file of a plan, relative to its folder: what `copy` writes and what the placeholder sweep reads.
function walk(dir, prefix = '') {
	return fs
		.readdirSync(path.join(dir, prefix), { withFileTypes: true })
		.flatMap((e) => (e.isDirectory() ? walk(dir, path.join(prefix, e.name)) : [path.join(prefix, e.name)]))
		.sort();
}

export function checkPlan(dir) {
	const problems = [];
	const say = (file, what) => problems.push(`${file}: ${what}`);
	const read = (rel) => {
		try {
			return fs.readFileSync(path.join(dir, rel), 'utf8');
		} catch {
			say(rel, 'missing');
			return null;
		}
	};
	const yaml = (rel) => {
		const t = read(rel);
		if (t === null) return null;
		try {
			return parseYaml(t) ?? {};
		} catch (e) {
			say(rel, `not valid YAML (${e.message})`);
			return null;
		}
	};

	// requirements.yaml
	const reqDoc = yaml('requirements.yaml');
	const reqs = new Map();
	if (reqDoc) {
		const items = list(reqDoc.requirements);
		if (!items.length) say('requirements.yaml', 'requirements is an empty list');
		for (const [i, r] of items.entries()) {
			const at = r?.id ?? `item ${i + 1}`;
			if (!text(r?.id)) say('requirements.yaml', `item ${i + 1} has no id`);
			else if (reqs.has(r.id)) say('requirements.yaml', `${r.id} is listed twice`);
			else reqs.set(r.id, r);
			for (const k of ['text', 'source']) if (!text(r?.[k])) say('requirements.yaml', `${at} has no ${k}`);
			if (!PRIORITY.includes(r?.priority)) say('requirements.yaml', `${at}: priority must be ${PRIORITY.join(', ')}`);
			if (!VERIFICATION.includes(r?.verification)) say('requirements.yaml', `${at}: verification must be ${VERIFICATION.join(', ')}`);
		}
	}

	// pinmux.yaml and pinmux.<board>.yaml: one board each, its pins keyed by GPIO number
	const boards = new Map();
	const pinNotes = [];
	const pinFiles = filesIn(dir, /^pinmux(\.[\w-]+)?\.yaml$/);
	if (!pinFiles.length) say('pinmux.yaml', 'missing');
	for (const f of pinFiles) {
		const doc = yaml(f);
		if (!doc) continue;
		for (const k of ['board', 'chip', 'module']) if (!text(doc[k])) say(f, `no ${k}`);
		if (text(doc.board) && boards.has(doc.board)) say(f, `board ${doc.board} is described twice`);
		const pins = doc.pins && typeof doc.pins === 'object' && !Array.isArray(doc.pins) ? doc.pins : null;
		if (!pins || !Object.keys(pins).length) say(f, 'pins must map GPIO numbers to their use');
		const signals = new Map();
		for (const [gpio, p] of Object.entries(pins ?? {})) {
			if (!/^\d+$/.test(gpio)) say(f, `pin ${gpio} is not a GPIO number`);
			if (!text(p?.function)) say(f, `GPIO ${gpio} has no function`);
			if (!DIRECTION.includes(p?.direction)) say(f, `GPIO ${gpio}: direction must be ${DIRECTION.join(', ')}`);
			if (!PULL.includes(p?.pull)) say(f, `GPIO ${gpio}: pull must be ${PULL.join(', ')}`);
			if (text(p?.signal)) {
				if (signals.has(p.signal)) say(f, `signal ${p.signal} is on GPIO ${signals.get(p.signal)} and GPIO ${gpio}`);
				signals.set(p.signal, gpio);
			}
		}
		if (text(doc.board) && !boards.has(doc.board)) boards.set(doc.board, { file: f, chip: doc.chip, pins: pins ?? {} });
		// the pins against the chip's rules (scripts/pin-lint.mjs): a High finding (a strapping pin driven at reset, a flash or PSRAM
		// pin, a GPIO the chip lacks) is a problem, as in the review; a Medium or Low one is listed for the person signing off
		if (pins && !PLACEHOLDER.test(String(doc.chip))) {
			const { ctx, assigns } = readPinmux(read(f) ?? '', f);
			for (const x of lintPins(assigns, ctx))
				if (x.severity === 'High') say(f, `GPIO ${x.pin}: ${x.message} (${x.rule}; ${x.fix})`);
				else pinNotes.push(`${f}: ${x.severity}: ${x.message} (${x.rule})`);
		}
	}

	// power_budget.yaml
	const power = yaml('power_budget.yaml');
	const summary = { requirements: reqs.size, boards: [...boards.keys()], pins: 0, pinNotes, adrs: 0, interfaces: [], threats: 0 };
	for (const b of boards.values()) summary.pins += Object.keys(b.pins).length;
	if (power) {
		const f = 'power_budget.yaml';
		const supply = power.supply ?? {};
		const headroom = supply.min_headroom_pct;
		if (!num(headroom) || headroom < 0 || headroom >= 100) say(f, 'supply.min_headroom_pct must be a percentage below 100');
		const usable = (ma) => ma * (1 - (num(headroom) ? headroom : 0) / 100);
		const rails = new Map();
		for (const r of list(power.rails)) {
			if (!text(r?.id)) say(f, 'a rail has no id');
			else if (rails.has(r.id)) say(f, `rail ${r.id} is listed twice`);
			else rails.set(r.id, r);
			if (!num(r?.volts) || r.volts <= 0) say(f, `rail ${r?.id}: volts must be a positive number`);
			if (!num(r?.max_ma) || r.max_ma <= 0) say(f, `rail ${r?.id}: max_ma must be a positive number`);
		}
		for (const r of rails.values()) if (r.from !== undefined && !rails.has(r.from)) say(f, `rail ${r.id} is fed from unknown rail ${r.from}`);
		const consumers = list(power.consumers);
		if (!consumers.length) say(f, 'consumers is an empty list');
		const peakOn = new Map();
		let average = 0;
		let peak = 0;
		for (const c of consumers) {
			const at = c?.id ?? 'a consumer';
			if (!text(c?.id)) say(f, 'a consumer has no id');
			if (!rails.has(c?.rail)) say(f, `${at}: rail ${c?.rail} is not listed under rails`);
			if (boards.size && !boards.has(c?.board)) say(f, `${at}: board ${c?.board} has no pinmux file`);
			if (!reqs.has(c?.requirement)) say(f, `${at}: requirement ${c?.requirement} is not in requirements.yaml`);
			for (const k of ['typical_ma', 'peak_ma']) if (!num(c?.[k]) || c[k] < 0) say(f, `${at}: ${k} must be a number of mA`);
			if (num(c?.typical_ma) && num(c?.peak_ma) && c.peak_ma < c.typical_ma) say(f, `${at}: peak_ma is below typical_ma`);
			if (!num(c?.duty_pct) || c.duty_pct < 0 || c.duty_pct > 100) say(f, `${at}: duty_pct must be 0 to 100`);
			if (num(c?.typical_ma) && num(c?.duty_pct)) average += (c.typical_ma * c.duty_pct) / 100;
			if (num(c?.peak_ma)) {
				peak += c.peak_ma;
				peakOn.set(c.rail, (peakOn.get(c.rail) ?? 0) + c.peak_ma);
			}
		}
		// a rail carries its own consumers and every rail fed from it, at their peaks together
		const load = (id, seen = new Set()) => {
			if (seen.has(id)) return 0;
			seen.add(id);
			let sum = peakOn.get(id) ?? 0;
			for (const r of rails.values()) if (r.from === id) sum += load(r.id, seen);
			return sum;
		};
		for (const r of rails.values())
			if (num(r.max_ma) && load(r.id) > usable(r.max_ma))
				say(f, `rail ${r.id}: ${round(load(r.id))} mA at peak is over ${r.max_ma} mA less ${headroom}% headroom`);
		const efficiency = num(supply.efficiency_pct) && supply.efficiency_pct > 0 ? supply.efficiency_pct / 100 : 1;
		const drawn = average / efficiency;
		if (!num(supply.budget_ma) || supply.budget_ma <= 0) say(f, 'supply.budget_ma must be the peak current the source can give');
		else if (peak > usable(supply.budget_ma))
			say(f, `${round(peak)} mA of peaks together is over the supply's ${supply.budget_ma} mA less ${headroom}% headroom`);
		summary.averageMa = round(drawn);
		summary.peakMa = round(peak);
		if (supply.battery_mah !== undefined) {
			if (!num(supply.battery_mah) || supply.battery_mah <= 0) say(f, 'supply.battery_mah must be a positive number');
			else if (drawn > 0) {
				const hours = usable(supply.battery_mah) / drawn;
				summary.batteryHours = round(hours);
				if (num(supply.battery_hours_min) && hours < supply.battery_hours_min)
					say(f, `${round(hours)} h on a charge (with ${headroom}% headroom) is below battery_hours_min ${supply.battery_hours_min}`);
			}
		}
	}

	// adr/NNNN-title.md in MADR form
	const adrs = filesIn(path.join(dir, 'adr'), /\.md$/);
	if (!adrs.length) say('adr/', 'no decision record');
	for (const name of adrs) {
		const f = `adr/${name}`;
		if (!/^\d{4}-[a-z0-9-]+\.md$/.test(name)) say(f, 'name it NNNN-title-in-kebab-case.md');
		const t = read(f) ?? '';
		let fm = null;
		try {
			fm = frontMatter(t);
		} catch (e) {
			say(f, `front matter is not valid YAML (${e.message})`);
		}
		if (!fm) say(f, 'no front matter (status, date)');
		else {
			if (!ADR_STATUS.includes(fm.status)) say(f, `status must be ${ADR_STATUS.join(', ')}`);
			if (!text(String(fm.date ?? ''))) say(f, 'no date');
		}
		for (const s of MADR_SECTIONS) if (!new RegExp(`^##\\s+${s}\\s*$`, 'mi').test(t)) say(f, `no "## ${s}" section`);
		summary.adrs++;
	}

	// architecture.md: a Mermaid diagram that names every board
	const arch = read('architecture.md');
	if (arch !== null) {
		const m = /```mermaid\n([\s\S]*?)```/.exec(arch);
		if (!m) say('architecture.md', 'no ```mermaid diagram');
		else {
			if (!/^\s*(C4Context|C4Container|C4Component|flowchart|graph)\b/m.test(m[1]))
				say('architecture.md', 'the diagram is not a C4 or flowchart diagram');
			for (const b of boards.keys())
				if (!new RegExp(`\\b${b.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(m[1]))
					say('architecture.md', `the diagram does not show board ${b}`);
		}
	}

	// icd/*.md: an interface id, and signals that are pins of a board's pinmux
	const icds = filesIn(path.join(dir, 'icd'), /\.md$/);
	if (!icds.length) say('icd/', 'no interface control document');
	for (const name of icds) {
		const f = `icd/${name}`;
		const t = read(f) ?? '';
		const id = /^Interface:\s*`?([A-Z][A-Z0-9-]+)`?\s*$/m.exec(t)?.[1];
		if (!id) say(f, 'no "Interface: IF-NAME" line');
		else if (summary.interfaces.includes(id)) say(f, `interface ${id} has two documents`);
		else summary.interfaces.push(id);
		const rows = tableRows(t, 'Signals');
		for (const r of rows ?? []) {
			const b = boards.get(r.Board);
			if (!b) {
				say(f, `signal ${r.Signal}: board ${r.Board} has no pinmux file`);
				continue;
			}
			const pin = b.pins[String(r.GPIO)];
			if (!pin) say(f, `signal ${r.Signal}: GPIO ${r.GPIO} is not in ${b.file}`);
			else {
				if (pin.signal !== r.Signal) say(f, `signal ${r.Signal}: ${b.file} names GPIO ${r.GPIO} ${pin.signal ?? '(no signal)'}`);
				if (r.Direction && pin.direction !== r.Direction)
					say(f, `signal ${r.Signal}: direction ${r.Direction}, but ${b.file} says ${pin.direction}`);
			}
		}
	}

	// threat-model.md: a STRIDE table that covers every category and every interface
	const tm = read('threat-model.md');
	if (tm !== null) {
		const rows = tableRows(tm, 'Threats') ?? [];
		if (!rows.length) say('threat-model.md', 'no table under "## Threats"');
		const seen = new Set();
		for (const r of rows) {
			const cat = STRIDE.find((s) => s.toLowerCase() === String(r.STRIDE ?? '').toLowerCase());
			if (!cat) say('threat-model.md', `${r.ID || 'a row'}: STRIDE must be one of ${STRIDE.join(', ')}`);
			else seen.add(cat);
			if (!text(r.Mitigation)) say('threat-model.md', `${r.ID || 'a row'} has no mitigation`);
			if (!/^(low|medium|high)\b/i.test(String(r['Residual risk'] ?? '')))
				say('threat-model.md', `${r.ID || 'a row'}: residual risk must start low, medium or high`);
		}
		for (const s of STRIDE) if (rows.length && !seen.has(s)) say('threat-model.md', `no threat of the ${s} kind`);
		const assets = rows.map((r) => String(r['Asset or interface'] ?? ''));
		for (const id of summary.interfaces) if (!assets.some((a) => a.includes(id))) say('threat-model.md', `interface ${id} has no threat listed`);
		summary.threats = rows.length;
	}

	// nothing left for the plan to fill in
	if (fs.existsSync(dir))
		for (const f of walk(dir)) {
			const t = fs.readFileSync(path.join(dir, f), 'utf8');
			if (PLACEHOLDER.test(t)) say(f, 'still holds FILL-IN placeholders');
		}

	return { ok: problems.length === 0, problems, summary };
}

// Copies the template, refusing to overwrite: a plan already in the folder is a person's work.
export function copyTemplate(to, from = TEMPLATE_DIR) {
	const files = walk(from);
	const taken = files.filter((f) => fs.existsSync(path.join(to, f)));
	if (taken.length) throw new Error(`${to} already holds ${taken.join(', ')}: move them or pick another folder`);
	for (const f of files) {
		fs.mkdirSync(path.dirname(path.join(to, f)), { recursive: true });
		fs.copyFileSync(path.join(from, f), path.join(to, f));
	}
	return files;
}

function usage() {
	console.error('usage: device-plan.mjs copy --to DIR | check --dir DIR');
	process.exit(3);
}

if (isMain(import.meta.url)) {
	const [cmd, ...rest] = process.argv.slice(2);
	const a = {};
	for (let i = 0; i < rest.length; i += 2) {
		if (!rest[i]?.startsWith('--') || rest[i + 1] === undefined) usage();
		a[rest[i].slice(2)] = rest[i + 1];
	}
	try {
		if (cmd === 'copy' && a.to) console.log(JSON.stringify({ copied: copyTemplate(path.resolve(a.to)) }));
		else if (cmd === 'check' && a.dir) {
			const r = checkPlan(path.resolve(a.dir));
			console.log(JSON.stringify(r));
			process.exit(r.ok ? 0 : 1);
		} else usage();
	} catch (e) {
		console.error(`device-plan: ${e.message}`);
		process.exit(1);
	}
}
