# Cài đặt trên macOS (Mac mini M4)

## 1. Yêu cầu

```bash
uname -m                # arm64
bun --version           # >= 1.1  (brew install oven-sh/bun/bun)
claude --version        # Claude Code CLI
claude auth status      # "loggedIn": true, "subscriptionType": "pro"
```

Nếu chưa đăng nhập: `claude auth login` (đăng nhập bằng tài khoản Claude Pro, **không** cần API key).

## 2. MongoDB

```bash
brew tap mongodb/brew
brew install mongodb-community
brew services start mongodb-community     # chỉ lắng nghe 127.0.0.1:27017 theo mặc định
```

Không mở MongoDB ra mạng ngoài. Kiểm tra `bindIp: 127.0.0.1` trong `/opt/homebrew/etc/mongod.conf`.

## 3. Cấu hình

```bash
cd agent-tele
bun install
cp .env.example .env
chmod 600 .env
```

Điền `.env` theo [TELEGRAM_SETUP.md](TELEGRAM_SETUP.md). `WORKSPACE_ROOTS` là các thư mục gốc chứa project (vd. `~/Projects`) — bot chỉ làm việc **bên trong** các thư mục này.

Chạy thử foreground:

```bash
bun start
```

Gửi `/health` trong group. Ctrl+C để dừng.

## 4. Chạy nền bằng LaunchAgent

```bash
scripts/agentctl.sh install              # hoặc: install --keep-awake
scripts/agentctl.sh status
scripts/agentctl.sh health
scripts/agentctl.sh logs                 # ~/Library/Logs/agent-tele/agent-tele.log
scripts/agentctl.sh restart | stop | start
scripts/agentctl.sh uninstall            # chỉ gỡ LaunchAgent; không đụng dữ liệu, MongoDB, project
```

`install` sẽ: kiểm tra bun/claude/đăng nhập/.env, ghi `~/Library/LaunchAgents/com.agenttele.bot.plist` với PATH tuyệt đối (Homebrew, `~/.local/bin`, thư mục bun/claude), `KeepAlive` (tự khởi động lại khi crash, giãn cách 15s), rồi khởi động.

Log tự xoay vòng khi khởi động nếu > 10 MB (giữ 5 bản).

## 5. Sau reboot vs sau đăng nhập

- **LaunchAgent chỉ chạy khi user đã đăng nhập** (cần phiên GUI để dùng Keychain chứa đăng nhập Claude).
- Muốn bot tự chạy sau khi mất điện/reboot không cần ai bấm: System Settings → Users & Groups → **Automatically log in as** → chọn user. (Không tương thích FileVault; cân nhắc bảo mật vật lý của máy.)
- LaunchDaemon (chạy trước đăng nhập) **không** được hỗ trợ: Claude Code đọc đăng nhập từ Keychain của user.

## 6. Không cho máy ngủ

Chọn một:
- `scripts/agentctl.sh install --keep-awake` — bọc bot bằng `caffeinate -i` (chỉ chặn idle sleep khi bot chạy, không đổi cấu hình hệ thống).
- System Settings → Energy → bật **Prevent automatic sleeping when the display is off**.
- `sudo pmset -a sleep 0 disksleep 0` (thay đổi cấu hình hệ thống — tự bạn quyết định).

## 7. Mất mạng, crash, nhiều instance

- Mất mạng: long polling của grammY tự thử lại; Telegram API call có retry 429/5xx.
- Crash: launchd khởi động lại. Task đang chạy khi crash được đánh dấu `interrupted` và **không** tự chạy lại (`/retry` nếu muốn). Process `claude` mồ côi được nhận diện qua cờ `mcp__agenttele__approve` trong command line và kết thúc.
- Chỉ một instance: pidfile lock `~/.agent-tele/agent-tele.lock`. Instance thứ hai thoát ngay.

## 8. Sao lưu

```bash
mongodump --db agent_tele --out ~/Backups/agent-tele-$(date +%F)
mongorestore --db agent_tele ~/Backups/agent-tele-YYYY-MM-DD/agent_tele
```

Hội thoại Claude nằm ở `~/.claude/projects` (sao lưu cùng Time Machine).
