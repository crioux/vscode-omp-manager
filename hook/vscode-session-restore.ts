// Oh My Pi extension: report which session each VS Code terminal runs, and what it is doing.
//
// The OMP Session Manager VS Code extension (vscode-omp-manager) bundles this file with
// @mystravil/omp-session-core into `out/hook/vscode-session-restore.js` and passes the
// bundle to every omp it launches with `-e`. Installed as a global omp extension, the
// bundle also reports for omp started by hand in a VS Code shell terminal; loading it
// twice writes the same record twice, which is harmless.
//
// omp-session-core follows the session (start, /new, /resume, /fork, /clear, branches, and
// omp moving it to a new file) and what it does (busy, idle, waiting on an `ask` answer, a
// tool approval or a plan review). This file writes each state the core publishes to
// `<agentDir>/vscode-terminals/<key>.json`. The key is OMP_VSCODE_TERMINAL when the VS Code
// extension launched omp. Otherwise it is `pid-<pid>`, and the extension adopts the shell
// terminal whose pid matches our parent pid.

import * as fs from "node:fs";
import * as path from "node:path";
import {
	type OmpExtensionApi,
	type SessionStateV1,
	type TerminalIdentity,
	startSessionCore,
} from "@mystravil/omp-session-core";

const MAP_DIRNAME = "vscode-terminals";
const EXIT_TAIL_BYTES = 64 * 1024;
/**
 * Set by the VS Code extension for a launch whose tab shows the session title. The tab
 * carries the OMP icon, so it shows the bare title without omp's `π >` brand prefix.
 */
export const BARE_TITLE_ENV = "OMP_VSCODE_BARE_TITLE";
/** Set by the VS Code extension to how an unfocused tab shortens its title: `initials` or `ellipsis`. */
export const TITLE_COLLAPSE_ENV = "OMP_VSCODE_TITLE_COLLAPSE";
/** How many characters an `ellipsis` title keeps. */
const ELLIPSIS_CHARS = 18;
/**
 * The extension writes the key of the omp terminal that has the keyboard to this file in the
 * map directory; omp's own focus reports never reach extension input listeners. Must match
 * `FOCUS_FILE` in the extension.
 */
const FOCUS_FILENAME = "focused.json";
/**
 * The extension touches `<key>.alive` in the map directory every couple of seconds. A stale
 * one means the VS Code window died with this omp still running: the pty host outlives a
 * crashed window, and an orphan would make the next window fork the session instead of
 * resuming it. Must match the extension's heartbeat.
 */
const ALIVE_SUFFIX = ".alive";
/** Long enough for a slow window reload to re-adopt the session, short enough that a relaunch finds it gone. */
const ALIVE_TIMEOUT_MS = 10_000;
/** omp clears an extension-set title whenever it sets the authoritative one (rename, resume, focus swap), so re-assert at this interval. */
const BARE_TITLE_MS = 300;

/** Whether a window that last touched the heartbeat at `mtimeMs` is gone. */
export function heartbeatExpired(mtimeMs: number, now: number): boolean {
	return now - mtimeMs > ALIVE_TIMEOUT_MS;
}

/** `Fix the user-auth bug` -> `Fix the user-auth…`: a fixed width keeps the tab narrow. */
export function ellipsisTitle(title: string, limit = ELLIPSIS_CHARS): string {
	return title.length > limit ? `${title.slice(0, limit).trimEnd()}…` : title;
}

/** `Test Session` -> `TS`: the first alphanumeric character of every whitespace- or punctuation-separated part. */
export function abbreviateTitle(title: string): string {
	return title
		.split(/[^\p{L}\p{N}]+/u)
		.filter(Boolean)
		.map((part) => part[0])
		.join("");
}

/** The parts of omp's ctx and API the tab title uses; older omp versions lack them. */
interface TitleUi {
	setTitle?(title: string): void;
}
interface TitleContext {
	ui?: TitleUi;
}
type TitleApi = OmpExtensionApi & { getSessionName?(): string | undefined };

/** idle: waiting for a prompt. working: the agent loop runs. waiting: blocked on the user's answer, a tool approval or a plan review. subagents: busy on a `task` tool, so the agent waits on subagents it spawned. */
export type SessionState = "idle" | "working" | "waiting" | "subagents";

/**
 * Tool calls of omp's `task` tool that have not returned yet. The core reports the session
 * as busy for the whole tool run, so only this set tells a subagent wait from another tool.
 */
const subagentTasks = new Set<string>();

/** Where a session's record goes, and what it records about the terminal. */
interface Target {
	file: string;
	sessionFile: string;
	terminal: TerminalIdentity;
}

// The core gives `terminal` only to a session with a UI in a TTY that is not a subagent:
// the only kind that runs in a VS Code terminal. A session omp does not save has no file
// to restore.
function targetOf(state: SessionStateV1 | undefined): Target | null {
	const terminal = state?.terminal;
	const sessionFile = state?.sessionFile;
	if (!terminal || !sessionFile) return null;
	const key = terminal.vscodeTerminal || `pid-${terminal.pid}`;
	// The key becomes a file name; refuse anything that could leave the directory.
	if (!/^[\w-]+$/.test(key)) return null;
	// sessionFile = <agentDir>/sessions/<bucket>/<file>.jsonl -> climb three levels.
	const agentDir = path.dirname(path.dirname(path.dirname(sessionFile)));
	return { file: path.join(agentDir, MAP_DIRNAME, `${key}.json`), sessionFile, terminal };
}

function stateOf(state: SessionStateV1): SessionState {
	if (state.waitingOn) return "waiting";
	if (state.status !== "busy") return "idle";
	return subagentTasks.size ? "subagents" : "working";
}

function write(state: SessionStateV1 | undefined): void {
	const target = targetOf(state);
	if (!state || !target) return;
	const { file, terminal } = target;
	const record = {
		terminalId: terminal.vscodeTerminal,
		pid: terminal.pid,
		ppid: terminal.ppid,
		sessionFile: target.sessionFile,
		sessionId: state.sessionId,
		cwd: state.cwd,
		state: stateOf(state),
		updatedAt: state.at,
	};
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const json = JSON.stringify(record, null, 2);
	const tmp = `${file}.${process.pid}.tmp`;
	fs.writeFileSync(tmp, json);
	try {
		replace(tmp, file, json);
	} finally {
		fs.rmSync(tmp, { force: true });
	}
}

// Windows refuses to replace a file another process has open (the VS Code watcher reading
// it, antivirus), which fails the rename with EPERM. Retry briefly, then write in place:
// a reader can catch that write half done, but the watcher fires again once it completes.
const RENAME_ATTEMPTS = 5;
const RENAME_RETRY_MS = 10;
function replace(tmp: string, file: string, json: string): void {
	for (let attempt = 1; ; attempt++) {
		try {
			fs.renameSync(tmp, file);
			return;
		} catch (err) {
			const code = (err as NodeJS.ErrnoException).code;
			if (code !== "EPERM" && code !== "EACCES" && code !== "EBUSY") throw err;
			if (attempt === RENAME_ATTEMPTS) break;
			Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, RENAME_RETRY_MS);
		}
	}
	fs.writeFileSync(file, json);
}

// A full VS Code shutdown records a caught SIGHUP; a crash records a fatal exit.
// Those keep the record so VS Code does not treat the session as closed by hand.
function exitedDeliberately(sessionFile: string): boolean {
	let fd: number | undefined;
	try {
		fd = fs.openSync(sessionFile, "r");
		const size = fs.fstatSync(fd).size;
		const length = Math.min(size, EXIT_TAIL_BYTES);
		const bytes = Buffer.allocUnsafe(length);
		const bytesRead = fs.readSync(fd, bytes, 0, length, size - length);
		const lines = bytes.subarray(0, bytesRead).toString("utf8").split("\n");
		for (let i = lines.length - 1; i >= 0; i--) {
			const line = lines[i].trim();
			if (!line.includes('"session_exit"')) continue;
			try {
				const data = JSON.parse(line)?.data;
				return !(data?.kind === "fatal" || (data?.kind === "signal" && data?.reason === "sighup"));
			} catch {
				// The initial partial line is irrelevant.
			}
		}
	} catch {
		// Unreadable session: keep the record; VS Code prunes records of dead processes.
		return false;
	} finally {
		if (fd !== undefined) fs.closeSync(fd);
	}
	return false;
}

function forget(state: SessionStateV1 | undefined): void {
	const target = targetOf(state);
	if (!target || !exitedDeliberately(target.sessionFile)) return;
	fs.rmSync(target.file, { force: true });
}

// A throw in an omp handler is logged against the session. Reporting is best effort,
// so it never throws.
function safely(fn: () => void): void {
	try {
		fn();
	} catch {
		// The next state rewrites the record.
	}
}

export default function (pi: TitleApi): void {
	// First, so the core's state is current inside this file's own handlers.
	const core = startSessionCore(pi);
	core.onState((state) => safely(() => write(state)));

	// The tab title text: omp's own label without the brand prefix, which the OMP icon replaces,
	// and abbreviated while the terminal is unfocused so more tabs fit the same row.
	let titleContext: TitleContext | undefined;
	let titleTimer: NodeJS.Timeout | undefined;
	/** The omp terminal key the extension last reported as focused; absent when it cannot tell. */
	const focusedKey = (): string | undefined => {
		const target = targetOf(core.state());
		if (!target) return undefined;
		try {
			const parsed: unknown = JSON.parse(fs.readFileSync(path.join(path.dirname(target.file), FOCUS_FILENAME), "utf8"));
			const key = parsed && typeof parsed === "object" && "key" in parsed ? parsed.key : undefined;
			return typeof key === "string" ? key : undefined;
		} catch {
			// No focus report (hand-installed hook, or the extension is not running): keep the full title.
			return undefined;
		}
	};
	const applyTitle = (): void => {
		if (process.env[BARE_TITLE_ENV] !== "1") return;
		const state = core.state();
		const terminal = state?.terminal;
		if (!state || !terminal) return;
		const name = pi.getSessionName?.()?.trim() || state.cwd.split(/[\\/]/).filter(Boolean).pop();
		if (!name) return;
		let title = name;
		const mode = process.env[TITLE_COLLAPSE_ENV];
		if (mode === "initials" || mode === "ellipsis") {
			const focused = focusedKey();
			if (focused !== undefined && focused !== (terminal.vscodeTerminal || `pid-${terminal.pid}`)) {
				title = mode === "initials" ? abbreviateTitle(name) || name : ellipsisTitle(name);
			}
		}
		titleContext?.ui?.setTitle?.(title);
	};
	// A window that crashed takes its extension host with it but leaves the pty host running.
	// Exiting here frees the session so the next window resumes it by id instead of forking.
	const exitWithWindow = (): void => {
		const target = targetOf(core.state());
		if (!target) return;
		const key = path.basename(target.file, ".json");
		let mtimeMs: number;
		try {
			mtimeMs = fs.statSync(path.join(path.dirname(target.file), `${key}${ALIVE_SUFFIX}`)).mtimeMs;
		} catch {
			// No heartbeat: a hand-installed hook, or a window that shut down on purpose.
			return;
		}
		if (heartbeatExpired(mtimeMs, Date.now())) process.exit(0);
	};
	// omp loads extensions concurrently and starts the session in those already loaded. When
	// another extension's copy of the core publishes the first state before this file
	// subscribes, this file's own session_start, which omp still sends it, writes that state.
	pi.on("session_start", (_event: unknown, ctx: TitleContext) => {
		subagentTasks.clear();
		safely(() => write(core.state()));
		titleContext = ctx;
		safely(applyTitle);
		titleTimer ??= setInterval(() => {
			safely(applyTitle);
			safely(exitWithWindow);
		}, BARE_TITLE_MS);
	});
	// A `task` tool call runs a subagent; the main session is busy until its result arrives.
	const taskStarted = (event: unknown): void => {
		const call = event as { toolName?: unknown; toolCallId?: unknown };
		if (call?.toolName !== "task" || call.toolCallId === undefined) return;
		subagentTasks.add(String(call.toolCallId));
		safely(() => write(core.state()));
	};
	pi.on("tool_call", taskStarted);
	pi.on("tool_result", (event: unknown) => {
		const call = event as { toolCallId?: unknown };
		if (call?.toolCallId === undefined || !subagentTasks.delete(String(call.toolCallId))) return;
		safely(() => write(core.state()));
	});
	// A new agent run or session starts without the old tasks, whatever their results did.
	const dropTasks = (): void => void subagentTasks.clear();
	pi.on("agent_end", dropTasks);
	pi.on("session_switch", dropTasks);
	pi.on("session_clear", dropTasks);
	pi.on("session_branch", dropTasks);

	pi.on("session_shutdown", () => {
		if (titleTimer) clearInterval(titleTimer);
		titleTimer = undefined;
		safely(() => forget(core.state()));
	});
}
