# Changelog

## Unreleased

### Added
- Folder picker: `/create` and `/link` without a path browse `WORKSPACE_ROOTS` with buttons (open, up, pages, ✅ select; 🔗 marks folders that already have a project). `/create` names the project after the folder. Tested with a fake Telegram API; not yet tried with the real bot.

### Changed
- `/create <name>` no longer creates `<first root>/<name>` right away: it opens the picker, where ➕ creates that folder in the place you are browsing. `/create <name> <path>` works as before.
- `/create` checks the project name before it creates a folder or topic.

## 0.4.0 — 2026-12-20 (Phase 4 — context)

### Added
- `/mode` without arguments shows one button per mode with a one-line description; a tap switches at once (`/mode <name>` still asks to confirm). Confirm buttons (`/mode`, `/archive`, `/delete`) now only work in the project's own topic. Tested.
- `/delete` (inside the project's topic, with confirmation): removes the project and everything the bot stored for it (sessions, tasks, schedules, approvals, inbox files) and deletes its forum topic. The working directory and Claude's own transcripts are kept; the audit log keeps a `project.delete` entry. Refused while a task runs and when tapped from another topic. If the bot lacks the "manage topics" right, the data is still removed and it asks you to delete the topic by hand. Tested with the fake Telegram API; not yet run against the real group.
- `/prompt <text>` | `/prompt` | `/prompt off`: per-project instructions (≤ 2000 chars) appended to Claude's system prompt via `--append-system-prompt`. Takes effect in a new session (`/new`): Claude Code snapshots the system prompt per conversation and reuses it verbatim on `--resume`, which is what keeps the prompt cache warm. Tested (args, queue, bot).
- Runs pass `--exclude-dynamic-system-prompt-sections`: cwd/git status move into the first user message, so the system-prompt prefix is identical across projects and shares cache. Flag accepted by Claude Code 2.1.353 (checked with an `initialize` call); actual cache-hit gain not measured.

## 0.3.1 — 2026-12-20 (Phase 2 — acceptance)

### Verified
- Acceptance run against the real bot and forum group (driven by the user from Telegram, checked against MongoDB): status/help, `/create`, task + status card, approval buttons (15 approved, 2 rejected, 1 expired), ⏹/`/stop`, `/new`/`/sessions`/resume, queue with `/pause`/`/continue`, image prompt, `/dashboard`/`/usage`/`/logs`, restart → `interrupted` with no automatic re-run, `/backup`, `/schedule add`/`del`.
- Not covered: a really deleted topic, `agentctl.sh install` (the bot ran via `bun start`).
- Known limit confirmed: 📎 download buttons only follow the `Write` tool; files Claude creates through Bash (`echo > file`) get no button — use `/download`.

## 0.3.0 — 2026-12-20 (Phase 3 — part 1)

### Added
- Sessions shared with the terminal: `/sessions` also lists the transcripts Claude Code has for the project folder (`~/.claude/projects/<encoded cwd>/`, 💻 = started in the CLI) with the CLI's titles, and shows `claude --resume <id>` for the active one; `/resume <id>` adopts a CLI session. Ids and the CLI command are `<code>` (tap to copy); each other session has a button that switches to it in one tap (bound to its topic). Tested. Warns if the transcript was written in the last 2 minutes (maybe open in the CLI). Tested with fixtures; listing checked read-only against the real `~/.claude/projects`.
- Live text: runs use `--include-partial-messages`; the status card shows the last ~500 chars Claude is writing (✍️), cleared when a tool starts and at the end. Tested: parser + render. Unverified: the real CLI's `stream_event` shape (taken from the Agent SDK docs) and Telegram edit rate with long answers.
- Documents: sent files land in `DATA_DIR/inbox/<project>/` (≤ 20 MB), their path is appended to the prompt, and the inbox is passed with `--add-dir`. `/files [dir]`, `/download <path>` (inside the project only, symlinks resolved, ≤ 50 MB). Files Claude creates with `Write` get 📎 download buttons after the task. Tested.
- Scheduler: `/schedule add <cron> <prompt>`, list, `off|on|del`. Own 5-field cron parser (no dependency), local time; ≥ 15 min between runs, ≤ 10 per project, skipped while the previous run is still pending, concurrent ticks claim once, missed runs while down collapse into one. Runs as the creator (approvals go to them). Tested.
- `/clear`: alias of `/new` (fresh session = clean context, like the CLI's `/clear`); the old session stays resumable. Tested.
- `/dashboard`: summary + buttons (refresh, pause/resume queue, stop each running task), edited in place. Tested.

## 0.2.0 — 2026-12-20 (Phase 2 — Reliability)

### Added
- Transient failures (network, API 500/502/503/504/529, `fetch failed`…) are re-run up to 2 times (5s, 20s) **only if no tool ran yet**; the retry resumes the session. Tested with a fake provider. Known limit: the retried prompt appears twice in Claude's transcript.
- Deleted topic: the task fails, General gets a notice, the project is flagged; `/link <same dir>` in a new topic moves the project there with its sessions, model and mode. Tested (queue + project service); the Telegram error text match (`message thread not found`) is unverified against a real deleted topic.
- `/status` in General lists approvals waiting for you, with a link to each prompt. Tested.
- `/logs [n] [warn|error]`: tail of `LOG_FILE`, pino lines shortened, bot token and URI credentials scrubbed. Tested.
- `/backup`: confirmation, then every collection dumped as canonical EJSON to `DATA_DIR/backups/<time>/` (no `mongodump` needed). Tested. No rotation: old backups stay until you delete them.
- MongoDB outage: allowlisted users get "Mất kết nối MongoDB" instead of silence; driver reconnect after a mongod restart is covered by a real-mongod test.

## 0.1.1 — 2026-12-20

### Added
- Fewer approval prompts, like the CLI: `DEFAULT_PERMISSION_MODE` now defaults to `auto` (existing projects keep their mode — switch with `/mode auto`), and approval prompts get a **♾ Luôn cho phép … (phiên này)** button: file edits count as one group, other tools by name, scoped to the session, in memory (lost on restart). Tested: unit tests for the allow set. Unverified: `auto` mode + `--permission-prompt-tool` against a real bot.
- Skill finder: ⭐ most-used skills per project (from task history), groups by source, "run now", bare `/name` asks for the request, and live inline search (`@bot <words>`, needs `/setinline`).
- `/skill [query]`: installed skills from the CLI's `initialize` response (per project cwd, built-ins excluded), ranked search, paging, pick → the next message runs with it; typing `/<skill> <args>` runs a skill directly, like the CLI.
- Tidy topics: your `/command` and the bot's reply are deleted after `COMMAND_REPLY_TTL_SEC` (default 60s, `0` = keep); pickers/confirmations disappear once used (or after 10× TTL); `/help` after 3× TTL. Task cards, answers and approval prompts are never auto-deleted.
- Per-project effort level (`--effort`), `DEFAULT_EFFORT` env.
- `/model` is a two-step picker (model → effort) fed by the agent itself: `AgentProvider.listModels()`; Claude reads it from the CLI's stream-json `initialize` control response (no usage cost, cached 10 min). Efforts are validated per model.
- `CLAUDE_DISABLED_PLUGINS`: disable plugins (via `--settings enabledPlugins`) for bot-driven runs only, e.g. a Telegram channel plugin.

### Fixed
- Skills whose name starts with a bot command (`/skill-creator`, `/new-feature`) were captured by that command; skill invocations were also auto-deleted as command chatter.
- Security: the daemon's own env (`TELEGRAM_BOT_TOKEN`, `MONGODB_URI`, ...) is no longer forwarded to `claude` child processes. Besides exposing secrets to tools Claude runs, the forwarded token made an installed Telegram channel plugin poll the same bot from inside `claude`, causing `409 Conflict` and a daemon crash.
- `/help` used legacy Markdown `parse_mode` and failed on `WORKSPACE_ROOTS` (underscore); now rendered via the entity formatter.

## 0.1.0 — 2026-12-20

Phase 0 + Phase 1 (MVP).

### Added
- Phase 0 analysis of `2naive/claude-telegram-topics` and comparison of six Claude Code control strategies (`docs/ANALYSIS.md`); headless `stream-json` + `--permission-prompt-tool` + `--resume` verified against Claude Code 2.1.353 on a Pro login.
- Daemon-first architecture: one `claude -p` process per turn, resumed by session id, in the project's working directory.
- Telegram bot (grammY): allowlist of users and groups, update de-duplication, topic routing by `(chatId, threadId)`, 22 commands, inline buttons for Stop/Status/approvals/confirmations.
- Projects & sessions: create/link/rename/archive, new/list/resume session, automatic recovery when a transcript is gone.
- Task queue: per-project serial execution enforced by a unique index, global concurrency limit, priority, cancel, pause/continue, retry, timeout, usage-limit pause until reset, restart recovery without automatic re-runs.
- Permission relay: per-task MCP server → loopback bridge → Telegram buttons; single-use, user/topic-bound, expiring approvals.
- Status card from real tool events, Markdown → Telegram entities, long answers split or sent as a file, image attachments.
- MongoDB persistence with unique, partial and TTL indexes; audit log.
- macOS LaunchAgent control script (`scripts/agentctl.sh`) with log rotation and health check.
- 124 automated tests (real mongod via mongodb-memory-server, fake Telegram API, fake and opt-in real Claude CLI).

### Reused
- `format.ts` and `tgretry.ts` (+ tests) from claude-telegram-topics, Apache-2.0 (see `NOTICE`).
