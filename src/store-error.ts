/** Errors the store raises, mapped to protocol errors by the socket layer. */

/**
 * The `invalid_params` message of a new message with no text and no embeds
 * (§3.5.1). The socket layer answers it without counting a policy violation:
 * it used to be accepted with `{}`, and a person can send one by mistake.
 */
export const EMPTY_MESSAGE = "New message needs text or embeds";

export type ErrorCode =
  | "parse_error"
  | "invalid_request"
  | "unsupported"
  | "invalid_params"
  | "internal_error"
  | "denied"
  | "retry_after"
  | "too_large";

export class StoreError extends Error {
  readonly code: ErrorCode;
  /** Delay the socket layer reports as `data.retry_after`, in whole seconds. */
  readonly retryAfterMs?: number;
  /** Set on an answer that names a room or message as unknown (unknownRoom): shown in no frame. */
  readonly unknown?: true;
  /** Extra error `data` keys, such as `reason`, and `ext.limits` (limitData). */
  readonly data?: Record<string, unknown>;

  constructor(
    code: ErrorCode,
    message: string,
    options: { retryAfterMs?: number; data?: Record<string, unknown>; unknown?: true } = {},
  ) {
    super(message);
    this.name = "StoreError";
    this.code = code;
    this.retryAfterMs = options.retryAfterMs;
    this.data = options.data;
    if (options.unknown) this.unknown = true;
  }
}

/*
 * The answers to a room or message someone names that does not exist, or
 * is no longer kept: `invalid_params`, the same whether it is missing or
 * one they may not see (a private room they are not in; for a user the
 * lobby holds, any room outside it, ApronDemoServer.sees). Every path
 * builds them here, so each carries `unknown`, which the runtime reads and
 * no frame shows: none counts as a policy violation of a user the lobby
 * holds (recordViolation), whatever it says, so a client resuming the
 * rooms it knew isn't closed, and counting can't tell a hidden room from a
 * missing one.
 */

/** A `room_id` that names no room the user sees. */
export function unknownRoom(): StoreError {
  return new StoreError("invalid_params", "Unknown room", { unknown: true });
}

/** A `parent_room_id` that names no room the user sees. */
export function unknownParentRoom(): StoreError {
  return new StoreError("invalid_params", "Unknown parent_room_id", { unknown: true });
}

/**
 * A message that `field` (`message_id`, `reply_to`) names and the user
 * can't see, or that is no longer kept; `message` for one below the history
 * kept (SqliteStore.unknownMessage).
 */
export function unknownMessage(field: string, message = `${field} refers to a message that is unknown or no longer kept`): StoreError {
  return new StoreError("invalid_params", message, { unknown: true });
}

/**
 * What a `retry_after`'s limit holds back (extension `ext:limits`,
 * EXTENSIONS.md): `read`, the refused `history` or `room_list` only;
 * `write`, `message`, `reactions`, `room_join`, `room_leave` and
 * `room_set`; `upload`, the `message` and `command` requests that carry new
 * `upload` embeds. A refusal names a category only on a request its row
 * lists.
 */
export type LimitCategory = "read" | "write" | "upload";

/** Error `data` naming a limit's category, as `ext.limits`. */
export function limitData(category: LimitCategory): { ext: { limits: LimitCategory } } {
  return { ext: { limits: category } };
}
