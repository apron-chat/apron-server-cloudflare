/**
 * The rooms newcomers see (`ACCESS=lobby`): guests and waiting accounts see
 * these and their threads, and no other room. `home` is the one they start
 * in, whose description their `server` frame has, and where a request
 * without `room_id` goes. Whether a room is in view is asked here, by the
 * runtime and the store alike, never by comparing with `home`: that is one
 * room of what may be several. `LOBBY_ROOM` names one today.
 */
export class LobbyRooms {
	readonly home: string;
	/** Every room, `home` first, each once. */
	readonly ids: readonly string[];

	constructor(home: string, others: readonly string[] = []) {
		this.home = home;
		this.ids = [...new Set([home, ...others])];
	}

	/** Whether `roomId` is one of the rooms, not a thread of one. */
	has(roomId: string | null | undefined): boolean {
		return typeof roomId === "string" && this.ids.includes(roomId);
	}

	/** Whether a room is one of the rooms, or a thread of one: all that newcomers see. */
	holds(room: { room_id: string; parent_room_id?: string | null }): boolean {
		return this.has(room.room_id) || this.has(room.parent_room_id);
	}
}
