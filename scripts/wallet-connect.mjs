/*
 * Builds browser/wallet-connect.ts into dist/assets/oauth/wallet-connect.js,
 * the static asset `/oauth/authorize` loads for WalletConnect
 * (AUTH_SIWE_WALLETCONNECT_PROJECT_ID). Wrangler runs it before `wrangler
 * dev` and `wrangler deploy` ([build] in wrangler.toml and
 * wrangler.production.toml), and serves dist/assets ([assets]) before the
 * Worker. One classic script, minified, without AppKit's modal
 * (browser/appkit-stub.ts), and its bundled packages' licences beside it
 * (`wallet-connect.js.LEGAL.txt`). It empties dist/assets first: what is
 * there is served ahead of the Worker, so nothing else may be.
 */
import { build } from 'esbuild';
import { readdirSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = new URL('../', import.meta.url);
const path = (relative) => fileURLToPath(new URL(relative, root));
const stub = path('browser/appkit-stub.ts');
const assets = path('dist/assets');
// Afresh, so nothing else is ever served ahead of the Worker (scripts/budget.mjs allows these alone).
rmSync(assets, { recursive: true, force: true });

const result = await build({
	entryPoints: [path('browser/wallet-connect.ts')],
	outfile: path('dist/assets/oauth/wallet-connect.js'),
	bundle: true,
	minify: true,
	format: 'iife',
	platform: 'browser',
	target: ['es2022'],
	legalComments: 'linked',
	alias: { '@reown/appkit/core': stub, '@reown/appkit': stub },
	define: { 'process.env.NODE_ENV': '"production"' },
	metafile: true,
	logLevel: 'warning',
});
const files = readdirSync(assets, { recursive: true }).map(String).sort();
if (files.join() !== 'oauth,oauth/wallet-connect.js,oauth/wallet-connect.js.LEGAL.txt') throw new Error(`dist/assets holds more than the WalletConnect script: ${files.join(', ')}`);
const bytes = Object.entries(result.metafile.outputs).find(([name]) => name.endsWith('.js'))?.[1].bytes ?? 0;
console.log(`dist/assets/oauth/wallet-connect.js: ${Math.round(bytes / 1024)} KB`);
