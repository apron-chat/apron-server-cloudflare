/**
 * The mirror's side of a link's connection (extension `ext:remote`): one
 * WebSocket connection to the owner, signed in as its link for this server,
 * which this server dialed (open) or the owner did (adopt). A mirror
 * (federation.ts) reads the owner's rooms and sends its users' writes on it.
 */

import { remoteOf, sameAddress } from "./address";

/** A frame a request was answered with: a result, or an error (§1.1). */
export interface ReplyFrame {
	result?: Record<string, unknown>;
	error?: { code: number; message?: string; data?: Record<string, unknown> };
}

/** The reason a link's request was refused, from `error.data.ext.remote` ("not_joined", "removed"), if any. */
export function remoteReason(error: ReplyFrame["error"]): string | undefined {
	const ext = error?.data?.ext as Record<string, unknown> | undefined;
	return ext && typeof ext === "object" && typeof ext.remote === "string" ? ext.remote : undefined;
}

/** The recipe's suggested pacing of a link's connection: at most this many requests awaiting their answers… */
const MAX_IN_FLIGHT = 4;
/** …and at most one frame sent this often (10 a second). */
const SEND_INTERVAL_MS = 100;

/** An owner's answer to the sign-in with `token` that refuses it for good (LinkConnection.open): not one for now, nor no answer. */
export class SignInRefused extends Error {
	constructor(message: string, readonly code: number, readonly token: string) {
		super(message);
	}
}

/**
 * What a mirror makes of the owner's answer to its sign-in, which stated
 * `self` in `ext.remote.server` (the recipe's sign_in vectors): signed in,
 * with the link's `you`, when the link there is bound to `self` (compared
 * once normalized); a refusal, for good, when it is bound to another
 * address or to none, or for any error but these two; and a retry, later,
 * for `retry_after` (not now) or `internal_error` (the owner's trouble, as
 * no answer is).
 */
export function signInOutcome(reply: ReplyFrame, self: string | undefined):
	{ outcome: "signed_in"; you: Record<string, unknown> } | { outcome: "refusal"; message: string; code: number } | { outcome: "retry"; message: string } {
	if (reply.error) {
		// `denied` (§1.1): the token no longer signs in.
		const message = `sign-in ${reply.error.code === -32001 ? "refused" : "failed"}: ${reply.error.message ?? ""}`;
		if (reply.error.code === -32002 || reply.error.code === -32603) return { outcome: "retry", message };
		return { outcome: "refusal", message, code: reply.error.code };
	}
	const you = (reply.result?.you as Record<string, unknown> | undefined) ?? {};
	// A link bound to another address is one this server can't use: refused, as a refused token is.
	const bound = remoteOf(you)?.server;
	if (self && !sameAddress(bound, self)) {
		return { outcome: "refusal", message: `sign-in refused: the link there is bound to ${typeof bound === "string" ? bound : "no server"}, not ${self}`, code: -32001 };
	}
	return { outcome: "signed_in", you };
}

/**
 * One connection to an owner, signed in as its link for this server (§3.2,
 * `token` scheme), whichever server opened it. Every frame is handled in arrival
 * order, one at a time: a reply resolves its request, and anything else
 * (the room's records, `user` notifications) goes to `onFrame`, awaited
 * before the next frame. So a request's record (§1: it comes before the
 * result) is handled before its result is seen. Requests are paced as the
 * recipe suggests (MAX_IN_FLIGHT, SEND_INTERVAL_MS): more wait their turn.
 *
 * A connection that did not handle a frame, or whose reader (holding) could
 * not read all it had to, closes: what it missed is in the owner's log, and
 * a later record handled after it would move the mirror's place past it.
 */
export class LinkConnection {
	private socket: WebSocket | undefined;
	private readonly waiting = new Map<string, (frame: ReplyFrame) => void>();
	private closedReason: string | undefined;
	private chain: Promise<void> = Promise.resolve();
	/** Frames received and not handled yet. */
	private unhandled = 0;
	/** What a read holds back (holding), in arrival order; undefined while frames go to `onFrame` as they come. */
	private held: Array<Record<string, unknown>> | undefined;
	/** The reads so far, one at a time (holding). */
	private reads: Promise<void> = Promise.resolve();
	/** Set once `open` gives the connection to its caller, who hears of its close from then on. */
	private given = false;
	/** Requests sent and not yet answered, those waiting for one of them to be, and when the next may go. */
	private inFlight = 0;
	private readonly queued: Array<() => void> = [];
	private nextSendAt = 0;
	/** The link's own user object, from the sign-in's `you`; none on a connection the owner opened. */
	you: Record<string, unknown> = {};
	/** The params of the server's `server` frame (§3.1), such as `push`. */
	server: Record<string, unknown> = {};
	/** Resolves once the owner's `server` frame came. */
	private readonly greeted: Promise<void>;
	private greet: () => void = () => undefined;
	/** How an adopted socket closes: as its host closes any of its sockets. */
	private closer: ((code: number, reason: string) => void) | undefined;

	/**
	 * `inbound`: the owner opened it, and this server accepted its socket
	 * (adopt); `id` names that socket to the host.
	 */
	private constructor(readonly address: string, private readonly onFrame: (frame: Record<string, unknown>) => void | Promise<void>, private readonly onClose: (connection: LinkConnection) => void, readonly inbound = false, readonly id?: string) {
		this.greeted = new Promise<void>((resolve) => { this.greet = resolve; });
	}

	/**
	 * Dials `server` (a `ws` or `wss` address, over the platform's fetch with
	 * an upgrade) and signs in with `token`, stating this server's own address
	 * `self` in the `auth`'s `ext.remote.server` (the recipe's Link
	 * connections); throws an Error saying why it could not. `hold` holds
	 * back all but replies from the first on, for the caller's `holding`.
	 * `onClose` hears of the close of the connection it returned.
	 */
	static async open(server: string, token: string, options: { self?: string; onFrame?: (frame: Record<string, unknown>) => void | Promise<void>; onClose?: (connection: LinkConnection) => void; hold?: boolean; timeoutMs?: number } = {}): Promise<LinkConnection> {
		const timeoutMs = options.timeoutMs ?? 10_000;
		const connection = new LinkConnection(server, options.onFrame ?? (() => undefined), options.onClose ?? (() => undefined));
		if (options.hold) connection.held = [];
		let response: Response;
		// A timer cleared once the upgrade is in, not AbortSignal.timeout: the
		// fetch's signal stays bound to the WebSocket it upgrades to, which that
		// one's timer would close timeoutMs after the dial, however busy.
		const deadline = new AbortController();
		const dialing = setTimeout(() => deadline.abort(new DOMException("The operation timed out", "TimeoutError")), timeoutMs);
		try {
			response = await fetch(server.replace(/^ws/i, "http"), { headers: { Upgrade: "websocket" }, signal: deadline.signal });
		} catch (error) {
			throw new Error(`connect failed: ${error instanceof Error ? error.message : String(error)}`);
		} finally {
			clearTimeout(dialing);
		}
		const socket = response.webSocket;
		if (!socket) {
			const detail = (await response.text().catch(() => "")).slice(0, 120);
			throw new Error(`no upgrade: HTTP ${response.status}${detail ? ` ${detail}` : ""}`);
		}
		socket.accept();
		connection.socket = socket;
		socket.addEventListener("message", (event) => { void connection.receive(String(event.data)); });
		socket.addEventListener("close", () => connection.fail("connection closed"));
		socket.addEventListener("error", () => connection.fail("connection failed"));
		if (!await connection.waitGreeting(timeoutMs)) {
			connection.close();
			throw new Error("no server frame");
		}
		// The sign-in states this server's address, which the owner binds the link to or checks it against.
		const auth = await connection.call("auth", { scheme: "token", token, ...(options.self ? { ext: { remote: { server: options.self } } } : {}) }, "auth", timeoutMs);
		const signIn = signInOutcome(auth, options.self);
		if (signIn.outcome !== "signed_in") {
			connection.close();
			if (signIn.outcome === "refusal") throw new SignInRefused(signIn.message, signIn.code, token);
			throw new Error(signIn.message);
		}
		connection.you = signIn.you;
		connection.given = true;
		return connection;
	}

	/**
	 * A connection over a socket that the owner opened, which the host
	 * accepted and signed in as an owner's (the recipe's Link connections:
	 * the roles swap once the owner sent its `server` frame). The host hands
	 * it each frame (receive), tells it of the socket's close (ended), and
	 * closes the socket for it (`close`). `ready`: the owner's `server` frame
	 * came already, as on a socket whose object slept since.
	 */
	static adopt(socket: WebSocket, address: string, id: string, options: { onFrame: (frame: Record<string, unknown>) => void | Promise<void>; onClose: (connection: LinkConnection) => void; close: (code: number, reason: string) => void; hold?: boolean; ready?: boolean }): LinkConnection {
		const connection = new LinkConnection(address, options.onFrame, options.onClose, true, id);
		connection.socket = socket;
		connection.closer = options.close;
		if (options.hold) connection.held = [];
		if (options.ready) connection.greet();
		connection.given = true;
		return connection;
	}

	/** Waits for the owner's `server` frame; false when none came in time. */
	async waitGreeting(timeoutMs: number): Promise<boolean> {
		let timer: ReturnType<typeof setTimeout> | undefined;
		const ok = await Promise.race([this.greeted.then(() => true), new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), timeoutMs); })]);
		clearTimeout(timer);
		return ok;
	}

	/** A frame that came on the socket, handled after those before it: resolves once it is. */
	receive(data: string): Promise<void> {
		let frame: Record<string, unknown>;
		try {
			frame = JSON.parse(data) as Record<string, unknown>;
		} catch {
			return Promise.resolve();
		}
		if (!frame || typeof frame !== "object" || Array.isArray(frame)) return Promise.resolve();
		if (frame.method === "server" && frame.id === undefined) {
			this.server = frame.params && typeof frame.params === "object" ? frame.params as Record<string, unknown> : {};
			this.greet();
		}
		this.unhandled += 1;
		const mine = this.chain.then(() => this.handle(frame)).catch((error) => {
			console.warn(JSON.stringify({ event: "remote_frame_failed", server: this.address, error: error instanceof Error ? error.message : String(error) }));
			this.close();
		}).finally(() => { this.unhandled -= 1; });
		this.chain = mine;
		return mine;
	}

	/** The socket closed or failed, as its host saw it (adopt). */
	ended(reason = "connection closed"): void {
		this.fail(reason);
	}

	private async handle(frame: Record<string, unknown>): Promise<void> {
		const id = typeof frame.id === "string" ? frame.id : undefined;
		const waiter = id === undefined ? undefined : this.waiting.get(id);
		if (waiter) {
			this.waiting.delete(id!);
			waiter(frame as ReplyFrame);
			return;
		}
		if (id !== undefined || this.closedReason !== undefined) return;
		if (this.held) this.held.push(frame);
		else await this.onFrame(frame);
	}

	/**
	 * Runs `read` with all but replies held back (§4.3.5), after the frames
	 * that came before it, then hands `onFrame` what was held, in order; what
	 * comes meanwhile waits behind it. One read at a time. A read that fails,
	 * or that the connection does not outlive, throws, and the connection
	 * closes with what it held unhandled.
	 */
	holding(read: () => Promise<void>): Promise<void> {
		const mine = this.reads.then(async () => {
			this.held ??= [];
			await this.settled();
			if (!this.open) throw new Error(this.closedReason ?? "connection closed");
			await read();
			for (let frame = this.held.shift(); frame; frame = this.held.shift()) {
				if (!this.open) throw new Error(this.closedReason ?? "connection closed");
				await this.onFrame(frame);
			}
			if (!this.open) throw new Error(this.closedReason ?? "connection closed");
			this.held = undefined;
		}).catch((error) => {
			this.close();
			throw error;
		});
		this.reads = mine.catch(() => undefined);
		return mine;
	}

	/** Whether it has a frame to handle still, or a read under way. */
	get busy(): boolean {
		return this.unhandled > 0 || this.held !== undefined;
	}

	get open(): boolean {
		// A socket closed under it (its host closed it, or the runtime) is closed whether or not it was told.
		return this.socket !== undefined && this.closedReason === undefined && this.socket.readyState !== 2 && this.socket.readyState !== 3;
	}

	/**
	 * Sends a request, in its turn (slot), and waits for its answer; a closed
	 * connection, or no answer in time (the wait for its turn included),
	 * answers with an error.
	 */
	async call(method: string, params: Record<string, unknown>, id: string, timeoutMs = 10_000): Promise<ReplyFrame> {
		const deadline = Date.now() + timeoutMs;
		if (!this.open) return { error: { code: -32603, message: this.closedReason ?? "not connected" } };
		await this.slot();
		try {
			if (!this.open) return { error: { code: -32603, message: this.closedReason ?? "not connected" } };
			if (Date.now() >= deadline) return { error: { code: -32603, message: `no answer to ${method}` } };
			return await this.send(method, params, id, deadline - Date.now());
		} finally {
			this.inFlight -= 1;
			this.queued.shift()?.();
		}
	}

	/** Waits until fewer than MAX_IN_FLIGHT requests are out and SEND_INTERVAL_MS has passed since the last went, then takes the turn. */
	private async slot(): Promise<void> {
		while (this.inFlight >= MAX_IN_FLIGHT && this.open) await new Promise<void>((resolve) => this.queued.push(resolve));
		this.inFlight += 1;
		const now = Date.now();
		const at = Math.max(now, this.nextSendAt);
		this.nextSendAt = at + SEND_INTERVAL_MS;
		if (at > now) await new Promise((resolve) => setTimeout(resolve, at - now));
	}

	private send(method: string, params: Record<string, unknown>, id: string, timeoutMs: number): Promise<ReplyFrame> {
		return new Promise((resolve) => {
			const timer = setTimeout(() => {
				this.waiting.delete(id);
				resolve({ error: { code: -32603, message: `no answer to ${method}` } });
			}, timeoutMs);
			this.waiting.set(id, (frame) => {
				clearTimeout(timer);
				resolve(frame);
			});
			try {
				this.socket!.send(JSON.stringify({ id, method, params }));
			} catch {
				this.fail("send failed");
			}
		});
	}

	/** Resolves once every frame received so far has been handled. */
	settled(): Promise<void> {
		return this.chain;
	}

	close(reason = "nothing more to do"): void {
		this.fail("closed");
		if (this.closer) this.closer(1000, reason);
		else try { this.socket?.close(1000, reason); } catch { /* already closed */ }
	}

	private fail(reason: string): void {
		const first = this.closedReason === undefined;
		if (first) this.closedReason = reason;
		for (const [id, waiter] of this.waiting) {
			this.waiting.delete(id);
			waiter({ error: { code: -32603, message: reason } });
		}
		// Those waiting for their turn find the connection closed.
		for (const wake of this.queued.splice(0)) wake();
		// Last, so that whatever onClose does, every request has its answer.
		if (first && this.given) this.onClose(this);
	}
}
