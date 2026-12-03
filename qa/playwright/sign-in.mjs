// Signs a QA account in to a web app and saves the session (Playwright storageState). Run by scripts/qa-web-login.sh in a process
// of its own with an empty environment and a fixed list: the account arrives as QA_SIGNIN_USER and QA_SIGNIN_PASSWORD, the page and
// the selectors as QA_SIGNIN_URL, QA_SIGNIN_USER_SELECTOR, QA_SIGNIN_PASSWORD_SELECTOR, QA_SIGNIN_SUBMIT_SELECTOR and
// QA_SIGNIN_SUCCESS_SELECTOR (optional), the Playwright entry file as QA_SIGNIN_PLAYWRIGHT and the file to write as
// QA_SIGNIN_STATE. It prints one STEP line before each step and, when one fails, a FAILED line; the caller shows only that step,
// with the values masked. An account's own webSignInScript follows the same contract.
import { pathToFileURL } from 'node:url';

const e = process.env;
let step = 'start';
const at = (name) => {
	step = name;
	console.log(`STEP ${name}`);
};
let browser;
try {
	at('load Playwright');
	const { chromium } = await import(pathToFileURL(e.QA_SIGNIN_PLAYWRIGHT).href);
	at('launch the browser');
	browser = await chromium.launch({ headless: true });
	const context = await browser.newContext();
	const page = await context.newPage();
	at(`open ${e.QA_SIGNIN_URL}`);
	await page.goto(e.QA_SIGNIN_URL);
	at(`fill ${e.QA_SIGNIN_USER_SELECTOR}`);
	await page.fill(e.QA_SIGNIN_USER_SELECTOR, e.QA_SIGNIN_USER);
	at(`fill ${e.QA_SIGNIN_PASSWORD_SELECTOR}`);
	await page.fill(e.QA_SIGNIN_PASSWORD_SELECTOR, e.QA_SIGNIN_PASSWORD);
	at(`click ${e.QA_SIGNIN_SUBMIT_SELECTOR}`);
	await page.click(e.QA_SIGNIN_SUBMIT_SELECTOR);
	// signed in: the success element shows, or else the password field is gone
	if (e.QA_SIGNIN_SUCCESS_SELECTOR) {
		at(`wait for ${e.QA_SIGNIN_SUCCESS_SELECTOR}`);
		await page.waitForSelector(e.QA_SIGNIN_SUCCESS_SELECTOR, { timeout: 30000 });
	} else {
		at('wait for the password field to go');
		await page.waitForSelector(e.QA_SIGNIN_PASSWORD_SELECTOR, { state: 'detached', timeout: 30000 });
	}
	at('save the session');
	await context.storageState({ path: e.QA_SIGNIN_STATE });
	await browser.close();
} catch (err) {
	console.log(`FAILED ${step}: ${String(err?.message ?? err).split('\n')[0]}`);
	await browser?.close().catch(() => {});
	process.exit(1);
}
