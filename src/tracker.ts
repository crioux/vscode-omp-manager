import { execFileSync } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import * as vscode from "vscode";
import { agentDir, normPath, ompExecutable, terminalMapDir } from "./config";
import type { SessionGroups } from "./sessionGroups";
import { leaseHeld } from "./lease";
import type { SessionIndex } from "./sessions";

/** Env var the omp-side hook reads to tie a session to the terminal that runs it. */
export const TERMINAL_ENV = "OMP_VSCODE_TERMINAL";
/**
 * Env vars the omp-side hook reads: the tab carries the OMP icon, so it shows the bare
 * title, and abbreviates it while unfocused when asked. Must match the hook's constants.
 */
const BARE_TITLE_ENV = "OMP_VSCODE_BARE_TITLE";
const TITLE_COLLAPSE_ENV = "OMP_VSCODE_TITLE_COLLAPSE";
/** omp's own opt-out from OSC 8 hyperlinks; see `omp.terminalHyperlinks`. */
const NO_HYPERLINKS_ENV = "PI_NO_HYPERLINKS";
/** Which omp terminal has the keyboard, for collapsing the other tabs. Must match the hook. */
const FOCUS_FILE = "focused.json";
/**
 * Touched beside each session record while this window is alive. The hook exits when it goes
 * stale: a crashed window leaves its omp processes running under the pty host, and the next
 * window would fork their sessions instead of resuming them. Must match `ALIVE_SUFFIX` there.
 */
const ALIVE_SUFFIX = ".alive";
/** Well inside the hook's five-second patience, and cheap enough to run per open session. */
const HEARTBEAT_MS = 2000;
/**
 * A window that has not beaten for this long is gone. Must match the hook's `ALIVE_TIMEOUT_MS`:
 * the hook exits by itself only while its event loop can run, and a pty nobody reads can block it.
 */
const HEARTBEAT_TIMEOUT_MS = 10_000;
/**
 * The window looks for orphans this often, in heartbeats. A window that died just before this
 * one started still had a fresh heartbeat at startup; this catches it once that goes stale.
 */
const REAP_EVERY_BEATS = 5;
/** How long an orphan gets to exit on SIGTERM, then on SIGKILL. */
const REAP_TERM_MS = 2000;
const REAP_KILL_MS = 3000;
/** Commands that give a session its own editor group, or let the last one be shared. */
const NEW_GROUP = "workbench.action.newGroupRight";
const LOCK_GROUP = "workbench.action.lockEditorGroup";
const UNLOCK_GROUP = "workbench.action.unlockEditorGroup";

const STATE_KEY = "omp.openSessions";

/** A `terminal.integrated` template this extension owns while a setting asks for it. */
interface WorkspaceTemplate {
	/** Key under `terminal.integrated`. */
	key: string;
	/** The value written while the extension owns it. */
	owned: string;
	/** Memento key holding the workspace value it replaced; absent means there was none. */
	stateKey: string;
}

// omp sets the terminal title to `π > <session title>`; VS Code shows it only for this template.
const TITLE_TEMPLATE: WorkspaceTemplate = {
	key: "tabs.title",
	owned: "${sequence}",
	stateKey: "omp.terminalSessionTitle.previousWorkspaceTitle",
};
// A template that renders nothing hides the subtitle without guessing the user's own one.
const DESCRIPTION_TEMPLATE: WorkspaceTemplate = {
	key: "tabs.description",
	owned: "",
	stateKey: "omp.terminalTabDescription.previousWorkspaceDescription",
};
interface SavedTemplate {
	value: string | null;
}
// Window close can surface as a non-shutdown exit before the extension host stops.
// Removal waits this long so a closing window never forgets its sessions.
const CLOSE_GRACE_MS = 1500;
// Restore waits this long for each terminal's process before opening the next. A focused
// editor terminal spawns within a few hundred ms; one that does not should not hold up the rest.
const SPAWN_WAIT_MS = 2000;
// omp reports its session a second or two after it starts. Silence past this means
// the hook did not load, and restore cannot follow the terminal.
const REPORT_TIMEOUT_MS = 10_000;
// Map files written for omp started by hand in a shell terminal, not by this extension.
const ADOPTED_PREFIX = "pid-";

/** What the omp in a terminal is doing, as reported by the hook. */
export type SessionState = "idle" | "working" | "subagents" | "waiting";
/** Both kinds of a running turn, for timings and notifications. */
const busy = (state: SessionState | undefined): boolean => state === "working" || state === "subagents";
const STATES: readonly string[] = ["idle", "working", "subagents", "waiting"] satisfies SessionState[];

/** Written by the omp hook to `<agentDir>/vscode-terminals/<key>.json`. */
interface MapRecord {
	terminalId?: string;
	pid?: number;
	ppid?: number;
	sessionFile?: string;
	sessionId?: string;
	cwd?: string;
	state?: string;
	updatedAt?: number;
}

interface SavedSession {
	sessionFile: string;
	cwd: string;
}

interface Tracked {
	key: string;
	terminal: vscode.Terminal;
	cwd: string;
	sessionFile?: string;
	/** The session id and omp process id the hook last reported for this terminal. */
	sessionId?: string;
	pid?: number;
	state?: SessionState;
	/** The hook has written a record for this terminal. */
	reported: boolean;
	/** Launched by this window and not reported within REPORT_TIMEOUT_MS. */
	stalled?: boolean;
	/** When this window launched the terminal; timings in the log are relative to it. */
	launchedAt?: number;
	/** Timestamp when this terminal entered the working state. */
	workingSince?: number;
}

export interface OpenSession {
	terminal: vscode.Terminal;
	state?: SessionState;
	/** Launched and not yet reported by omp, which can take several seconds to boot. */
	launching: boolean;
}

export interface StateChange {
	sessionFile: string;
	terminal: vscode.Terminal;
	previous?: SessionState;
	state: SessionState;
	/** How long the terminal was in the working state, when leaving working. */
	workedMs?: number;
}

export interface LaunchOptions {
	cwd?: string;
	sessionFile?: string;
	preserveFocus?: boolean;
	/** Overrides the `omp.terminalLocation` setting. */
	location?: "editor" | "panel";
	/** omp arguments in place of `omp.extraArgs`, for a launch request. */
	args?: readonly string[];
	/** Environment added over `omp.env`. */
	env?: Readonly<Record<string, string>>;
}

function fileExists(file: string): boolean {
	try {
		return fs.statSync(file).isFile();
	} catch {
		return false;
	}
}

function pidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		// EPERM: the process exists but belongs to someone else.
		return (err as NodeJS.ErrnoException).code === "EPERM";
	}
}

export interface OrphanedOmp {
	/** The map record, removed once the process is ended. */
	file: string;
	aliveFile: string;
	key: string;
	pid: number;
}

/**
 * omp processes whose window stopped beating. A crashed window leaves its ptys open in the
 * shared pty host; omp blocks writing to a pty nobody reads, so its own hook cannot exit.
 * Records written by hand-started omp (`pid-`) have no window to outlive and are skipped.
 */
export function orphanedOmp(dir: string, now: number): OrphanedOmp[] {
	let names: string[];
	try {
		names = fs.readdirSync(dir);
	} catch {
		return [];
	}
	const found: OrphanedOmp[] = [];
	for (const name of names) {
		if (!name.endsWith(".json")) continue;
		const key = name.slice(0, -".json".length);
		if (key.startsWith(ADOPTED_PREFIX)) continue;
		const file = path.join(dir, name);
		let rec: MapRecord;
		try {
			rec = JSON.parse(fs.readFileSync(file, "utf8"));
		} catch {
			continue;
		}
		if (typeof rec.pid !== "number" || !pidAlive(rec.pid)) continue;
		const aliveFile = path.join(dir, `${key}${ALIVE_SUFFIX}`);
		let mtimeMs: number;
		try {
			mtimeMs = fs.statSync(aliveFile).mtimeMs;
		} catch {
			// No heartbeat to judge: a hand-installed hook, or a window that shut down on purpose.
			continue;
		}
		if (now - mtimeMs <= HEARTBEAT_TIMEOUT_MS) continue;
		found.push({ file, aliveFile, key, pid: rec.pid });
	}
	return found;
}

/** Whether `pid` runs this extension's hook: a stale record's pid may have been reused since. */
function isOmpHookProcess(pid: number): boolean {
	if (process.platform === "win32") return true; // no ps; the record's pid is the best evidence available
	try {
		const command = execFileSync("ps", ["-p", String(pid), "-o", "command="], { encoding: "utf8", timeout: 2000, windowsHide: true });
		return command.includes("vscode-session-restore.js");
	} catch {
		return false;
	}
}

/** Resolves true once none of `pids` is alive, or false after `timeoutMs`. */
async function exited(pids: readonly number[], timeoutMs: number): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (pids.some(pidAlive)) {
		if (Date.now() >= deadline) return false;
		await sleep(100);
	}
	return true;
}

function envKey(terminal: vscode.Terminal): string | undefined {
	const opts = terminal.creationOptions;
	const value = "env" in opts ? opts.env?.[TERMINAL_ENV] : undefined;
	return typeof value === "string" && value ? value : undefined;
}

/**
 * Tracks omp terminals in open order and persists them per workspace, so the
 * sessions open when VS Code closed come back in the same order on next start.
 */
export class TerminalTracker implements vscode.Disposable {
	private tracked: Tracked[] = [];
	private readonly pids = new Map<vscode.Terminal, number>();
	private readonly pendingClose = new Map<vscode.Terminal, NodeJS.Timeout>();
	/**
	 * Terminal instance ids in creation order, which VS Code uses in an editor terminal
	 * tab's resource URI (`vscode-terminal:/<workspace>/<id>`) and does not expose otherwise.
	 */
	private readonly terminalIds = new Map<vscode.Terminal, number>();
	private nextTerminalId = 1;
	private readonly reportTimers = new Set<NodeJS.Timeout>();
	private readonly disposables: vscode.Disposable[] = [];
	private watcher: fs.FSWatcher | undefined;
	/** Launch timings, for diagnosing slow session starts. */
	readonly log = vscode.window.createOutputChannel("OMP", { log: true });
	private restoring = false;
	/** The editor group of the last session launched or focused, for `omp.terminalTabGroup: last`. */
	private lastGroup: vscode.ViewColumn | undefined;
	/** Sessions opened in the editor area, whose group `last` follows when one moves. */
	private readonly inEditor = new WeakSet<vscode.Terminal>();
	/** Editor group of each session group, so its sessions share a locked group. */
	private readonly groupColumns = new Map<string, vscode.ViewColumn>();
	/** Session keys whose omp processes the hook ends when this window dies. */
	private readonly heartbeats = new Set<string>();
	private heartTimer: NodeJS.Timeout | undefined;
	private warnedUnreported = false;
	/**
	 * Saved sessions awaiting an answer to the "ask" restore prompt. save() keeps them in
	 * the saved list, so neither a pending nor a dismissed prompt forgets them.
	 */
	private pendingRestore: SavedSession[] = [];
	/**
	 * Saved sessions restore skipped because another omp process held them. When that omp
	 * belongs to a window that just died, the reaper ends it once its heartbeat goes stale and
	 * restores these. save() keeps them, so a held session is never forgotten.
	 */
	private held: SavedSession[] = [];
	private reaping = false;
	/** A reap ended some omp since the held sessions were last tried. */
	private heldFreed = false;
	private beats = 0;
	/** Session files (normalized) whose lease check is in flight, so a double click launches once. */
	private readonly checking = new Set<string>();
	private readonly changed = new vscode.EventEmitter<void>();
	readonly onDidChange = this.changed.event;
	private readonly stateChanged = new vscode.EventEmitter<StateChange>();
	readonly onDidChangeState = this.stateChanged.event;
	private readonly closedLast = new vscode.EventEmitter<void>();
	/** Fires when closing a terminal leaves this window with no omp terminal. A VS Code shutdown does not fire it. */
	readonly onDidCloseLast = this.closedLast.event;

	/**
	 * `hookPath`: the bundled omp extension that reports each terminal's session. `index`
	 * links a session to the copies its conversation went on in. `isLeased` asks whether
	 * another omp process holds any of the given session ids.
	 */
	constructor(
		private readonly ctx: vscode.ExtensionContext,
		private readonly hookPath: string,
		private readonly index: SessionIndex,
		private readonly isLeased: (ids: readonly string[]) => Promise<boolean> = leaseHeld,
		private readonly groups?: SessionGroups,
	) {}

	async start(): Promise<void> {
		this.disposables.push(
			vscode.workspace.onDidChangeConfiguration((e) => {
				if (e.affectsConfiguration("omp.terminalSessionTitle") || e.affectsConfiguration("omp.terminalTabDescription")) void this.queueTemplateSync();
			}),
			vscode.window.onDidChangeActiveTerminal((terminal) => this.noteFocused(terminal)),
			// A session dragged to another group leaves its old one; its new group is the active one.
			vscode.window.tabGroups.onDidChangeTabs(() => this.noteFocusedGroup()),
			vscode.window.tabGroups.onDidChangeTabGroups(() => this.noteFocusedGroup()),
			// A text editor with the keyboard means no terminal has it.
			vscode.window.onDidChangeActiveTextEditor((editor) => {
				if (editor) this.noteFocused(undefined);
			}),
		);
		this.noteFocused(vscode.window.activeTerminal);
		await this.queueTemplateSync();

		const dir = terminalMapDir();
		fs.mkdirSync(dir, { recursive: true });
		await this.reapOrphans(dir);
		this.heartTimer = setInterval(() => {
			this.beat();
			// A window that died moments before this one started still had a fresh heartbeat.
			if (++this.beats % REAP_EVERY_BEATS === 0) void this.reapAndRestore();
		}, HEARTBEAT_MS);
		// Ids are handed out in creation order from 1, so the terminals already open take the first ones.
		for (const terminal of vscode.window.terminals) this.noteTerminalId(terminal);
		this.disposables.push(
			vscode.window.onDidOpenTerminal((t) => {
				this.noteTerminalId(t);
				void this.notePid(t);
			}),
			vscode.window.onDidCloseTerminal((t) => this.onClose(t)),
		);
		try {
			this.watcher = fs.watch(dir, (_event, name) => {
				if (name && String(name).endsWith(".json")) this.applyMapFile(path.join(dir, String(name)));
			});
			this.watcher.on("error", () => this.watcher?.close());
		} catch {
			// Without a watcher, session switches inside a terminal go unnoticed until the next event.
		}

		// Terminals survive an extension host restart; re-adopt ours before restoring.
		await Promise.all(vscode.window.terminals.map((t) => this.notePid(t)));
		for (const terminal of vscode.window.terminals) {
			const key = envKey(terminal);
			if (key) this.track(terminal, key, "");
		}
		for (const name of fs.readdirSync(dir)) {
			if (name.endsWith(".json")) this.applyMapFile(path.join(dir, name));
		}

		const saved = this.ctx.workspaceState.get<SavedSession[]>(STATE_KEY) ?? [];
		// A workspace VS Code gave new storage (an untitled one saved to a file) has lost its groups.
		for (const s of saved) this.rejoinGroup(s.sessionFile);
		const open = this.openSessions();
		// Grouped sessions come back in their groups' order, so the tabs land in that order.
		const ordered = this.groups?.order(saved, (s) => this.index.find(s.sessionFile)?.id) ?? saved;
		const toRestore = ordered.filter((s) => fileExists(s.sessionFile) && !open.has(normPath(s.sessionFile)));
		const mode = vscode.workspace.getConfiguration("omp").get<string>("restoreOnStartup", "always");
		if (mode === "always") await this.restore(toRestore);
		else if (mode === "ask" && toRestore.length) this.askRestore(toRestore);
		this.save();
		this.beat();
		this.changed.fire();
	}

	/**
	 * Ends omp left behind by a window that died, and resolves once they are gone. A dead
	 * window's ptys stay open in the shared pty host, which stops reading them: omp then blocks
	 * writing its output and its own heartbeat check never runs. Ending it frees the session to
	 * resume instead of being forked, and the pty host stops buffering output nobody will see.
	 * Returns the pids that were ended.
	 */
	private async reapOrphans(dir: string): Promise<number[]> {
		const ended: number[] = [];
		for (const orphan of orphanedOmp(dir, Date.now())) {
			if (!isOmpHookProcess(orphan.pid)) {
				this.log.warn(`[${orphan.key.slice(0, 8)}] omp ${orphan.pid} outlived its window but is not this hook's; leaving it`);
				continue;
			}
			this.log.warn(`[${orphan.key.slice(0, 8)}] ending omp ${orphan.pid}: its window is gone`);
			try {
				process.kill(orphan.pid, "SIGTERM");
			} catch {
				// Gone already.
			}
			fs.rmSync(orphan.file, { force: true });
			fs.rmSync(orphan.aliveFile, { force: true });
			ended.push(orphan.pid);
		}
		if (!ended.length) return ended;
		// Blocked on a pty write, omp may never get to run its SIGTERM handling.
		if (!(await exited(ended, REAP_TERM_MS))) {
			for (const pid of ended) {
				try {
					process.kill(pid, "SIGKILL");
				} catch {
					// Gone between the check and the kill.
				}
			}
			if (!(await exited(ended, REAP_KILL_MS))) this.log.warn(`omp ${ended.filter(pidAlive).join(", ")} did not exit; its session stays held`);
		}
		return ended;
	}

	/** Reaps orphans, then restores the saved sessions they held. */
	private async reapAndRestore(): Promise<void> {
		if (this.reaping) return;
		this.reaping = true;
		try {
			if ((await this.reapOrphans(terminalMapDir())).length) this.heldFreed = true;
			// A startup restore still running adds its held sessions when it ends; the next tick tries them.
			if (!this.heldFreed || !this.held.length || this.restoring) return;
			this.heldFreed = false;
			const retry = this.held;
			this.held = [];
			await this.restore(retry);
			this.save();
			this.changed.fire();
		} finally {
			this.reaping = false;
		}
	}

	/** Keeps the hook's window-alive file fresh for every session this window launched. */
	private beat(): void {
		if (!this.heartbeats.size) return;
		try {
			fs.mkdirSync(terminalMapDir(), { recursive: true });
		} catch {
			return;
		}
		for (const key of this.heartbeats) {
			try {
				fs.writeFileSync(path.join(terminalMapDir(), `${key}${ALIVE_SUFFIX}`), "");
			} catch {
				// The next beat retries; a missing file keeps the session alive rather than ending it.
			}
		}
	}

	private templateSync: Promise<unknown> = Promise.resolve();

	/** Serializes syncs, so activation and rapid setting changes cannot write out of order. */
	private queueTemplateSync(): Promise<void> {
		const next = this.templateSync.then(() => this.syncTemplates());
		this.templateSync = next.catch(() => undefined);
		return next;
	}

	/**
	 * Owns the workspace title and description templates the settings ask for, and puts back
	 * the values they replaced. Only workspace-level values are managed: a user or profile
	 * default is never copied in, and a template the user set is never claimed.
	 */
	private async syncTemplates(): Promise<void> {
		const cfg = vscode.workspace.getConfiguration("omp");
		const sessionTitle = cfg.get<boolean>("terminalSessionTitle", false);
		const tabDescription = cfg.get<boolean>("terminalTabDescription", true);
		if (!vscode.workspace.workspaceFile && !vscode.workspace.workspaceFolders?.length) {
			// An empty window has no workspace settings to manage; writing global ones would hit every window.
			if (sessionTitle || !tabDescription) this.log.warn("Terminal tab settings need an open workspace; terminal.integrated.tabs was not changed.");
			return;
		}
		await this.syncTemplate(TITLE_TEMPLATE, sessionTitle);
		await this.syncTemplate(DESCRIPTION_TEMPLATE, !tabDescription);
	}

	private async syncTemplate(template: WorkspaceTemplate, own: boolean): Promise<void> {
		const config = vscode.workspace.getConfiguration("terminal.integrated");
		const workspaceValue = config.inspect<string>(template.key)?.workspaceValue;
		const saved = this.ctx.workspaceState.get<SavedTemplate>(template.stateKey);
		if (own) {
			// Either the extension already set it or the user did; in both cases the value is right.
			if (workspaceValue === template.owned) return;
			const first = !saved;
			// Capture the value before overwriting it, so turning the setting off restores exactly this.
			if (first) await this.ctx.workspaceState.update(template.stateKey, { value: workspaceValue ?? null });
			try {
				await config.update(template.key, template.owned, vscode.ConfigurationTarget.Workspace);
			} catch (err) {
				// The write never landed: leave no ownership record for it. A prior record stays for the next sync.
				if (first) await this.ctx.workspaceState.update(template.stateKey, undefined);
				this.log.warn(`Could not set terminal.integrated.${template.key}: ${err instanceof Error ? err.message : String(err)}`);
			}
			return;
		}
		if (!saved) return;
		// The user replaced the extension's template: their value stays, and ownership ends.
		if (workspaceValue !== template.owned) {
			await this.ctx.workspaceState.update(template.stateKey, undefined);
			return;
		}
		try {
			await config.update(template.key, saved.value ?? undefined, vscode.ConfigurationTarget.Workspace);
			await this.ctx.workspaceState.update(template.stateKey, undefined);
		} catch (err) {
			// Keep the record: the next activation or setting change retries the restore.
			this.log.warn(`Could not restore terminal.integrated.${template.key}: ${err instanceof Error ? err.message : String(err)}`);
		}
	}

	/** Records which omp terminal has the keyboard, so the hook can abbreviate the other tabs. */
	private noteFocused(terminal: vscode.Terminal | undefined): void {
		const key = terminal ? envKey(terminal) : undefined;
		if (key) this.noteFocusedGroup(terminal);
		try {
			const file = path.join(terminalMapDir(), FOCUS_FILE);
			if (!key) fs.rmSync(file, { force: true });
			else {
				fs.mkdirSync(path.dirname(file), { recursive: true });
				fs.writeFileSync(file, JSON.stringify({ key }));
			}
		} catch {
			// The hook keeps full titles when it cannot read the file.
		}
	}

	/** Follows the active session's editor group, so a session moved elsewhere becomes the `last` one. */
	private noteFocusedGroup(terminal: vscode.Terminal | undefined = vscode.window.activeTerminal): void {
		if (!terminal || !this.inEditor.has(terminal)) return;
		const column = vscode.window.tabGroups.activeTabGroup?.viewColumn;
		if (column !== undefined) this.lastGroup = column;
	}

	/** Session file (normalized) -> terminal and state, for every open omp terminal. */
	openSessions(): Map<string, OpenSession> {
		const out = new Map<string, OpenSession>();
		for (const t of this.tracked) {
			if (t.sessionFile) out.set(normPath(t.sessionFile), { terminal: t.terminal, state: t.state, launching: !t.reported && !t.stalled });
		}
		return out;
	}

	/** The open omp terminal that runs session `sessionId` or the omp process `pid`, as the hook reported them. */
	terminalOf(sessionId: string, pid: number): vscode.Terminal | undefined {
		return this.tracked.find((t) => t.sessionId === sessionId || t.pid === pid)?.terminal;
	}

	/**
	 * Focuses the terminal already running `sessionFile`, or resumes it in a new one, asking
	 * first when another omp process holds it. With `location`, an open terminal also moves there.
	 */
	/** The open terminal VS Code numbered `instanceId` in its editor tab resource. */
	terminalById(instanceId: number): vscode.Terminal | undefined {
		for (const [terminal, id] of this.terminalIds) if (id === instanceId) return terminal;
		return undefined;
	}

	/** The session a tracked terminal runs, from the hook's report or the file it resumed. */
	sessionIdOf(terminal: vscode.Terminal): string | undefined {
		const entry = this.tracked.find((t) => t.terminal === terminal);
		if (!entry) return undefined;
		return entry.sessionId ?? (entry.sessionFile ? this.index.find(entry.sessionFile)?.id : undefined);
	}

	async open(opts: LaunchOptions): Promise<void> {
		const existing = opts.sessionFile ? this.running(opts.sessionFile) : undefined;
		if (!existing) {
			if (!opts.sessionFile || (await this.confirmResume(opts.sessionFile))) await this.launch(opts);
			return;
		}
		existing.terminal.show(opts.preserveFocus);
		// Both commands act on the active terminal, which show() just set.
		if (opts.location === "panel") await vscode.commands.executeCommand("workbench.action.terminal.moveToTerminalPanel");
		else if (opts.location === "editor") await vscode.commands.executeCommand("workbench.action.terminal.moveToEditor");
	}

	/**
	 * Whether to resume `sessionFile`. omp forks a session another omp process holds into a new
	 * file, so that takes the user's consent. The check covers the copies its conversation went on
	 * in, since `--resume` opens the newest. A failed check resumes without asking.
	 */
	private async confirmResume(sessionFile: string): Promise<boolean> {
		const info = this.index.find(sessionFile);
		if (!info) return true;
		const key = normPath(sessionFile);
		if (this.checking.has(key)) return false;
		this.checking.add(key);
		try {
			const ids = [info.id, ...this.index.continuations(sessionFile).map((c) => c.id)];
			if (!(await this.isLeased(ids))) return true;
			// The holder may be an orphan of a window that died: end it rather than fork its session.
			if ((await this.reapOrphans(terminalMapDir())).length && !(await this.isLeased(ids))) return true;
			const fork = "Open a fork";
			const answer = await vscode.window.showWarningMessage(
				"This session is open in another omp process.",
				{ modal: true, detail: "Opening it here makes omp fork the conversation into a new session file." },
				fork,
			);
			return answer === fork;
		} finally {
			this.checking.delete(key);
		}
	}

	/**
	 * The terminal running `sessionFile` or a copy its conversation went on in. omp 18.13.2+
	 * resumes the newest such copy instead of the file given, so launching another omp for an
	 * old copy whose continuation runs here would start a second process on that conversation.
	 */
	private running(sessionFile: string): OpenSession | undefined {
		const open = this.openSessions();
		const direct = open.get(normPath(sessionFile));
		if (direct) return direct;
		for (const copy of this.index.continuations(sessionFile)) {
			const found = open.get(normPath(copy.file));
			if (found) return found;
		}
		return undefined;
	}

	/** `continueTurn`: open with `--restore`, which also goes on with a turn and subagents the last omp left unfinished. */
	async launch(opts: LaunchOptions, continueTurn = false): Promise<vscode.Terminal> {
		const launchedAt = Date.now();
		const cfg = vscode.workspace.getConfiguration("omp");
		const key = crypto.randomUUID();
		const location = opts.location ?? cfg.get<string>("terminalLocation");
		const inPanel = location === "panel";
		const sessionTitle = cfg.get<boolean>("terminalSessionTitle", false);
		const titleCollapse = cfg.get<string>("terminalTitleCollapse", "none");
		// Its group decides the tab's colour and editor group, so a resumed session rejoins it first.
		this.rejoinGroup(opts.sessionFile);
		const sessionId = opts.sessionFile ? this.index.find(opts.sessionFile)?.id : undefined;
		const sessionGroup = sessionId ? this.groups?.groupOf(sessionId) : undefined;
		const groupMode = cfg.get<string>("terminalTabGroup", "new");
		const perGroup = cfg.get<boolean>("terminalTabsPerGroup", true);
		const column = inPanel ? undefined : await this.prepareGroup(groupMode, sessionGroup?.id, perGroup);

		// Apply extraArgs after the hook, before --resume or --restore. A launch request brings
		// its own arguments instead: a --model in extraArgs would override the one it asked for.
		const args = ["-e", this.hookPath];
		const extraArgs = opts.args ?? cfg.get<unknown[]>("extraArgs", []);
		for (const a of extraArgs) if (typeof a === "string") args.push(a);
		const reopen = continueTurn ? "--restore" : "--resume";
		if (opts.sessionFile) args.push(reopen, opts.sessionFile);

		// Merge custom env, then the request's env, but let OMP_VSCODE_TERMINAL always win
		const env: Record<string, string> = { [TERMINAL_ENV]: key };
		const customEnv = cfg.get<Record<string, unknown>>("env", {});
		for (const [k, v] of [...Object.entries(customEnv), ...Object.entries(opts.env ?? {})]) {
			if (typeof v === "string" && k !== TERMINAL_ENV) env[k] = v;
		}
		// The hook and this extension must agree on the agent directory; omp reads it from here.
		if (cfg.get<string>("agentDir")?.trim()) env.PI_CODING_AGENT_DIR = agentDir();
		// After the merge, so the launch's own title choice wins over a user's `omp.env` copy.
		if (sessionTitle) env[BARE_TITLE_ENV] = "1";
		// VS Code's xterm adds a marker each time an OSC 8 link without an `id` is drawn, and frees
		// it only when its row leaves the scrollback. omp redraws such links (its status line's pull
		// request, URLs in replies) every frame; every scrolled line then costs time in proportion to
		// the pile-up, and freeing it is quadratic, until the window hangs.
		if (!cfg.get<boolean>("terminalHyperlinks", false)) env[NO_HYPERLINKS_ENV] = "1";
		// Shortening needs the title in the tab, which the session title setting provides.
		if (sessionTitle && (titleCollapse === "initials" || titleCollapse === "ellipsis")) env[TITLE_COLLAPSE_ENV] = titleCollapse;

		const iconId = cfg.get<string>("terminalIcon")?.trim() || "sparkle";
		// The session's own or its group's colour wins over the global terminal colour.
		const colorId = (sessionId ? this.groups?.colorOf(sessionId) : undefined) ?? cfg.get<string>("terminalColor")?.trim();
		const color = colorId ? new vscode.ThemeColor(colorId) : undefined;
		// Icons are fixed at creation: an existing terminal keeps whichever it got.
		const iconPath = sessionTitle
			? vscode.Uri.file(this.ctx.asAbsolutePath("media/icon.png"))
			: new vscode.ThemeIcon(iconId, color);

		const terminal = vscode.window.createTerminal({
			// No `name`: a fixed name would pin the tab label. Without one, the tab follows
			// the title omp sets (`π > <session title>`) when `terminal.integrated.tabs.title`
			// includes `${sequence}`.
			shellPath: ompExecutable(),
			shellArgs: args,
			cwd: opts.cwd && fs.existsSync(opts.cwd) ? opts.cwd : undefined,
			env,
			iconPath,
			color,
			// VS Code must not revive these itself; this tracker restores them.
			isTransient: true,
			location: inPanel
				? vscode.TerminalLocation.Panel
				: { viewColumn: column ?? vscode.ViewColumn.Active, preserveFocus: opts.preserveFocus },
		});
		if (inPanel) terminal.show(opts.preserveFocus);
		else {
			this.inEditor.add(terminal);
			await this.finishGroup(groupMode, opts.preserveFocus, sessionGroup?.id, perGroup);
		}
		const entry = this.track(terminal, key, opts.cwd ?? "", opts.sessionFile);
		entry.launchedAt = launchedAt;
		const what = opts.sessionFile ? `${reopen.slice(2)} ${opts.sessionFile}` : opts.args ? "launch request" : "new session";
		this.log.info(`[${key.slice(0, 8)}] ${what} in ${inPanel ? "panel" : "editor"}; terminal created ${this.since(entry)}`);
		void terminal.processId.then((pid) => this.log.info(`[${key.slice(0, 8)}] process ${pid ?? "(none)"} started ${this.since(entry)}`));
		this.watchForReport(entry);
		this.save();
		this.changed.fire();
		return terminal;
	}

	/** The editor group a session opens in: its session group's, its own, the last session's, or the active one. */
	private async prepareGroup(mode: string, sessionGroup: string | undefined, perGroup: boolean): Promise<vscode.ViewColumn | undefined> {
		if (perGroup && sessionGroup) {
			const known = this.groupColumns.get(sessionGroup);
			if (known !== undefined && vscode.window.tabGroups.all.some((g) => g.viewColumn === known)) return known;
			try {
				await vscode.commands.executeCommand(NEW_GROUP);
			} catch (err) {
				this.log.warn(`Could not open a new editor group: ${err instanceof Error ? err.message : String(err)}`);
			}
			return vscode.ViewColumn.Active;
		}
		if (mode === "none") return vscode.ViewColumn.Active;
		if (mode === "last" && this.lastGroup !== undefined && vscode.window.tabGroups.all.some((g) => g.viewColumn === this.lastGroup)) return this.lastGroup;
		// `new`, and `last` before any session: a fresh group, never the one holding files.
		try {
			await vscode.commands.executeCommand(NEW_GROUP);
		} catch (err) {
			this.log.warn(`Could not open a new editor group: ${err instanceof Error ? err.message : String(err)}`);
		}
		return vscode.ViewColumn.Active;
	}

	/** Locks the group the session landed in (or unlocks it for `none`) and remembers it for the next one. */
	private async finishGroup(mode: string, preserveFocus: boolean | undefined, sessionGroup?: string, perGroup?: boolean): Promise<void> {
		if (preserveFocus) return;
		const column = vscode.window.tabGroups.activeTabGroup?.viewColumn;
		if (perGroup && sessionGroup && column !== undefined) {
			// Drop mappings whose group VS Code closed in the meantime.
			for (const [id, known] of this.groupColumns) if (!vscode.window.tabGroups.all.some((g) => g.viewColumn === known)) this.groupColumns.delete(id);
			this.groupColumns.set(sessionGroup, column);
		}
		try {
			await vscode.commands.executeCommand(mode === "none" ? UNLOCK_GROUP : LOCK_GROUP);
		} catch (err) {
			this.log.warn(`Could not set the editor group lock: ${err instanceof Error ? err.message : String(err)}`);
		}
		this.lastGroup = vscode.window.tabGroups.activeTabGroup?.viewColumn;
	}

	private since(entry: Tracked): string {
		return entry.launchedAt === undefined ? "" : `+${Date.now() - entry.launchedAt}ms`;
	}

	// Launches one at a time: VS Code defers spawning a terminal until its editor is
	// laid out, and a burst of hidden editor terminals at startup can come up blank.
	// Each restored tab takes focus in turn so it spawns before the next opens.
	private async restore(sessions: SavedSession[]): Promise<void> {
		this.restoring = true;
		// Sessions come back here after VS Code closed or crashed, which can cut a turn off mid-run.
		const continueTurns = vscode.workspace.getConfiguration("omp").get<boolean>("restoreContinuesTurns", false);
		try {
			for (const s of sessions) {
				// A session may have been opened by hand while the "ask" prompt waited.
				if (this.openSessions().has(normPath(s.sessionFile))) continue;
				// Another window may still run it: opening it here would fork the conversation.
				const info = this.index.find(s.sessionFile);
				if (info && (await this.isLeased([info.id, ...this.index.continuations(s.sessionFile).map((c) => c.id)]))) {
					this.held.push(s);
					this.log.warn(`Not restoring ${s.sessionFile}: another omp process is running it`);
					continue;
				}
				const terminal = await this.launch({ cwd: s.cwd, sessionFile: s.sessionFile }, continueTurns);
				const spawned = await Promise.race([terminal.processId.then(() => true), sleep(SPAWN_WAIT_MS).then(() => false)]);
				if (!spawned) this.log.warn(`No process ${SPAWN_WAIT_MS}ms after restoring ${s.sessionFile}; restoring the next session`);
			}
		} finally {
			this.restoring = false;
		}
	}

	/** Asks without blocking activation. Unanswered sessions stay saved for the next start. */
	private askRestore(sessions: SavedSession[]): void {
		this.pendingRestore = sessions;
		const n = sessions.length;
		const msg = n === 1 ? "Restore 1 omp session?" : `Restore ${n} omp sessions?`;
		void vscode.window.showInformationMessage(msg, "Restore").then(async (choice) => {
			if (choice !== "Restore") return;
			this.pendingRestore = [];
			await this.restore(sessions);
			this.save();
			this.changed.fire();
		});
	}

	/** Warns once per window when a launched omp never reports its session. */
	private watchForReport(entry: Tracked): void {
		const timer = setTimeout(() => {
			this.reportTimers.delete(timer);
			const alive = this.tracked.includes(entry) && entry.terminal.exitStatus === undefined;
			if (!alive || entry.reported) return;
			entry.stalled = true;
			this.changed.fire();
			this.log.warn(`[${entry.key.slice(0, 8)}] omp has not reported ${this.since(entry)}; check that it can load ${this.hookPath} with -e`);
			if (this.warnedUnreported) return;
			this.warnedUnreported = true;
			void vscode.window
				.showWarningMessage(
					"omp has not reported its session, so this terminal will not be restored and shows no status. " +
						`Check that this omp version can load extensions with -e (${this.hookPath}).`,
					"Show Log",
				)
				.then((choice) => {
					if (choice) this.log.show();
				});
		}, REPORT_TIMEOUT_MS);
		this.reportTimers.add(timer);
	}

	private track(terminal: vscode.Terminal, key: string, cwd: string, sessionFile?: string): Tracked {
		const existing = this.tracked.find((t) => t.terminal === terminal);
		if (existing) return existing;
		const entry: Tracked = { key, terminal, cwd, sessionFile, reported: false };
		this.tracked.push(entry);
		// A session omp started by hand stays out of it: no window launched it to end it.
		if (!key.startsWith(ADOPTED_PREFIX)) this.heartbeats.add(key);
		return entry;
	}

	private async notePid(terminal: vscode.Terminal): Promise<void> {
		const pid = await terminal.processId;
		if (pid !== undefined) this.pids.set(terminal, pid);
	}

	private applyMapFile(file: string): void {
		const key = path.basename(file, ".json");
		let rec: MapRecord;
		try {
			rec = JSON.parse(fs.readFileSync(file, "utf8"));
		} catch (err) {
			// A deleted pid map means omp exited cleanly in a shell that stays open.
			const gone = (err as NodeJS.ErrnoException).code === "ENOENT";
			const adopted = this.tracked.find((t) => t.key === key && key.startsWith(ADOPTED_PREFIX));
			if (gone && adopted) this.untrack(adopted);
			return;
		}
		if (typeof rec.pid === "number" && !pidAlive(rec.pid)) {
			// omp is gone (VS Code closed or it crashed); the saved workspace state already has the session.
			fs.rmSync(file, { force: true });
			return;
		}
		if (typeof rec.sessionFile !== "string") return;

		let entry = this.tracked.find((t) => t.key === key);
		if (!entry && key.startsWith(ADOPTED_PREFIX)) {
			const terminal = vscode.window.terminals.find((t) => {
				const pid = this.pids.get(t);
				return pid !== undefined && (pid === rec.ppid || pid === rec.pid);
			});
			if (terminal) entry = this.track(terminal, key, "");
		}
		if (!entry) return;
		if (!entry.reported && entry.launchedAt !== undefined) this.log.info(`[${key.slice(0, 8)}] omp reported (${rec.state ?? "idle"}) ${this.since(entry)}`);
		entry.reported = true;
		entry.stalled = false;
		entry.sessionId = typeof rec.sessionId === "string" && rec.sessionId ? rec.sessionId : undefined;
		entry.pid = typeof rec.pid === "number" ? rec.pid : undefined;
		const cwd = typeof rec.cwd === "string" ? rec.cwd : entry.cwd;
		// Hooks older than state reporting write no state; treat those sessions as idle.
		const state = (rec.state && STATES.includes(rec.state) ? rec.state : "idle") as SessionState;
		const previous = entry.state;
		const moved = entry.sessionFile !== rec.sessionFile || entry.cwd !== cwd;
		if (!moved && previous === state) return;
		entry.sessionFile = rec.sessionFile;
		entry.cwd = cwd;
		// A resumed session, or the new file omp moved a conversation to, takes its group back.
		if (moved) this.rejoinGroup(rec.sessionFile);

		// Working time spans both busy states: processing, and waiting on subagents.
		let workedMs: number | undefined;
		if (busy(state) && !busy(previous)) {
			entry.workingSince = Date.now();
		} else if (!busy(state) && busy(previous) && entry.workingSince) {
			workedMs = Date.now() - entry.workingSince;
			entry.workingSince = undefined;
		}

		entry.state = state;
		if (moved) this.save();
		this.changed.fire();
		if (previous !== state) {
			const change: StateChange = { sessionFile: rec.sessionFile, terminal: entry.terminal, previous, state };
			if (workedMs !== undefined) change.workedMs = workedMs;
			this.stateChanged.fire(change);
		}
	}

	/** Puts the session in `sessionFile` back in its group; see {@link SessionGroups.rejoin}. */
	private rejoinGroup(sessionFile: string | undefined): void {
		if (!this.groups || !sessionFile) return;
		const id = this.index.find(sessionFile)?.id;
		if (id) this.groups.rejoin(id, this.index.predecessors(sessionFile));
	}

	private noteTerminalId(terminal: vscode.Terminal): void {
		if (!this.terminalIds.has(terminal)) this.terminalIds.set(terminal, this.nextTerminalId++);
	}

	private onClose(terminal: vscode.Terminal): void {
		this.pids.delete(terminal);
		this.terminalIds.delete(terminal);
		const entry = this.tracked.find((t) => t.terminal === terminal);
		if (!entry) return;
		if (terminal.exitStatus?.reason === vscode.TerminalExitReason.Shutdown) return;
		this.log.info(`[${entry.key.slice(0, 8)}] closed (${terminal.exitStatus?.reason ?? "no exit status"})`);
		this.pendingClose.set(
			terminal,
			setTimeout(() => {
				this.pendingClose.delete(terminal);
				this.untrack(entry);
				if (!this.tracked.length) this.closedLast.fire();
			}, CLOSE_GRACE_MS),
		);
	}

	private untrack(entry: Tracked): void {
		this.tracked = this.tracked.filter((t) => t !== entry);
		this.heartbeats.delete(entry.key);
		fs.rmSync(path.join(terminalMapDir(), `${entry.key}${ALIVE_SUFFIX}`), { force: true });
		fs.rmSync(path.join(terminalMapDir(), `${entry.key}.json`), { force: true });
		this.save();
		this.changed.fire();
	}

	private save(): void {
		if (this.restoring) return;
		const list: SavedSession[] = [];
		for (const t of this.tracked) if (t.sessionFile) list.push({ sessionFile: t.sessionFile, cwd: t.cwd });
		// Sessions awaiting the restore prompt, or held by another omp, go after the open ones.
		const saved = new Set(list.map((s) => normPath(s.sessionFile)));
		for (const s of [...this.pendingRestore, ...this.held]) {
			if (saved.has(normPath(s.sessionFile))) continue;
			saved.add(normPath(s.sessionFile));
			list.push(s);
		}
		void this.ctx.workspaceState.update(STATE_KEY, list);
	}

	dispose(): void {
		// Pending removals are dropped on purpose: disposal means the window is going away.
		if (this.heartTimer) clearInterval(this.heartTimer);
		// The heartbeat is left to go stale: a window that comes back re-adopts the terminal and
		// resumes it, and one that does not lets the hook end the session instead of orphaning it.
		this.heartbeats.clear();
		for (const timer of this.pendingClose.values()) clearTimeout(timer);
		this.pendingClose.clear();
		for (const timer of this.reportTimers) clearTimeout(timer);
		this.reportTimers.clear();
		this.watcher?.close();
		for (const d of this.disposables) d.dispose();
		this.changed.dispose();
		this.stateChanged.dispose();
		this.closedLast.dispose();
		this.log.dispose();
	}
}