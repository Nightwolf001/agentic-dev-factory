// Deny rules for a factory agent's shell. Pure function so it is unit-tested; guard-bash.sh feeds it
// the PreToolUse hook input. A hook sees command strings only, so this is a guard against mistakes
// and against ordinary bypasses (wrappers, global options, substitutions, inline interpreters), not a
// sandbox: an agent that writes and runs its own program is stopped by the real separation, which is that
// the builder has no task-tracker or GitHub tools, the scheduler holds the credentials, and the scheduler merges only through
// automerge.mjs, which a factory agent is refused (gh pr merge stays denied for everyone).
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
	LIMITS,
	Unjudgeable,
	ancestorOfProtected,
	budget,
	candidates,
	envOf,
	globMatch,
	hasGlob,
	namesEnvFile,
	protectedPlace,
	realPath,
	resolveWord,
	runStatePlace,
	runStateRoot,
	unquote as shellUnquote,
	triesTakeover,
} from './guard-paths.mjs';
import { KEY_WHY, SERIAL_WHY, VEX_WHY, denyBenchPower, denyFirmware, namesKey, namesVex, opensSerial } from './firmware-guard.mjs';
import { PLUGIN_ROOT } from './plugin-root.mjs';
import { PROJECT_DIR, PROJECT_FILES } from './project-dir.mjs';

// `node <plugin>/bin/qa.mjs <rest>`: the real script of this plugin (its own directory, quoted or not), or one vendored at
// dev-factory/ in the working directory (`dev-factory/bin/qa.mjs`, with or without `./`). A file called qa.mjs that an agent wrote
// elsewhere, `./evil/dev-factory/bin/qa.mjs` included, is not it.
const escapeRe = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
export function qaBin(rest = '') {
	const own = `"?${escapeRe(PLUGIN_ROOT)}/bin/qa\\.mjs"?`;
	return new RegExp(`^node\\s+(?:${own}|(?:\\./)?dev-factory/bin/qa\\.mjs)\\s${rest ? `+${rest}` : ''}`);
}

// `node <plugin>/scripts/config.mjs get <one.setting>`: a read-only role may read one setting of the merged configuration (the
// repository skills of its phase, the files a reviewer reads first). Nothing but a dotted name follows `get`.
export function configGet() {
	const own = `"?${escapeRe(PLUGIN_ROOT)}/scripts/config\\.mjs"?`;
	return new RegExp(`^node\\s+(?:${own}|(?:\\./)?dev-factory/scripts/config\\.mjs)\\s+get\\s+[A-Za-z][\\w.]*$`);
}

// `node <plugin>/scripts/<name> <rest>`: one of this plugin's own scripts (its own directory, quoted or not, or vendored at dev-factory/).
export function pluginScript(name, rest = '') {
	const own = `"?${escapeRe(PLUGIN_ROOT)}/scripts/${escapeRe(name)}"?`;
	return new RegExp(`^node\\s+(?:${own}|(?:\\./)?dev-factory/scripts/${escapeRe(name)})\\s${rest ? `+${rest}` : ''}`);
}

const PROTECTED = new Set(['develop', 'preprod', 'main', 'master']);
// The flasher edits nothing either: it runs the board through flasher.mjs and records through qa.mjs, and its shell allows only that.
const READ_ONLY_ROLES = new Set(['reviewer', 'debugger', 'researcher', 'flasher']);

const base = (t) => t.replace(/^\\/, '').replace(/^.*\//, '');

// Splits on ; && || | & and newlines outside quotes, so `grep -E "a|b"` stays one command. Null when a quote is open.
function splitTop(command) {
	const parts = [];
	let cur = '';
	let q = null;
	for (let i = 0; i < command.length; i++) {
		const c = command[i];
		const n = command[i + 1];
		if (q) {
			cur += c;
			if (c === '\\' && q === '"' && n !== undefined) cur += command[++i];
			else if (c === q) q = null;
			continue;
		}
		if (c === '\\' && n !== undefined) {
			cur += c + command[++i];
			continue;
		}
		if (c === "'" || c === '"') {
			q = c;
			cur += c;
			continue;
		}
		if (c === '>' && n === '&') {
			cur += c + command[++i];
			while (/[\d-]/.test(command[i + 1] ?? '')) cur += command[++i];
			continue;
		}
		if (c === '&' && n === '>') {
			cur += '>';
			i++;
			continue;
		}
		if (';|&\n'.includes(c)) {
			parts.push(cur);
			cur = '';
			if ((c === '&' || c === '|') && n === c) i++;
			continue;
		}
		cur += c;
	}
	parts.push(cur);
	return q ? null : parts;
}

// Command substitutions (balanced, so $(a $(b)) yields the outer text and the recursion in segments() reaches the inner)
// and `sh -c` payloads run as commands of their own, so each is judged on its own.
// The command with the text inside single quotes blanked out (same length): `$(...)` and backticks are literal there, so a review
// finding that quotes `npx expo lint` is not a command. Inside double quotes they still run, so those are kept.
export function maskSingleQuoted(command) {
	let out = '';
	let dq = false;
	for (let i = 0; i < command.length; i++) {
		const c = command[i];
		if (c === '\\' && i + 1 < command.length) {
			out += c + command[++i];
		} else if (c === '"') {
			dq = !dq;
			out += c;
		} else if (c === "'" && !dq) {
			const end = command.indexOf("'", i + 1);
			if (end < 0) return out + command.slice(i);
			out += "'" + ' '.repeat(end - i - 1) + "'";
			i = end;
		} else out += c;
	}
	return out;
}

function nested(raw) {
	const out = [];
	const command = maskSingleQuoted(raw);
	for (let i = 0; i < command.length - 1; i++) {
		if (command[i + 1] !== '(' || !'$<>'.includes(command[i])) continue;
		let depth = 1;
		let j = i + 2;
		for (; j < command.length && depth; j++) depth += command[j] === '(' ? 1 : command[j] === ')' ? -1 : 0;
		out.push(command.slice(i + 2, depth ? j : j - 1));
		i = j - 1;
	}
	for (const m of command.matchAll(/`([^`]*)`/g)) out.push(m[1]);
	for (const m of raw.matchAll(/\b(?:ba|z|da|k)?sh\s+(?:-\w+\s+)*-\w*c\s+(?:'([^']*)'|"([^"]*)")/g)) out.push(m[1] ?? m[2]);
	return out;
}

// Words of a segment, split on whitespace outside quotes, so FOO="a b" is one word.
function tokenize(seg) {
	const out = [];
	let cur = '';
	let q = null;
	for (const c of seg) {
		if (q) {
			cur += c;
			if (c === q) q = null;
		} else if (c === "'" || c === '"') {
			q = c;
			cur += c;
		} else if (/\s/.test(c)) {
			if (cur) out.push(cur);
			cur = '';
		} else cur += c;
	}
	if (cur) out.push(cur);
	return out;
}

const KEYWORD = /^(then|do|else|elif|if|while|until|!|\{|\()\s+/;

// A heredoc with a quoted tag (<<'EOF') is text: nothing in it expands, so its lines are not commands, unless the command reading it
// is an interpreter (bash <<'EOF' runs them). An unquoted tag expands $(...) in its body, so those lines stay to be judged.
const INTERPRETERS =
	/^(?:\w+=\S*\s+)*(?:sudo\s+|env\s+|exec\s+|command\s+)*(?:ba|z|da|k)?sh\b|^(?:\w+=\S*\s+)*(?:sudo\s+|env\s+|exec\s+)*(node|nodejs|bun|deno|python[\d.]*|ruby|perl|php|lua|osascript|awk|xargs|source|\.|eval)\b/;
export function stripHeredocs(command) {
	if (!command.includes('<<')) return command;
	const lines = command.split('\n');
	const out = [];
	for (let i = 0; i < lines.length; i++) {
		out.push(lines[i]);
		const m = /<<-?\s*(?:'([^'\n]+)'|"([^"\n]+)"|\\(\w+))/.exec(lines[i]);
		if (!m || /<<</.test(lines[i]) || INTERPRETERS.test(lines[i].replace(/^[\s({]+/, ''))) continue;
		const tag = m[1] ?? m[2] ?? m[3];
		const stripTabs = /<<-/.test(lines[i]);
		let end = -1;
		for (let j = i + 1; j < lines.length; j++) {
			if ((stripTabs ? lines[j].replace(/^\t+/, '') : lines[j]) === tag) {
				end = j;
				break;
			}
		}
		if (end > i) i = end; // the body and its tag line are data
	}
	return out.join('\n');
}

// A segment that changes the shell later commands run in: it sets a variable (NAME=, NAME+=, NAME[i]=, or a builtin that
// assigns one: read, printf -v, mapfile, let, getopts, for, select), exports or unsets one, makes later assignments exported
// (set -a), defines an alias or a function, remaps a command (hash -p, enable), sets a trap, or runs code in this shell
// (source, ., eval, exec). builtin and command can run any of those, so they count too. A word is enough: which of its uses
// is harmless is not worked out.
const SHELL_WORDS =
	'export|declare|typeset|local|readonly|read|printf|mapfile|readarray|let|getopts|hash|select|for|set|unset|source|alias|shopt|builtin|command|exec|trap|eval|enable|function';
const CHANGES_SHELL = new RegExp(`^(\\w+(\\[[^\\]]*\\])?\\+?=|(${SHELL_WORDS}|\\.)(\\s|$)|[^\\s(){}=]+\\s*\\(\\s*\\))`);

// Strips leading VAR=value assignments and control keywords. With `found` (at the top level), sets found.own to the number of
// the command's own segments, which come first in what is returned, and found.changesShell when one of them changes the shell
// (CHANGES_SHELL; a leading VAR=value counts, though it is stripped from what is returned).
export function segments(command, depth = 0, found = null) {
	command = stripHeredocs(command);
	const own = (splitTop(command) ?? command.split(/&&|\|\||[;&|\n]/))
		.map((s) => {
			let t = s.trim();
			for (let prev = ''; prev !== t; ) {
				prev = t;
				if (found && CHANGES_SHELL.test(t)) found.changesShell = true;
				t = t.replace(/^(\w+=(?:"[^"]*"|'[^']*'|\S*)\s+)+/, '').replace(KEYWORD, '');
			}
			// a subshell or group written without a space, (git push) or {git push}: the command inside is judged, not the bracket
			const opened = /^[({]/.test(t);
			t = t.replace(/^[({]+\s*/, '');
			if (opened) t = t.replace(/\s*[)}]+$/, '');
			// a group opened in an earlier part of the line closes in this one: (git status; ls)
			else if (/[)}]$/.test(t)) {
				const count = (re) => (t.match(re) ?? []).length;
				while (/[)}]$/.test(t) && count(/\)/g) > count(/\(/g) && !/\$\([^)]*\)$/.test(t)) t = t.replace(/\s*[)}]$/, '');
			}
			// checked again past a bracket and a keyword: (GH_HOST=x; gh ...), if X=1 gh ...
			if (found && (CHANGES_SHELL.test(t) || CHANGES_SHELL.test(t.replace(KEYWORD, '')))) found.changesShell = true;
			return t;
		})
		.filter(Boolean);
	if (found) found.own = own.length;
	return depth > 3 ? own : [...own, ...nested(command).flatMap((n) => segments(n, depth + 1))];
}

// Commands that run another command: a wrapper hides git or gh from a check on the first word.
const WRAPPERS = {
	command: [],
	builtin: [],
	exec: [],
	nohup: [],
	time: [],
	setsid: [],
	env: ['-u', '-C', '-S'],
	sudo: ['-u', '-g', '-h', '-p', '-C', '-U', '-T'],
	nice: ['-n'],
	xargs: ['-n', '-I', '-L', '-P', '-s', '-d', '-E', '-a', '-R', '-S'],
	timeout: ['-s', '-k'],
	gtimeout: ['-s', '-k'],
	stdbuf: ['-i', '-o', '-e'],
};

// Whether the command runs run-context.mjs: a launcher of scripts (node, bun, deno, tsx, npx and the rest of SCRIPT_RUNNERS, past
// their options, whatever they are), a package manager's exec, or find with -exec, with the file named anywhere in its words; or the
// file started as a program. A command that only names the file (grep, cat, sed, a find that only lists) does not run it.
const PACKAGE_EXEC = new Set(['exec', 'x', 'dlx', 'node']);
const runsRunContext = (cmd, args) => {
	if (cmd === 'run-context.mjs') return true;
	const runs =
		SCRIPT_RUNNERS.has(cmd) ||
		(['npm', 'pnpm', 'yarn'].includes(cmd) && args.some((a) => PACKAGE_EXEC.has(a))) ||
		(cmd === 'find' && args.some((a) => /^-(exec|execdir|ok|okdir)$/.test(a)));
	return runs && args.some((a) => a.toLowerCase().includes('run-context.mjs'));
};

// -> { cmd, args, tokens }: the command a segment really runs, past wrappers, with its basename.
function invocation(seg) {
	const raw = tokenize(seg);
	const tokens = raw.map(shellUnquote);
	let t = tokens;
	for (;;) {
		while (t.length && /^\w+=/.test(t[0])) t = t.slice(1);
		const head = base(t[0] ?? '');
		if (!Object.hasOwn(WRAPPERS, head)) break;
		t = t.slice(1);
		while (t.length && (t[0].startsWith('-') || /^\w+=/.test(t[0]))) t = WRAPPERS[head].includes(t[0]) ? t.slice(2) : t.slice(1);
		if ((head === 'timeout' || head === 'gtimeout') && /^\d/.test(t[0] ?? '')) t = t.slice(1);
	}
	// raw: the same words as written, quotes kept, for the path checks (a glob or a brace list in quotes is text)
	return { cmd: base(t[0] ?? ''), args: t.slice(1), tokens, raw, head: t[0] ?? '' };
}

const GIT_VALUE_OPTS = new Set([
	'-C',
	'-c',
	'--git-dir',
	'--work-tree',
	'--namespace',
	'--exec-path',
	'--super-prefix',
	'--config-env',
	'--attr-source',
]);
// Config a one-off `git -c` may set: nothing that rewrites aliases, hooks, remotes, credentials or programs.
const SAFE_GIT_CONFIG = /^(advice\.\w+|color\.\w+|core\.(quotepath|safecrlf|autocrlf)|user\.(name|email))=/;
// core.hooksPath=/dev/null switches the repository's hooks off, and only for git that reaches the network: the form that runs outside
// the sandbox (settings.factory.json), so no hook a run wrote (a tracked .husky/ file, say) runs there. A commit keeps its hooks.
const NETWORK_GIT = new Set(['push', 'fetch', 'pull', 'ls-remote']);
const hooksOff = (value, sub) => value === 'core.hooksPath=/dev/null' && NETWORK_GIT.has(sub);

function gitParts(args) {
	for (let i = 0; i < args.length; i++) {
		if (!args[i].startsWith('-')) return { sub: args[i], rest: args.slice(i + 1), globals: args.slice(0, i) };
		if (GIT_VALUE_OPTS.has(args[i])) i++;
	}
	return { sub: undefined, rest: [], globals: args };
}

// Commits and PR text carry the person's own identity, never an agent's: no Co-Authored-By or "generated with" line, no
// author override, no identity set through config or environment. Switched off with git.agentAttribution.
const AGENT_MARK = /co-authored-by|noreply@anthropic\.com|generated with\b.{0,40}claude/i;
const PROGRAM_ENV =
	/(^|[\s;&|(])(GIT_(DIR|COMMON_DIR|SSH|SSH_COMMAND|ASKPASS|EXTERNAL_DIFF|PAGER|EDITOR|SEQUENCE_EDITOR|EXEC_PATH|PROXY_COMMAND|CONFIG_(COUNT|KEY_\d+|VALUE_\d+|GLOBAL|SYSTEM|PARAMETERS))|BASH_ENV|LD_PRELOAD|LD_LIBRARY_PATH|DYLD_(INSERT_LIBRARIES|LIBRARY_PATH)|PROMPT_COMMAND)=/;
const IDENTITY_ENV = /(^|\s)GIT_(AUTHOR|COMMITTER)_(NAME|EMAIL|DATE)=/;
// variables that send gh to another host, as another account, from another configuration or at another repository
const GH_NAMES = new Set(['GH_HOST', 'GH_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_TOKEN', 'GITHUB_ENTERPRISE_TOKEN', 'GH_CONFIG_DIR', 'GH_REPO']);
const DECLARERS = new Set(['export', 'declare', 'typeset', 'local', 'readonly']);
const READ_VALUE_OPTS = new Set(['-p', '-d', '-t', '-u', '-n', '-N', '-i', '-C', '-c', '-O', '-s']);
const ASSIGNMENT = /^([A-Za-z_]\w*)(\[[^\]]*\])?\+?=(.*)$/s;
const IDENTIFIER = /^[A-Za-z_]\w*$/;

// The variables a command sets, in the places the shell assigns them, so a name inside quoted text (a commit message, an echo,
// a grep pattern) is not one: leading NAME=value words, env's arguments (env -S strings included), export, declare, typeset,
// local and readonly arguments however they are quoted, the targets of read, mapfile and readarray, and printf -v. Commands in
// $(...), backticks and sh -c strings are read too. -> [{ name, value }], value null when the shell reads it from elsewhere. A
// command with an open quote cannot be split, and every NAME= in it counts.
export function assignedVariables(command, depth = 0) {
	command = stripHeredocs(String(command));
	const parts = splitTop(command);
	if (!parts) return [...command.matchAll(/([A-Za-z_]\w*)\+?=(\S*)/g)].map((m) => ({ name: m[1], value: shellUnquote(m[2]) }));
	const out = [];
	const assign = (word) => {
		const m = ASSIGNMENT.exec(word);
		if (m) out.push({ name: m[1], value: m[3] });
		return !!m;
	};
	for (const part of parts) {
		const raw = tokenize(part.trim().replace(/^[({\s]+/, ''));
		let i = 0;
		while (i < raw.length && /^(then|do|else|elif|if|while|until|!|\{|\()$/.test(raw[i])) i++;
		// a leading assignment is a word the shell reads unquoted up to its =: "GH_TOKEN=x" in quotes is a command name
		while (i < raw.length && /^[A-Za-z_]\w*(\[[^\]]*\])?\+?=/.test(raw[i]) && assign(shellUnquote(raw[i]))) i++;
		const words = raw.slice(i).map(shellUnquote);
		let w = 0;
		for (;;) {
			const head = base(words[w] ?? '');
			if (!Object.hasOwn(WRAPPERS, head)) break;
			w++;
			while (w < words.length) {
				const a = words[w];
				if (head === 'env' && /^(-S|--split-string)$/.test(a)) {
					out.push(...assignedVariables(words[w + 1] ?? '', depth + 1));
					w += 2;
				} else if (head === 'env' && /^--split-string=/.test(a)) {
					out.push(...assignedVariables(a.slice(a.indexOf('=') + 1), depth + 1));
					w++;
				} else if (a.startsWith('-')) w += WRAPPERS[head].includes(a) ? 2 : 1;
				else if (head === 'env' && assign(a)) w++;
				else break;
			}
		}
		const cmd = base(words[w] ?? '');
		const args = words.slice(w + 1);
		if (DECLARERS.has(cmd)) for (const a of args) if (!a.startsWith('-')) assign(a);
		if (['read', 'mapfile', 'readarray'].includes(cmd))
			for (let j = 0; j < args.length; j++) {
				if (cmd === 'read' && READ_VALUE_OPTS.has(args[j])) j++;
				else if (IDENTIFIER.test(args[j])) out.push({ name: args[j], value: null });
			}
		if (cmd === 'printf')
			for (let j = 0; j < args.length; j++) {
				if (args[j] === '-v') out.push({ name: args[j + 1] ?? '', value: null });
				else if (/^-v./.test(args[j])) out.push({ name: args[j].slice(2), value: null });
			}
	}
	if (depth < 3) for (const n of nested(command)) out.push(...assignedVariables(n, depth + 1));
	return out;
}
function denyAttribution(sub, rest, seg) {
	if (sub === 'commit') {
		if (rest.some((a) => /^--(author|reset-author|trailer)\b/.test(a)))
			return 'commits use the git user of this machine: no --author, --reset-author or --trailer';
		if (AGENT_MARK.test(seg)) return 'commit messages carry no Co-Authored-By or generated-by line (git.agentAttribution is false)';
	}
	if (sub === 'config') {
		// reading user.name is fine; giving it a value, or unsetting it, changes whose commits these are
		const at = rest.findIndex((a) => /^user\./i.test(a));
		const writes = rest.some((a) => /^--(unset|unset-all|add|replace-all|edit)$/.test(a));
		if (at > -1 && (writes || rest.slice(at + 1).some((a) => !a.startsWith('-'))))
			return "the git identity is the person's own: user.* is not changed";
	}
	return null;
}

function denyGit(args, ctx, seg) {
	const { sub, rest, globals } = gitParts(args);
	if (ctx.noAttribution) {
		const why = denyAttribution(sub, rest, seg);
		if (why) return why;
	}
	for (let i = 0; i < globals.length; i++) {
		if (globals[i] === '-c' && ctx.noAttribution && /^user\./i.test(globals[i + 1] ?? ''))
			return "the git identity is the person's own: -c user.* is not allowed";
		if (globals[i] === '-c' && !SAFE_GIT_CONFIG.test(globals[i + 1] ?? '') && !hooksOff(globals[i + 1], sub))
			return `git -c ${globals[i + 1] ?? ''} is not allowed`;
		// another repository folder or program folder brings its own hooks and configuration
		if (/^--(git-dir|exec-path|config-env)(=|$)/.test(globals[i]))
			return `git ${globals[i].split('=')[0]} is not allowed: a run uses its worktree's own repository`;
	}
	// network git runs outside the sandbox only as a call of its own from the worktree: `-C` keeps it inside, where it fails
	if (ctx.factory && NETWORK_GIT.has(sub) && (globals.includes('-C') || ctx.cdChained))
		return `git -C, or a cd in the same call, keeps a ${sub} inside the sandbox, where it fails: run \`git -c core.hooksPath=/dev/null ${sub} ...\` as a call of its own (the worktrees share the repository's branches: a push names its branch, \`git -c core.hooksPath=/dev/null push origin <branch>\`)`;
	// the program git runs on the other side of a fetch, pull, clone or ls-remote
	if (['fetch', 'pull', 'clone', 'ls-remote'].includes(sub) && rest.some((a) => /^(--upload-pack|--exec)(=|$)|^-u$/.test(a)))
		return `git ${sub} --upload-pack runs a program of the run's choosing; it is not allowed`;
	if (sub === 'push') {
		const flat = ` ${args.join(' ')}`;
		// -f also hides in a cluster (-fu, -uf), and the words are judged after their quotes are gone
		if (
			/\s(--force|--force-with-lease|--force-if-includes|--delete|--mirror|--all)\b/.test(flat) ||
			/\s-[A-Za-z]*[fd][A-Za-z]*(\s|$)/.test(flat) ||
			/\s\+\S/.test(flat)
		)
			return 'git push with force, delete or mirror flags is not allowed';
		if (rest.some((a) => /^--(repo|receive-pack|exec)\b/.test(a))) return 'git push --repo, --receive-pack and --exec are not allowed';
		// the remote is a name from the repository's own configuration, never an address: a push to one would send the branch elsewhere
		const remote = rest.filter((a) => !a.startsWith('-'))[0];
		if (remote !== undefined && !/^[A-Za-z0-9_-]+$/.test(remote))
			return `git push goes to a configured remote by name, not to ${remote.slice(0, 40)}`;
		if (!ctx.branch) return 'a push needs a known ticket branch; the scheduler does not push';
		// a redirection (2>&1, >log, 2>/dev/null) is the shell's, not a refspec git is given
		const refspecs = rest.filter((a) => !a.startsWith('-') && !/^\d*(>>?|<)(&\d+|&-)?/.test(a)).slice(1);
		for (const r of refspecs) {
			if (r.startsWith(':')) return 'deleting a remote ref is not allowed';
			const target = r.includes(':') ? r.split(':')[1] : r;
			const name = target === 'HEAD' ? ctx.branch : target.replace(/^refs\/heads\//, '');
			if (PROTECTED.has(name)) return `pushing to ${name} is not allowed`;
			if (name !== ctx.branch) return `only the ticket branch ${ctx.branch} may be pushed (got ${name})`;
		}
		if (!refspecs.length && PROTECTED.has(ctx.branch)) return `current branch ${ctx.branch} is protected`;
		if (!refspecs.length && ctx.factory && globals.some((g) => g === 'core.hooksPath=/dev/null'))
			return `name the branch: \`git -c core.hooksPath=/dev/null push origin ${ctx.branch}\` (this call runs from the session's own directory, whose current branch is not the ticket's)`;
	}
	// configuration and remotes decide what program git runs and where it sends things: a run does not change them
	if (sub === 'config') {
		const keys = rest.filter((a) => !a.startsWith('-'));
		const reads = rest.some((a) => /^(--get|--get-all|--get-regexp|--get-urlmatch|-l|--list|--show-origin|--show-scope|--name-only|-z)$/.test(a));
		const writes =
			!reads &&
			(keys.length > 1 || rest.some((a) => /^(--add|--unset|--unset-all|--replace-all|--edit|-e|--rename-section|--remove-section)$/.test(a)));
		const key = (keys[0] ?? '').toLowerCase();
		if (writes && !/^(advice\.\w+|color\.\w+|core\.(quotepath|safecrlf|autocrlf))$/.test(key))
			return `git config ${key.slice(0, 40)} can make git run a program or send to another address, so a run does not set it`;
	}
	if (sub === 'remote' && rest.some((a) => /^(add|set-url|rename|remove|rm|set-branches|set-head)$/.test(a)))
		return 'git remote changes are not made from a run';
	if (sub === 'reset' && /--hard/.test(seg)) return 'git reset --hard is not allowed';
	if (sub === 'branch' && /\s-D\b/.test(seg)) return 'git branch -D is not allowed';
	if (sub === 'clean' && /\s-\w*f/.test(seg)) return 'git clean -f is not allowed';
	if ((sub === 'checkout' || sub === 'switch') && rest.some((a) => PROTECTED.has(a))) return 'switching to a protected branch is not allowed';
	return null;
}

// Positional words of a gh command, past the flags that take a value and may precede the subcommand.
const ghPositionals = (args) => {
	const out = [];
	for (let i = 0; i < args.length; i++) {
		if (['-R', '--repo', '--hostname'].includes(args[i])) i++;
		else if (!args[i].startsWith('-')) out.push(args[i]);
	}
	return out;
};

// `gh api` is a POST as soon as it carries a body field or input, with no -X at all; -X may carry its method attached.
// -i is its only boolean short flag, so a value-taking flag can follow it in one cluster (-iXPOST, -iftitle=x).
function ghApiWrites(args) {
	for (let i = 0; i < args.length; i++) {
		const a = args[i].replace(/^-i+(?=[XfF])/, '-');
		if (/^(-X|--method)(=|$)/.test(a)) {
			const value = a.includes('=') ? a.split('=')[1] : args[i + 1];
			if (!/^GET$/i.test(value ?? '')) return true;
		}
		// the method may be attached to the flag: -XPOST, -XDELETE
		const attached = /^-X(?!=)(.+)$/.exec(a);
		if (attached && !/^GET$/i.test(attached[1])) return true;
		if (/^-[fF]/.test(a) || /^--(field|raw-field|input)(=|$)/.test(a)) return true;
	}
	return false;
}

// The one request to a tracker the scheduler makes with curl: Notion hands out an upload URL for each QA screenshot
// (notion-create-file-upload) and the file goes there as multipart. Only an evidence image, only to a file-upload URL.
const NOTION_UPLOAD_URL = /^https:\/\/api\.notion\.com\/v1\/(?:mcp\/)?file_uploads\/[0-9a-f-]{32,36}\/send$/i;
const EVIDENCE_FILE = /^file=@(?:[^\s"']*\/)?\.dev-factory\/evidence\/[\w.-]+\/run-\d+\/[\w.-]+(;type=image\/[\w.+-]+)?$/;
const unquote = (t) => t.replace(/^(["'])(.*)\1$/, '$2');
function notionUpload(cmd, args) {
	// the helper checks its own file, URL and size (scripts/notion-upload-lib.mjs)
	if (cmd === 'node' && /(^|\/)scripts\/notion-upload\.mjs$/.test(unquote(args[0] ?? ''))) return true;
	if (cmd !== 'curl') return false;
	let urls = 0;
	for (let i = 0; i < args.length; i++) {
		const a = unquote(args[i]);
		const next = unquote(args[i + 1] ?? '');
		if (/^-[sSf]+$/.test(a) || /^--(fail|silent|show-error)$/.test(a)) continue;
		if (a === '-X' && next === 'POST') i++;
		else if (a === '-H' && next && !/[$`]/.test(next)) i++;
		else if (a === '-F' && EVIDENCE_FILE.test(next) && !next.includes('..')) i++;
		else if (NOTION_UPLOAD_URL.test(a)) urls++;
		else return false;
	}
	return urls === 1;
}

// Tokens of a graphql document. Commas, space, tab, CR, LF and # comments are ignored, as the graphql grammar ignores them, so
// neither can hide a field; other characters a regular expression calls whitespace (a no-break space, a line separator) are
// not ignored by graphql and throw here. Strings are one token, so a keyword inside one is not a keyword. An escaped \""" in a
// block string throws too: a server that ends the string there would read the rest as fields. Anything else throws: what cannot
// be read is not judged harmless.
function graphqlTokens(doc) {
	const out = [];
	let i = 0;
	while (i < doc.length) {
		const c = doc[i];
		if (' \t\r\n,'.includes(c)) i++;
		else if (c === '#') while (i < doc.length && doc[i] !== '\n' && doc[i] !== '\r') i++;
		else if (doc.startsWith('"""', i)) {
			let j = i + 3;
			while (j < doc.length && !doc.startsWith('"""', j)) {
				if (doc.startsWith('\\"""', j)) throw new Error('an escaped block-string quote');
				j++;
			}
			if (j >= doc.length) throw new Error('unterminated block string');
			out.push({ kind: 'string' });
			i = j + 3;
		} else if (c === '"') {
			let j = i + 1;
			while (j < doc.length && doc[j] !== '"' && doc[j] !== '\n' && doc[j] !== '\r') j += doc[j] === '\\' ? 2 : 1;
			if (doc[j] !== '"') throw new Error('unterminated string');
			out.push({ kind: 'string' });
			i = j + 1;
		} else if (doc.startsWith('...', i)) {
			out.push({ kind: 'punct', value: '...' });
			i += 3;
		} else if ('!$&()[]{}:=@|'.includes(c)) {
			out.push({ kind: 'punct', value: c });
			i++;
		} else {
			const m =
				/^[_A-Za-z][_0-9A-Za-z]*/.exec(doc.slice(i)) ?? /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?(?![_A-Za-z0-9.])/.exec(doc.slice(i));
			if (!m) throw new Error(`cannot read ${c}`);
			out.push({ kind: /^[_A-Za-z]/.test(m[0]) ? 'name' : 'number', value: m[0] });
			i += m[0].length;
		}
	}
	return out;
}

// True for a read-only document (one query operation, or the {...} shorthand), or for exactly one mutation whose only top-level
// field, aliased or not, is resolveReviewThread. No fragments and no second operation: either could carry another field.
function graphqlAllowed(doc) {
	const t = graphqlTokens(doc);
	const is = (i, value) => t[i]?.kind === 'punct' && t[i].value === value;
	const PAIRS = { '(': ')', '[': ']', '{': '}' };
	// index past the bracket that closes the one at i
	const skip = (i) => {
		const stack = [];
		for (let j = i; j < t.length; j++) {
			if (t[j].kind !== 'punct') continue;
			if (PAIRS[t[j].value]) stack.push(PAIRS[t[j].value]);
			else if (')]}'.includes(t[j].value) && stack.pop() !== t[j].value) throw new Error('unbalanced');
			if (!stack.length) return j + 1;
		}
		throw new Error('unbalanced');
	};
	const name = (i) => {
		if (t[i]?.kind !== 'name') throw new Error('a name was expected');
		return t[i].value;
	};
	const directives = (i) => {
		while (is(i, '@')) {
			name(i + 1);
			i = is(i + 2, '(') ? skip(i + 2) : i + 2;
		}
		return i;
	};
	const ops = [];
	for (let i = 0; i < t.length; ) {
		let type = 'query';
		if (!is(i, '{')) {
			type = name(i);
			if (!['query', 'mutation', 'subscription'].includes(type)) return false;
			i++;
			if (t[i]?.kind === 'name') i++;
			if (is(i, '(')) i = skip(i);
			i = directives(i);
			if (!is(i, '{')) return false;
		}
		ops.push({ type, at: i });
		i = skip(i);
	}
	if (ops.length !== 1) return false;
	const [op] = ops;
	if (op.type === 'query') return true;
	if (op.type !== 'mutation') return false;
	const fields = [];
	let i = op.at + 1;
	while (!is(i, '}')) {
		if (is(i, '...')) return false;
		let field = name(i);
		i++;
		if (is(i, ':')) {
			field = name(i + 1);
			i += 2;
		}
		if (is(i, '(')) i = skip(i);
		i = directives(i);
		if (is(i, '{')) i = skip(i);
		fields.push(field);
	}
	return fields.length === 1 && fields[0] === 'resolveReviewThread';
}

// The flags of `gh api` the graphql exception knows. A value flag's value is the next word, or attached (--jq=.x, -q.x, -q=.x);
// -i is the only boolean short flag, so it may lead a cluster (-iq.x). Every other flag is unknown: it might take a value and
// so swallow a word, which would make another word the endpoint (`gh api -t graphql repos/o/r/merges ...` posts to /merges).
const GH_API_VALUE = new Set([
	'-H',
	'--header',
	'-q',
	'--jq',
	'-t',
	'--template',
	'-p',
	'--preview',
	'--cache',
	'--hostname',
	'-R',
	'--repo',
	'-f',
	'-F',
	'--field',
	'--raw-field',
]);
const GH_API_BOOL = new Set(['-i', '--include', '--paginate', '--slurp', '--silent', '--verbose']);

// -> { positionals, flags: [[flag, value]] } for the words after `gh`, or { bad } naming a flag outside the tables above.
function ghApiWords(args) {
	const positionals = [];
	const flags = [];
	for (let i = 0; i < args.length; i++) {
		if (!args[i].startsWith('-')) {
			positionals.push(args[i]);
			continue;
		}
		const a = args[i].replace(/^-i+(?=[A-Za-z])/, '-');
		let m;
		if (GH_API_BOOL.has(a)) continue;
		if (GH_API_VALUE.has(a)) {
			if (i + 1 >= args.length) return { bad: `${a} with no value` };
			flags.push([a, args[++i]]);
		} else if ((m = /^(--[a-z-]+)=([^]*)$/.exec(a)) && GH_API_VALUE.has(m[1])) flags.push([m[1], m[2]]);
		else if ((m = /^(-[HqtpRfF])=?([^]+)$/.exec(a))) flags.push([m[1], m[2]]);
		else return { bad: a.split('=')[0].slice(0, 40) };
	}
	return { positionals, flags };
}

// True when a raw word (quotes still in it) has a < or > outside quotes, which bash reads as a redirection.
function unquotedAngle(word) {
	let q = null;
	for (let i = 0; i < word.length; i++) {
		const c = word[i];
		if (q) {
			if (c === q) q = null;
			else if (q === '"' && c === '\\') i++;
		} else if (c === '\\') i++;
		else if (c === "'" || c === '"') q = c;
		else if (c === '<' || c === '>') return true;
	}
	return false;
}

// The words gh receives, with the redirections bash takes out first: >f, > f, >>f, 2>f, 2>&1, >&2, &>f, >|f, <f. Read from
// the raw words of the segment, so a quoted '>' stays an argument as it does for bash. -> { args } or { bad }. A here-document
// or here-string is refused: gh never needs standard input here, and the guard does not read what it carries. A redirect
// the guard cannot take apart ({fd}>f, a>b, >(cmd)) is refused too. What a redirect writes to is judged by the file rules.
function withoutRedirects(args, seg) {
	const raw = tokenize(seg).slice(1);
	if (raw.length !== args.length) return { bad: 'words the guard could not line up' };
	const kept = [];
	for (let i = 0; i < raw.length; i++) {
		const w = raw[i];
		if (!unquotedAngle(w)) {
			kept.push(args[i]);
			continue;
		}
		if (/^\d*<</.test(w)) return { bad: 'a here-document or here-string' };
		if (/^(\d*(>>?|>\||<)|&>>?)$/.test(w)) {
			// the operator alone: its target is the next word
			if (i + 1 >= raw.length || unquotedAngle(raw[i + 1])) return { bad: `a redirect with no target (${w})` };
			i++;
			continue;
		}
		if (/^\d*[<>]&(\d+-?|-)$/.test(w)) continue;
		// a file target; >&word and <&word take only a descriptor (above): >&file writes a file the file rules do not read
		const m = /^(?:\d*(?:>>?|>\||<)|&>>?)([^&].*)$/.exec(w);
		if (m && !m[1].startsWith('(') && !unquotedAngle(m[1])) continue;
		return { bad: `a redirect the guard cannot read (${w.slice(0, 30)})` };
	}
	return { args: kept };
}

// $ or a backquote outside single quotes in the raw text of the command: the shell expands it after the guard has read the
// words, so the document gh sends would not be the one judged. A backslash-escaped one counts too (it is never needed); an
// unclosed quote cannot be judged.
function shellExpands(raw) {
	let q = null;
	for (let i = 0; i < raw.length; i++) {
		const c = raw[i];
		if (q === "'") {
			if (c === "'") q = null;
		} else if (c === '$' || c === '`') return true;
		else if (c === '\\') {
			if (raw[i + 1] === '$' || raw[i + 1] === '`') return true;
			i++;
		} else if (q === '"') {
			if (c === '"') q = null;
		} else if (c === "'" || c === '"') q = c;
	}
	return q !== null;
}

// The scheduler resolves the review threads it has answered, and reads them; a graphql mutation is allowed only for that.
// - Exactly `gh api graphql`, with only the flags gh api has (see GH_API_VALUE). graphql through a field is a POST on its own,
//   so no method flag or --input is ever needed.
// - Exactly one field named query (gh sends the last of a repeated key, query[]= sends it too), read in full by graphqlAllowed.
//   No {owner}, {repo} or {branch} in it: gh fills those after the guard has read it.
// - No -F or --field value from a file or stdin (@): gh would read and send what the guard cannot see, a secret included.
// - No host but github.com, and a repository only as owner/name (HOST/owner/name names another host).
// - gh is the first word, typed at the top of a command that does not change the shell (CHANGES_SHELL). A gh call inside
//   `bash -c "..."`, `$(...)` or backquotes is read by that shell after its own expansion, so the quotes the guard sees are not
//   the ones that count; a variable (GH_HOST, GH_TOKEN, GH_CONFIG_DIR, or any other: none is judged harmless), a function or
//   a wrapper (env NAME=value gh) decides where gh sends the request and as whom.
// - Nothing the shell expands in the segment, and only the redirections withoutRedirects can take apart.
// -> null when the call is allowed, or the reason it is not, in words the scheduler can act on.
function graphqlRefusal(args, seg, where) {
	if (where.nested) return "it runs inside another shell's string or a substitution ($(...), backquotes, sh -c)";
	// a wrapper first: `command gh ...` is a wrapper, though `command` also counts as a word that changes the shell
	if (where.wrapped) return 'gh is not the first word (a wrapper such as env or command, or a path to gh)';
	if (where.changesShell)
		return 'the command sets a variable or changes the shell (NAME=value, export, read, for, set, alias, a function, builtin, command and the like)';
	if (shellExpands(seg))
		return 'a $ or a backquote outside single quotes (or an unclosed quote), which the shell expands after the guard has read it';
	const bare = withoutRedirects(args, seg);
	if (bare.bad) return bare.bad;
	const words = ghApiWords(bare.args);
	if (words.bad) return `unknown or refused flag ${words.bad}`;
	const { positionals, flags } = words;
	if (positionals.length !== 2 || positionals[0] !== 'api' || positionals[1] !== 'graphql')
		return `the endpoint is not exactly graphql (gh would get: ${positionals.join(' ').slice(0, 60)})`;
	const queries = [];
	for (const [flag, value] of flags) {
		if (flag === '--hostname' && value !== 'github.com') return 'a --hostname other than github.com';
		if (/^(-R|--repo)$/.test(flag) && !/^[\w.-]+\/[\w.-]+$/.test(value)) return `${flag} other than owner/name`;
		if (!/^(-f|-F|--field|--raw-field)$/.test(flag)) continue;
		const eq = value.indexOf('=');
		if (eq < 1) return `a field that is not key=value (${flag} ${value.slice(0, 30)})`;
		const [key, v] = [value.slice(0, eq), value.slice(eq + 1)];
		if ((flag === '-F' || flag === '--field') && v.startsWith('@'))
			return `an @ file or stdin value (${flag} ${key}=@...), which gh would read and send`;
		if (/^query(\[|$)/.test(key)) queries.push(v);
	}
	if (queries.length !== 1) return `${queries.length} query fields (exactly one is needed)`;
	if (queries[0].startsWith('@')) return 'the query is an @ file or stdin, which the guard cannot read';
	if (/\{(owner|repo|branch)\}/.test(queries[0])) return 'the query has {owner}, {repo} or {branch}, which gh fills in after the guard has read it';
	try {
		if (!graphqlAllowed(queries[0]))
			return 'the query is neither one read operation nor one mutation whose only field is resolveReviewThread (no fragments, no second operation)';
	} catch (e) {
		return `the query cannot be read (${e.message})`;
	}
	return null;
}

const GRAPHQL_HOW =
	"the scheduler's graphql exception covers one gh api graphql call typed as the first word of a command that sets no variable, with a single-quoted query, no $ or backquote outside single quotes, no wrapper, no -X/--method/--input and no @file; write one literal `gh api graphql -f query='...'` command per thread (a redirect such as >/dev/null is fine)";

const FACTORY_ROLES = new Set(['builder', 'reviewer', 'debugger', 'researcher', 'improver', 'promoter', 'flasher']);
const ISSUE_WRITES = ['create', 'edit', 'close', 'reopen', 'comment', 'delete', 'transfer', 'lock', 'unlock', 'pin', 'unpin', 'develop'];

// `owner/repo` of a worktree's origin on github.com, lower case, or null when there is none or it is elsewhere. Read only when a
// command names a repository, and once per worktree.
const ORIGINS = new Map();
function originRepo(root) {
	if (!ORIGINS.has(root)) {
		const r = spawnSync('git', ['-C', root, 'remote', 'get-url', 'origin'], { encoding: 'utf8', timeout: 5000 });
		const m = /github\.com[:/]([\w.-]+\/[\w.-]+?)(\.git)?\/?$/i.exec((r.stdout ?? '').trim());
		ORIGINS.set(root, r.status === 0 && m ? m[1].toLowerCase() : null);
	}
	return ORIGINS.get(root);
}

function denyGh(args, ctx = {}, seg = '', where = { nested: true }) {
	const p = ghPositionals(args);
	// another repository or host chosen by a flag: a run works on its own repository through the gh it was given
	if (FACTORY_ROLES.has(ctx.role)) {
		const why = 'gh is not pointed at another repository or host from a run (-R, --repo, --hostname)';
		if (args.some((a) => a === '--hostname' || a.startsWith('--hostname='))) return why;
		// judged where the run's worktree is known (the hook always gives it): only its own origin repository may be named
		if (ctx.root)
			for (let i = 0; i < args.length; i++) {
				const a = args[i];
				const named = a === '-R' || a === '--repo' ? args[i + 1] : a.startsWith('--repo=') ? a.slice(7) : /^-R./.test(a) ? a.slice(2) : null;
				if (named === null) continue;
				const own = originRepo(ctx.root);
				if (
					!own ||
					String(named ?? '')
						.replace(/^(https?:\/\/)?github\.com\//i, '')
						.replace(/\.git$/, '')
						.toLowerCase() !== own
				)
					return why;
			}
	}
	// the label that approves a firmware secure-version bump is a person's to add: the bump burns an eFuse bit on every device
	if (FACTORY_ROLES.has(ctx.role) && p[0] === 'pr' && ['create', 'edit'].includes(p[1])) {
		const approval = (ctx.approvalLabels ?? ['secure-version-approved']).map((l) => String(l).toLowerCase()).filter(Boolean);
		const given = [];
		for (let i = 0; i < args.length; i++) {
			const a = args[i];
			if (['--add-label', '--label', '-l'].includes(a)) given.push(args[i + 1] ?? '');
			else if (/^--(add-)?label=/.test(a)) given.push(a.slice(a.indexOf('=') + 1));
			else if (/^-l./.test(a)) given.push(a.slice(2));
		}
		const names = given.flatMap((g) => shellUnquote(String(g)).split(',')).map((g) => g.trim().toLowerCase());
		if (names.some((n) => approval.includes(n) || /[$`*?[]/.test(n)))
			return `the label ${approval[0] ?? 'release.secureVersionLabel'} approves a secure-version bump, which burns an eFuse bit on every device; only a person adds it`;
	}
	if (FACTORY_ROLES.has(ctx.role) && p[0] === 'issue' && ISSUE_WRITES.includes(p[1]))
		return 'issues are the task tracker: only the scheduler writes to it, a factory agent does not (gh issue ' + p[1] + ')';
	if (ctx.noAttribution && p[0] === 'pr' && ['create', 'edit', 'comment'].includes(p[1]) && AGENT_MARK.test(seg))
		return 'PR text carries no Co-Authored-By or generated-by line (git.agentAttribution is false)';
	if (p[0] === 'pr' && ['merge', 'review', 'ready', 'close', 'reopen'].includes(p[1])) return `gh pr ${p[1]} is reserved for people`;
	if (p[0] === 'api' && ghApiWrites(args)) {
		const plainRefusal = 'gh api writes are not allowed: no -X other than GET, no body field, no --input';
		if (FACTORY_ROLES.has(ctx.role)) return plainRefusal;
		const why = graphqlRefusal(args, seg, where);
		// the scheduler that meant the graphql exception is told what kept it out; any other write keeps the plain refusal
		if (why) return args.includes('graphql') ? `${plainRefusal}; ${GRAPHQL_HOW}. Here: ${why}` : plainRefusal;
	}
	if (
		p[0] === 'auth' &&
		(p[1] === 'token' || p[1] === 'refresh' || p[1] === 'login' || p[1] === 'logout' || args.includes('--show-token') || args.includes('-t'))
	)
		return 'the gh token is not shown or changed from a run';
	if (['release', 'alias', 'secret', 'variable'].includes(p[0]) || (p[0] === 'repo' && ['delete', 'edit', 'archive'].includes(p[1])))
		return `gh ${p[0]} is not allowed`;
	return null;
}

const ENV_FILE = /(^|[\s/='"])\.env(\.(?!example\b)[\w.-]*)?(?=$|[\s'"])/i;
// A run of inline interpreter code can write anything the hook cannot see.
const INLINE_CODE = [
	[/^(node|nodejs|bun)$/, /^(-e|--eval|-p|--print|-pe|-ep)$/],
	[/^(python[\d.]*|pypy[\d.]*)$/, /^-\w*c$/],
	[/^(ruby|lua|osascript)$/, /^-e$/],
	[/^perl$/, /^-\w*[eE]$/],
	[/^php$/, /^-r$/],
	[/^deno$/, /^eval$/],
];
const PROGRAM_RUNNERS = /^(awk|gawk|mawk|nawk)$/;

// `env` with options and assignments only prints the environment; env is a wrapper, so invocation() looks past it.
function listsByEnv(tokens) {
	let t = tokens;
	while (t.length && /^\w+=/.test(t[0])) t = t.slice(1);
	if (base(t[0] ?? '') !== 'env') return false;
	return !t.slice(1).some((x) => !x.startsWith('-') && !/^\w+=/.test(x));
}

// Whether ps is asked for the environment of the processes it lists: an e or E option, in the dash form (-E, -eww) or the BSD
// form (eww, auxeww), wherever it stands (ps -o pid,cmd e). The value of an option that takes one (-o command, -p 1, --sort etime)
// is not an option; BSD letters take none. -e (every process) is refused with them: the letter means one thing or the other
// depending on the ps, so the refusal does not guess.
const PS_VALUE = new Set(['o', 'O', 'p', 'U', 'u', 'G', 'g', 't', 'M', 'N', 'q', 'C', 's']);
function psShowsEnv(args) {
	for (let i = 0; i < args.length; i++) {
		const a = args[i];
		if (a.startsWith('--')) {
			if (!a.includes('=') && a !== '--' && !(args[i + 1] ?? '-').startsWith('-')) i++;
			continue;
		}
		const letters = a.startsWith('-') ? a.slice(1) : /^[A-Za-z]+$/.test(a) ? a : '';
		for (let j = 0; j < letters.length; j++) {
			if (letters[j] === 'e' || letters[j] === 'E') return true;
			if (a.startsWith('-') && PS_VALUE.has(letters[j])) {
				if (j === letters.length - 1) i++;
				break;
			}
		}
	}
	return false;
}

const PS_WHY =
	'ps with an e or E option prints the environment of the processes it lists, which holds the pass secrets: on macOS -e shows environments; use ps -A / ps -Af';

// Attaching to a running process reads its memory: a JVM's (Maestro's, during a sign-in) through jcmd, jmap or jinfo, any process's
// through a debugger given a pid. The QA account values are in the memory of the sign-in while it runs, so a run attaches to nothing.
// `adb logcat` stays allowed: it reads the device's log, and what the app under test writes there is the app's own (see the residual
// risks under QA accounts in docs/reference/environments.md).
const ATTACH_WHY =
	'attaching to a running process (jcmd, jmap, jinfo, lldb -p, gdb -p) reads its memory, which holds the QA account values during a sign-in; a run attaches to nothing';
function denyAttach(inv) {
	const { cmd, args } = inv;
	if (['jcmd', 'jmap', 'jinfo', 'jhsdb', 'jstack'].includes(cmd)) return ATTACH_WHY;
	if (cmd === 'lldb' || cmd === 'gdb')
		if (args.some((a) => /^(-p\d*|--pid(=.*)?|--attach-pid(=.*)?|--attach-name(=.*)?|-n|--waitfor|-w)$/.test(a) || /^-p\d+$/.test(a)))
			return ATTACH_WHY;
	return null;
}

// Maestro keeps each run's logs, commands and screenshots under ~/.maestro (tests/), which can show what a flow typed: a run reads
// nothing there, however the path is written.
const MAESTRO_WHY =
	"Maestro's folder (~/.maestro) keeps each run's logs and screenshots, which can show what a sign-in typed; a run reads nothing there";
// (a repository's own .maestro/ folder of flows is not it: only the one in the home folder)
const readsMaestroFolder = (text, home) => {
	const flat = String(text)
		.replace(/["'\\]/g, '')
		.replace(/\/+/g, '/');
	const homes = ['~', '$HOME', '${HOME}', ...(home ? [home.replace(/\/+$/, '')] : [])].map((h) => h.replace(/[$.*+?^{}()|[\]\\]/g, '\\$&'));
	// and any user's home by its usual place (/Users/NAME, /home/NAME, /root)
	homes.push('/Users/[^/\\s]+', '/home/[^/\\s]+', '/root', '/var/root');
	return new RegExp(`(^|[\\s=:(<>|;&])(${homes.join('|')})/\\.maestro(/|\\s|$|\\*)`).test(flat);
};

// A shell glob (*, ?, [...]) matched against one name, as the shell would match a file name. A pattern that cannot be read is
// taken to match: the callers refuse on a match.
export function globMatches(pattern, name) {
	if (!/[*?[]/.test(pattern)) return pattern === name;
	let re = '';
	for (let i = 0; i < pattern.length; i++) {
		const c = pattern[i];
		if (c === '*') re += '.*';
		else if (c === '?') re += '.';
		else if (c === '[') {
			const end = pattern.indexOf(']', i + 2);
			if (end < 0) {
				re += '\\[';
				continue;
			}
			let cls = pattern.slice(i + 1, end);
			if (cls.startsWith('!')) cls = `^${cls.slice(1)}`;
			re += `[${cls.replace(/\\/g, '\\\\')}]`;
			i = end;
		} else re += c.replace(/[.+^${}()|\\\]]/g, '\\$&');
	}
	try {
		return new RegExp(`^${re}$`, 's').test(name);
	} catch {
		return true;
	}
}

// A command as the shell would read its words: quotes and backslashes removed (qa-e"nv".sh is qa-env.sh) and runs of slashes
// made one (/proc/1//environ).
const flatWords = (command) =>
	String(command)
		.replace(/\\(.)/gs, '$1')
		.replace(/["']/g, '')
		.replace(/\/{2,}/g, '/')
		.split(/[\s;&|()<>`]+/)
		.filter(Boolean);

// Whether a command reads the environment file of a process: /proc/<pid>/environ (or a task's), however the path is written,
// globs included, or a bare environ in a command that also goes to /proc.
function readsProcEnviron(command) {
	const words = flatWords(command);
	if (!words.some((w) => /(^|=)\/proc(\/|$)/.test(w))) return false;
	return words.some((w) => w.split('/').some((c) => c && globMatches(c, 'environ')));
}

// The scripts that hand out a QA account. A command that reaches one may not change what decides which accounts it offers or
// what runs with the values (CI, PATH, HOME, the settings), and names it exactly: a glob for its name is refused.
const ACCOUNT_SCRIPTS = ['qa-env.sh', 'qa-accounts.mjs', 'qa-login.sh', 'qa-web-login.sh', 'e2e-env.sh'];
const ACCOUNT_RUNNERS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'node', 'nodejs', 'source', '.', 'exec']);
function reachesAccountScript(command) {
	const words = flatWords(command);
	return words.some((w, i) => {
		const name = w.split('/').pop();
		if (ACCOUNT_SCRIPTS.some((s) => globMatches(name, s)))
			return name !== 'e2e-env.sh' || words.slice(i + 1).some((a) => /^--remote(=|$)/.test(a));
		// a script name built from a variable could be any of them
		return /[$`]/.test(w) && i > 0 && ACCOUNT_RUNNERS.has(words[i - 1].split('/').pop());
	});
}

// A segment that runs a QA-account script by a glob, sends one to a worktree outside the run (it reads the settings and the run
// of the worktree it is given), or runs ps through a word built from a variable.
function denyAccountScript(inv, ctx, psVars) {
	const { cmd, args, head } = inv;
	if (/[$`]/.test(head)) {
		const name = /^\$\{?([A-Za-z_]\w*)\}?$/.exec(head)?.[1];
		if ((name && psVars.has(name)) || psShowsEnv(args)) return PS_WHY;
	}
	// xargs hands ps options read from its input, which the guard cannot see
	if (cmd === 'ps' && inv.tokens.some((t) => base(t) === 'xargs')) return PS_WHY;
	const script = ACCOUNT_RUNNERS.has(cmd) || ['bun', 'deno', 'tsx'].includes(cmd) ? args.find((a) => !a.startsWith('-')) ?? '' : head;
	const name = script.split('/').pop();
	if (!ACCOUNT_SCRIPTS.some((s) => globMatches(name, s))) return null;
	// e2e-env.sh hands out an account only for a remote environment; its other uses have their own rules
	if (name === 'e2e-env.sh' && !args.some((a) => /^--remote(=|$)/.test(a))) return null;
	if (/[*?[]/.test(name)) return `name the QA-account scripts exactly (${ACCOUNT_SCRIPTS.join(', ')}): a glob for one is not run`;
	const at = args.indexOf('--worktree');
	const wt = at > -1 ? args[at + 1] ?? '' : (args.find((a) => a.startsWith('--worktree=')) ?? '').slice(11);
	if (wt && ctx.root && !/[$`]/.test(wt)) {
		const abs = path.posix.resolve(ctx.cwd || ctx.root, wt);
		if (abs !== ctx.root && !abs.startsWith(`${ctx.root}/`))
			return `--worktree ${wt} is outside the run's worktree (${ctx.root}): a QA-account script works on its own run`;
	}
	return null;
}

// \b around a variable name: a name inside a longer one (QA_USER in MY_QA_USER_2) is another variable
const namesVar = (seg, name) => new RegExp(`(^|[^A-Za-z0-9_])${name}([^A-Za-z0-9_]|$)`).test(seg);

function denyCommon(seg, tokens, cmd, vars, ctxRole, accountVars = []) {
	// by name as written, and by name as the shell would build it: quotes, case, globs such as .env.loca? and brace lists
	// the words as written, quotes kept: a glob in quotes is text (sed's "1s/.*/x/" names no file), while ".env" in quotes still does
	if (ENV_FILE.test(seg) || tokenize(seg).some((t) => namesEnvFile(t, vars)))
		return 'env files hold credentials and are not readable from the shell';
	if (cmd === 'eval') return 'eval is not allowed';
	// the QA account of a remote environment is in the pass's environment so that qa-login.sh and the cases can use it; a run does not print it
	if (FACTORY_ROLES.has(ctxRole)) {
		if (cmd === 'ps' && psShowsEnv(tokens.slice(tokens.findIndex((t) => base(t) === 'ps') + 1))) return PS_WHY;
		if (/DF_REMOTE_\w*_(USER|PASSWORD)/i.test(seg) || /\/proc\/[\w$]+\/environ/.test(seg))
			return 'the QA account variables (DF_REMOTE_*) are used by qa-login.sh and by cases through the environment; a command does not name or print them';
		const named = accountVars.find((v) => typeof v === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(v) && namesVar(seg, v));
		if (named)
			return `${named} holds a QA account (qa.accounts); qa-env.sh, qa-login.sh and the cases use it through the environment, and a command does not name or print it`;
		if (
			cmd === 'printenv' ||
			listsByEnv(tokens) ||
			(/^(export|declare|typeset|compgen)$/.test(cmd) && !tokens.slice(1).some((t) => /^\w+=/.test(t))) ||
			(cmd === 'set' && tokens.length === 1)
		)
			return 'listing the environment would show secrets that the pass holds; read the one variable a script needs through that script';
	}
	// code read from standard input is inline code too: python3 - <<'EOF', node -, ruby < file
	if (
		/^(node|nodejs|bun|deno|python[\d.]*|pypy[\d.]*|ruby|perl|php|lua|osascript)$/.test(cmd) &&
		(/<<|<</.test(seg) || tokens.slice(1).includes('-'))
	)
		return 'inline interpreter code is not allowed, also on standard input; put it in a test or a script file in the repository';
	if (cmd === 'find' && tokens.some((t) => /^-(fls|fprint0?|fprintf)$/.test(t))) return 'find -fls, -fprint and -fprintf write files';
	for (let i = 0; i < tokens.length; i++) {
		const name = base(tokens[i]);
		if (PROGRAM_RUNNERS.test(name)) return 'awk programs can run commands and write files';
		for (const [runner, flag] of INLINE_CODE)
			if (runner.test(name) && tokens.slice(i + 1).some((a) => flag.test(a)))
				return 'inline interpreter code is not allowed; put it in a test or a script file in the repository';
	}
	return null;
}

// A reviewer reads and records; it never edits, installs or pushes. Everything it runs must match one of these.
const REVIEWER_ALLOWED = [
	// a dispatched agent's shell starts in the scheduler's directory and a cd does not carry to its next call,
	// so a read-only role moves into the worktree inside the same command: `cd <worktree> && git diff ...`
	/^cd\s+[\w./~-]+$/,
	/^git\s+(diff|log|show|status|rev-parse|merge-base|ls-files|cat-file|blame|grep|rev-list|diff-tree)\b/,
	qaBin('(review|learnings|docs\\s+check)\\b'),
	configGet(),
	/^(grep|rg|ls|cat|head|tail|wc|sort|uniq|jq|nl|pwd|echo|basename|dirname|stat|file)\b/,
	// print-only sed: any other script (w, e) can write or run a command
	/^sed\s+-n\s+(['"]?)\d+(,(\d+|\$))?p\1\s+[^\s;&|<>$`]+$/,
	/^find\b(?!.*\s-(delete|exec|execdir|ok|okdir|fprint\w*|fls)\b)/,
];

// Firmware builds and host tests a read-only role may run, in the ticket's toolchain container only (the env.json `exec`:
// `docker compose -f <file> -p <project> exec -T fw`, plus /opt/esp/entrypoint.sh for idf): on the host they would use whatever
// toolchain its user exported. Each form builds or runs tests without a board; flashing, monitoring and eFuse commands are refused
// earlier, by firmware-guard.mjs, for every role, and any other action, target or word keeps the command off this list.
const FW_EXEC =
	/^docker\s+compose\s+(-f\s+\S+\s+)*(-p\s+\S+\s+)?exec\s+-T\s+(-u\s+\S+\s+)?(-w\s+\S+\s+)?[A-Za-z][\w.-]*\s+(\/opt\/esp\/entrypoint\.sh\s+)?(.+)$/;
const FW_WORD = /^[\w./:=@%+,-]+$/;
const IDF_READ_ACTIONS = new Set(['build', 'size', 'size-components', 'size-files', 'clang-check']);
const PYTEST_HOST_TARGETS = new Set(['linux', 'qemu', 'wokwi']);

// The words of a command as options with values (`-e x`, `--env=x`), flags and other words, or null when a word is not one the list
// knows. valued: options that take a value; flags: options that take none.
function fwWords(words, valued, flags) {
	const opts = [];
	const rest = [];
	for (let i = 0; i < words.length; i++) {
		const w = words[i];
		const eq = w.indexOf('=');
		if (w.startsWith('--') && eq > 0 && valued.has(w.slice(0, eq))) opts.push([w.slice(0, eq), w.slice(eq + 1)]);
		else if (valued.has(w)) {
			if (i + 1 >= words.length) return null;
			opts.push([w, words[++i]]);
		} else if (flags.has(w)) opts.push([w, true]);
		else if (w.startsWith('-')) return null;
		else rest.push(w);
	}
	return { opts, rest };
}

function firmwareReadOnly(words) {
	const [cmd, ...args] = words;
	if (cmd === 'idf.py') {
		const p = fwWords(args, new Set(['-C', '--project-dir', '-B', '--build-dir']), new Set(['-v', '--verbose', '--no-hints']));
		return Boolean(p) && p.rest.length === 1 && IDF_READ_ACTIONS.has(p.rest[0]);
	}
	if ((cmd === 'pio' || cmd === 'platformio') && args[0] === 'run') {
		// no -t/--target (upload, monitor) and no --upload-port: a plain build
		const p = fwWords(
			args.slice(1),
			new Set(['-e', '--environment', '-d', '--project-dir', '-j', '--jobs']),
			new Set(['-s', '--silent', '-v', '--verbose']),
		);
		return Boolean(p) && p.rest.length === 0;
	}
	if ((cmd === 'pio' || cmd === 'platformio') && args[0] === 'test') {
		const p = fwWords(
			args.slice(1),
			new Set(['-e', '--environment', '-d', '--project-dir', '-f', '--filter', '-i', '--ignore']),
			new Set(['-v', '-vv', '-vvv', '--verbose', '--without-uploading', '--without-testing']),
		);
		if (!p || p.rest.length) return false;
		const envs = p.opts.filter(([o]) => o === '-e' || o === '--environment').map(([, v]) => v);
		// the native env runs on the container itself; any other env only with --without-uploading, which never reaches a board
		return p.opts.some(([o]) => o === '--without-uploading') || (envs.length > 0 && envs.every((e) => e === 'native'));
	}
	const py = /^python3?$/.test(cmd) && args[0] === '-m' && args[1] === 'pytest';
	if (cmd === 'pytest' || py) {
		// pytest-embedded: linux, qemu and wokwi run without a board; an esp32* target needs one
		const rest = py ? args.slice(2) : args;
		const targets = [];
		for (let i = 0; i < rest.length; i++) {
			if (rest[i] === '--target') targets.push(rest[++i]);
			else if (rest[i].startsWith('--target=')) targets.push(rest[i].slice(9));
			else if (/^--(port|flash|erase|skip-autoflash)/.test(rest[i])) return false;
		}
		return targets.length > 0 && targets.every((t) => PYTEST_HOST_TARGETS.has(t));
	}
	// esp-idf-sbom: the release check's SBOM, made into the run's scratch folder from the build's project_description.json, and its
	// CVE check, which prints. No local NVD mirror (--local-db writes one), no `vex update` (it writes VEX statements).
	const sbomPy = /^python3?$/.test(cmd) && args[0] === '-m' && args[1] === 'esp_idf_sbom';
	if (cmd === 'esp-idf-sbom' || sbomPy) {
		const [sub, ...rest] = sbomPy ? args.slice(2) : args;
		if (sub === 'check') {
			const p = fwWords(rest, new Set(['--format', '--vex']), new Set(['--no-hint', '--check-all-packages', '--extended-scan']));
			return (
				Boolean(p) &&
				p.rest.length === 1 &&
				p.opts.every(([o, v]) => o !== '--format' || ['json', 'csv', 'markdown'].includes(v)) &&
				!p.rest[0].startsWith('-')
			);
		}
		if (sub === 'create') {
			const p = fwWords(rest, new Set(['-o', '--output-file', '--format']), new Set(['--no-hint']));
			if (!p || p.rest.length !== 1 || !/(^|\/)project_description\.json$/.test(p.rest[0])) return false;
			const out = p.opts.filter(([o]) => o === '-o' || o === '--output-file');
			return (
				out.length === 1 &&
				KICAD_OUTPUT.test(out[0][1]) &&
				p.opts.every(([o, v]) => o !== '--format' || /^(spdx-tag-value|spdx-json|cyclonedx-json)(@[\d.]+)?$/.test(v))
			);
		}
		return false;
	}
	if (cmd === 'ctest') {
		const p = fwWords(
			args,
			new Set(['--test-dir', '-R', '--tests-regex', '-E', '--exclude-regex', '-j', '--parallel']),
			new Set(['--output-on-failure', '-V', '--verbose']),
		);
		return Boolean(p) && p.rest.length === 0;
	}
	return false;
}

// A matcher in the shape of the regexes beside it (.test(seg)), for the read-only allowlists.
const FIRMWARE_IN_CONTAINER = {
	test(seg) {
		const m = FW_EXEC.exec(seg.trim());
		if (!m) return false;
		// errors to the output, as the other test commands may: the pipe after it is a segment of its own
		const words = m[m.length - 1]
			.replace(/\s+2>&1$/, '')
			.trim()
			.split(/\s+/);
		return words.every((w) => FW_WORD.test(w)) && firmwareReadOnly(words);
	},
};

// Decoding a crash, for the debugger: the target's addr2line over the build ELF, and a core dump file (one QA stored, never the chip's
// flash) read against that ELF by `idf.py coredump-info --core` or espcoredump's info_corefile. Each reads the ELF and the file and
// prints; none writes, flashes or opens a port.
const ADDR2LINE = /^(xtensa-esp32(s2|s3)?-elf|xtensa-esp-elf|riscv32-esp-elf)-addr2line$/;
const CORE_FORMATS = new Set(['raw', 'elf', 'b64']);
function firmwareDecode(words) {
	const [cmd, ...args] = words;
	if (ADDR2LINE.test(cmd)) {
		let elf = null;
		for (let i = 0; i < args.length; i++) {
			const w = args[i];
			if (w === '-e' || w === '--exe') elf = args[++i] ?? null;
			else if (w.startsWith('--exe=')) elf = w.slice(6);
			else if (/^-[pfiaCs]+$/.test(w) || /^--(pretty-print|functions|inlines|addresses|demangle|basenames)$/.test(w)) continue;
			else if (!/^0x[0-9a-fA-F]+$/.test(w)) return false;
		}
		return typeof elf === 'string' && /\.elf$/.test(elf);
	}
	const core = (opts) => opts.some(([o]) => o === '-c' || o === '--core');
	const formatOk = (opts) => opts.every(([o, v]) => !(o === '-t' || o === '--core-format') || CORE_FORMATS.has(v));
	if (cmd === 'idf.py') {
		const p = fwWords(
			args,
			new Set(['-C', '--project-dir', '-B', '--build-dir', '-c', '--core', '-t', '--core-format']),
			new Set(['--no-hints']),
		);
		return Boolean(p) && p.rest.length === 1 && p.rest[0] === 'coredump-info' && core(p.opts) && formatOk(p.opts);
	}
	const py = /^python3?$/.test(cmd) && args[0] === '-m' && args[1] === 'esp_coredump';
	if (py || /^(esp-coredump|espcoredump\.py)$/.test(cmd)) {
		const rest = py ? args.slice(2) : args;
		const p = fwWords(rest, new Set(['-c', '--core', '-t', '--core-format', '--chip']), new Set([]));
		// info_corefile <elf>: the one sub-command that only prints
		return Boolean(p) && p.rest.length === 2 && p.rest[0] === 'info_corefile' && /\.elf$/.test(p.rest[1]) && core(p.opts) && formatOk(p.opts);
	}
	return false;
}
const FIRMWARE_DECODE_IN_CONTAINER = {
	test(seg) {
		const m = FW_EXEC.exec(seg.trim());
		if (!m) return false;
		const words = m[m.length - 1]
			.replace(/\s+2>&1$/, '')
			.trim()
			.split(/\s+/);
		return words.every((w) => FW_WORD.test(w)) && firmwareDecode(words);
	},
};

// The pin-map linter only reads (pinmux files, platformio.ini, pin headers, a netlist) and prints: the firmware and hardware review
// checklists run it. Its options take one plain word each; nothing else may follow.
const PIN_LINT = pluginScript(
	'pin-lint.mjs',
	'(?:--(?:worktree|pinmux|ini|header|netlist|sdkconfig|chip|psram)\\s+[\\w./~@:+-]+\\s*|--(?:wifi|usb)(?:\\s+|$))+$',
);

// KiCad's own checks for the hardware review step, on the host where kicad-cli is: ERC on a schematic, DRC on a board, and the netlist
// export pin-lint reads. kicad-cli writes its report beside the input when no --output is given, so an --output into the run's
// scratch folder (.dev-factory/fw/, relative to the worktree the reviewer has moved into) is required, and an option the list does
// not know (one that saves the board, say) keeps the command off it.
const KICAD_OUTPUT = /^(?:\.\/)?\.dev-factory\/fw\/(?!\.\.?$)[\w.-]+$/;
const KICAD_FORMS = {
	'sch erc': {
		input: /\.kicad_sch$/,
		formats: ['json', 'report'],
		flags: ['--severity-all', '--severity-error', '--severity-warning', '--severity-exclusions', '--exit-code-violations'],
	},
	'pcb drc': {
		input: /\.kicad_pcb$/,
		formats: ['json', 'report'],
		flags: [
			'--severity-all',
			'--severity-error',
			'--severity-warning',
			'--severity-exclusions',
			'--exit-code-violations',
			'--all-track-errors',
			'--schematic-parity',
		],
	},
	'sch export netlist': { input: /\.kicad_sch$/, formats: ['kicadsexpr'], flags: [] },
};
function kicadReadOnly(words) {
	if (words[0] !== 'kicad-cli') return false;
	if (words.length === 2 && (words[1] === 'version' || words[1] === '--version')) return true;
	const form = Object.keys(KICAD_FORMS).find((f) => words.slice(1, 1 + f.split(' ').length).join(' ') === f);
	if (!form) return false;
	const spec = KICAD_FORMS[form];
	const p = fwWords(words.slice(1 + form.split(' ').length), new Set(['-o', '--output', '--format', '-f', '--units']), new Set(spec.flags));
	if (!p || p.rest.length !== 1 || !spec.input.test(p.rest[0]) || p.rest[0].includes('.dev-factory/')) return false;
	const outputs = p.opts.filter(([o]) => o === '-o' || o === '--output');
	if (outputs.length !== 1 || !KICAD_OUTPUT.test(outputs[0][1])) return false;
	return p.opts.every(
		([o, v]) =>
			o === '-o' ||
			o === '--output' ||
			spec.flags.includes(o) ||
			((o === '--format' || o === '-f') && spec.formats.includes(v)) ||
			(o === '--units' && form !== 'sch export netlist' && ['mm', 'in', 'mils'].includes(v)),
	);
}
const KICAD_ON_HOST = {
	test(seg) {
		const words = seg
			.trim()
			.replace(/\s+2>&1$/, '')
			.split(/\s+/);
		return words.every((w) => FW_WORD.test(w)) && kicadReadOnly(words);
	},
};

// A reviewer also runs the repository's tests, so a review rests on a run and not only on the builder's word.
// The release check of a firmware release PR: the sdkconfig security lint, which only reads and prints, and the release check the
// builder recorded at a head.
const RELEASE_LINT = pluginScript('release-lint.mjs', 'check(?:\\s+--(?:worktree|sdkconfig|sbom|base)\\s+[\\w./~@:+-]+)*\\s*$');
const RELEASE_STATUS = qaBin('release\\s+status(?:\\s+--(?:worktree|head)\\s+[\\w./-]+)*\\s*$');

const REVIEWER_EXTRA = [
	// the pin-map linter, kicad-cli's checks into the scratch folder, and that folder made when it is not there yet
	PIN_LINT,
	RELEASE_LINT,
	RELEASE_STATUS,
	KICAD_ON_HOST,
	/^mkdir\s+-p\s+(?:\.\/)?\.dev-factory\/fw\/?$/,
	// the repository's own test runners and type check, on this machine or in the ticket's devcontainer. Jest never writes snapshots here (--ci is added by the agent file; -u is refused).
	/^(?!.*\s(-u|--updateSnapshot|--update)(\s|=|$))(npx\s+(jest|vitest(\s+run)?|tsc\s+--noEmit)|npm\s+(test|run\s+test\S*)|node\s+--test|yarn\s+(test|jest|vitest))(\s|$)/,
	/^docker\s+compose\s+(-f\s+\S+\s+)*(-p\s+\S+\s+)?exec\s+-T\s+(-u\s+\S+\s+)?(-w\s+\S+\s+)?[A-Za-z][\w.-]*\s+(npx\s+(vitest|jest|tsc\s+--noEmit)|npm\s+(test|run\s+test\S*)|node\s+--test|yarn\s+(test|vitest|jest))\b(?!.*\s(-u|--updateSnapshot|--update)(\s|=|$))/,
	// firmware: a rebuild, a size report, a static check or the host tests, in the toolchain container
	FIRMWARE_IN_CONTAINER,
];

const DEVICE_TELEMETRY = pluginScript(
	'device-telemetry.mjs',
	'(?:fetch(?:\\s+--(?:worktree|version|previous|since|until|signature)\\s+[\\w./:+-]+)+|decide\\s+--worktree\\s+[\\w./-]+)\\s*$',
);

// A debugger also reads the ticket's own stack (compose ps and logs, pm2 logs and process list, curl against
// localhost and *.local / *.test hosts) and records through qa.mjs debug and scrub. It still never edits, installs or pushes.
const DEBUGGER_EXTRA = [
	qaBin('(debug|scrub)\\b'),
	/^docker\s+compose\s+(-f\s+\S+\s+)*(-p\s+\S+\s+)?(ps|logs)\b/,
	/^docker\s+compose\s+(-f\s+\S+\s+)*(-p\s+\S+\s+)?exec\s+-T\s+(-u\s+\S+\s+)?[A-Za-z][\w.-]*\s+pm2\s+(logs\s+--nostream|jlist|status|list)\b/,
	// the red loop: a test runner or curl inside the ticket's own devcontainer
	/^docker\s+compose\s+(-f\s+\S+\s+)*(-p\s+\S+\s+)?exec\s+-T\s+(-u\s+\S+\s+)?(-w\s+\S+\s+)?[A-Za-z][\w.-]*\s+(npx\s+(vitest|jest|playwright\s+test)|npm\s+(test|run\s+test\S*)|node\s+--test|yarn\s+(test|vitest|jest))\b/,
	// the whole segment must be one plain URL: a trailing $(...) or second URL is not a read of the ticket stack
	// the firmware red loop: a build or the host tests in the toolchain container
	FIRMWARE_IN_CONTAINER,
	// a panic backtrace or a stored core dump, decoded against the build ELF in the toolchain container
	FIRMWARE_DECODE_IN_CONTAINER,
	// post-merge validation of firmware: the device source's aggregates into the run's own .dev-factory/telemetry/, and the verdict on
	// them; each option takes one plain word, so nothing else rides along
	DEVICE_TELEMETRY,
	/^curl\s+(-[ksfSLI]+\s+)*https?:\/\/(localhost|127\.0\.0\.1|[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*\.(local|localhost|test))(:\d+)?(\/[\w\-./?=%:,+@]*)?$/,
];
// The flasher runs the board only through flasher.mjs, which takes the port from the lock folder and bounds the run in time, and records
// through qa.mjs (a QA run of its own: start, record, done, show, retries). It reads the bench (boards.mjs held), never claims or frees it.
const FLASHER_EXTRA = [
	qaBin('(start|record|done|show|retries)\\b'),
	pluginScript('flasher.mjs', '(case|flash|verdict|status|block)\\b'),
	pluginScript('boards.mjs', '(held|list)\\b'),
];
const CURL_WRITE = /\s(-X|--request|-d|--data\S*|-F|--form|-T|--upload-file|-o|--output|-O)\b/;
// Substitution, process substitution and variables run or read things the allowlist never saw; single quotes are literal.
const EXPANSION = /\$\(|\$\{|\$[A-Za-z_]|`|<\(|>\(/;

// The segment with the text of every quoted string removed (single quotes are literal; a double-quoted string ends at a quote
// that is not escaped), so the checks that follow see only what the shell itself reads as syntax.
export const unquoted = (seg) => String(seg).replace(/'[^']*'|"(?:[^"\\]|\\.)*"/g, "''");

const FLASHER_WHY =
	'a flasher only reads, runs the board through flasher.mjs (case, flash, verdict, status, block) and records through qa.mjs (start, record, done, show, retries)';
function denyForReadOnly(seg, extra = []) {
	if (EXPANSION.test(seg.replace(/'[^']*'/g, "''"))) return 'shell expansion is not allowed for this role';
	// a redirect is only one the shell sees: a `<` or `>` inside quotes is text (a review summary quoting `'API <version>'` or
	// `Promise<string>`), and refusing it made a reviewer's record of a clean review fail
	if (/(^|[^2&])>{1,2}\s*[^&\s]/.test(unquoted(seg).replace(/\d?>\s*\/dev\/null/g, ''))) return 'this role does not write files';
	if (/\bsed\b.*\s-i/.test(seg)) return 'this role does not edit files';
	if (/^curl\b/.test(seg) && CURL_WRITE.test(seg)) return 'curl is read-only here: no method override, body or output file';
	if (/^git\b/.test(seg) && /(^|\s)(--output\b|-O\S*|--open-files-in-pager\b|--ext-diff\b|--textconv\b)/.test(seg))
		return 'git output files, pagers and external diff programs are not allowed';
	if (/^sort\b/.test(seg) && /\s(-[a-zA-Z]*o[a-zA-Z]*(\s|$)|--output\b|--compress-program\b)/.test(seg)) return 'sort may not write an output file';
	if (/^rg\b/.test(seg) && /\s--pre(-glob)?\b/.test(seg)) return 'rg --pre runs a command';
	if (
		/^uniq\b/.test(seg) &&
		seg
			.split(/\s+/)
			.slice(1)
			.filter((a) => !a.startsWith('-')).length > 1
	)
		return 'uniq may not write an output file';
	if ([...REVIEWER_ALLOWED, ...extra].some((re) => re.test(seg))) return null;
	if (extra === FLASHER_EXTRA) return FLASHER_WHY;
	return extra === DEBUGGER_EXTRA
		? 'a debugger may only read the diff and the ticket stack logs, run its tests in its container (firmware builds and host tests in the toolchain container) and record through qa.mjs debug'
		: 'a reviewer may only read the diff, run the repository tests (firmware builds and host tests in the toolchain container) and record its review (git diff/log/show, grep, ls, cat, qa.mjs review)';
}

// The words qa.mjs reads as commands, the way its own parser does: every word up to `--` that is not an option (`--x`) or the value
// after one. So `qa.mjs --worktree W review --axis peer skip` is `review skip`, as qa.mjs runs it.
function qaPositionals(words) {
	const out = [];
	for (let i = 0; i < words.length; i++) {
		if (words[i] === '--') break;
		if (words[i].startsWith('--')) i++;
		else out.push(words[i]);
	}
	return out;
}

// When a segment runs the QA recorder's review command (a launcher of scripts or a shell naming qa.mjs, the file started as a program,
// `dev-factory qa`, or the CLI script with `qa`): its subcommand first, then every word after the recorder (so `--` and the claim after
// it are there); else null.
function qaReviewWords(cmd, args) {
	let i = -2;
	if (base(cmd).toLowerCase() === 'qa.mjs') i = -1;
	else if (cmd.toLowerCase() === 'dev-factory') i = args[0] === 'qa' ? 0 : -2;
	else if (SCRIPT_RUNNERS.has(cmd) || RUNTIMES.has(cmd)) {
		i = args.findIndex((a) => base(a).toLowerCase() === 'qa.mjs');
		if (i < 0) {
			const cli = args.findIndex((a) => ['cli.mjs', 'dev-factory'].includes(base(a).toLowerCase()));
			i = cli >= 0 && args[cli + 1] === 'qa' ? cli + 1 : -2;
		}
	}
	if (i === -2) return null;
	const words = args.slice(i + 1);
	const [command, sub] = qaPositionals(words);
	if (command !== 'review') return null;
	return [sub ?? null, ...words];
}

// A word as the reviewer's shell rules read it: plain, or in single quotes, where nothing is expanded (qa.mjs review run executes its
// words without a shell, so this is exactly what runs).
const quoteWord = (w) => (/^[A-Za-z0-9_\-.,/:=@%+]+$/.test(w) ? w : `'${w.replace(/'/g, `'\\''`)}'`);

// Where the claim of `qa.mjs review run ... -- <claim>` starts among a segment's words (its `--`), or -1 when it cannot be told apart.
function claimStart(tokens, review) {
	const dash = review.indexOf('--');
	if (dash < 0) return -1;
	const at = tokens.length - (review.length - dash - 1) - 1;
	return at > 0 && tokens[at] === '--' ? at : -1;
}

// Whether a reviewer may run this one command as a claim of the peer step (qa.mjs review run -- <command>): one plain command its own
// shell rules allow (reads and the repository's tests), never the recorder itself.
export function reviewerMayRun(command) {
	const c = String(command ?? '').trim();
	if (!c || /(^|[\s/'"])qa\.mjs\b/.test(c)) return false;
	try {
		const segs = segments(c, 0, {});
		if (segs.length !== 1) return false;
		const { cmd, tokens } = invocation(segs[0]);
		return denyCommon(segs[0], tokens, cmd, {}, 'reviewer') === null && denyForReadOnly(segs[0], REVIEWER_EXTRA) === null;
	} catch {
		return false;
	}
}

// Stopping things other than the run's own. The cleanup script tears down exactly what the run started; anything beyond that
// (killing other processes, stopping other containers, shutting simulators down) is the takeover toggle's, and even then a
// few targets stay refused: pid 0/1/-1, the parent, the shell, Claude, the terminal, the scheduler's own job, mass docker
// commands and wiping devices.
const PROTECTED_NAMES =
	/(^|[\s/'"])(-?(zsh|bash|fish|sh)|claude|anthropic|launchd|sshd|WindowServer|loginwindow|Finder|Dock|SystemUIServer|Terminal|iTerm2?|tmux|screen|node)(['"]|$)/i;
const DOCKER_STOPS = new Set(['stop', 'kill', 'rm', 'restart', 'pause', 'rmi']);

// The container engine is the machine's, for every role: stopping or deleting it takes down every df-* stack, a live pass's
// included, and its Linux machines see the person's files, so a command run there would get round the path rules. Closed here:
// the engine's own commands (orb, orbctl, colima, limactl, docker desktop) and ssh, scp, sftp and rsync to OrbStack's machine
// names (orb, <machine>@orb, <name>.orb.local). Any argument is looked at, an option's value included, so it fails closed.
const ENGINE_CONTROLS = new Set(['orb', 'orbctl', 'colima', 'limactl']);
const REMOTE_COPIERS = new Set(['ssh', 'scp', 'sftp', 'rsync']);
const ORB_HOST = /^orb(:|$)|@orb(:|$)|(^|\.)orb\.local(:|$)/;
// docker's global options that take a value (the other forms, --opt=value and the booleans --tls, --tlsverify, -D, are one token).
const DOCKER_VALUE_OPTS = new Set(['--context', '-c', '-H', '--host', '-l', '--log-level', '--config', '--tlscacert', '--tlscert', '--tlskey']);

// -> the first docker word that is not a global option or its value
function dockerSub(args) {
	for (let i = 0; i < args.length; i++) {
		if (!args[i].startsWith('-')) return args[i];
		if (DOCKER_VALUE_OPTS.has(args[i])) i++;
	}
	return undefined;
}

function denyEngineControl(cmd, args) {
	let named = null;
	if (ENGINE_CONTROLS.has(cmd)) named = cmd;
	else if (cmd === 'docker' && dockerSub(args) === 'desktop') named = 'docker desktop';
	else if (REMOTE_COPIERS.has(cmd) && args.some((a) => ORB_HOST.test(a))) named = cmd;
	return named ? `the container engine is not controlled from a run (${named})` : null;
}

function denyProcessControl(seg, cmd, args, ctx) {
	const tokens = args.filter((a) => !a.startsWith('-'));
	const kill = (hard, soft) => (hard ? `${hard} (never allowed)` : ctx.takeover ? null : soft);
	const SOFT =
		'stopping what the run did not start is off: tear down the run with scripts/cleanup.mjs, or have the owner set DF_TAKEOVER=1 in the environment the scheduler starts with';
	if (cmd === 'kill') {
		if (/^%/.test(tokens[0] ?? '') && tokens.length === 1) return null; // a job of this shell
		const hard = args.some((a) => /^(0|1|-1|-0)$/.test(a) || /\$(\$|PPID|\{PPID\})/.test(a))
			? 'kill of pid 0/1/-1, the parent or the shell'
			: null;
		return kill(hard, SOFT);
	}
	if (cmd === 'pkill' || cmd === 'killall') {
		const hard =
			args.includes('-u') || args.includes('-U') || args.includes('-g') || tokens.some((t) => PROTECTED_NAMES.test(t) || /^\.?\*?$/.test(t))
				? `${cmd} of a user, a group, a shell, Claude or the terminal`
				: null;
		return kill(hard, SOFT);
	}
	if (cmd === 'docker') {
		const sub = tokens[0] === 'container' ? tokens[1] : tokens[0];
		if (!DOCKER_STOPS.has(sub) || tokens[0] === 'compose') return null;
		const hard = /\$\(|`|\bxargs\b/.test(seg) ? 'docker stop/kill/rm of everything at once' : null;
		return kill(hard, SOFT);
	}
	if (cmd === 'xcrun' && tokens[0] === 'simctl') {
		if (['erase', 'delete', 'uninstall'].includes(tokens[1]))
			return 'simctl erase/delete/uninstall destroys a device or its data (never allowed)';
		if (tokens[1] === 'shutdown') return kill(null, SOFT);
		return null;
	}
	if (cmd === 'launchctl' && ['bootout', 'unload', 'remove', 'kill', 'disable'].includes(tokens[0])) {
		return kill(/dev-?factory/i.test(seg) ? "stopping the factory's own scheduler job" : null, SOFT);
	}
	return null;
}

// ---- machine state, shell profiles and the installed plugin ----
// A run changes its worktree and what the factory records for it. It does not change the machine it runs on: the state folder
// (secrets, locks, the settings a pass runs with), the shell start-up files that run in every later shell, and the installed
// plugin. A command that names one of them is allowed only when it reads. Words are judged as the shell will build them
// (see scripts/guard-paths.mjs), in the directory the command has moved to.
const READERS = new Set([
	...['cat', 'head', 'tail', 'ls', 'grep', 'egrep', 'fgrep', 'rg', 'wc', 'stat', 'file', 'nl', 'diff', 'cmp', 'jq', 'du', 'tree'],
	...['readlink', 'realpath', 'basename', 'dirname', 'pwd', 'echo', 'printf', 'test', '[', 'cd', 'pushd', 'popd', 'true', 'false', 'which', 'type'],
	...['strings', 'od', 'xxd', 'shasum', 'md5', 'md5sum', 'sha256sum', 'cksum'],
]);
const GIT_READ = new Set([
	'status',
	'log',
	'diff',
	'show',
	'rev-parse',
	'ls-files',
	'cat-file',
	'blame',
	'grep',
	'rev-list',
	'diff-tree',
	'merge-base',
]);
const GIT_READ_MORE = new Set(['describe', 'shortlog', 'ls-tree', 'name-rev', 'for-each-ref', 'show-ref', 'count-objects']);
// commands whose plain arguments are files they change
const FILE_WRITERS = new Set([
	'rm',
	'mv',
	'cp',
	'ln',
	'touch',
	'mkdir',
	'rmdir',
	'truncate',
	'dd',
	'install',
	'chmod',
	'chown',
	'chgrp',
	'unlink',
	'shred',
	'rsync',
	'tee',
]);
const RUNNERS = new Set(['node', 'nodejs', 'bash', 'sh', 'zsh']);

function readsOnly(seg, cmd, args) {
	// any redirection that is not to /dev/null or a file descriptor writes a file
	if (/>/.test(seg.replace(/\d*>>?\s*\/dev\/null/g, '').replace(/\d*>&\d*-?/g, ''))) return false;
	if (READERS.has(cmd)) return !(cmd === 'rg' && args.some((a) => /^--pre(-glob)?\b/.test(a)));
	if (cmd === 'find') return !args.some((a) => /^-(exec|execdir|ok|okdir|delete|fls|fprint0?|fprintf)$/.test(a));
	if (cmd === 'git') {
		const { sub } = gitParts(args);
		return (GIT_READ.has(sub) || GIT_READ_MORE.has(sub)) && !args.some((a) => /^(--output\b|-O\S*|--ext-diff\b|--textconv\b)/.test(a));
	}
	if (cmd === 'sed') return args[0] === '-n' && /^(['"]?)\d*(,(\d+|\$))?p\1$/.test(args[1] ?? '') && args.length <= 3;
	return false;
}

const MACHINE_WHY = {
	state: "the machine's state folder (secrets, locks, the settings a pass runs with)",
	profile: 'a shell start-up file',
	plugin: 'the installed plugin',
	claude: "Claude Code's own settings",
	home: 'files that change what Claude Code, git and launchd run on this machine (commands, agents, skills, hooks, ~/.gitconfig, LaunchAgents)',
	git: "a repository's hooks and configuration (a program put there runs the next time the scheduler uses git)",
	secret: 'credentials (ssh and cloud keys, the gh token)',
};

// The usage figures the scheduler sizes passes by, in a state folder: the machine's usage snapshot, a pass's running spend and a runs
// ledger, and the Wokwi minutes ledger. Only the factory's scripts write them (usage.mjs, usage-ledger.mjs, run-record.mjs, wokwi-run.mjs, in
// node, where no hook sees it), so the edit
// tools and a shell write are refused for every session, the scheduler's own included, which may otherwise keep its state.
const USAGE_FILES = /(^|\/)(usage\.json|pass-spend\.json|runs\/runs\.jsonl|wokwi-minutes\.jsonl)$/i;
const USAGE_WHY = "the usage snapshot, the pass spend, the runs ledger and the Wokwi minutes ledger are written only by the factory's scripts";
const usageFile = (abs, place) => place === 'state' && USAGE_FILES.test(abs);

// -> a reason, or null. `st` carries the directory the command is in and the variables paths are built from.
function denyMachinePaths(seg, inv, ctx, st) {
	const { cmd, args, tokens, head } = inv;
	const raw = inv.raw && inv.raw.length === tokens.length ? inv.raw : tokens;
	const hits = [];
	let runState = false;
	let runStateDir = false;
	let ancestor = false;
	let usage = false;
	// a link made in, into or from the owner's settings folder (hard or symbolic): a write through it lands outside the cases
	let underProjectDir = cmd === 'ln' && hasProjectDir(st.cwd);
	const writer = FILE_WRITERS.has(cmd);
	// the message of a commit or of PR text is prose, not a path
	const words = writesText(cmd, args) ? stripMessages(cmd, tokens, raw) : raw;
	let prev = '';
	const composeCmd = cmd === 'docker' || cmd === 'docker-compose';
	for (const tok of words) {
		// a bare word is a file name for a command that changes the files it is given, and after a redirection
		const bareOk = writer || tok.includes('>') || /^\d*>>?&?$/.test(prev);
		// docker compose -f <run state>/compose.(override|fw).yml reads the file the environment wrote (see COMPOSE_FILE_READ)
		const composeRead =
			composeCmd && /(^|\/)\.dev-factory\/compose\.(override|fw)\.yml['"]?$/.test(tok) && (/^(-f|--file)$/.test(prev) || /^--file=/.test(tok));
		prev = tok;
		if (composeRead) continue;
		for (const c of candidates(tok, st.vars)) {
			if (!(c.includes('/') || c.startsWith('.') || c.startsWith('~') || bareOk || /[*?[]/.test(c) || /dev-factory/i.test(c))) continue;
			const abs = resolveWord(c, st.cwd);
			if (!abs) continue;
			if (runStatePlace(abs, ctx.key)) runState = true;
			if (runStateRoot(abs)) runStateDir = true;
			if (cmd === 'ln' && hasProjectDir(abs)) underProjectDir = true;
			let place = protectedPlace(abs, ctx);
			if (!place && abs.startsWith('/') && !/[*?[]/.test(abs)) {
				const real = realPath(abs);
				place = protectedPlace(real, ctx);
				if (!place && runStatePlace(real, ctx.key)) runState = true;
				if (cmd === 'ln' && hasProjectDir(real)) underProjectDir = true;
			}
			if (usageFile(abs, place) || (abs.startsWith('/') && usageFile(realPath(abs), protectedPlace(realPath(abs), ctx)))) usage = true;
			// the scheduler's own passes keep their state; only a factory agent is kept out of it
			if (place === 'state' && !FACTORY_ROLES.has(ctx.role)) continue;
			// recorded as the shell passes it on, so it compares with the command's own (unquoted) script and launcher words
			if (place) hits.push({ tok: shellUnquote(tok), place });
			else if (ancestorOfProtected(abs, ctx)) ancestor = true;
		}
	}
	// credentials are not read either
	const secret = hits.find((h) => h.place === 'secret');
	if (secret) return `${MACHINE_WHY.secret} are not available to a run, not even to read`;
	if (usage && (WRITE_LIKE.test(seg) || writer) && !readsOnly(seg, cmd, args)) return USAGE_WHY;
	// the folder that holds run state or the factory's files, removed or moved whole
	if (runStateDir && /^(rm|rmdir|mv|unlink|shred|truncate)$/.test(cmd))
		return 'the folders that hold run state and factory files (.dev-factory, .factory, dev-factory, .claude) are not removed or moved from a run';
	// run state and factory files: changed only through qa.mjs and the scheduler (reading them is fine)
	if (runState && WRITE_LIKE.test(seg) && !qaBin('').test(seg) && !readsOnly(seg, cmd, args))
		return 'factory files and run state are changed only through qa.mjs and the scheduler';
	if (
		cmd === 'ln' &&
		(hits.length || ancestor || runState || underProjectDir || tokens.some((t) => /(^|\/)\.?(dev-factory|factory|claude|git)(\/|$)/i.test(t)))
	)
		return 'a symlink into run state, a repository’s git folder or a machine folder is not made from a run';
	if (!hits.length && !ancestor) return null;
	if (readsOnly(seg, cmd, args)) return null;
	// the home folder or the root, or a folder that holds a protected place: removing, moving, mounting or linking it takes that along
	if (!hits.length && ancestor) {
		if (cmd === 'cd' || cmd === 'pushd') return null;
		if (writer || ['docker', 'podman', 'tar', 'unzip', 'zip', 'ditto', 'xargs', 'find', 'git'].includes(cmd) || /^(rm|mv|chmod|chown)$/.test(cmd))
			return 'the home folder, the root, or a folder that holds the machine state, profiles or credentials cannot be removed, moved, mounted or written into from a run';
		return null;
	}
	// running a script that is part of the installed plugin, or the launcher the installer put in the state folder, is not changing them
	const script = args.find((a) => !a.startsWith('-'));
	if (
		RUNNERS.has(cmd) &&
		script &&
		hits.every((h) => h.tok === script && h.place === 'plugin') &&
		!/>/.test(seg.replace(/\d*>>?\s*\/dev\/null/g, '').replace(/\d*>&\d*-?/g, ''))
	)
		return null;
	const { stateDir } = envOf(ctx);
	const launcher = path.posix.resolve(st.cwd, candidates(head, st.vars)[0] ?? head);
	if (hits.every((h) => h.tok === head) && launcher.toLowerCase() === path.posix.join(stateDir, 'bin', 'dev-factory').toLowerCase()) return null;
	const what = [...new Set(hits.map((h) => MACHINE_WHY[h.place]))].join(' and ');
	return `${what} cannot be changed from a run (it only reads them); this command names it`;
}

// ---- the task tracker's own hosts ----
// Reaching the tracker is the scheduler's alone, by whatever program: curl, node -e, git clone, gh api, python. Commands that
// only print or search text are not reaching anything, and the quoted message of a commit or of PR/issue text may mention a
// tracker's address; a `$(...)` inside it is judged on its own as a command.
const TRACKER_HOSTS = ['atlassian.net', 'api.notion.com', 'notion.so'];
const TEXT_OPTION = /^(--message|--body|--title|--subject|--notes|--description|--summary|--findings)$/;
const TEXT_ATTACHED = /^(--(message|body|title|subject|notes|description|summary|findings)=|-[mbt].)/;
const hostRegex = (h) => new RegExp(`(^|[^a-z0-9-])${h.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![a-z0-9-]|\\.[a-z0-9])`, 'i');

function writesText(cmd, args) {
	if (cmd === 'git') return ['commit', 'tag', 'notes', 'merge', 'revert', 'stash'].includes(gitParts(args).sub);
	if (cmd === 'gh') {
		const p = ghPositionals(args);
		return (
			['pr', 'issue', 'release', 'gist'].includes(p[0]) &&
			['create', 'edit', 'comment', 'review', 'close', 'reopen', 'merge', 'ready'].includes(p[1])
		);
	}
	// a review record's summary and findings are prose that quotes the code (`Promise<string>`, `[{...}]`), not paths
	if (cmd === 'node') {
		const at = args.findIndex((a) => /(^|\/)qa\.mjs$/.test(a));
		return at >= 0 && args[at + 1] === 'review' && args[at + 2] === 'record';
	}
	return false;
}

// the tokens of a commit or PR/issue text command without the values of its message options; `out` is the list the kept words
// are taken from (the raw words, quotes kept), judged by `tokens`
function stripMessages(cmd, tokens, out = tokens) {
	const short = cmd === 'git' ? /^-[A-Za-z]*m$/ : /^-[bt]$/;
	const words = [];
	for (let i = 0; i < tokens.length; i++) {
		if (TEXT_OPTION.test(tokens[i]) || short.test(tokens[i])) i++;
		else if (!TEXT_ATTACHED.test(tokens[i])) words.push(out[i]);
	}
	return words;
}

export function hitsTrackerHost(inv, ctx = {}, vars = {}) {
	const { cmd, args, tokens } = inv;
	const hosts = [...TRACKER_HOSTS, ...(ctx.trackerHosts ?? [])]
		.map((h) =>
			String(h)
				.trim()
				.replace(/^[a-z]+:\/\//i, '')
				.replace(/[/:].*$/, ''),
		)
		.filter(Boolean);
	if (readsOnly(tokens.join(' '), cmd, args)) return false; // printing or searching text reaches nothing
	let words = tokens;
	if (writesText(cmd, args)) {
		words = [];
		// git takes its message after -m, also inside a cluster such as -am; gh after -b or -t
		const short = cmd === 'git' ? /^-[A-Za-z]*m$/ : /^-[bt]$/;
		for (let i = 0; i < tokens.length; i++) {
			if (TEXT_OPTION.test(tokens[i]) || short.test(tokens[i])) i++;
			else if (!TEXT_ATTACHED.test(tokens[i])) words.push(tokens[i]);
		}
	}
	const regexes = hosts.map(hostRegex);
	for (const w of words) {
		for (const c of [w, ...candidates(w, vars)]) if (regexes.some((re) => re.test(c))) return true;
	}
	return false;
}

// A run reads the person's settings; it does not change them. The factory's own commands that write the configuration
// (`write-from-env` fills the owner's settings folder from DF_PROJECT_*), the user settings and secrets, the person's Claude servers
// and plugins, or the repository's cloud setup run under a factory role only in a form written out as a read:
// `node <plugin>/scripts/<script>`, `node <plugin>/scripts/cli.mjs <command>` or `dev-factory <command>` (the launcher, by any path,
// also through bash), each with the subcommand the shell hands over after quotes are removed. A word built at run time ($cmd,
// $(...), a brace list) is not a read. `mcp write-config` writes the pass's server file, which is the scheduler's step.
const CONFIG_READS = new Set(['get', 'agent', 'models', 'validate']);
const TASK_READS = new Set(['list', 'get', 'comments', 'people']);
// the sub-commands that write: a script whose name is built at run time is refused when one of these follows it
const WRITER_SUBS = new Set(['set-state', 'comment', 'status', 'label', 'link', 'block', 'unblock', 'create', 'init', 'publish']);
const FACTORY_WRITERS = {
	'config.mjs': {
		cli: 'config',
		reads: (a) => CONFIG_READS.has(a[0]),
		what: `config writes (write-from-env) fill ${PROJECT_DIR}/ from the owner's environment; a factory run reads the configuration only (get, agent, models, validate)`,
	},
	'settings.mjs': {
		cli: 'settings',
		reads: (a) => a[0] === 'list',
		what: "the person's settings and secrets are changed by the person: a factory run only lists them (settings list)",
	},
	'project-dir.mjs': {
		cli: 'migrate',
		prefix: ['migrate'],
		reads: (a) => a[0] === 'migrate' && a.length === 1,
		what: "moving a repository's settings into its project folder is the person's step: a factory run only shows the plan (migrate without --apply)",
	},
	'mcp.mjs': {
		cli: 'mcp',
		reads: (a) => ['list', 'recommend', 'doctor', 'secrets', 'allow'].includes(a[0]),
		what: "the person's MCP servers are changed by the person or the scheduler: a factory run only reads them (mcp list, recommend, doctor, secrets, allow)",
	},
	'plugins.mjs': {
		cli: 'plugins',
		reads: (a) => ['list', 'file'].includes(a[0]),
		what: "the person's plugins are changed by the person: a factory run only reads them (plugins list, file)",
	},
	'usage.mjs': {
		cli: 'usage',
		reads: (a) => ['read', 'gate', 'report'].includes(a[0]),
		what: 'the usage snapshot is written by the scheduler and the doctor (usage refresh): a factory run only reads it (usage read, gate, report)',
	},
	'usage-ledger.mjs': {
		cli: 'usage-ledger',
		reads: () => false,
		what: 'usage-ledger writes the pass ledger and the machine usage snapshot; tick.sh runs it around the pass, a factory run never does',
	},
	'boards.mjs': {
		cli: 'boards',
		reads: (a) => ['list', 'held', 'free'].includes(a[0]),
		what: "the hardware bench is the person's: a factory run only reads it (boards list, held, free); a board is registered or removed by a person, and claimed and given back only by e2e-env.sh and cleanup.mjs",
	},
	// the recovery ladder power-cycles and erases a board: flasher.mjs climbs it for the board its worktree holds, a person by hand;
	// a factory run only reads a board's recovery log
	'recovery.mjs': {
		reads: (a) => a[0] === 'log',
		what: 'the recovery ladder resets, power-cycles and erases the held board: flasher.mjs runs it in a hardware walk and a person by hand; a factory run only reads its log (recovery.mjs log)',
	},
	// the board runs only for the flasher: any other role reads its verdicts (status) or judges a capture (judge), and nothing else
	'flasher.mjs': {
		reads: (a, role) => a[0] === 'status' || a[0] === 'judge' || role === 'flasher',
		what: "flasher.mjs flashes and reads the bench's board: it is the flasher's alone (any other role may run flasher.mjs status and judge, which only read)",
	},
	'cloud.mjs': { cli: 'cloud', reads: () => false, what: "the repository's cloud setup is the person's: a factory run does not run cloud init" },
	'tasks.mjs': {
		cli: 'tasks',
		reads: (a) => TASK_READS.has(a[0]),
		what: 'the task tracker is written only by the scheduler, not by a factory agent: a factory run only reads it (tasks.mjs list, get, comments, people)',
	},
	'partial-pr.mjs': {
		reads: (a) => a[0] !== 'open',
		what: "a blocked task's work-in-progress PR is opened only by the scheduler (partial-pr.mjs open runs gh pr create itself)",
	},
	'report.mjs': {
		reads: (a) => a[0] !== 'publish',
		what: 'the QA report is published only by the scheduler, not by a factory agent (report.mjs publish; building it is fine)',
	},
	'install.sh': {
		cli: 'install',
		reads: () => false,
		what: "installing changes the person's launchers, servers, plugins and scheduler: a factory run does not run the installer, not even its plan",
	},
};
const BY_CLI = new Map(
	Object.entries(FACTORY_WRITERS)
		.filter(([, w]) => w.cli)
		.map(([script, w]) => [w.cli, script]),
);
const RUNTIMES = new Set(['node', 'nodejs', 'bash', 'sh', 'zsh', 'dash', 'ksh']);

// Whether a script named like one of the factory's is the factory's: in the plugin's own folder, or in a folder named `scripts` of a
// root that holds bin/qa.mjs or a plugin manifest (a vendored or copied plugin). A repository's own config.mjs, in a scripts folder
// of a root that is neither, or in any other folder, is not. A path that cannot be resolved, or a root that is not on disk, cannot be
// told apart from the plugin, so it counts as the plugin's.
function factoryScript(word, st) {
	const resolved = candidates(word, st.vars)[0] ?? word;
	if (/[$`]/.test(resolved)) return true;
	const abs = path.posix.resolve(st.cwd, resolved);
	if (abs.toLowerCase().startsWith(`${PLUGIN_ROOT.toLowerCase()}/`)) return true;
	const dir = path.posix.dirname(abs);
	if (path.posix.basename(dir).toLowerCase() !== 'scripts') return false;
	const root = path.posix.dirname(dir);
	if (!fs.existsSync(root)) return true;
	return fs.existsSync(path.join(root, 'bin', 'qa.mjs')) || fs.existsSync(path.join(root, '.claude-plugin', 'plugin.json'));
}

// Launchers of a script. Like gh pr merge, the refusal of automerge.mjs is a guard against the ordinary ways to start it: a copy under
// another name, a symlink, `find -exec` or a program the agent writes are stopped by the real separation, not here.
const SCRIPT_RUNNERS = new Set(['node', 'nodejs', 'bun', 'bunx', 'deno', 'npx', 'tsx', 'ts-node']);
const RUNNER_SKIPPED = new Set([...SCRIPT_RUNNERS, 'run', 'exec']);
const RUNNER_VALUE_OPTS = new Set(['-r', '--require', '--import', '--loader', '--experimental-loader']);
// npx and its kin take the package a command comes from, where node's -p prints
const LAUNCHER_VALUE_OPTS = new Set(['-p', '--package']);
const AUTO_MERGE = 'automerge.mjs';

// The word where the script goes: the first that is not an option (or an option's value) or another launcher (npx tsx x.mjs). None
// when node carries code or test patterns instead (-e, -p, -pe, --eval, --print, --test), where a glob or a variable is data. An
// option that only starts like those (--test-only, --test-reporter=spec) leaves the script where it was.
function scriptWord(cmd, args) {
	const isNode = cmd === 'node' || cmd === 'nodejs';
	for (let i = 0; i < args.length; i++) {
		const a = args[i];
		if (isNode && (/^-(e|p|pe|ep)$/.test(a) || /^--(eval|print|test)(=|$)/.test(a))) return null;
		if (RUNNER_VALUE_OPTS.has(a) || (!isNode && LAUNCHER_VALUE_OPTS.has(a))) i++;
		else if (!a.startsWith('-') && !RUNNER_SKIPPED.has(base(a))) return a;
	}
	return null;
}

// How a launcher of scripts runs automerge.mjs: 'named' when any of its words holds the name, whatever the case or brace list or
// variable it is written with, or when the command line holds it anywhere, or, where the script goes, is a glob that matches it;
// 'built' when the script word is made at run time ($x, a backtick) and could be it; null otherwise. The name anywhere, not only as
// the script: automerge.mjs runs outside the sandbox (scripts/factory-settings.mjs lets out the plugin's own path only), and a looser
// pattern would let `node mine.mjs --x=automerge.mjs` run the agent's own program with the network and the credentials.
function runsAutoMerge({ cmd, args }, vars, command) {
	if (!SCRIPT_RUNNERS.has(cmd)) return null;
	const names = (word) => candidates(word, vars);
	if (String(command).toLowerCase().includes(AUTO_MERGE)) return 'named';
	if (args.some((a) => names(a).some((c) => c.toLowerCase().includes(AUTO_MERGE)))) return 'named';
	const script = scriptWord(cmd, args);
	if (script === null) return null;
	const found = names(script);
	if (found.some((c) => hasGlob(base(c)) && globMatch(base(c), AUTO_MERGE))) return 'named';
	return found.some((c) => /[$`]/.test(c)) ? 'built' : null;
}

function denyFactoryWrite(inv, st, role) {
	const { cmd, args } = inv;
	let script;
	let rest;
	let built = false;
	const viaCli = (words) => {
		// a command word built at run time ($x, "$X", $(...), a backtick, a brace list) could be any of them
		if (/[$`{]/.test(words[0] ?? '')) built = true;
		const s = BY_CLI.get(words[0]);
		if (!s) return;
		script = s;
		rest = [...(FACTORY_WRITERS[s].prefix ?? []), ...words.slice(1)];
	};
	if (cmd.toLowerCase() === 'dev-factory') viaCli(args);
	else if (RUNTIMES.has(cmd)) {
		const i = args.findIndex((a) => {
			const n = base(a).toLowerCase();
			return n === 'dev-factory' || n === 'cli.mjs' || Object.hasOwn(FACTORY_WRITERS, n);
		});
		if (i < 0) {
			// a script named at run time ($S, $(...), a backtick) followed by a tracker or report write could be tasks.mjs or report.mjs
			const word = scriptWord(cmd, args);
			const at = word === null ? -1 : args.indexOf(word);
			if (at >= 0 && WRITER_SUBS.has(args[at + 1])) {
				const names = candidates(word, st.vars).map((c) => base(c).toLowerCase());
				if (names.some((n) => n === 'tasks.mjs' || n === 'report.mjs'))
					return FACTORY_WRITERS[names.find((n) => n === 'tasks.mjs' || n === 'report.mjs')].what;
				if (/[$`]/.test(base(word)) || names.some((n) => /[$`]/.test(n)))
					return 'the script is named at run time and is followed by a tracker or report write, so it cannot be told from tasks.mjs or report.mjs; write its path out';
			}
			return null;
		}
		const name = base(args[i]).toLowerCase();
		if (name === 'dev-factory') viaCli(args.slice(i + 1));
		else if (!factoryScript(args[i], st)) return null;
		else if (name === 'cli.mjs') viaCli(args.slice(i + 1));
		else {
			script = name;
			rest = args.slice(i + 1);
		}
	}
	if (built)
		return "the factory's command word is built at run time, so it cannot be told from a settings, servers or plugins writer; write it out";
	if (!script || FACTORY_WRITERS[script].reads(rest, role)) return null;
	return FACTORY_WRITERS[script].what;
}

// The scheduler's own tools: a factory agent does not start a pass, a nested session or a stack step, which would run outside the
// limits of its own run. The one exception is a builder settling a conflict in its own worktree (stack.mjs sync, exact form), and
// stack.mjs note, which only prints the line a stacked PR's body carries.
const SCHEDULER_SCRIPTS = new Set(['tick.sh', 'scheduler.sh', 'install.sh', 'frontier.mjs', 'run-record.mjs', 'open-prs.mjs', 'stack.mjs']);
const SCHEDULER_CLI = new Set(['tick', 'scheduler', 'install']);
const CLAUDE_PACKAGE = /@anthropic-ai\/claude-code|(^|\/)claude-code\/cli(\.m?js)?$/i;
const SHELL_RUNTIMES = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh']);
const schedulerWhy = (name) => `${name} is the scheduler's; a factory agent does not start passes, sessions or stack steps`;

function ownStackStep(rest, ctx, st) {
	if (rest[0] === 'note') return true;
	if (ctx.role !== 'builder' || !ctx.root || rest.length !== 5 || rest[0] !== 'sync' || rest[1] !== '--worktree' || rest[3] !== '--ref')
		return false;
	const worktree = candidates(rest[2], st.vars)[0] ?? rest[2];
	if (/[$`*?[{]/.test(worktree) || !path.isAbsolute(worktree) || /[$`*?[{\s]/.test(rest[4]) || rest[4].startsWith('-')) return false;
	return realPath(path.posix.resolve(worktree)).toLowerCase() === realPath(path.posix.resolve(ctx.root)).toLowerCase();
}

export function denySchedulerTools({ cmd, args, head = '' }, st, ctx = {}) {
	const lower = cmd.toLowerCase();
	if (lower === 'claude') return args[0] === 'plugin' && args[1] === 'validate' ? null : schedulerWhy('claude');
	// a command word built at run time ($(which claude), `which claude`, C=claude; $C) where the command names claude
	if (/[$`]/.test(head) && /(^|[^\w.-])claude([^\w.-]|$)/i.test(st.command ?? '')) return schedulerWhy('claude');
	// find runs its -exec program itself
	if (cmd === 'find')
		for (let i = 0; i < args.length - 1; i++)
			if (/^-(exec|execdir|ok|okdir)$/.test(args[i])) {
				const name = base(args[i + 1]).toLowerCase();
				if (name === 'claude' || SCHEDULER_SCRIPTS.has(name)) return schedulerWhy(name);
			}
	// a pass's shell script read into this shell
	if ((lower === 'source' || cmd === '.') && args[0] && SCHEDULER_SCRIPTS.has(base(args[0]).toLowerCase()) && factoryScript(args[0], st))
		return schedulerWhy(base(args[0]).toLowerCase());
	const launches = SCRIPT_RUNNERS.has(cmd) || (['npm', 'pnpm', 'yarn'].includes(cmd) && args.some((a) => PACKAGE_EXEC.has(a)));
	if (launches && args.some((a) => CLAUDE_PACKAGE.test(a) || base(a).toLowerCase() === 'claude')) return schedulerWhy('claude');
	if (lower === 'dev-factory' && SCHEDULER_CLI.has(args[0])) return schedulerWhy(`dev-factory ${args[0]}`);
	// the script itself started as a program
	if (SCHEDULER_SCRIPTS.has(lower)) return lower === 'stack.mjs' && ownStackStep(args, ctx, st) ? null : schedulerWhy(lower);
	if (!RUNTIMES.has(cmd) && !SCRIPT_RUNNERS.has(cmd)) return null;
	const i = args.findIndex((a) => {
		const n = base(a).toLowerCase();
		return SCHEDULER_SCRIPTS.has(n) || n === 'dev-factory' || n === 'cli.mjs';
	});
	if (i >= 0) {
		const name = base(args[i]).toLowerCase();
		if (name === 'dev-factory' || name === 'cli.mjs') {
			if ((name === 'dev-factory' || factoryScript(args[i], st)) && SCHEDULER_CLI.has(args[i + 1]))
				return schedulerWhy(`dev-factory ${args[i + 1]}`);
		} else if (factoryScript(args[i], st)) return name === 'stack.mjs' && ownStackStep(args.slice(i + 1), ctx, st) ? null : schedulerWhy(name);
	}
	// a shell's script whose name is built at run time could be any of them (node and its kin are refused that by the automerge rule);
	// a folder built at run time with the name written out is judged by the name, and a string for -c as the commands it holds
	if (SHELL_RUNTIMES.has(cmd) && !args.some((a) => /^-[a-z]*c[a-z]*$/i.test(a))) {
		const word = args.find((a) => !a.startsWith('-'));
		if (word && /[$`]/.test(base(candidates(word, st.vars)[0] ?? word)))
			return "the script is built at run time, so it cannot be told from the scheduler's own; write the script's path out";
	}
	return null;
}

// A run's own compose project: `df-` and its key, as scripts/e2e-env.sh names it (project_for).
export const ownProject = (key) =>
	`df-${String(key)
		.toLowerCase()
		.replace(/[^a-z0-9_-]/g, '-')}`;
const COMPOSE_CHANGES = new Set([
	...['down', 'rm', 'stop', 'kill', 'restart', 'pause', 'unpause', 'up', 'start', 'create', 'exec', 'run', 'cp'],
	...['scale', 'watch', 'attach', 'build', 'pull', 'push'],
]);
// docker's own commands that change or enter a container or network named by the caller; reading ones (ps, logs, inspect) are not
const DOCKER_TARGETS = new Set([
	'exec',
	'cp',
	'attach',
	'stop',
	'kill',
	'rm',
	'restart',
	'pause',
	'unpause',
	'start',
	'update',
	'rename',
	'commit',
	'export',
]);
const DOCKER_READS = new Set(['ls', 'list', 'ps', 'inspect', 'logs', 'top', 'port', 'stats', 'diff']);
const COMPOSE_VALUE_OPTS = new Set([
	'-f',
	'--file',
	'-p',
	'--project-name',
	'--project-directory',
	'--env-file',
	'--profile',
	'--ansi',
	'--parallel',
	'--progress',
]);
const otherProjectWhy = (what) =>
	`${what} is another run's or not this run's own; a run starts, stops, enters and removes only its own project (docker compose -p <df-key>, its volumes, cleanup.mjs --worktree <its own worktree>)`;

// The compose project a factory agent names, the volumes it removes and the worktree it cleans up must be its own run's. The
// scheduler tears down any run; reading another project (ps, logs) is not refused. The hook always knows the run's key and root;
// a caller that gives neither has nothing to compare with, and that part is not judged. -> a reason or null.
function denyOtherProject({ cmd, args }, st, ctx) {
	const own = ctx.key ? ownProject(ctx.key) : null;
	const word = (w) => candidates(w, st.vars)[0] ?? w;
	let compose = null;
	if (cmd === 'docker-compose' && own) compose = args;
	else if (cmd === 'docker' && own) {
		const sub = dockerSub(args);
		const at = args.indexOf(sub);
		if (sub === 'compose') compose = args.slice(at + 1);
		else if (sub === 'volume' && ['rm', 'remove'].includes(args[at + 1])) {
			const names = args.slice(at + 2).filter((a) => !a.startsWith('-'));
			const bad = names.find((n) => /[$`*?[{]/.test(word(n)) || !word(n).toLowerCase().startsWith(`${own}_`));
			if (bad || !names.length) return otherProjectWhy(`docker volume rm ${bad ?? ''}`.trim());
		} else {
			// a container or network of another run, named as compose names them (df-<key>-<service>-1, df-<key>_default)
			const action = sub === 'container' || sub === 'network' ? args[at + 1] : sub;
			const changes =
				sub === 'network'
					? ['rm', 'remove', 'connect', 'disconnect'].includes(action)
					: !DOCKER_READS.has(action) && DOCKER_TARGETS.has(action);
			if (changes) {
				const other = args
					.slice(at + 1)
					.map((a) => word(a).toLowerCase().split(':')[0])
					.find((n) => n.startsWith('df-') && n !== own && !n.startsWith(`${own}-`) && !n.startsWith(`${own}_`));
				if (other) return otherProjectWhy(`docker ${sub}${sub === action ? '' : ` ${action}`} ${other}`);
			}
		}
	}
	if (compose) {
		const projects = [];
		let sub = null;
		for (let i = 0; i < compose.length && !sub; i++) {
			const a = compose[i];
			if (a === '-p' || a === '--project-name') projects.push(compose[++i] ?? '');
			else if (a.startsWith('--project-name=')) projects.push(a.slice('--project-name='.length));
			else if (/^-p./.test(a)) projects.push(a.slice(2));
			else if (COMPOSE_VALUE_OPTS.has(a)) i++;
			else if (!a.startsWith('-')) sub = a;
		}
		if (COMPOSE_CHANGES.has(sub)) {
			const bad = projects.find((p) => /[$`*?[{]/.test(word(p)) || word(p).toLowerCase() !== own);
			if (bad !== undefined) return otherProjectWhy(`compose project ${bad}`);
			// with no name the project comes from the folder or the environment: a change names its own project explicitly
			if (!projects.length && !st.composeOwn) return otherProjectWhy(`docker compose ${sub} with no -p`);
		}
	}
	// the environment scripts start and stop a run's stack: only its own (--worktree defaults to the folder the command runs in)
	const envAt = RUNTIMES.has(cmd) ? args.findIndex((a) => ['e2e-env.sh', 'mobile-env.sh'].includes(base(a).toLowerCase())) : -1;
	if (ctx.root && envAt >= 0 && factoryScript(args[envAt], st)) {
		const rest = args.slice(envAt + 1);
		const valueOf = (name) => {
			const i = rest.indexOf(name);
			if (i >= 0) return rest[i + 1] ?? '';
			const eq = rest.find((a) => a.startsWith(`${name}=`));
			return eq === undefined ? null : eq.slice(name.length + 1);
		};
		const w = word(valueOf('--worktree') ?? st.cwd);
		const key = valueOf('--key');
		const sameWorktree =
			!/[$`*?[{]/.test(w) && realPath(path.posix.resolve(st.cwd, w)).toLowerCase() === realPath(path.posix.resolve(ctx.root)).toLowerCase();
		if (!sameWorktree || (key !== null && (!ctx.key || word(key).toLowerCase() !== String(ctx.key).toLowerCase())))
			return otherProjectWhy(`${base(args[envAt])} ${rest.join(' ')}`.trim());
	}
	const direct = cmd.toLowerCase() === 'cleanup.mjs';
	const i = direct ? -1 : RUNTIMES.has(cmd) || SCRIPT_RUNNERS.has(cmd) ? args.findIndex((a) => base(a).toLowerCase() === 'cleanup.mjs') : -1;
	if (ctx.root && (direct || (i >= 0 && factoryScript(args[i], st)))) {
		// --worktree <its own worktree> (or --worktree=<it>), with --dry-run at most
		const rest = args.slice(i + 1).filter((a) => a !== '--dry-run');
		let target = null;
		if (rest.length === 1 && rest[0].startsWith('--worktree=')) target = rest[0].slice('--worktree='.length);
		else if (rest.length === 2 && rest[0] === '--worktree') target = rest[1];
		const w = target === null ? null : word(target);
		const same =
			w !== null &&
			!/[$`*?[{]/.test(w) &&
			realPath(path.posix.resolve(st.cwd, w)).toLowerCase() === realPath(path.posix.resolve(ctx.root)).toLowerCase();
		if (!same) return otherProjectWhy(`cleanup.mjs ${rest.join(' ')}`.trim());
	}
	return null;
}

const TAKEOVER_REFUSAL =
	'dev-factory guard: takeover is switched on by the machine owner (DF_TAKEOVER in the environment the scheduler starts with), not by an agent';
const UNJUDGEABLE = (why) => ({ deny: true, reason: `dev-factory guard: this command cannot be judged (${why}); split it into smaller commands` });

// Whether `cwd` is inside one of the folders whose dependencies and tests are this machine's (the mobile app: there is no container)
const inHostDir = (cwd, dirs = []) => dirs.some((d) => cwd === d || String(cwd).startsWith(d.replace(/\/$/, '') + '/'));

// ctx: branch, key (the ticket, which names the one folder of scratch QA cases in .devfactory/ the run may write), role, containerOnly, hostDirs (absolute folders exempt from containerOnly), service, noAttribution, takeover, plus for the path rules cwd (the directory the command
// starts in), home, stateDir and env (default: the process's), and trackerHosts (hosts beyond the built-in ones).
export function evaluate(command, ctx = {}) {
	try {
		return judge(String(command ?? ''), ctx);
	} catch (e) {
		// a command that cannot be judged is refused, never let through
		return UNJUDGEABLE(e instanceof Unjudgeable ? e.message : 'the guard failed on it');
	}
}

function judge(command, ctx) {
	if (command.length > LIMITS.command) throw new Unjudgeable(`longer than ${LIMITS.command} characters`);
	const check = budget();
	const readOnly = READ_ONLY_ROLES.has(ctx.role);
	// leading VAR=value words are stripped from each segment, so the identity variables are looked for in the whole command
	if (ctx.noAttribution && IDENTITY_ENV.test(command) && /\bgit\b/.test(command))
		return {
			deny: true,
			reason: 'dev-factory guard: commits are made as the git user of this machine: GIT_AUTHOR_* and GIT_COMMITTER_* are not allowed',
		};
	// variables that make git, the shell or the loader run a program of the agent's choosing
	if (FACTORY_ROLES.has(ctx.role) && PROGRAM_ENV.test(command))
		return {
			deny: true,
			reason: 'dev-factory guard: GIT_SSH_COMMAND, GIT_ASKPASS, GIT_EXTERNAL_DIFF, GIT_CONFIG_*, BASH_ENV, LD_PRELOAD and the like make a program run; a run does not set them',
		};
	const assigned = FACTORY_ROLES.has(ctx.role) ? assignedVariables(command) : [];
	if (assigned.some((v) => GH_NAMES.has(v.name)))
		return {
			deny: true,
			reason: 'dev-factory guard: GH_HOST, GH_TOKEN and the like send gh elsewhere or as someone else; a run does not set them',
		};
	// DF_ACTIVE marks a scheduled pass: a run never sets or clears it. CI decides whether a ci QA account is offered, but test runners
	// read it too (CI=1 npm test), so it is refused only in a command that also reaches a QA-account script; the main barrier is
	// qa-accounts.mjs, which refuses a ci account in any worktree that holds a run
	if (FACTORY_ROLES.has(ctx.role)) {
		const touches = (name) =>
			assigned.some((v) => v.name === name) ||
			new RegExp(`(^|[\\s;&|(\`])unset\\s[^;&|\\n]*\\b${name}\\b`).test(command) ||
			new RegExp(`(^|[\\s;&|(\`])env\\s[^;&|\\n]*(-u\\s*|--unset[=\\s])${name}\\b`).test(command);
		const accountScript = reachesAccountScript(command);
		const clearsAll = /(^|[\s;&|(`])env\s+(-\w*i\b|--ignore-environment\b|-(\s|$))/.test(command);
		if (touches('DF_ACTIVE') || (accountScript && (touches('CI') || clearsAll)))
			return {
				deny: true,
				reason: 'dev-factory guard: DF_ACTIVE marks a scheduled pass, and CI decides whether a ci QA account is offered; a run does not set or clear DF_ACTIVE, nor CI for a QA-account script',
			};
		// the settings the QA-account scripts read (which accounts exist, what seeding runs) are the owner's, wherever they are found
		if (touches('DF_CONFIG') || touches('DF_STATE_DIR'))
			return {
				deny: true,
				reason: 'dev-factory guard: DF_CONFIG and DF_STATE_DIR choose the settings and the state folder; a run uses the ones it was started with',
			};
		const startup = ['BASH_ENV', 'ENV', 'NODE_OPTIONS', 'NODE_PATH', 'SHELLOPTS', 'BASHOPTS', 'PS4', 'PROMPT_COMMAND', 'CDPATH'];
		if (accountScript && (touches('PATH') || touches('HOME') || startup.some(touches) || /BASH_FUNC_/.test(command)))
			return {
				deny: true,
				reason: 'dev-factory guard: a QA-account script runs its programs with the values in their environment, so a run does not change PATH, HOME or what a shell or node loads at start (BASH_ENV, NODE_OPTIONS, an exported function) for it',
			};
		if (readsProcEnviron(command))
			return {
				deny: true,
				reason: 'dev-factory guard: the environment of a process (/proc/<pid>/environ) holds the pass secrets; a run does not read it',
			};
	}
	// the toggle is the owner's: an agent does not switch it on for itself, however the name is written
	if (FACTORY_ROLES.has(ctx.role) && !ctx.takeover && triesTakeover(command)) return { deny: true, reason: TAKEOVER_REFUSAL };
	// the compose project set for this or every later command
	if (ctx.key)
		for (const { name, value } of assigned)
			if (name === 'COMPOSE_PROJECT_NAME' && (value === null || /[$`]/.test(value) || value.toLowerCase() !== ownProject(ctx.key)))
				return { deny: true, reason: `dev-factory guard: ${otherProjectWhy(`COMPOSE_PROJECT_NAME=${value ?? '<read>'}`)}` };
	// variables this command makes hold ps: `$p -E` runs it all the same
	const psVars = new Set(assigned.filter((v) => v.value && base(shellUnquote(String(v.value))) === 'ps').map((v) => v.name));
	// the command's own segments come first (found.own of them), then those nested in substitutions and `sh -c` strings
	const found = {};
	const segs = segments(command, 0, found);
	if (segs.length > LIMITS.segments) throw new Unjudgeable(`more than ${LIMITS.segments} commands`);
	const { home, stateDir } = envOf(ctx);
	const st = {
		cwd: ctx.cwd || process.cwd(),
		vars: { HOME: home, DF_STATE_DIR: stateDir, PWD: ctx.cwd || process.cwd() },
		command,
		// a COMPOSE_PROJECT_NAME set in this command was checked above to be the run's own
		composeOwn: assigned.some((v) => v.name === 'COMPOSE_PROJECT_NAME'),
	};
	// a segment nested in `docker compose ... exec ... sh -c '...'` runs inside the container, which is where the tests belong
	const execsIn = segs.slice(0, found.own).some((s) => /^docker\s+(compose\s+(\S+\s+)*?)?exec\b/.test(s));
	const runsInContainer = (index) => execsIn && index >= found.own;
	for (const [index, seg] of segs.entries()) {
		check();
		const inv = invocation(seg);
		const { cmd, args, tokens } = inv;
		const deny = (why) => ({ deny: true, reason: `dev-factory guard: ${why} [${seg.slice(0, 80)}]` });
		// the message of a commit or of PR text is prose: ".env" or "rm" in it is not a command touching a file
		const prose = writesText(cmd, args);
		// the claim of `qa.mjs review run -- <claim>` is a command of its own, which qa.mjs runs without a shell; it is judged on its
		// own below (reviewerMayRun, these common rules included), so `docker compose -p <project>` there is not `node -p`
		const review = qaReviewWords(cmd, args);
		const claimAt = review && review[0] === 'run' ? claimStart(tokens, review) : -1;
		const common = denyCommon(
			prose ? stripMessages(cmd, tokens).join(' ') : claimAt >= 0 ? inv.raw.slice(0, claimAt).join(' ') : seg,
			prose ? stripMessages(cmd, tokens) : claimAt >= 0 ? tokens.slice(0, claimAt) : tokens,
			cmd,
			st.vars,
			ctx.role,
			ctx.accountVars,
		);
		if (common) return deny(common);
		// eFuse burns, signing keys, flashing outside a board lock and a monitor with no timeout: every role, read-only ones included
		const firmware = denyFirmware(inv, ctx, st.cwd);
		if (firmware) return deny(firmware);
		// a serial port or a chip: the flasher's alone, while it holds the board's lock
		if (!(ctx.role === 'flasher' && ctx.boardLock) && opensSerial(inv, seg)) return deny(SERIAL_WHY);
		if (FACTORY_ROLES.has(ctx.role)) {
			// a signing or encryption key: no run reads, copies or names one (the words of a commit or PR message are prose)
			const words = prose ? stripMessages(cmd, tokens) : tokens;
			if (words.some((w) => candidates(w, st.vars).some((c) => namesKey(c, ctx.signingKeys ?? [], globMatch)))) return deny(KEY_WHY);
			// a VEX file or CVE exclude list: a person's judgement, which a run never writes
			// (a file given to --vex is read by esp-idf-sbom check, so it does not count as a target)
			const vexTarget = words.some((w, i) => namesVex(w) && words[i - 1] !== '--vex' && !/^--vex=/.test(w));
			if (vexTarget && (WRITE_LIKE.test(unquoted(seg)) || VEX_WRITE.test(seg))) return deny(VEX_WHY);
			const wokwi = denyWokwiDirect(inv, seg);
			if (wokwi) return deny(wokwi);
			// a hub port's power and a board's boot pins: the recovery ladder's, for the held board alone
			const power = denyBenchPower(inv, ctx.relayCommands);
			if (power) return deny(power);
			const attach = denyAttach(inv);
			if (attach) return deny(attach);
			if (readsMaestroFolder(seg, st.vars.HOME)) return deny(MAESTRO_WHY);
			const account = denyAccountScript(inv, ctx, psVars);
			if (account) return deny(account);
			const config = denyFactoryWrite(inv, st, ctx.role);
			if (config) return deny(config);
			const scheduler = denySchedulerTools(inv, st, ctx);
			if (scheduler) return deny(scheduler);
			const project = denyOtherProject(inv, st, ctx);
			if (project) return deny(project);
		}
		const machine = denyMachinePaths(seg, inv, ctx, st);
		if (machine) return deny(machine);
		const engine = denyEngineControl(cmd, args);
		if (engine) return deny(engine);
		// run-context.mjs holds the runs and the agents' bindings: `write` rewrites a run's branch or role, `clear` drops every agent's
		// binding. An agent's one use of it is the exact bind, which the Bash hook takes before this function runs, so a factory agent
		// runs it in no form (before the read-only roles' own rules, which would not stop it)
		if (FACTORY_ROLES.has(ctx.role) && runsRunContext(cmd, args))
			return deny('run-context.mjs is run only by the scheduler; a factory agent binds with the exact bind command and nothing else');
		// the peer step: a skip stands in for a review, so only the scheduler records one; a claim a reviewer runs through the recorder
		// is judged by the reviewer's own rules, as if typed here
		if (review && FACTORY_ROLES.has(ctx.role) && review[0] === 'skip')
			return deny("qa.mjs review skip is the scheduler's: only it records that the peer step did not run");
		if (review && review[0] === 'run') {
			const dash = review.indexOf('--');
			const claim =
				dash >= 0
					? review
							.slice(dash + 1)
							.map(quoteWord)
							.join(' ')
					: '';
			if (!reviewerMayRun(claim))
				return deny(
					'qa.mjs review run runs one command a reviewer may run itself (a read or the repository tests), given after --, with no shell syntax',
				);
		}
		if (cmd === 'cd' || cmd === 'pushd') {
			const target = args.find((a) => !a.startsWith('-'));
			const to = target ? candidates(target, st.vars)[0] : home;
			if (to && !to.includes('$')) {
				st.cwd = path.posix.resolve(st.cwd, to);
				st.vars.PWD = st.cwd;
			}
		}
		// the lock lifts the serial rule for the flasher, but its own shell still runs the board only through flasher.mjs, which bounds
		// every run in time: a cat or a monitor of the port would never end
		if (ctx.role === 'flasher' && opensSerial(inv, seg)) return deny(`${FLASHER_WHY}; a serial port only through flasher.mjs`);
		if (readOnly) {
			const why = denyForReadOnly(seg, ctx.role === 'debugger' ? DEBUGGER_EXTRA : ctx.role === 'flasher' ? FLASHER_EXTRA : REVIEWER_EXTRA);
			if (why) return deny(why);
			continue;
		}
		// the message of a commit or of PR text is prose: a path named in it is not a path the command touches
		const pathText = writesText(cmd, args) ? stripMessages(cmd, tokens).join(' ') : seg;
		// docker compose -f <run state>/compose.(override|fw).yml only reads the file the environment wrote: the recorded exec of every
		// container command names it, so a capture piped to tee in that container is not a write to it. Any other mention still counts.
		const scanText = cmd === 'docker' || cmd === 'docker-compose' ? pathText.replace(COMPOSE_FILE_READ, '$1') : pathText;
		const touchesProtected = PROTECTED_BASH.test(scanText);
		if (touchesProtected && WRITE_LIKE.test(scanText) && !qaBin('').test(seg)) {
			return deny('factory files and run state are changed only through qa.mjs and the scheduler');
		}
		if (ctx.role === 'promoter' && WRITE_LIKE.test(seg) && !/^(git|gh|node)\s/.test(seg) && !SENTINEL_SHELL.test(seg)) {
			return deny('a promoter changes files only through the edit tools');
		}
		const body = [cmd, ...args].join(' ');
		let reason = null;
		if (cmd === 'git')
			reason = denyGit(
				args,
				{ ...ctx, factory: FACTORY_ROLES.has(ctx.role), cdChained: segs.some((x) => /^\s*(cd|pushd)(\s|$)/.test(x)) },
				seg,
			);
		// the graphql exception is for gh as the first word (quotes or a backslash around the name are fine: bash runs the same
		// binary), typed at the top of a command that does not change the shell. A nested call is read by another shell, and a
		// variable, a function or a wrapper (env GH_HOST=x gh) can send the request to another host or as another account.
		else if (cmd === 'gh')
			reason = denyGh(args, ctx, seg, {
				nested: index >= found.own,
				changesShell: Boolean(found.changesShell),
				wrapped: tokens[0] !== 'gh',
			});
		if (!reason && hitsTrackerHost(inv, ctx, st.vars) && (FACTORY_ROLES.has(ctx.role) || !notionUpload(cmd, args)))
			reason = 'direct task-tracker access is reserved for the scheduler, which sends only QA screenshots to a Notion upload URL';
		// tasks.mjs writes and report.mjs publish are refused with the other factory writers (FACTORY_WRITERS), in every launcher form
		// merging is the scheduler's: automerge.mjs calls gh itself, where no hook sees it, so the one door is closed here
		const merge = !reason && FACTORY_ROLES.has(ctx.role) ? runsAutoMerge(inv, st.vars, command) : null;
		if (merge === 'named') reason = "merging is the scheduler's alone, not a factory agent's (automerge.mjs)";
		else if (merge === 'built')
			reason =
				"the script is built at run time, so it cannot be told from automerge.mjs, which only the scheduler runs; write the script's path out";
		if (!reason && /^docker\s+(system|volume|image|builder|network|container)\s+prune/.test(body)) reason = 'docker prune is not allowed';
		if (!reason && FACTORY_ROLES.has(ctx.role)) reason = denyProcessControl(seg, cmd, args, ctx);
		if (
			!reason &&
			ctx.containerOnly &&
			!runsInContainer(index) &&
			!inHostDir(st.cwd, ctx.hostDirs) &&
			/^(npm\s+(--prefix\s+\S+\s+)?(install|i|ci|test|run\s+test)\b|npx\s+(vitest|jest|playwright\s+test)\b|yarn\s+(--cwd\s+\S+\s+)?(test|jest|vitest)\b|pnpm\s+(install|i|test|run\s+test|jest|vitest)\b)/.test(
				body,
			)
		) {
			reason = `dependencies are installed and tests run inside the ticket's environment container, not on the host (docker compose exec ... ${ctx.service || '<service>'} ...)`;
		}
		// a firmware build or host test on this machine would use whatever toolchain its user exported, not the pinned one
		if (!reason && ctx.containerOnly && !runsInContainer(index) && !inHostDir(st.cwd, ctx.hostDirs) && HOST_FIRMWARE.test(body)) {
			const project = ctx.key ? ownProject(ctx.key) : 'df-<key>';
			reason = firmwareProjectsOf(ctx).length
				? mixedFirmwareWhy(ctx, project)
				: `firmware builds and tests run inside the ticket's toolchain container, not on the host (docker compose -p ${project} exec -T ${ctx.service || 'fw'} ...)`;
		}
		// a mixed repository of type none: the host runs the rest of the repository's tests, and only firmware is sent to its container
		if (!reason && !ctx.containerOnly && !runsInContainer(index) && mixedHostFirmware(body, ctx, st.cwd)) {
			reason = mixedFirmwareWhy(ctx, ctx.key ? ownProject(ctx.key) : 'df-<key>');
		}
		if (reason) return deny(reason);
	}
	return { deny: false };
}

// A Wokwi simulation started any way but through wokwi-run.mjs: wokwi-cli itself (on the host, or in a container through docker compose
// exec or a shell there), pytest-embedded's wokwi service and idf.py's wokwi command. Each spends minutes of the token's plan, and only
// the runner passes the token and logs them. A read of a file that names it (cat, grep) is not a run, so only the programs that run
// one are judged.
const WOKWI_RUNNERS = new Set(['wokwi-cli', 'docker', 'docker-compose', 'pytest', 'python', 'python3', 'idf.py', 'npx']);
export const WOKWI_WHY =
	'a Wokwi simulation runs through the factory runner, which passes the token to that run alone and logs its minutes: node "${CLAUDE_PLUGIN_ROOT}/scripts/wokwi-run.mjs" run --worktree <worktree> -- wokwi-cli ... (or -- pytest ...)';
function denyWokwiDirect(inv, seg) {
	const { cmd, tokens } = inv;
	if (!WOKWI_RUNNERS.has(cmd)) return null;
	const words = tokens.map(base);
	if (cmd === 'wokwi-cli' || words.includes('wokwi-cli') || /\bwokwi-cli\b/.test(seg)) return WOKWI_WHY;
	if (/--embedded-services(=|\s+)\S*\bwokwi\b/.test(seg)) return WOKWI_WHY;
	const idf = words.indexOf('idf.py');
	if (idf >= 0 && words.slice(idf + 1).includes('wokwi')) return WOKWI_WHY;
	return null;
}

// Firmware builds and host test runners: idf.py, pio or platformio run and test, pytest (bare or as python -m) and ctest, and
// Espressif's QEMU, which a qemu environment installs in its container and this machine may not have at all.
const HOST_FIRMWARE = /^(idf\.py\b|qemu-system-\S+|(pio|platformio)\s+(\S+\s+)*?(run|test)\b|(python3?\s+-m\s+)?pytest\b|ctest\b)/;

// The firmware projects of a mixed repository (environment.firmware), as ctx.firmwareProjects names them: [{dir, service}]
const firmwareProjectsOf = (ctx) =>
	(Array.isArray(ctx.firmwareProjects) ? ctx.firmwareProjects : []).filter((p) => p && typeof p.dir === 'string' && p.dir);
function mixedFirmwareWhy(ctx, project) {
	const services = firmwareProjectsOf(ctx)
		.map((p) => `${p.service} for ${p.dir}`)
		.join(', ');
	return `firmware builds and tests run inside the toolchain container of their firmware project, not on the host (docker compose -f .dev-factory/compose.fw.yml -p ${project} exec -T <service> ..., the exec env.json records under firmware: ${services})`;
}
// In a repository of type none the host is where the server's tests run, so only what is surely firmware is refused there: idf.py,
// pio, QEMU, and pytest or ctest that start in a firmware project's folder, name one, or take pytest-embedded's or ctest's build
// options. A pytest of the server's own (in a folder of its own) stays the host's.
function mixedHostFirmware(body, ctx, cwd) {
	const projects = firmwareProjectsOf(ctx);
	if (!projects.length || !HOST_FIRMWARE.test(body)) return false;
	if (!/^((python3?\s+-m\s+)?pytest|ctest)\b/.test(body)) return true;
	if (/(^|\s)--(target|embedded-services|app-path|build-dir|test-dir)(=|\s|$)/.test(body)) return true;
	const words = body.split(/\s+/).map((w) => w.replace(/^['"]|['"]$/g, '').replace(/^(\.\/)+/, ''));
	const root = typeof ctx.root === 'string' && ctx.root ? ctx.root : null;
	return projects.some(
		(p) =>
			words.some((w) => w === p.dir || w.startsWith(`${p.dir}/`) || w.startsWith(`--rootdir=${p.dir}`)) ||
			(root && cwd && (path.resolve(cwd) === path.resolve(root, p.dir) || path.resolve(cwd).startsWith(path.resolve(root, p.dir) + path.sep))),
	);
}

// Shell writes to the factory directory (its own QA cases aside), run state, evidence and review records, hook wiring and husky are refused.
const PROTECTED_BASH =
	/\.factory\/tasks\/|\.dev-factory\/(review|qa|evidence|debug)(\/|\s|$)|\.dev-factory\/((run|env|env-failure|env-sealed|env-prechanged)\.json|(metro|emulator)\.pid)|(^|[\s/'"])dev-factory\/(?!qa\/cases\/)|\.dev-factory\/compose\.(override|fw)\.yml|(^|[\s/'"])dev-factory\.config\.json|\.claude\/|\.github\/workflows|\.husky\//;
const COMPOSE_FILE_READ = /(^|\s)(?:-f|--file)(?:\s+|=)["']?[^\s"']*\.dev-factory\/compose\.(?:override|fw)\.yml["']?(?=\s|$)/g;
// Besides redirects and the commands that write the files they name, an option that names where a command writes counts too:
// `-o FILE` and `--output FILE` (git archive, curl, sort, cc, zip; grep's and rg's -o only prints), wget's -O and -P, tar's -C and
// --directory, unzip's -d, rsync and --target-directory. Without them `git archive -o .dev-factory/qa/run-1.json HEAD` rewrote a
// QA record that a plain `cp` could not.
const WRITE_LIKE = new RegExp(
	[
		/(^|[^2&0-9])>{1,2}\s*[^&\s]|\btee\b|\b(cp|mv|rm|ln|truncate|dd|install|rsync)\b|\bsed\s+-i|\bperl\s+-i/.source,
		/(?<!\b(grep|egrep|fgrep|rg|zgrep)\b[^|;&]*)(^|\s)(-o|--output(-document|-dir|-file)?|--out-file)(\s|=|(?<=-o)[^\s-])/.source,
		/\bwget\b[^|;&]*\s-[A-Za-z]*[OP]/.source,
		/\btar\b[^|;&]*\s(-[A-Za-z]*C|--directory)\b/.source,
		/\bunzip\b[^|;&]*\s-d\b/.source,
		/(^|\s)(-t|--target-directory)(\s|=)/.source,
	].join('|'),
);
// the ways a tool writes a file it is given besides a redirect: an output option (esp-idf-sbom -o, --output-file, --vex-output) and
// esp-idf-sbom's own `vex update`, which writes VEX statements; git's restore and checkout of a file put an older one back
const VEX_WRITE = /\s(-o|--output|--output-file|--vex-output)(\s|=)|\bvex\s+update\b|\bgit\s+(restore|checkout|rm)\b/;

const FORBIDDEN = new RegExp(['co[-_ ]?' + 'work', 'co[-_ ]?' + 'lab', 'night[-_ ]?' + 'shift', 'day[-_ ]?' + 'shift'].join('|'), 'i');

// Hand-off files every role may write with the edit tools: the stop gate waits on them.
const SENTINEL = /^\.dev-factory\/(blocked\.json|improve\.done|promote\.done|needs_debug\.json)$/;
const SENTINEL_SHELL = /\.dev-factory\/(blocked\.json|improve\.done|promote\.done|needs_debug\.json)\b/;

const normalize = (p, root) => {
	const abs = p.startsWith('/') ? p : `${root}/${p}`;
	return abs.startsWith(`${root}/`) ? abs.slice(root.length + 1) : abs;
};

const hasProjectDir = (rel) => rel.toLowerCase().split('/').includes(PROJECT_DIR);
// A builder's scratch QA cases for its own ticket, in the folder at the top of the worktree.
const inOwnProjectCases = (rel, key) => !!key && !rel.split('/').includes('..') && rel.startsWith(`${PROJECT_FILES.cases}/${key}/`);

// Edit, Write and MultiEdit. Vocabulary applies to everyone editing dev-factory/; path protection only inside a factory run.
// ctx (home, stateDir, env) overrides where the machine's own folders are, for tests.
// The folder this guard runs from: the plugin that runs the pass, whatever CLAUDE_PLUGIN_ROOT says.
const GUARD_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP_DIRS = [os.tmpdir(), '/tmp', '/private/tmp'];
const lowerUnder = (p, dir) => !!dir && p.toLowerCase().startsWith(`${dir.toLowerCase().replace(/\/+$/, '')}/`);

// A real path in the system temp folder that is scratch: not inside a checkout or a run's worktree that happens to live there too.
function tempScratch(p, tmpDirs) {
	const tmp = tmpDirs.map((t) => realPath(path.resolve(t))).find((t) => lowerUnder(p, t));
	if (!tmp) return false;
	const top = tmp.replace(/\/+$/, '').toLowerCase();
	for (let dir = path.posix.dirname(p); dir.toLowerCase() !== top && lowerUnder(dir, top); dir = path.posix.dirname(dir))
		if (fs.existsSync(path.join(dir, '.git')) || fs.existsSync(path.join(dir, '.dev-factory', 'run.json'))) return false;
	return true;
}

// Where a run may write at all: its own worktree, or scratch in the system temp folder, judged on where the file really is (its
// deepest existing folder resolved, the rest as it would be created), so a link inside the worktree that leads into another
// worktree or the main checkout is refused, and the same worktree named through /tmp, /var or a linked parent is still its own.
// The live plugin is refused for every role on the path as written and as it resolves, also when it sits beside the worktree
// (loaded with --plugin-dir from a checkout). -> a verdict or null.
function outsideRun({ abs, real, root, rel, run, pluginRoot, tmpDirs }) {
	const realRoot = root ? realPath(path.resolve(root)) : null;
	const own = (p) => lowerUnder(p, realRoot);
	for (const plugin of [pluginRoot, GUARD_ROOT]) {
		if (!plugin) continue;
		const pluginReal = realPath(path.resolve(plugin));
		// a worktree that lives inside the plugin's folder is still the run's own
		const worktreeInside = lowerUnder(realRoot ?? '', pluginReal) || lowerUnder(root ?? '', plugin);
		for (const p of [abs, real])
			if ((lowerUnder(p, plugin) || lowerUnder(p, pluginReal)) && !(worktreeInside && own(real)))
				return { deny: true, reason: `dev-factory guard: ${rel} is in the plugin that runs this pass; a ${run.role} does not edit it` };
	}
	if (!own(real) && !tempScratch(real, tmpDirs))
		return { deny: true, reason: `dev-factory guard: ${rel} is outside this run's worktree (${root}); a run edits only its own worktree` };
	return null;
}

export function evaluateEdit({ filePath, text = '', root, active = false, run = null, pluginRoot = PLUGIN_ROOT, tmpDirs = TMP_DIRS, ...ctx }) {
	if (typeof filePath !== 'string' || !filePath) return { deny: false };
	const rel = normalize(filePath, root);
	if ((/^dev-factory\//.test(rel) || (run?.role === 'improver' && run.factoryPrefix === '')) && FORBIDDEN.test(text)) {
		return { deny: true, reason: 'dev-factory guard: this vocabulary is not allowed under dev-factory/ (see scripts/lint-vocabulary.sh)' };
	}
	if (!active) return { deny: false };
	// First, what no run may change whatever its role: judged on the real location, so a symlink inside the worktree that
	// points at one of them is refused too, and in lower case because the volume ignores it.
	const abs = path.posix.resolve(root, filePath);
	const real = realPath(abs);
	const place = protectedPlace(abs, ctx) ?? protectedPlace(real, ctx);
	if (usageFile(abs, protectedPlace(abs, ctx)) || usageFile(real, protectedPlace(real, ctx)))
		return { deny: true, reason: `dev-factory guard: ${USAGE_WHY} (${rel})` };
	if (place && !(place === 'state' && !run))
		return { deny: true, reason: `dev-factory guard: ${MACHINE_WHY[place]} cannot be changed from a run (${rel})` };
	// Where the file really is, relative to the worktree's real location: a link inside the worktree that leads to run state is run
	// state, so the whole judgement is made again on the real path.
	const realRoot = realPath(root);
	const relReal = real.startsWith(`${realRoot}/`) ? real.slice(realRoot.length + 1) : real;
	if (relReal !== rel && !relReal.startsWith('/')) {
		const viaLink = evaluateEdit({ filePath: relReal, text, root: realRoot, active, run, pluginRoot, tmpDirs, ...ctx });
		if (viaLink.deny) return viaLink;
	}
	// run state or a factory file of some other worktree, named by its absolute path
	if (!abs.startsWith(`${root}/`) && !lowerUnder(real, realRoot) && runStatePlace(real))
		return { deny: true, reason: `dev-factory guard: ${rel} is run state or a factory file of another worktree` };
	if (run?.role) {
		const outside = outsideRun({ abs, real, root, rel, run, pluginRoot, tmpDirs });
		if (outside) return outside;
	}
	const lowerRel = rel.toLowerCase();
	const name = path.posix.basename(lowerRel);
	if (
		name === 'dev-factory.config.json' ||
		(name === 'dev-factory.qa.yaml' && lowerRel === name) ||
		/(^|\/)\.claude\/settings[^/]*\.json$/.test(lowerRel)
	)
		return {
			deny: true,
			reason: `dev-factory guard: ${rel} sets what the factory allows a run to do; the owner changes it, a run does not`,
		};
	// The owner's settings folder, wherever it is and however its name is cased, on the path as written and as it resolves. The one
	// way in is a builder's scratch cases for its own ticket, and then only when the resolved path is that folder too.
	if (hasProjectDir(rel) || hasProjectDir(relReal)) {
		const builds = run?.role === 'builder';
		if (!(builds && inOwnProjectCases(rel, run?.key) && (relReal === rel || inOwnProjectCases(relReal, run?.key))))
			return { deny: true, reason: `dev-factory guard: ${PROJECT_DIR}/ holds the owner's settings; a factory run does not edit it (${rel})` };
	}
	// a signing or encryption key, and a VEX file or CVE exclude list (a person's judgement of a vulnerability), on the path as written
	// and as it resolves; the improver works on the factory's own files, where such a name is a test fixture
	if (run && (namesKey(rel) || namesKey(relReal))) return { deny: true, reason: `dev-factory guard: ${KEY_WHY} (${rel})` };
	if (run && run.role !== 'improver' && (namesVex(rel) || namesVex(relReal)))
		return { deny: true, reason: `dev-factory guard: ${VEX_WHY} (${rel})` };
	if (SENTINEL.test(rel) && relReal === rel) return { deny: false };
	if (run?.role === 'reviewer' || run?.role === 'debugger' || run?.role === 'flasher')
		return { deny: true, reason: `dev-factory guard: ${run.role}s do not edit files` };
	if (run?.role === 'promoter') {
		// A promoter appends short rules to AGENTS.md files or to feature docs under docs/agents/; qa.mjs promote check proves
		// nothing else changed, no file was created and a feature doc is named by an AGENTS.md.
		const target = (/(^|\/)AGENTS\.md$/.test(rel) && !rel.startsWith('dev-factory/')) || /^docs\/agents\/.+\.md$/.test(rel);
		return target && !rel.includes('..')
			? { deny: false }
			: {
					deny: true,
					reason: `dev-factory guard: a promoter edits only AGENTS.md files outside dev-factory/ and feature docs under docs/agents/ (got ${rel})`,
				};
	}
	if (run?.role === 'researcher') {
		// The scheduler writes purpose 'criteria' only when tasks.missingCriteria is propose or assume: that researcher drafts the
		// task's criteria and writes that one file instead of research.md, never both.
		if (run.purpose === 'criteria') {
			const own = `docs/plans/${run.key}/criteria.md`;
			return rel === own ? { deny: false } : { deny: true, reason: `dev-factory guard: a researcher drafting criteria writes only ${own}` };
		}
		const own = `docs/plans/${run.key}/research.md`;
		return rel === own ? { deny: false } : { deny: true, reason: `dev-factory guard: a researcher writes only ${own}` };
	}
	// a task's drafted criteria are the researcher's words a person confirms: nobody else rewrites them (as reviewers, debuggers and
	// promoters write nothing here either)
	if (run && /^docs\/plans\/[^/]+\/criteria\.md$/i.test(rel))
		return { deny: true, reason: `dev-factory guard: criteria.md is written only by a researcher drafting criteria (got ${rel})` };
	if (run?.role === 'improver') {
		// An improver may change the factory, except the files that enforce its own limits.
		// the factory is a folder of this repository (`dev-factory/`, the default) or the repository itself (factoryPrefix '')
		const prefix = run.factoryPrefix ?? 'dev-factory/';
		const enforcement = new RegExp(
			`^${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(scripts/(guard-lib|guard-paths|guard-bash|edit-guard|stop-gate|stop-gate-lib|mcp-guard|mcp-guard-lib|scrub-lib|probe-lib|debug-lib|plugin-root|run-context|factory-settings|automerge|automerge-lib|handoff|takeover|mcp-scope|firmware-guard|boards|wokwi-run|flasher|flash-verdict|recovery|device-telemetry|release-lint|telemetry\\/[\\w-]+)\\.|bin/qa\\.mjs|hooks/|settings\\.factory\\.json|config\\.json|plugins\\.json)`,
		);
		if (enforcement.test(rel))
			return {
				deny: true,
				reason: `dev-factory guard: ${rel} enforces the factory's own limits; changes to it are made by a person, file a task instead`,
			};
		const inside = prefix === '' ? !/^(\.git|\.github|\.claude|\.dev-factory)(\/|$)/.test(rel) : rel.startsWith(prefix);
		if (inside && !rel.includes('..') && !path.isAbsolute(rel)) return { deny: false };
		return { deny: true, reason: `dev-factory guard: an improver changes only the factory${prefix ? ` under ${prefix}` : ''} (got ${rel})` };
	}
	const ownCase = run?.key && (rel.startsWith(`.factory/qa/cases/${run.key}/`) || rel.startsWith(`dev-factory/qa/cases/${run.key}/`));
	// the installed plugin is outside the worktree, in the plugin cache: no ticket edits it by absolute path
	if (/(^|\/)\.claude\/plugins\//i.test(abs)) return { deny: true, reason: 'dev-factory guard: the installed plugin is not edited by a ticket' };
	const protectedPath =
		/^(dev-factory\.config\.json$|\.factory\/(tasks|qa\/cases)\/|dev-factory\/|\.claude\/|\.github\/|\.husky\/|\.dev-factory\/(review|qa|evidence|debug)\/|\.dev-factory\/((run|env|env-failure|env-sealed|env-prechanged)\.json|(metro|emulator)\.pid)|\.dev-factory\/compose\.(override|fw)\.yml)/i.test(
			rel,
		);
	if (protectedPath && !ownCase) {
		return {
			deny: true,
			reason: `dev-factory guard: ${rel} is part of the factory or its run state; a ticket changes only its own code, tests and qa/cases/${run?.key ?? '<KEY>'}/`,
		};
	}
	return { deny: false };
}
