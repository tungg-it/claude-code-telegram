# Claude Code Telegram — điều khiển Claude Code CLI từ Telegram

[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)
![Bun](https://img.shields.io/badge/runtime-Bun-black?logo=bun)
![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178c6?logo=typescript&logoColor=white)
![macOS](https://img.shields.io/badge/platform-macOS-lightgrey?logo=apple)
![Telegram](https://img.shields.io/badge/Telegram-bot-26A5E4?logo=telegram&logoColor=white)

> **English:** Self-hosted Telegram bot that remote-controls the **Claude Code CLI** on your Mac. Each Telegram forum topic is a project with its own working directory and Claude session — run multiple AI coding agents in parallel from your phone, approve tool permissions with inline buttons, queue and schedule tasks, and resume sessions after restarts. Works with a Claude Pro/Max login (no API key), uses `stream-json` + `--permission-prompt-tool`, never `--dangerously-skip-permissions`. Built with Bun, TypeScript, grammY and MongoDB.

Điều khiển **Claude Code CLI** trên máy Mac từ **Telegram** trên iPhone. Mỗi **topic** trong một supergroup là một **project** với thư mục làm việc và session Claude riêng; nhiều project chạy song song, có hàng đợi, duyệt quyền bằng nút bấm, và tự khôi phục sau khi khởi động lại.

- Dùng Claude Code đã đăng nhập bằng **Claude Pro**, không cần API key.
- Giao thức có cấu trúc: `claude -p --output-format stream-json`, `--resume`, `--permission-prompt-tool`. Không parse giao diện terminal.
- Giữ nguyên permission system của Claude Code. Không dùng `--dangerously-skip-permissions`.

```
AI Workspace (supergroup, bật Topics)
├── General      ← /create, /projects, /status, /queue
├── Website      ← ~/Projects/website   · session riêng
├── Backend      ← ~/Projects/backend   · session riêng
└── ...
```

## Trạng thái

| Hạng mục | Trạng thái |
|---|---|
| Phase 0 — Nghiên cứu, phân tích | ✅ [docs/ANALYSIS.md](docs/ANALYSIS.md) |
| Phase 1 — MVP | ✅ Đã implement và có test tự động. ⚠️ **Chưa chạy với bot Telegram thật** (cần token của bạn) |
| Phase 2–4 | Xem [ROADMAP.md](ROADMAP.md) |

## Cài đặt nhanh

Hướng dẫn đầy đủ: [INSTALL_MACOS.md](INSTALL_MACOS.md) · [TELEGRAM_SETUP.md](TELEGRAM_SETUP.md)

```bash
brew tap mongodb/brew && brew install mongodb-community && brew services start mongodb-community
bun install
cp .env.example .env    # điền TELEGRAM_BOT_TOKEN, ALLOWED_USER_IDS, ALLOWED_CHAT_IDS, WORKSPACE_ROOTS
bun start               # chạy thử ở foreground (Ctrl+C để dừng)
scripts/agentctl.sh install   # cài LaunchAgent: tự chạy khi đăng nhập, tự khởi động lại khi lỗi
```

## Sử dụng

1. Trong topic **General**: gõ `/create`, bấm vào thư mục rồi bấm ✅ → bot tạo topic theo tên thư mục và gắn vào. Chỉ duyệt được bên trong `WORKSPACE_ROOTS`.
   - `/create Website`: tự đặt tên; có thêm nút ➕ để tạo thư mục mới `website` tại chỗ đang mở.
   - `/create Website ~/Projects/website`: gõ thẳng đường dẫn, không hỏi (tự tạo thư mục nếu chưa có).
   - Trong một topic có sẵn: `/link` để chọn thư mục, hoặc `/link ~/Projects/website`.
2. Nhắn yêu cầu bình thường trong topic. Bot hiện thẻ trạng thái:
   ```
   🟢 Website
   🤖 Claude Sonnet
   📂 ~/Projects/website
   ⏱ Running 02:15

   ✅ Read: src/header.tsx
   🔄 Bash: Run unit tests
   [⏹ Stop] [📊 Status]
   ```
   Các bước hiển thị là **tool call thật** từ Claude, không có tiến độ giả.
3. Khi Claude cần quyền (sửa file, chạy lệnh…): `🔐 Cần phê duyệt: Bash` với nút **Duyệt / Từ chối / Luôn cho phép (phiên này) / Chi tiết**. "Luôn cho phép" giống "don't ask again" của CLI: sửa file tính chung một nhóm, tool khác theo tên; chỉ trong session hiện tại, mất khi daemon khởi động lại. Chỉ người giao task duyệt được, mỗi yêu cầu dùng một lần, hết hạn sau `APPROVAL_TTL_MIN` phút (hết hạn = từ chối).
4. Chuyển sang topic khác và giao việc khác — chạy song song (mặc định tối đa 2 task toàn hệ thống, 1 task mỗi project).
5. Quay lại topic cũ: tin nhắn tiếp theo tiếp tục **đúng session** trước đó.
6. Đóng Telegram — task vẫn chạy trên Mac. Kết quả và thông báo được gửi về đúng topic.

Ảnh gửi kèm (ảnh chụp màn hình…) được chuyển thẳng cho Claude. Tài liệu đính kèm: Phase 3.

### Lệnh

| Lệnh | Mô tả |
|---|---|
| `/help` `/start` | Hướng dẫn |
| `/status` | Trong topic: trạng thái project. Ở General: tổng quan hệ thống |
| `/projects` | Danh sách project, bấm để nhảy tới topic |
| `/create [tên] [thư mục]` | Tạo project + topic mới; thiếu thư mục thì chọn bằng nút |
| `/link [thư mục] [tên]` | Gắn topic hiện tại với thư mục có sẵn; thiếu thư mục thì chọn bằng nút |
| `/rename <tên>` | Đổi tên project và topic |
| `/archive` | Lưu trữ project (có xác nhận; **không xoá file**) |
| `/cwd` | Thư mục làm việc |
| `/new` · `/clear` | Session mới = xoá context (session cũ vẫn `/resume` được) |
| `/sessions` · `/resume <id>` | Liệt kê / chuyển session — gồm cả session mở bằng CLI trong cùng thư mục (💻). Ngược lại, session của bot mở trên máy bằng `cd <thư mục> && claude --resume <id>` (lệnh có sẵn trong `/sessions`). Đừng gõ vào cùng một session ở hai nơi cùng lúc |
| `/stop` | Dừng task đang chạy của project |
| `/model` | Chọn 2 bước như CLI: danh sách model **lấy từ chính agent** → chọn effort mà model đó hỗ trợ. Gõ nhanh: `/model opus high` |
| `/skill [từ khoá]` | ⭐ skill hay dùng + nhóm theo nguồn (Của bạn, superpowers, vercel…) → chạm để chọn → **✍️ Dùng + gõ yêu cầu** hoặc **▶️ Chạy luôn**. Có từ khoá thì tìm theo tên + mô tả |
| `@<tên_bot> <chữ>` | Gõ để lọc skill ngay khi gõ (cần bật inline mode: @BotFather → `/setinline`) |
| `/<tên-skill> <yêu cầu>` | Gõ thẳng như CLI, vd. `/tdd thêm test cho login`, `/superpowers:brainstorming …` |
| `/effort [mức]` | Đổi effort của model hiện tại (theo danh sách model hỗ trợ), `default` = mặc định của agent |
| `/mode [mode]` | Xem/đổi permission mode (có xác nhận): `default`, `acceptEdits`, `plan`, `auto` |
| `/tasks` | 10 task gần nhất |
| `/queue` · `/cancel <id>` | Hàng đợi / huỷ task |
| `/retry` | Chạy lại task lỗi/gián đoạn gần nhất |
| `/pause` · `/continue` | Tạm dừng / tiếp tục hàng đợi |
| `/usage` | Mức dùng Claude Pro (cửa sổ 5 giờ / 7 ngày) theo dữ liệu Claude Code gửi về |
| `/health` | Uptime, MongoDB, phiên bản Claude, RAM |
| `/dashboard` | Tổng quan + nút: làm mới, tạm dừng/tiếp tục hàng đợi, dừng từng task đang chạy |
| `/schedule add <cron> <yêu cầu>` | Lịch chạy định kỳ (cron 5 trường, giờ máy Mac), vd `/schedule add 0 9 * * 1-5 Tóm tắt commit`. `/schedule` xem, `/schedule off\|on\|del <id>`. Tối thiểu 15 phút/lần, tối đa 10 lịch/project, lần trước chưa xong thì bỏ qua |
| `/files [thư mục]` | Liệt kê file trong project |
| `/download <đường dẫn>` | Gửi file trong project (≤ 50 MB). Sau mỗi task, file Claude tạo bằng `Write` có nút 📎 để tải |
| (gửi tài liệu) | Lưu vào `DATA_DIR/inbox/<project>` (ngoài repo, ≤ 20 MB), đường dẫn được thêm vào yêu cầu và Claude được đọc qua `--add-dir` |
| `/logs [số dòng] [warn\|error]` | Log gần đây (đã che token/mật khẩu), mặc định 30 dòng, tối đa 200 |
| `/backup` | Sao lưu MongoDB (có xác nhận) ra `DATA_DIR/backups/<thời điểm>/*.json` (EJSON, khôi phục bằng `mongoimport`) |

Tin nhắn lệnh và trả lời của bot tự xoá sau `COMMAND_REPLY_TTL_SEC` giây (mặc định 60, `0` = giữ lại); bảng chọn tự biến mất khi đã chọn xong. Thẻ trạng thái, kết quả của Claude và yêu cầu phê duyệt luôn được giữ. Bot cần quyền admin **Delete messages**.

Lệnh native của Claude Code như `/compact` **không** được giả lập (chế độ headless không hỗ trợ đáng tin cậy). Dùng `/new` hoặc `/clear` để bắt đầu context mới.

## Phát triển

```bash
bun test                    # 124 test, MongoDB thật qua mongodb-memory-server, không dùng token/project thật
AGENT_TELE_E2E=1 bun test tests/e2e.claude.test.ts   # E2E với Claude CLI thật (tốn vài token haiku)
bun run typecheck
```

Tài liệu: [ARCHITECTURE.md](ARCHITECTURE.md) · [SECURITY.md](SECURITY.md) · [ROADMAP.md](ROADMAP.md) · [CHANGELOG.md](CHANGELOG.md) · [CLAUDE.md](CLAUDE.md)

## Giấy phép

Apache-2.0. `src/telegram/format.ts` và `src/telegram/tgretry.ts` lấy từ [2naive/claude-telegram-topics](https://github.com/2naive/claude-telegram-topics) (Apache-2.0) — xem [NOTICE](NOTICE).
