import './isolate-state.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkKey, doctorLine, searchUrl } from '../scripts/context7-check.mjs';

const KEY = 'ctx7sk-test-secret-value';
// a fetch that records what it was asked and answers with `status` and `body` (or throws `error`)
function fakeFetch({ status = 200, body = '{"results":[]}', error } = {}) {
	const calls = [];
	const f = async (url, init) => {
		calls.push({ url, init });
		if (error) throw error;
		return new Response(body, { status });
	};
	f.calls = calls;
	return f;
}
const want = [{ id: 'context7', scope: 'user', required: false }];

test('the check is one library search on Context7 with the key as a Bearer header', async () => {
	assert.equal(searchUrl(), 'https://context7.com/api/v2/libs/search?libraryName=esp-idf&query=esp-idf');
	const f = fakeFetch({ body: JSON.stringify({ results: [{ id: '/espressif/esp-idf', title: 'ESP-IDF' }] }) });
	const r = await checkKey({ key: KEY, fetchImpl: f });
	assert.equal(f.calls.length, 1);
	assert.equal(f.calls[0].init.headers.Authorization, `Bearer ${KEY}`);
	assert.deepEqual(r, { level: 'ok', text: 'context7: CONTEXT7_API_KEY works (a library search answered with 1 result)' });
});

test('a key Context7 refuses is a FAIL with the fix, and the key is never in the text', async () => {
	for (const answer of [
		{ status: 401, body: '{"error":"unauthorized"}' },
		{ status: 403, body: '' },
		{ status: 200, body: '{"message":"Invalid API key. Please check your API key."}' },
	]) {
		const r = await checkKey({ key: KEY, fetchImpl: fakeFetch(answer), envFile: '/state/.env.local' });
		assert.equal(r.level, 'fail', JSON.stringify(answer));
		assert.match(r.text, /Context7 refuses CONTEXT7_API_KEY .*invalid API key/);
		assert.match(r.text, /https:\/\/context7\.com\/dashboard/);
		assert.match(r.text, /dev-factory settings set secret:CONTEXT7_API_KEY.*\/state\/\.env\.local.*export it in the shell that starts claude/);
		assert.doesNotMatch(r.text, /ctx7sk-test/);
	}
});

test('no network, a timeout, a rate limit or a server error is a warning, not a failure', async () => {
	const offline = await checkKey({
		key: KEY,
		fetchImpl: fakeFetch({ error: Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } }) }),
	});
	assert.equal(offline.level, 'warn');
	assert.match(offline.text, /could not reach Context7 .*ENOTFOUND.*not checked/);
	const slow = await checkKey({ key: KEY, fetchImpl: fakeFetch({ error: new DOMException('timed out', 'TimeoutError') }), timeoutMs: 8000 });
	assert.match(slow.text, /no answer within 8s/);
	const limited = await checkKey({ key: KEY, fetchImpl: fakeFetch({ status: 429, body: '{}' }) });
	assert.equal(limited.level, 'warn');
	assert.match(limited.text, /rate-limiting this key \(HTTP 429\)/);
	assert.equal((await checkKey({ key: KEY, fetchImpl: fakeFetch({ status: 503, body: '' }) })).level, 'warn');
	assert.equal((await checkKey({ key: KEY, fetchImpl: fakeFetch({ body: '<html>' }) })).level, 'warn');
});

test('the doctor line: nothing unless context7 is on and a key is set; a refused key is a warning with --lenient', async () => {
	const f = fakeFetch({ status: 401 });
	assert.equal(await doctorLine({ env: { CONTEXT7_API_KEY: KEY }, want: [], fetchImpl: f }), null, 'context7 is off');
	assert.equal(await doctorLine({ env: {}, want, fetchImpl: f }), null, 'no key: the anonymous limits, nothing to check');
	assert.equal(f.calls.length, 0, 'no request was made');
	assert.equal((await doctorLine({ env: { CONTEXT7_API_KEY: KEY }, want, fetchImpl: f })).level, 'fail');
	assert.equal((await doctorLine({ env: { CONTEXT7_API_KEY: KEY }, want, fetchImpl: f, lenient: true })).level, 'warn');
	await doctorLine({ env: { CONTEXT7_API_KEY: KEY, DF_CONTEXT7_URL: 'http://127.0.0.1:9' }, want, fetchImpl: f });
	assert.match(f.calls.at(-1).url, /^http:\/\/127\.0\.0\.1:9\/api\/v2\/libs\/search\?/);
});
