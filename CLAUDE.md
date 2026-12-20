# agent-tele

Telegram → Claude Code CLI bridge for one Mac. Bun + TypeScript strict, MongoDB, grammY.

## Commands

- `bun test` — full suite (starts a real mongod via mongodb-memory-server; no network to Telegram)
- `bun run typecheck`
- `AGENT_TELE_E2E=1 bun test tests/e2e.claude.test.ts` — hits the real `claude` CLI (costs tokens; ask first)
- `bun start` — needs a filled `.env`

## Layout

- `src/index.ts` boot/shutdown · `src/config.ts` env schema
- `src/bot/` Telegram handlers (`bot.ts`), output (`telegramUI.ts`), pure rendering (`render.ts`)
- `src/queue/taskQueue.ts` scheduling, execution, recovery
- `src/agents/` provider interface + Claude implementation (stream-json parser, permission MCP helper)
- `src/permissions/approvals.ts` approval state machine + loopback bridge
- `src/projects/`, `src/security/`, `src/database/db.ts`
- `src/telegram/format.ts`, `tgretry.ts` — vendored from upstream (Apache-2.0); do not edit casually, keep `NOTICE` accurate

## Rules

- Never pass `--dangerously-skip-permissions` / `bypassPermissions`; never use `shell: true`; chat text is only ever a prompt.
- Any new Telegram handler goes behind the existing auth middleware; re-check chat/thread ownership in callbacks.
- User-supplied paths go through `resolveWorkspacePath`.
- Invariants are enforced by MongoDB indexes (`db.ts`); keep them when changing schemas.
- Interrupted work is never re-run automatically.
- User-facing text is Vietnamese; code, identifiers and comments are English.
- After each phase update `ROADMAP.md` and `CHANGELOG.md`; mark what is tested vs. unverified.
