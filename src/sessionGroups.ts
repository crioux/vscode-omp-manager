import * as crypto from "node:crypto";
import * as vscode from "vscode";

/**
 * Session groups: named, coloured buckets that hold sessions whether they are open or not,
 * in a manual order the user arranges. Persisted per workspace so a restart reopens the
 * sessions in the same order. Each grouped session is also remembered across workspaces, so
 * it rejoins its group when VS Code gives the workspace new storage (an untitled workspace
 * saved to a file) or another window resumes it.
 */
export interface SessionGroup {
	id: string;
	name: string;
	/** Theme colour id from {@link GROUP_COLORS}, shared by the sidebar and the terminal tab; none means uncoloured. */
	color?: string;
}

interface StoredGroups {
	/** Manual order: the sidebar and the restore order follow it. */
	groups: SessionGroup[];
	/** Session id -> group id. */
	members: Record<string, string>;
	/** Session id -> theme colour id, overriding the group colour. */
	colors: Record<string, string>;
	/** Session id -> position inside its group; see {@link reorderInGroup}. */
	order: Record<string, number>;
}

export const GROUPS_KEY = "omp.sessionGroups";
/** Global state: the group each session was last in, from whichever workspace grouped it. */
export const REMEMBERED_KEY = "omp.sessionGroupsBySession";

interface RememberedSession {
	group: SessionGroup;
	order?: number;
	color?: string;
}
interface Remembered {
	sessions: Record<string, RememberedSession>;
	/** Group ids in the manual order the workspaces gave them. */
	groups: string[];
}

/**
 * Theme colour ids that also work as `TerminalOptions.color`, so a session's tab can carry
 * the same colour the sidebar shows. Webviews reach the values as `--vscode-<id>` variables.
 */
export const GROUP_COLORS: readonly string[] = [
	"terminal.ansiBlue",
	"terminal.ansiGreen",
	"terminal.ansiYellow",
	"terminal.ansiMagenta",
	"terminal.ansiCyan",
	"terminal.ansiRed",
	"terminal.ansiBrightBlue",
	"terminal.ansiBrightGreen",
	"terminal.ansiBrightYellow",
	"terminal.ansiBrightMagenta",
	"terminal.ansiBrightCyan",
	"terminal.ansiBrightRed",
];

/**
 * Colours a session can have: the ones with a square badge. The rest of the palette has no
 * square of its own, so a session colour chosen from it would not show.
 */
export const SESSION_COLORS: readonly string[] = [
	"terminal.ansiRed",
	"terminal.ansiGreen",
	"terminal.ansiYellow",
	"terminal.ansiBlue",
	"terminal.ansiMagenta",
];

/** A fresh empty state: instances must never share one, since every mutation writes into it. */
function emptyGroups(): StoredGroups {
	return { groups: [], members: {}, colors: {}, order: {} };
}

/** Palette colour id -> the word the pickers and menus show. */
export function colorLabel(id: string): string {
	const name = id.replace("terminal.ansi", "").replace(/([a-z])([A-Z])/g, "$1 $2");
	return name.charAt(0).toUpperCase() + name.slice(1).toLowerCase();
}

export class SessionGroups implements vscode.Disposable {
	private state: StoredGroups = emptyGroups();
	private loaded = false;
	/** Sessions this workspace had grouped when it last saved, so ungrouping one forgets it globally too. */
	private known = new Set<string>();
	private readonly changed = new vscode.EventEmitter<void>();
	readonly onDidChange = this.changed.event;

	constructor(private readonly ctx: vscode.ExtensionContext) {}

	private load(): StoredGroups {
		if (!this.loaded) {
			const stored = this.ctx.workspaceState.get<StoredGroups>(GROUPS_KEY);
			this.state = stored && Array.isArray(stored.groups)
				? { groups: stored.groups, members: stored.members ?? {}, colors: stored.colors ?? {}, order: stored.order ?? {} }
				: emptyGroups();
			this.known = new Set(Object.keys(this.state.members));
			this.loaded = true;
			// Groups made before sessions were remembered, or in another window since: record them now,
			// before VS Code can move this workspace to new storage.
			if (this.known.size) this.remember();
		}
		return this.state;
	}

	private remembered(): Remembered {
		const stored = this.ctx.globalState.get<Remembered>(REMEMBERED_KEY);
		return { sessions: { ...(stored?.sessions ?? {}) }, groups: [...(stored?.groups ?? [])] };
	}

	private save(): void {
		void this.ctx.workspaceState.update(GROUPS_KEY, this.state);
		this.remember();
		this.changed.fire();
	}

	/** Records every grouped session of this workspace globally, and forgets the ones it ungrouped. */
	private remember(): void {
		const state = this.state;
		const remembered = this.remembered();
		for (const id of this.known) if (!state.members[id]) delete remembered.sessions[id];
		for (const [id, groupId] of Object.entries(state.members)) {
			const group = state.groups.find((g) => g.id === groupId);
			if (!group) continue;
			const entry: RememberedSession = { group: { ...group } };
			if (state.order[id] !== undefined) entry.order = state.order[id];
			if (state.colors[id]) entry.color = state.colors[id];
			remembered.sessions[id] = entry;
		}
		this.known = new Set(Object.keys(state.members));
		// This workspace's groups take the places they already held, in this workspace's order;
		// groups new to the list go last, and groups no session remembers drop out.
		const mine = state.groups.map((g) => g.id);
		const placed = mine.filter((id) => remembered.groups.includes(id));
		let next = 0;
		const order = remembered.groups.map((id) => (mine.includes(id) ? placed[next++] : id));
		const used = new Set(Object.values(remembered.sessions).map((s) => s.group.id));
		remembered.groups = [...order, ...mine.filter((id) => !placed.includes(id))].filter((id) => used.has(id));
		void this.ctx.globalState.update(REMEMBERED_KEY, remembered);
	}

	/**
	 * Puts a session back in the group it had. `predecessors` are the sessions its conversation
	 * came from, nearest first: when omp moved it to a new file, the new id takes the old one's
	 * place in this workspace. Otherwise the group any workspace last recorded for it, or for a
	 * predecessor, is recreated here with its name, colour, and place among the groups. A session
	 * already in a group, or never grouped, stays as it is. Returns whether it joined one.
	 */
	rejoin(sessionId: string, predecessors: readonly string[] = []): boolean {
		const state = this.load();
		if (state.members[sessionId]) return false;
		const previous = predecessors.find((id) => state.members[id]);
		if (previous) {
			state.members[sessionId] = state.members[previous];
			if (state.order[previous] !== undefined) state.order[sessionId] = state.order[previous];
			if (state.colors[previous]) state.colors[sessionId] = state.colors[previous];
			delete state.members[previous];
			delete state.order[previous];
			delete state.colors[previous];
			this.save();
			return true;
		}
		const remembered = this.remembered();
		const entry = [sessionId, ...predecessors].map((id) => remembered.sessions[id]).find(Boolean);
		if (!entry) return false;
		const name = entry.group.name.toLowerCase();
		let group = state.groups.find((g) => g.id === entry.group.id) ?? state.groups.find((g) => g.name.toLowerCase() === name);
		if (!group) {
			group = { ...entry.group };
			// Keep the remembered order of the groups: land before the first one remembered after it.
			const rank = (id: string) => {
				const at = remembered.groups.indexOf(id);
				return at < 0 ? Number.MAX_SAFE_INTEGER : at;
			};
			const at = state.groups.findIndex((g) => rank(g.id) > rank(entry.group.id));
			state.groups.splice(at < 0 ? state.groups.length : at, 0, group);
		}
		state.members[sessionId] = group.id;
		if (entry.order !== undefined) state.order[sessionId] = entry.order;
		if (entry.color) state.colors[sessionId] = entry.color;
		this.save();
		return true;
	}

	/** Groups in the user's manual order. */
	groups(): readonly SessionGroup[] {
		return this.load().groups;
	}

	group(id: string | undefined): SessionGroup | undefined {
		return id ? this.load().groups.find((g) => g.id === id) : undefined;
	}

	groupOf(sessionId: string): SessionGroup | undefined {
		const state = this.load();
		return this.group(state.members[sessionId]);
	}

	/** The colour a session's tab shows: its own, else its group's, else none. */
	colorOf(sessionId: string): string | undefined {
		const state = this.load();
		return state.colors[sessionId] ?? this.group(state.members[sessionId])?.color;
	}

	/** Colour of the group when the session follows it, so callers can tell an override. */
	ownColor(sessionId: string): string | undefined {
		return this.load().colors[sessionId];
	}

	/** The next palette colour no group uses; once all are taken, the least recently added one folds over. */
	private nextColor(): string {
		const used = new Set(this.load().groups.map((g) => g.color));
		return GROUP_COLORS.find((c) => !used.has(c)) ?? GROUP_COLORS[this.load().groups.length % GROUP_COLORS.length];
	}

	/** Creates a group, or returns the existing one with that name. Empty names create nothing. */
	create(name: string): SessionGroup | undefined {
		const trimmed = name.trim();
		if (!trimmed) return undefined;
		const existing = this.load().groups.find((g) => g.name.toLowerCase() === trimmed.toLowerCase());
		if (existing) return existing;
		const group: SessionGroup = { id: crypto.randomUUID(), name: trimmed, color: this.nextColor() };
		this.load().groups.push(group);
		this.save();
		return group;
	}

	rename(id: string, name: string): boolean {
		const trimmed = name.trim();
		const group = this.group(id);
		if (!group || !trimmed) return false;
		group.name = trimmed;
		this.save();
		return true;
	}

	/** Moves a group to `index` in the manual order, clamped to the list. */
	moveGroup(id: string, index: number): void {
		const groups = this.load().groups;
		const from = groups.findIndex((g) => g.id === id);
		if (from < 0) return;
		const [group] = groups.splice(from, 1);
		groups.splice(Math.min(Math.max(index, 0), groups.length), 0, group);
		this.save();
	}

	/** Applies an explicit order, keeping any group the list omits at its current place. */
	reorder(ids: readonly string[]): void {
		const groups = this.load().groups;
		const byId = new Map(groups.map((g) => [g.id, g]));
		const ordered = ids.flatMap((id) => byId.get(id) ?? []);
		if (ordered.length !== groups.length) return;
		this.load().groups = ordered;
		this.save();
	}

	assign(sessionId: string, groupId: string): void {
		if (!this.group(groupId)) return;
		const state = this.load();
		const previous = state.members[sessionId];
		if (previous === groupId) return;
		state.members[sessionId] = groupId;
		delete state.colors[sessionId];
		state.order[sessionId] = this.nextOrder(state, groupId);
		this.save();
		if (previous) this.dropIfEmpty(previous);
	}

	/** Drops the session from its group; the group goes if that leaves it empty. */
	unassign(sessionId: string): void {
		const state = this.load();
		const groupId = state.members[sessionId];
		if (!groupId) return;
		delete state.members[sessionId];
		delete state.colors[sessionId];
		delete state.order[sessionId];
		this.save();
		this.dropIfEmpty(groupId);
	}

	/** Deletes a group, sending its sessions back to their default position. */
	remove(id: string): void {
		const state = this.load();
		state.groups = state.groups.filter((g) => g.id !== id);
		for (const [session, groupId] of Object.entries(state.members)) {
			if (groupId === id) {
				delete state.members[session];
				delete state.colors[session];
				delete state.order[session];
			}
		}
		this.save();
	}

	/** Sets the group colour; `undefined` clears it, so its sessions show none. */
	setGroupColor(id: string, color: string | undefined): void {
		const group = this.group(id);
		if (!group) return;
		if (color) group.color = color;
		else delete group.color;
		this.save();
	}

	/** Sets a session's own colour; `undefined` falls back to its group's. */
	setSessionColor(sessionId: string, color: string | undefined): void {
		const state = this.load();
		if (color) state.colors[sessionId] = color;
		else delete state.colors[sessionId];
		this.save();
	}

	/** Rank of the group a session belongs to; ungrouped sessions sort last. */
	rank(sessionId: string): number {
		const group = this.groupOf(sessionId);
		return group ? this.load().groups.indexOf(group) : Number.MAX_SAFE_INTEGER;
	}

	/** Sorts sessions into manual group order, then by their position inside the group. */
	order<T>(sessions: readonly T[], idOf: (session: T) => string | undefined): T[] {
		const state = this.load();
		if (!state.groups.length) return [...sessions];
		const key = (session: T): [number, number] => {
			const id = idOf(session);
			const group = id ? this.group(state.members[id]) : undefined;
			return group ? [state.groups.indexOf(group), state.order[id ?? ""] ?? Number.MAX_SAFE_INTEGER] : [Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER];
		};
		// Array.prototype.sort is stable, so ties keep the order they came in.
		return [...sessions].sort((a, b) => {
			const [ga, oa] = key(a);
			const [gb, ob] = key(b);
			return ga - gb || oa - ob;
		});
	}

	/** One past the last position used inside a group, so an assignment lands at the end. */
	private nextOrder(state: StoredGroups, groupId: string): number {
		let max = -1;
		for (const [session, group] of Object.entries(state.members)) {
			if (group !== groupId) continue;
			max = Math.max(max, state.order[session] ?? 0);
		}
		return max + 1;
	}

	/** Position of a session inside its group; sessions without one follow the ordered ones. */
	orderOf(sessionId: string): number {
		return this.load().order[sessionId] ?? Number.MAX_SAFE_INTEGER;
	}

	/**
	 * Applies a drag's order to a group's sessions. `ids` names the ones the sidebar showed,
	 * in their new order; a member it leaves out (another workspace, a superseded session, or
	 * over the row cap) keeps its place. An id that is not a member is stale, and nothing moves.
	 */
	reorderInGroup(groupId: string, ids: readonly string[]): void {
		const state = this.load();
		if (!state.groups.some((g) => g.id === groupId)) return;
		const members = Object.entries(state.members).filter(([, g]) => g === groupId).map(([id]) => id);
		const given = new Set(ids);
		if (!ids.length || given.size !== ids.length || !ids.every((id) => members.includes(id))) return;
		const current = members.sort((a, b) => (state.order[a] ?? Number.MAX_SAFE_INTEGER) - (state.order[b] ?? Number.MAX_SAFE_INTEGER));
		let next = 0;
		// The dragged rows land in the slots their members occupied; everyone else stays put.
		current.map((id) => (given.has(id) ? ids[next++] : id)).forEach((id, index) => (state.order[id] = index));
		this.save();
	}

	private dropIfEmpty(groupId: string): void {
		const state = this.load();
		if (Object.values(state.members).includes(groupId)) return;
		if (!state.groups.some((g) => g.id === groupId)) return;
		state.groups = state.groups.filter((g) => g.id !== groupId);
		this.save();
	}

	dispose(): void {
		this.changed.dispose();
	}
}
