# Phase 0 — Phân tích repository & đề xuất kiến trúc

Ngày: 2026-12-20 · Môi trường: Mac (arm64, macOS 26.6), Bun 1.4.3, Node 22.20, Claude Code 2.1.353 (đăng nhập `claude.ai`, gói **Pro**), không có MongoDB/tmux cài sẵn.

Repository được phân tích: `2naive/claude-telegram-topics` v0.22.7 (Apache-2.0, fork plugin Telegram chính thức của Anthropic). Đã clone, đọc `README`, `package.json`, `src/server.ts`, `src/spawn.ts`, `src/format.ts`, `src/tgretry.ts`, danh sách export của tất cả module và bộ test.

## 1. Repository hiện tại hoạt động như thế nào

- Là một **Claude Code channel plugin** (MCP stdio server khai báo capability `claude/channel`). Mô hình **session-first**: người dùng mở `claude --channels plugin:telegram-topics@…` trong terminal, plugin chạy *bên trong* session đó.
- **1 project = 1 forum topic**: git root của cwd → topic (lưu `topics.json`).
- **Leader/Follower**: session đầu tiên bind cổng loopback 8787 và sở hữu poller `getUpdates` duy nhất; các session khác là follower gọi HTTP tới leader. Leader chết → bầu lại.
- Inbound: Telegram → leader → follower → `notifications/claude/channel` (tin nhắn xuất hiện như thẻ `<channel>` trong session). Outbound: tool MCP `send_message`, `send_file`, `react`, `edit_message`.
- Permission: dùng capability `claude/channel/permission` để relay prompt duyệt quyền thành nút Allow/Deny.
- Trạng thái: file JSON (`topics.json`, `sent.json`, `held.json`), tin nhắn chờ giữ 20 tin/30 phút khi không có session.
- Remote launch (`/start`, autostart): **chỉ Windows** (`cmd /c start` mở console thật). Trên macOS/Linux bị từ chối có chủ đích ("no reliable headless TTY story").
- Format: `format.ts` chuyển Markdown → Telegram entities (không dùng `parse_mode`), chia 4096 ký tự an toàn với surrogate/emoji; `tgretry.ts` retry 429/5xx.

## 2. Tính năng đã đáp ứng yêu cầu

| Yêu cầu | Upstream |
|---|---|
| Topic ↔ project, routing theo topic | ✅ (theo git root, không theo `chatId+threadId` lưu DB) |
| Một poller duy nhất | ✅ (leader election) |
| Approve qua nút Telegram | ✅ (channel permission relay) |
| Markdown, chia tin dài, retry flood control | ✅ — **tái sử dụng** |
| Allowlist user | ✅ |
| Nhận file/ảnh/voice | ✅ |

## 3. Tính năng còn thiếu so với yêu cầu

- Daemon 24/7 tự khởi tạo session từ Telegram **trên macOS** (upstream: chỉ Windows, cần console/TTY).
- Hàng đợi task, concurrency toàn cục, priority, cancel, history, timeout, retry có kiểm soát, xử lý usage limit.
- MongoDB (upstream dùng file JSON), idempotency theo `update_id`, audit log.
- Quản lý nhiều session/project: `/new`, `/sessions`, `/resume <id>`, archive, rename, link thư mục có sẵn.
- Allowlist **group**, kiểm tra path/symlink trong workspace roots.
- Approval gắn với user + task + hết hạn + dùng một lần (upstream: ai trong allowlist cũng bấm được, không TTL).
- LaunchAgent, script quản lý, recovery sau reboot, Master topic, memory 3 lớp, scheduler.

## 4. Hạn chế trên macOS

- Channel (`--channels`) cần session **interactive** → phải giữ một TTY sống (tmux/node-pty). Không có tmux trên máy; parse TUI là mong manh.
- Plugin ngoài allowlist mặc định cần ghi `managed-settings.json` bằng `sudo` hoặc dùng cờ dev có prompt xác nhận mỗi lần khởi động → không chạy hands-off được.
- Lần đầu mở thư mục mới ở chế độ interactive có trust dialog cần bấm Enter trên máy.
- LaunchAgent chỉ chạy **sau khi user đăng nhập** (xem INSTALL_MACOS.md: bật auto-login nếu cần chạy sau reboot không người).

## 5. Đối chiếu các phương án điều khiển Claude Code

| Phương án | Có cấu trúc | Chạy headless macOS | Resume | Permission từ xa | Pro login | Kết luận |
|---|---|---|---|---|---|---|
| 1. Channels (upstream) | ✅ MCP | ❌ cần TTY | ✅ | ✅ | ✅ | Không hợp daemon |
| 2. `claude -p` text | ❌ | ✅ | ✅ | ❌ | ✅ | Thiếu sự kiện |
| **3. `claude -p` stream-json** | ✅ JSONL | ✅ | ✅ `--resume/--session-id` | ✅ `--permission-prompt-tool` (MCP) | ✅ | **Chọn** |
| 4. tmux | ❌ parse TUI | ✅ | ✅ | ❌ phải parse | ✅ | Mong manh |
| 5. node-pty | ❌ parse TUI | ✅ | ✅ | ❌ phải parse | ✅ | Mong manh |
| 6. Agent SDK | ✅ | ✅ | ✅ | ✅ | ⚠️ tài liệu hướng tới API key | Tránh rủi ro điều khoản |

**Đã kiểm chứng thực nghiệm trên máy này** (model haiku, vài token):
- `claude -p --input-format stream-json --output-format stream-json --verbose` chạy với đăng nhập Pro (OAuth claude.ai), không cần API key.
- `--permission-prompt-tool mcp__perm__approve` nhận `{tool_name, input, tool_use_id}`; trả `{"behavior":"deny","message":…}` → tool bị chặn; trả `{"behavior":"allow","updatedInput":…}` → lệnh thực sự chạy.
- `--resume <id>` giữ đúng ngữ cảnh lượt trước.
- Stream có `rate_limit_event` (utilization cửa sổ 5h/7 ngày, `resetsAt`) → dùng cho `/usage` và tự tạm dừng hàng đợi khi chạm giới hạn.
- Event `result` có `subtype`, `is_error`, `result`, `session_id`, `num_turns`, `duration_ms`.

## 6. Kiến trúc đề xuất (đã triển khai Phase 1)

**Daemon-first, mỗi lượt = một process `claude -p` ngắn hạn, resume theo session id.**
Không fork toàn bộ upstream vì mô hình session-first (leader/follower, spawn console Windows, channel plugin) mâu thuẫn trực tiếp với mục tiêu daemon 24/7 trên macOS; viết lại phần lõi nhỏ hơn và tái sử dụng nguyên vẹn `format.ts` + `tgretry.ts` (kèm test, ghi công theo Apache-2.0 trong `NOTICE`).

Lý do chọn "một process mỗi lượt" thay vì giữ process sống:
- Idle session không tốn RAM/CPU; không cần idle reaper.
- Crash chỉ mất lượt đang chạy; transcript Claude đã lưu trên đĩa → resume được.
- Interrupt = gửi SIGINT; không cần quản lý stdin dài hạn.
- Đổi model/permission mode có hiệu lực ngay lượt sau.
- Chi phí: ~1–2s khởi động mỗi lượt (chấp nhận được với điều khiển từ điện thoại).

Chi tiết: xem [ARCHITECTURE.md](../ARCHITECTURE.md).

## 7. Danh sách file

Tạo mới (Phase 1):
```
src/index.ts                       boot, lock, recovery, graceful shutdown
src/config.ts                      zod env, default-deny, chặn bypassPermissions
src/logger.ts                      pino + redact token
src/lock.ts                        pidfile lock: một poller duy nhất
src/database/db.ts                 collections, index (unique/partial/TTL)
src/security/auth.ts               allowlist user + group
src/security/paths.ts              realpath, workspace roots, symlink
src/projects/projectService.ts     project/topic/session
src/queue/taskQueue.ts             hàng đợi, concurrency, recovery, usage limit
src/permissions/approvals.ts       approval một lần + bridge loopback
src/agents/types.ts                AgentProvider (multi-provider sau này)
src/agents/claude/claudeProvider.ts  spawn claude -p stream-json
src/agents/claude/streamParser.ts    JSONL → AgentEvent
src/agents/claude/permissionMcp.ts   MCP server cho --permission-prompt-tool
src/bot/bot.ts                     middleware, commands, callbacks
src/bot/telegramUI.ts              status card, approval message, kết quả
src/bot/render.ts                  render thuần (test được)
scripts/agentctl.sh                LaunchAgent install/uninstall/start/stop/restart/status/logs/health
tests/*                            12 file test
```
Tái sử dụng từ upstream (không sửa logic): `src/telegram/format.ts`, `src/telegram/tgretry.ts`, `tests/format.test.ts`, `tests/tgretry.test.ts`.

## 8. Roadmap

Xem [ROADMAP.md](../ROADMAP.md).

## Rủi ro kỹ thuật & bảo mật

| Rủi ro | Giảm thiểu |
|---|---|
| Điều khiển máy từ xa = RCE nếu lộ bot | Allowlist user **và** group, default-deny, mọi callback kiểm tra lại, không thực thi shell từ chuỗi chat, không `shell: true` |
| Prompt injection khiến Claude chạy lệnh nguy hiểm | Giữ permission system của Claude; không `bypassPermissions`; approval gắn user/task/topic, TTL, một lần |
| Lộ bridge token | Token ngẫu nhiên mỗi lần khởi động, chỉ trong RAM + file 0600 trong thư mục 0700, không nằm trong argv; bridge chỉ bind 127.0.0.1 |
| Path traversal / symlink thoát workspace | `realpath` + kiểm tra nằm trong WORKSPACE_ROOTS, không nhận chính root |
| Chạy lại thao tác có tác động ngoài sau crash | Task đang chạy khi crash → `interrupted`, **không** tự chạy lại; chỉ `/retry` thủ công |
| Hai poller cùng token (409) | pidfile lock + KeepAlive của launchd chỉ một instance |
| Claude CLI thay đổi định dạng stream-json | Parser bỏ qua dòng lạ; test E2E opt-in với CLI thật để phát hiện sớm |
| Usage limit Pro | Phát hiện qua `rate_limit_event`/result, tạm dừng hàng đợi đến `resetsAt` |
| `-p` bỏ qua trust dialog | Chỉ cho phép thư mục trong WORKSPACE_ROOTS mà người dùng tự cấu hình |
