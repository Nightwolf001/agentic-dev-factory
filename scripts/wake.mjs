// Event-driven wake-ups (scheduler.wake, off by default). An event only wakes the scheduled pass early: the pass still
// takes its lock, runs the preflight (frontier.mjs check, which fingerprints what it has already seen) and the usage gate,
// so a wake never starts a paid session the interval would not have started, and every cap still holds.
//
//   wake.mjs touch                                   write the time to <state>/wake (launchd WatchPaths watches that file)
//   wake.mjs filter --event NAME --event-file F      exit 0 when the event should wake the pass, 20 when not
//
// The factory acts through its owner's login, so the actor cannot tell the factory's events from a person's. A comment the
// factory wrote carries a [dev-factory] marker line (comment-lib writes one, and defangs any a person's text holds), so a
// comment with a marker line does not wake; labels and edits do, and a wake the factory caused ends at the preflight.
// Nothing here deletes the wake file: a delete would fire WatchPaths again.
import fs from 'node:fs';
import path from 'node:path';
import { markerOf } from './comment-lib.mjs';
import { get, load } from './config.mjs';
import { stateDir } from './frontier.mjs';
import { isMain } from './is-main.mjs';

export const SKIP = 20;

const COMMENT_EVENTS = {
	issue_comment: (p) => p?.comment,
	pull_request_review_comment: (p) => p?.comment,
	pull_request_review: (p) => p?.review,
};
const ALWAYS = ['pull_request', 'issues', 'schedule', 'workflow_dispatch'];
const NOT_FAILED = ['success', 'neutral', 'skipped'];
// Who may wake a pass with a comment: people with a role in the repository. GitHub sends author_association with every comment and
// review; a payload without it (a hand-made one) is judged by its body alone.
export const WAKE_ASSOCIATIONS = ['OWNER', 'MEMBER', 'COLLABORATOR'];
// The workflow cloud init writes: its own runs never wake it.
export const TICK_WORKFLOW = 'dev-factory tick';

// Whether an event (a GitHub event name and its payload) should wake the pass. -> { wake, why }
export function shouldWake(event, payload) {
	if (Object.hasOwn(COMMENT_EVENTS, event ?? '')) {
		const c = COMMENT_EVENTS[event](payload);
		if (markerOf(c?.body)) return { wake: false, why: 'the factory wrote this comment (it carries a [dev-factory] marker line)' };
		const assoc = c?.author_association;
		if (assoc !== undefined && !WAKE_ASSOCIATIONS.includes(String(assoc).toUpperCase()))
			return { wake: false, why: `the author (${assoc}) is not an owner, member or collaborator of the repository` };
		return { wake: true, why: `${event} by a person` };
	}
	if (event === 'workflow_run') {
		const r = payload?.workflow_run ?? {};
		if (payload?.action !== 'completed' && r.status !== 'completed') return { wake: false, why: 'the workflow run has not completed' };
		if (r.name === TICK_WORKFLOW) return { wake: false, why: 'the factory’s own workflow' };
		const c = String(r.conclusion ?? '').toLowerCase();
		if (!c || NOT_FAILED.includes(c)) return { wake: false, why: `the workflow run ended ${c || 'with no conclusion'}` };
		return { wake: true, why: `the workflow run ${r.name ?? ''} ended ${c}`.replace(/\s+/g, ' ') };
	}
	if (event === 'check_suite') {
		const s = payload?.check_suite ?? {};
		if (payload?.action !== 'completed' && s.status !== 'completed') return { wake: false, why: 'the check suite has not completed' };
		const c = String(s.conclusion ?? '').toLowerCase();
		if (!c || NOT_FAILED.includes(c)) return { wake: false, why: `the check suite ended ${c || 'with no conclusion'}` };
		return { wake: true, why: `the check suite ended ${c}` };
	}
	if (ALWAYS.includes(event)) return { wake: true, why: `${event}: the preflight decides whether anything is new` };
	return { wake: false, why: `${event || 'no event'} is not an event the factory acts on` };
}

export const wakeFile = (env = process.env) => path.join(stateDir(env), 'wake');

function args(argv) {
	const out = { _: [] };
	for (let i = 0; i < argv.length; i++) {
		if (argv[i].startsWith('--')) out[argv[i].slice(2)] = argv[++i];
		else out._.push(argv[i]);
	}
	return out;
}

function main() {
	const a = args(process.argv.slice(2));
	if (a._[0] === 'touch') {
		const file = wakeFile();
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, `${new Date().toISOString()}\n`);
		const on = get('scheduler.wake', { config: load() }) === true;
		console.log(`wake: wrote ${file}${on ? '' : ' (scheduler.wake is off: the scheduler does not watch it, the next interval runs as usual)'}`);
		return;
	}
	if (a._[0] === 'filter' && a.event && a['event-file']) {
		const payload = JSON.parse(fs.readFileSync(a['event-file'], 'utf8'));
		const { wake, why } = shouldWake(a.event, payload);
		console.log(`wake: ${wake ? 'wake' : 'skip'}: ${why}`);
		process.exit(wake ? 0 : SKIP);
	}
	console.error('usage: wake.mjs touch | filter --event NAME --event-file F');
	process.exit(3);
}

if (isMain(import.meta.url)) {
	try {
		main();
	} catch (e) {
		console.error(`wake: ${e.message}`);
		process.exit(1);
	}
}
