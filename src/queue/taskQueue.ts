import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { AgentEvent, AgentImage, AgentProvider, AgentRun, RateLimitInfo } from "../agents/types.ts";
import { ACTIVE_TASK_STATES, audit, isDuplicateKey, type Collections, type ProjectDoc, type TaskDoc, type TaskStatus } from "../database/db.ts";
import { logger } from "../logger.ts";
import type { ApprovalService } from "../permissions/approvals.ts";
import type { ProjectService } from "../projects/projectService.ts";

export interface TaskOutcome {
  status: Extract<TaskStatus, "completed" | "failed" | "cancelled">;
  text: string;
  error?: string;
  durationMs: number;
  files?: string[]; // written by the agent during the task
}

/** Implemented by the Telegram layer; the queue never talks to Telegram directly. */
export interface TaskUI {
  started(task: TaskDoc, project: ProjectDoc): Promise<number | undefined>;
  event(task: TaskDoc, project: ProjectDoc, ev: AgentEvent): void;
  finished(task: TaskDoc, project: ProjectDoc, outcome: TaskOutcome): Promise<void>;
  interrupted(task: TaskDoc): Promise<void>;
  downloadImage(fileId: string): Promise<AgentImage>;
}

/** Thrown by the UI when the project's topic no longer exists (deleted in Telegram). */
export class TopicGoneError extends Error {}

interface Active {
  run?: AgentRun;
  cancelled: boolean;
  timedOut: boolean;
}

const SESSION_GONE_RE = /no conversation found|session .* not found/i;
const PREVIEW = 300;
// Errors worth one more try: the API or network hiccuped, the agent did nothing yet.
const TRANSIENT_RE = /\b(500|502|503|504|529)\b|overloaded|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|connection error|socket hang up|fetch failed/i;

export class TaskQueue {
  private active = new Map<string, Active>();
  private ticking = false;
  private retick = false;
  paused = false;
  pausedUntil: Date | null = null;
  lastRateLimit: RateLimitInfo | null = null;
  ui!: TaskUI;

  constructor(
    private c: Collections,
    private projects: ProjectService,
    private provider: AgentProvider,
    private approvals: ApprovalService,
    private opts: { maxConcurrent: number; timeoutMs: number; isOurProcess?: (pid: number) => boolean; retryDelaysMs?: number[]; inboxRoot?: string },
  ) {}

  private get retryDelaysMs() {
    return this.opts.retryDelaysMs ?? [5_000, 20_000];
  }

  get runningCount() {
    return this.active.size;
  }

  async loadState() {
    const s = await this.c.settings.findOne({ _id: "queue" });
    const v = (s?.value ?? {}) as { paused?: boolean; pausedUntil?: string | null };
    this.paused = !!v.paused;
    this.pausedUntil = v.pausedUntil ? new Date(v.pausedUntil) : null;
  }

  private async saveState() {
    await this.c.settings.updateOne(
      { _id: "queue" },
      { $set: { value: { paused: this.paused, pausedUntil: this.pausedUntil?.toISOString() ?? null }, updatedAt: new Date() } },
      { upsert: true },
    );
  }

  async setPaused(paused: boolean) {
    this.paused = paused;
    if (!paused) this.pausedUntil = null;
    await this.saveState();
    if (!paused) void this.tick();
  }

  async enqueue(p: { project: ProjectDoc; prompt: string; imageFileIds?: string[]; userId: number; priority?: number }): Promise<{ task: TaskDoc; ahead: number }> {
    const task: TaskDoc = {
      _id: randomBytes(6).toString("hex"),
      projectId: p.project._id,
      sessionId: p.project.activeSessionId ?? "",
      chatId: p.project.chatId,
      threadId: p.project.threadId,
      requestedBy: p.userId,
      prompt: p.prompt,
      imageFileIds: p.imageFileIds ?? [],
      status: "queued",
      priority: p.priority ?? 0,
      createdAt: new Date(),
    };
    await this.c.tasks.insertOne(task);
    const ahead = await this.c.tasks.countDocuments({ projectId: task.projectId, status: { $in: ["queued", ...ACTIVE_TASK_STATES] }, _id: { $ne: task._id } });
    void this.tick();
    return { task, ahead };
  }

  /** Claim and start as many queued tasks as limits allow. Safe to call any time. */
  async tick(): Promise<void> {
    if (this.ticking) {
      this.retick = true;
      return;
    }
    this.ticking = true;
    try {
      do {
        this.retick = false;
        if (this.paused) return;
        if (this.pausedUntil) {
          if (this.pausedUntil > new Date()) return;
          this.pausedUntil = null;
          await this.saveState();
        }
        const candidates = await this.c.tasks.find({ status: "queued" }).sort({ priority: -1, createdAt: 1 }).limit(50).toArray();
        for (const cand of candidates) {
          if (this.active.size >= this.opts.maxConcurrent) break;
          let claimed: TaskDoc | null = null;
          try {
            claimed = await this.c.tasks.findOneAndUpdate(
              { _id: cand._id, status: "queued" },
              { $set: { status: "running", runningKey: cand.projectId, startedAt: new Date() } },
              { returnDocument: "after" },
            );
          } catch (e) {
            if (isDuplicateKey(e)) continue; // project already has an active task
            throw e;
          }
          if (!claimed) continue;
          const a: Active = { cancelled: false, timedOut: false };
          this.active.set(claimed._id, a);
          void this.execute(claimed, a).finally(() => {
            this.active.delete(claimed!._id);
            void this.tick();
          });
        }
      } while (this.retick);
    } catch (e) {
      logger.error({ err: String(e) }, "queue tick failed");
    } finally {
      this.ticking = false;
    }
  }

  private async execute(task: TaskDoc, a: Active): Promise<void> {
    const started = Date.now();
    const project = await this.projects.byId(task.projectId);
    if (!project || project.status !== "active") {
      await this.finalize(task, null, { status: "failed", text: "", error: "Project không còn hoạt động", durationMs: 0 });
      return;
    }
    let outcome: TaskOutcome = { status: "failed", text: "", error: "Không có kết quả", durationMs: 0 };
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const { sessionId, isNew } = await this.projects.ensureSession(project, task.prompt);
      task.sessionId = sessionId;
      const images = await Promise.all(task.imageFileIds.map((f) => this.ui.downloadImage(f)));
      task.statusMessageId = await this.ui.started(task, project);
      let initSeen = false;
      const written = new Set<string>();
      // Documents the user sent live outside the repo; let Claude read them.
      const inbox = this.opts.inboxRoot ? join(this.opts.inboxRoot, project._id) : "";
      const addDirs = inbox && existsSync(inbox) ? [inbox] : [];

      // Transient failures (network, API 5xx) are re-run only if no tool ran yet, so nothing is repeated.
      for (let attempt = 0; ; attempt++) {
        const run = this.provider.run({
          taskId: task._id,
          sessionId,
          isNewSession: isNew && !initSeen,
          cwd: project.workingDirectory,
          prompt: task.prompt,
          images,
          model: project.model,
          effort: project.effort ?? null,
          permissionMode: project.permissionMode,
          addDirs,
          systemPrompt: project.systemPrompt ?? null,
        });
        a.run = run;
        if (a.cancelled) run.interrupt();
        await this.c.tasks.updateOne({ _id: task._id }, { $set: { sessionId, pid: run.pid, statusMessageId: task.statusMessageId } });
        timer = setTimeout(() => {
          a.timedOut = true;
          run.interrupt();
        }, this.opts.timeoutMs);

        let result: Extract<AgentEvent, { type: "result" }> | null = null;
        let lastText = "";
        let toolRan = false;
        for await (const ev of run.events) {
          if (ev.type === "init" && !initSeen) {
            initSeen = true;
            await this.projects.touchSession(sessionId, project._id);
          }
          if (ev.type === "text") lastText = ev.text;
          if (ev.type === "tool_use") {
            toolRan = true;
            if (ev.writes) written.add(ev.writes);
          }
          if (ev.type === "rate_limit") this.lastRateLimit = ev.info;
          if (ev.type === "result") result = ev;
          this.ui.event(task, project, ev);
        }
        const { code, stderr } = await run.exited;
        clearTimeout(timer);
        const durationMs = Date.now() - started;

        if (a.cancelled) outcome = { status: "cancelled", text: lastText, durationMs };
        else if (a.timedOut) outcome = { status: "failed", text: lastText, error: "Timeout", durationMs };
        else if (result?.ok) outcome = { status: "completed", text: result.text || lastText, durationMs };
        else if (result?.usageLimited) {
          const resetsAt = this.lastRateLimit?.resetsAt;
          this.pausedUntil = resetsAt ? new Date(resetsAt * 1000) : new Date(Date.now() + 30 * 60_000);
          await this.saveState();
          outcome = { status: "failed", text: result.text, error: `Chạm giới hạn usage Claude Pro. Hàng đợi tạm dừng đến ${this.pausedUntil.toLocaleString("vi-VN")}`, durationMs };
        } else {
          const msg = result?.text || stderr || `claude exited with code ${code}`;
          const delay = this.retryDelaysMs[attempt];
          if (delay !== undefined && !toolRan && TRANSIENT_RE.test(msg)) {
            logger.warn({ taskId: task._id, attempt, err: msg.slice(0, 300) }, "transient failure, retrying");
            await Bun.sleep(delay);
            if (!a.cancelled) continue;
            outcome = { status: "cancelled", text: "", durationMs: Date.now() - started };
            break;
          }
          if (SESSION_GONE_RE.test(msg)) await this.projects.dropSession(project._id, sessionId);
          outcome = {
            status: "failed",
            text: "",
            error: SESSION_GONE_RE.test(msg) ? "Session không còn tồn tại trên máy; lần gửi tiếp theo sẽ tạo session mới" : msg.slice(0, 1500),
            durationMs,
          };
        }
        break;
      }
      if (written.size) outcome.files = [...written];
    } catch (e) {
      if (e instanceof TopicGoneError) await this.projects.markTopicGone(project._id);
      else logger.error({ err: String(e), taskId: task._id }, "task execution error");
      outcome = { status: "failed", text: "", error: String(e).slice(0, 1500), durationMs: Date.now() - started };
    } finally {
      clearTimeout(timer);
    }
    await this.finalize(task, project, outcome);
  }

  private async finalize(task: TaskDoc, project: ProjectDoc | null, outcome: TaskOutcome) {
    await this.approvals.rejectAllForTask(task._id);
    await this.c.tasks.updateOne(
      { _id: task._id },
      {
        $set: {
          status: outcome.status,
          finishedAt: new Date(),
          resultPreview: outcome.text.slice(0, PREVIEW),
          ...(outcome.files ? { writtenFiles: outcome.files.slice(0, 20) } : {}),
          ...(outcome.error ? { error: outcome.error } : {}),
          // Keep the full prompt only while a retry may still need it.
          ...(outcome.status === "completed" ? { prompt: task.prompt.slice(0, PREVIEW) } : {}),
        },
        $unset: { runningKey: "", pid: "" },
      },
    );
    if (project) await this.ui.finished(task, project, outcome).catch((e) => logger.warn({ err: String(e) }, "ui.finished failed"));
  }

  /** Cancel a queued task or stop a running one. */
  async cancel(taskId: string, userId: number): Promise<boolean> {
    const q = await this.c.tasks.findOneAndUpdate({ _id: taskId, status: "queued" }, { $set: { status: "cancelled", finishedAt: new Date() } });
    if (q) {
      await audit(this.c, { userId, action: "task.cancel", projectId: q.projectId, detail: { taskId } });
      return true;
    }
    const a = this.active.get(taskId);
    if (!a) return false;
    a.cancelled = true;
    await this.approvals.rejectAllForTask(taskId);
    a.run?.interrupt();
    await audit(this.c, { userId, action: "task.stop", detail: { taskId } });
    return true;
  }

  async activeTaskOf(projectId: string) {
    return this.c.tasks.findOne({ projectId, status: { $in: ACTIVE_TASK_STATES } });
  }

  /** Clear in-flight state left by a crash/restart. Never re-runs interrupted work automatically. */
  async recover(): Promise<number> {
    const stale = await this.c.tasks.find({ status: { $in: ACTIVE_TASK_STATES } }).toArray();
    for (const t of stale) {
      if (t.pid && this.opts.isOurProcess?.(t.pid)) {
        try {
          process.kill(t.pid, "SIGTERM");
        } catch {
          /* already gone */
        }
      }
      await this.c.tasks.updateOne(
        { _id: t._id },
        { $set: { status: "interrupted", finishedAt: new Date(), error: "Daemon restarted while task was running" }, $unset: { runningKey: "", pid: "" } },
      );
      await this.ui.interrupted(t).catch(() => {});
    }
    await this.c.approvals.updateMany({ status: "pending" }, { $set: { status: "expired" } });
    return stale.length;
  }

  /** Re-queue the latest unfinished task of a project with its original prompt. */
  async retryLast(projectId: string, userId: number) {
    const last = await this.c.tasks.findOne({ projectId, status: { $in: ["failed", "interrupted", "cancelled"] } }, { sort: { createdAt: -1 } });
    if (!last) return null;
    const project = await this.projects.byId(projectId);
    if (!project) return null;
    return this.enqueue({ project, prompt: last.prompt, imageFileIds: last.imageFileIds, userId, priority: last.priority });
  }
}
