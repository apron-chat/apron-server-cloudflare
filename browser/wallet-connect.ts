/*
 * WalletConnect for `/oauth/authorize`'s "Continue with Ethereum"
 * (AUTH_SIWE_WALLETCONNECT_PROJECT_ID): a wallet on another device, or in an
 * app on this one, through WalletConnect's relay. Built into one classic
 * script (scripts/wallet-connect.mjs), served as a static asset at
 * `/oauth/wallet-connect.js`, and loaded by the page's own script only when
 * it needs it. It gives the page what an injected wallet would, an EIP-1193
 * `request` for `eth_requestAccounts`, `eth_chainId` and `personal_sign`, on
 * WalletConnect's universal provider: not its Ethereum provider, which
 * depends on AppKit's modal (some 180 more packages) where the page draws
 * its own QR code (`qrSvg`) and link.
 */
import UniversalProvider from "@walletconnect/universal-provider";
import { renderSVG } from "uqr";

export interface ConnectOptions {
	projectId: string;
	/** What the wallet shows of who asks: the page's own origin, which WalletConnect's Verify checks. */
	metadata: { name: string; description: string; url: string; icons: string[] };
	/** The pairing link (`wc:…`), to show as a QR code and a link while the wallet is not yet connected. */
	onUri: (uri: string) => void;
}

/** A connected wallet: its EIP-1193 `request`, its name and where it opens on this device, and `close`. */
export interface Connected {
	request(args: { method: string; params?: unknown[] }): Promise<unknown>;
	peer: { name?: string; link?: string };
	close(): Promise<void>;
}

/** The provider being connected, so a second Connect (after Back) ends the first. */
let current: UniversalProvider | undefined;

async function connect(options: ConnectOptions): Promise<Connected> {
	await current?.disconnect().catch(() => {});
	// No analytics requests (pulse.walletconnect.org), which the page's CSP doesn't allow anyway.
	const provider = await UniversalProvider.init({ projectId: options.projectId, metadata: options.metadata, telemetryEnabled: false });
	current = provider;
	provider.on("display_uri", options.onUri);
	// A session the last sign-in left behind would sign without asking which wallet: start afresh.
	if (provider.session) await provider.disconnect().catch(() => {});
	// Mainnet, without requiring it: a wallet that won't add a required chain refuses the whole session.
	const session = await provider.connect({
		optionalNamespaces: { eip155: { chains: ["eip155:1"], methods: ["personal_sign"], events: ["accountsChanged", "chainChanged"] } },
	});
	// The account the wallet shares, on mainnet where it offers one (CAIP-10: `eip155:<chain>:<address>`).
	const accounts = session?.namespaces.eip155?.accounts ?? [];
	const [, chain, address] = (accounts.find((account) => account.startsWith("eip155:1:")) ?? accounts[0] ?? "").split(":");
	if (!chain || !address) {
		await provider.disconnect().catch(() => {});
		throw Object.assign(new Error("Your wallet didn't share an Ethereum account."), { page: true });
	}
	const peer = session?.peer.metadata;
	const link = [peer?.redirect?.universal, peer?.redirect?.native].find(appLink);
	return {
		async request({ method, params }) {
			if (method === "eth_requestAccounts" || method === "eth_accounts") return [address];
			if (method === "eth_chainId") return `0x${Number(chain).toString(16)}`;
			return provider.request({ method, params: params ?? [] }, `eip155:${chain}`);
		},
		peer: { ...(peer?.name ? { name: peer.name } : {}), ...(link ? { link } : {}) },
		close: async () => {
			if (current === provider) current = undefined;
			await provider.disconnect().catch(() => {});
		},
	};
}

/**
 * Whether `url`, from the wallet, can be the page's "Open <wallet>" link: a
 * URL whose scheme neither runs in the page nor reaches this device's files
 * (`https:`, or an app's own scheme such as `metamask:`).
 */
function appLink(url: string | undefined): url is string {
	if (!url) return false;
	try {
		return !["javascript:", "data:", "vbscript:", "blob:", "file:", "http:"].includes(new URL(url).protocol);
	} catch {
		return false;
	}
}

/** `text` as a QR code, as SVG markup: no image request, so the page's CSP allows it. */
function qrSvg(text: string): string {
	return renderSVG(text, { border: 2, ecc: "M" });
}

declare global {
	interface Window { apronWalletConnect?: { connect: typeof connect; qrSvg: typeof qrSvg } }
}
window.apronWalletConnect = { connect, qrSvg };
