// The password rule of the scrub: a password written as a key and its value never reaches a PR body, a comment or a promoted rule,
// while prose, code, placeholders and the factory's own selector names pass.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { redactText, scrubFindings } from '../scripts/scrub-lib.mjs';

const passwordFindings = (text) => scrubFindings(text).filter((f) => f.rule === 'password');

test('scrub flags a password written with its key, in any case, quoting and key prefix', () => {
	for (const [text, value] of [
		['password: hunter22', 'hunter22'],
		['PASSWORD="x1y2z3"', 'x1y2z3'],
		['{"password": "s3cret!"}', 's3cret!'],
		["passwd='abcd1234'", 'abcd1234'],
		['passphrase: correct-horse', 'correct-horse'],
		['DB_PASSWORD: hunter2', 'hunter2'],
		['db_password=hunter2', 'hunter2'],
		['export ADMIN_PASSWORD=letmein1 && npm start', 'letmein1'],
		["  'password': 'abc123',", 'abc123'],
		['- Log in with password=hunter22 (APP-2)', 'hunter22'],
	]) {
		const found = passwordFindings(text);
		assert.equal(found.length, 1, text);
		assert.ok(!found[0].sample.includes(value), `the finding masks the value: ${found[0].sample}`);
	}
});

test('scrub does not flag prose, code, placeholders or the selector names of the QA login', () => {
	for (const text of [
		'the password field is required',
		'Reset password flow works',
		'- password: must be at least 8 characters',
		'password: string;',
		'  password: string',
		'const pwd = process.cwd()',
		'login with pwd=letmein',
		'password: "********"',
		'password=${PASSWORD}',
		'password: $QA_PASSWORD',
		'password: settings.passwordVar',
		'password: process.env.QA_PASSWORD',
		'password: getPassword()',
		'password: [redacted:secret]',
		'password: <your password>',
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
	const { text } = redactText('user: qa\npassword: hunter22\n"password": "s3cret!"\nDB_PASSWORD=abcd1234');
	assert.match(text, /password: \[redacted:password\]/);
	assert.match(text, /"password": "\[redacted:password\]"/);
	assert.match(text, /DB_PASSWORD=\[redacted:password\]/);
	assert.ok(!/hunter22|s3cret!|abcd1234/.test(text), text);
});
