import path from 'node:path';
import { PLUGIN_ROOT, qaCommand } from './plugin-root.mjs';
import { FACTORY_AGENT } from './run-context.mjs';

// Whether the stop is the end of a build phase, the one that hands over to review: build.done is then checked against the
// repository (checksBuild), not just for existing.
export const checksBuild = (run) => (!run.role || run.role === 'builder') && run.until === 'build';

// Whether the gate may write blocked.json for a run it lets go unfinished: for every role. The scheduler's wait (handoff.mjs
// handedOff) reads blocked.json first for every phase, a review included, so a reviewer that gave up is heard at once instead of
// being waited on until the stall window runs out. A reviewer still cannot stop early by writing one: its stop condition is its
// review record alone (decide, below).
export const mayRecordBlock = () => true;

// Where the gate moves a build.done it refuses. The scheduler's wait loop looks for build.done, so a refused one left in place
// could be read as a hand-off while the builder is still told to work.
export const REFUSED = 'build.refused';

// The role a dispatched factory agent works as, from its agent type ('dev-factory:factory-builder' is a builder), or null for any
// other type, including none.
export const agentRoleOf = (agentType) => (typeof agentType === 'string' ? FACTORY_AGENT.exec(agentType)?.[2] ?? null : null);

// Whether this agent's stop is the run's. The scheduler takes a hand-off and then moves the run to another role in run.json, so a
// builder stopping after that must not be judged by, counted against or given a block for the new role's finish line. An agent
// whose role cannot be told (no type, or not a factory agent) is gated exactly as before.
export const ownsRun = (agentType, run) => {
	const role = agentRoleOf(agentType);
	return role === null || role === (run.role ?? 'builder');
};

// Decides whether a factory agent may stop. Pure: the caller supplies what exists on disk.
//   has(file)        whether .dev-factory/<file> exists
//   head             the worktree's HEAD sha (reviewers)
//   debug            result of debug-lib status() for the worktree; recordedAll and openAll include validate rounds, capturePending
//                    says a capture request (qa.mjs debug request-capture) is waiting for the board
//   build            { problems } from qa.mjs buildReadyProblems, for a build phase whose build.done exists; left out, the file alone ends it
//   hil              { verdicts }: how many walks on a board flasher.mjs has closed (.dev-factory/hil/verdicts.json), for a flasher
//   root             the run's worktree: every qa.mjs command a nudge names carries --worktree with it, since several agents can be
//                    bound at once and a command without it may not find this one's tree
// Returns { finished, next, unmet }: next is the instruction for the agent, unmet the short statement of what is missing that a
// person reads when the gate gives up.
export function decide({
	run,
	has,
	head = '',
	debug = { rounds: 0, open: [], hasRootCause: false },
	build = null,
	root = null,
	hil = { verdicts: 0 },
}) {
	const qa = (sub) => qaCommand(root ? `${sub} --worktree "${root}"` : sub);
	if (run.role === 'reviewer' && run.axis === 'peer' && ['find', 'verify'].includes(run.stage)) {
		// the peer step's first two stages end on their own file at HEAD; only the recheck stage records the axis
		return {
			finished: has(`review/peer/${head}-${run.stage}.json`),
			next: `Finish the peer ${run.stage} stage by recording it: ${qa('review stage')} --stage ${run.stage} --head ${head.slice(0, 12)} --findings '[...]'.`,
			unmet: `no peer ${run.stage} stage recorded at ${head.slice(0, 9)}`,
		};
	}
	if (run.role === 'reviewer') {
		return {
			finished: has(`review/${head}-${run.axis}.json`),
			next: `Finish by recording the ${run.axis} review: ${qa('review record')} --axis ${run.axis} --head ${head.slice(0, 12)} --summary "..." --findings '[...]'.`,
			unmet: `no ${run.axis} review recorded at ${head.slice(0, 9)}`,
		};
	}
	if (run.role === 'promoter') {
		return {
			finished: has('blocked.json') || has('promote.done'),
			next: `Finish: ${qa('promote check')} must pass, then push, open the draft PR and write .dev-factory/promote.done containing the PR URL, or write .dev-factory/blocked.json {"reason","decision"}.`,
			unmet: 'no promote.done',
		};
	}
	if (run.role === 'improver') {
		return {
			finished: has('blocked.json') || has('improve.done'),
			next: 'Finish: run the tests, Prettier, the vocabulary lint (on the worktree) and claude plugin validate, push the branch, open the draft PR, then write .dev-factory/improve.done containing the PR URL, or write .dev-factory/blocked.json {"reason","decision"}.',
			unmet: 'no improve.done',
		};
	}
	if (run.role === 'researcher' && run.purpose === 'criteria') {
		return {
			finished: has('blocked.json') || has(`../docs/plans/${run.key}/criteria.md`),
			next: `Write docs/plans/${run.key}/criteria.md: an ASSUMED: heading with the acceptance criteria you assume as list items, then a QUESTIONS: heading with what a person should confirm as list items ("- none" when there is nothing), or write .dev-factory/blocked.json {"reason","decision"}.`,
			unmet: `no docs/plans/${run.key}/criteria.md`,
		};
	}
	if (run.role === 'researcher') {
		return {
			finished: has('blocked.json') || has(`../docs/plans/${run.key}/research.md`),
			next: `Write docs/plans/${run.key}/research.md (Summary, Sources, Gaps, Confidence), or write .dev-factory/blocked.json {"reason","decision"}.`,
			unmet: `no docs/plans/${run.key}/research.md`,
		};
	}
	if (run.role === 'flasher') {
		// a walk is closed by flasher.mjs verdict, whatever it found: infra_error included, which the scheduler counts, not the flasher
		const flasher = (sub) => `node "${path.join(PLUGIN_ROOT, 'scripts', 'flasher.mjs')}" ${sub}${root ? ` --worktree "${root}"` : ''}`;
		if (run.hilMode === 'capture')
			return {
				finished: has('blocked.json') || (hil.verdicts ?? 0) > (run.hilBefore ?? 0),
				next: `Finish the capture for the debugger: run each requested case with ${flasher('case')} --case <slug> --test <path> (no qa.mjs run: a capture is not QA), then close it with ${flasher('verdict')}, or ${flasher('block')} --reason "...".`,
				unmet: 'no capture walk closed on the board',
			};
		return {
			finished: has('blocked.json') || (hil.verdicts ?? 0) > (run.hilBefore ?? 0),
			next: `Finish the walk on the board: run each fw case with ${flasher('case')} --case <slug> --test <path>, record each result that is not infra_error with ${qa('record')}, then close the walk with ${flasher('verdict')}, or ${flasher('block')} --reason "...".`,
			unmet: 'no walk closed on the board',
		};
	}
	if (run.role === 'debugger') {
		const recorded = debug.recordedAll ?? debug.recorded;
		const stillOpen = debug.openAll ?? debug.open;
		const done = recorded > (run.debugBefore ?? 0) && stillOpen.length === 0;
		// a capture request is a hand-off: the scheduler walks the cases on the board and dispatches the debugger again with the logs
		return {
			finished: has('blocked.json') || done || !!debug.capturePending,
			next: `Finish the debug round: ${qa('debug open')}, run a red-capable loop with ${qa('debug run')}, then ${qa('debug record')} (root cause, evidence, fix plan), ask for a capture from the board with ${qa('debug request-capture')} --id N --case <slug> --reason "..." (environment.type hil only), or ${qa('debug block')} --reason "...".`,
			unmet: 'no debug round recorded',
		};
	}
	if (run.until === 'build') {
		const bugNeedsCause = run.kind === 'bug' && !debug.hasRootCause;
		const problems = build?.problems ?? [];
		const buildDone = has('build.done') && !bugNeedsCause && problems.length === 0;
		const setAside = `It was set aside as .dev-factory/${REFUSED}`;
		let next = `Finish the environment, implement and qa phases, commit, then write .dev-factory/build.done containing the QA head and check it with ${qa('build-ready')}, or write .dev-factory/needs_debug.json (stuck, bug ticket) or .dev-factory/blocked.json {"reason","decision"}.`;
		let unmet = 'no build.done';
		if (bugNeedsCause && has('build.done')) {
			next = `This is a bug ticket: build.done is not accepted until a root cause is recorded (${qa('debug status')}). ${setAside}. Write .dev-factory/needs_debug.json {"test","attempts","lastError"} so the scheduler can run the debugger, or write blocked.json.`;
			unmet = 'a bug ticket with no recorded root cause';
		} else if (has('build.done') && problems.length) {
			next = `build.done is not accepted yet: ${problems.join('; ')}. ${setAside}: fix that, write .dev-factory/build.done again with the QA head and check it with ${qa('build-ready')}, or write .dev-factory/blocked.json {"reason","decision"} if it cannot be fixed.`;
			unmet = problems.join('; ');
		}
		return { finished: has('blocked.json') || has('needs_debug.json') || buildDone, next, unmet };
	}
	return {
		finished: has('blocked.json') || has('ship.done'),
		next: `Finish the ship phase: push, open the draft PR (or push to the existing one), attach the QA screenshots as evidence on the PR, run ${qa('verify')} --require-review true, then write .dev-factory/ship.done, or write .dev-factory/blocked.json {"reason","decision"}.`,
		unmet: 'no ship.done',
	};
}
