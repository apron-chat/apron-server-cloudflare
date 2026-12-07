/*
 * Stands in for `@reown/appkit/core` in the WalletConnect bundle
 * (scripts/wallet-connect.mjs): the provider loads AppKit only for its own
 * modal (`showQrModal`), which the sign-in page leaves off and draws its own
 * QR code instead. Without it the bundle is a quarter of the size, and the
 * page reaches no host but the relay (and Verify's frame).
 */
export function createAppKit(): never {
	throw new Error("AppKit is not part of this bundle");
}
