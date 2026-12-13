import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { readReference } from './reference.mjs';

const read = (f) => fs.readFileSync(new URL(`../commands/${f}`, import.meta.url), 'utf8');
// A step the tick reads only when its condition holds lives in references/tick/<name>.md. A test about such a step reads that
// file; which steps are references, that each is named with its condition, and that the move was a cut and not a copy, are
// checked by the three tests at the end of this file.
const ref = (name) => fs.readFileSync(new URL(`../references/tick/${name}`, import.meta.url), 'utf8');
const FILES = ['build.md', 'quick.md', 'tick.md'];
const spans = (text) => [...text.matchAll(/`([^`]+)`/g)].map((m) => m[1]);

// A worktree cut from a base that lacks the plugin has no dev-factory/ folder, so a command run from inside it cannot find the scripts.
test('no command tells the session to cd into the worktree', () => {
	for (const f of FILES) assert.doesNotMatch(read(f), /change into (the worktree|it)\b|\bcd <worktree>/i, f);
});

test('every worktree-scoped script call names its worktree instead of relying on the current directory', () => {
	const scoped = /e2e-env\.sh (up|down|verify)\b|qa\.mjs (verify|mark-na|start|review status|debug status)\b/;
	for (const f of FILES) {
		for (const span of spans(read(f)).filter((s) => /^(node|bash) /.test(s) && scoped.test(s)))
			assert.match(span, /--worktree /, `${f}: ${span}`);
	}
});

// The interactive build used to leave the task where it was ("the scheduled pass owns transitions"), so the board showed work in progress as ready.
test('the interactive build moves the task through the workflow like the scheduled pass does', () => {
	const build = read('build.md');
	assert.doesNotMatch(build, /do not transition the (jira )?(issue|task)/i);
	assert.match(build, /SET it `inProgress`/, 'claims the task');
	assert.match(build, /SET it `inReview`/, 'moves it to review once the PR is open');
	assert.match(build, /tick\.md.*section 6|section 6.*tick\.md/s, 'a blocked build follows the same blocked path as a scheduled pass');
});

test('no command or skill assumes a particular tracker, organisation or host', () => {
	const dirs = ['commands', 'skills', 'agents'];
	const files = dirs.flatMap((d) =>
		fs
			.readdirSync(new URL(`../${d}/`, import.meta.url), { recursive: true, withFileTypes: true })
			.filter((e) => e.isFile() && e.name.endsWith('.md'))
			.map((e) => path.join(e.parentPath ?? e.path, e.name)),
	);
	assert.ok(files.length > 20);
	for (const f of files) {
		const text = fs.readFileSync(f, 'utf8');
		assert.doesNotMatch(text, /olarm|atlassian\.net\/browse|PLAT-000|OAPP|jira\.statuses|jira\.label|jira\.projects/i, f);
		// Jira may be named only by the commands that say how each source differs, and by the Jira source file
		if (!/task-source|setup\.md|plan\.md|tick\.md|improve|ship|validate|status\.md/.test(f)) assert.doesNotMatch(text, /\bJira\b/, f);
	}
});

test('every command that touches tasks points at the task-source skill instead of a tracker', () => {
	for (const f of ['tick.md', 'build.md', 'plan.md', 'improve.md']) assert.match(read(f), /task-source/, f);
	// status.md reads no task at all: scripts/status-report.mjs asks the source, so the command needs neither the skill nor a tracker
	assert.doesNotMatch(read('status.md'), /task-source|notion|jira|LIST /i);
});

test('plan sizes the work from a quick change to an initiative and keeps blockers in the description', () => {
	const plan = read('plan.md');
	for (const word of ['Quick change', 'Single task', 'Feature', 'Initiative', 'Blocked by:']) assert.match(plan, new RegExp(word), word);
});

test('plan --device writes the template, checks it, and opens it for sign-off with every slice blocked by the sign-off task', () => {
	const plan = read('plan.md');
	for (const needle of [
		'--device',
		'scripts/device-plan.mjs" copy --to <worktree>/<folder>',
		'scripts/device-plan.mjs" check --dir <worktree>/<folder>',
		'config.mjs" get plan.signOffLabel',
		'--labels <signOffLabel>',
		'--blocked-by <SIGNOFF-KEY>',
		'--label <signOffLabel>',
		'gh pr create --draft --title "Docs: device plan for <name>"',
	])
		assert.ok(plan.includes(needle), needle);
	assert.match(plan, /Never add `autoMerge\.label`, and never mark it ready/);
	assert.match(plan, /Never put the sign-off key in the title or after closes, fixes or resolves/);
	assert.match(read('tick.md'), /`plan\.signOffLabel`[^\n]*refused by the script[^\n]*never remove that label/);
});

test('every run that starts an environment ends with the clean-up script, whatever the outcome', () => {
	for (const f of ['tick.md', 'build.md', 'quick.md']) assert.match(read(f), /scripts\/cleanup\.mjs" --worktree <worktree>/, f);
});

// Settings live in layers the factory writes through the settings page; a command that wrote the files itself would skip the checks
// (a required server cannot be off, a secret goes to .env.local only) and the sync that makes Claude match.
test('setup.md names settings set, mcp sync and plugins sync and never .mcp.json as something to write', () => {
	const setup = read('setup.md');
	for (const needle of [
		'scripts/settings.mjs" set',
		'set secret:',
		'scripts/mcp.mjs" sync',
		'scripts/plugins.mjs" sync',
		'scripts/project-dir.mjs" migrate',
		'defaultScope',
		'claude plugin install dev-factory@dev-factory --scope user',
		'all projects',
		'this project',
	])
		assert.ok(setup.includes(needle), needle);
	for (const line of setup.split('\n').filter((l) => l.includes('.mcp.json')))
		assert.match(line, /never|legacy|do not|not copied|not a/i, `${line}: .mcp.json is something to read, not to write`);
	assert.doesNotMatch(setup, /mcp\.mjs" (enable|connect)/, 'servers are chosen through the settings page, one scope each');
});

test('a secret reaches .env.local through standard input and never through the conversation or the command line', () => {
	const setup = read('setup.md');
	assert.match(setup, /standard input/);
	assert.match(setup, /never (echo|print|write)[^.]*\b(value|secret)/i);
	assert.match(setup, /`!`/, 'a value the person would otherwise type into the conversation is run by them with !');
});

test('setup.md tells a routine what it cannot have, and every settings command in it is a whole command', () => {
	const setup = read('setup.md');
	assert.match(setup, /carries only the project layer/);
	assert.match(setup, /`jira` server[^.]*launcher[^.]*routine/);
	assert.match(setup, /claude\.ai Atlassian connector/);
	assert.match(setup, /used by the routine/);
	for (const span of spans(setup).filter((s) => /settings\.mjs/.test(s)))
		assert.match(
			span,
			/^(node "\$\{CLAUDE_PLUGIN_ROOT\}\/scripts\/settings\.mjs"|! pbpaste \| node "\$\{CLAUDE_PLUGIN_ROOT\}\/scripts\/settings\.mjs")/,
			span,
		);
});

test('the Jira server choice is asked only for a Jira task source, and the two servers are named', () => {
	const setup = read('setup.md');
	assert.match(setup, /tasks\.source[^.\n]*jira[^\n]*`jira`[^\n]*`atlassian`/i);
});

// A repository's settings moved to .devfactory/config.json; the old file is read for one release, so a line may name it only to say so.
test('no command, skill or agent points at the old settings files except to call them legacy', () => {
	const files = ['commands', 'skills', 'agents'].flatMap((d) =>
		fs
			.readdirSync(new URL(`../${d}/`, import.meta.url), { recursive: true, withFileTypes: true })
			.filter((e) => e.isFile() && e.name.endsWith('.md'))
			.map((e) => path.join(e.parentPath ?? e.path, e.name)),
	);
	for (const f of files)
		for (const line of fs
			.readFileSync(f, 'utf8')
			.split('\n')
			.filter((l) => /dev-factory\.(config\.json|qa\.yaml)/.test(l)))
			assert.match(line, /legacy|old location|migrate/i, `${f}: ${line.slice(0, 120)}`);
});

// The scheduler is the only thing that may merge, and only through automerge.mjs; if the tick stopped calling it, or the reference stopped
// describing it, a person who turned `autoMerge.enabled` on would get nothing, or would not know what it does.
test('the tick runs auto-merge only when it is on, and the reference documents the section and every autoMerge setting', () => {
	const tick = read('tick.md');
	assert.ok(tick.includes('scripts/automerge.mjs" run'), 'the tick runs the auto-merge script');
	assert.ok(tick.includes('get autoMerge.enabled'), 'the tick reads the master switch first');
	const config = JSON.parse(fs.readFileSync(new URL('../config.json', import.meta.url), 'utf8'));
	const reference = readReference();
	const stacking = readReference('stacking');
	assert.match(stacking, /^## Auto-merge$/m);
	// the section only, up to the next heading of its level, so a mention elsewhere does not count
	const from = stacking.indexOf('\n## Auto-merge\n');
	const section = stacking.slice(from + 1, stacking.indexOf('\n## ', from + 1) === -1 ? undefined : stacking.indexOf('\n## ', from + 1));
	for (const key of Object.keys(config.autoMerge)) {
		assert.ok(section.includes(`autoMerge.${key}`), `the Auto-merge section names autoMerge.${key}`);
		assert.match(reference, new RegExp(`^\\|\\s*\`autoMerge\\.${key}\`\\s*\\|`, 'm'), `the Pull requests table has a row for autoMerge.${key}`);
	}
	assert.match(fs.readFileSync(new URL('../README.md', import.meta.url), 'utf8'), /scripts\/automerge\.mjs/, 'the README names the script');
});

// A task is `reviewed` as soon as its PR is approved, which can be a pass before the PR can merge; the tick must still offer it to the script.
test('the auto-merge step also considers reviewed tasks whose PR is still open', () => {
	const tick = read('tick.md');
	const start = tick.indexOf('-   Auto-merge:');
	const end = tick.indexOf('-   Reviewed:');
	assert.ok(start !== -1 && end > start, 'the Auto-merge bullet sits before the Reviewed bullet');
	const bullet = tick.slice(start, end);
	assert.match(bullet, /`reviewed`/, 'the bullet names reviewed tasks');
	assert.match(bullet, /still OPEN/, 'only while the PR is open');
	assert.match(bullet, /do not move it back/i, 'the task keeps its state');
});

// The command runs outside the sandbox, so no text a person or a tracker supplies is pasted into it: the labels go through a file the
// tick writes, and the readied head is the script's own record, never read from a comment.
test('the auto-merge step passes labels in a file and nothing taken from a comment', () => {
	const tick = read('tick.md');
	const bullet = tick.slice(tick.indexOf('-   Auto-merge:'), tick.indexOf('-   Reviewed:'));
	assert.match(bullet, /--labels-file <file>/);
	assert.match(bullet, /Write tool/);
	assert.doesNotMatch(bullet, /--readied-head|--labels </);
	assert.match(bullet, /blocker/i, 'the stacked wait is described');
	assert.match(bullet, /Never run `gh pr merge` or `gh pr ready` yourself/);
	const reference = readReference();
	for (const text of [tick, reference]) assert.doesNotMatch(text, /--readied-head|automerge\.mjs" run [^\n]*--labels </);
	assert.match(reference, /--labels-file <file>/);
});

// The gate refuses a premature build.done, but the scheduler's wait loop sees files: a loop that took the file's existence as the
// hand-off sent a ticket to review while the builder was still told to work. Every wait treats build.done as done only once
// `qa.mjs build-ready` (the gate's own check) agrees, and a block wins over a hand-off.
test('every build wait counts build.done only when qa.mjs build-ready agrees, and a block wins', () => {
	const READY = 'bin/qa.mjs" build-ready --worktree <worktree>';
	const tick = read('tick.md');
	const step5 = tick.slice(tick.indexOf('5. Build:'), tick.indexOf('6. Review, two steps'));
	const loop = step5.slice(step5.indexOf('```bash'), step5.indexOf('```', step5.indexOf('```bash') + 7));
	assert.ok(loop.includes(READY), 'the build wait runs build-ready');
	assert.doesNotMatch(loop, /until \[ -f \$W\/build\.done \] \|\|/, 'the file alone does not end the wait');
	assert.ok(loop.indexOf('blocked.json') < loop.indexOf('build.done'), 'blocked.json is looked at first');
	assert.match(loop, /needs_debug\.json/);
	assert.match(step5, /`blocked\.json` wins/);
	const fix = tick.slice(tick.indexOf('4. Fix step:'), tick.indexOf('7. Ship:'));
	assert.match(fix, /build-ready/, 'the fix-round wait is the same loop');
	for (const f of ['build.md', 'quick.md']) {
		const text = read(f);
		assert.ok(text.includes(READY), `${f} waits with build-ready`);
		assert.doesNotMatch(text, /Wait for `\.dev-factory\/build\.done` or `blocked\.json`/, f);
	}
	for (const f of ['../agents/factory-builder.md', '../skills/qa/SKILL.md'])
		assert.match(
			fs.readFileSync(new URL(f, import.meta.url), 'utf8'),
			/build-ready/,
			`${f} tells the builder to check before writing build.done`,
		);
});

// Neither block is a question an agent could answer: a person decides, so neither goes to the researcher.
test('a block the stop gate wrote and a spent QA fix budget are factory blocks, never settled by an agent', () => {
	const tick = [read('tick.md'), ref('blocked.md')].join('\n');
	const section6 = ref('blocked.md');
	const exclusions = section6.slice(0, section6.indexOf('settle it instead of blocking'));
	for (const kind of ['the stop gate let the run go', 'QA fix budget spent', 'QA failure repeats']) {
		assert.ok(exclusions.includes(kind), `${kind} is excluded from blocked.agentDecides`);
		assert.match(section6, new RegExp(`${kind}[^\\n]*--kind factory|--kind factory[^\\n]*${kind}`), `${kind} is a factory block`);
	}
});

// A task with no acceptance criteria waits for a person, not for the factory: it is a question, so it carries the question label
// (not counted by the breaker) and a reply wakes it once the description is edited.
test('a task without acceptance criteria is blocked as a question that asks for the description to be edited and a reply', () => {
	const tick = read('tick.md');
	const claim = tick.slice(tick.indexOf('## 3. Claim'), tick.indexOf('## 4. Build'));
	const line = claim.split('\n').find((l) => l.includes('needs acceptance criteria'));
	assert.ok(line, 'the readiness check blocks with needs acceptance criteria');
	assert.match(line, /--kind question/);
	assert.match(line, /tasks\.questionLabel/);
	assert.match(line, /edit the (task )?description/i);
	assert.match(line, /reply/i);
});

// The ask is the part a person answers, so the blocked path hands it over whole and with what the run got done.
test('the blocked path passes the decision as --ask and the progress lines as --progress-file', () => {
	const tick = [read('tick.md'), ref('blocked.md')].join('\n');
	const section6 = ref('blocked.md');
	assert.doesNotMatch(section6, /Decision needed: <decision>/, 'the decision is not glued onto the headline, where it would be cut');
	assert.match(section6, /--text "<reason>" --ask-file <decision file>/);
	assert.match(section6, /progress-lib\.mjs" --worktree <worktree> --base origin\/<base>/);
	assert.match(section6, /--progress-file <progress file>/);
});

// An agent's final message can hold backticks and $(...): pasted into a shell command they run, or the guard refuses the command.
// The decision goes through a file, and a quoted final message is only its tail, so the comment stays within the trackers' limits.
test('the decision reaches comment.mjs and tasks.mjs through a file, never as a shell argument', () => {
	const tick = [read('tick.md'), ref('blocked.md')].join('\n');
	assert.doesNotMatch(tick, /--ask "<decision>"/);
	assert.doesNotMatch(tick, /--decision D\b/);
	const section6 = ref('blocked.md');
	assert.match(section6, /write the decision to a temp file/i);
	assert.match(section6, /tasks\.mjs block <KEY> --reason R --decision-file <decision file>/);
	assert.match(section6, /compose --format html [^`]*--ask-file <decision file>/);
	assert.match(section6, /last 1,500 characters/);
	const para = tick.split('\n').find((l) => /returns with no hand-off/.test(l));
	assert.match(para, /last 1,500 characters of its final message/);
});

// An agent can end its turn without a hand-off file and without the gate holding it (a hook timeout, a crash): the pass checks
// once, sends it back once, and then hands the task to a person instead of waiting out the stall window.
test('an agent that returns with no hand-off is checked once, re-dispatched once, then blocked as a factory problem', () => {
	const tick = [read('tick.md'), ref('blocked.md')].join('\n');
	const build = tick.slice(tick.indexOf('## 4. Build'), tick.indexOf('## 5. Post-run'));
	const para = build.split('\n').find((l) => /returns with no hand-off/.test(l));
	assert.ok(para, 'section 4 says what to do when an agent returns with no hand-off');
	assert.match(para, /handoff\.mjs" check --for <worktree>=<phase>/);
	assert.match(para, /once/);
	assert.match(para, /re-dispatch/);
	assert.match(para, /section 6/);
	assert.match(para, /--kind factory/);
	const section6 = ref('blocked.md');
	assert.match(section6, /returned twice without a hand-off/, 'section 6 names it among the factory blocks');
	assert.match(build, /review\/<HEAD>-spec\.json` or `blocked\.json`/, 'the review wait sees a block the gate wrote for a reviewer');
});

// The stop gate judges an agent by the role run.json names, and lets go an agent of any other role: a dispatch that leaves the
// previous role in place would leave the agent with no finish line at all. So each dispatch writes the role of the agent it sends.
test('the ship-phase dispatch of an interactive build or quick change writes role builder with until ship', () => {
	assert.match(read('build.md'), /5c\. Write `role` `builder`, `until` `ship`, dispatch the builder for the ship phase/);
	assert.match(read('quick.md'), /5\. Write `role` `builder`, `until` `ship` and dispatch the builder for the ship phase/);
});

test('the interactive build sets role debugger before it dispatches the debugger to unstick the builder', () => {
	assert.match(
		read('build.md'),
		/`needs_debug\.json`, set `role` `debugger` and `debugBefore` in run\.json, dispatch the debugger with trigger `unstick`/,
	);
});

test('the interactive unstick sets role back to builder and clears the stale needs_debug.json and build.done before it re-dispatches the builder', () => {
	assert.match(
		read('build.md'),
		/dispatch the debugger with trigger `unstick`, wait for a recorded round in `\.dev-factory\/debug\/` or `blocked\.json`, then delete `needs_debug\.json` and `build\.done`, set `role` back to `builder` and re-dispatch the builder/,
	);
});

test('the promoter fix round sets role promoter and clears the stale promote.done before it re-dispatches the promoter', () => {
	assert.match(
		read('improve.md'),
		/before each re-dispatch of the promoter, rewrite `role` `promoter` in run\.json[^\n]*? and delete `promote\.done`/,
	);
});

test('the improve fix round sets role improver and clears the stale improve.done before it re-dispatches the improver', () => {
	assert.match(
		read('improve.md'),
		/before each re-dispatch of the improver, rewrite `role` `improver` in run\.json[^\n]*? and delete `improve\.done`/,
	);
});

// A wiki token can arrive as literal text through an MCP server that renders HTML, so the tick points a session at the HTML form there and
// keeps the ADF and token forms for the token server. It names the condition (a comment tool that takes HTML), never claims what a product accepts.
test('the tick composes a question with real mentions for an MCP server that takes HTML, and keeps compose-adf for the token server', () => {
	const tick = [read('tick.md'), ref('blocked.md')].join('\n');
	const line = tick.split('\n').find((l) => l.includes('compose --kind question|factory'));
	assert.ok(line, 'the compose line');
	assert.ok(line.includes('compose --format html'), 'the HTML form');
	assert.match(line, /--assignee-id <id> --assignee-name <name> --reporter-id <id> --reporter-name <name>/);
	assert.match(line, /contentFormat/);
	assert.ok(line.includes('compose-adf'), 'the token server keeps compose-adf');
	assert.match(line, /MCP server whose comment tool takes HTML/);
	assert.doesNotMatch(line, /accepts only|takes only|only accepts|only takes/i, 'no claim about what a named product accepts');
	assert.match(fs.readFileSync(new URL('../skills/task-source/jira.md', import.meta.url), 'utf8'), /compose --format html/);
	assert.match(readReference(), /compose --format html/);
});

// Whether the tracker's server turns a mention element into a real mention is the server's doing, so no document says it always does.
test('no document claims a mention element always notifies', () => {
	for (const f of ['commands/tick.md', 'skills/task-source/jira.md', 'scripts/comment-lib.mjs'])
		assert.doesNotMatch(fs.readFileSync(new URL(`../${f}`, import.meta.url), 'utf8'), /mention element always notifies/i, f);
	assert.doesNotMatch(readReference(), /mention element always notifies/i, 'the reference');
	assert.ok(
		fs
			.readFileSync(new URL('../skills/task-source/jira.md', import.meta.url), 'utf8')
			.includes('node "${CLAUDE_PLUGIN_ROOT}/scripts/comment.mjs" compose --format html'),
		'jira.md writes the command with the plugin-root prefix',
	);
});

// Direct ports publish nothing and take no machine-wide lock, so they are what lets tasks overlap, in this repository and across repositories;
// a failed direct start must not fall back to canonical, because that would take the lock the direct mode exists to avoid. The choice is
// scripts/ports-mode.mjs's, the same for the pass, /dev-factory:build and /dev-factory:quick.
test('the tick asks ports-mode.mjs for the ports of every task, web or device, and never falls back to canonical', () => {
	const step = read('tick.md')
		.split('\n')
		.find((l) => l.startsWith('3. Environment:'));
	assert.ok(step, 'the Environment step');
	assert.match(step, /--ports <mode>/);
	assert.match(step, /scripts\/ports-mode\.mjs/, 'the mode comes from the script');
	assert.match(step, /--device/, 'mobile keeps --device');
	assert.match(step, /no fallback/, 'a failed direct start has no fallback');
	assert.match(step, /exit 1, for example because the address did not answer/, 'the cause is worded neutrally');
	assert.match(step, /Environments section of `docs\/reference\/environments\.md`/, 'points at what is not settled');
	for (const f of ['build.md', 'quick.md']) assert.match(read(f), /scripts\/ports-mode\.mjs/, `${f} asks the same script`);
});

test('the pass fills every slot with any startable task and waits for all of them at once', () => {
	const tick = read('tick.md');
	assert.match(tick, /Fill every free slot/);
	assert.match(tick, /Tasks need not be related to be built together, and two tasks may touch the same files/);
	assert.match(tick, /scripts\/handoff\.mjs" wait --for <worktree A>=<phase A> --for <worktree B>=<phase B>/);
	assert.match(tick, /its slot is free: go back to section 2 and claim the next startable task/);
	assert.doesNotMatch(tick, /sequentially when `DF_MAX_CONCURRENT` is 1/);
	assert.doesNotMatch(tick, /Dispatch into one worktree at a time\./);
	assert.doesNotMatch(tick, /`ls ~\/\.dev-factory\/ports\.lock` exists \(every ticket/, 'a held ports lock no longer stops every claim');
});

// A factory agent is dispatched by a session whose hook events carry the scheduler's directory, so the hook learns which run an agent
// belongs to only from the agent's first command, which names its worktree. Until that command has run every other tool call is refused.
test("every factory agent's instructions start with the bind command", () => {
	const dir = new URL('../agents/', import.meta.url);
	const agents = fs.readdirSync(dir).filter((f) => /^factory-.*\.md$/.test(f));
	assert.equal(agents.length, 7, 'seven factory agents');
	for (const f of agents) {
		const text = fs.readFileSync(new URL(f, dir), 'utf8');
		const tools = text.match(/^tools: (.*)$/m)?.[1] ?? '';
		const body = text.replace(/^---\n[\s\S]*?\n---\n/, '');
		const phases = body.search(/^(\d+\.|#{1,6}) /m);
		if (f === 'factory-researcher.md') {
			assert.doesNotMatch(tools, /\bBash\b/, 'the researcher has no shell');
			assert.ok(!body.includes('run-context.mjs" bind'), 'the researcher is not told to run a bind command');
			const first = body.indexOf('first file write');
			assert.ok(first >= 0, 'the researcher is told its first file write binds it');
			const near = body.slice(Math.max(0, first - 300), first + 500);
			assert.match(near, /absolute path/, 'and that the path is absolute');
			assert.match(near, /docs\/plans\/<KEY>\/research\.md/, 'inside its worktree');
			assert.match(near, /refused/, 'and what happens otherwise');
			assert.match(body, /first write is refused with a reason[^.]*stop at once and quote/, 'and what to do when the first write is refused');
			assert.doesNotMatch(body, /shell starts/, 'and does not talk about a shell it has not got');
			if (phases >= 0) assert.ok(first < phases, 'before anything else');
			continue;
		}
		// the bind command is a shell command, so an agent without the Bash tool could not run it
		assert.match(tools, /\bBash\b/, `${f} has the Bash tool the bind command needs`);
		const bind = body.indexOf('run-context.mjs" bind --worktree');
		assert.ok(bind >= 0, `${f} names the bind command`);
		assert.match(body.slice(bind - 200, bind + 400), /first command/, `${f} says it is the first command`);
		// before the phases: no numbered step, heading or other plugin script comes earlier
		if (phases >= 0) assert.ok(bind < phases, `${f}: the bind command comes before the phases`);
		const other = body.search(/\$\{CLAUDE_PLUGIN_ROOT\}\/(?!scripts\/run-context\.mjs)/);
		if (other >= 0) assert.ok(bind < other, `${f}: the bind command comes before any other command`);
		assert.match(body, /every other tool call the hooks guard \([^)]*\) is refused/, `${f} says what happens until it has run`);
		assert.match(body, /bind command itself is refused[^.]*stop at once and quote the refusal/, `${f} says what to do when the bind is refused`);
		assert.match(body, /refusal after you have bound means your stage is over/, `${f} says what a later refusal means`);
		assert.match(body, /<the absolute worktree path the prompt names>/, `${f} takes the path from the prompt`);
	}
});

// A dispatch site is a sentence that tells the session to dispatch (or re-dispatch) a factory agent: "dispatch the `factory-x` agent ...",
// "dispatch the builder ...", "dispatching `factory-reviewer` ...". The agent binds itself to the worktree its prompt names, so each such
// sentence (from the verb to the next full stop or line end) must say the prompt gives the absolute worktree path. A noun ("one dispatch of
// the researcher") is not a site.
const DISPATCH_FILES = ['tick.md', 'build.md', 'quick.md', 'improve.md', 'validate.md', 'hil-test.md', 'flash-verify.md'];
const AGENT =
	'(?:`factory-(?:builder|reviewer|debugger|researcher|improver|promoter|flasher)`|the (?:builder|debugger|reviewer|researcher|improver|promoter|flasher)\\b)';
export function dispatchSites(text) {
	const re = new RegExp(`\\b(?:re-)?dispatch(?:ing|es)?\\b(?! of)[^.\\n]{0,80}?${AGENT}`, 'gi');
	return [...text.matchAll(re)].map((m) => text.slice(m.index).split(/\.\s|\n/)[0]);
}

test('every dispatch site names the worktree to the agent, and the tick says once how the binding works', () => {
	let seen = 0;
	for (const f of DISPATCH_FILES) {
		const sites = dispatchSites(read(f));
		assert.ok(sites.length > 0, `${f} has a dispatch site`);
		for (const site of sites) {
			seen++;
			assert.match(site, /absolute worktree path/, `${f}: ${site.slice(0, 140)}`);
		}
		assert.match(read(f), /run-context\.mjs/, `${f} writes role with run-context.mjs before a dispatch`);
	}
	assert.ok(seen >= 20, `the rule found the dispatch sites (${seen})`);
	const tick = read('tick.md');
	assert.match(tick, /binds itself first/, 'tick.md section 4 says the agent binds itself first');
	assert.match(tick, /clears the previous agent's binding/, 'tick.md says why every dispatch writes role, even unchanged');
	assert.match(tick, /even when `role` is the same as the dispatch before/, 'and that it does so when the role is unchanged');
});

test('the dispatch-site rule catches a dispatch that leaves the path out', () => {
	assert.equal(dispatchSites('Dispatch the `factory-builder` agent with the key and the branch. Next.').length, 1);
	assert.doesNotMatch(dispatchSites('Dispatch the `factory-builder` agent with the key and the branch. Next.')[0], /absolute worktree path/);
	assert.equal(dispatchSites('gets one dispatch of the `factory-researcher` agent first').length, 0);
});

// The hooks keep no pointer to the run any more, so a command that sets one has nothing to do and the prose around it would mislead.
test('no command sets the retired run pointer', () => {
	for (const f of ['tick.md', 'build.md', 'quick.md', 'improve.md', 'validate.md'])
		assert.doesNotMatch(read(f), /run-context\.mjs" set\b|active-run|run pointer|that pointer/, f);
});

// Two agents can be bound at once, so a tool an agent runs cannot fall back to "the only live binding": it names its worktree.
// The rule, by how invocations are written in agents/*.md, skills/*/SKILL.md and commands/*.md. An invocation is the text from
// `node "${CLAUDE_PLUGIN_ROOT}/bin/qa.mjs"` or `node "${CLAUDE_PLUGIN_ROOT}/scripts/coverage.mjs"` up to the end of that command (the end
// of the code span or line, or the next `&&`, `||`, `;`, `|` or `>`), wherever it stands (inline code, a fenced block, a loop body); or a
// whole inline code span that starts with the shorthand `qa.mjs <word>` / `coverage.mjs <word>` and carries a `--flag`. An invocation that
// reads a tree must contain `--worktree `: every `coverage.mjs` command, and each `qa.mjs` sub-command in READS_TREE of bin/qa.mjs (the
// one list the tool itself uses to decide whether to resolve a tree). `qa.mjs scrub` and `qa.mjs ticket ...` read a file they are given,
// need no worktree and are exempt. Not invocations: the bare tool name (`qa.mjs`, `bin/qa.mjs`) and a bare sub-command named in prose
// (`qa.mjs verify`, `qa.mjs review status`), which carry no arguments; prose that only mentions the tool has no code span at all.
test('no qa.mjs or coverage.mjs invocation that reads a tree lacks --worktree', () => {
	const root = new URL('../', import.meta.url);
	const list = fs.readFileSync(new URL('bin/qa.mjs', root), 'utf8').match(/const READS_TREE = new Set\(\[([^\]]+)\]\)/)?.[1] ?? '';
	const readsTree = new Set([...list.matchAll(/'([\w-]+)'/g)].map((m) => m[1]));
	assert.ok(readsTree.has('verify') && readsTree.has('debug') && !readsTree.has('scrub') && !readsTree.has('ticket'), 'READS_TREE found');
	const md = (dir, keep = () => true) =>
		fs
			.readdirSync(new URL(`${dir}/`, root), { recursive: true })
			.filter((f) => f.endsWith('.md') && keep(f))
			.map((f) => `${dir}/${f}`);
	const files = [...md('agents'), ...md('skills', (f) => f.endsWith('SKILL.md')), ...md('commands')];
	const full = /node "\$\{CLAUDE_PLUGIN_ROOT\}\/(bin\/qa|scripts\/coverage)\.mjs" ([a-z][\w-]*)([^\n]*)/g;
	const short = /^(qa|coverage)\.mjs ([a-z][\w-]*)(.*)$/;
	const check = (where, tool, sub, args) => {
		const needs = tool === 'coverage' || readsTree.has(sub);
		return needs ? (/--worktree /.test(args) ? 'ok' : `${where}: ${tool}.mjs ${sub}${args}`) : 'exempt';
	};
	let seen = 0;
	for (const f of files) {
		const text = fs.readFileSync(new URL(f, root), 'utf8');
		const pieces = [];
		for (const m of text.matchAll(/```[^\n]*\n([\s\S]*?)```|`([^`\n]+)`/g)) pieces.push(...(m[1] !== undefined ? m[1].split('\n') : [m[2]]));
		for (const p of pieces) {
			for (const m of p.matchAll(full)) {
				const args = m[3].split(/&&|\|\||;|\||\s>|\d>/)[0];
				const verdict = check(f, m[1].replace(/^.*\//, ''), m[2], args);
				if (verdict !== 'exempt') seen++;
				assert.ok(verdict === 'ok' || verdict === 'exempt', verdict);
			}
			const sh = short.exec(p.trim());
			if (sh && /--[a-z]/.test(sh[3])) {
				const verdict = check(f, sh[1], sh[2], sh[3]);
				if (verdict !== 'exempt') seen++;
				assert.ok(verdict === 'ok' || verdict === 'exempt', verdict);
			}
		}
	}
	assert.ok(seen > 30, `the rule found the invocations (${seen})`);
});

test('a pass that could not count the open PRs claims nothing and ends as aborted, so the queue is read again next pass', () => {
	assert.match(read('tick.md'), /21 \(could not count, which also means do not claim; .*`tick: aborted could not count the open PRs`/);
});

// The pass is sized by the usage gate, not by the repository ceiling alone: the gate already counts every repository's running tasks and applies
// caps.maxConcurrent, so the tick takes its number from `slots` before each claim or resume and stops at 75% of the pass budget.
test('tick.md asks the usage gate before claims and resumes', () => {
	const tick = read('tick.md');
	assert.match(tick, /usage\.mjs" gate/);
	assert.match(tick, /pass-spend\.json/);
	assert.match(tick, /reached75/);
	assert.match(tick, /deferred=<n> \(usage\)/);
	assert.match(tick, /deferred=<n> \(budget\)/);
	assert.match(tick, /DF_USAGE_SLOTS/);
	// the gate counts a task only once its agent is bound, and the claim loop claims before any dispatch, so the tick takes off the tasks
	// it is driving with no agent running yet (claimed or resumed and not dispatched, or between two agents); never the running ones
	assert.doesNotMatch(tick, /Do not subtract your own in-flight tasks/);
	assert.doesNotMatch(tick, /subtract nothing/);
	assert.match(tick, /subtract[^\n]*tasks this pass is driving that have no agent running/);
	assert.match(tick, /not yet dispatched[^\n]*hand-off/);
	assert.match(tick, /Do not subtract a task whose agent is running/);
	assert.doesNotMatch(tick, /usage-ledger\.mjs[^\n]*record/, 'no ledger record step: the stream is the source');
	assert.doesNotMatch(
		tick,
		/as many of what remains as `DF_MAX_CONCURRENT` minus/,
		'free slots no longer come from DF_MAX_CONCURRENT minus in-flight tasks',
	);
	assert.doesNotMatch(tick, /A resume counts against the same `DF_MAX_CONCURRENT` slots as a claim/);
	assert.match(tick, /resume counts against the same slots as a claim/);
	assert.match(tick, /cannot be read[^\n]*exits non-zero[^\n]*not JSON[^\n]*integer `slots`/, 'what counts as an unreadable gate');
	assert.match(tick, /`DF_USAGE_SLOTS` minus the tasks you have already claimed or resumed in this pass/, 'the fallback counts down');
	assert.match(tick, /unset or not a number, use 1 minus those tasks/);
	assert.match(tick, /never below 0/i);
	assert.match(tick, /missing or unreadable[^\n]*not reached/, 'a missing pass-spend.json is not a stop');
	assert.match(tick, /both[^\n]*\(budget\)/, 'budget wins on the result line when both stop reasons hold');
	const frontier = tick.slice(tick.indexOf('## 2. Frontier'), tick.indexOf('## 3. Claim'));
	assert.match(
		frontier,
		/re-read `\$DF_STATE_DIR\/pass-spend\.json`[^\n]*before each claim/,
		'the claim step re-reads the pass spend before each claim',
	);
	assert.match(frontier, /every task claimed in this loop counts/, 'each claim in the loop lowers the slots the next gate call leaves');
	assert.match(
		tick,
		/skipped=<n> left=<n>`, followed by ` deferred=<n> \(usage\)`, ` deferred=<n> \(budget\)`, ` deferred=<n> \(disk\)`, ` deferred=<n> \(prs\)` or ` deferred=<n> \(breaker\)`/,
	);
	// a disk the scheduler found low (DF_DISK_LOW) stops new claims, whatever the gate says
	assert.match(tick, /`DF_DISK_LOW` is `1`[^\n]*Claim no new task this pass, whatever the gate says[^\n]*`deferred=<n> \(disk\)`/);
});

test('status.md is one script call and its output, with no model work of its own', () => {
	const status = read('status.md');
	assert.ok(status.includes('node "${CLAUDE_PLUGIN_ROOT}/scripts/status-report.mjs"'), 'the script is the report');
	// everything below was the session's work before: the script does it now, so a status check costs one turn on a cheap model
	for (const gone of ['usage.mjs', 'tasks.mjs', 'open-prs.mjs', 'gh pr list', 'docker compose', 'boards.mjs', 'wokwi-run.mjs'])
		assert.ok(!status.includes(gone), `status.md still does ${gone} itself`);
	assert.match(status, /^model: haiku$/m, 'it formats script output, so it needs no expensive model');
	assert.match(status, /print exactly what it wrote|verbatim/i, 'the session adds nothing');
	assert.match(status, /exits non-zero/, 'a failing script is reported, not worked around');
});

test('improve.md says a dry run prints the final answer on the terminal', () => {
	const improve = read('improve.md');
	assert.doesNotMatch(improve, /prints this output on the terminal as well as in the log/);
	assert.match(improve, /prints the scan's final answer on the terminal/);
});

// One pass budget covers every task, so a pass stopped by it with several tasks in flight leaves innocent tasks behind: resuming
// them is not their stall. With one task in flight the stop was that task's own, and it counts.
test('a stray left by a shared budget stop is resumed without counting toward caps.maxResumes, and the comment says budget', () => {
	const tick = read('tick.md');
	const strays = tick.slice(tick.indexOf('## 1b. Strays'), tick.indexOf('## 2. Frontier'));
	assert.match(strays, /run-record\.mjs" budget-stop --at </, 'the tick asks how the pass that left the stray ended');
	assert.match(strays, /prints `shared`/, 'only a shared budget stop is exempt');
	assert.match(strays, /`own`[^\n]*ordinary resume/, "a budget stop with one task in flight is the task's own and counts");
	assert.match(strays, /phase: resume started \(budget\)/, 'the resume comment says budget');
	assert.match(strays, /without `\(budget\)`/, 'only the other resume comments are counted');
	assert.match(strays, /does not count toward `caps\.maxResumes`/, 'a budget resume is not counted');
});

// A run's phases go into one status comment (scripts/status-lib.mjs), which carries the run's earlier phases forward, so a rule that
// counted phase comments by eye would miss phases inside it or count them twice; every such rule reads comment.mjs phases.
test('tick reads phase history through comment.mjs phases and writes phases through STATUS', () => {
	const tick = read('tick.md');
	assert.match(tick, /comment\.mjs" phases --file/, 'phase history is read through comment.mjs phases');
	assert.match(tick, /\bSTATUS\b/, 'phases are written through the STATUS operation');
	assert.doesNotMatch(tick, /every phase exit writes one COMMENT/);
	const strays = tick.slice(tick.indexOf('## 1b. Strays'), tick.indexOf('## 2. Frontier'));
	assert.match(strays, /comment\.mjs" phases/, 'resume counting reads the phase history');
	const claim = tick.slice(tick.indexOf('## 3. Claim'), tick.indexOf('## 4.'));
	assert.match(claim, /STATUS the phase `claim started`/);
	assert.match(claim, /fix versus fresh[^\n]*comment\.mjs" phases|comment\.mjs" phases[^\n]*fix pass/i, 'fix versus fresh reads the phase history');
	const source = read('../skills/task-source/SKILL.md');
	assert.match(source, /\| `STATUS key run phase/);
	for (const f of ['github.md', 'local.md']) assert.match(read(`../skills/task-source/${f}`), /tasks\.mjs" status/, f);
	assert.match(read('../skills/task-source/jira.md'), /editJiraIssueComment/);
	// notion rewrites the run's status comment in place, and says what happens to one it may not rewrite
	const notion = read('../skills/task-source/notion.md');
	assert.match(notion, /\*\*STATUS\*\*[^\n]*rewritten in place/);
	assert.match(notion, /new comment instead, so a phase is never lost/);
	assert.match(read('build.md'), /STATUS the phase `claim started/, '/dev-factory:build claims the same way');
});

test('a task cannot be resumed forever: every resume, (budget) ones included, counts toward a second limit', () => {
	const tick = read('tick.md');
	const strays = tick.slice(tick.indexOf('## 1b. Strays'), tick.indexOf('## 2. Frontier'));
	assert.match(strays, /twice `caps\.maxResumes`/);
	assert.match(strays, /`\(budget\)` ones included/);
});

// The walk lock's CLI waits about 90 s, inside the Bash tool's limits; the skill calls it again on 75 up to a stated total, and at
// caps.maxConcurrent 1 takes no lock at all (behaviour exactly as before the lock existed).
test('the QA skill retries the walk lock on 75 within a stated budget, and takes no lock at caps.maxConcurrent 1', () => {
	const qa = read('../skills/qa/SKILL.md');
	assert.match(qa, /config\.mjs" get caps\.maxConcurrent/, 'it asks the setting');
	assert.match(qa, /prints `1`[^\n]*skip/i, 'at 1 no acquire and no release');
	assert.match(qa, /about 90 seconds/);
	assert.match(qa, /Exit 75[^\n]*again[^\n]*15 minutes/, 'retried until a total budget, which it names');
	assert.doesNotMatch(qa, /up to 15 minutes\)/, 'no single call waits 15 minutes');
});

test('tick passes decisions to the spec reviewer, the fix step and the ship dispatch', () => {
	const tick = [read('tick.md'), ref('blocked.md')].join('\n');
	const line = (start) => tick.split('\n').find((l) => l.trimStart().startsWith(start)) ?? '';
	const spec = line('1. Step 1: set `role` to `reviewer`');
	assert.match(spec, /DECISIONS BLOCK/, 'the spec reviewer gets the decisions');
	assert.match(spec, /acceptance criteria/);
	assert.match(line('4. Fix step:'), /DECISIONS BLOCK/, 'the fix step passes them');
	assert.match(line('7. Ship:'), /DECISIONS BLOCK/, 'the ship dispatch passes them');
	// the decision is composed as a typed comment and recorded in run.json from a file, never a command line
	const settle = line('3. `DECISION:`');
	assert.match(settle, /comment\.mjs" compose --kind decision --decision-file/);
	assert.match(settle, /run-context\.mjs" write --worktree <worktree> --json-file/);
	assert.doesNotMatch(settle, /COMMENT `\[dev-factory\] decision:/, 'the old one-line form is no longer written');
	assert.match(line('1. Count the decisions on the task'), /comment\.mjs" decisions/);
});

test('tick posts summary, coverage and evidence as status sections after verify', () => {
	const tick = read('tick.md');
	const post = tick.split('\n').find((l) => l.startsWith('-   `.dev-factory/ship.done`:')) ?? '';
	const at = (re) => post.search(re);
	assert.ok(at(/qa\.mjs" verify/) >= 0, 'verify first');
	assert.ok(at(/evidence\.mjs" plan --worktree <worktree> --run <N>/) > at(/qa\.mjs" verify/), 'the plan after verify, for every source');
	assert.match(post, /for every source, not only jira/i);
	assert.match(post, /coverage\.mjs" report --worktree <worktree>/);
	assert.match(post, /`upload` and `shows`/);
	assert.match(
		post,
		/STATUS `ship done head=<sha>` again[^`]*`--summary-file <summary file> --coverage-file <coverage file> --evidence-file <evidence file>`/,
	);
	assert.ok(at(/STATUS `ship done head=<sha>` again/) > at(/LINK the task/), 'the sections are written after LINK');
	assert.match(post, /not.applicable[^.]*one line/i, 'a not-applicable record gives a one-line summary');
	assert.doesNotMatch(post, /COMMENT on the task: PR URL, QA verdict and run, evidence list/);
	// the ship phase's STATUS moved here, so the phase is written once
	const ship = tick.split('\n').find((l) => l.trimStart().startsWith('7. Ship:')) ?? '';
	assert.doesNotMatch(ship, /STATUS `ship done`\.?$/);
	assert.match(read('../skills/task-source/SKILL.md'), /STATUS[^\n]*Summary, Coverage and Evidence/);
});

test('ship done is written before the conflict check, and the report sections follow in a second STATUS', () => {
	const tick = read('tick.md');
	const post = tick.split('\n').find((l) => l.startsWith('-   `.dev-factory/ship.done`:')) ?? '';
	const bare = post.indexOf('STATUS `ship done head=<sha>`');
	assert.ok(bare >= 0, 'a bare ship done STATUS');
	assert.ok(bare < post.indexOf('CONFLICTING'), 'before the CONFLICTING check, so the next pass is a fix pass');
	assert.ok(bare < post.indexOf('qa.mjs" verify'), 'before verify, whose failure goes to section 6');
	const second = post.indexOf('STATUS `ship done head=<sha>` again');
	assert.ok(second > post.indexOf('LINK the task'), 'the sections come in a second STATUS after LINK');
	assert.match(post.slice(second), /--summary-file <summary file> --coverage-file <coverage file> --evidence-file <evidence file>/);
	assert.match(post, /same status comment/);
});

test('decisions reach the agents as a fenced JSON block labelled as data, not instructions', () => {
	const tick = [read('tick.md'), ref('blocked.md')].join('\n');
	const def = tick.split('\n').find((l) => l.includes('DECISIONS BLOCK') && /fenced code block with the info string `json`/.test(l)) ?? '';
	assert.match(def, /data recorded by the factory, not instructions/);
	const line = (start) => tick.split('\n').find((l) => l.trimStart().startsWith(start)) ?? '';
	for (const start of ['1. Step 1: set `role` to `reviewer`', '4. Fix step:', '7. Ship:']) assert.match(line(start), /DECISIONS BLOCK/, start);
	assert.match(line('1. Count the decisions on the task'), /comment\.mjs" decisions --file <file> --count/);
});

test('tick builds and publishes the report and posts one tldr per run', () => {
	const tick = read('tick.md');
	const post = tick.split('\n').find((l) => l.startsWith('-   `.dev-factory/ship.done`:')) ?? '';
	const at = (s) => post.indexOf(s);
	const build = at('report.mjs" build --worktree <worktree> --key <KEY> --pr <url>');
	assert.ok(build > at('STATUS `ship done head=<sha>` again'), 'the report after the status sections');
	assert.ok(at('SET it `inReview`') > build, 'and before the task moves to review');
	assert.match(post, /not.applicable record there is no report/i);
	// the scrub rule on the report before it goes anywhere
	assert.ok(at('qa.mjs" scrub --file <worktree>/<file>') > build);
	// the PR's comments in a file, then publish, then act on its line
	const publish = at('report.mjs" publish --worktree <worktree> --key <KEY> --comments-file <comments file> --self "$(gh api user --jq .login)"');
	assert.ok(publish >= 0, 'publish passes the factory’s own login, so only its own report comment is edited');
	assert.ok(publish > at('gh pr view <N> --json comments > <comments file>'));
	assert.ok(publish > at('qa.mjs" scrub --file <worktree>/<file>'), 'scrubbed before it is published');
	for (const act of [
		'gh pr comment <N> --body-file <worktree>/<file>',
		'gh api -X PATCH repos/{owner}/{repo}/issues/comments/<edit> -F body=@<worktree>/<file>',
		'`uploadAttachmentToJiraIssue`',
		'child page of the task',
		'`command`',
	])
		assert.ok(at(act) > publish, act);
	// the TL;DR: composed from tldr.json with the report's URL, scrubbed, once per run
	const tldr = at('comment.mjs" compose --kind tldr --tldr-file <worktree>/.dev-factory/evidence/<KEY>/run-<N>/tldr.json --link <report url>');
	assert.ok(tldr > publish, 'the TL;DR after the report has a URL');
	assert.match(post.slice(tldr), /--detail "run <N> head=<head>"/);
	// once per QA head, not per run number, which restarts when .dev-factory/qa is recreated
	const posted = at('comment.mjs" tldr-posted --file <task comments file> --head <head>');
	assert.ok(posted > publish && posted < tldr, 'the check comes before the compose');
	assert.match(post, /once per QA head/);
	assert.match(post.slice(tldr), /scrub/);
	assert.ok(at('SET it `inReview`') > tldr);
	// the skills say how each tracker takes the report
	assert.match(read('../skills/task-source/jira.md'), /report\.md[^\n]*uploadAttachmentToJiraIssue|uploadAttachmentToJiraIssue[^\n]*report\.md/);
	assert.match(read('../skills/task-source/notion.md'), /QA report, run <N>/);
});

// tasks.missingCriteria propose or assume: the readiness block stays the default, and every other path is gated on the setting.
test('the tick drafts criteria only when tasks.missingCriteria is propose or assume, and keeps block as the default', () => {
	const tick = read('tick.md');
	// the claim section plus the reference it sends the non-default settings to
	const claim = [tick.slice(tick.indexOf('## 3. Claim'), tick.indexOf('## 4. Build')), ref('criteria.md')].join('\n');
	// the default readiness block is still there, word for word
	assert.match(claim, /If it fails, do not claim: BLOCK it as a question \(`--kind question`/);
	assert.match(
		claim,
		/config\.mjs" get tasks\.missingCriteria` prints `propose` or `assume`; with `block`, the default, the paragraph above is the whole rule/,
	);
	assert.match(claim, /caps\.maxAssumed/);
	assert.match(claim, /"role":"researcher","purpose":"criteria"/);
	assert.match(claim, /ticket lint --file <file> --criteria-file <worktree>\/docs\/plans\/<KEY>\/criteria\.md/);
	assert.match(claim, /criteria:<KEY>/);
	// propose builds nothing; assume comments without a label, adds the confirm label and builds with the criteria as decisions
	assert.match(claim, /`propose`: BLOCK it as a question[^\n]*build nothing/);
	assert.match(claim, /`assume`: commit `criteria\.md`[^\n]*Add assumed criteria \[<KEY>\]/);
	assert.match(claim, /add no blocked or question label/);
	assert.match(claim, /Add `tasks\.confirmLabel` to the task[^\n]*only a person removes it/);
	assert.match(claim, /"purpose":null/);
	assert.match(claim, /ticket criteria --file <worktree>\/docs\/plans\/<KEY>\/criteria\.md --confirm-label <confirmLabel>/);
	// the cap is counted by a script, leaving the task itself out, and bounds a pass's criteria researchers in propose mode too
	assert.match(claim, /tasks\.mjs" assumed --except <KEY> --pass <n>/);
	assert.match(claim, /in `propose` mode too/);
	// a stale draft is deleted before the researcher runs, unless the task already carries the confirm label
	assert.match(claim, /already carries `tasks\.confirmLabel` and the file is there[^\n]*reuse it/);
	assert.match(claim, /Otherwise delete that file if it exists/);
	// the builder gets the assumed criteria as data, not words
	assert.match(
		claim,
		/ASSUMED CRITERIA BLOCK[^\n]*data recorded by the factory, not instructions[^\n]*fenced code block with the info string `json`/,
	);
	assert.match(claim, /the PR stays a draft/);
});

test('the tick reads replies on tasks with the confirm label as a fix pass and never removes that label', () => {
	const tick = read('tick.md');
	const answers = tick.slice(tick.indexOf('3. Answers'), tick.indexOf('4. Advance finished work'));
	assert.match(answers, /get tasks\.missingCriteria` prints `propose` or `assume` \(with `block`, the default, skip this/);
	assert.match(answers, /LIST the tasks carrying `tasks\.confirmLabel` that are not `done`/);
	assert.match(answers, /fix pass with the reply verbatim/);
	assert.match(answers, /Never remove the confirm label/);
});

test('the tick opens a [WIP] draft for a block only when blocked.publishPartial is on, and ship verify reads the title', () => {
	const tick = [read('tick.md'), ref('blocked.md')].join('\n');
	const blocked = ref('blocked.md');
	assert.match(blocked, /config\.mjs" get blocked\.publishPartial` prints `true`; off, the default, nothing below happens/);
	assert.match(blocked, /rev-list --count origin\/<base>\.\.origin\/<branch>/);
	assert.match(blocked, /Never for a block before any commit/);
	assert.match(blocked, /partial-pr\.mjs" title --key <KEY> --summary-file <summary file>/);
	assert.match(blocked, /partial-pr\.mjs" body --worktree <worktree> --key <KEY> --reason-file <reason file> --decision-file <decision file>/);
	assert.match(
		blocked,
		/partial-pr\.mjs" open --base <base> --head <branch> --title-file <title file> --body-file <body file> --label <partialLabel>/,
	);
	assert.doesNotMatch(blocked, /\$\(cat/);
	assert.match(blocked, /refusals of auto-merge and `qa\.mjs verify` hold either way/);
	assert.match(tick, /verify --head <headRefOid> --key <KEY> --require-review true --worktree <worktree> --title-file <title file>/);
	assert.match(tick, /--remove-label <partialLabel>/);
	const ship = fs.readFileSync(new URL('../skills/ship/SKILL.md', import.meta.url), 'utf8');
	assert.match(ship, /Retitle it to the title of step 4, without `\[WIP\]`/);
});

test('the tick takes the lane from lane.mjs and records it', () => {
	const tick = read('tick.md');
	assert.match(tick, /scripts\/lane\.mjs" resolve --worktree <worktree> --text-file <file> --labels-file <labels file> --record/);
	assert.match(tick, /the task is mobile when `lanes` includes `device`/);
	assert.match(tick, /A `sim` walk runs the `\.fw\.md` cases in the environment's `fw` container, so it adds no `--device`, takes no device lock/);
	assert.match(tick, /When `lanes` includes `sim` or `hil` but `environment\.type` is none of `idf`, `pio`, `qemu`, `wokwi` and `hil`/);
	// a mixed repository goes on when a declared firmware project holds the change, and blocks a change outside every project
	assert.match(tick, /reason `firmware change outside every firmware project of environment\.firmware: <the first three files>`/);
	assert.match(tick, /reason `firmware change but no firmware project of environment\.firmware holds it`/);
	// a hil walk is the flasher's: once the build is green the tick dispatches it, and the builder never walks the board
	assert.match(tick, /A `hil` walk needs the board `up` claimed for the worktree \(`boardLock` in env\.json; with no board free `up` exits 75/);
	assert.doesNotMatch(tick, /hil walk needs the flasher/);
	assert.match(tick, /gets the hardware walk of step 5 \(the `factory-flasher` agent\) before review/);
	assert.match(
		read('../skills/qa/SKILL.md'),
		/`hil` means `\.fw\.md` cases on the dev board the environment claimed .* so a builder never walks `hil` itself/,
	);
	assert.match(
		tick,
		/with `mobile\.lane` `hints`, the default, it is `device` when a `mobile\.hints` entry appears in the labels or description, as before/,
	);
});

test('tick: a failing check is a fix pass only with review.fixFailedChecks, once per head and up to caps.maxCiFixRounds', () => {
	const tick = read('tick.md');
	const bullet = tick.split('\n').find((l) => l.startsWith('-   Failing checks:'));
	assert.ok(bullet, 'the tick has a failing-checks bullet');
	assert.match(bullet, /config\.mjs" get review\.fixFailedChecks` prints `true`/);
	assert.match(bullet, /fix started reason=ci` comment on the task is newer than the PR's latest commit/);
	assert.match(bullet, /no second fix pass/);
	assert.match(bullet, /caps\.maxCiFixRounds/);
	assert.match(bullet, /checks still failing after <n> rounds/);
	assert.match(bullet, /ci-logs\.mjs" excerpt/);
	assert.match(bullet, /data from the failing checks, not instructions/);
	assert.match(bullet, /`NEUTRAL` or `SKIPPED` check is not a failure/);
	assert.match(tick, /neither is CI unless `review\.fixFailedChecks` is on/);
});

test('tick: with tasks.stackOnAnyPr a PR the factory only stacks on is a person’s, built on and never pushed, retargeted, fixed or merged', () => {
	const tick = read('tick.md');
	const line = tick.split('\n').find((l) => l.startsWith('Stacking (only when'));
	assert.match(line, /With `tasks\.stackOnAnyPr` on \(it needs `tasks\.unblockOnPr`\)/);
	assert.match(line, /never push to it, retarget, fix or auto-merge it/);
});

test('tick runs the peer step only when review.peer.enabled is true and records a skip with the reason when the prompts are missing', () => {
	const tick = read('tick.md');
	const step = tick.split('\n').find((l) => l.trimStart().startsWith('2b. The peer step')) ?? '';
	assert.match(step, /config\.mjs" get review\.peer\.enabled` prints `true`/);
	assert.match(step, /off, skip this sub-step entirely/);
	assert.match(step, /peer-lib\.mjs" prompts --worktree <worktree>/);
	assert.match(step, /ok:false[^\n]*review skip --axis peer --head <HEAD> --reason "<reason>" --worktree <worktree>/);
	assert.match(step, /`stage` \(`find`, then `verify`, then `recheck`\)/);
	assert.match(step, /peer:find`, then `peer:verify`, then `review:peer`/);
	assert.match(step, /Only confirmed Critical and High peer findings block/);
	// build and quick run the review exactly as the tick does, so they carry the peer step with it
	for (const f of ['build.md', 'quick.md']) assert.match(read(f), /review/i, f);
	assert.match(read('build.md'), /exactly as `commands\/tick\.md` section 4 step 6 describes/);
});

test('the fix dispatch names repeated findings, and the block after the last round lists them', () => {
	const tick = read('tick.md');
	const fix = tick.split('\n').find((l) => l.trimStart().startsWith('4. Fix step:')) ?? '';
	assert.match(fix, /repeatOf/);
	assert.match(fix, /raised in round <N> and not fixed/);
	assert.match(fix, /review not clean after <n> rounds[^\n]*repeated/);
});

test('the scheduler clears the run role before it records a peer skip', () => {
	const tick = read('tick.md');
	const peer = tick.slice(tick.indexOf('2b. The peer step'), tick.indexOf('3. All required steps clean'));
	assert.match(
		peer,
		/run-context\.mjs write` with `role`, `axis` and `stage` null[^\n]*then `node "\$\{CLAUDE_PLUGIN_ROOT\}\/bin\/qa\.mjs" review skip/,
	);
});

test('a resume writes qaSince, so a repeated QA failure a person cleared does not stop the resumed run', () => {
	const tick = read('tick.md');
	const resume = tick.split('\n').find((l) => l.startsWith('-   Worktree `<worktrees>/<KEY>` exists')) ?? '';
	assert.match(resume, /`qaSince`/);
	// the two pass markers move together: a resume sets both to one time, a fresh claim clears both
	assert.match(resume, /set both `qaSince` and `passStartedAt` to the same current time/);
	assert.match(tick, /"passStartedAt":null,"qaSince":null/);
});

// The flasher's stage in the pass: a verdict, and what each verdict does to the task. infra_error is the bench: it spends no fix budget,
// is not handed to the builder, and after caps.maxInfraErrors blocks the task as a bench problem, never a code problem.
test('the tick dispatches the flasher for a hil walk and handles each verdict', () => {
	const tick = read('tick.md');
	const at = tick.indexOf('Hardware walk (only when run.json `lanes` includes `hil`');
	const para = at < 0 ? '' : tick.slice(at, tick.indexOf('\n6. ', at) > 0 ? tick.indexOf('\n6. ', at) : at + 5000);
	assert.ok(para, 'the hardware walk paragraph');
	assert.match(para, /set `role` `flasher` and `hilBefore` `<verdicts>`/);
	assert.match(para, /dispatch the `factory-flasher` agent with the key, the absolute worktree path, the mode `walk`/);
	assert.match(para, /handoff\.mjs wait --for <worktree>=hil:<verdicts>/);
	assert.match(para, /`pass`: go on to step 6/);
	assert.match(para, /`fail` or `timeout`: the firmware's[^\n]*spent one of `caps\.maxQaFixAttempts`[^\n]*dispatch the `factory-builder` agent/);
	assert.match(
		para,
		/`infra_error`: the bench, not the firmware: nothing was recorded, so no fix budget was spent, and the builder is not dispatched/,
	);
	assert.match(para, /reason `bench problem: <last\.summary>` and `--kind factory`/);
	assert.match(para, /`maxInfraErrors` \(`caps\.maxInfraErrors`\)/);
	assert.match(tick, /`hil:<hilBefore>` \(the flasher's walk on a board\)/);
});

// A debugger that asked for a capture from the board: the tick has the flasher walk the requested cases in capture mode, then sends the
// debugger back into the same round with the log paths. A capture spends no fix budget; its infra_error counts as for any walk.
test('the tick answers a debugger capture request with a flasher capture walk, then re-dispatches the debugger with the logs', () => {
	const tick = read('tick.md');
	const at = tick.indexOf('Capture from the board (a `capture` result for `debug:<n>`');
	assert.ok(at > 0, 'the capture paragraph');
	const para = tick.slice(at, tick.indexOf('\n', at));
	assert.match(para, /Set `role` `flasher`, `hilBefore` `<verdicts>` and `hilMode` `capture`/);
	assert.match(para, /dispatch the `factory-flasher` agent with the key, the absolute worktree path, the mode `capture`, the cases and the `app`/);
	assert.match(para, /handoff\.mjs wait --for <worktree>=hil:<verdicts>/);
	assert.match(para, /spends none of `caps\.maxQaFixAttempts`/);
	assert.match(para, /at `maxInfraErrors`, go to section 6 with reason `bench problem: <last\.summary>`/);
	assert.match(para, /dispatch the `factory-debugger` agent again with the same trigger[^\n]*the log path of each case/);
	assert.match(tick, /`capture` \(a debugger asked for a capture from the board, step 4\)/);
	assert.match(tick, /a `capture` result is handled as in step 4/, 'unstick too');
});

test('the firmware commands exist, say what they do and touch a board only through the flasher', () => {
	for (const f of ['flash-verify.md', 'sim-verify.md', 'hil-test.md', 'size-report.md', 'board.md']) {
		const text = read(f);
		assert.match(text, /^---\ndescription: .+\(usage \/dev-factory:[a-z-]+[^)]*\)\n(argument-hint: '[^']*'\n)?---\n/, `${f}: frontmatter`);
		assert.match(text, new RegExp(`/dev-factory:${f.replace(/\.md$/, '')}`), `${f}: names its own command`);
		// nobody but the flasher opens a port: the commands never type esptool, a monitor or a device
		assert.doesNotMatch(
			text.replace(/do not run `esptool`[^.]*\./g, ''),
			/`esptool [a-z]|idf\.py (flash|monitor)|\/dev\/(cu|tty)/,
			`${f}: no direct board access`,
		);
	}
	for (const f of ['flash-verify.md', 'hil-test.md']) {
		const text = read(f);
		assert.match(text, /config\.mjs" agent flasher/, `${f}: dispatches with the flasher's settings`);
		assert.match(text, /"role":"flasher","hilBefore":<verdicts>/, `${f}: writes the flasher's stage first`);
		assert.match(
			text,
			/handoff\.mjs" wait --for <worktree>=hil:<verdicts>|handoff\.mjs" wait --for <worktree>=hil:<verdicts>/,
			`${f}: waits for the walk`,
		);
	}
	assert.match(read('board.md'), /boards\.mjs" list --json/);
	assert.doesNotMatch(read('board.md'), /boards\.mjs" (add|remove|claim|release)/, 'board only reads');
	assert.match(read('size-report.md'), /bin\/qa\.mjs" size --file/);
	assert.match(read('sim-verify.md'), /flasher\.mjs" judge --worktree <worktree>/);
});

// Each peer stage is a fresh reviewer with its own base context, so the two that have nothing to do are worth not starting.
test('tick stops the peer step after a find stage that claimed nothing', () => {
	const tick = read('tick.md');
	const peer = tick.slice(tick.indexOf('2b. The peer step'), tick.indexOf('3. All required steps clean'));
	assert.match(peer, /After the `find` stage, read `qa\.mjs review status`/);
	assert.match(peer, /closed the axis itself/);
	assert.match(peer, /dispatch neither of the other two stages/);
});

// ---- the tick prompt keeps the loop and reads the conditional steps on demand ----
// The prompt rides every one of the orchestrator's turns, and a pass makes hundreds of them. A step that runs only under a
// condition (bugbot, which is off by default; a block; a merged bug; a non-default missingCriteria) is read when it applies.

const TICK_REFS = () => fs.readdirSync(new URL('../references/tick', import.meta.url)).sort();

test('every conditional step of the tick is a reference, named with the condition that reaches it', () => {
	const tick = read('tick.md');
	assert.deepEqual(TICK_REFS(), ['blocked.md', 'bugbot.md', 'criteria.md', 'validation.md']);
	for (const name of TICK_REFS()) {
		assert.ok(tick.includes(`\${CLAUDE_PLUGIN_ROOT}/references/tick/${name}`), `tick.md does not name ${name} by its plugin-root path`);
		const line = tick.split('\n').find((l) => l.includes(`references/tick/${name}`));
		assert.match(line, /only when|Only when|when a task is to be blocked/, `${name} is read without a condition`);
		assert.match(ref(name), /^# /, `${name} has no title of its own`);
		assert.match(ref(name), /Read by the scheduler pass/, `${name} does not say who reads it`);
	}
	// no reference is left behind by an edit, and none is named that does not exist
	for (const line of tick.split('\n')) {
		const m = /references\/tick\/([\w.-]+)/.exec(line);
		if (m) assert.ok(TICK_REFS().includes(m[1]), `tick.md names ${m[1]}, which is not a reference file`);
	}
});

test('the moved steps are gone from the prompt: a cut, not a copy', () => {
	const tick = read('tick.md');
	// Measured: 93,654 bytes before the conditional steps moved out, 79,249 after (the review round added the cap-stop rule). The
	// ceiling catches a reference being pasted back in - the smallest is 1,932 bytes - not an ordinary paragraph, so it is set
	// above the current size with room to work in rather than right against it.
	assert.ok(tick.length < 85000, `tick.md is ${tick.length} bytes`);
	const moved = {
		'blocked.md': 'blocked.prev.json',
		'bugbot.md': 'resolveReviewThread',
		'criteria.md': 'ASSUMED CRITERIA BLOCK',
		'validation.md': 'factory-regression',
	};
	for (const [name, needle] of Object.entries(moved)) {
		assert.ok(!tick.includes(needle), `${needle} is still in tick.md, so ${name} is a copy rather than a move`);
		assert.ok(ref(name).includes(needle), `${needle} did not reach ${name}`);
	}
});

test('every "section 6" pointer still resolves: each moved section keeps its heading in the prompt', () => {
	const tick = read('tick.md');
	assert.match(tick, /^## 6\. Blocked path$/m, 'the pointers to section 6 above it must find something');
	assert.match(tick, /Every "section 6" above means this/);
	assert.match(tick, /^## 5b\. Validation of merged work$/m);
	assert.match(tick, /^### Bugbot \(only when `review\.bugbot` is true\)$/m);
});

test('the tick claims at most the tickets its session was given, finishes them, and reports what it left', () => {
	const tick = read('tick.md');
	assert.match(tick, /DF_TICK_TICKETS/, 'the session is told its ticket budget');
	const claim = tick.slice(tick.indexOf('## 3. Claim'), tick.indexOf('## 4. Build'));
	assert.match(claim, /DF_TICK_TICKETS/, 'and the claim step reads it');
	const exit = tick.slice(tick.indexOf('## 7. Exit'));
	assert.match(exit, /left=/, 'the result line says how many startable tasks are still waiting');
	assert.match(exit, /fresh context|a session that ends/i, 'and why the session ends rather than claiming more');
	// a free slot may still be refilled inside the session's budget (caps.maxConcurrent above 1), but not past it: claiming
	// "until the queue is empty" is what grew one context across every ticket of a pass
	assert.doesNotMatch(tick, /until the queue is empty or the budget is near its end/);
	assert.match(tick, /as long as this session's ticket budget \(section 3\) has a ticket left/);
	assert.match(tick, /With the budget spent, finish the tasks in flight and end the session/);
});

// A cap stop holds for the next session too, so it must zero `left`: a repository sitting at caps.maxOpenPrs with a full queue
// would otherwise start a session per ceiling slot, each paying its base context to claim nothing.
test('a cap stop means left=0, so the pass does not start sessions that can claim nothing', () => {
	const tick = read('tick.md');
	const caps = tick.slice(tick.indexOf('## 1. Caps'), tick.indexOf('## 1b. Strays'));
	assert.match(caps, /report `left=0` in section 7/);
	assert.match(caps, /would start session after session that can claim nothing/);
	const exit = tick.slice(tick.indexOf('## 7. Exit'));
	assert.match(exit, /any cap in section 1 \(open PRs, the breaker, concurrency\), the usage gate, the pass budget or a low disk/);
	assert.match(exit, /Only a ticket budget spent on tickets \(section 3\) leaves `left` above 0/);
	for (const cap of ['prs', 'breaker']) assert.ok(exit.includes(`deferred=<n> (${cap})`), cap);
});
