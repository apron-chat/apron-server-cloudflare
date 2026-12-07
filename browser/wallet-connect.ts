/*
 * WalletConnect for `/oauth/authorize`'s "Continue with Ethereum"
 * (AUTH_SIWE_WALLETCONNECT_PROJECT_ID): a wallet on another device, or in an
 * app on this one, through WalletConnect's relay. Built into one classic
 * script (scripts/wallet-connect.mjs), served as a static asset at
 * `/oauth/wallet-connect.js`, and loaded by the page's own script only when
 * it needs it. It gives the page what an injected wallet would: an EIP-1193
 * provider, on which the page runs the same `eth_requestAccounts`,
 * `eth_chainId` and `personal_sign` as for a browser wallet. The page draws
 * the pairing link as a QR code (`qrSvg`) and as a link; AppKit's modal is
 * left out of the bundle (browser/appkit-stub.ts).
 */
import { EthereumProvider } from "@walletconnect/ethereum-provider";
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
let current: InstanceType<typeof EthereumProvider> | undefined;

async function connect(options: ConnectOptions): Promise<Connected> {
	await current?.disconnect().catch(() => {});
	const provider = await EthereumProvider.init({
		projectId: options.projectId,
		metadata: options.metadata,
		// Mainnet, without requiring it: a wallet that won't add a required chain refuses the whole session.
		optionalChains: [1],
		showQrModal: false,
		// No analytics requests (pulse.walletconnect.org), which the page's CSP doesn't allow anyway.
		telemetryEnabled: false,
	} as Parameters<typeof EthereumProvider.init>[0]);
	current = provider;
	provider.on("display_uri", options.onUri);
	// A session the last sign-in left behind would sign without asking which wallet: start afresh.
	if (provider.session) await provider.disconnect().catch(() => {});
	await provider.connect();
	const peer = provider.session?.peer.metadata;
	const link = peer?.redirect?.universal || peer?.redirect?.native;
	return {
		request: (args) => provider.request(args),
		peer: { ...(peer?.name ? { name: peer.name } : {}), ...(link ? { link } : {}) },
		close: async () => {
			if (current === provider) current = undefined;
			await provider.disconnect().catch(() => {});
		},
	};
}

/** `text` as a QR code, as SVG markup: no image request, so the page's CSP allows it. */
function qrSvg(text: string): string {
	return renderSVG(text, { border: 2, ecc: "M" });
}

declare global {
	interface Window { apronWalletConnect?: { connect: typeof connect; qrSvg: typeof qrSvg } }
}
window.apronWalletConnect = { connect, qrSvg };
