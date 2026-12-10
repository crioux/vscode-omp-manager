import * as crypto from "node:crypto";
import * as path from "node:path";
import * as vscode from "vscode";
import { isWithin, normPath } from "./config";
import type { SessionGroups } from "./sessionGroups";
import type { SessionIndex, SessionInfo } from "./sessions";
import type { SessionState, TerminalTracker } from "./tracker";
import { refreshMinutes, showPace, type UsageService, visibleProviders, warnPercent } from "./usage";
import { worktreeFolders } from "./worktrees";

// One webview holds both sections. Separate VS Code views split the sidebar height
// between them and cannot size to content; here usage takes its natural height and
// the session list fills and scrolls in the rest.
const CSS = `
:root { color-scheme: light dark; --inset: 8px; --lane: 10px; }
html, body { height: 100%; }
/* VS Code's default webview style pads the body 20px; sections and the list reach the sidebar edges, as in native views. */
body { margin: 0; padding: 0; display: flex; flex-direction: column; overflow: hidden; font-family: var(--vscode-font-family); font-size: var(--vscode-font-size); color: var(--vscode-foreground); }
button { font: inherit; color: inherit; background: none; border: 0; cursor: pointer; }
.muted { color: var(--vscode-descriptionForeground); }
.error { color: var(--vscode-errorForeground); margin: 6px 0; }

section { display: flex; flex-direction: column; min-height: 0; }
section + section { border-top: 1px solid var(--vscode-sideBarSectionHeader-border, var(--vscode-panel-border, transparent)); }
#usage { flex: none; }
#sessions { flex: 1 1 auto; }
section.collapsed { flex: none; }
section.collapsed .body { display: none; }
.head { display: flex; align-items: center; gap: 2px; width: 100%; height: 22px; padding: 0 8px 0 2px; font-size: 11px; font-weight: 700; text-transform: uppercase; text-align: left; color: var(--vscode-sideBarSectionHeader-foreground, var(--vscode-foreground)); }
.head:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: -1px; }
.chev { flex: none; transition: transform .1s; }
section.collapsed .chev { transform: rotate(-90deg); }
/* Content ends where the list's scrollbar lane begins, so everything shares one right edge. */
.body { padding: 0 var(--lane) 10px var(--inset); }
#sessions .body { display: flex; flex-direction: column; flex: 1; min-height: 0; padding-bottom: 0; }
section.collapsed#sessions .body { display: none; }

.provider, .group { font-size: 11px; font-weight: 600; letter-spacing: .04em; text-transform: uppercase; color: var(--vscode-descriptionForeground); }
.provider { display: flex; align-items: center; gap: 2px; width: 100%; margin: 8px 0; padding: 1px 4px 1px 0; border-radius: 3px; text-align: left; }
.provider:focus-visible { outline: 1px solid var(--vscode-focusBorder); }
.provider .name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.provider.collapsed .chev { transform: rotate(-90deg); }
.limit { margin: 0 0 12px; }
.limit:last-child { margin-bottom: 2px; }
.row { display: flex; justify-content: space-between; margin-bottom: 5px; }
.bar { position: relative; height: 4px; border-radius: 2px; background: var(--vscode-editorWidget-border, rgba(128,128,128,.25)); overflow: hidden; }
.fill { height: 100%; background: var(--vscode-descriptionForeground); }
.fill.warn { background: var(--vscode-editorWarning-foreground); }
.fill.full { background: var(--vscode-errorForeground); }
/* Where usage would be at an even pace through the window. The sidebar-colored edges keep it visible on any fill color. */
.mark { position: absolute; top: 0; bottom: 0; width: 2px; margin-left: -1px; background: var(--vscode-foreground); box-shadow: 0 0 0 1px var(--vscode-sideBar-background, var(--vscode-editor-background)); }
.pace { font-size: 11px; margin-right: 6px; }
.pace.over { color: var(--vscode-editorWarning-foreground); }
.reset { display: flex; justify-content: space-between; gap: 8px; font-size: 11px; margin-top: 4px; }
/* The local time keeps its right-hand place when the countdown is hidden. */
.reset .at { margin-left: auto; }

.new { display: flex; align-items: center; gap: 8px; width: 100%; padding: 6px 4px; margin: 4px 0 8px; border-radius: 4px; text-align: left; }
.new:hover, .item:hover { background: var(--vscode-list-hoverBackground); }
.new svg { flex: none; }
.search { display: flex; align-items: center; gap: 6px; padding: 4px 6px; margin-bottom: 8px; border: 1px solid var(--vscode-input-border, transparent); background: var(--vscode-input-background); border-radius: 4px; }
.search:focus-within { border-color: var(--vscode-focusBorder); }
.search input { flex: 1; min-width: 0; border: 0; outline: 0; background: none; color: var(--vscode-input-foreground); font: inherit; }
/* The list reaches the right edge so its scrollbar sits there, as in native lists. The stable
   gutter is the lane width, so rows end on the same edge as the search box and the meters,
   whether or not the list scrolls. */
#list { flex: 1; min-height: 0; overflow-x: hidden; overflow-y: auto; scrollbar-gutter: stable; margin-right: calc(-1 * var(--lane)); padding-bottom: 12px; }
/* Native list scrollbars: 10px, square, no arrows or track, thumb shown while the list is hovered
   or scrolling. VS Code's default webview style sets scrollbar-color, which makes Chromium ignore these. */
html { scrollbar-color: auto; }
::-webkit-scrollbar { width: var(--lane); height: var(--lane); }
/* Chromium repaints a scrollbar only when its element's own style changes, so hover and scrolling
   set a variable on the list instead of matching the thumb. */
::-webkit-scrollbar-thumb { background-color: var(--thumb, transparent); }
#list:hover, #list.scrolling { --thumb: var(--vscode-scrollbarSlider-background); }
#list::-webkit-scrollbar-thumb:hover { background-color: var(--vscode-scrollbarSlider-hoverBackground); }
#list::-webkit-scrollbar-thumb:active { background-color: var(--vscode-scrollbarSlider-activeBackground); }
.item { display: flex; align-items: center; gap: 8px; width: 100%; padding: 5px 4px; border-radius: 4px; text-align: left; }
.item:focus-visible { outline: 1px solid var(--vscode-focusBorder); }
.title { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.detail { display: block; font-size: 11px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.time { flex: none; font-size: 11px; }
.dot { flex: none; width: 6px; height: 6px; border-radius: 50%; background: transparent; }
.dot.idle { background: var(--vscode-testing-iconPassed, #3fb950); }
/* Processing fades green, a question to the operator blue, a wait on subagents orange. */
.dot.working { background: var(--vscode-testing-iconPassed, #3fb950); animation: pulse 1.2s ease-in-out infinite; }
.dot.waiting { background: var(--vscode-terminal-ansiBlue, #2472c8); animation: pulse 1.2s ease-in-out infinite; }
.dot.subagents { background: var(--vscode-charts-orange, #d18616); animation: pulse 1.2s ease-in-out infinite; }
/* Resumed, and omp has not reported yet: it can take several seconds to boot and paint. */
.dot.launching { box-shadow: inset 0 0 0 1px var(--vscode-descriptionForeground); animation: pulse 1.2s ease-in-out infinite; }
@keyframes pulse { 50% { opacity: .3; } }
@media (prefers-reduced-motion: reduce) { .dot.working, .dot.waiting, .dot.subagents, .dot.launching { animation: none; } }
.group { display: flex; align-items: center; margin: 10px 0 4px; }
.group:first-child { margin-top: 0; }
.gtoggle { display: flex; align-items: center; gap: 2px; flex: 1; min-width: 0; padding: 1px 4px 1px 0; border-radius: 3px; text-align: left; white-space: nowrap; }
.gtoggle:focus-visible, .gnew:focus-visible { outline: 1px solid var(--vscode-focusBorder); }
.group.collapsed .chev { transform: rotate(-90deg); }
.label { display: flex; min-width: 0; }
/* A long folder path gives way before its last segment, which tells groups apart and ellipsizes only when it alone is too wide. */
.label span { overflow: hidden; text-overflow: ellipsis; }
.label span:last-child { flex: none; max-width: 100%; }
.count { margin-left: auto; padding-left: 8px; font-weight: 400; }
/* New session in this folder; shown while the header is hovered or the button has focus. */
.gnew { flex: none; display: flex; padding: 1px; border-radius: 3px; opacity: 0; }
.group:hover .gnew, .gnew:focus-visible { opacity: 1; }
.gnew:hover { background: var(--vscode-toolbar-hoverBackground); }
/* Group actions on a named group's header; shown while the header is hovered or focused. */
.gmenu { flex: none; display: flex; padding: 1px; border-radius: 3px; opacity: 0; }
.group:hover .gmenu, .gmenu:focus-visible { opacity: 1; }
.gmenu:hover { background: var(--vscode-toolbar-hoverBackground); }
/* Move this session to a group; shown while the row is hovered or focused. */
.gmove { flex: none; display: none; padding: 1px; border-radius: 3px; opacity: .8; }
.item:hover .gmove, .item:hover .gcolor, .item:focus .gmove, .item:focus .gcolor { display: flex; }
.gcolor { flex: none; display: none; padding: 1px; border-radius: 3px; opacity: .8; }
.gcolor:hover { opacity: 1; background: var(--vscode-toolbar-hoverBackground); }
.gmove:hover { opacity: 1; background: var(--vscode-toolbar-hoverBackground); }
/* Session groups: a colour dot on the header and a chip on coloured rows; --gcolor carries the theme colour. */
/* Colour markers are squares, so they cannot read as the round session-state dot. */
.gdot { flex: none; width: 8px; height: 8px; border-radius: 1px; margin-right: 4px; background: var(--gcolor, var(--vscode-descriptionForeground)); }
.cd { flex: none; width: 6px; height: 6px; border-radius: 1px; background: var(--gcolor, transparent); }
.group.dropover, .dropend.dropover, .item.dropover { outline: 1px dashed var(--vscode-focusBorder); outline-offset: 1px; border-radius: 3px; }
/* Reordering inside a group: a line marks where the row lands, so it does not look like a replacement. */
.item.dropbefore { box-shadow: inset 0 2px 0 0 var(--vscode-focusBorder); }
.item.dropafter { box-shadow: inset 0 -2px 0 0 var(--vscode-focusBorder); }
/* Blank space below the last group: dropping a session here ungroups it. */
.dropend { height: 16px; margin: 2px 0; }
`;

const CHEVRON_SVG = `<svg class="chev" width="16" height="16" viewBox="0 0 16 16" fill="currentColor"><path d="M7.976 10.072l4.357-4.357.62.618L8.284 11h-.618L3 6.333l.619-.618 4.357 4.357z"/></svg>`;
const PLUS_SVG = `<svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor"><path d="M14 7v1H8v6H7V8H1V7h6V1h1v6h6z"/></svg>`;
const MORE_SVG = `<svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor"><path d="M4 8a1 1 0 1 1-2 0 1 1 0 0 1 2 0zm5 0a1 1 0 1 1-2 0 1 1 0 0 1 2 0zm5 0a1 1 0 1 1-2 0 1 1 0 0 1 2 0z"/></svg>`;
const COLOR_SVG = `<svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor"><path d="M8 2a6 6 0 1 0 0 12A6 6 0 0 0 8 2zm0 1a5 5 0 1 1 0 10A5 5 0 0 1 8 3z"/><circle cx="8" cy="8" r="2.5"/></svg>`;
const MOVE_SVG = `<svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor"><path d="M6.5 2h-5L1 2.5v11l.5.5H8v-1H2V3h4.29l.85.85.36.15H14v3h1V3.5l-.5-.5H7.71l-.85-.85L6.5 2z"/><path d="M12 8v2h-2v1h2v2h1v-2h2V10h-2V8h-1z"/></svg>`;
const SEARCH_SVG = `<svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" class="muted"><path d="M15.25 14.19l-4.07-4.07a5.5 5.5 0 1 0-1.06 1.06l4.07 4.07 1.06-1.06zM6.5 11a4.5 4.5 0 1 1 0-9 4.5 4.5 0 0 1 0 9z"/></svg>`;

const BODY = `
<section id="usage">
	<button class="head" data-section="usage" aria-expanded="true">${CHEVRON_SVG}<span>Account &amp; Usage</span></button>
	<div class="body" id="usage-body"></div>
</section>
<section id="sessions">
	<button class="head" data-section="sessions" aria-expanded="true">${CHEVRON_SVG}<span>Session Manager</span></button>
	<div class="body">
		<button class="new" id="new">${PLUS_SVG}<span>New session</span></button>
		<div class="search">${SEARCH_SVG}<input id="q" placeholder="Search sessions" aria-label="Search sessions"></div>
		<div id="list"></div>
	</div>
</section>`;

const SCRIPT = `
const vscode = acquireVsCodeApi();
const CHEVRON = ${JSON.stringify(CHEVRON_SVG)}, PLUS = ${JSON.stringify(PLUS_SVG.replace('width="16" height="16"', 'width="14" height="14"'))}, MOVE = ${JSON.stringify(MOVE_SVG)}, MORE = ${JSON.stringify(MORE_SVG)}, COLOR = ${JSON.stringify(COLOR_SVG)};
function esc(s) { return String(s).replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c])); }
/** Theme colour id to its webview CSS variable, e.g. terminal.ansiBlue → --vscode-terminal-ansiBlue. */
function colorVar(id) { return "--vscode-" + id.replace(/\\./g, "-"); }
function ago(ms) {
	const s = Math.max(0, (Date.now() - ms) / 1000);
	if (s < 60) return "now";
	if (s < 3600) return Math.floor(s / 60) + "m";
	if (s < 86400) return Math.floor(s / 3600) + "h";
	if (s < 604800) return Math.floor(s / 86400) + "d";
	return new Date(ms).toLocaleDateString();
}
function until(ms) {
	const m = Math.max(1, Math.ceil((ms - Date.now()) / 60000));
	const d = Math.floor(m / 1440), h = Math.floor((m % 1440) / 60), min = m % 60;
	if (d) return d + "d" + (h ? " " + h + "h" : "");
	if (h) return h + "h" + (min ? " " + min + "m" : "");
	return min + "m";
}
// Local wall-clock reset time; adds the weekday once the reset is not today.
function resetAt(ms) {
	const d = new Date(ms);
	const time = d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
	return d.toDateString() === new Date().toDateString() ? time : d.toLocaleDateString([], { weekday: "short" }) + " " + time;
}

// Collapse state survives the webview being hidden and restored.
const state = vscode.getState() || { collapsed: {} };
function applyCollapsed() {
	for (const head of document.querySelectorAll(".head")) {
		const id = head.dataset.section, collapsed = !!state.collapsed[id];
		document.getElementById(id).classList.toggle("collapsed", collapsed);
		head.setAttribute("aria-expanded", String(!collapsed));
	}
}
for (const head of document.querySelectorAll(".head")) {
	head.addEventListener("click", () => {
		state.collapsed[head.dataset.section] = !state.collapsed[head.dataset.section];
		vscode.setState(state);
		applyCollapsed();
	});
}
applyCollapsed();

const usageBody = document.getElementById("usage-body");
let usage, warnPercent, resetDisplay, showPace;
function renderUsage() {
	if (!usage) { usageBody.innerHTML = '<div class="muted">Loading usage…</div>'; return; }
	let html = usage.error ? '<div class="error">' + esc(usage.error) + '</div>' : "";
	if (!usage.providers.length && !usage.error) html += '<div class="muted">No usage data. Log in with omp first.</div>';
	const now = Date.now();
	for (const p of usage.providers) {
		const collapsed = !!state.providers[p.name];
		// A collapsed account still shows its highest usage.
		const top = Math.max(0, ...p.limits.map(l => l.usedPercent));
		html += '<button class="provider' + (collapsed ? " collapsed" : "") + '" data-provider="' + esc(p.name) + '" aria-expanded="' + !collapsed + '">' + CHEVRON
			+ '<span class="name">' + esc(p.name) + '</span>' + (collapsed ? '<span class="count">' + top + '%</span>' : "") + '</button>';
		if (collapsed) continue;
		for (const l of p.limits) {
			const cls = l.usedPercent >= 100 || l.status === "exhausted" ? "full" : l.usedPercent >= warnPercent ? "warn" : "";
			// Matches paceHeadroom in usage.ts.
			const elapsed = showPace && l.resetsAt && l.windowMs ? Math.min(Math.max((now - (l.resetsAt - l.windowMs)) / l.windowMs, 0), 1) * 100 : null;
			const headroom = elapsed === null ? null : Math.round(elapsed - l.usedPercent);
			const pace = headroom === null ? "" : headroom >= 0
				? '<span class="pace muted">' + headroom + '% under pace</span>'
				: '<span class="pace over">' + -headroom + '% over pace</span>';
			html += '<div class="limit"><div class="row"><span>' + esc(l.label) + '</span><span>' + pace + l.usedPercent + '%</span></div>'
				+ '<div class="bar"><div class="fill ' + cls + '" style="width:' + l.usedPercent + '%"></div>'
				+ (elapsed === null ? "" : '<div class="mark" style="left:' + elapsed + '%"></div>') + '</div>'
				+ (l.resetsAt ? '<div class="reset muted">'
					+ (resetDisplay !== "time" ? '<span>Resets in ' + until(l.resetsAt) + '</span>' : "")
					+ (resetDisplay !== "countdown" ? '<span class="at">' + resetAt(l.resetsAt) + '</span>' : "")
					+ '</div>' : "")
				+ '</div>';
		}
	}
	usageBody.innerHTML = html;
}
// Collapsed accounts by name.
state.providers = state.providers || {};
usageBody.addEventListener("click", e => {
	const head = e.target.closest(".provider");
	if (!head) return;
	const name = head.dataset.provider;
	if (state.providers[name]) delete state.providers[name];
	else state.providers[name] = true;
	vscode.setState(state);
	renderUsage();
});

const list = document.getElementById("list");
const q = document.getElementById("q");
let items = null, groupBy, groups = [];
function group(ms) {
	const now = new Date();
	const day = 86400000, start = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
	if (ms >= start) return "Today";
	if (ms >= start - day) return "Yesterday";
	if (ms >= start - 6 * day) return "This week";
	return "Older";
}
const STATE_LABEL = { launching: "open, starting", idle: "open, idle", working: "open, working", subagents: "open, on subagents", waiting: "open, needs input" };
// Collapsed groups by key; ignored while searching so every match shows.
state.groups = state.groups || {};
function headHtml(key, label, count, collapsed, cwd) {
	if (groupBy === "none") return "";
	const cut = Math.max(0, label.lastIndexOf("/"), label.lastIndexOf("\\\\"));
	return '<div class="group' + (collapsed ? " collapsed" : "") + '">'
		+ '<button class="gtoggle" tabindex="-1" data-group="' + esc(key) + '" aria-expanded="' + !collapsed + '" title="' + esc(label) + '">' + CHEVRON
		+ '<span class="label"><span>' + esc(label.slice(0, cut)) + '</span><span>' + esc(label.slice(cut)) + '</span></span>'
		+ '<span class="count">' + count + '</span></button>'
		+ (cwd ? '<button class="gnew" data-cwd="' + esc(cwd) + '" title="New session in ' + esc(label) + '" aria-label="New session in ' + esc(label) + '">' + PLUS + '</button>' : "")
		+ '</div>';
}
function groupHtml(key, label, members, detail, cwd) {
	const collapsed = !searching && !!state.groups[key];
	return headHtml(key, label, members.length, collapsed, cwd) + (collapsed ? "" : members.map(s => rowHtml(s, detail(s))).join(""));
}
let searching = false;
function rowHtml(s, detail) {
	const ctx = { webviewSection: "session", file: s.file, id: s.id, group: s.groupId || "", sessionOpen: !!s.state, preventDefaultContextMenuItems: true };
	return '<button class="item" tabindex="-1" draggable="true" data-file="' + esc(s.file) + '" data-id="' + esc(s.id) + '" data-vscode-context="' + esc(JSON.stringify(ctx)) + '"'
		+ ' title="' + esc(s.title) + (s.state ? " (" + STATE_LABEL[s.state] + ")" : "") + '">'
		+ '<span class="dot' + (s.state ? " " + s.state : "") + '"></span>'
		+ '<span class="title">' + esc(s.title) + (detail ? '<span class="detail muted">' + esc(detail) + '</span>' : "") + '</span>'
		+ (s.color ? '<span class="cd" style="--gcolor: var(' + colorVar(s.color) + ')"></span>' : "")
		+ '<span class="gmove" title="Move to group…" aria-label="Move to group">' + MOVE + '</span>'
		+ '<span class="gcolor" title="Set tab color…" aria-label="Set tab color">' + COLOR + '</span>'
		+ '<span class="time muted">' + ago(s.time) + '</span></button>';
}
// A named group: its own colour, a drop target for sessions, and a drag handle for reordering.
function namedHeadHtml(g, count) {
	const key = "sg:" + g.id;
	const collapsed = !searching && !!state.groups[key];
	const ctx = { webviewSection: "group", group: g.id, groupName: g.name, preventDefaultContextMenuItems: true };
	return '<div class="group named' + (collapsed ? " collapsed" : "") + '" draggable="true" data-group-id="' + esc(g.id) + '" data-drop-group="' + esc(g.id) + '"'
		+ ' data-vscode-context="' + esc(JSON.stringify(ctx)) + '"' + (g.color ? ' style="--gcolor: var(' + colorVar(g.color) + ')"' : "") + '>'
		+ '<button class="gtoggle" tabindex="-1" data-group="' + esc(key) + '" aria-expanded="' + !collapsed + '" title="' + esc(g.name) + '">' + CHEVRON
		+ (g.color ? '<span class="gdot"></span>' : '') + '<span class="label"><span>' + esc(g.name) + '</span></span><span class="count">' + count + '</span></button>'
		+ '<span class="gmenu" title="Group actions…" aria-label="Group actions">' + MORE + '</span></div>';
}
function renderSessions() {
	if (items === null) { list.innerHTML = '<div class="muted">Loading…</div>'; return; }
	const needle = q.value.trim().toLowerCase();
	searching = !!needle;
	const matched = needle ? items.filter(s => (s.title + " " + s.detail).toLowerCase().includes(needle)) : items;
	if (!matched.length) { list.innerHTML = '<div class="muted">' + (items.length ? "No matching sessions" : "No sessions yet") + '</div>'; return; }
	// Named groups hold their members whether open or closed; everything else keeps the
	// old layout: open sessions first, then the configured date or folder grouping.
	const open = [];
	const named = new Map(groups.map(g => [g.id, []]));
	const rest = new Map();
	for (const s of matched) {
		if (s.groupId && named.has(s.groupId)) { named.get(s.groupId).push(s); continue; }
		if (s.state) { open.push(s); continue; }
		const g = groupBy === "none" ? "" : groupBy === "folder" ? s.folder : group(s.time);
		const members = rest.get(g);
		if (members) members.push(s);
		else rest.set(g, [s]);
	}
	// Live sessions re-render this list about once a second; keep keyboard focus on the same row or header.
	const active = document.activeElement;
	const focused = active && active.classList.contains("item") ? "f:" + active.dataset.file : active && active.classList.contains("gtoggle") ? "g:" + active.dataset.group : null;
	const openCollapsed = !searching && !!state.groups.open;
	// Named groups come first, in their manual order; Open and the date/folder groups follow.
	let html = "";
	for (const g of groups) {
		const members = named.get(g.id) || [];
		if (!members.length) continue;
		html += namedHeadHtml(g, members.length) + (searching || !state.groups["sg:" + g.id] ? members.map(s => rowHtml(s, s.detail)).join("") : "");
	}
	if (open.length || groups.length) {
		html += '<div class="group' + (openCollapsed ? " collapsed" : "") + '" data-drop-group="open">'
			+ '<button class="gtoggle" tabindex="-1" data-group="open" aria-expanded="' + !openCollapsed + '" title="Open">' + CHEVRON
			+ '<span class="label"><span>Open</span></span><span class="count">' + open.length + '</span></button></div>'
			+ (openCollapsed ? "" : open.map(s => rowHtml(s, s.detail)).join(""));
	}
	// A folder header already names the folder each row's detail would repeat, and can start a session there.
	for (const [label, members] of rest) {
		html += groupBy === "folder"
			? groupHtml("folder:" + label, label, members, () => "", members[0].cwd)
			: groupHtml(groupBy + ":" + label, label, members, s => s.detail);
	}
	html += '<div class="dropend" data-drop-group="open" title="Drop a session here to remove it from its group"></div>';
	list.innerHTML = html;
	const rows = navRows();
	const again = focused === null ? undefined : rows.find(r => (r.classList.contains("item") ? "f:" + r.dataset.file : "g:" + r.dataset.group) === focused);
	// One row is tabbable (roving tabindex); arrows move between rows and group headers.
	if (rows.length) (again || rows[0]).tabIndex = 0;
	if (again) again.focus({ preventScroll: true });
}
function navRows() { return [...list.querySelectorAll(".item, .gtoggle")]; }
function focusRow(row) {
	for (const r of list.querySelectorAll('.item[tabindex="0"], .gtoggle[tabindex="0"]')) r.tabIndex = -1;
	row.tabIndex = 0;
	row.focus();
}
document.getElementById("new").addEventListener("click", () => vscode.postMessage({ type: "new" }));
list.addEventListener("click", e => {
	const add = e.target.closest(".gnew");
	if (add) { vscode.postMessage({ type: "new", cwd: add.dataset.cwd }); return; }
	const menu = e.target.closest(".gmenu");
	if (menu) {
		const head = menu.closest("[data-group-id]");
		if (head) vscode.postMessage({ type: "group-actions", group: head.dataset.groupId });
		return;
	}
	const toggle = e.target.closest(".gtoggle");
	if (toggle) {
		// Collapse only applies outside a search.
		if (searching) return;
		const key = toggle.dataset.group;
		if (state.groups[key]) delete state.groups[key];
		else state.groups[key] = true;
		vscode.setState(state);
		renderSessions();
		return;
	}
	const color = e.target.closest(".gcolor");
	if (color) {
		const item = color.closest(".item");
		if (item) vscode.postMessage({ type: "color", id: item.dataset.id });
		return;
	}
	const move = e.target.closest(".gmove");
	if (move) {
		const item = move.closest(".item");
		if (item) vscode.postMessage({ type: "move", id: item.dataset.id });
		return;
	}
	const el = e.target.closest(".item");
	if (el) vscode.postMessage({ type: "open", file: el.dataset.file });
});
list.addEventListener("keydown", e => {
	const rows = navRows();
	const i = rows.indexOf(document.activeElement);
	if (i < 0) return;
	let next;
	if (e.key === "ArrowDown") next = rows[i + 1];
	else if (e.key === "ArrowUp") next = i > 0 ? rows[i - 1] : q;
	else if (e.key === "Home") next = rows[0];
	else if (e.key === "End") next = rows[rows.length - 1];
	else if (e.key === "Escape") next = q;
	else if ((e.key === "ArrowLeft" || e.key === "ArrowRight") && rows[i].classList.contains("gtoggle")) {
		// Like a tree: left collapses a header, right expands it.
		if ((rows[i].getAttribute("aria-expanded") === "true") === (e.key === "ArrowLeft")) rows[i].click();
		e.preventDefault();
		return;
	}
	else return;
	e.preventDefault();
	if (next === q) q.focus();
	else if (next) focusRow(next);
});
q.addEventListener("keydown", e => {
	if (!list.querySelector(".item, .gtoggle")) return;
	if (e.key === "ArrowDown") { e.preventDefault(); focusRow(navRows()[0]); }
	else if (e.key === "Enter" && list.querySelector(".item")) { e.preventDefault(); list.querySelector(".item").click(); }
});
q.addEventListener("input", renderSessions);
// Drag and drop: rows move between groups (or out of them), group headers reorder.
let dragging = null;
function clearDrop() { for (const el of list.querySelectorAll(".dropover, .dropbefore, .dropafter")) el.classList.remove("dropover", "dropbefore", "dropafter"); }
/** What is under the pointer: the row (reorder or assign), or the header/footer (assign, ungroup, group reorder). */
function dropSpot(e) {
	const row = e.target.closest(".item");
	const target = e.target.closest("[data-drop-group], .dropend");
	const dragged = dragging && dragging.kind === "session" && items ? items.find(s => s.id === dragging.id) : undefined;
	const over = row && items ? items.find(s => s.id === row.dataset.id) : undefined;
	// Same group: the row lands between rows, so the feedback is a line, not an outline.
	const reorder = !!(dragged && over && over.id !== dragged.id && over.groupId && over.groupId === dragged.groupId);
	const box = row ? row.getBoundingClientRect() : undefined;
	return { row, target, reorder, after: !!box && e.clientY > box.top + box.height / 2 };
}
list.addEventListener("dragstart", e => {
	// Rows sit inside their group's element, so the row wins over the enclosing header.
	const row = e.target.closest(".item");
	const head = row ? null : e.target.closest(".group[draggable]");
	if (head) { dragging = { kind: "group", id: head.dataset.groupId }; }
	else {
		if (!row) return;
		dragging = { kind: "session", id: row.dataset.id };
	}
	e.dataTransfer.effectAllowed = "move";
	e.dataTransfer.setData("text/plain", dragging.id);
});
list.addEventListener("dragend", () => { dragging = null; clearDrop(); });
list.addEventListener("dragover", e => {
	const { row, target, reorder, after } = dropSpot(e);
	const over = row || target;
	if (!over || !dragging) return;
	if (dragging.kind === "group" && (!target || target.dataset.dropGroup === "open")) return;
	e.preventDefault();
	e.dataTransfer.dropEffect = "move";
	clearDrop();
	// Hovering the row being dragged says nothing about where it would land.
	if (dragging.kind === "session" && row && row.dataset.id === dragging.id) return;
	if (reorder) row.classList.add(after ? "dropafter" : "dropbefore");
	else over.classList.add("dropover");
});
list.addEventListener("dragleave", e => {
	const over = e.target.closest(".item, [data-drop-group], .dropend");
	if (over) over.classList.remove("dropover", "dropbefore", "dropafter");
});
list.addEventListener("drop", e => {
	const { row, target, reorder, after } = dropSpot(e);
	if ((!target && !row) || !dragging) return;
	e.preventDefault();
	clearDrop();
	const into = target ? target.dataset.dropGroup : undefined;
	if (dragging.kind === "session") {
		const over = row && items ? items.find(s => s.id === row.dataset.id) : undefined;
		if (reorder && over) {
			const ids = items.filter(s => s.groupId === over.groupId).map(s => s.id);
			const from = ids.indexOf(dragging.id);
			if (from >= 0) {
				ids.splice(from, 1);
				ids.splice(ids.indexOf(over.id) + (after ? 1 : 0), 0, dragging.id);
				if (ids.indexOf(dragging.id) !== from) vscode.postMessage({ type: "group-order", group: over.groupId, ids });
			}
		} else if (over && over.groupId) {
			vscode.postMessage({ type: "session-group", id: dragging.id, group: over.groupId });
		} else if (!into || into === "open") vscode.postMessage({ type: "session-ungroup", id: dragging.id });
		else vscode.postMessage({ type: "session-group", id: dragging.id, group: into });
	} else if (dragging.kind === "group" && target && into && into !== "open" && into !== dragging.id) {
		vscode.postMessage({ type: "group-move", id: dragging.id, over: into, after });
	}
	dragging = null;
});
// Like native lists, the scrollbar thumb shows while the list is hovered or scrolling.
let scrollEnd;
list.addEventListener("scroll", () => {
	list.classList.add("scrolling");
	clearTimeout(scrollEnd);
	scrollEnd = setTimeout(() => list.classList.remove("scrolling"), 800);
});

window.addEventListener("message", e => {
	if (e.data.type === "usage") { ({ snapshot: usage, warnPercent, resetDisplay, showPace } = e.data); renderUsage(); }
	else if (e.data.type === "sessions") { ({ items, groupBy, groups } = e.data); renderSessions(); }
});
setInterval(() => { renderUsage(); renderSessions(); }, 60000);
renderUsage();
renderSessions();
vscode.postMessage({ type: "ready" });
`;

interface SessionItem {
	file: string;
	id: string;
	title: string;
	detail: string;
	/** Modified or created time, per `omp.sessions.sortBy`: the row shows it and date groups use it. */
	time: number;
	/** Group label when grouping by folder. */
	folder?: string;
	/** Where the session ran; a folder group's new-session button starts there. */
	cwd: string;
	/** Set only for sessions open in a terminal; "launching" until omp first reports. */
	state?: SessionState | "launching";
	/** The session group this session belongs to, if any. */
	groupId?: string;
	/** Effective tab colour: the session's own, else its group's. */
	color?: string;
}

/** A workspace root goes by its name; anything else by the path its row shows as detail. */
function folderLabel(folder: vscode.WorkspaceFolder | undefined, rel: string, roots: number): string {
	if (!folder) return rel;
	if (!rel) return folder.name;
	// Each root can have a subfolder of the same name.
	return roots > 1 ? path.join(folder.name, rel) : rel;
}

/**
 * The sessions to list: started in or under the open workspace folders or the same folders in
 * their repositories' other git worktrees (every session with scope "all" or when no folder is
 * open), empty ones only with showEmpty, newest first by sortBy.
 */
export function workspaceSessions(index: SessionIndex): SessionInfo[] {
	const config = vscode.workspace.getConfiguration("omp");
	const all = config.get<string>("sessions.scope", "workspace") === "all";
	const folders = all ? [] : (vscode.workspace.workspaceFolders?.flatMap((f) => worktreeFolders(f.uri.fsPath)) ?? []);
	const showEmpty = config.get<boolean>("sessions.showEmpty", false);
	const sessions = index.list().filter((s) => (showEmpty || !s.empty) && (!folders.length || folders.some((f) => isWithin(s.cwd, f))));
	// The index lists by modified time already.
	if (config.get<string>("sessions.sortBy", "modified") === "created") sessions.sort((a, b) => b.created - a.created);
	return sessions;
}

export class OmpViewProvider implements vscode.WebviewViewProvider, vscode.Disposable {
	private view: vscode.WebviewView | undefined;
	private sessionsDirty = true;
	/** The last posted session list, minus its times: live sessions rewrite those every second. */
	private lastSessions: string | undefined;
	private usageTimer: NodeJS.Timeout | undefined;
	private readonly subs: vscode.Disposable[] = [];

	constructor(
		private readonly index: SessionIndex,
		private readonly tracker: TerminalTracker,
		private readonly usage: UsageService,
		private readonly groups: SessionGroups,
		/** `cwd`: set when started from a folder group's header. */
		private readonly onNew: (cwd?: string) => void,
		/** Asks which group the session joins, from the row's move button. */
		private readonly onMove: (id: string) => void,
		/** Rename, colour, or delete a group, from its header's actions button. */
		private readonly onGroupActions: (id: string) => void,
		/** Opens the session colour picker, from the row's colour button. */
		private readonly onColorSession: (id: string) => void,
	) {
		this.subs.push(
			usage.onDidChange(() => this.postUsage()),
			index.onDidChange(() => this.refreshSessions()),
			tracker.onDidChange(() => this.refreshSessions()),
			groups.onDidChange(() => this.refreshSessions()),
			vscode.workspace.onDidChangeWorkspaceFolders(() => this.refreshSessions()),
			vscode.workspace.onDidChangeConfiguration((e) => {
				if (e.affectsConfiguration("omp.usage.refreshMinutes")) this.scheduleUsage();
				if (e.affectsConfiguration("omp.usage")) this.postUsage();
				if (e.affectsConfiguration("omp.sessions")) this.refreshSessions();
			}),
		);
	}

	resolveWebviewView(view: vscode.WebviewView): void {
		this.view = view;
		this.lastSessions = undefined;
		const nonce = crypto.randomBytes(16).toString("base64");
		view.webview.options = { enableScripts: true };
		view.webview.html = `<!DOCTYPE html><html><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
<style>${CSS}</style></head><body>${BODY}<script nonce="${nonce}">${SCRIPT}</script></body></html>`;
		view.webview.onDidReceiveMessage((m) => {
			if (m?.type === "ready") {
				// Hiding the view reloads the webview, which starts empty again: post even when nothing changed.
				this.lastSessions = undefined;
				this.postUsage();
				this.refreshSessions(true);
			} else if (m?.type === "new") this.onNew(typeof m.cwd === "string" ? m.cwd : undefined);
			else if (m?.type === "open" && typeof m.file === "string") this.open(m.file);
			else if (m?.type === "move" && typeof m.id === "string") this.onMove(m.id);
			else if (m?.type === "color" && typeof m.id === "string") this.onColorSession(m.id);
			else if (m?.type === "group-actions" && typeof m.group === "string") this.onGroupActions(m.group);
			else if (m?.type === "group-order" && typeof m.group === "string" && Array.isArray(m.ids)) this.groups.reorderInGroup(m.group, m.ids.filter((id: unknown) => typeof id === "string"));
			else if (m?.type === "session-group" && typeof m.id === "string" && typeof m.group === "string") this.groups.assign(m.id, m.group);
			else if (m?.type === "session-ungroup" && typeof m.id === "string") this.groups.unassign(m.id);
			else if (m?.type === "group-move" && typeof m.id === "string" && typeof m.over === "string" && typeof m.after === "boolean") this.moveGroup(m.id, m.over, m.after);
		});
		view.onDidChangeVisibility(() => {
			this.scheduleUsage();
			if (!view.visible) return;
			// VS Code drops the webview's DOM while the view is hidden, and the list starts at
			// "Loading...": post it again even when no session changed in the meantime.
			this.lastSessions = undefined;
			this.refreshSessions();
		});
		view.onDidDispose(() => {
			this.view = undefined;
			this.lastSessions = undefined;
			this.scheduleUsage();
		});
		this.scheduleUsage();
	}

	/** Polls usage only while the view is visible; refreshes on reveal when stale. */
	private scheduleUsage(): void {
		clearInterval(this.usageTimer);
		this.usageTimer = undefined;
		if (!this.view?.visible) return;
		const minutes = refreshMinutes();
		const age = Date.now() - (this.usage.current?.fetchedAt ?? 0);
		if (age > 60_000) void this.usage.refresh();
		this.usageTimer = setInterval(() => void this.usage.refresh(), minutes * 60_000);
	}

	private postUsage(): void {
		if (!this.view) return;
		const snapshot = this.usage.current;
		void this.view.webview.postMessage({
			type: "usage",
			snapshot: snapshot && { ...snapshot, providers: visibleProviders(snapshot.providers) },
			warnPercent: warnPercent(),
			resetDisplay: vscode.workspace.getConfiguration("omp").get<string>("usage.resetDisplay", "both"),
			showPace: showPace(),
		});
	}

	refreshSessions(force = false): void {
		if (!this.view || (!this.view.visible && !force)) {
			this.sessionsDirty = true;
			return;
		}
		this.sessionsDirty = false;
		// The first call waits for the initial scan, which yields to the extension host as it goes.
		void this.index.ensure().then(() => this.postSessions());
	}

	private postSessions(): void {
		if (!this.view) return;
		const config = vscode.workspace.getConfiguration("omp");
		const max = Math.max(1, config.get<number>("sessions.maxShown", 300));
		const groupBy = config.get<string>("sessions.groupBy", "date");
		const sortBy = config.get<string>("sessions.sortBy", "modified") === "created" ? "created" : "modified";
		const open = this.tracker.openSessions();
		const folders = vscode.workspace.workspaceFolders ?? [];
		const items: SessionItem[] = [];
		for (const s of workspaceSessions(this.index)) {
			const live = open.get(normPath(s.file));
			// Open sessions always show, however old.
			if (items.length >= max && !live) continue;
			// Sessions from a subfolder (worktrees, scratch dirs) show where they ran.
			const folder = folders.find((f) => isWithin(s.cwd, f.uri.fsPath));
			const rel = folder ? path.relative(folder.uri.fsPath, s.cwd) : s.cwd;
			const state = live ? (live.launching ? "launching" : (live.state ?? "idle")) : undefined;
			const group = this.groups.groupOf(s.id);
			const item: SessionItem = { file: s.file, id: s.id, title: s.title, detail: rel, time: s[sortBy], cwd: s.cwd, state };
			if (groupBy === "folder") item.folder = folderLabel(folder, rel, folders.length);
			if (group) item.groupId = group.id;
			const color = this.groups.colorOf(s.id);
			if (color) item.color = color;
			items.push(item);
		}
		// The webview renders group members in list order, so hand it the manual order.
		const ordered = this.groups.order(items, (s) => s.id);
		const groups = this.groups.groups();
		// A running omp rewrites its session file about once a second, which changes only the
		// row's time. Rebuilding the whole list for that churns the renderer, so skip it: the
		// webview's minute timer refreshes the times, and any other change posts again.
		const signature = JSON.stringify({ items: ordered.map(({ time: _time, ...rest }) => rest), groupBy, groups });
		if (signature === this.lastSessions) return;
		this.lastSessions = signature;
		void this.view.webview.postMessage({ type: "sessions", items: ordered, groupBy, groups });
	}

	/** Applies a header drag: `id` lands before or after `over` in the manual order. */
	private moveGroup(id: string, over: string, after: boolean): void {
		const ids = this.groups.groups().map((g) => g.id).filter((g) => g !== id);
		const at = ids.indexOf(over);
		if (at < 0) return;
		ids.splice(at + (after ? 1 : 0), 0, id);
		this.groups.reorder(ids);
	}

	private open(file: string): void {
		const info = this.index.find(file);
		void this.tracker.open({ sessionFile: file, cwd: info?.cwd });
	}

	dispose(): void {
		clearInterval(this.usageTimer);
		for (const s of this.subs) s.dispose();
	}
}
