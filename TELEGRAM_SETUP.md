# Thiết lập Telegram

## 1. Tạo bot

1. Mở [@BotFather](https://t.me/BotFather) → `/newbot` → đặt tên → nhận token dạng `123456789:AA...`.
2. Dùng bot **riêng** cho hệ thống này (Telegram chỉ cho một tiến trình `getUpdates` mỗi token; dùng chung sẽ lỗi `409 Conflict`).
3. `/setprivacy` → chọn bot → **Disable** để bot đọc được tin nhắn thường trong group (không chỉ lệnh).
4. Ghi token vào `.env`: `TELEGRAM_BOT_TOKEN=...`

## 2. Tạo supergroup có Topics

1. Tạo group mới (vd. *AI Workspace*), chỉ có bạn.
2. Group settings → **Topics** → bật.
3. Thêm bot vào group → đặt làm **Admin** với quyền **Manage Topics** (để `/create` và `/rename` tạo/sửa topic).

## 3. Lấy ID

- **User ID**: nhắn [@userinfobot](https://t.me/userinfobot) → `Id: 123456789`.
- **Group ID**: tạm thời chạy `bun start` với `ALLOWED_CHAT_IDS` bất kỳ (vd. `-1`), gửi một tin trong group, rồi xem log dòng `unauthorized update ignored` → trường `chatId` (dạng `-100...`). Hoặc dùng [@RawDataBot](https://t.me/RawDataBot) trong group rồi xoá bot đó ra.

```
ALLOWED_USER_IDS=123456789
ALLOWED_CHAT_IDS=-1001234567890
```

Chưa cấu hình allowlist → bot từ chối khởi động. Người lạ, DM, group khác → bị bỏ qua im lặng (có log cảnh báo).

## 4. Gợi ý cấu trúc topic

```
AI Workspace
├── General     ← quản trị: /create, /projects, /status, /queue, /usage, /health
├── Website     ← /link ~/Projects/website
├── Backend     ← /link ~/Projects/backend
└── ...
```

Topic **Master** (tổng hợp, giao việc liên project) thuộc Phase 3. Hiện tại General đảm nhận các lệnh tổng quan.

Xoá topic trên Telegram **không** xoá source code. Dùng `/archive` trước để dừng nhận việc.
