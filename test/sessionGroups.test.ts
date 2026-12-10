import assert = require("node:assert/strict");
import { test } from "node:test";
import * as vscode from "vscode";
import { colorLabel, GROUP_COLORS, GROUPS_KEY, SessionGroups } from "../src/sessionGroups";

/** An in-memory memento, as workspaceState and globalState give it. */
function memento() {
	const store = new Map<string, unknown>();
	return {
		store,
		get: (key: string) => store.get(key),
		update: async (key: string, value: unknown) => {
			if (value === undefined) store.delete(key);
			else store.set(key, value);
		},
	};
}

/** A groups model over its own workspace state; workspaces given the same `global` share it, as windows do. */
function model(global = memento()) {
	const workspace = memento();
	const ctx = { workspaceState: workspace, globalState: global } as unknown as vscode.ExtensionContext;
	return { groups: new SessionGroups(ctx), store: workspace.store, global };
}

test("a workspace given new storage gets its groups back, in order, as its sessions resume", () => {
	const before = model();
	const a = before.groups.create("Alpha")!;
	const b = before.groups.create("Beta")!;
	for (const id of ["a1", "a2", "a3"]) before.groups.assign(id, a.id);
	before.groups.assign("b1", b.id);
	before.groups.reorderInGroup(a.id, ["a3", "a1", "a2"]);
	before.groups.setSessionColor("a1", "terminal.ansiRed");

	// The untitled workspace was saved to a file: same windows, empty workspace state.
	const after = model(before.global);
	// Sessions come back in any order; the groups still land in their old order.
	for (const id of ["b1", "a2", "a1", "a3"]) assert.equal(after.groups.rejoin(id), true, id);
	assert.deepEqual(after.groups.groups().map((g) => [g.name, g.color]), [["Alpha", a.color], ["Beta", b.color]]);
	assert.deepEqual(after.groups.order(["a1", "b1", "a2", "a3"], (id) => id), ["a3", "a1", "a2", "b1"]);
	assert.equal(after.groups.colorOf("a1"), "terminal.ansiRed", "its own colour too");
	assert.equal(after.groups.rejoin("never-grouped"), false);
});

test("groups saved before sessions were remembered are recorded on first read", () => {
	const old = model();
	old.groups.assign("s1", old.groups.create("Alpha")!.id);
	// As written by a version that kept no global record.
	old.global.store.clear();
	const ctx = { workspaceState: { get: (key: string) => old.store.get(key), update: async () => {} }, globalState: old.global } as unknown as vscode.ExtensionContext;
	assert.equal(new SessionGroups(ctx).groupOf("s1")?.name, "Alpha");
	const fresh = model(old.global);
	assert.equal(fresh.groups.rejoin("s1"), true);
	assert.equal(fresh.groups.groupOf("s1")?.name, "Alpha");
});

test("a session that was ungrouped does not rejoin, and a grouped one stays where it is", () => {
	const first = model();
	const a = first.groups.create("Alpha")!;
	first.groups.assign("s1", a.id);
	first.groups.assign("s2", a.id);
	first.groups.unassign("s1");
	const other = model(first.global);
	assert.equal(other.groups.rejoin("s1"), false, "ungrouping forgets it everywhere");
	other.groups.assign("s2", other.groups.create("Mine")!.id);
	assert.equal(other.groups.rejoin("s2"), false);
	assert.equal(other.groups.groupOf("s2")?.name, "Mine");
});

test("the file omp moved a conversation to takes the old session's place in its group", () => {
	const { groups } = model();
	const a = groups.create("Alpha")!;
	for (const id of ["s1", "old", "s3"]) groups.assign(id, a.id);
	groups.setSessionColor("old", "terminal.ansiBlue");
	assert.equal(groups.rejoin("new", ["old"]), true);
	assert.equal(groups.groupOf("old"), undefined, "the superseded file leaves the group");
	assert.deepEqual(groups.order(["s3", "new", "s1"], (id) => id), ["s1", "new", "s3"]);
	assert.equal(groups.colorOf("new"), "terminal.ansiBlue");
});

test("a new group takes the next unused colour and renamed groups keep theirs", () => {
	const { groups } = model();
	const a = groups.create("Frontend")!;
	const b = groups.create("Backend")!;
	assert.equal(a.color, GROUP_COLORS[0]);
	assert.equal(b.color, GROUP_COLORS[1]);
	groups.rename(a.id, "Web");
	assert.equal(groups.group(a.id)?.name, "Web");
	assert.equal(groups.group(a.id)?.color, GROUP_COLORS[0], "renaming keeps the colour");
	assert.equal(colorLabel("terminal.ansiBrightBlue"), "Bright blue");
});

test("an empty or duplicate name creates nothing new", () => {
	const { groups } = model();
	assert.equal(groups.create("  "), undefined);
	const a = groups.create("Ops")!;
	assert.equal(groups.create("ops")?.id, a.id, "names are case-insensitive");
	assert.equal(groups.groups().length, 1);
});

test("a session keeps its group whether it is open or closed, and its colour follows the group", () => {
	const { groups } = model();
	const a = groups.create("Frontend")!;
	groups.assign("session-1", a.id);
	assert.equal(groups.groupOf("session-1")?.id, a.id);
	assert.equal(groups.colorOf("session-1"), a.color, "no own colour means the group's");
	groups.setSessionColor("session-1", "terminal.ansiRed");
	assert.equal(groups.colorOf("session-1"), "terminal.ansiRed");
	groups.setSessionColor("session-1", undefined);
	assert.equal(groups.colorOf("session-1"), a.color);
});

test("the last session leaving a group deletes it", () => {
	const { groups } = model();
	const a = groups.create("Frontend")!;
	const b = groups.create("Backend")!;
	groups.assign("s1", a.id);
	groups.assign("s2", a.id);
	groups.unassign("s1");
	assert.equal(groups.groups().length, 2, "a group with one member stays");
	groups.unassign("s2");
	assert.deepEqual(groups.groups().map((g) => g.id), [b.id], "the empty group went");
});

test("moving a session to another group deletes the one it left empty", () => {
	const { groups } = model();
	const a = groups.create("Frontend")!;
	const b = groups.create("Backend")!;
	groups.assign("s1", a.id);
	groups.assign("s2", a.id);
	groups.assign("s1", b.id);
	assert.equal(groups.groups().length, 2, "the group still holds s2");
	assert.equal(groups.groupOf("s1")?.id, b.id);
	groups.assign("s2", b.id);
	assert.deepEqual(groups.groups().map((g) => g.id), [b.id], "the emptied group went");
});

test("clearing a group's colour leaves its sessions uncoloured, unless they have their own", () => {
	const { groups } = model();
	const a = groups.create("Frontend")!;
	assert.ok(a.color, "a new group gets a colour");
	groups.assign("s1", a.id);
	groups.assign("s2", a.id);
	groups.setSessionColor("s2", "terminal.ansiRed");
	groups.setGroupColor(a.id, undefined);
	assert.equal(groups.group(a.id)?.color, undefined);
	assert.equal(groups.colorOf("s1"), undefined);
	assert.equal(groups.colorOf("s2"), "terminal.ansiRed", "a session colour outlives the group's");
});

test("a group keeps the order its sessions were dragged into", () => {
	const { groups } = model();
	const a = groups.create("A")!;
	groups.assign("s1", a.id);
	groups.assign("s2", a.id);
	groups.assign("s3", a.id);
	assert.deepEqual(groups.order(["s3", "s1", "s2"], (id) => id), ["s1", "s2", "s3"], "assignment order");
	groups.reorderInGroup(a.id, ["s3", "s1", "s2"]);
	assert.deepEqual(groups.order(["s1", "s2", "s3"], (id) => id), ["s3", "s1", "s2"]);
	// The sidebar lists only the sessions it shows; a member it cannot see keeps its place.
	groups.reorderInGroup(a.id, ["s1", "s3"]);
	assert.deepEqual(groups.order(["s1", "s2", "s3"], (id) => id), ["s1", "s3", "s2"]);
	groups.reorderInGroup(a.id, ["s3", "gone"]);
	assert.deepEqual(groups.order(["s1", "s2", "s3"], (id) => id), ["s1", "s3", "s2"], "a stale list changes nothing");
});

test("deleting a group sends its sessions back to their default place", () => {
	const { groups } = model();
	const a = groups.create("Frontend")!;
	groups.assign("s1", a.id);
	groups.assign("s2", a.id);
	groups.setSessionColor("s1", "terminal.ansiRed");
	groups.remove(a.id);
	assert.equal(groups.groups().length, 0);
	assert.equal(groups.groupOf("s1"), undefined);
	assert.equal(groups.colorOf("s1"), undefined);
});

test("groups keep their manual order, and saved sessions come back in it", () => {
	const { groups } = model();
	const a = groups.create("A")!;
	const b = groups.create("B")!;
	const c = groups.create("C")!;
	groups.reorder([c.id, a.id, b.id]);
	assert.deepEqual(groups.groups().map((g) => g.name), ["C", "A", "B"]);
	groups.assign("s-a", a.id);
	groups.assign("s-b", b.id);
	const ordered = groups.order(["s-b", "loose", "s-a"], (id) => id);
	assert.deepEqual(ordered, ["s-a", "s-b", "loose"], "grouped sessions first, in group order; ungrouped last");
});

test("the model survives a restart", () => {
	const store = new Map<string, unknown>();
	const ctx = {
		globalState: { get: () => undefined, update: async () => {} },
		workspaceState: {
			get: (key: string) => store.get(key),
			update: async (key: string, value: unknown) => void store.set(key, value),
		},
	} as unknown as vscode.ExtensionContext;
	const first = new SessionGroups(ctx);
	const a = first.create("Frontend")!;
	first.assign("s1", a.id);
	first.setSessionColor("s1", "terminal.ansiCyan");
	// The write is fire-and-forget; read what the model persisted.
	const stored = store.get(GROUPS_KEY) as { groups: { name: string }[]; members: Record<string, string>; colors: Record<string, string> };
	assert.equal(stored.groups[0].name, "Frontend");
	const second = new SessionGroups(ctx);
	assert.equal(second.groupOf("s1")?.name, "Frontend");
	assert.equal(second.colorOf("s1"), "terminal.ansiCyan");
});
