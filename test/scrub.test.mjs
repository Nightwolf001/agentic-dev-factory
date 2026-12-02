// The password rule of the scrub: a password written as a key and its value never reaches a PR body, a comment or a promoted rule,
// while the word alone and the factory's own selector names pass.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { redactText, scrubFindings } from '../scripts/scrub-lib.mjs';

const passwordFindings = (text) => scrubFindings(text).filter((f) => f.rule === 'password');

test('scrub flags a password written with its key, in any case and quoting', () => {
	for (const [text, value] of [
		['password: hunter22', 'hunter22'],
		['PASSWORD="x1y2z3"', 'x1y2z3'],
		['{"password": "s3cret!"}', 's3cret!'],
		["passwd='abcd1234'", 'abcd1234'],
		['login with pwd=letmein', 'letmein'],
		['passphrase: correct-horse', 'correct-horse'],
	]) {
		const found = passwordFindings(text);
		assert.equal(found.length, 1, text);
		assert.ok(!found[0].sample.includes(value), `the finding masks the value: ${found[0].sample}`);
	}
});

test('scrub does not flag the word password alone, a short value or the selector names of the QA login', () => {
	for (const text of [
		'the password field is required',
		'Reset password flow works',
		'passwordField: qa-login-password',
		'"passwordField": "qa-login-password"',
		'password: qa-login-password',
		'password: ***',
		'QA pass: login screen shows the arm button',
		'outcome=pass review_rounds=1',
	])
		assert.deepEqual(passwordFindings(text), [], text);
});

test('redactText replaces the value and keeps the key', () => {
	const { text } = redactText('user: qa\npassword: hunter22\n"password": "s3cret!"');
	assert.match(text, /password: \[redacted:password\]/);
	assert.match(text, /"password": "\[redacted:password\]"/);
	assert.ok(!text.includes('hunter22') && !text.includes('s3cret!'), text);
});
