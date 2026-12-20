import { randomBytes, timingSafeEqual } from "node:crypto";
import type { ApprovalDoc, Collections } from "../database/db.ts";
import { audit } from "../database/db.ts";
import { logger } from "../logger.ts";

export type Decision = "approved" | "rejected" | "expired";

export interface ApprovalNotifier {
  /** Post the prompt with buttons; returns the Telegram message id. */
  requested(a: ApprovalDoc): Promise<number | undefined>;
  resolved(a: ApprovalDoc): Promise<void>;
}

export type DecideResult = { ok: true; approval: ApprovalDoc } | { ok: false; reason: string };

const MAX_INPUT = 3500;

// Like the CLI's "don't ask again this session": file edits are one group (≈ acceptEdits), other tools by name.
const EDIT_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);
export const allowKey = (toolName: string) => (EDIT_TOOLS.has(toolName) ? "edits" : toolName);

export class ApprovalService {
  private waiters = new Map<string, (d: Decision) => void>();
  private pendingPerTask = new Map<string, number>();
  // shortcut: in-memory, lost on daemon restart (user re-taps once); persist in Mongo if that annoys.
  private sessionAllow = new Map<string, Set<string>>();
  notifier: ApprovalNotifier | null = null;

  constructor(
    private c: Collections,
    private ttlMs: number,
  ) {}

  async request(p: { taskId: string; toolName: string; input: unknown; toolUseId: string | null }): Promise<{ behavior: "allow" | "deny"; message?: string }> {
    const task = await this.c.tasks.findOne({ _id: p.taskId });
    if (!task || (task.status !== "running" && task.status !== "waiting_approval")) {
      return { behavior: "deny", message: "Task is not active" };
    }
    if (this.sessionAllow.get(task.sessionId)?.has(allowKey(p.toolName))) return { behavior: "allow" };
    const now = new Date();
    let input = JSON.stringify(p.input ?? {}, null, 2);
    if (input.length > MAX_INPUT) input = input.slice(0, MAX_INPUT) + "\n…(truncated)";
    const a: ApprovalDoc = {
      _id: randomBytes(8).toString("hex"),
      taskId: task._id,
      projectId: task.projectId,
      sessionId: task.sessionId,
      requestedBy: task.requestedBy,
      toolName: p.toolName,
      toolUseId: p.toolUseId,
      input,
      status: "pending",
      chatId: task.chatId,
      threadId: task.threadId,
      createdAt: now,
      expiresAt: new Date(now.getTime() + this.ttlMs),
    };
    await this.c.approvals.insertOne(a);
    this.pendingPerTask.set(task._id, (this.pendingPerTask.get(task._id) ?? 0) + 1);
    await this.c.tasks.updateOne({ _id: task._id, status: "running" }, { $set: { status: "waiting_approval" } });

    const decision = new Promise<Decision>((resolve) => this.waiters.set(a._id, resolve));
    const timer = setTimeout(() => void this.expire(a._id), this.ttlMs);
    try {
      a.messageId = await this.notifier?.requested(a);
      if (a.messageId) await this.c.approvals.updateOne({ _id: a._id }, { $set: { messageId: a.messageId } });
    } catch (e) {
      logger.error({ err: String(e), approvalId: a._id }, "approval notify failed");
    }
    const d = await decision;
    clearTimeout(timer);
    const left = (this.pendingPerTask.get(task._id) ?? 1) - 1;
    if (left > 0) this.pendingPerTask.set(task._id, left);
    else {
      this.pendingPerTask.delete(task._id);
      await this.c.tasks.updateOne({ _id: task._id, status: "waiting_approval" }, { $set: { status: "running" } });
    }
    if (d === "approved") return { behavior: "allow" };
    return { behavior: "deny", message: d === "expired" ? "Approval expired (no answer from user)" : "Rejected by user" };
  }

  /** One-shot, user-bound, time-bound decision. Safe against double taps. */
  async decide(approvalId: string, userId: number, decision: "approved" | "rejected", always = false): Promise<DecideResult> {
    const now = new Date();
    const updated = await this.c.approvals.findOneAndUpdate(
      { _id: approvalId, status: "pending", requestedBy: userId, expiresAt: { $gt: now } },
      { $set: { status: decision, decidedBy: userId, decidedAt: now } },
      { returnDocument: "after" },
    );
    if (!updated) {
      const cur = await this.c.approvals.findOne({ _id: approvalId });
      if (!cur) return { ok: false, reason: "Yêu cầu không tồn tại" };
      if (cur.requestedBy !== userId) return { ok: false, reason: "Chỉ người giao task mới được duyệt" };
      if (cur.status !== "pending") return { ok: false, reason: `Đã xử lý: ${cur.status}` };
      return { ok: false, reason: "Yêu cầu đã hết hạn" };
    }
    await audit(this.c, { userId, action: `approval.${decision}`, projectId: updated.projectId, detail: { approvalId, tool: updated.toolName, taskId: updated.taskId, always } });
    if (always && decision === "approved") {
      const set = this.sessionAllow.get(updated.sessionId) ?? new Set<string>();
      this.sessionAllow.set(updated.sessionId, set.add(allowKey(updated.toolName)));
    }
    this.finish(updated, decision);
    return { ok: true, approval: updated };
  }

  private async expire(approvalId: string) {
    const a = await this.c.approvals.findOneAndUpdate({ _id: approvalId, status: "pending" }, { $set: { status: "expired" } }, { returnDocument: "after" });
    if (a) this.finish(a, "expired");
  }

  /** Reject everything still pending for a task (task cancelled/stopped). */
  async rejectAllForTask(taskId: string) {
    const pending = await this.c.approvals.find({ taskId, status: "pending" }).toArray();
    for (const p of pending) {
      const a = await this.c.approvals.findOneAndUpdate({ _id: p._id, status: "pending" }, { $set: { status: "rejected", decidedAt: new Date() } }, { returnDocument: "after" });
      if (a) this.finish(a, "rejected");
    }
  }

  private finish(a: ApprovalDoc, d: Decision) {
    this.waiters.get(a._id)?.(d);
    this.waiters.delete(a._id);
    this.notifier?.resolved(a).catch((e) => logger.warn({ err: String(e) }, "approval resolve notify failed"));
  }
}

/** Loopback-only HTTP endpoint the per-task MCP server calls. */
export function startApprovalBridge(service: ApprovalService, token: string) {
  const expected = Buffer.from(`Bearer ${token}`);
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0, // requests block until the user answers
    async fetch(req) {
      const auth = Buffer.from(req.headers.get("authorization") ?? "");
      if (auth.length !== expected.length || !timingSafeEqual(auth, expected)) return new Response("forbidden", { status: 403 });
      const path = new URL(req.url).pathname;
      if (req.method !== "POST" || path !== "/approval") return new Response("not found", { status: 404 });
      const body = (await req.json().catch(() => null)) as { taskId?: unknown; toolName?: unknown; input?: unknown; toolUseId?: unknown } | null;
      if (!body || typeof body.taskId !== "string" || typeof body.toolName !== "string") return new Response("bad request", { status: 400 });
      const r = await service.request({
        taskId: body.taskId,
        toolName: body.toolName,
        input: body.input,
        toolUseId: typeof body.toolUseId === "string" ? body.toolUseId : null,
      });
      return Response.json(r);
    },
  });
  return { url: `http://127.0.0.1:${server.port}`, stop: () => server.stop(true) };
}
