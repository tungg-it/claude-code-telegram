import { InlineKeyboard, InputFile, type Api } from "grammy";
import type { AgentEvent, AgentImage } from "../agents/types.ts";
import type { ApprovalDoc, ProjectDoc, TaskDoc } from "../database/db.ts";
import { logger } from "../logger.ts";
import { allowKey, type ApprovalNotifier } from "../permissions/approvals.ts";
import { TopicGoneError, type TaskOutcome, type TaskUI } from "../queue/taskQueue.ts";
import { isAbsolute, relative } from "node:path";
import { tildify } from "../security/paths.ts";
import { mdToTelegram, splitTelegram } from "../telegram/format.ts";
import { modelLabel, renderCard, type CardState } from "./render.ts";

export const threadOpt = (threadId: number) => (threadId ? { message_thread_id: threadId } : {});

const EDIT_DEBOUNCE_MS = 2_000;
const TOPIC_GONE_RE = /message thread not found|TOPIC_DELETED|TOPIC_ID_INVALID/i;
const MAX_INLINE_RESULT = 12_000; // longer answers go out as a file too

/** Send markdown into a topic: entity-formatted, split at 4096, plain-text fallback. */
export async function sendMarkdown(api: Api, chatId: number, threadId: number, md: string): Promise<number[]> {
  const { text, entities } = mdToTelegram(md);
  const ids: number[] = [];
  for (const chunk of splitTelegram(text, entities)) {
    try {
      const m = await api.sendMessage(chatId, chunk.text, { ...threadOpt(threadId), entities: chunk.entities as never, link_preview_options: { is_disabled: true } });
      ids.push(m.message_id);
    } catch {
      const m = await api.sendMessage(chatId, chunk.text, { ...threadOpt(threadId), link_preview_options: { is_disabled: true } });
      ids.push(m.message_id);
    }
  }
  return ids;
}

interface Live {
  card: CardState;
  startedAt: number;
  messageId?: number;
  timer?: ReturnType<typeof setTimeout>;
  lastSent: string;
}

export class TelegramUI implements TaskUI, ApprovalNotifier {
  private live = new Map<string, Live>();

  constructor(
    private api: Api,
    private botToken: string,
  ) {}

  private keyboard(taskId: string) {
    return new InlineKeyboard().text("⏹ Stop", `stop:${taskId}`).text("📊 Status", `status`);
  }

  async started(task: TaskDoc, project: ProjectDoc): Promise<number | undefined> {
    const l: Live = {
      startedAt: Date.now(),
      lastSent: "",
      card: { projectName: project.name, model: modelLabel(project.model, project.effort), cwd: tildify(project.workingDirectory), phase: "starting", elapsedMs: 0, steps: [] },
    };
    this.live.set(task._id, l);
    const text = renderCard(l.card);
    let m;
    try {
      m = await this.api.sendMessage(task.chatId, text, { ...threadOpt(task.threadId), reply_markup: this.keyboard(task._id) });
    } catch (e) {
      if (!TOPIC_GONE_RE.test(String(e))) {
        logger.warn({ err: String(e), taskId: task._id }, "status card not sent");
        return undefined; // the run still goes ahead; the answer is retried at the end
      }
      this.live.delete(task._id);
      await this.api
        .sendMessage(task.chatId, `⚠️ Topic của project ${project.name} đã bị xoá nên task không chạy. Tạo topic mới rồi gõ trong đó:\n/link ${tildify(project.workingDirectory)}\nđể chuyển project sang (giữ session, model, mode).`)
        .catch((e2) => logger.warn({ err: String(e2) }, "topic-gone notice failed"));
      throw new TopicGoneError("Topic đã bị xoá");
    }
    l.messageId = m.message_id;
    l.lastSent = text;
    return m.message_id;
  }

  event(task: TaskDoc, _project: ProjectDoc, ev: AgentEvent): void {
    const l = this.live.get(task._id);
    if (!l) return;
    const c = l.card;
    if (ev.type === "init") c.phase = "running";
    else if (ev.type === "partial") c.preview = (ev.reset ? "" : (c.preview ?? "")) + ev.text;
    else if (ev.type === "tool_use") {
      c.preview = undefined; // that text is finished; the final answer is sent as its own message
      c.steps.push({ id: ev.id, summary: ev.summary, state: "running" });
    }
    else if (ev.type === "tool_result") {
      const s = c.steps.find((x) => x.id === ev.id);
      if (s) s.state = ev.isError ? "error" : "done";
    } else return;
    this.scheduleEdit(task);
  }

  private scheduleEdit(task: TaskDoc) {
    const l = this.live.get(task._id);
    if (!l || l.timer) return;
    l.timer = setTimeout(() => {
      l.timer = undefined;
      void this.flush(task, true);
    }, EDIT_DEBOUNCE_MS);
  }

  private async flush(task: TaskDoc, withKeyboard: boolean) {
    const l = this.live.get(task._id);
    if (!l?.messageId) return;
    l.card.elapsedMs = Date.now() - l.startedAt;
    const text = renderCard(l.card);
    if (text === l.lastSent && withKeyboard) return;
    l.lastSent = text;
    await this.api
      .editMessageText(task.chatId, l.messageId, text, withKeyboard ? { reply_markup: this.keyboard(task._id) } : { reply_markup: { inline_keyboard: [] } })
      .catch((e) => logger.debug({ err: String(e) }, "card edit skipped"));
  }

  setPhase(taskId: string, phase: CardState["phase"]) {
    const l = this.live.get(taskId);
    if (l) l.card.phase = phase;
  }

  async finished(task: TaskDoc, project: ProjectDoc, o: TaskOutcome): Promise<void> {
    const l = this.live.get(task._id);
    if (l) {
      clearTimeout(l.timer);
      l.card.phase = o.status;
      l.card.preview = undefined;
      for (const s of l.card.steps) if (s.state === "running") s.state = o.status === "completed" ? "done" : "error";
      if (o.error) l.card.note = `⚠️ ${o.error.slice(0, 500)}`;
      await this.flush(task, false);
      this.live.delete(task._id);
    }
    await this.sendAnswer(task, project, o, !!l);
    await this.offerFiles(task, project, o).catch((e) => logger.warn({ err: String(e) }, "file offer failed"));
  }

  /** Buttons to fetch files Claude wrote inside the project (`dl:<task>:<i>` → bot sends it). */
  private async offerFiles(task: TaskDoc, project: ProjectDoc, o: TaskOutcome) {
    const files = (o.files ?? []).slice(0, 20).map((f, i) => [i, relative(project.workingDirectory, f)] as const).filter(([, r]) => r && !r.startsWith("..") && !isAbsolute(r));
    if (!files.length) return;
    const kb = new InlineKeyboard();
    for (const [i, r] of files.slice(0, 8)) kb.text(`📎 ${r.length > 40 ? "…" + r.slice(-39) : r}`, `dl:${task._id}:${i}`).row();
    const more = files.length > 8 ? `\n(+${files.length - 8} file khác — dùng /download <đường dẫn>)` : "";
    await this.api.sendMessage(task.chatId, `📎 Claude đã ghi ${files.length} file. Bấm để tải về:${more}`, { ...threadOpt(task.threadId), reply_markup: kb });
  }

  private async sendAnswer(task: TaskDoc, project: ProjectDoc, o: TaskOutcome, hadCard: boolean) {
    const text = o.text.trim();
    if (!text) {
      if (!hadCard) await sendMarkdown(this.api, task.chatId, task.threadId, `${o.status === "completed" ? "✅" : "❌"} ${o.error ?? "Xong"}`);
      return;
    }
    if (text.length > MAX_INLINE_RESULT) {
      await sendMarkdown(this.api, task.chatId, task.threadId, text.slice(0, 3000) + "\n\n…(xem đầy đủ trong file đính kèm)");
      await this.api.sendDocument(task.chatId, new InputFile(Buffer.from(text), `${project.name}-${task._id}.md`), threadOpt(task.threadId));
      return;
    }
    await sendMarkdown(this.api, task.chatId, task.threadId, text);
  }

  async interrupted(task: TaskDoc): Promise<void> {
    await this.api.sendMessage(task.chatId, `⚠️ Task ${task._id} bị gián đoạn do ứng dụng khởi động lại. Không tự chạy lại để tránh lặp thao tác — dùng /retry nếu muốn chạy lại.`, threadOpt(task.threadId));
  }

  async downloadImage(fileId: string): Promise<AgentImage> {
    const f = await this.api.getFile(fileId);
    if (!f.file_path) throw new Error("Telegram không trả file_path");
    const res = await fetch(`https://api.telegram.org/file/bot${this.botToken}/${f.file_path}`);
    if (!res.ok) throw new Error(`Tải ảnh thất bại: ${res.status}`);
    const ext = f.file_path.split(".").pop()?.toLowerCase();
    const mediaType = ext === "png" ? "image/png" : ext === "webp" ? "image/webp" : ext === "gif" ? "image/gif" : "image/jpeg";
    return { mediaType, base64: Buffer.from(await res.arrayBuffer()).toString("base64") };
  }

  // ---- ApprovalNotifier ----

  async requested(a: ApprovalDoc): Promise<number | undefined> {
    this.setPhase(a.taskId, "waiting_approval");
    const preview = a.input.length > 600 ? a.input.slice(0, 600) + "\n…" : a.input;
    const md = `🔐 **Cần phê duyệt: ${a.toolName}**\n\`\`\`json\n${preview}\n\`\`\`\nHết hạn lúc ${a.expiresAt.toLocaleTimeString("vi-VN")}`;
    const { text, entities } = mdToTelegram(md);
    const scope = allowKey(a.toolName) === "edits" ? "sửa file" : a.toolName === "Bash" ? "mọi lệnh Bash" : a.toolName;
    const kb = new InlineKeyboard()
      .text("✅ Duyệt", `ap:${a._id}:a`).text("❌ Từ chối", `ap:${a._id}:r`).row()
      .text(`♾ Luôn cho phép ${scope} (phiên này)`, `ap:${a._id}:s`).row()
      .text("🔎 Chi tiết", `ap:${a._id}:d`);
    const m = await this.api.sendMessage(a.chatId, text.slice(0, 4000), { ...threadOpt(a.threadId), entities: entities as never, reply_markup: kb });
    return m.message_id;
  }

  async resolved(a: ApprovalDoc): Promise<void> {
    this.setPhase(a.taskId, "running");
    if (!a.messageId) return;
    const label = { approved: "✅ Đã duyệt", rejected: "❌ Đã từ chối", expired: "⌛ Hết hạn — đã từ chối", pending: "" }[a.status];
    await this.api.editMessageText(a.chatId, a.messageId, `🔐 ${a.toolName} — ${label}`, { reply_markup: { inline_keyboard: [] } }).catch(() => {});
  }
}
