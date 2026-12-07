/*
 * "Continue with Ethereum" in a real browser: `/oauth/authorize`'s own
 * script, which the Workers tests can't run, against a running `wrangler dev`
 * with AUTH_EXTERNAL and AUTH_SIWE on, and stand-in wallets that sign with
 * viem keys (EIP-1193, announced as EIP-6963 wallets do). Each case signs in
 * to the client's redirect, or shows what it should:
 *
 *   - one wallet, `window.ethereum` only: signs in with it;
 *   - two wallets that announce themselves: a choice of them, then the one chosen;
 *   - no wallet: a note under the button before it is pressed, and an error after;
 *   - with AUTH_SIWE_WALLETCONNECT_PROJECT_ID: "A wallet on another device" in the
 *     choice, and without a wallet, WalletConnect's screen, its script loaded and
 *     the relay reached under the page's CSP (a placeholder project ID is
 *     refused there, which this doesn't count against it).
 *
 * Needs Playwright with Chromium (`npm i --no-save playwright && npx playwright
 * install chromium`, where the machine has neither). Usage:
 *
 *   npx wrangler dev --var AUTH_EXTERNAL:true --var AUTH_SIWE:true \
 *     [--var AUTH_SIWE_WALLETCONNECT_PROJECT_ID:<32 hex digits>]
 *   node scripts/siwe-browser.mjs [http://localhost:8787]
 */
import { createRequire } from 'node:module';
import { hexToString } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';

const require = createRequire(import.meta.url);
let chromium;
try {
	({ chromium } = require('playwright'));
} catch {
	console.error('Playwright is not installed: npm i --no-save playwright && npx playwright install chromium');
	process.exit(2);
}

const origin = (process.argv[2] ?? 'http://localhost:8787').replace(/\/$/, '');
const query = new URLSearchParams({
	response_type: 'code', client_id: 'com.example.myapp', redirect_uri: 'com.example.myapp:/signed-in',
	code_challenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM', code_challenge_method: 'S256', state: 'siwe-browser', resource: origin, provider: 'ethereum',
});
const browser = await chromium.launch();
let failures = 0;

/** Opens the page with `wallets` (`window` or `announced`, or none), clicks "Continue with Ethereum", and hands the page to `check`. */
async function run(name, wallets, check) {
	const page = await browser.newPage();
	const keys = wallets.map(() => privateKeyToAccount(generatePrivateKey()));
	const seen = { signed: [], sockets: [], errors: [], redirect: undefined };
	page.on('pageerror', (error) => seen.errors.push(error.message));
	page.on('console', (message) => { if (message.type() === 'error' && /Content Security Policy/.test(message.text())) seen.errors.push(message.text()); });
	page.on('websocket', (socket) => seen.sockets.push(socket.url()));
	page.on('request', (request) => { if (request.url().startsWith('com.example.myapp:')) seen.redirect = request.url(); });
	await page.exposeFunction('__wallet', async (which, { method, params }) => {
		const key = keys[which];
		if (method === 'eth_requestAccounts') return { result: [key.address.toLowerCase()] };
		if (method === 'eth_chainId') return { result: '0x1' };
		if (method === 'personal_sign') {
			seen.signed.push(which);
			return { result: await key.signMessage({ message: hexToString(params[0]) }) };
		}
		return { error: { code: 4200, message: `${method} is not supported` } };
	});
	await page.addInitScript((wallets) => {
		const icon = `data:image/svg+xml;base64,${btoa('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"><rect width="1" height="1"/></svg>')}`;
		wallets.forEach((kind, which) => {
			const provider = { request: async (args) => { const answer = await window.__wallet(which, args); if (answer.error) throw Object.assign(new Error(answer.error.message), { code: answer.error.code }); return answer.result; } };
			if (kind === 'window') window.ethereum = provider;
			else {
				const detail = Object.freeze({ info: { uuid: `wallet-${which}`, name: `Wallet ${which}`, icon, rdns: `test.wallet${which}` }, provider });
				window.addEventListener('eip6963:requestProvider', () => window.dispatchEvent(new CustomEvent('eip6963:announceProvider', { detail })));
			}
		});
	}, wallets);
	try {
		await page.goto(`${origin}/oauth/authorize?${query}`);
		const config = JSON.parse(await page.locator('#config').textContent());
		await page.waitForTimeout(200);
		const noted = await page.locator('[data-ethereum-none]').first().isVisible();
		await page.locator('button[data-ethereum]').first().click();
		await check({ page, seen, noted, walletConnect: !!config.walletConnect });
		if (seen.errors.length) throw new Error(`page errors: ${seen.errors.join('; ')}`);
		console.log(`ok   ${name}`);
	} catch (error) {
		failures++;
		console.log(`FAIL ${name}: ${error.message}`);
	} finally {
		await page.close();
	}
}

function expect(condition, message) {
	if (!condition) throw new Error(message);
}

/** Finishes a sign-in that reached the new account's name, and waits for the client's redirect. */
async function signedIn(page, seen) {
	await page.locator('#create').waitFor({ state: 'visible', timeout: 10_000 });
	await page.fill('#create-name', 'Browser Test');
	await page.locator('[data-create]').click();
	for (let waited = 0; !seen.redirect && waited < 10_000; waited += 100) await page.waitForTimeout(100);
	expect(seen.redirect && new URL(seen.redirect).searchParams.get('code'), `no redirect with a code (status: ${await page.locator('#status').textContent()})`);
}

await run('one wallet, window.ethereum', ['window'], async ({ page, seen, noted, walletConnect }) => {
	expect(!noted, 'the no-wallet note shows');
	if (walletConnect) {
		await page.locator('#wallets').waitFor({ state: 'visible' });
		await page.locator('#wallet-list button', { hasText: 'Browser wallet' }).click();
	}
	await signedIn(page, seen);
	expect(seen.signed.join() === '0', 'the wallet did not sign');
});

await run('two announced wallets, the second chosen', ['announced', 'announced'], async ({ page, seen }) => {
	await page.locator('#wallets').waitFor({ state: 'visible' });
	const names = await page.locator('#wallet-list button').allTextContents();
	expect(names.includes('Wallet 0') && names.includes('Wallet 1'), `the choice is ${JSON.stringify(names)}`);
	await page.locator('#wallet-list button', { hasText: 'Wallet 1' }).click();
	await signedIn(page, seen);
	expect(seen.signed.join() === '1', `signed by ${seen.signed.join() || 'none'}, not the wallet chosen`);
});

await run('no wallet', [], async ({ page, seen, noted, walletConnect }) => {
	if (!walletConnect) {
		expect(noted, 'no note under the button before it is pressed');
		await page.waitForTimeout(300);
		expect(/No Ethereum wallet was found/.test(await page.locator('#status').textContent()), 'no error after the click');
		return;
	}
	expect(!noted, 'the no-wallet note shows, though WalletConnect is there');
	await page.locator('#walletconnect').waitFor({ state: 'visible' });
	await page.waitForFunction(() => !!window.apronWalletConnect, null, { timeout: 10_000 });
	for (let waited = 0; !seen.sockets.length && waited < 10_000; waited += 100) await page.waitForTimeout(100);
	expect(seen.sockets.some((url) => url.startsWith('wss://relay.walletconnect.org/')), 'the relay was not reached');
});

await browser.close();
process.exit(failures ? 1 : 0);
