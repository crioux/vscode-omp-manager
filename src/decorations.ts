import * as vscode from "vscode";
import { colorLabel, type SessionGroups } from "./sessionGroups";
import type { TerminalTracker } from "./tracker";

/** Scheme of the resource VS Code gives a terminal's editor tab (path `/<workspaceId>/<instanceId>`, the title in the fragment). */
const TERMINAL_SCHEME = "vscode-terminal";

/**
 * Square badge per palette colour. Emoji are the only badge glyphs with a colour of their own.
 * Only {@link SESSION_COLORS} are offered; the other entries keep a square for colours stored
 * before the session palette was narrowed.
 */
export const SESSION_BADGES: Record<string, string> = {
	"terminal.ansiRed": "🟥",
	"terminal.ansiGreen": "🟩",
	"terminal.ansiYellow": "🟨",
	"terminal.ansiBlue": "🟦",
	"terminal.ansiMagenta": "🟪",
	"terminal.ansiCyan": "🟦",
	"terminal.ansiBrightRed": "🟥",
	"terminal.ansiBrightGreen": "🟩",
	"terminal.ansiBrightYellow": "🟨",
	"terminal.ansiBrightBlue": "🟦",
	"terminal.ansiBrightMagenta": "🟪",
	"terminal.ansiBrightCyan": "🟦",
};

/**
 * Colours terminal tabs through file decorations: the tab text takes the group's colour, and a
 * session with a colour of its own shows it as a square badge. VS Code applies a decoration's
 * single colour to both the text and the badge, so the badge is an emoji square, which carries
 * its own colour; that keeps a session colour off the text.
 */
export class SessionDecorations implements vscode.FileDecorationProvider, vscode.Disposable {
	private readonly changed = new vscode.EventEmitter<undefined | vscode.Uri | vscode.Uri[]>();
	readonly onDidChangeFileDecorations = this.changed.event;

	constructor(
		private readonly tracker: TerminalTracker,
		private readonly groups: SessionGroups,
	) {}

	/** Re-colour every terminal tab, e.g. after a colour changed. */
	refresh(): void {
		this.changed.fire(undefined);
	}

	provideFileDecoration(uri: vscode.Uri): vscode.FileDecoration | undefined {
		if (uri.scheme !== TERMINAL_SCHEME) return undefined;
		// The resource is /<workspace id>/<terminal instance id>; no terminal means no session.
		const instanceId = Number(uri.path.split("/").pop());
		if (!Number.isInteger(instanceId)) return undefined;
		const terminal = this.tracker.terminalById(instanceId);
		const session = terminal ? this.tracker.sessionIdOf(terminal) : undefined;
		if (!session) return undefined;
		const own = this.groups.ownColor(session);
		const group = this.groups.groupOf(session)?.color;
		const badge = own ? SESSION_BADGES[own] : undefined;
		if (!badge && !group) return undefined;
		const tooltip = [group ? `${colorLabel(group)}, from its group` : "", own ? `${colorLabel(own)}, this session's colour` : ""].filter(Boolean).join(" · ");
		return {
			badge,
			color: group ? new vscode.ThemeColor(group) : undefined,
			tooltip: tooltip || undefined,
		};
	}

	dispose(): void {
		this.changed.dispose();
	}
}
