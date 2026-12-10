import assert = require("node:assert/strict");
import { test } from "node:test";
import { setImmediate as immediate } from "node:timers/promises";
import * as vscode from "vscode";
import type { SessionIndex } from "../src/sessions";
import { SessionGroups } from "../src/sessionGroups";
import type { TerminalTracker } from "../src/tracker";
import type { UsageService } from "../src/usage";
import { OmpViewProvider } from "../src/views";

test("a reloaded webview gets the session list again even when no session changed", async () => {
	const session = { id: "s1", file: "/w/a.jsonl", cwd: "/w", title: "A", empty: false, created: 1, modified: 1 };
	const index = { ensure: async () => {}, list: () => [session], onDidChange: new vscode.EventEmitter<void>().event } as unknown as SessionIndex;
	const tracker = { openSessions: () => new Map(), onDidChange: new vscode.EventEmitter<void>().event } as unknown as TerminalTracker;
	const usage = { current: undefined, refresh: async () => {}, onDidChange: new vscode.EventEmitter<never>().event } as unknown as UsageService;
	const store = new Map<string, unknown>();
	const groups = new SessionGroups({
		globalState: { get: () => undefined, update: async () => {} },
		workspaceState: {
			get: (key: string) => store.get(key),
			update: async (key: string, value: unknown) => void (value === undefined ? store.delete(key) : store.set(key, value)),
		},
	} as unknown as vscode.ExtensionContext);
	const provider = new OmpViewProvider(index, tracker, usage, groups, () => {}, () => {}, () => {}, () => {});
	const posted: { type?: string }[] = [];
	let receive: ((m: unknown) => void) | undefined;
	let visibility: (() => void) | undefined;
	const view = {
		visible: true,
		webview: {
			options: {},
			html: "",
			postMessage: async (m: { type?: string }) => void posted.push(m),
			onDidReceiveMessage: (handler: (m: unknown) => void) => {
				receive = handler;
				return { dispose() {} };
			},
		},
		onDidChangeVisibility: (handler: () => void) => {
			visibility = handler;
			return { dispose() {} };
		},
		onDidDispose: () => ({ dispose() {} }),
	} as unknown as vscode.WebviewView;
	const sessions = () => posted.filter((m) => m.type === "sessions").length;
	try {
		provider.resolveWebviewView(view);
		receive?.({ type: "ready" });
		await immediate();
		assert.equal(sessions(), 1);
		// Switching sidebar views reloads the webview, which starts over at "Loading...".
		receive?.({ type: "ready" });
		await immediate();
		assert.equal(sessions(), 2, "the reloaded webview is posted the list again");
		visibility?.();
		await immediate();
		assert.equal(sessions(), 3, "revealing the view posts again");
	} finally {
		provider.dispose();
	}
});
