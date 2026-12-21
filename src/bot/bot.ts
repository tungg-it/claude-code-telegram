import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { basename, join, relative } from "node:path";
import { Bot, InlineKeyboard, InputFile, type Context } from "grammy";
import type { AgentProvider, ModelInfo, SkillInfo } from "../agents/types.ts";
import { PERMISSION_MODES, type Config, type PermissionMode } from "../config.ts";
import { audit, backupDatabase, isDuplicateKey, type Database, type ProjectDoc } from "../database/db.ts";
import { formatLogTail, logger } from "../logger.ts";
import type { ApprovalService } from "../permissions/approvals.ts";
import { ProjectError, validateProjectName, type ProjectService } from "../projects/projectService.ts";
import type { TaskQueue } from "../queue/taskQueue.ts";
import type { Scheduler } from "../scheduler/scheduler.ts";
import { isAuthorized, type Allowlist } from "../security/auth.ts";
import { browseWorkspace, PathError, resolveInside, resolveWorkspacePath, tildify } from "../security/paths.ts";
import { apiRetry } from "../telegram/tgretry.ts";
import { formatDuration } from "./render.ts";
import { sendMarkdown, threadOpt } from "./telegramUI.ts";

export interface BotDeps {
  config: Config;
  db: Database;
  allow: Allowlist;
  projects: ProjectService;
  queue: TaskQueue;
  approvals: ApprovalService;
  provider: AgentProvider;
  scheduler: Scheduler;
  startedAt: Date;
  claudeVersion: string;
}

export const COMMANDS: Array<[string, string]> = [
  ["help", "Hướng dẫn"],
  ["status", "Trạng thái project / hệ thống"],
  ["dashboard", "Bảng điều khiển có nút bấm"],
  ["projects", "Danh sách project"],
  ["create", "Tạo project + topic, chọn thư mục bằng nút"],
  ["link", "Gắn topic này với thư mục, chọn bằng nút"],
  ["rename", "Đổi tên project"],
  ["archive", "Lưu trữ project (không xoá file)"],
  ["delete", "Xoá project + topic (không xoá file trên máy)"],
  ["cwd", "Xem thư mục làm việc"],
  ["new", "Bắt đầu session Claude mới"],
  ["clear", "Xoá context: bắt đầu session mới (như /clear của CLI)"],
  ["sessions", "Các session của project"],
  ["resume", "Chuyển về session cũ: /resume <id>"],
  ["stop", "Dừng task đang chạy"],
  ["model", "Chọn model + effort: /model opus high"],
  ["effort", "Đổi mức effort: /effort high"],
  ["mode", "Xem/đổi permission mode"],
  ["prompt", "Chỉ dẫn riêng cho project: /prompt <nội dung> | off"],
  ["skill", "Tìm & chọn skill: /skill [từ khoá]"],
  ["tasks", "Task gần đây"],
  ["queue", "Hàng đợi toàn hệ thống"],
  ["cancel", "Huỷ task: /cancel <id>"],
  ["retry", "Chạy lại task lỗi gần nhất"],
  ["pause", "Tạm dừng hàng đợi"],
  ["continue", "Tiếp tục hàng đợi"],
  ["usage", "Giới hạn usage Claude Pro"],
  ["health", "Sức khoẻ hệ thống"],
  ["schedule", "Lịch chạy định kỳ: /schedule add 0 9 * * 1-5 <yêu cầu>"],
  ["files", "Xem file trong project: /files [thư mục]"],
  ["download", "Tải file trong project: /download <đường dẫn>"],
  ["logs", "Log gần đây: /logs [số dòng] [warn|error]"],
  ["backup", "Sao lưu MongoDB ra file JSON"],
];

const STATUS_ICON: Record<string, string> = {
  queued: "⏳",
  running: "🔄",
  waiting_approval: "🔔",
  completed: "✅",
  failed: "❌",
  cancelled: "⏹",
  interrupted: "⚠️",
};

const HELP = `🤖 **Agent Tele** — điều khiển Claude Code qua Telegram

Mỗi topic = một project, mỗi project có session Claude riêng.

**Bắt đầu**
• /create — bấm chọn thư mục có sẵn, bot tạo topic theo tên thư mục
• /create Website — tự đặt tên; chọn thư mục có sẵn hoặc bấm ➕ tạo mới
• Trong một topic có sẵn: /link để chọn thư mục
• Nhớ đường dẫn thì gõ luôn: /create Website ~/Works/product/website
• Sau đó nhắn yêu cầu bình thường trong topic đó.

**Session**: /new (/clear) · /sessions · /resume <id> · /model · /mode
**Skill**: /skill [từ khoá] để tìm & chọn, hoặc gõ thẳng /tên-skill <yêu cầu>
**Task**: /stop · /tasks · /queue · /cancel <id> · /retry · /pause · /continue
**Lịch**: /schedule add <cron 5 trường> <yêu cầu> · /schedule · /schedule off|on|del <id>
**File**: gửi tài liệu vào topic để Claude đọc · /files · /download <đường dẫn>
**Project**: /projects · /rename · /archive · /delete · /prompt
**Hệ thống**: /dashboard · /status · /projects · /usage · /health · /logs · /backup

Mặc định chạy mode \`auto\` như CLI: Claude tự quyết thao tác an toàn, chỉ hỏi khi có rủi ro. Khi hỏi, bot gửi nút **Duyệt / Từ chối / Luôn cho phép (phiên này)**.`;

const MODE_DESC: Record<PermissionMode, string> = {
  default: "hỏi duyệt mọi lệnh Bash và mọi lần sửa file",
  acceptEdits: "tự sửa file, vẫn hỏi lệnh Bash",
  plan: "chỉ đọc và lập kế hoạch, không sửa gì",
  auto: "như CLI: tự làm thao tác an toàn, chỉ hỏi khi rủi ro",
};

const threadOf = (ctx: Context) => {
  const m = ctx.msg ?? ctx.callbackQuery?.message;
  return m && "is_topic_message" in m && m.is_topic_message ? (m.message_thread_id ?? 0) : 0;
};

export function createBot(deps: BotDeps, bot = new Bot(deps.config.TELEGRAM_BOT_TOKEN)): Bot {
  const { config, db, allow, projects, queue, approvals, provider, scheduler } = deps;
  const c = db.c;
  bot.api.config.use(apiRetry());

  // 1) Idempotency: each Telegram update is handled at most once, even across restarts.
  bot.use(async (ctx, next) => {
    try {
      await c.processedUpdates.insertOne({ _id: ctx.update.update_id, at: new Date() });
    } catch (e) {
      if (isDuplicateKey(e)) return;
      // DB unreachable: say so instead of going silent (Telegram itself still works).
      logger.error({ err: String(e) }, "database unavailable");
      if (ctx.chat && isAuthorized(allow, ctx.from?.id, ctx.chat.id) && (ctx.msg?.text || ctx.callbackQuery)) {
        await ctx.api.sendMessage(ctx.chat.id, "⚠️ Mất kết nối MongoDB, chưa xử lý được yêu cầu này. Thử lại sau ít phút.", threadOpt(threadOf(ctx))).catch(() => {});
      }
      if (ctx.callbackQuery) await ctx.answerCallbackQuery().catch(() => {});
      return;
    }
    await next();
  });

  // 2) Authorization on every message and callback: allowlisted user AND allowlisted chat.
  bot.use(async (ctx, next) => {
    if (isAuthorized(allow, ctx.from?.id, ctx.chat?.id)) return next();
    // Inline queries carry no chat; they only list skill names (nothing runs), so the user check suffices.
    if (ctx.inlineQuery && allow.users.has(String(ctx.from?.id))) return next();
    if (ctx.inlineQuery) return void (await ctx.answerInlineQuery([], { cache_time: 0, is_personal: true }).catch(() => {}));
    logger.warn({ userId: ctx.from?.id, chatId: ctx.chat?.id }, "unauthorized update ignored");
    if (ctx.callbackQuery) await ctx.answerCallbackQuery({ text: "Không có quyền" }).catch(() => {});
  });

  // ---- Keep topics tidy: command chatter disappears, task output stays ----
  // shortcut: timers live in memory, so chatter pending deletion survives a restart; persist them if that matters.
  const ttlMs = config.COMMAND_REPLY_TTL_SEC * 1000;
  const autoDelete = (chatId: number, messageId: number, ms = ttlMs) => {
    if (!ms) return;
    setTimeout(() => void bot.api.deleteMessage(chatId, messageId).catch(() => {}), ms).unref?.();
  };
  const isCommandCtx = (ctx: Context) => !!ctx.callbackQuery || !!ctx.msg?.text?.startsWith("/");
  /** Remove the message carrying a picker/confirmation once it has done its job. */
  const retireCallbackMessage = (ctx: Context) => {
    const m = ctx.callbackQuery?.message;
    if (m) autoDelete(m.chat.id, m.message_id, Math.min(ttlMs, 5_000));
  };

  // Telegram's bot_command entity only covers [A-Za-z0-9_], so "/skill-creator" arrives tagged as
  // "/skill". If the full first word is not one of OUR commands, drop the entity: the text then
  // reaches the message handler and runs as a skill, and it is kept (it is a task prompt).
  const BOT_COMMANDS = new Set(["start", ...COMMANDS.map(([c]) => c)]);
  bot.use(async (ctx, next) => {
    const text = ctx.msg?.text;
    const word = text?.startsWith("/") ? /^\/([^\s@]+)/.exec(text)?.[1]?.toLowerCase() : undefined;
    if (word && ctx.msg) {
      if (BOT_COMMANDS.has(word)) {
        if (ctx.chat) autoDelete(ctx.chat.id, ctx.msg.message_id);
      } else if (ctx.msg.entities?.[0]?.type === "bot_command" && ctx.msg.entities[0].offset === 0) {
        ctx.msg.entities = ctx.msg.entities.slice(1);
      }
    }
    await next();
  });

  const reply = async (ctx: Context, text: string, extra: Record<string, unknown> = {}, opts: { ephemeral?: boolean } = {}) => {
    const m = await ctx.api.sendMessage(ctx.chat!.id, text, { ...threadOpt(threadOf(ctx)), link_preview_options: { is_disabled: true }, ...extra });
    if (opts.ephemeral ?? isCommandCtx(ctx)) {
      // Messages with buttons get time to be used; they are retired as soon as a choice is made.
      autoDelete(m.chat.id, m.message_id, extra.reply_markup ? ttlMs * 10 : ttlMs);
    }
    return m;
  };

  const currentProject = async (ctx: Context): Promise<ProjectDoc | null> => {
    const t = threadOf(ctx);
    return t ? projects.byTopic(ctx.chat!.id, t) : null;
  };

  const needProject = async (ctx: Context): Promise<ProjectDoc | null> => {
    const p = await currentProject(ctx);
    if (!p) await reply(ctx, "Topic này chưa gắn project. Dùng /link để chọn thư mục, hoặc /create để tạo topic mới.");
    return p;
  };

  const handle = <C extends Context>(fn: (ctx: C) => Promise<unknown>) => async (ctx: C) => {
    try {
      await fn(ctx);
    } catch (e) {
      if (e instanceof ProjectError || e instanceof PathError) await reply(ctx, `⚠️ ${e.message}`);
      else {
        logger.error({ err: String(e) }, "handler error");
        await reply(ctx, "⚠️ Lỗi nội bộ, xem log trên máy.").catch(() => {});
      }
    }
  };

  const arg = (ctx: Context) => (typeof ctx.match === "string" ? ctx.match.trim() : "");

  bot.command(["start", "help"], handle(async (ctx) => {
    const ids = await sendMarkdown(ctx.api, ctx.chat!.id, threadOf(ctx), HELP);
    for (const id of ids) autoDelete(ctx.chat!.id, id, ttlMs * 3);
  }));

  bot.command("status", handle(async (ctx) => {
    const p = await currentProject(ctx);
    if (p) {
      const t = await queue.activeTaskOf(p._id);
      const queued = await c.tasks.countDocuments({ projectId: p._id, status: "queued" });
      const lines = [
        `${t ? "🟢" : "💤"} ${p.name}`,
        `🤖 ${p.model}${p.effort ? ` · ⚡ ${p.effort}` : ""} · 🔐 ${p.permissionMode}`,
        `📂 ${tildify(p.workingDirectory)}`,
        `🧵 Session: ${p.activeSessionId ? p.activeSessionId.slice(0, 8) : "(mới)"}`,
        t ? `⏱ ${STATUS_ICON[t.status]} ${t.status} ${formatDuration(Date.now() - (t.startedAt?.getTime() ?? Date.now()))} · task ${t._id}` : "Không có task đang chạy",
        `📥 Đang chờ: ${queued}`,
      ];
      return reply(ctx, lines.join("\n"));
    }
    return reply(ctx, await systemSummary(), { parse_mode: "HTML" });
  }));

  bot.command("logs", handle(async (ctx) => {
    const words = arg(ctx).toLowerCase().split(/\s+/).filter(Boolean);
    const n = Math.min(Math.max(Number(words.find((w) => /^\d+$/.test(w)) ?? 30), 1), 200);
    const minLevel = words.includes("error") ? 50 : words.includes("warn") ? 40 : 0;
    const f = Bun.file(config.LOG_FILE);
    if (!(await f.exists())) return reply(ctx, `Không thấy file log: ${tildify(config.LOG_FILE)}\n(LOG_FILE trong .env; khi chạy tay bằng bun start log chỉ ra terminal)`);
    const raw = await f.slice(Math.max(0, f.size - 512 * 1024)).text(); // tail only; the log can be large
    const lines = formatLogTail(raw, n, minLevel);
    if (!lines.length) return reply(ctx, "Không có dòng log nào khớp.");
    const body = lines.join("\n");
    if (body.length > 3500) {
      return ctx.api.sendDocument(ctx.chat!.id, new InputFile(Buffer.from(body), "agent-tele.log.txt"), threadOpt(threadOf(ctx)));
    }
    return reply(ctx, `<pre>${escapeHtml(body)}</pre>`, { parse_mode: "HTML" });
  }));

  bot.command("backup", handle(async (ctx) => {
    const kb = new InlineKeyboard().text("💾 Sao lưu ngay", "cf:backup").text("Huỷ", "cf:no");
    return reply(ctx, `Sao lưu toàn bộ MongoDB (project, session, task, approval, audit) ra\n${tildify(join(config.DATA_DIR, "backups"))}/<thời điểm>/ ?`, { reply_markup: kb });
  }));

  async function systemSummary() {
    const list = await projects.listActive();
    const active = await c.tasks.find({ status: { $in: ["running", "waiting_approval", "queued"] } }).toArray();
    const byProject = new Map<string, string[]>();
    for (const t of active) byProject.set(t.projectId, [...(byProject.get(t.projectId) ?? []), t.status]);
    const pause = queue.paused ? "⏸ Hàng đợi đang tạm dừng\n" : queue.pausedUntil ? `⏸ Tạm dừng do usage limit đến ${queue.pausedUntil.toLocaleString("vi-VN")}\n` : "";
    const rows = list.map((p) => {
      const st = byProject.get(p._id) ?? [];
      const icon = st.includes("waiting_approval") ? "🔔" : st.includes("running") ? "🟢" : st.length ? "⏳" : "💤";
      const q = st.filter((s) => s === "queued").length;
      return `${icon} ${p.name}${q ? ` (${q} chờ)` : ""}`;
    });
    const pending = await c.approvals.find({ status: "pending" }).sort({ createdAt: 1 }).toArray();
    const names = new Map(list.map((p) => [p._id, p.name]));
    const chatLink = (id: number) => String(id).replace(/^-100/, "");
    const waiting = pending.map((a) => {
      const where = a.messageId ? ` → <a href="https://t.me/c/${chatLink(a.chatId)}/${a.threadId}/${a.messageId}">mở</a>` : "";
      return `🔔 ${escapeHtml(names.get(a.projectId) ?? a.projectId)}: ${escapeHtml(a.toolName)}${where}`;
    });
    const head = `${escapeHtml(pause)}🖥 Đang chạy ${queue.runningCount}/${config.MAX_CONCURRENT_TASKS}`;
    const waitBlock = waiting.length ? `\n\n<b>Đang chờ bạn duyệt (${waiting.length})</b>\n${waiting.join("\n")}` : "";
    return `${head}${waitBlock}\n\n${rows.map(escapeHtml).join("\n") || "Chưa có project. Dùng /create."}`;
  }

  bot.command("projects", handle(async (ctx) => {
    const list = await projects.listActive();
    if (!list.length) return reply(ctx, "Chưa có project. Dùng /create.");
    const chatLink = String(ctx.chat!.id).replace(/^-100/, "");
    return reply(ctx, list.map((p) => `• <a href="https://t.me/c/${chatLink}/${p.threadId}">${escapeHtml(p.name)}</a> — <code>${escapeHtml(tildify(p.workingDirectory))}</code>`).join("\n"), { parse_mode: "HTML" });
  }));

  const createProject = async (ctx: Context, rawName: string, path: string, create: boolean) => {
    const name = validateProjectName(rawName);
    if (await projects.byName(name)) throw new ProjectError("Tên project đã tồn tại");
    const dir = resolveWorkspacePath(path, config.WORKSPACE_ROOTS, { create });
    const topic = await ctx.api.createForumTopic(ctx.chat!.id, name);
    const p = await projects.link({ name, chatId: ctx.chat!.id, threadId: topic.message_thread_id, workingDirectory: dir, userId: ctx.from!.id });
    await ctx.api.sendMessage(p.chatId, `📂 Project ${p.name} → ${tildify(dir)}\nNhắn yêu cầu ở đây để giao việc cho Claude.`, threadOpt(p.threadId));
    return reply(ctx, `✅ Đã tạo project ${p.name} và topic tương ứng.`);
  };

  const linkTopic = async (ctx: Context, path: string, name?: string) => {
    const dir = resolveWorkspacePath(path, config.WORKSPACE_ROOTS);
    const p = await projects.link({ name: name ?? basename(dir), chatId: ctx.chat!.id, threadId: threadOf(ctx), workingDirectory: dir, userId: ctx.from!.id });
    return reply(ctx, `✅ Topic này giờ là project ${p.name}\n📂 ${tildify(dir)}`);
  };

  // ---- Folder picker for /create and /link without a path ----
  // Paths do not fit in callback_data (64 bytes), so buttons carry an index into `paths`. That list only
  // grows, so a double tap or a late tap on an old keyboard still means the folder it showed.
  // shortcut: pickers live in memory (lost on restart, newest 50 kept); persist if that matters.
  type FolderPicker = { mode: "create" | "link"; name?: string; paths: string[] };
  const FOLDER_PAGE = 12;
  const pickers = new Map<string, FolderPicker>();
  const pickerKey = (ctx: Context, messageId: number) => `${ctx.chat!.id}:${threadOf(ctx)}:${messageId}`;

  const folderView = async (pk: FolderPicker, at: string, page: number) => {
    const { dir, isRoot, parent, folders } = browseWorkspace(at, config.WORKSPACE_ROOTS);
    const used = new Set((await projects.listActive()).map((p) => p.workingDirectory));
    const id = (path: string) => (pk.paths.includes(path) ? pk.paths.indexOf(path) : pk.paths.push(path) - 1);
    const pages = Math.max(1, Math.ceil(folders.length / FOLDER_PAGE));
    const pg = Math.min(page, pages - 1);
    const shown = folders.slice(pg * FOLDER_PAGE, (pg + 1) * FOLDER_PAGE);
    const kb = new InlineKeyboard();
    if (!isRoot) kb.text(`✅ Chọn "${basename(dir)}"`, `fd:s:${id(dir)}:0`).row();
    const fresh = pk.name?.toLowerCase();
    if (dir && fresh && !folders.some((f) => basename(f).toLowerCase() === fresh)) kb.text(`➕ Tạo thư mục mới "${fresh}" ở đây`, `fd:n:${id(join(dir, fresh))}:0`).row();
    shown.forEach((f, i) => {
      kb.text(`${used.has(f) ? "🔗" : "📁"} ${dir ? basename(f) : tildify(f)}`, `fd:o:${id(f)}:0`);
      if (i % 2 === 1) kb.row();
    });
    kb.row();
    if (pg > 0) kb.text("◀️", `fd:o:${id(dir)}:${pg - 1}`);
    if (pg < pages - 1) kb.text("▶️", `fd:o:${id(dir)}:${pg + 1}`);
    kb.row();
    if (parent !== null) kb.text("⬆️ Lên trên", `fd:o:${id(parent)}:0`);
    kb.text("Huỷ", "fd:x:0:0");
    const text = [
      pk.mode === "link" ? "Chọn thư mục cho topic này" : `Chọn thư mục cho project ${pk.name ?? "mới"}`,
      `📂 ${dir ? tildify(dir) : "Thư mục gốc"}${pages > 1 ? ` · trang ${pg + 1}/${pages}` : ""}`,
      "",
      !folders.length ? "Không có thư mục con." : "Bấm một thư mục để mở, rồi bấm ✅ để chọn.",
      ...(shown.some((f) => used.has(f)) ? ["🔗 = đã có project"] : []),
    ].join("\n");
    return { text, kb };
  };

  const openPicker = async (ctx: Context, mode: FolderPicker["mode"], name?: string) => {
    const pk: FolderPicker = { mode, name, paths: [] };
    const { text, kb } = await folderView(pk, "", 0);
    const m = await reply(ctx, text, { reply_markup: kb });
    pickers.set(pickerKey(ctx, m.message_id), pk);
    if (pickers.size > 50) pickers.delete(pickers.keys().next().value!);
  };

  bot.command("create", handle(async (ctx) => {
    const [name, dir] = arg(ctx).split(/\s+/).filter(Boolean);
    if (name && dir) return createProject(ctx, name, dir, true);
    if (name && (await projects.byName(validateProjectName(name)))) throw new ProjectError("Tên project đã tồn tại");
    return openPicker(ctx, "create", name);
  }));

  bot.command("link", handle(async (ctx) => {
    if (!threadOf(ctx)) return reply(ctx, "Hãy chạy /link bên trong topic muốn gắn (không phải General).");
    const [dir, name] = arg(ctx).split(/\s+/).filter(Boolean);
    if (dir) return linkTopic(ctx, dir, name);
    if (await currentProject(ctx)) throw new ProjectError("Topic này đã gắn project khác");
    return openPicker(ctx, "link");
  }));

  // fd:o:<i>:<page> open · fd:s:<i>:0 select · fd:n:<i>:0 create folder and select · fd:x:0:0 cancel
  bot.callbackQuery(/^fd:([osnx]):(\d+):(\d+)$/, handle(async (ctx) => {
    const [, act, i, page] = ctx.match as RegExpMatchArray;
    // The key holds chat, topic and message, so a picker only answers where it was posted.
    const key = pickerKey(ctx, ctx.callbackQuery.message?.message_id ?? 0);
    const pk = pickers.get(key);
    const path = pk?.paths[Number(i)];
    if (!pk || path === undefined) return ctx.answerCallbackQuery({ text: "Bảng chọn đã hết hiệu lực, gõ lại lệnh" });
    if (act === "o") {
      await ctx.answerCallbackQuery();
      const { text, kb } = await folderView(pk, path, Number(page));
      return ctx.editMessageText(text, { reply_markup: kb }).catch(() => {});
    }
    pickers.delete(key); // before any await: a double tap must not create two topics
    await ctx.answerCallbackQuery({ text: act === "x" ? "Đã huỷ" : "" }).catch(() => {});
    if (act !== "x") {
      try {
        if (pk.mode === "link") await linkTopic(ctx, path);
        else await createProject(ctx, pk.name ?? basename(path), path, act === "n");
      } catch (e) {
        pickers.set(key, pk); // let them pick another folder
        if (e instanceof ProjectError) throw new ProjectError(`${e.message}\nChọn thư mục khác, hoặc đặt tên riêng: /create <tên>`);
        throw e;
      }
    }
    retireCallbackMessage(ctx);
  }));

  bot.command("rename", handle(async (ctx) => {
    const p = await needProject(ctx);
    if (!p) return;
    const name = arg(ctx);
    if (!name) return reply(ctx, "Cú pháp: /rename <tên mới>");
    await projects.update(p._id, { name }, ctx.from!.id);
    await ctx.api.editForumTopic(p.chatId, p.threadId, { name }).catch((e) => logger.warn({ err: String(e) }, "editForumTopic failed"));
    return reply(ctx, `✅ Đã đổi tên thành ${name}`);
  }));

  bot.command("archive", handle(async (ctx) => {
    const p = await needProject(ctx);
    if (!p) return;
    const kb = new InlineKeyboard().text("🗄 Xác nhận lưu trữ", `cf:archive:${p._id}`).text("Huỷ", "cf:no");
    return reply(ctx, `Lưu trữ project ${p.name}? Source code trên máy KHÔNG bị xoá; topic sẽ ngừng nhận việc.`, { reply_markup: kb });
  }));

  bot.command("delete", handle(async (ctx) => {
    const p = await needProject(ctx);
    if (!p) return;
    const kb = new InlineKeyboard().text("🗑 Xoá vĩnh viễn", `cf:delete:${p._id}`).text("Huỷ", "cf:no");
    return reply(ctx, `Xoá project ${p.name}?\n• Xoá topic này và toàn bộ dữ liệu bot lưu (session, task, lịch, file đã gửi vào inbox) — KHÔNG hoàn tác được.\n• Thư mục ${tildify(p.workingDirectory)} và transcript Claude trên máy GIỮ NGUYÊN.\nChỉ muốn ẩn đi thì dùng /archive.`, { reply_markup: kb });
  }));

  bot.command("cwd", handle(async (ctx) => {
    const p = await needProject(ctx);
    if (p) return reply(ctx, `📂 ${p.workingDirectory}`);
  }));

  // /clear mirrors the CLI: a fresh session is a clean context; the old one stays resumable.
  bot.command(["new", "clear"], handle(async (ctx) => {
    const p = await needProject(ctx);
    if (!p) return;
    if (await queue.activeTaskOf(p._id)) return reply(ctx, "Đang có task chạy. /stop trước khi tạo session mới.");
    const s = await projects.newSession(p._id);
    return reply(ctx, `🆕 Session mới ${s._id.slice(0, 8)}. Session cũ vẫn có thể /resume.`);
  }));

  /** Switch the project to a session: one of ours, or one Claude Code has on disk (e.g. from the CLI). */
  const switchSession = async (p: ProjectDoc, want: string) => {
    if (await queue.activeTaskOf(p._id)) throw new ProjectError("Đang có task chạy. /stop trước.");
    const s = await projects.resumeSession(p._id, want).catch(async (e) => {
      const disk = ((await provider.listSessions?.(p.workingDirectory).catch(() => [])) ?? []).filter((d) => d.id.startsWith(want));
      if (!/^[0-9a-f-]{4,36}$/.test(want) || disk.length !== 1) throw e;
      return projects.adoptSession(p._id, disk[0]!.id, disk[0]!.title);
    });
    const recent = ((await provider.listSessions?.(p.workingDirectory).catch(() => [])) ?? []).find((d) => d.id === s._id);
    const busy = recent && Date.now() - recent.lastActivityAt.getTime() < 2 * 60_000 ? "\n⚠️ Session này vừa được ghi trong 2 phút qua — nếu đang mở ở CLI, đừng gõ ở cả hai nơi cùng lúc." : "";
    return `▶️ Đã chuyển sang session <code>${s._id.slice(0, 8)}</code> — ${escapeHtml(s.title)}${busy}\nMở trên máy: <code>cd ${escapeHtml(tildify(p.workingDirectory))} &amp;&amp; claude --resume ${s._id}</code>`;
  };

  bot.command("sessions", handle(async (ctx) => {
    const p = await needProject(ctx);
    if (!p) return;
    // Bot sessions (DB) + every session Claude Code has on disk for this folder, CLI included.
    const ours = new Map((await projects.listSessions(p._id)).map((s) => [s._id, s]));
    const disk = (await provider.listSessions?.(p.workingDirectory).catch(() => [])) ?? [];
    const rows = new Map<string, { id: string; title: string; at: Date; cli: boolean }>();
    for (const s of ours.values()) rows.set(s._id, { id: s._id, title: s.title, at: s.lastActivityAt, cli: false });
    for (const s of disk) rows.set(s.id, { id: s.id, title: s.title || ours.get(s.id)?.title || "", at: s.lastActivityAt, cli: !ours.has(s.id) });
    const list = [...rows.values()].sort((a, b) => b.at.getTime() - a.at.getTime()).slice(0, 10);
    if (!list.length) return reply(ctx, "Chưa có session nào.");
    // <code> = tap to copy in Telegram; buttons switch in one tap.
    const lines = list.map((s) => `${s.id === p.activeSessionId ? "✅" : s.cli ? "💻" : "•"} <code>${s.id.slice(0, 8)}</code> · ${s.at.toLocaleString("vi-VN")}\n   ${escapeHtml(s.title || "(trống)")}`);
    const kb = new InlineKeyboard();
    for (const s of list) {
      if (s.id === p.activeSessionId) continue;
      const label = `${s.cli ? "💻" : "▶️"} ${s.id.slice(0, 8)} · ${s.title || "(trống)"}`;
      kb.text(label.length > 48 ? label.slice(0, 47) + "…" : label, `rs:${p._id}:${s.id}`).row();
    }
    const here = p.activeSessionId ? `\n\nMở session hiện tại trên máy (chạm để copy):\n<code>cd ${escapeHtml(tildify(p.workingDirectory))} &amp;&amp; claude --resume ${p.activeSessionId}</code>` : "";
    return reply(ctx, `${lines.join("\n")}\n\n✅ đang dùng · 💻 tạo từ CLI. Bấm nút để chuyển.${here}`, { parse_mode: "HTML", reply_markup: kb });
  }));

  bot.callbackQuery(/^rs:([0-9a-f]{12}):([0-9a-f-]{36})$/, handle(async (ctx) => {
    const [, pid, sid] = ctx.match as RegExpMatchArray;
    const p = await projects.byId(pid!);
    if (!p || p.status !== "active" || p.chatId !== ctx.chat?.id || p.threadId !== threadOf(ctx)) return ctx.answerCallbackQuery({ text: "Project không hợp lệ" });
    let text: string;
    try {
      text = await switchSession(p, sid!);
    } catch (e) {
      if (e instanceof ProjectError) return ctx.answerCallbackQuery({ text: e.message });
      throw e;
    }
    await ctx.answerCallbackQuery({ text: "Đã chuyển session" });
    retireCallbackMessage(ctx);
    return reply(ctx, text, { parse_mode: "HTML" }, { ephemeral: false });
  }));

  bot.command("resume", handle(async (ctx) => {
    const p = await needProject(ctx);
    if (!p) return;
    if (!arg(ctx)) return reply(ctx, "Cú pháp: /resume <session id> (hoặc /sessions rồi bấm nút)");
    return reply(ctx, await switchSession(p, arg(ctx).toLowerCase()), { parse_mode: "HTML" });
  }));

  bot.command("stop", handle(async (ctx) => {
    const p = await needProject(ctx);
    if (!p) return;
    const t = await queue.activeTaskOf(p._id);
    if (!t) return reply(ctx, "Không có task đang chạy.");
    await queue.cancel(t._id, ctx.from!.id);
    return reply(ctx, `⏹ Đang dừng task ${t._id}…`);
  }));

  // ---- Model / effort: catalog comes from the agent CLI itself; two-step pick like the CLIs ----
  const MODEL_RE = /^[a-z0-9][a-z0-9.\-\[\]]{1,63}$/i;
  const catalog = () => provider.listModels().catch((e) => (logger.warn({ err: String(e) }, "listModels failed"), [] as ModelInfo[]));
  const findModel = (list: ModelInfo[], id: string) => list.find((m) => m.id.toLowerCase() === id.toLowerCase());
  const effortLabel = (p: ProjectDoc) => p.effort ?? "mặc định";
  const cb = (s: string) => (Buffer.byteLength(s) <= 64 ? s : null); // Telegram callback_data limit

  const modelPicker = (p: ProjectDoc, list: ModelInfo[], showMore: boolean) => {
    const kb = new InlineKeyboard();
    const shown = list.filter((m) => showMore || !m.more);
    shown.forEach((m, i) => {
      const data = cb(`m1:${p._id}:${m.id}`);
      if (data) kb.text(`${m.id === p.model ? "● " : ""}${m.displayName}`, data);
      if (i % 2 === 1) kb.row();
    });
    if (!showMore && list.some((m) => m.more)) kb.row().text("Khác…", `m0:${p._id}:more`);
    return kb;
  };
  const modelPickerText = (p: ProjectDoc, list: ModelInfo[]) =>
    [`🤖 ${provider.displayName} — chọn model cho ${p.name}`, `Hiện tại: ${p.model} · effort ${effortLabel(p)}`, "", ...list.filter((m) => !m.more).map((m) => `• ${m.displayName} — ${m.description}`)].join("\n");

  const effortPicker = (p: ProjectDoc, m: ModelInfo) => {
    const kb = new InlineKeyboard();
    m.efforts.forEach((e, i) => {
      const data = cb(`m2:${p._id}:${m.id}:${e}`);
      if (data) kb.text(`${p.model === m.id && p.effort === e ? "● " : ""}${e}${e === m.defaultEffort ? " (mặc định)" : ""}`, data);
      if (i % 3 === 2) kb.row();
    });
    const def = cb(`m2:${p._id}:${m.id}:-`);
    if (def && !m.defaultEffort) kb.row().text("Mặc định của agent", def);
    return kb.row().text("← Đổi model", `m0:${p._id}:back`);
  };

  async function saveModel(p: ProjectDoc, model: string, effort: string | null, userId: number) {
    await projects.update(p._id, { model, effort }, userId);
    return `✅ ${p.name}: ${model} · effort ${effort ?? "mặc định"} (áp dụng từ task tiếp theo)`;
  }

  bot.command("model", handle(async (ctx) => {
    const p = await needProject(ctx);
    if (!p) return;
    const [m, e] = arg(ctx).split(/\s+/).filter(Boolean);
    const list = await catalog();
    if (!m) {
      if (!list.length) return reply(ctx, `🤖 Model: ${p.model} · effort ${effortLabel(p)}\nKhông lấy được danh sách model từ ${provider.displayName}. Gõ: /model <tên> [effort]`);
      return reply(ctx, modelPickerText(p, list), { reply_markup: modelPicker(p, list, false) });
    }
    if (!MODEL_RE.test(m)) throw new ProjectError("Tên model không hợp lệ");
    const info = findModel(list, m);
    if (list.length && !info) throw new ProjectError(`${provider.displayName} không có model "${m}". Gõ /model để xem danh sách.`);
    const model = info?.id ?? m;
    if (!e) {
      // Like the CLIs: after the model, ask for the effort (when the model has one).
      if (info?.efforts.length) return reply(ctx, `🤖 ${info.displayName} — chọn effort:`, { reply_markup: effortPicker(p, info) });
      return reply(ctx, await saveModel(p, model, null, ctx.from!.id));
    }
    if (info && !info.efforts.includes(e)) throw new ProjectError(info.efforts.length ? `${info.displayName} hỗ trợ effort: ${info.efforts.join(", ")}` : `${info.displayName} không có tuỳ chọn effort`);
    return reply(ctx, await saveModel(p, model, e, ctx.from!.id));
  }));

  bot.command("effort", handle(async (ctx) => {
    const p = await needProject(ctx);
    if (!p) return;
    const e = arg(ctx);
    const info = findModel(await catalog(), p.model);
    if (!e) {
      if (info?.efforts.length) return reply(ctx, `🤖 ${info.displayName} — chọn effort:`, { reply_markup: effortPicker(p, info) });
      return reply(ctx, `⚡ Effort: ${effortLabel(p)}`);
    }
    if (e === "default") return reply(ctx, await saveModel(p, p.model, null, ctx.from!.id));
    if (info && !info.efforts.includes(e)) throw new ProjectError(info.efforts.length ? `${info.displayName} hỗ trợ effort: ${info.efforts.join(", ")}, default` : `${info.displayName} không có tuỳ chọn effort`);
    if (!/^[a-z]{2,12}$/.test(e)) throw new ProjectError("Effort không hợp lệ");
    return reply(ctx, await saveModel(p, p.model, e, ctx.from!.id));
  }));

  // m0 = back to model list / show more · m1 = model picked → effort step · m2 = effort picked → save
  bot.callbackQuery(/^m([012]):([0-9a-f]{12}):([^:]+)(?::([^:]+))?$/, handle(async (ctx) => {
    const [, step, pid, a, b] = ctx.match as RegExpMatchArray;
    const p = await projects.byId(pid!);
    if (!p || p.status !== "active" || p.chatId !== ctx.chat?.id) return ctx.answerCallbackQuery({ text: "Project không hợp lệ" });
    const list = await catalog();
    if (step === "0") {
      await ctx.answerCallbackQuery();
      return ctx.editMessageText(modelPickerText(p, list), { reply_markup: modelPicker(p, list, a === "more") }).catch(() => {});
    }
    const info = findModel(list, a!);
    if (!info) return ctx.answerCallbackQuery({ text: "Model không còn trong danh sách" });
    if (step === "1") {
      await ctx.answerCallbackQuery();
      if (!info.efforts.length) {
        const msg = await saveModel(p, info.id, null, ctx.from.id);
        await ctx.answerCallbackQuery({ text: msg.slice(0, 190) });
        return retireCallbackMessage(ctx);
      }
      return ctx.editMessageText(`🤖 ${info.displayName}\n${info.description}\n\nChọn effort:`, { reply_markup: effortPicker(p, info) }).catch(() => {});
    }
    const effort = b === "-" ? null : b!;
    if (effort && !info.efforts.includes(effort)) return ctx.answerCallbackQuery({ text: "Effort không hợp lệ" });
    const msg = await saveModel(p, info.id, effort, ctx.from.id);
    await ctx.answerCallbackQuery({ text: msg.slice(0, 190) });
    return retireCallbackMessage(ctx);
  }));

  bot.command("mode", handle(async (ctx) => {
    const p = await needProject(ctx);
    if (!p) return;
    const m = arg(ctx);
    if (m && !(PERMISSION_MODES as readonly string[]).includes(m)) throw new ProjectError(`Mode không hợp lệ. Chọn: ${PERMISSION_MODES.join(", ")}`);
    if (m) {
      const kb = new InlineKeyboard().text(`Xác nhận → ${m}`, `cf:mode:${p._id}:${m}`).text("Huỷ", "cf:no");
      return reply(ctx, `Đổi permission mode của ${p.name}: ${p.permissionMode} → ${m}?`, { reply_markup: kb });
    }
    // Bare /mode: one tap picks (the tap is the confirmation).
    const kb = new InlineKeyboard();
    PERMISSION_MODES.forEach((x, i) => {
      kb.text(`${x === p.permissionMode ? "● " : ""}${x}`, `cf:mode:${p._id}:${x}`);
      if (i % 2 === 1) kb.row();
    });
    const lines = PERMISSION_MODES.map((x) => `• ${x} — ${MODE_DESC[x]}`);
    return reply(ctx, `🔐 ${p.name}: ${p.permissionMode}\n\n${lines.join("\n")}\n\n(bypassPermissions bị vô hiệu hoá)`, { reply_markup: kb.row().text("Huỷ", "cf:no") });
  }));

  // Per-project instructions (like a CLAUDE.md that lives in the bot, not the repo).
  const MAX_PROMPT = 2000;
  bot.command("prompt", handle(async (ctx) => {
    const p = await needProject(ctx);
    if (!p) return;
    const text = arg(ctx);
    if (!text) {
      return reply(ctx, p.systemPrompt
        ? `📝 Chỉ dẫn riêng của ${p.name}:\n\n${p.systemPrompt}\n\n/prompt off để xoá.`
        : `Chưa có chỉ dẫn riêng cho ${p.name}.\nCú pháp: /prompt <nội dung> — nối vào system prompt của Claude cho project này.`);
    }
    if (text.length > MAX_PROMPT) throw new ProjectError(`Tối đa ${MAX_PROMPT} ký tự (giữ ngắn để đỡ tốn context mỗi lượt).`);
    const off = text.toLowerCase() === "off";
    await projects.update(p._id, { systemPrompt: off ? null : text }, ctx.from!.id);
    // Claude Code keeps the system prompt fixed for a conversation, so it takes effect in a new session.
    return reply(ctx, `${off ? "🗑 Đã xoá" : "✅ Đã lưu"} chỉ dẫn riêng của ${p.name}. Áp dụng từ session mới: /new (session đang dùng giữ prompt cũ để tận dụng cache).`);
  }));

  // ---- Skills: catalog from the agent CLI. Find fast: ⭐ recent, groups by source, live inline search ----
  const SKILL_PAGE = 8;
  const skillsOf = (p: ProjectDoc) =>
    provider.listSkills ? provider.listSkills(p.workingDirectory).catch((e) => (logger.warn({ err: String(e) }, "listSkills failed"), [] as SkillInfo[])) : Promise.resolve([] as SkillInfo[]);
  // shortcut: pending picks live in memory (lost on restart, 10 min TTL); persist if that matters.
  const pendingSkill = new Map<string, { name: string; at: number }>();
  const topicKey = (ctx: Context) => `${ctx.chat!.id}:${threadOf(ctx)}`;

  /** Most used skills in this project, from task history (no extra collection). */
  async function recentSkills(p: ProjectDoc, all: SkillInfo[], n = 6): Promise<SkillInfo[]> {
    const rows = await c.tasks.find({ projectId: p._id, prompt: { $regex: "^/" } }, { projection: { prompt: 1 } }).sort({ createdAt: -1 }).limit(200).toArray();
    const count = new Map<string, number>();
    for (const r of rows) {
      const name = /^\/([^\s]+)/.exec(r.prompt)?.[1]?.toLowerCase();
      if (name) count.set(name, (count.get(name) ?? 0) + 1);
    }
    return [...count.entries()].sort((a, b) => b[1] - a[1]).map(([name]) => all.find((s) => s.name.toLowerCase() === name)).filter((s): s is SkillInfo => !!s).slice(0, n);
  }

  const groupOf = (s: SkillInfo) => (s.source.startsWith("plugin ") ? s.source.slice(7) : s.source);
  const GROUP_LABEL: Record<string, string> = { user: "👤 Của bạn", project: "📁 Project này", synced: "☁️ Synced" };
  const groupLabel = (g: string) => GROUP_LABEL[g] ?? `🧩 ${g}`;
  const skillBtn = (kb: InlineKeyboard, s: SkillInfo) => {
    const data = cb(`sk:s:${s.name}`);
    if (data) kb.text(s.name, data).row();
  };
  const inlineSearchBtn = (kb: InlineKeyboard, query = "") => {
    if (bot.botInfo?.supports_inline_queries) kb.switchInlineCurrent("🔎 Gõ để lọc skill…", query).row();
  };

  async function skillHome(p: ProjectDoc, all: SkillInfo[]) {
    const kb = new InlineKeyboard();
    inlineSearchBtn(kb);
    const recent = await recentSkills(p, all);
    for (const s of recent) skillBtn(kb, s);
    const groups = new Map<string, number>();
    for (const s of all) groups.set(groupOf(s), (groups.get(groupOf(s)) ?? 0) + 1);
    const order = (g: string) => ({ project: 0, user: 1, synced: 3 })[g] ?? 2;
    [...groups.entries()].sort((a, b) => order(a[0]) - order(b[0]) || b[1] - a[1]).forEach(([g, n], i) => {
      const data = cb(`sk:g:${g}:0`);
      if (data) kb.text(`${groupLabel(g)} (${n})`, data);
      if (i % 2 === 1) kb.row();
    });
    const text = [
      `🧩 ${all.length} skill · ${p.name}`,
      recent.length ? "⭐ Hay dùng ở trên, hoặc chọn nhóm:" : "Chọn nhóm:",
      "",
      bot.botInfo?.supports_inline_queries ? "Nhanh nhất: bấm 🔎 rồi gõ vài chữ, danh sách lọc ngay." : "Tìm nhanh: /skill <từ khoá> · hoặc gõ thẳng /tên-skill <yêu cầu>",
    ].join("\n");
    return { text, kb };
  }

  /** A page of skills, filtered by group (g) or search query (q). */
  const skillList = (all: SkillInfo[], filter: { g?: string; q?: string }, page: number) => {
    const hits = filter.g ? all.filter((s) => groupOf(s) === filter.g).sort((a, b) => a.name.localeCompare(b.name)) : searchSkills(all, filter.q ?? "");
    const pages = Math.max(1, Math.ceil(hits.length / SKILL_PAGE));
    const pg = Math.min(Math.max(0, page), pages - 1);
    const shown = hits.slice(pg * SKILL_PAGE, (pg + 1) * SKILL_PAGE);
    const kb = new InlineKeyboard();
    for (const s of shown) skillBtn(kb, s);
    const nav = (n: number) => (filter.g ? cb(`sk:g:${filter.g}:${n}`) : cb(`sk:p:${n}:${filter.q ?? ""}`)) ?? `sk:p:${n}:`;
    if (pg > 0) kb.text("◀️", nav(pg - 1));
    if (pg < pages - 1) kb.text("▶️", nav(pg + 1));
    kb.row();
    inlineSearchBtn(kb, filter.q ?? "");
    kb.text("← Tất cả nhóm", "sk:h");
    const head = filter.g ? `${groupLabel(filter.g)} — ${hits.length} skill` : `🔎 ${hits.length} skill khớp "${filter.q}"`;
    const text = [
      `${head} · trang ${pg + 1}/${pages}`,
      "",
      ...shown.map((s) => `• ${s.name} — ${s.description.replace(/\s+/g, " ").slice(0, 80)}`),
      ...(hits.length ? [] : ["Không có skill nào khớp. Thử từ khoá khác."]),
    ].join("\n");
    return { text, kb };
  };

  const skillDetail = (s: SkillInfo) => `🧩 /${s.name} · ${groupLabel(groupOf(s))}\n\n${s.description.slice(0, 1500)}`;
  const skillPickKb = (s: SkillInfo) => {
    const use = cb(`sk:u:${s.name}`);
    const run = cb(`sk:r:${s.name}`);
    const kb = new InlineKeyboard();
    if (use) kb.text("✍️ Dùng + gõ yêu cầu", use);
    if (run) kb.text("▶️ Chạy luôn", run);
    return kb.row().text("← Quay lại", "sk:h");
  };

  const pickSkill = async (ctx: Context, s: SkillInfo) => {
    pendingSkill.set(topicKey(ctx), { name: s.name, at: Date.now() });
    const kb = new InlineKeyboard();
    const run = cb(`sk:r:${s.name}`);
    if (run) kb.text("▶️ Chạy luôn (không kèm yêu cầu)", run).row();
    kb.text("Bỏ chọn", "sk:x");
    return reply(ctx, `🧩 /${s.name} — gửi yêu cầu tiếp theo, nó sẽ chạy với skill này.`, { reply_markup: kb }, { ephemeral: true });
  };

  bot.command("skill", handle(async (ctx) => {
    const p = await needProject(ctx);
    if (!p) return;
    const all = await skillsOf(p);
    if (!all.length) return reply(ctx, `Không lấy được danh sách skill từ ${provider.displayName}.`);
    const q = arg(ctx).slice(0, 40);
    if (!q) {
      const { text, kb } = await skillHome(p, all);
      return reply(ctx, text, { reply_markup: kb });
    }
    const exact = all.find((s) => s.name.toLowerCase() === q.toLowerCase());
    if (exact) return reply(ctx, skillDetail(exact), { reply_markup: skillPickKb(exact) });
    const { text, kb } = skillList(all, { q }, 0);
    return reply(ctx, text, { reply_markup: kb });
  }));

  // sk:h home · sk:g:<group>:<page> · sk:p:<page>:<query> · sk:s:<name> detail · sk:u:<name> pick · sk:r:<name> run now · sk:x clear
  bot.callbackQuery(/^sk:(?:(h|x)|g:([^:]+):(\d+)|p:(\d+):(.*)|([sur]):(.+))$/, handle(async (ctx) => {
    const [, simple, group, gpage, page, query, act, name] = ctx.match as RegExpMatchArray;
    const p = await currentProject(ctx);
    if (!p || p.chatId !== ctx.chat?.id) return ctx.answerCallbackQuery({ text: "Project không hợp lệ" });
    if (simple === "x") {
      pendingSkill.delete(topicKey(ctx));
      await ctx.answerCallbackQuery({ text: "Đã bỏ chọn skill" });
      return retireCallbackMessage(ctx);
    }
    const all = await skillsOf(p);
    const show = async (v: { text: string; kb: InlineKeyboard }) => {
      await ctx.answerCallbackQuery();
      return ctx.editMessageText(v.text, { reply_markup: v.kb }).catch(() => {});
    };
    if (simple === "h") return show(await skillHome(p, all));
    if (group !== undefined) return show(skillList(all, { g: group }, Number(gpage)));
    if (page !== undefined) return show(skillList(all, { q: query ?? "" }, Number(page)));
    const s = all.find((x) => x.name === name);
    if (!s) return ctx.answerCallbackQuery({ text: "Skill không còn trong danh sách" });
    if (act === "s") return show({ text: skillDetail(s), kb: skillPickKb(s) });
    retireCallbackMessage(ctx);
    if (act === "r") {
      pendingSkill.delete(topicKey(ctx));
      await queue.enqueue({ project: p, prompt: `/${s.name}`, userId: ctx.from.id });
      return ctx.answerCallbackQuery({ text: `▶️ Đang chạy /${s.name}` });
    }
    await ctx.answerCallbackQuery({ text: `Đã chọn /${s.name}` });
    return pickSkill(ctx, s);
  }));

  // Live search while typing "@bot <words>" (inline mode must be enabled with @BotFather /setinline).
  // Inline queries carry no chat, so: allowlisted user only, skills of their most recently active project.
  bot.on("inline_query", async (ctx) => {
    if (!allow.users.has(String(ctx.from.id))) return ctx.answerInlineQuery([], { cache_time: 0, is_personal: true });
    const p = (await projects.listActive())[0];
    const all = p ? await skillsOf(p) : [];
    const hits = searchSkills(all, ctx.inlineQuery.query.slice(0, 40)).slice(0, 30);
    await ctx.answerInlineQuery(
      hits.map((s) => ({
        type: "article" as const,
        id: createHash("sha1").update(s.name).digest("hex").slice(0, 32),
        title: `/${s.name}`,
        description: s.description.replace(/\s+/g, " ").slice(0, 120),
        input_message_content: { message_text: `/${s.name}` },
      })),
      { cache_time: 30, is_personal: true },
    );
  });

  bot.command("tasks", handle(async (ctx) => {
    const p = await currentProject(ctx);
    const list = await c.tasks.find(p ? { projectId: p._id } : {}).sort({ createdAt: -1 }).limit(10).toArray();
    if (!list.length) return reply(ctx, "Chưa có task.");
    const names = new Map((await projects.listActive()).map((x) => [x._id, x.name]));
    return reply(ctx, list.map((t) => `${STATUS_ICON[t.status]} ${t._id}${p ? "" : ` [${names.get(t.projectId) ?? "?"}]`} · ${t.createdAt.toLocaleString("vi-VN")}\n   ${t.prompt.slice(0, 80).replace(/\s+/g, " ")}`).join("\n"));
  }));

  bot.command("queue", handle(async (ctx) => {
    const list = await c.tasks.find({ status: { $in: ["queued", "running", "waiting_approval"] } }).sort({ priority: -1, createdAt: 1 }).toArray();
    const names = new Map((await projects.listActive()).map((x) => [x._id, x.name]));
    const head = queue.paused ? "⏸ Đang tạm dừng (/continue)\n" : "";
    if (!list.length) return reply(ctx, head + "Hàng đợi trống.");
    return reply(ctx, head + list.map((t) => `${STATUS_ICON[t.status]} ${t._id} [${names.get(t.projectId) ?? "?"}] ${t.prompt.slice(0, 60).replace(/\s+/g, " ")}`).join("\n"));
  }));

  bot.command("cancel", handle(async (ctx) => {
    const id = arg(ctx);
    if (!/^[0-9a-f]{12}$/.test(id)) return reply(ctx, "Cú pháp: /cancel <task id> (xem /queue)");
    return reply(ctx, (await queue.cancel(id, ctx.from!.id)) ? `⏹ Đã huỷ/dừng task ${id}` : "Không tìm thấy task đang chờ/chạy với id này.");
  }));

  bot.command("retry", handle(async (ctx) => {
    const p = await needProject(ctx);
    if (!p) return;
    const r = await queue.retryLast(p._id, ctx.from!.id);
    return reply(ctx, r ? `🔁 Đã xếp lại task mới ${r.task._id}` : "Không có task lỗi/gián đoạn để chạy lại.");
  }));

  bot.command("pause", handle(async (ctx) => {
    await queue.setPaused(true);
    await audit(c, { userId: ctx.from!.id, action: "queue.pause" });
    return reply(ctx, "⏸ Đã tạm dừng hàng đợi (task đang chạy vẫn tiếp tục). /continue để chạy tiếp.");
  }));

  bot.command("continue", handle(async (ctx) => {
    await queue.setPaused(false);
    await audit(c, { userId: ctx.from!.id, action: "queue.resume" });
    return reply(ctx, "▶️ Hàng đợi tiếp tục.");
  }));

  // ---- Dashboard: system summary + buttons, edited in place ----
  const dashboard = async () => {
    const running = await c.tasks.find({ status: { $in: ["running", "waiting_approval"] } }).toArray();
    const names = new Map((await projects.listActive()).map((p) => [p._id, p.name]));
    const kb = new InlineKeyboard().text("🔄 Làm mới", "dash:refresh").text(queue.paused ? "▶️ Tiếp tục hàng đợi" : "⏸ Tạm dừng hàng đợi", queue.paused ? "dash:resume" : "dash:pause");
    for (const t of running.slice(0, 8)) kb.row().text(`⏹ Dừng ${names.get(t.projectId) ?? t.projectId} (${formatDuration(Date.now() - (t.startedAt?.getTime() ?? Date.now()))})`, `stop:${t._id}`);
    const stamp = `\n\n<i>Cập nhật ${new Date().toLocaleTimeString("vi-VN")}</i>`;
    return { text: (await systemSummary()) + stamp, extra: { parse_mode: "HTML" as const, reply_markup: kb, link_preview_options: { is_disabled: true } } };
  };

  bot.command("dashboard", handle(async (ctx) => {
    const d = await dashboard();
    return reply(ctx, d.text, d.extra, { ephemeral: false });
  }));

  bot.callbackQuery(/^dash:(refresh|pause|resume)$/, handle(async (ctx) => {
    const act = (ctx.match as RegExpMatchArray)[1];
    if (act !== "refresh") {
      await queue.setPaused(act === "pause");
      await audit(c, { userId: ctx.from.id, action: act === "pause" ? "queue.pause" : "queue.resume" });
    }
    await ctx.answerCallbackQuery({ text: act === "pause" ? "Đã tạm dừng" : act === "resume" ? "Hàng đợi tiếp tục" : "" });
    const d = await dashboard();
    await ctx.editMessageText(d.text, d.extra).catch(() => {}); // "message is not modified" is fine
  }));

  bot.command("usage", handle(async (ctx) => {
    const r = queue.lastRateLimit;
    if (!r) return reply(ctx, "Chưa có dữ liệu usage — sẽ có sau task đầu tiên (Claude Code gửi kèm rate_limit_event).");
    const w = Object.entries(r.windows ?? {}).map(([k, v]) => `• ${k}: ${v.utilization !== undefined ? Math.round(v.utilization * 100) + "%" : "?"}${v.resetsAt ? ` · reset ${new Date(v.resetsAt * 1000).toLocaleString("vi-VN")}` : ""}`);
    return reply(ctx, `📊 Claude Pro usage: ${r.status}\n${w.join("\n")}`);
  }));

  bot.command("health", handle(async (ctx) => {
    const t0 = Date.now();
    const ok = await db.db.command({ ping: 1 }).then(() => true, () => false);
    const mem = process.memoryUsage().rss / 1024 / 1024;
    return reply(ctx, [
      `🩺 Uptime ${formatDuration(Date.now() - deps.startedAt.getTime())}`,
      `🍃 MongoDB: ${ok ? `ok (${Date.now() - t0}ms)` : "LỖI"}`,
      `🤖 ${deps.claudeVersion}`,
      `🔄 Đang chạy ${queue.runningCount}/${config.MAX_CONCURRENT_TASKS}${queue.paused ? " · ⏸ paused" : ""}`,
      `💾 RSS ${mem.toFixed(0)} MB · pid ${process.pid}`,
    ].join("\n"));
  }));

  // ---- Callbacks ----
  bot.callbackQuery(/^ap:([0-9a-f]{16}):([arsd])$/, handle(async (ctx) => {
    const [, id, act] = ctx.match as RegExpMatchArray;
    if (act === "d") {
      const a = await c.approvals.findOne({ _id: id });
      await ctx.answerCallbackQuery();
      if (!a || a.chatId !== ctx.chat?.id) return;
      return reply(ctx, `🔎 ${a.toolName}\n\n${a.input}`.slice(0, 4000));
    }
    const a = await c.approvals.findOne({ _id: id });
    // Bind the tap to the topic the request was posted in.
    if (!a || a.chatId !== ctx.chat?.id || a.threadId !== threadOf(ctx)) return ctx.answerCallbackQuery({ text: "Yêu cầu không hợp lệ" });
    const r = await approvals.decide(id!, ctx.from.id, act === "r" ? "rejected" : "approved", act === "s");
    return ctx.answerCallbackQuery({ text: r.ok ? ({ a: "Đã duyệt", s: "Đã duyệt — không hỏi lại trong phiên này", r: "Đã từ chối" } as Record<string, string>)[act!] : r.reason });
  }));

  bot.callbackQuery(/^stop:([0-9a-f]{12})$/, handle(async (ctx) => {
    const id = (ctx.match as RegExpMatchArray)[1]!;
    const t = await c.tasks.findOne({ _id: id });
    if (!t || t.chatId !== ctx.chat?.id) return ctx.answerCallbackQuery({ text: "Không tìm thấy task" });
    const ok = await queue.cancel(id, ctx.from.id);
    return ctx.answerCallbackQuery({ text: ok ? "Đang dừng…" : "Task đã kết thúc" });
  }));

  bot.callbackQuery("status", handle(async (ctx) => {
    await ctx.answerCallbackQuery();
    const p = await currentProject(ctx);
    if (!p) return reply(ctx, await systemSummary(), { parse_mode: "HTML" });
    const t = await queue.activeTaskOf(p._id);
    return reply(ctx, t ? `${STATUS_ICON[t.status]} ${t.status} · ${formatDuration(Date.now() - (t.startedAt?.getTime() ?? Date.now()))}` : "💤 Không có task đang chạy");
  }));

  bot.callbackQuery("cf:no", handle(async (ctx) => {
    await ctx.answerCallbackQuery({ text: "Đã huỷ" });
    retireCallbackMessage(ctx);
  }));

  bot.callbackQuery("cf:backup", handle(async (ctx) => {
    retireCallbackMessage(ctx);
    await ctx.answerCallbackQuery({ text: "Đang sao lưu…" });
    const dir = join(config.DATA_DIR, "backups", new Date().toISOString().replace(/[:.]/g, "-"));
    const counts = await backupDatabase(c, dir);
    await audit(c, { userId: ctx.from.id, action: "db.backup", detail: { dir, counts } });
    const summary = Object.entries(counts).map(([k, v]) => `${k}: ${v}`).join(" · ");
    return reply(ctx, `💾 Đã sao lưu vào ${tildify(dir)}\n${summary}`, {}, { ephemeral: false });
  }));

  bot.callbackQuery(/^cf:(archive|mode|delete):([0-9a-f]{12})(?::(\w+))?$/, handle(async (ctx) => {
    const [, action, pid, extra] = ctx.match as RegExpMatchArray;
    const p = await projects.byId(pid!);
    if (!p || p.status !== "active" || p.chatId !== ctx.chat?.id || p.threadId !== threadOf(ctx)) return ctx.answerCallbackQuery({ text: "Project không hợp lệ" });
    if (action === "delete") {
      if (await queue.activeTaskOf(p._id)) return ctx.answerCallbackQuery({ text: "Đang có task chạy, /stop trước" });
      await projects.remove(p._id, ctx.from.id);
      rmSync(join(config.DATA_DIR, "inbox", p._id), { recursive: true, force: true });
      await ctx.answerCallbackQuery({ text: `Đã xoá ${p.name}` });
      // Needs the "manage topics" admin right; without it the data is gone but the topic stays.
      return ctx.api.deleteForumTopic(p.chatId, p.threadId).catch((e) => {
        logger.warn({ err: String(e) }, "deleteForumTopic failed");
        return reply(ctx, `🗑 Đã xoá dữ liệu project ${p.name}. Không xoá được topic (bot cần quyền quản lý topic) — hãy xoá tay.`, {}, { ephemeral: false });
      });
    }
    retireCallbackMessage(ctx);
    if (action === "archive") {
      const t = await queue.activeTaskOf(p._id);
      if (t) return ctx.answerCallbackQuery({ text: "Đang có task chạy, /stop trước" });
      await c.tasks.updateMany({ projectId: p._id, status: "queued" }, { $set: { status: "cancelled", finishedAt: new Date() } });
      await projects.archive(p._id, ctx.from.id);
      await ctx.answerCallbackQuery({ text: "Đã lưu trữ" });
      return reply(ctx, `🗄 Đã lưu trữ ${p.name}. File trên máy giữ nguyên.`);
    }
    if (!(PERMISSION_MODES as readonly string[]).includes(extra ?? "")) return ctx.answerCallbackQuery({ text: "Mode không hợp lệ" });
    await projects.update(p._id, { permissionMode: extra as PermissionMode }, ctx.from.id);
    await ctx.answerCallbackQuery({ text: "Đã đổi" });
    return reply(ctx, `🔐 Permission mode của ${p.name}: ${extra} (áp dụng từ task tiếp theo)`);
  }));


  // ---- Plain messages → tasks ----
  const MAX_UPLOAD = 50 * 1024 * 1024; // Bot API sendDocument limit
  const sendProjectFile = async (ctx: Context, p: ProjectDoc, rel: string) => {
    const path = resolveInside(p.workingDirectory, rel);
    const st = statSync(path);
    if (!st.isFile()) throw new PathError("Không phải file. Dùng /files để xem thư mục.");
    if (st.size > MAX_UPLOAD) throw new PathError(`File quá lớn (${(st.size / 1048576).toFixed(1)} MB, tối đa 50 MB)`);
    await ctx.api.sendDocument(ctx.chat!.id, new InputFile(path), threadOpt(threadOf(ctx)));
  };

  bot.command("files", handle(async (ctx) => {
    const p = await needProject(ctx);
    if (!p) return;
    const dir = resolveInside(p.workingDirectory, arg(ctx));
    if (!statSync(dir).isDirectory()) return sendProjectFile(ctx, p, arg(ctx));
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
    const size = (n: number) => (n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(1)} MB`);
    const lines = entries.slice(0, 60).map((e) => {
      if (e.isDirectory()) return `📁 ${e.name}/`;
      try {
        return `📄 ${e.name} · ${size(statSync(join(dir, e.name)).size)}`;
      } catch {
        return `📄 ${e.name}`;
      }
    });
    if (entries.length > 60) lines.push(`… và ${entries.length - 60} mục khác`);
    const where = relative(p.workingDirectory, dir) || ".";
    return reply(ctx, `<b>📂 ${escapeHtml(where)}</b>\n<pre>${escapeHtml(lines.join("\n") || "(trống)")}</pre>\n/download &lt;đường dẫn&gt; để tải file`, { parse_mode: "HTML" });
  }));

  const SCHEDULE_HELP = "Cú pháp:\n/schedule add <phút giờ ngày tháng thứ> <yêu cầu>\n  ví dụ: /schedule add 0 9 * * 1-5 Tóm tắt commit hôm qua\n/schedule off|on|del <id>\nGiờ theo máy Mac. Tối thiểu cách nhau 15 phút; lần trước chưa xong thì bỏ qua lần này.";
  bot.command("schedule", handle(async (ctx) => {
    const p = await needProject(ctx);
    if (!p) return;
    const [sub = "", ...rest] = arg(ctx).split(/\s+/).filter(Boolean);
    if (sub === "add") {
      if (rest.length < 6) return reply(ctx, SCHEDULE_HELP);
      const s = await scheduler.add({ projectId: p._id, cron: rest.slice(0, 5).join(" "), prompt: rest.slice(5).join(" "), userId: ctx.from!.id });
      return reply(ctx, `⏰ Đã tạo lịch ${s._id} (${s.cron})\nLần chạy tới: ${s.nextRunAt.toLocaleString("vi-VN")}`, {}, { ephemeral: false });
    }
    if (["del", "off", "on"].includes(sub)) {
      const id = rest[0] ?? "";
      const ok = sub === "del" ? await scheduler.remove(p._id, id, ctx.from!.id) : await scheduler.setEnabled(p._id, id, sub === "on");
      return reply(ctx, ok ? `✅ ${sub === "del" ? "Đã xoá" : sub === "on" ? "Đã bật" : "Đã tắt"} lịch ${id}` : "Không tìm thấy lịch này trong project");
    }
    if (sub) return reply(ctx, SCHEDULE_HELP);
    const list = await scheduler.list(p._id);
    if (!list.length) return reply(ctx, `Chưa có lịch nào.\n\n${SCHEDULE_HELP}`);
    return reply(ctx, list.map((s) => `${s.enabled ? "⏰" : "⏸"} ${s._id} · ${s.cron} · tới: ${s.enabled ? s.nextRunAt.toLocaleString("vi-VN") : "tắt"}\n   ${s.prompt.slice(0, 80)}`).join("\n"));
  }));

  bot.command("download", handle(async (ctx) => {
    const p = await needProject(ctx);
    if (!p) return;
    if (!arg(ctx)) return reply(ctx, "Cú pháp: /download <đường dẫn trong project>, ví dụ /download README.md");
    await sendProjectFile(ctx, p, arg(ctx));
  }));

  bot.callbackQuery(/^dl:([0-9a-f]{12}):(\d+)$/, handle(async (ctx) => {
    const [, taskId, i] = ctx.match as RegExpMatchArray;
    const t = await c.tasks.findOne({ _id: taskId });
    const file = t?.writtenFiles?.[Number(i)];
    if (!t || !file || t.chatId !== ctx.chat?.id || t.threadId !== threadOf(ctx)) return ctx.answerCallbackQuery({ text: "Không tìm thấy file" });
    const p = await projects.byId(t.projectId);
    if (!p || p.status !== "active") return ctx.answerCallbackQuery({ text: "Project không còn hoạt động" });
    await ctx.answerCallbackQuery();
    await sendProjectFile(ctx, p, file);
  }));

  const MAX_DOWNLOAD = 20 * 1024 * 1024; // Bot API getFile limit
  /** Save a document the user sent into the project's inbox (outside the repo; passed with --add-dir). */
  const saveToInbox = async (p: ProjectDoc, fileId: string, name: string) => {
    const f = await bot.api.getFile(fileId);
    if (!f.file_path) throw new ProjectError("Telegram không trả đường dẫn file");
    const res = await fetch(`https://api.telegram.org/file/bot${config.TELEGRAM_BOT_TOKEN}/${f.file_path}`);
    if (!res.ok) throw new ProjectError(`Tải file thất bại: ${res.status}`);
    const dir = join(config.DATA_DIR, "inbox", p._id);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const safe = basename(name).replace(/[^\p{L}\p{N}._-]+/gu, "_").slice(-100) || "file";
    const path = join(dir, `${Date.now()}-${safe}`);
    await Bun.write(path, await res.arrayBuffer());
    return path;
  };

  bot.on(["message:text", "message:photo", "message:document"], handle(async (ctx) => {
    let text = ctx.msg.text ?? ctx.msg.caption ?? "";
    const p = await currentProject(ctx);
    if (text.startsWith("/")) {
      // `/<skill> <args>` is passed to the agent as the prompt, which is how skills are invoked.
      const m = /^\/([\w:.-]+)(?:@\w+)?(\s[\s\S]*)?$/.exec(text);
      const s = p && m ? (await skillsOf(p)).find((x) => x.name.toLowerCase() === m[1]!.toLowerCase()) : null;
      if (!s) return reply(ctx, "Lệnh không tồn tại. /help · /skill để xem skill");
      if (!m![2]?.trim()) return pickSkill(ctx, s); // bare "/name" (e.g. picked from inline search): ask what to do
      text = `/${s.name}${m![2]}`;
    }
    if (!p) {
      if (threadOf(ctx)) return reply(ctx, "Topic này chưa gắn project. Dùng /link để chọn thư mục.");
      return; // General chatter is ignored
    }
    const photo = ctx.msg.photo?.at(-1);
    const doc = ctx.msg.document;
    let prompt = text || (photo ? "Xem ảnh đính kèm." : doc ? "Xem tệp đính kèm." : "");
    if (doc) {
      if ((doc.file_size ?? 0) > MAX_DOWNLOAD) return reply(ctx, "📎 File quá lớn (Telegram cho bot tải tối đa 20 MB).");
      const path = await saveToInbox(p, doc.file_id, doc.file_name ?? "file");
      prompt += `\n\n[Tệp đính kèm: ${path}]`;
    }
    if (!prompt) return;
    const pick = pendingSkill.get(topicKey(ctx));
    if (pick) {
      pendingSkill.delete(topicKey(ctx));
      if (Date.now() - pick.at < 10 * 60_000 && !prompt.startsWith("/")) prompt = `/${pick.name} ${prompt}`;
    }
    const { task, ahead } = await queue.enqueue({ project: p, prompt, imageFileIds: photo ? [photo.file_id] : [], userId: ctx.from.id });
    if (ahead > 0) await reply(ctx, `📥 Đã xếp hàng (task ${task._id}, còn ${ahead} task trước).`, {}, { ephemeral: true });
    else if (queue.paused || queue.pausedUntil) await reply(ctx, `📥 Đã xếp hàng (task ${task._id}) — hàng đợi đang tạm dừng.`, {}, { ephemeral: true });
  }));


  // Must stay last: any button no handler above claimed.
  bot.on("callback_query:data", (ctx) => ctx.answerCallbackQuery({ text: "Nút đã hết hiệu lực" }));

  bot.catch((err) => logger.error({ err: String(err.error), updateId: err.ctx.update.update_id }, "bot error"));
  return bot;
}

/** Case-insensitive search: every word must appear in name or description; name hits rank first. Pure. */
export function searchSkills(all: SkillInfo[], query: string): SkillInfo[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return [...all].sort((a, b) => a.name.localeCompare(b.name));
  const score = (s: SkillInfo) => {
    const name = s.name.toLowerCase();
    const hay = `${name} ${s.description.toLowerCase()}`;
    if (!words.every((w) => hay.includes(w))) return -1;
    return words.filter((w) => name.includes(w)).length * 10 + (name.startsWith(words[0]!) ? 5 : 0);
  };
  return all
    .map((s) => [s, score(s)] as const)
    .filter(([, n]) => n >= 0)
    .sort((a, b) => b[1] - a[1] || a[0].name.localeCompare(b[0].name))
    .map(([s]) => s);
}

const escapeHtml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
