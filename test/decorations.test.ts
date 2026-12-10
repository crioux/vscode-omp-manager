import assert = require("node:assert/strict");
import { test } from "node:test";
import * as vscode from "vscode";
import { SESSION_BADGES, SessionDecorations } from "../src/decorations";
import { SESSION_COLORS, SessionGroups } from "../src/sessionGroups";
import type { TerminalTracker } from "../src/tracker";

function model(): SessionGroups {
	const store = new Map<string, unknown>();
	const ctx = {
		globalState: { get: () => undefined, update: async () => {} },
		workspaceState: {
			get: (key: string) => store.get(key),
			update: async (key: string, value: unknown) => void store.set(key, value),
		},
	} as unknown as vscode.ExtensionContext;
	return new SessionGroups(ctx);
}

/** A terminal tab's resource: `vscode-terminal:/<workspace id>/<instance id>`. */
const tab = (id = 1, scheme = "vscode-terminal") => ({ scheme, path: `/ws/${id}` }) as unknown as vscode.Uri;

/** A provider over a tracker that knows terminal 1 and reports one session id. */
function provider(groups: SessionGroups, opts: { session?: string; known?: number[] } = {}) {
	const known = opts.known ?? [1];
	const tracker = {
		terminalById: (id: number) => (known.includes(id) ? ({ name: "terminal-" + id }) : undefined),
		sessionIdOf: () => opts.session,
	} as unknown as TerminalTracker;
	return new SessionDecorations(tracker, groups);
}

test("a grouped session's tab text takes the group colour", () => {
	const groups = model();
	const group = groups.create("Frontend")!;
	groups.assign("s1", group.id);
	const decoration = provider(groups, { session: "s1" }).provideFileDecoration(tab());
	assert.ok(decoration);
	assert.equal(decoration.color?.id, group.color);
	assert.equal(decoration.badge, undefined, "no badge without a colour of the session's own");
});

test("a session colour shows as a square badge and leaves the tab text on the group colour", () => {
	const groups = model();
	const group = groups.create("Frontend")!;
	groups.assign("s1", group.id);
	const decorations = provider(groups, { session: "s1" });
	groups.setSessionColor("s1", "terminal.ansiRed");
	const own = decorations.provideFileDecoration(tab());
	assert.equal(own?.badge, "🟥");
	assert.equal(own?.color?.id, group.color, "the text keeps the group colour");
	groups.setSessionColor("s1", undefined);
	const back = decorations.provideFileDecoration(tab());
	assert.equal(back?.color?.id, group.color);
	assert.equal(back?.badge, undefined);
});

test("every session colour has a square badge, and no two share one", () => {
	const badges = SESSION_COLORS.map((color) => SESSION_BADGES[color]);
	assert.deepEqual(badges, ["🟥", "🟩", "🟨", "🟦", "🟪"]);
	assert.equal(new Set(badges).size, SESSION_COLORS.length);
});

test("a session outside a group shows only its badge", () => {
	const groups = model();
	groups.create("Frontend");
	groups.setSessionColor("s2", "terminal.ansiGreen");
	const own = provider(groups, { session: "s2" }).provideFileDecoration(tab());
	assert.equal(own?.badge, "🟩");
	assert.equal(own?.color, undefined, "no group colour means no text colour");
});

test("a session without a colour is left undecorated", () => {
	const groups = model();
	groups.create("Frontend");
	assert.equal(provider(groups, { session: "s1" }).provideFileDecoration(tab()), undefined);
});

test("a tab whose terminal is unknown is left undecorated", () => {
	const groups = model();
	const group = groups.create("Frontend")!;
	groups.assign("s1", group.id);
	assert.equal(provider(groups, { session: "s1" }).provideFileDecoration(tab(2)), undefined);
	assert.equal(provider(groups, { session: "s1" }).provideFileDecoration(tab(Number.NaN)), undefined);
});

test("resources that are not terminal tabs are ignored", () => {
	const groups = model();
	const group = groups.create("Frontend")!;
	groups.assign("s1", group.id);
	assert.equal(provider(groups, { session: "s1" }).provideFileDecoration(tab(1, "file")), undefined);
});
