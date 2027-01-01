# Changelog

## 0.8.1 — 2027-01-01

### Improved

- Turns that leave you nothing to decide finish a little sooner: Claude only prepares a next step when it has a question for you.
- In full screen on macOS, the sidebar shows Badger's logo where the traffic lights were.

### Fixed

- Claude's full closing message shows when a turn ends with a next-step question. Before, you could get only a short summary of it.
- A message you type after a next-step question no longer shows as your answer to it. The question stays in the chat, and an answer shows only when you press one of its buttons.

## 0.8.0 — 2026-12-28

### New

- **Attach any file** to a message: drop, paste or pick it. Claude gets it on the chat's machine and can read it without asking.
- **Next steps.** When a turn of work leaves you a decision, Claude ends it with a short recap and one question, with buttons that answer it in one press.
- **Suggested messages.** The empty composer shows a guess at what you'll say next. Press Enter to send it, or Tab to edit it first.
- **Move a chat to another folder** from its header. Claude is told it moved, and its side chats and child chats come along.
- **Check for Updates** in Settings → What's new, on Linux installs and in the Mac app.

### Improved

- When Claude uses a page in a preview, you can watch its cursor move, click and type.
- Copying or quoting across rendered Markdown in a chat gives you the Markdown it was written in.
- The changelog in Settings shows as formatted Markdown.

## 0.7.1 — 2026-12-21

### Improved

- You can pick Opus 5.6 and Sonnet 5.6 for a chat.

## 0.7.0 — 2026-12-21

### New

- **What's new.** Clicking Update shows what's changed before you restart, and Settings has the full history.

## 0.6.0 — 2026-12-21

### New

- **Open in your editor.** Open a chat's folder, or a file it touched, in your editor. In a browser on the hub's own machine, you can also show it in Finder.

### Improved

- New chats start in your home folder by default, instead of a `~/code` folder Badger made. `WORKSPACE_DIR` is gone.
- Idle chats are listed under the worktree they moved into, not the folder they started in.
- On macOS, terminals keep working after Badger quits: their host now runs under launchd, so Gatekeeper leaves it be.

### Fixed

- After you connect to a hub, the app can switch back to its own Badger, instead of finding something else on its port and giving up.
- On Linux, Badger won't install or update to a version its Node can't run on that machine. The installer says when libatomic1 is missing.

## 0.5.0 — 2026-12-20

### New

- **Badger for Linux.** One command installs it on x64 or arm64 without root. It runs as a systemd user service and updates itself.
- **Connections in the app.** Keep a list of Badgers to connect to, switch between them from the menu, and manage them on one page.

### Improved

- Long chats that have been compacted many times open and resize quickly. They're drawn one compaction at a time.

## 0.4.0 — 2026-12-12

### New

- Fable 5.2 and Haiku 5.5 are in the model picker.

### Fixed

- Replies that Claude Code dropped or replaced no longer show up in the chat, including for someone opening it later.
- The permission mode shown is the one that actually took effect. Modes Badger doesn't offer are ignored.
- When auto mode can't check a tool call, you're asked to approve it instead.

## 0.3.1 — 2026-12-08

### Fixed

- The app starts again. In 0.3.0, its server stopped at startup.

## 0.3.0 — 2026-12-08

### Improved

- A tool call's JSON stays highlighted while it streams, and tool rows no longer flicker during a turn.
- Links in terminals open without asking, and hovering one shows where it goes.

### Fixed

- The transcript stays at the bottom when you've only scrolled down or clicked in it.

## 0.2.0 — 2026-12-01

### New

- **Find in a chat** with ⌘F, including rows that are folded or cut off.
- **Fill the screen** with any panel. The chat header's button fills it with the chat.
- **Restart a machine's terminal host** from Settings.
- Previews work in the app. When a frame can't load, it says why instead of staying blank.

### Improved

- With something already in the composer, a quick action adds to it instead of sending.
- A finished background command shows the end of its output, and says when the start wasn't kept.
- True dark's buttons are rounded squares, and popup rows match the composer's corners.
- Notification clicks in the app are more reliable.

### Fixed

- The transcript can shrink again, and rows stay open for at least half a second.

## 0.1.3 — 2026-11-28

### New

- Check for updates and reload the page from the app's menu.

### Fixed

- In the app, a streaming transcript stays at the bottom without bouncing, and the page no longer bounces sideways.

## 0.1.2 — 2026-11-28

### New

- **Move or rename a folder** and its chats follow. If you moved one by hand, its chats can catch up.
- A new app icon, made for macOS 26.

### Fixed

- In Safari, the drag handle's cursor, the stuck bounce at the end of a scroll, and the lost bottom of the page.

## 0.1.1 — 2026-11-28

### Fixed

- The released app's windows look the same as a local build's, with macOS 26's corners and traffic lights.

## 0.1.0 — 2026-11-28

The first release: the macOS app, and the Docker image.

- **The full Claude Code** in your browser, on your own machine. Plan mode, auto mode, the model picker, images and queued messages, with your `CLAUDE.md`, settings, hooks, skills and MCP servers.
- **Terminals and previews** beside the chat. Claude can drive them and look into the page you have open.
- **A project board** of cards that hold chats from any repo, with the radar showing what needs you.
- **Runners** on other machines, so one hub can run chats next to each machine's files.
- **Worktrees, subagents and background tasks**, and permissions you can answer from any tab or your phone.
