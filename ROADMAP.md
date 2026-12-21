# Roadmap

Chú thích: ✅ đã implement + có test tự động · 🧪 đã implement, kiểm chứng thủ công/E2E · ⚠️ đã implement, **chưa** kiểm chứng với Telegram thật · ⬜ chưa làm

## Phase 0 — Research ✅

- ✅ Clone & đọc upstream, gap analysis, so sánh 6 phương án → [docs/ANALYSIS.md](docs/ANALYSIS.md)
- 🧪 Kiểm chứng `claude -p` stream-json + `--permission-prompt-tool` + `--resume` với Claude Pro trên máy

## Phase 1 — MVP ✅ (đã nghiệm thu với bot thật 2026-12-20)

- ✅ Bot Telegram (grammY long polling), retry 429/5xx
- ✅ Allowlist user + group, default-deny, kiểm tra cả callback
- ✅ Routing theo `(chatId, messageThreadId)`, reply đúng topic
- ✅ Project: `/create`, `/link`, `/rename`, `/archive` (xác nhận), `/delete` (xác nhận; xoá dữ liệu bot + topic, giữ file — chưa thử với bot thật), `/cwd`, `/projects`
- ✅ Chọn thư mục bằng nút cho `/create` và `/link` (test với Telegram giả lập, chưa thử với bot thật)
- ✅ Session: tạo mới, resume, `/new`, `/sessions`, `/resume <id>`, tự bỏ session đã mất trên đĩa
- 🧪 Claude session trên macOS: `claude -p --resume` theo cwd của project (E2E với CLI thật)
- ✅ Start/stop task, `/stop`, nút ⏹
- ✅ MongoDB: index unique/partial/TTL, idempotency `update_id`
- ✅ Ảnh gửi kèm → content block image cho Claude
- 🧪 Status card cập nhật theo sự kiện thật (debounce 2s); kết quả dài → file `.md`

Làm sớm hơn kế hoạch (cần cho tiêu chí MVP #4, #5, #7, #10):
- ✅ Hàng đợi per-project + giới hạn toàn cục (mặc định 2), priority, `/queue`, `/cancel`, `/pause`, `/continue`, `/retry`, `/tasks`
- ✅ Duyệt quyền qua nút Telegram: một lần, có hạn, đúng user/topic/task (🧪 E2E với Claude thật)
- ✅ Recovery sau restart: task dở → `interrupted`, không tự chạy lại; kill process `claude` mồ côi của mình
- ✅ Usage limit: đọc `rate_limit_event`, tạm dừng hàng đợi đến `resetsAt`, `/usage`
- ✅ Timeout task
- ⚠️ LaunchAgent + `scripts/agentctl.sh` (install/uninstall/start/stop/restart/status/logs/health, xoay log) — đã kiểm tra cú pháp, chưa `install` thật
- ✅ Pino logging, scrub token

## Phase 2 — Reliability

- 🧪 Nghiệm thu với bot + group thật (2026-12-20): status/help, /create, task + status card, duyệt quyền, ⏹/stop, /new·/sessions·resume, hàng đợi + /pause·/continue, ảnh, /dashboard·/usage·/logs, task dở → `interrupted` không tự chạy lại, /backup, /schedule add/del. Chưa thử: topic bị xoá, LaunchAgent `install`
- ✅ MongoDB mất kết nối giữa chừng: test tích hợp (driver tự reconnect; bot báo "Mất kết nối MongoDB")
- ✅ Retry có kiểm soát cho lỗi tạm thời *trước khi* Claude chạy tool nào (tối đa 2 lần; test với fake provider)
- ✅ `/logs` (tail log đã lọc), `/backup` (có xác nhận; xuất EJSON thay vì mongodump vì máy chưa cài)
- ✅ Cảnh báo khi topic bị xoá → `/link` cùng thư mục ở topic mới để chuyển project (chưa thử với topic bị xoá thật)
- 🧪 Bớt hỏi duyệt như CLI: mặc định mode `auto` + nút "Luôn cho phép (phiên này)" (unit test + bot thật)
- ✅ Hiển thị approval đang chờ trong `/status` General ("Project nào đang chờ tôi duyệt?")

## Phase 3 — Advanced

- ✅ Streaming text từng phần (`--include-partial-messages`) vào status card (chưa thử với CLI thật)
- ✅ Nhận tài liệu (lưu vào `DATA_DIR/inbox/<project>` + `--add-dir`), `/files`, `/download <path>` (trong cwd), gửi file Claude tạo ra
- ⬜ Memory 3 lớp: Global (`~/.claude/CLAUDE.md`), Project (`<repo>/CLAUDE.md` — native), Session summary (tóm tắt cuối task lưu DB, inject khi `/new`); `/memory`, `/remember`, `/forget`, `/summary`
- ⬜ Master topic: tổng hợp từ metadata + summary đã cho phép, giao việc sang project khác, CPU/RAM/disk
- ✅ Scheduler (`schedules` collection, cron) — chạy task định kỳ, có giới hạn
- ✅ Session dùng chung với CLI: `/sessions` thấy session tạo từ terminal, `/resume` nhận được; bot → CLI bằng `claude --resume <id>`
- ✅ Dashboard Telegram (`/dashboard`, inline keyboard)
- ⬜ Voice → text (whisper.cpp local)

## Phase 4 — Optimization

- ✅ Tối ưu context: `/prompt` = chỉ dẫn riêng mỗi project qua `--append-system-prompt` (áp dụng từ session mới vì Claude Code snapshot system prompt mỗi conversation → giữ cache); `--exclude-dynamic-system-prompt-sections` để phần đầu system prompt giống nhau giữa các project (cờ đã kiểm với CLI 2.1.353; mức cache hit thực tế chưa đo)
- ✅ `/model` lấy danh sách model + effort từ chính agent (`listModels()`), chọn 2 bước
- ⬜ `CodexProvider`: `model/list` đã kiểm chứng; còn chạy turn + relay approval qua `codex app-server`, trường `provider` cho project
- ⬜ `/compact`: chỉ khi Claude Code hỗ trợ ổn định ở chế độ headless
