# Changelog

## 0.1.0

First release as OMP Code, a fork of [OMP Session Manager](https://github.com/MYSTRAVIL/vscode-omp-manager) 0.6.1 by MYSTRAVIL. Its extension id is `crioux.omp-code`: uninstall `mystravil.omp-manager` before installing it, or both restore your sessions.

- Session groups: named, coloured groups that hold sessions whether they are open or closed. Assign a session from its row or by dragging it onto a group, reorder sessions inside a group and groups in the list by dragging, and set a colour per group or per session. A group's sessions share one editor group (`omp.terminalTabsPerGroup`), and their terminal tabs take its colour.
- A resumed session rejoins its group, with its colour and place, also in a window that VS Code gave new workspace storage, such as an untitled workspace saved to a file. A session omp moves to a new file keeps its place.
- Tab titles: `omp.terminalSessionTitle` shows each session's title and the OMP icon in its tab, `omp.terminalTitleCollapse` shortens unfocused titles, `omp.terminalTabDescription` hides the working-folder subtitle, and `omp.terminalTabGroup` picks the editor group a new session opens in.
- Status: a session waiting on subagents it spawned shows an orange pulsing dot, one processing a prompt a green pulsing dot, and one waiting on your answer, approval, or plan review a blue pulsing dot.
- The session list shows only the newest file of a conversation omp moved to a new file, instead of one row per file.
- Crash recovery: a window ends omp processes left behind by a window that crashed or was reopened, at startup and every ten seconds after, then restores their sessions instead of forking them. A session another live window runs is left to that window.
- `omp.terminalHyperlinks`, off by default, launches omp without OSC 8 hyperlinks. VS Code's terminal keeps a marker for every redraw of a link without an id, and a long-running session built up enough of them to freeze the window ([xterm.js#6303](https://github.com/xtermjs/xterm.js/issues/6303)).
- Fixes: dragging a session inside a group that has members the sidebar does not show; the session list staying on "Loading..." after switching sidebar views; the sidebar rebuilding the whole list every time a running session wrote its file.
