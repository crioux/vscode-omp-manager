import assert = require("node:assert/strict");
import { spawn } from "node:child_process";
import { once } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, test } from "node:test";
import * as vscode from "vscode";
import { anyHeld, leaseHeld } from "../src/lease";
import type { SessionIndex, SessionInfo } from "../src/sessions";
import { SessionGroups } from "../src/sessionGroups";
import { type LaunchOptions, orphanedOmp, TerminalTracker } from "../src/tracker";

/** State and controls the VS Code stub in `setup.ts` exposes. */
interface StubTesting {
	values: Map<string, unknown>;
	updates: { key: string; value: unknown; target: number | undefined }[];
	commands: string[];
	tabGroups: { all: Array<{ viewColumn: number }>; activeTabGroup: { viewColumn: number } };
	terminals: unknown[];
	created: unknown[];
	configurationChanged: (section: string) => void;
	failUpdates: (err: Error | undefined) => void;
	reset: () => void;
}
const stubModule = vscode as unknown as { __testing: StubTesting };
const testing = stubModule.__testing;
const workspace = vscode.workspace as unknown as { workspaceFile?: unknown; workspaceFolders?: unknown[] };
const stubWindow = vscode.window as unknown as { activeTerminal?: vscode.Terminal };
const TITLE_KEY = "terminal.integrated.tabs.title";
const SAVED_TITLE_KEY = "omp.terminalSessionTitle.previousWorkspaceTitle";
const SAVED_DESCRIPTION_KEY = "omp.terminalTabDescription.previousWorkspaceDescription";
const DESCRIPTION_KEY = "terminal.integrated.tabs.description";
const SEQUENCE = "${sequence}";
const PROCESS_TITLE = "${process}${separator}${sequence}";

/**
 * A tracker over a memento that records its writes, and its private title sync.
 * Unless `workspace` is false, it runs with a folder open, since an empty window skips the template.
 */
function titleTracker(opts: { workspace?: boolean } = {}) {
	if (opts.workspace !== false) workspace.workspaceFolders = [{ uri: vscode.Uri.file(path.join("/work")), name: "work", index: 0 }];
	const memento = new Map<string, unknown>();
	const mementoUpdates: { key: string; value: unknown }[] = [];
	const ctx = {
		workspaceState: {
			get: (key: string) => memento.get(key),
			update: async (key: string, value: unknown) => {
				mementoUpdates.push({ key, value });
				if (value === undefined) memento.delete(key);
				else memento.set(key, value);
			},
		},
		asAbsolutePath: (p: string) => path.join("/ext", ...p.split("/")),
	} as unknown as vscode.ExtensionContext;
	const t = new TerminalTracker(ctx, "hook.ts", index);
	const sync = () => (t as unknown as { syncTemplates(): Promise<void> }).syncTemplates();
	return { t, ctx, memento, mementoUpdates, sync };
}

const OLD = "C:\\s\\old.jsonl";
const NEW = "C:\\s\\new.jsonl";
const session = (file: string, id: string) => ({ file, id }) as SessionInfo;
// `old.jsonl` went on in `new.jsonl`, which `--resume old.jsonl` opens on omp 18.13.2+.
const index = {
	find: (file: string) => (file === OLD ? session(OLD, "old-id") : file === NEW ? session(NEW, "new-id") : undefined),
	continuations: (file: string) => (file === OLD ? [session(NEW, "new-id")] : []),
	predecessors: (file: string) => (file === NEW ? ["old-id"] : []),
} as unknown as SessionIndex;

const prompts: unknown[][] = [];
let answer: string | undefined;
Object.assign(vscode.window, {
	showWarningMessage: async (...args: unknown[]) => {
		prompts.push(args);
		return answer;
	},
});
afterEach(() => {
	prompts.length = 0;
	answer = undefined;
	testing.reset();
});

/** A tracker whose lease check is `isLeased` and whose launches are recorded instead of run. */
function tracker(isLeased: (ids: readonly string[]) => Promise<boolean>) {
	const asked: (readonly string[])[] = [];
	const launched: LaunchOptions[] = [];
	const ctx = { workspaceState: { get: () => undefined, update: async () => {} } } as unknown as vscode.ExtensionContext;
	const t = new TerminalTracker(ctx, "hook.ts", index, (ids) => {
		asked.push(ids);
		return isLeased(ids);
	});
	Object.assign(t, { launch: (opts: LaunchOptions) => launched.push(opts) });
	return { t, asked, launched };
}

test("resuming a session another omp holds asks first, and Cancel launches nothing", async () => {
	const { t, asked, launched } = tracker(async () => true);
	await t.open({ sessionFile: OLD, cwd: "C:\\work" });
	assert.deepEqual(asked, [["old-id", "new-id"]], "asks about the file and the copies it went on in");
	assert.equal(prompts.length, 1);
	assert.equal(prompts[0][0], "This session is open in another omp process.");
	const options = prompts[0][1];
	assert.ok(options && typeof options === "object" && "modal" in options && options.modal === true, "modal");
	assert.deepEqual(prompts[0].slice(2), ["Open a fork"], "Cancel is the modal's own close button");
	assert.deepEqual(launched, []);
});

test("Open a fork resumes a held session as before", async () => {
	const { t, launched } = tracker(async () => true);
	answer = "Open a fork";
	await t.open({ sessionFile: NEW, cwd: "C:\\work", location: "panel" });
	assert.deepEqual(launched, [{ sessionFile: NEW, cwd: "C:\\work", location: "panel" }]);
});

test("a session no other omp holds, or whose lease check failed, resumes without a prompt", async () => {
	const { t, launched } = tracker(async () => false);
	await t.open({ sessionFile: OLD });
	assert.equal(prompts.length, 0);
	assert.deepEqual(launched, [{ sessionFile: OLD }]);
});

test("a session missing from the index and a new session launch without a lease check", async () => {
	const { t, asked, launched } = tracker(async () => true);
	await t.open({ sessionFile: "C:\\s\\unlisted.jsonl" });
	await t.open({ cwd: "C:\\work" });
	assert.deepEqual(asked, []);
	assert.equal(prompts.length, 0);
	assert.equal(launched.length, 2);
});

test("a second click during the lease check launches once", async () => {
	// lib is ES2022, which has no Promise.withResolvers.
	let release!: (held: boolean) => void;
	const lease = new Promise<boolean>((resolve) => (release = resolve));
	const { t, launched } = tracker(() => lease);
	const first = t.open({ sessionFile: OLD });
	await t.open({ sessionFile: OLD });
	release(false);
	await first;
	assert.equal(launched.length, 1);
});

test("anyHeld reads omp 18.16.0 lease output and rejects anything else", () => {
	const out = '{"held":["01a1a08a-9539-7185-8d1d-27be486a41d9"],"unknown":[]}\n';
	assert.equal(anyHeld(out, ["other", "01a1a08a-9539-7185-8d1d-27be486a41d9"]), true);
	assert.equal(anyHeld(out, ["other"]), false);
	assert.equal(anyHeld('{"held":[],"unknown":[]}', ["other"]), false);
	assert.throws(() => anyHeld("error: Unknown action lease", ["x"]), "an omp without the lease action");
	assert.throws(() => anyHeld("{}", ["x"]));
});

test("leaseHeld answers false when omp cannot run", async () => {
	const pathVar = process.env.PATH;
	process.env.PATH = "";
	try {
		assert.equal(await leaseHeld(["x"]), false);
	} finally {
		process.env.PATH = pathVar;
	}
});

test("terminalOf finds an open omp terminal by the session id or the omp pid its hook reported", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-tracker-"));
	try {
		const ctx = { workspaceState: { get: () => [], update: async () => {} } } as unknown as vscode.ExtensionContext;
		const t = new TerminalTracker(ctx, "hook.ts", index);
		const inner = t as unknown as { track(terminal: vscode.Terminal, key: string, cwd: string): unknown; applyMapFile(file: string): void };
		const [a, b, unreported] = ["a", "b", "unreported"].map((name) => ({ name }) as vscode.Terminal);
		for (const [key, terminal] of [["key-a", a], ["key-b", b], ["key-u", unreported]] as const) inner.track(terminal, key, "C:\\work");
		// What the hook writes. A record whose pid is not alive counts as stale, so a is this process.
		const report = (key: string, fields: Record<string, unknown>) => {
			const file = path.join(dir, `${key}.json`);
			fs.writeFileSync(file, JSON.stringify({ sessionFile: OLD, cwd: "C:\\work", state: "idle", ...fields }));
			inner.applyMapFile(file);
		};
		report("key-a", { pid: process.pid, sessionId: "id-a" });
		report("key-b", { sessionId: "id-b" });

		assert.equal(t.terminalOf("id-a", 1), a, "by session id");
		assert.equal(t.terminalOf("other", process.pid), a, "by omp pid");
		assert.equal(t.terminalOf("id-b", 1), b, "a record without a pid still names its session");
		assert.equal(t.terminalOf("other", 1), undefined, "neither");

		// The session in a terminal changes: /new, /resume, a fork. The record keeps its key and gets a new file.
		report("key-a", { pid: process.pid, sessionId: "id-a2", sessionFile: NEW });
		assert.equal(t.terminalOf("id-a", 1), undefined, "the old session is gone from it");
		assert.equal(t.terminalOf("id-a2", 1), a);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("orphanedOmp finds sessions whose window stopped beating, not fresh, hand-started, or dead ones", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-orphans-"));
	const now = Date.now();
	const record = (key: string, pid: number) => fs.writeFileSync(path.join(dir, `${key}.json`), JSON.stringify({ pid, sessionFile: OLD }));
	const alive = (key: string, mtimeMs: number) => {
		const file = path.join(dir, `${key}.alive`);
		fs.writeFileSync(file, "");
		fs.utimesSync(file, mtimeMs / 1000, mtimeMs / 1000);
	};
	try {
		record("fresh", process.pid);
		alive("fresh", now - 1000);
		record("stale", process.pid);
		alive("stale", now - 60_000);
		record("no-heartbeat", process.pid);
		record("dead", 4_000_000);
		alive("dead", now - 60_000);
		record("pid-123", process.pid);
		alive("pid-123", now - 60_000);
		assert.deepEqual(
			orphanedOmp(dir, now).map((o) => o.key),
			["stale"],
		);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("restore launches a free session and leaves a held one for the next start", async () => {
	const { t, asked, launched } = tracker(async () => true);
	const inner = t as unknown as {
		restore(sessions: { sessionFile: string; cwd?: string }[]): Promise<void>;
		held: unknown[];
	};
	await inner.restore([{ sessionFile: OLD, cwd: "C:\\work" }]);
	assert.deepEqual(asked, [["old-id", "new-id"]], "asks about the file and the copies it went on in");
	assert.deepEqual(launched, [], "no second omp on a conversation another one runs");
	assert.deepEqual(inner.held, [{ sessionFile: OLD, cwd: "C:\\work" }], "kept for a retry and the next start");

	const free = tracker(async () => false);
	Object.assign(free.t, { launch: async (opts: LaunchOptions) => (free.launched.push(opts), { processId: Promise.resolve(1) }) });
	await (free.t as unknown as { restore(sessions: { sessionFile: string; cwd?: string }[]): Promise<void> }).restore([{ sessionFile: OLD, cwd: "C:\\work" }]);
	assert.deepEqual(free.launched, [{ cwd: "C:\\work", sessionFile: OLD }]);
});

test("an omp whose window died after this one started is ended, and the session it held is restored", { skip: process.platform === "win32" }, async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-reap-"));
	// Stands in for omp blocked writing to a pty nobody reads: it ignores SIGTERM. Its command line
	// names the hook, which is how the reaper tells it from a process that reused the pid.
	const child = spawn(
		process.execPath,
		["-e", "process.on('SIGTERM', () => {}); process.stdout.write('ready'); setInterval(() => {}, 1000)", "vscode-session-restore.js"],
		{ stdio: ["ignore", "pipe", "ignore"] },
	);
	try {
		testing.values.set("omp.agentDir", dir);
		const mapDir = path.join(dir, "vscode-terminals");
		fs.mkdirSync(mapDir, { recursive: true });
		// Its SIGTERM handler is in place once it says so.
		await once(child.stdout, "data");
		fs.writeFileSync(path.join(mapDir, "dead-window.json"), JSON.stringify({ pid: child.pid, sessionFile: OLD, sessionId: "old-id" }));
		const aliveFile = path.join(mapDir, "dead-window.alive");
		fs.writeFileSync(aliveFile, "");
		const stale = (Date.now() - 60_000) / 1000;
		fs.utimesSync(aliveFile, stale, stale);

		const { t, launched } = tracker(async () => child.exitCode === null && child.signalCode === null);
		Object.assign(t, { launch: async (opts: LaunchOptions) => (launched.push(opts), { processId: Promise.resolve(1) }) });
		const inner = t as unknown as { held: unknown[]; reapAndRestore(): Promise<void> };
		inner.held = [{ sessionFile: OLD, cwd: "C:\\work" }];
		await inner.reapAndRestore();
		assert.notEqual(child.signalCode, null, "SIGKILL ends an omp that ignores SIGTERM");
		assert.equal(fs.existsSync(path.join(mapDir, "dead-window.json")), false, "its record is gone");
		assert.deepEqual(launched, [{ cwd: "C:\\work", sessionFile: OLD }], "the freed session is resumed, not forked");
		assert.deepEqual(inner.held, []);
	} finally {
		child.kill("SIGKILL");
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("a terminal re-adopted in a workspace with fresh storage rejoins its group, and a moved conversation keeps it", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-rejoin-"));
	const memento = () => {
		const store = new Map<string, unknown>();
		return { get: (key: string) => store.get(key), update: async (key: string, value: unknown) => void store.set(key, value) };
	};
	const globalState = memento();
	try {
		// The untitled workspace grouped the session; saving it to a file gave the window new workspace state.
		const before = new SessionGroups({ workspaceState: memento(), globalState } as unknown as vscode.ExtensionContext);
		before.assign("old-id", before.create("Agents")!.id);
		const ctx = { workspaceState: memento(), globalState } as unknown as vscode.ExtensionContext;
		const groups = new SessionGroups(ctx);
		const t = new TerminalTracker(ctx, "hook.ts", index, async () => false, groups);
		const inner = t as unknown as { track(terminal: vscode.Terminal, key: string, cwd: string): unknown; applyMapFile(file: string): void };
		inner.track({ name: "a" } as vscode.Terminal, "key-a", "");
		const report = (sessionFile: string) => {
			const file = path.join(dir, "key-a.json");
			fs.writeFileSync(file, JSON.stringify({ sessionFile, cwd: "C:\\work", state: "idle" }));
			inner.applyMapFile(file);
		};
		report(OLD);
		assert.equal(groups.groupOf("old-id")?.name, "Agents", "back in its group");
		// omp moved the conversation to new.jsonl, which continues old-id.
		report(NEW);
		assert.equal(groups.groupOf("new-id")?.name, "Agents");
		assert.equal(groups.groupOf("old-id"), undefined);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("terminal title sync writes nothing while the setting is off", async () => {
	testing.values.set(TITLE_KEY, PROCESS_TITLE);
	const { sync, memento, mementoUpdates } = titleTracker();
	await sync();
	assert.deepEqual(testing.updates, [], "no configuration write");
	assert.deepEqual(mementoUpdates, [], "no ownership record");
	assert.equal(memento.size, 0);
	assert.equal(testing.values.get(TITLE_KEY), PROCESS_TITLE);
});

test("enabling sets the title template and disabling restores the workspace value it replaced", async () => {
	testing.values.set(TITLE_KEY, PROCESS_TITLE);
	testing.values.set("omp.terminalSessionTitle", true);
	const { sync, memento } = titleTracker();
	await sync();
	assert.deepEqual(memento.get(SAVED_TITLE_KEY), { value: PROCESS_TITLE }, "the replaced value is saved first");
	assert.deepEqual(testing.updates, [{ key: TITLE_KEY, value: SEQUENCE, target: vscode.ConfigurationTarget.Workspace }]);
	assert.equal(testing.values.get(TITLE_KEY), SEQUENCE, "the workspace now holds omp's template");

	await sync();
	assert.deepEqual(memento.get(SAVED_TITLE_KEY), { value: PROCESS_TITLE }, "a second sync keeps the original");
	assert.equal(testing.updates.length, 1, "and writes nothing");

	testing.values.set("omp.terminalSessionTitle", false);
	await sync();
	assert.deepEqual(testing.updates.at(-1), { key: TITLE_KEY, value: PROCESS_TITLE, target: vscode.ConfigurationTarget.Workspace });
	assert.equal(testing.values.get(TITLE_KEY), PROCESS_TITLE);
	assert.equal(memento.has(SAVED_TITLE_KEY), false, "ownership is dropped once restored");
});

test("enabling without a workspace override removes the override again instead of pinning the default", async () => {
	testing.values.set("omp.terminalSessionTitle", true);
	const { sync, memento } = titleTracker();
	await sync();
	assert.deepEqual(memento.get(SAVED_TITLE_KEY), { value: null });
	assert.equal(testing.values.get(TITLE_KEY), SEQUENCE);

	testing.values.set("omp.terminalSessionTitle", false);
	await sync();
	assert.equal(testing.updates.at(-1)?.value, undefined, "the workspace override is removed");
	assert.equal(testing.values.has(TITLE_KEY), false, "not materialized as ${process}");
	assert.equal(memento.has(SAVED_TITLE_KEY), false);
});

test("a title template the user set is neither claimed nor restored", async () => {
	testing.values.set(TITLE_KEY, SEQUENCE);
	testing.values.set("omp.terminalSessionTitle", true);
	const { sync, memento, mementoUpdates } = titleTracker();
	await sync();
	assert.deepEqual(testing.updates, [], "nothing to write");
	assert.deepEqual(mementoUpdates, [], "no ownership of a setting the user wrote");

	testing.values.set("omp.terminalSessionTitle", false);
	await sync();
	assert.equal(testing.values.get(TITLE_KEY), SEQUENCE);
	assert.deepEqual(testing.updates, []);
	assert.equal(memento.size, 0);
});

test("disabling leaves a workspace value the user picked over omp's template", async () => {
	testing.values.set(TITLE_KEY, PROCESS_TITLE);
	testing.values.set("omp.terminalSessionTitle", true);
	const { sync, memento } = titleTracker();
	await sync();
	// The user replaces the template while the setting is still on.
	testing.values.set(TITLE_KEY, "${process}");
	testing.values.set("omp.terminalSessionTitle", false);
	await sync();
	assert.equal(testing.values.get(TITLE_KEY), "${process}");
	assert.equal(testing.updates.length, 1, "the enable write only; nothing restored over it");
	assert.equal(memento.has(SAVED_TITLE_KEY), false, "ownership is dropped");
});

test("an empty window changes no configuration, global included", async () => {
	testing.values.set("omp.terminalSessionTitle", true);
	const { sync, memento } = titleTracker({ workspace: false });
	await sync();
	assert.deepEqual(testing.updates, [], "no workspace and no fallback to the global target");
	assert.equal(memento.size, 0);
});

test("a rejected first enable leaves no ownership record and does not fail activation", async () => {
	testing.values.set(TITLE_KEY, PROCESS_TITLE);
	testing.values.set("omp.terminalSessionTitle", true);
	const { sync, memento } = titleTracker();
	testing.failUpdates(new Error("read-only"));
	await sync();
	assert.equal(memento.has(SAVED_TITLE_KEY), false, "the record went with the failed write");
	assert.equal(testing.values.get(TITLE_KEY), PROCESS_TITLE);
});

test("a rejected disable keeps the record, and a user template found later is left alone", async () => {
	testing.values.set(TITLE_KEY, PROCESS_TITLE);
	testing.values.set("omp.terminalSessionTitle", true);
	const { sync, memento } = titleTracker();
	await sync();
	testing.values.set("omp.terminalSessionTitle", false);
	testing.failUpdates(new Error("read-only"));
	await sync();
	assert.deepEqual(memento.get(SAVED_TITLE_KEY), { value: PROCESS_TITLE }, "kept for the next sync");
	assert.equal(testing.values.get(TITLE_KEY), SEQUENCE, "still omp's template");

	testing.failUpdates(undefined);
	testing.values.set(TITLE_KEY, "${process}");
	const writes = testing.updates.length;
	await sync();
	assert.equal(testing.updates.length, writes, "no restore over the replacement");
	assert.equal(testing.values.get(TITLE_KEY), "${process}");
	assert.equal(memento.has(SAVED_TITLE_KEY), false, "ownership is dropped");
});

test("an enabled session title gives a new terminal the OMP image and no fixed name", async () => {
	testing.values.set("omp.terminalSessionTitle", true);
	testing.values.set("omp.terminalTitleCollapse", "initials");
	const { t } = titleTracker();
	Object.assign(t, { watchForReport: () => {} });
	await t.launch({});
	const options = testing.terminals.at(-1) as { iconPath: vscode.Uri; name?: string; env?: Record<string, string> };
	assert.ok(options.iconPath instanceof vscode.Uri);
	assert.equal(options.iconPath.scheme, "file");
	assert.ok(options.iconPath.path.endsWith(path.join("media", "icon.png")), options.iconPath.path);
	assert.equal("name" in options, false, "no fixed name, so the tab follows omp's title");
	assert.equal(options.env?.OMP_VSCODE_BARE_TITLE, "1", "the hook shows the title without the brand prefix");
	assert.equal(options.env?.OMP_VSCODE_TITLE_COLLAPSE, "initials", "and abbreviates it while unfocused");
});




test("omp launches without OSC 8 hyperlinks unless the setting allows them", async () => {
	const { t } = titleTracker();
	Object.assign(t, { watchForReport: () => {} });
	await t.launch({});
	const env = () => (testing.terminals.at(-1) as { env: Record<string, string> }).env;
	assert.equal(env().PI_NO_HYPERLINKS, "1", "each linked redraw would leave VS Code's terminal a marker");

	testing.values.set("omp.terminalHyperlinks", true);
	await t.launch({});
	assert.equal(env().PI_NO_HYPERLINKS, undefined, "omp decides for itself");
});

test("the configured codicon stays while the setting is off", async () => {
	testing.values.set("omp.terminalIcon", "terminal");
	const { t } = titleTracker();
	Object.assign(t, { watchForReport: () => {} });
	await t.launch({});
	const options = testing.terminals.at(-1) as { iconPath: vscode.ThemeIcon; env?: Record<string, string> };
	assert.ok(options.iconPath instanceof vscode.ThemeIcon);
	assert.equal(options.iconPath.id, "terminal");
	assert.equal(options.env?.OMP_VSCODE_BARE_TITLE, undefined, "omp keeps its own title");
	assert.equal(options.env?.OMP_VSCODE_TITLE_COLLAPSE, undefined, "and its full title");
});

test("hiding the tab subtitle clears the workspace template and turning it back on restores it", async () => {
	const custom = "${task}${separator}${cwdFolder}";
	testing.values.set(DESCRIPTION_KEY, custom);
	testing.values.set("omp.terminalTabDescription", false);
	const { sync, memento } = titleTracker();
	await sync();
	assert.equal(testing.values.get(DESCRIPTION_KEY), "", "an empty template renders no subtitle");
	assert.deepEqual(memento.get(SAVED_DESCRIPTION_KEY), { value: custom }, "the replaced template is saved");

	testing.values.set("omp.terminalTabDescription", true);
	await sync();
	assert.equal(testing.values.get(DESCRIPTION_KEY), custom);
	assert.equal(memento.has(SAVED_DESCRIPTION_KEY), false);
});

test("the title template and the subtitle template are managed separately", async () => {
	const { sync, memento } = titleTracker();
	await sync();
	assert.deepEqual(testing.updates, [], "both defaults leave the workspace alone");
	assert.equal(memento.size, 0);

	testing.values.set("omp.terminalTabDescription", false);
	await sync();
	assert.deepEqual(testing.updates, [{ key: DESCRIPTION_KEY, value: "", target: vscode.ConfigurationTarget.Workspace }], "only the subtitle changes");
	assert.equal(memento.has(SAVED_TITLE_KEY), false, "no title ownership");
});

test("tells the hook which omp terminal has the keyboard", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-focus-"));
	try {
		testing.values.set("omp.agentDir", dir);
		const { t } = titleTracker();
		const inner = t as unknown as { noteFocused(terminal: vscode.Terminal | undefined): void };
		const file = path.join(dir, "vscode-terminals", "focused.json");
		const terminal = { creationOptions: { env: { OMP_VSCODE_TERMINAL: "key-a" } } } as unknown as vscode.Terminal;
		inner.noteFocused(terminal);
		assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { key: "key-a" });
		inner.noteFocused(undefined);
		assert.equal(fs.existsSync(file), false, "a shell terminal or no terminal clears it");
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("a new session gets its own locked editor group by default", async () => {
	const { t } = titleTracker();
	Object.assign(t, { watchForReport: () => {} });
	await t.launch({});
	assert.deepEqual(testing.commands, ["workbench.action.newGroupRight", "workbench.action.lockEditorGroup"]);
});

test("the last group mode reuses the group of the previous session", async () => {
	testing.values.set("omp.terminalTabGroup", "last");
	testing.tabGroups.activeTabGroup = { viewColumn: 5 };
	testing.tabGroups.all = [{ viewColumn: 5 }];
	const { t } = titleTracker();
	Object.assign(t, { watchForReport: () => {} });
	await t.launch({});
	assert.deepEqual(testing.commands, ["workbench.action.newGroupRight", "workbench.action.lockEditorGroup"], "the first session gets a new group");
	testing.commands.length = 0;
	await t.launch({});
	assert.deepEqual(testing.commands, ["workbench.action.lockEditorGroup"], "no second group is opened");
	const options = testing.terminals.at(-1) as { location: { viewColumn: number } };
	assert.equal(options.location.viewColumn, 5);
});

test("the last group mode opens a new locked group when the previous one is gone", async () => {
	testing.values.set("omp.terminalTabGroup", "last");
	testing.tabGroups.activeTabGroup = { viewColumn: 5 };
	const { t } = titleTracker();
	Object.assign(t, { watchForReport: () => {} });
	await t.launch({});
	testing.commands.length = 0;
	testing.tabGroups.all = [];
	await t.launch({});
	assert.deepEqual(testing.commands, ["workbench.action.newGroupRight", "workbench.action.lockEditorGroup"]);
});

test("the none group mode uses the active group unlocked", async () => {
	testing.values.set("omp.terminalTabGroup", "none");
	const { t } = titleTracker();
	Object.assign(t, { watchForReport: () => {} });
	await t.launch({});
	assert.deepEqual(testing.commands, ["workbench.action.unlockEditorGroup"]);
	const options = testing.terminals.at(-1) as { location: { viewColumn: number } };
	assert.equal(options.location.viewColumn, vscode.ViewColumn.Active);
});

test("the collapse mode reaches omp only when a shortening is chosen", async () => {
	testing.values.set("omp.terminalSessionTitle", true);
	const { t } = titleTracker();
	Object.assign(t, { watchForReport: () => {} });
	const envOf = () => (testing.terminals.at(-1) as { env?: Record<string, string> }).env?.OMP_VSCODE_TITLE_COLLAPSE;
	await t.launch({});
	assert.equal(envOf(), undefined, "none by default");
	testing.values.set("omp.terminalTitleCollapse", "ellipsis");
	await t.launch({});
	assert.equal(envOf(), "ellipsis");
});

test("a session moved to another editor group becomes the last one", async () => {
	testing.values.set("omp.terminalTabGroup", "last");
	testing.tabGroups.activeTabGroup = { viewColumn: 1 };
	testing.tabGroups.all = [{ viewColumn: 1 }];
	const { t } = titleTracker();
	Object.assign(t, { watchForReport: () => {} });
	await t.launch({});
	const terminal = testing.created.at(-1) as vscode.Terminal;

	// The user drags it to group 4, which then holds the keyboard.
	testing.tabGroups.activeTabGroup = { viewColumn: 4 };
	testing.tabGroups.all = [{ viewColumn: 1 }, { viewColumn: 4 }];
	stubWindow.activeTerminal = terminal;
	(t as unknown as { noteFocusedGroup(): void }).noteFocusedGroup();

	testing.commands.length = 0;
	await t.launch({});
	const options = testing.terminals.at(-1) as { location: { viewColumn: number } };
	assert.equal(options.location.viewColumn, 4, "the next session follows the moved one");
});

test("keeps a heartbeat for launched sessions and clears it on a clean shutdown", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-heartbeat-"));
	try {
		testing.values.set("omp.agentDir", dir);
		const { t } = titleTracker();
		const inner = t as unknown as {
			track(terminal: vscode.Terminal, key: string, cwd: string): unknown;
			beat(): void;
			dispose(): void;
		};
		const terminal = { creationOptions: { env: {} } } as unknown as vscode.Terminal;
		inner.track(terminal, "key-a", "");
		inner.beat();
		const file = path.join(dir, "vscode-terminals", "key-a.alive");
		assert.ok(fs.existsSync(file), "the hook sees a fresh heartbeat");

		inner.track(terminal, "pid-77", "");
		inner.beat();
		assert.equal(fs.existsSync(path.join(dir, "vscode-terminals", "pid-77.alive")), false, "a hand-started session is left alone");

		inner.dispose();
		assert.ok(fs.existsSync(file), "the stale heartbeat is what ends a session whose window never returns");
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("a configured agent directory is passed to omp so the hook writes where the extension looks", async () => {
	testing.values.set("omp.agentDir", path.join(os.tmpdir(), "omp-agent-dir"));
	const { t } = titleTracker();
	Object.assign(t, { watchForReport: () => {} });
	await t.launch({});
	const options = testing.terminals.at(-1) as { env?: Record<string, string> };
	assert.equal(options.env?.PI_CODING_AGENT_DIR, path.join(os.tmpdir(), "omp-agent-dir"));
});

test("sessions of one group share a locked editor group, and the group colour tints their tabs", async () => {
	const saved = new Map<string, unknown>();
	const ctx = {
		globalState: { get: () => undefined, update: async () => {} },
		workspaceState: {
			get: (key: string) => saved.get(key),
			update: async (key: string, value: unknown) => {
				if (value === undefined) saved.delete(key);
				else saved.set(key, value);
			},
		},
		asAbsolutePath: (p: string) => path.join("/ext", p),
	} as unknown as vscode.ExtensionContext;
	const groups = new SessionGroups(ctx);
	const group = groups.create("Frontend")!;
	groups.assign("old-id", group.id);
	groups.assign("new-id", group.id);

	testing.values.set("omp.terminalTabsPerGroup", true);
	const t = new TerminalTracker(ctx, "hook.ts", index, async () => false, groups);
	Object.assign(t, { watchForReport: () => {} });
	// The first launch opens its own locked group; VS Code then reports column 1 as the active one.
	await t.launch({ sessionFile: OLD });
	assert.deepEqual(testing.commands, ["workbench.action.newGroupRight", "workbench.action.lockEditorGroup"]);
	const color = (testing.terminals.at(-1) as { color?: vscode.ThemeColor }).color;
	assert.ok(color instanceof vscode.ThemeColor);
	assert.equal(color.id, group.color, "the tab takes the group colour");

	testing.commands.length = 0;
	testing.tabGroups.all = [{ viewColumn: 1 }];
	await t.launch({ sessionFile: NEW });
	assert.deepEqual(testing.commands, ["workbench.action.lockEditorGroup"], "the second session reuses the group");
	assert.equal((testing.terminals.at(-1) as { location: { viewColumn: number } }).location.viewColumn, 1, "the column the first session landed in");
});
