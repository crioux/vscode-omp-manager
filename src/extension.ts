import * as path from "node:path";
import * as vscode from "vscode";
import { normPath } from "./config";
import { SESSION_BADGES, SessionDecorations } from "./decorations";
import { FocusRequestHandler } from "./focusRequests";
import { LaunchRequestHandler } from "./launchRequests";
import { leaseHeld } from "./lease";
import { colorLabel, GROUP_COLORS, SESSION_COLORS, SessionGroups } from "./sessionGroups";
import { SessionIndex, type SessionInfo } from "./sessions";
import { systemNotify } from "./systemNotify";
import { type StateChange, TerminalTracker } from "./tracker";
import { UsageService } from "./usage";
import { UsageMonitor } from "./usageMonitor";
import { OmpViewProvider, workspaceSessions } from "./views";

/** Names for the five session colours, matching their square badges. */
const SESSION_COLOR_LABEL: Record<string, string> = {
	"terminal.ansiRed": "Red",
	"terminal.ansiGreen": "Green",
	"terminal.ansiYellow": "Yellow",
	"terminal.ansiBlue": "Blue",
	"terminal.ansiMagenta": "Purple",
};

/** What `data-vscode-context` on a session row passes to its context menu commands. */
interface SessionContext {
	file?: unknown;
	id?: unknown;
	group?: unknown;
}

/** What a group header passes to its commands. */
interface GroupContext {
	group?: unknown;
	groupName?: unknown;
}

function sessionFileOf(arg: SessionContext | undefined): string | undefined {
	return typeof arg?.file === "string" ? arg.file : undefined;
}

function sessionIdOf(arg: SessionContext | undefined): string | undefined {
	return typeof arg?.id === "string" && arg.id ? arg.id : undefined;
}

function groupIdOf(arg: GroupContext | undefined): string | undefined {
	return typeof arg?.group === "string" && arg.group ? arg.group : undefined;
}

export async function activate(context: vscode.ExtensionContext): Promise<void> {
	const activatedAt = Date.now();
	const index = new SessionIndex();
	const usage = new UsageService();
	const groups = new SessionGroups(context);
	const tracker = new TerminalTracker(context, context.asAbsolutePath("out/hook/vscode-session-restore.js"), index, leaseHeld, groups);

	const newSession = async () => {
		const config = vscode.workspace.getConfiguration("omp");
		const mode = config.get<string>("newSessionCwd", "workspaceRoot");
		const folders = vscode.workspace.workspaceFolders ?? [];
		if (mode === "ask") {
			const picked = await vscode.window.showOpenDialog({
				canSelectFiles: false,
				canSelectFolders: true,
				defaultUri: folders[0]?.uri,
				openLabel: "Start omp here",
			});
			if (picked?.[0]) await tracker.open({ cwd: picked[0].fsPath });
			return;
		}
		const doc = vscode.window.activeTextEditor?.document;
		if (mode === "activeFileFolder" && doc?.uri.scheme === "file") {
			await tracker.open({ cwd: path.dirname(doc.uri.fsPath) });
			return;
		}
		if (folders.length <= 1) {
			await tracker.open({ cwd: folders[0]?.uri.fsPath });
			return;
		}
		const picked = await vscode.window.showWorkspaceFolderPick({ placeHolder: "Start omp in which folder?" });
		if (picked) await tracker.open({ cwd: picked.uri.fsPath });
	};

	const openIn = (location: "editor" | "panel") => (arg: SessionContext | undefined) => {
		const file = sessionFileOf(arg);
		if (file) return tracker.open({ sessionFile: file, cwd: index.find(file)?.cwd, location });
	};

	// A session that stops working in a terminal you are not looking at gets a notification.
	// `activeTerminal` outlives focus moving to a file, so a terminal tab must also be showing.
	// A panel terminal has no tab and counts as not looked at. A question also notifies from
	// idle: omp ends the turn before it opens a plan review.
	const notify = ({ sessionFile, terminal, previous, state, workedMs }: StateChange) => {
		if (previous === undefined || state === "working" || state === "subagents" || (state === "idle" && previous !== "working" && previous !== "subagents")) return;
		const config = vscode.workspace.getConfiguration("omp");
		if (state === "waiting" ? !config.get<boolean>("notify.onInput", true) : !config.get<boolean>("notify.onFinish", true)) return;
		// Questions always notify; a quick reply finishing does not.
		const minMs = Math.max(0, config.get<number>("notify.minWorkSeconds", 10)) * 1000;
		if (state === "idle" && workedMs !== undefined && workedMs < minMs) return;
		const focused = vscode.window.state.focused;
		const terminalTabShown = vscode.window.tabGroups.all.some((g) => g.activeTab?.input instanceof vscode.TabInputTerminal);
		if (focused && vscode.window.activeTerminal === terminal && terminalTabShown) return;

		const title = index.find(sessionFile)?.title ?? "omp session";
		const text = state === "waiting" ? `"${title}" needs input` : `"${title}" finished`;
		const showInVsCode = () =>
			void vscode.window.showInformationMessage(text, "Show").then((choice) => {
				if (choice) terminal.show();
			});
		const style = config.get<string>("notify.style", "vscode");
		// A system notification is for when VS Code is in the background; a focused window gets its own.
		if (style === "vscode" || focused) {
			showInVsCode();
			return;
		}
		if (style === "both") showInVsCode();
		void systemNotify(vscode.env.appName, state === "waiting" ? "omp needs input" : "omp finished", title).then((shown) => {
			if (!shown && style === "system") showInVsCode();
		});
	};

	// Cycles through waiting sessions in tab order, starting after the active terminal.
	const focusNextWaiting = () => {
		const open = [...tracker.openSessions().values()];
		const active = open.findIndex((s) => s.terminal === vscode.window.activeTerminal);
		const next = open.find((s, i) => i > active && s.state === "waiting") ?? open.find((s) => s.state === "waiting");
		if (next) next.terminal.show();
		else void vscode.window.showInformationMessage("No omp session needs input.");
	};

	const view = new OmpViewProvider(index, tracker, usage, groups, (cwd) => void (cwd ? tracker.open({ cwd }) : newSession()), (id) => void assignToGroup({ id }), (id) => void groupActions(id), (id) => void chooseSessionColor(id));

	/**
	 * The palette as quick pick items, preceded by a reset entry. The picked item comes back so
	 * the caller can tell "no colour" from a cancelled picker.
	 */
	const colorPick = async (
		placeHolder: string,
		current: string | undefined,
		reset: string,
		resetDescription?: string,
		palette: readonly string[] = GROUP_COLORS,
		label: (color: string) => string = (color) => "$(circle-filled) " + colorLabel(color),
	) => {
		const items: (vscode.QuickPickItem & { color?: string })[] = [{ label: reset, description: current ? resetDescription : "current" }];
		for (const color of palette) items.push({ label: label(color), description: color === current ? "current" : undefined, color });
		return vscode.window.showQuickPick(items, { placeHolder });
	};

	/** The session colour picker; the row's colour button and the context menu share it. */
	const chooseSessionColor = async (id: string | undefined) => {
		if (!id) return;
		const group = groups.groupOf(id);
		const picked = await colorPick(
			"Colour for this session's tab",
			groups.colorOf(id),
			"No colour",
			group ? "uses the group colour" : undefined,
			SESSION_COLORS,
			(color) => `${SESSION_BADGES[color]} ${SESSION_COLOR_LABEL[color] ?? colorLabel(color)}`,
		);
		if (picked) groups.setSessionColor(id, picked.color);
	};

	/** Rename, recolour, or delete a group; the header's actions button and the context menu share these. */
	const renameGroup = async (id: string | undefined) => {
		const group = id ? groups.group(id) : undefined;
		if (!group) return;
		const name = await vscode.window.showInputBox({ prompt: "Group name", value: group.name });
		if (name) groups.rename(group.id, name);
	};
	const colorGroup = async (id: string | undefined) => {
		const group = id ? groups.group(id) : undefined;
		if (!group) return;
		const picked = await colorPick(`Colour for "${group.name}"`, group.color, "No colour");
		if (picked) groups.setGroupColor(group.id, picked.color);
	};
	const deleteGroup = (id: string | undefined) => {
		// Deleting the group only ungroups its sessions; they keep their place in the tree.
		if (id) groups.remove(id);
	};
	/** The header's actions picker: one list instead of three context menu entries. */
	const groupActions = async (id: string) => {
		const picked = await vscode.window.showQuickPick(
			[
				{ label: "Rename Group...", id: "rename" },
				{ label: "Set Group Color...", id: "color" },
				{ label: "Delete Group", id: "delete" },
			],
			{ placeHolder: groups.group(id)?.name ?? "Group actions" },
		);
		if (!picked) return;
		if (picked.id === "rename") await renameGroup(id);
		else if (picked.id === "color") await colorGroup(id);
		else deleteGroup(id);
	};

	/** Asks for a session, then a group: an existing one, or a new one named now. */
	const assignToGroup = async (arg: SessionContext | undefined) => {
		const id = sessionIdOf(arg);
		if (!id) return;
		const known = groups.groups();
		const create = "$(add) New group…";
		const picked = await vscode.window.showQuickPick(
			[...known.map((g) => ({ label: g.name, description: groups.groupOf(id)?.id === g.id ? "current" : undefined, id: g.id })), { label: create, id: "" }],
			{ placeHolder: "Move this session to which group?" },
		);
		if (!picked) return;
		if (picked.id) {
			groups.assign(id, picked.id);
			return;
		}
		const name = await vscode.window.showInputBox({ prompt: "New group name", placeHolder: "e.g. Frontend" });
		const group = name ? groups.create(name) : undefined;
		if (group) groups.assign(id, group.id);
	};

	const decorations = new SessionDecorations(tracker, groups);

	context.subscriptions.push(
		index,
		usage,
		groups,
		tracker,
		view,
		new UsageMonitor(usage, context.globalState),
		vscode.window.registerFileDecorationProvider(decorations),
		decorations,
		// A colour, group membership, or name change re-colours the open tabs at once.
		groups.onDidChange(() => decorations.refresh()),
		tracker.onDidChangeState(notify),
		vscode.commands.registerCommand("omp.focusNextWaiting", focusNextWaiting),
		vscode.window.registerWebviewViewProvider("omp.main", view),
		vscode.commands.registerCommand("omp.newSession", newSession),
		// The same command with the colored π icon, for the editor tab bar.
		vscode.commands.registerCommand("omp.newSessionFromEditorTitle", newSession),
		vscode.commands.registerCommand("omp.refresh", () => {
			view.refreshSessions(true);
			return usage.refresh();
		}),
		vscode.commands.registerCommand("omp.resumeSession", async () => {
			const sortByCreated = vscode.workspace.getConfiguration("omp").get<string>("sessions.sortBy") === "created";
			// The picker opens at once and shows a busy bar until the first scan finishes.
			const picked = await vscode.window.showQuickPick<vscode.QuickPickItem & { session: SessionInfo }>(
				index.ensure().then(() =>
					workspaceSessions(index).map((s) => ({
						label: s.title,
						description: new Date(sortByCreated ? s.created : s.modified).toLocaleString(),
						detail: s.cwd,
						session: s,
					})),
				),
				{ placeHolder: "Resume an omp session", matchOnDetail: true },
			);
			if (picked) await tracker.open({ sessionFile: picked.session.file, cwd: picked.session.cwd });
		}),
		vscode.commands.registerCommand("omp.session.openInEditor", openIn("editor")),
		vscode.commands.registerCommand("omp.session.openInPanel", openIn("panel")),
		vscode.commands.registerCommand("omp.session.copyId", (arg?: SessionContext) => {
			if (typeof arg?.id === "string") return vscode.env.clipboard.writeText(arg.id);
		}),
		vscode.commands.registerCommand("omp.session.copyPath", (arg?: SessionContext) => {
			const file = sessionFileOf(arg);
			if (file) return vscode.env.clipboard.writeText(file);
		}),
		vscode.commands.registerCommand("omp.session.reveal", (arg?: SessionContext) => {
			const file = sessionFileOf(arg);
			if (file) return vscode.commands.executeCommand("revealFileInOS", vscode.Uri.file(file));
		}),
		vscode.commands.registerCommand("omp.group.assign", assignToGroup),
		vscode.commands.registerCommand("omp.group.removeSession", (arg?: SessionContext) => {
			const id = sessionIdOf(arg);
			if (id) groups.unassign(id);
		}),
		vscode.commands.registerCommand("omp.session.color", (arg?: SessionContext) => chooseSessionColor(sessionIdOf(arg))),
		vscode.commands.registerCommand("omp.group.rename", (arg?: GroupContext) => renameGroup(groupIdOf(arg))),
		vscode.commands.registerCommand("omp.group.color", (arg?: GroupContext) => colorGroup(groupIdOf(arg))),
		vscode.commands.registerCommand("omp.group.delete", (arg?: GroupContext) => deleteGroup(groupIdOf(arg))),
		vscode.commands.registerCommand("omp.group.actions", (arg?: GroupContext) => {
			const id = groupIdOf(arg);
			if (id) return groupActions(id);
		}),
		vscode.commands.registerCommand("omp.session.delete", async (arg?: SessionContext) => {
			const file = sessionFileOf(arg);
			if (!file) return;
			if (tracker.openSessions().has(normPath(file))) {
				void vscode.window.showWarningMessage("Close this session's terminal before deleting it.");
				return;
			}
			const info = index.find(file);
			if (info && (await leaseHeld([info.id]))) {
				void vscode.window.showWarningMessage("An omp in another window or terminal is running this session. Close it before deleting the session.");
				return;
			}
			const title = info?.title ?? file;
			const ok = await vscode.window.showWarningMessage(
				`Delete "${title}"?`,
				{ modal: true, detail: "The session file and its subagent transcripts move to the trash." },
				"Delete",
			);
			if (ok !== "Delete") return;
			// Subagent transcripts live in a sibling directory named like the file without `.jsonl`.
			const dir = file.replace(/\.jsonl$/, "");
			if (info) groups.unassign(info.id);
			for (const target of [file, dir]) {
				try {
					await vscode.workspace.fs.delete(vscode.Uri.file(target), { recursive: true, useTrash: true });
				} catch (err) {
					if (!(err instanceof vscode.FileSystemError && err.code === "FileNotFound")) throw err;
				}
			}
		}),
	);

	await tracker.start();

	// Remote windows (SSH, WSL, containers) neither announce a handler nor take launch or focus requests.
	if (vscode.env.remoteName === undefined) {
		// Focus requests first: the handler file that announces them is written by the launch handler.
		const focusRequests = new FocusRequestHandler(tracker);
		context.subscriptions.push(focusRequests);
		focusRequests.start();
		const launchRequests = new LaunchRequestHandler(tracker, context.extension, activatedAt);
		context.subscriptions.push(launchRequests);
		await launchRequests.start();
	}

	if (vscode.workspace.getConfiguration("omp").get<boolean>("focusOnStartup", true)) {
		void vscode.commands.executeCommand("workbench.view.extension.omp");
	}
}
