# Security

Agent Tele lets a Telegram chat drive a coding agent on your machine. Treat it as remote code execution behind an allowlist.

## Controls in place (Phase 1)

| Control | Where |
|---|---|
| Default-deny: refuses to start without `ALLOWED_USER_IDS` and `ALLOWED_CHAT_IDS` | `src/config.ts` |
| Every message **and** callback: user ∈ allowlist **and** chat ∈ allowlist | `src/bot/bot.ts` middleware, `src/security/auth.ts` |
| Telegram updates processed once (unique `update_id`, TTL 3d) | `processed_updates` |
| Workspace confinement: `realpath`, must be strictly inside `WORKSPACE_ROOTS`, symlinks resolved, root itself refused | `src/security/paths.ts` |
| No shell from chat: Claude is spawned with an argv array (`Bun.spawn`), never `shell: true`; chat text only ever becomes the prompt | `src/agents/claude/claudeProvider.ts` |
| Claude Code permission system kept; `bypassPermissions`/`dontAsk` not selectable; `--dangerously-skip-permissions` never passed | `src/config.ts`, `PERMISSION_MODES` |
| Approvals: bound to task, session, requesting user and topic; single use (atomic `pending →` transition); expire after `APPROVAL_TTL_MIN` (expiry = deny); stopping a task rejects its pending approvals | `src/permissions/approvals.ts` |
| Approval bridge: `127.0.0.1` only, random per-boot bearer token compared in constant time; token passed to the MCP helper via a 0600 file in a 0700 dir, never on argv | `approvals.ts`, `claudeProvider.ts` |
| Dangerous Telegram actions need confirmation: `/archive`, `/mode` | `src/bot/bot.ts` |
| Archive never deletes files; deleting a topic never deletes files | `projectService.archive` |
| Secrets: token only in `.env` (chmod 600 by `agentctl.sh`); pino redaction + token regex scrub | `src/logger.ts` |
| No inbound ports; Telegram via outbound long polling | — |
| Interrupted tasks are not re-run automatically | `TaskQueue.recover` |
| Audit log of project changes, approvals, cancels, pause/resume (TTL 90d) | `audit_logs` |
| Prompts trimmed to a 300-char preview once a task completes; conversation content stays in Claude's own transcripts | `TaskQueue.finalize` |

## What decides whether Claude asks

Claude Code itself: the project's permission mode plus `.claude/settings.json` allow/deny rules. Recommended per project:

```json
{
  "permissions": {
    "deny": ["Bash(git push:*)", "Bash(sudo:*)", "Bash(rm -rf:*)", "Read(./.env*)"],
    "ask": ["Bash(npm publish:*)", "Bash(*deploy*)"]
  }
}
```

`deny` rules cannot be overridden from Telegram. Approving from Telegram only answers prompts Claude Code chose to raise.

## Known limits

- `claude -p` skips the workspace trust dialog. Only directories under `WORKSPACE_ROOTS` you configured are reachable.
- Anyone holding your unlocked phone with Telegram can approve. Use Telegram passcode / Face ID.
- A prompt-injected Claude can still *ask* for dangerous actions; the defence is reading the 🔐 message (use **Details**) before approving.
- The bot token grants full bot control; rotate it with @BotFather if leaked.

## Reporting

Personal project: open an issue privately with the maintainer.
