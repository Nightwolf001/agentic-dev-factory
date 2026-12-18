// The factory's task-source commands, for the sources a script can drive on its own (local, github). Jira and Notion
// are read here (`list`, and `comments` and `people` where the adapter has them) and written through their MCP servers: see
// skills/task-source.
//
//   tasks.mjs list   --state ready|inProgress|inReview|reviewed|done [--stale-minutes N]    JSON array of tasks
//                    [--label NAME] [--updated-within-minutes N]                           narrow it further
//                    [--not-label NAME] [--not-state STATE]                                exclude tasks with a label or in a state
//                    [--only-label NAME]                                                   that label instead of tasks.label (local, github)
//   tasks.mjs list   --unlabelled                                                          the ready tasks of this repository (Notion: its
//                    Project) without tasks.label, which no pass picks up; /dev-factory:status names them
//   tasks.mjs get    KEY                                                                    JSON task with body and comments
//   tasks.mjs comments KEY                                                                  [{id, author, created, body}] oldest first
//   tasks.mjs people KEY                                                                    {assignee, reporter}: who a question asks
//   tasks.mjs set-state KEY STATE                                                           move a task
//   tasks.mjs comment KEY --file F                                                          add a comment / activity line
//   tasks.mjs status KEY --run R --phase TEXT [--summary-file F] [--coverage-file F] [--evidence-file F]
//                    the run's one status comment (scripts/status-lib.mjs): edited while it is the task's newest comment, else a new
//                    one that carries the run's phases. Only the source's own account's comment is edited when it can say (self()).
//                    The section files pass the scrub rule or nothing is written. Prints {action, id}
//   tasks.mjs label  KEY --add NAME | --remove NAME
//   tasks.mjs link   KEY [--branch NAME|URL] [--pr URL] [--qa-verdict pass|fail|not applicable] [--evidence F,F]   record where the work is
//   tasks.mjs block  KEY --reason R --decision D|--decision-file F [--kind question|factory] [--assignee TAG] [--reporter TAG] [--progress-file F]
//                    label it blocked (and, for a question, with the question label), comment, return it to ready. The reason is the
//                    headline (cut at 280, "blocked" when missing), the decision its own line (whole, within the comment bound of
//                    comment-lib.mjs), the progress file's lines go under Done so far. Nothing changes when a file cannot be read
//   tasks.mjs unblock KEY                                                                   remove the blocked and question labels
//   tasks.mjs assumed [--except KEY] [--pass N]   the open tasks built on assumed criteria (tasks.confirmLabel, not done), less
//                    KEY (a task claimed again is not counted against itself), against caps.maxAssumed with N tasks already assumed
//                    or proposed in this pass: {count, keys, pass, cap, atCap}
//   tasks.mjs create --title T --file BODY [--type TYPE] [--blocked-by K,K] [--parent KEY]  prints {"key"}
//                    [--auto-merge]   add autoMerge.label too: only when the person said yes while planning
//                    [--labels L,L]   replace the default tasks.label; --labels '' files a task no pass picks up
//   tasks.mjs init                                                                          create the labels or the folder
//
// Exit codes: 0 ok, 1 failure, 3 usage, 4 the active source is written through its MCP server, 21 a read that needs credentials this
// machine lacks (an empty list would be a wrong answer, not an empty queue).
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { compose } from './comment-lib.mjs';
import { get, load } from './config.mjs';
import { isMain } from './is-main.mjs';
import { loadTrackerEnv } from './state-env.mjs';
import { STATES } from './sources/common.mjs';
import { SECTIONS, scrubSections, updateStatus } from './status-lib.mjs';
import { SCRIPTED, makeSource, missingCredentials } from './sources/index.mjs';
import { NOT_MINE } from './sources/notion.mjs';

export const PHASE_PREFIX = '[dev-factory]';

function parse(argv) {
	const a = { _: [] };
	for (let i = 0; i < argv.length; i++) {
		if (argv[i].startsWith('--')) a[argv[i].slice(2)] = argv[i + 1]?.startsWith('--') || argv[i + 1] === undefined ? true : argv[++i];
		else a._.push(argv[i]);
	}
	return a;
}

const repoUrl = () => execFileSync('gh', ['repo', 'view', '--json', 'url', '--jq', '.url'], { encoding: 'utf8' }).trim();
const resolveRepoUrl = async () => repoUrl();
// A branch given by name becomes its GitHub URL; a URL is kept as it is.
export async function branchUrl(branch, resolve) {
	if (/^https?:\/\//.test(branch)) return branch;
	return `${(await resolve()).replace(/\/$/, '')}/tree/${branch}`;
}

// The label that approves a firmware secure-version bump (release.secureVersionLabel) is a person's decision: the bump burns an eFuse
// bit on every device that installs it. The factory never adds it, so this script, which is how the factory labels a task, refuses to.
function refuseApprovalLabel(cfg, labels) {
	let approval;
	try {
		approval = get('release.secureVersionLabel', { config: cfg }) ?? 'secure-version-approved';
	} catch {
		approval = 'secure-version-approved';
	}
	const want = String(approval ?? '')
		.trim()
		.toLowerCase();
	if (want && labels.some((l) => String(l).trim().toLowerCase() === want))
		throw Object.assign(
			new Error(`${approval} approves a secure-version bump, which burns an eFuse bit on every device; only a person adds it, in the tracker`),
			{ code: 3 },
		);
}

export async function run(argv, { cfg = load(), source, resolveRepoUrl: resolver = resolveRepoUrl, env = process.env, fetchImpl } = {}) {
	const [cmd, ...rest] = argv;
	const a = parse(rest);
	const name = get('tasks.source', { config: cfg });
	const src = source ?? makeSource(cfg, { env, ...(fetchImpl ? { fetchImpl } : {}) });
	// comments and people are reads: any source whose adapter has them answers them here
	const reads = ['comments', 'people'];
	const needsWrite = !['list', 'assumed', ...reads].includes(cmd);
	if (needsWrite && !source && !SCRIPTED.includes(name)) {
		const err = new Error(`tasks.source is ${name}: its tasks are written through the ${name} MCP server (see skills/task-source/${name}.md)`);
		err.code = 4;
		throw err;
	}
	const needState = (s) => {
		if (!STATES.includes(s)) throw Object.assign(new Error(`state must be one of ${STATES.join(', ')}`), { code: 3 });
		return s;
	};
	switch (cmd) {
		case 'list': {
			// Jira answers a search it is not allowed to run with an empty list, which reads as "no work". Without the credentials
			// the answer would be wrong, not empty: say so, with a code a script can tell apart.
			const missing = source ? null : missingCredentials(cfg, env);
			if (missing) throw Object.assign(new Error(`cannot list ${name} tasks: ${missing}`), { code: 21 });
			if (typeof a['only-label'] === 'string' && !['local', 'github'].includes(name))
				throw Object.assign(new Error(`--only-label works for the local and github sources; search ${name} by title instead`), { code: 3 });
			if (a.unlabelled && typeof a['only-label'] === 'string')
				throw Object.assign(new Error('--unlabelled and --only-label cannot be combined'), { code: 3 });
			const stale = a['stale-minutes'] !== undefined ? Number(a['stale-minutes']) : undefined;
			const within = a['updated-within-minutes'] !== undefined ? Number(a['updated-within-minutes']) : undefined;
			const tasks = await src.list({
				// --unlabelled lists the ready tasks without tasks.label unless --state names another state
				states: a.state ? [needState(a.state)] : a.unlabelled ? ['ready'] : undefined,
				...(a.unlabelled ? { unlabelled: true } : {}),
				staleMinutes: stale,
				label: typeof a.label === 'string' ? a.label : undefined,
				// --only-label lists the tasks carrying that label instead of tasks.label (local and github): the adopt task has no tasks.label
				onlyLabel: typeof a['only-label'] === 'string' ? a['only-label'] : undefined,
				notLabel: typeof a['not-label'] === 'string' ? a['not-label'] : undefined,
				notStates: typeof a['not-state'] === 'string' ? [needState(a['not-state'])] : undefined,
			});
			return tasks
				.filter((t) => typeof a.label !== 'string' || t.labels.includes(a.label))
				.filter((t) => typeof a['only-label'] !== 'string' || t.labels.includes(a['only-label']))
				.filter((t) => typeof a['not-label'] !== 'string' || !t.labels.includes(a['not-label']))
				.filter((t) => typeof a['not-state'] !== 'string' || t.state !== a['not-state'])
				.filter((t) => within === undefined || Date.now() - Date.parse(t.updated) <= within * 60000);
		}
		case 'assumed': {
			const pass = a.pass === undefined ? 0 : Number(a.pass);
			if (!Number.isInteger(pass) || pass < 0) throw Object.assign(new Error('assumed --pass needs a whole number'), { code: 3 });
			const missing = source ? null : missingCredentials(cfg, env);
			if (missing) throw Object.assign(new Error(`cannot list ${name} tasks: ${missing}`), { code: 21 });
			const label = get('tasks.confirmLabel', { config: cfg });
			const cap = Number(get('caps.maxAssumed', { config: cfg }) ?? 0);
			const same = (x) => String(x).toLowerCase() === String(label).toLowerCase();
			const keys = (await src.list({ label, notStates: ['done'] }))
				.filter((t) => t.state !== 'done' && (t.labels ?? []).some(same))
				.map((t) => t.key)
				.filter((k) => typeof a.except !== 'string' || k.toUpperCase() !== a.except.toUpperCase())
				.sort();
			return { count: keys.length, keys, pass, cap, atCap: keys.length + pass >= cap };
		}
		case 'get':
			return src.get(a._[0]);
		case 'comments':
		case 'people': {
			if (typeof src[cmd] !== 'function') {
				if (SCRIPTED.includes(name)) throw new Error(`${cmd} is not supported by the ${name} source`);
				throw Object.assign(new Error(`${name} ${cmd} are read through its MCP server`), { code: 4 });
			}
			const missing = source ? null : missingCredentials(cfg, env);
			if (missing) throw Object.assign(new Error(`cannot read ${name} ${cmd}: ${missing}`), { code: 21 });
			return src[cmd](a._[0]);
		}
		case 'set-state':
			await src.setState(a._[0], needState(a._[1]));
			return { ok: true };
		case 'comment':
			await src.comment(a._[0], fs.readFileSync(a.file, 'utf8').trim());
			return { ok: true };
		case 'status': {
			const key = a._[0];
			if (!key || typeof a.run !== 'string' || typeof a.phase !== 'string')
				throw Object.assign(new Error('status needs KEY, --run and --phase'), { code: 3 });
			if (typeof src.comments !== 'function') throw Object.assign(new Error(`${name} comments are read through its MCP server`), { code: 4 });
			// every file is read before anything is written
			const sections = {};
			for (const s of SECTIONS) if (typeof a[`${s}-file`] === 'string') sections[s] = fs.readFileSync(a[`${s}-file`], 'utf8');
			// the scrub rule for every task comment, applied here so a section file cannot skip it
			scrubSections(sections, get('telemetry.scrubPatterns', { config: cfg }) ?? []);
			// the account the source writes as, when it can say: a person's look-alike status comment is never edited
			const self = typeof src.self === 'function' ? await src.self().catch(() => null) : null;
			const next = updateStatus(await src.comments(key), { key, runId: a.run, phase: a.phase, sections, self });
			if (next.action === 'edit' && typeof src.editComment === 'function') {
				try {
					await src.editComment(key, next.id, next.body);
					return { action: 'edit', id: next.id };
				} catch (e) {
					// a comment the source may not rewrite (another author wrote it, or an older one the factory made through an
					// MCP server) is no reason to lose the phase: the same body goes in as a new comment, which is what a source
					// without editComment does anyway
					if (e?.code !== NOT_MINE) throw e;
				}
			}
			const made = await src.comment(key, next.body);
			return { action: 'create', id: made?.id ?? null };
		}
		case 'label':
			if (a.add) refuseApprovalLabel(cfg, [a.add]);
			if (a.add) await src.addLabel(a._[0], a.add);
			else if (a.remove) await src.removeLabel(a._[0], a.remove);
			else throw Object.assign(new Error('label needs --add or --remove'), { code: 3 });
			return { ok: true };
		case 'link': {
			const evidence =
				typeof a.evidence === 'string'
					? a.evidence
							.split(',')
							.map((f) => f.trim())
							.filter(Boolean)
					: [];
			const branch = typeof a.branch === 'string' ? await branchUrl(a.branch, resolver) : undefined;
			// the adapter says what it wrote and what it could not (a property the tracker lacks, a screenshot it refused): the caller
			// needs both, or a fact the task was meant to carry goes missing without a word
			const linked = await src.link(a._[0], {
				branch,
				pr: typeof a.pr === 'string' ? a.pr : undefined,
				qaVerdict: typeof a['qa-verdict'] === 'string' ? a['qa-verdict'] : undefined,
				evidence,
			});
			return { ok: true, ...(linked && typeof linked === 'object' ? linked : {}) };
		}
		case 'block': {
			// a question waits for a person's answer (and carries the question label, so it is not counted as a failure and a reply
			// wakes it); --kind factory is a block the factory cannot get past by being told something
			// Everything that can fail (the files, composing) happens before the first label goes on: a label without its comment
			// tells the person nothing. A missing --reason is not a reason to leave the task unblocked, so it reads "blocked".
			const key = a._[0];
			const kind = a.kind === 'factory' ? 'factory' : 'question';
			if (typeof a.decision === 'string' && typeof a['decision-file'] === 'string')
				throw Object.assign(new Error('give --decision or --decision-file, not both'), { code: 3 });
			// --decision-file: the decision as it is, so backticks and $(...) in an agent's words never pass through a shell
			const ask =
				typeof a['decision-file'] === 'string'
					? fs.readFileSync(a['decision-file'], 'utf8')
					: typeof a.decision === 'string'
						? a.decision
						: '';
			const progress =
				typeof a['progress-file'] === 'string'
					? fs
							.readFileSync(a['progress-file'], 'utf8')
							.split(/\r?\n/)
							.map((l) => l.trim())
							.filter(Boolean)
					: [];
			const people = typeof src.people === 'function' ? await src.people(key).catch(() => ({})) : {};
			const body = compose({
				kind,
				text: typeof a.reason === 'string' && a.reason.trim() ? a.reason : 'blocked',
				ask,
				progress,
				assignee: typeof a.assignee === 'string' ? a.assignee : people.assignee,
				reporter: typeof a.reporter === 'string' ? a.reporter : people.reporter,
			});
			await src.addLabel(key, get('tasks.blockedLabel', { config: cfg }));
			if (kind === 'question') await src.addLabel(key, get('tasks.questionLabel', { config: cfg }));
			await src.comment(key, body);
			await src.setState(key, 'ready');
			return { ok: true };
		}
		case 'unblock': {
			// the blocked and question labels come off (a person answered, or the task is done and the label is a leftover)
			const key = a._[0];
			const removed = [];
			for (const l of [get('tasks.blockedLabel', { config: cfg }), get('tasks.questionLabel', { config: cfg })]) {
				try {
					await src.removeLabel(key, l);
					removed.push(l);
				} catch {
					/* the task did not carry it */
				}
			}
			return { ok: true, removed };
		}
		case 'create': {
			if (!a.title || !a.file) throw Object.assign(new Error('create needs --title and --file'), { code: 3 });
			const blockedBy =
				typeof a['blocked-by'] === 'string'
					? a['blocked-by']
							.split(',')
							.map((s) => s.trim())
							.filter(Boolean)
					: [];
			if (typeof a.labels === 'string') refuseApprovalLabel(cfg, a.labels.split(','));
			// --auto-merge: the person said yes, while planning, to letting the scheduler merge this task's PR whatever its size. It adds
			// autoMerge.label to the task's labels (tasks.label, or those --labels names); never added without being asked for
			let labels =
				a.labels !== undefined
					? String(a.labels === true ? '' : a.labels)
							.split(',')
							.map((s) => s.trim())
							.filter(Boolean)
					: undefined;
			if (a['auto-merge'] !== undefined) {
				const am = String(get('autoMerge.label', { config: cfg }) ?? '').trim();
				if (!am) throw Object.assign(new Error('--auto-merge needs autoMerge.label: it is blank'), { code: 3 });
				labels = [...new Set([...(labels ?? [String(get('tasks.label', { config: cfg }) ?? '').trim()].filter(Boolean)), am])];
			}
			return src.create({
				title: a.title,
				body: fs.readFileSync(a.file, 'utf8'),
				type: typeof a.type === 'string' ? a.type : undefined,
				blockedBy,
				parent: typeof a.parent === 'string' ? a.parent : undefined,
				// --labels replaces the default tasks.label: an empty value files a task no pass picks up until a person labels it
				...(labels !== undefined ? { labels } : {}),
			});
		}
		case 'init':
			return src.init();
		default:
			throw Object.assign(
				new Error('usage: tasks.mjs list|get|comments|people|assumed|set-state|comment|status|label|block|unblock|create|init'),
				{
					code: 3,
				},
			);
	}
}

if (isMain(import.meta.url)) {
	// a command typed in a terminal has no scheduler to have loaded the tracker credentials from the state folder
	loadTrackerEnv();
	run(process.argv.slice(2))
		.then((r) => console.log(JSON.stringify(r)))
		.catch((e) => {
			console.error(`tasks: ${e.message}`);
			process.exit(Number.isInteger(e.code) ? e.code : 1); // a system error's code is a string such as ENOENT
		});
}
