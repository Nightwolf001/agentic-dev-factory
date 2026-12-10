// Does the Context7 key work? `claude mcp list` shows the context7 server connected as soon as its process starts, also when
// Context7 refuses its key, so every documentation query an agent makes then fails with "Invalid API key" while every
// listing looks fine. The doctor proves the key instead: one library search, the call behind the server's resolve tool.
//
//   context7-check.mjs doctor [--lenient] [--pass]   one doctor line (ok/warn/FAIL <text>), or nothing when context7 is not turned on
//                                           for this project or no CONTEXT7_API_KEY is set (the key is optional: without one the
//                                           server runs on Context7's anonymous limits, and `mcp.mjs secrets` already says so)
//
// Before a scheduled pass (--pass, which doctor.sh --ci gives) a working key is remembered for CACHE_MS in context7-check.json
// in the machine folder, keyed by a hash of the key, never the key: a pass every few minutes would otherwise spend the key's
// limits on checking it. A refused or unchecked key is not remembered, so the next pass asks again and a replaced key shows at once.
//
// The key is read from CONTEXT7_API_KEY, the variable the catalog's server entry expands, after doctor.sh has loaded the
// machine's .env.local. It is sent only as the Authorization header to Context7 and never printed.
// DF_CONTEXT7_URL replaces https://context7.com (tests point it at a server on 127.0.0.1).
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { layers } from './config.mjs';
import { isMain } from './is-main.mjs';
import { catalog, desired, mainCheckout } from './mcp-scope.mjs';
import { machineDir } from './state-env.mjs';

export const CONTEXT7_URL = 'https://context7.com';
// short: the doctor may run offline or behind a slow network, and this check must not hold up the rest of it
export const TIMEOUT_MS = 8000;
// how long a pass trusts the last good answer for the same key
export const CACHE_MS = 6 * 60 * 60 * 1000;

const keyHash = (key) => createHash('sha256').update(key).digest('hex').slice(0, 16);
export const cacheFile = (env = process.env) => path.join(machineDir(env), 'context7-check.json');

// The remembered good answer for this key while it is fresh, else null. -> { level: 'ok', text }
export function cachedOk({ key, env = process.env, now = Date.now() } = {}) {
	try {
		const c = JSON.parse(fs.readFileSync(cacheFile(env), 'utf8'));
		if (c.key === keyHash(key) && c.level === 'ok' && now - c.at >= 0 && now - c.at < CACHE_MS) return { level: 'ok', text: c.text };
	} catch {
		// no cache, or one that does not parse: ask Context7
	}
	return null;
}

// Remember a good answer; forget any other, so a refused key is asked about again.
export function remember({ key, line, env = process.env, now = Date.now() } = {}) {
	const f = cacheFile(env);
	try {
		if (line.level !== 'ok') return fs.rmSync(f, { force: true });
		fs.mkdirSync(path.dirname(f), { recursive: true });
		fs.writeFileSync(f, JSON.stringify({ key: keyHash(key), at: now, level: 'ok', text: line.text }) + '\n');
	} catch {
		// a read-only machine folder only costs the next pass one more request
	}
}

// The search the server's resolve-library-id tool makes (GET /api/v2/libs/search, Bearer key): cheap, and refused on a bad key.
export function searchUrl(base = CONTEXT7_URL) {
	const u = new URL('/api/v2/libs/search', base);
	u.searchParams.set('libraryName', 'esp-idf');
	u.searchParams.set('query', 'esp-idf');
	return u.toString();
}

// The fix for a refused key: where a new one comes from and how it reaches both the doctor and the server.
export function keyFix(envFile) {
	return `get a new key at https://context7.com/dashboard, store it with \`dev-factory settings set secret:CONTEXT7_API_KEY\` (it reads the key from standard input and writes ${envFile}), and export it in the shell that starts claude`;
}

// key, fetch and timeout injectable: tests never reach the network. -> { level: 'ok' | 'warn' | 'fail', text }
export async function checkKey({ key, base = CONTEXT7_URL, fetchImpl = fetch, timeoutMs = TIMEOUT_MS, envFile = '~/.dev-factory/.env.local' } = {}) {
	let res;
	let body = '';
	try {
		res = await fetchImpl(searchUrl(base), {
			headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' },
			signal: AbortSignal.timeout(timeoutMs),
		});
		body = await res.text();
	} catch (e) {
		// offline, DNS, a refused connection or the timeout: the doctor may run without a network, so this is not a failure
		const why =
			e?.name === 'TimeoutError' || e?.name === 'AbortError'
				? `no answer within ${Math.round(timeoutMs / 1000)}s`
				: e?.cause?.code ?? e?.message ?? 'error';
		return { level: 'warn', text: `context7: could not reach Context7 to check CONTEXT7_API_KEY (${why}); the key was not checked` };
	}
	const status = res.status;
	// Context7 answers a bad key with 401; a body saying so counts whatever the status, since a proxy may change the code
	if (status === 401 || status === 403 || /invalid api key/i.test(body))
		return {
			level: 'fail',
			text: `context7: Context7 refuses CONTEXT7_API_KEY (HTTP ${status}: invalid API key), so every documentation query fails although claude mcp list shows the server connected: ${keyFix(envFile)}`,
		};
	if (status === 429)
		return {
			level: 'warn',
			text: 'context7: Context7 is rate-limiting this key (HTTP 429): queries fail until the limit resets; the key itself was accepted',
		};
	if (status < 200 || status >= 300)
		return { level: 'warn', text: `context7: Context7 answered HTTP ${status} to a library search; the key was not checked` };
	let results;
	try {
		results = JSON.parse(body).results;
	} catch {
		results = undefined;
	}
	if (!Array.isArray(results))
		return { level: 'warn', text: `context7: Context7 answered HTTP ${status} without search results; the key was not checked` };
	return {
		level: 'ok',
		text: `context7: CONTEXT7_API_KEY works (a library search answered with ${results.length} result${results.length === 1 ? '' : 's'})`,
	};
}

// The doctor's line, or null when there is nothing to check.
export async function doctorLine({ env = process.env, want, fetchImpl = fetch, lenient = false, pass = false, now = Date.now() } = {}) {
	if (!want.some((w) => w.id === 'context7')) return null;
	const key = env.CONTEXT7_API_KEY;
	if (!key) return null;
	if (pass) {
		const hit = cachedOk({ key, env, now });
		if (hit) return hit;
	}
	const line = await checkKey({
		key,
		base: env.DF_CONTEXT7_URL || CONTEXT7_URL,
		fetchImpl,
		envFile: path.join(machineDir(env), '.env.local'),
	});
	// only a pass reads the answer back, so only a pass writes it
	if (pass) remember({ key, line, env, now });
	// before a scheduled pass the server is optional: a bad key costs the agents their docs, not the pass
	if (line.level === 'fail' && lenient) return { ...line, level: 'warn' };
	return line;
}

if (isMain(import.meta.url)) {
	const [cmd, ...rest] = process.argv.slice(2);
	if (cmd !== 'doctor') {
		console.error('usage: context7-check.mjs doctor [--lenient] [--pass]');
		process.exit(3);
	}
	const root = mainCheckout() ?? process.cwd();
	const line = await doctorLine({
		want: desired(layers({ from: root }), catalog()),
		lenient: rest.includes('--lenient'),
		pass: rest.includes('--pass'),
	});
	if (line) console.log(`${{ ok: 'ok   ', warn: 'warn ', fail: 'FAIL ' }[line.level]} ${line.text}`);
}
