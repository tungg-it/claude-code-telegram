# Architecture

Modular monolith, one Bun process, managed by a per-user macOS LaunchAgent.

## System

```mermaid
flowchart LR
  subgraph Phone
    TG[Telegram iPhone]
  end
  TG <--> API[Telegram Bot API]
  subgraph Mac["Mac mini (LaunchAgent)"]
    BOT[bot/bot.ts<br/>dedupe → auth → commands]
    Q[queue/taskQueue.ts<br/>per-project serial, global limit]
    PS[projects/projectService.ts]
    AP[permissions/approvals.ts<br/>bridge 127.0.0.1]
    UI[bot/telegramUI.ts]
    CP[agents/claude/claudeProvider.ts]
    BOT --> PS
    BOT --> Q
    Q --> CP
    Q --> UI
    AP --> UI
    CP -- spawn per turn --> CL["claude -p --resume<br/>stream-json"]
    CL -- stdio --> MCP[permissionMcp.ts]
    MCP -- HTTP + bearer --> AP
    CL -- reads/writes --> WS[(~/Projects/*)]
    CL -- transcripts --> CC[(~/.claude/projects)]
  end
  API <-- long polling --> BOT
  UI --> API
  BOT & Q & PS & AP --> DB[(MongoDB)]
```

Sources of truth: **MongoDB** holds metadata/state (projects, sessions → ids, tasks, approvals, settings, audit). **Claude Code** holds the conversation itself (transcripts under `~/.claude/projects`); we only store the session UUID.

## Message lifecycle

```mermaid
sequenceDiagram
  participant U as User (topic Backend)
  participant B as Bot
  participant DB as MongoDB
  participant Q as TaskQueue
  participant C as claude -p
  U->>B: "viết unit test cho module user"
  B->>DB: insert processed_updates{_id: update_id} (dup → drop)
  B->>B: allowlist(user, chat)
  B->>DB: project by (chatId, threadId)
  B->>Q: enqueue → tasks{status: queued}
  Q->>DB: findOneAndUpdate queued→running, runningKey=projectId (unique)
  Q->>U: status card [Stop][Status]
  Q->>C: spawn in project cwd, --resume <session>
  loop stream-json
    C-->>Q: init / tool_use / tool_result / rate_limit
    Q-->>U: edit card (debounced 2s)
  end
  C-->>Q: result
  Q->>DB: completed, unset runningKey
  Q->>U: final card + answer (split / .md file)
```

## Session lifecycle

```mermaid
stateDiagram-v2
  [*] --> NoSession: /link or /create
  NoSession --> Fresh: first message (uuid generated, --session-id)
  Fresh --> Active: init event (turns += 1)
  Active --> Active: next message (--resume)
  Active --> Fresh: /new (old one kept)
  Active --> Active: /resume <id> (switch)
  Active --> NoSession: transcript missing on disk (auto-drop)
  note right of Active: no process between turns —\nidle sessions cost nothing
```

## Task states

```mermaid
stateDiagram-v2
  [*] --> queued
  queued --> running: claimed (limits allow)
  queued --> cancelled: /cancel
  running --> waiting_approval: permission prompt
  waiting_approval --> running: approve / reject / expire
  running --> completed
  running --> failed: error · timeout · usage limit · crash
  running --> cancelled: /stop
  running --> interrupted: daemon restarted
  waiting_approval --> interrupted: daemon restarted
  failed --> queued: /retry (new task)
  interrupted --> queued: /retry (new task)
```

## Permission flow

```mermaid
sequenceDiagram
  participant C as claude -p
  participant M as permissionMcp (stdio)
  participant A as ApprovalService
  participant U as User
  C->>M: approve{tool_name, input, tool_use_id}
  M->>A: POST 127.0.0.1/approval (Bearer per-boot token)
  A->>A: insert approval{pending, expiresAt, requestedBy}
  A->>U: 🔐 Bash … [Approve once][Reject][Details]
  alt user taps within TTL, same user, same topic
    U->>A: callback ap:<id>:a
    A->>A: findOneAndUpdate(status: pending → approved) — once
    A-->>M: allow
    M-->>C: {"behavior":"allow","updatedInput":…}
  else timeout / reject / task stopped
    A-->>M: deny
    M-->>C: {"behavior":"deny","message":…}
  end
```

What prompts at all is decided by Claude Code itself (permission mode + the project's `.claude/settings.json` allow/deny rules). We never pass `--dangerously-skip-permissions` or `bypassPermissions`.

## Database

```mermaid
erDiagram
  projects ||--o{ sessions : has
  projects ||--o{ tasks : queues
  sessions ||--o{ tasks : runs_in
  tasks ||--o{ approvals : asks
  projects {
    string _id
    string name "unique among active"
    long chatId "unique (chatId,threadId) among active"
    int threadId
    string workingDirectory
    string activeSessionId
    string model
    string permissionMode
    string status "active|archived"
  }
  sessions {
    string _id "Claude session UUID"
    string projectId
    int turns
  }
  tasks {
    string _id
    string projectId
    string status
    int priority
    string runningKey "unique: one active task per project"
    int pid
  }
  approvals {
    string _id
    string taskId
    long requestedBy
    string status
    date expiresAt "TTL +7d"
  }
  processed_updates { long _id "update_id, TTL 3d" }
  settings { string _id "queue pause state" }
  audit_logs { date at "TTL 90d" }
```

## Adding another agent (e.g. Codex)

`AgentProvider` has two jobs: `run(input) → AgentEvent stream` for one turn, and `listModels() → ModelInfo[]` reported by the CLI itself. The bot's `/model` picker, effort validation and status card only use these, so a new provider plugs in without bot changes.

Verified on this machine (Codex CLI 0.165, ChatGPT login):

| | Claude Code | Codex CLI |
|---|---|---|
| Model catalog | stream-json `control_request {subtype:"initialize"}` → `models[]` (`value`, `displayName`, `supportedEffortLevels`, `overflow`) | `codex app-server` JSON-RPC `model/list` → `data[]` (`id`, `displayName`, `supportedReasoningEfforts[]`, `defaultReasoningEffort`, `hidden`) |
| Effort levels | low · medium · high · xhigh · max (per model) | low · medium · high · xhigh · max · ultra (per model) |
| Turn execution | `claude -p --resume` | `codex app-server` thread/turn (or `codex exec --json` + `resume`) |
| Permission relay | `--permission-prompt-tool` MCP | app-server approval requests (to implement) |

A project would gain a `provider` field; `/model` would then list the models of that project's agent.

## Key decisions

- **One `claude -p` process per turn** (not a resident process): no idle cost, crash loses only the current turn, interrupt = SIGINT, model/mode changes apply next turn. Cost ~1–2 s spawn.
- **`--permission-prompt-tool` via a tiny MCP server** rather than parsing a TUI or relying on the SDK-host control protocol.
- **DB-enforced invariants**: `(chatId, threadId)` unique among active projects; `runningKey` unique → never two active tasks in one project, even if the scheduler had a bug.
- **No auto re-run after crash**: in-flight tasks become `interrupted`; the user decides with `/retry`.
- **Provider interface** (`agents/types.ts`) is a single `run(input) → events` per turn, which fits CLIs that persist sessions themselves (Claude, Codex, Gemini). The suggested `createSession/resumeSession/...` shape collapses into `run` with `isNewSession`.
