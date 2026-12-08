import assert = require("node:assert/strict");
import { test } from "node:test";
import * as vscode from "vscode";
import { colorLabel, GROUP_COLORS, GROUPS_KEY, SessionGroups } from "../src/sessionGroups";

/** A groups model over an in-memory memento, as workspaceState gives it. */
function model() {
	const store = new Map<string, unknown>();
	const ctx = {
		workspaceState: {
			get: (key: string) => store.get(key),
			update: async (key: string, value: unknown) => {
				if (value === undefined) store.delete(key);
				else store.set(key, value);
			},
		},
	} as unknown as vscode.ExtensionContext;
	return { groups: new SessionGroups(ctx), store };
}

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
