import { randomBytes, randomUUID } from "node:crypto";
import type { PermissionMode } from "../config.ts";
import { audit, isDuplicateKey, type Collections, type ProjectDoc, type SessionDoc } from "../database/db.ts";

export class ProjectError extends Error {}

const NAME_RE = /^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,47}$/u;

export function validateProjectName(name: string): string {
  const n = name.trim();
  if (!NAME_RE.test(n)) throw new ProjectError("Tên project chỉ gồm chữ, số, khoảng trắng, . _ - (tối đa 48 ký tự)");
  return n;
}

export class ProjectService {
  constructor(
    private c: Collections,
    private defaults: { model: string; permissionMode: PermissionMode; effort?: string },
  ) {}

  byTopic(chatId: number, threadId: number) {
    return this.c.projects.findOne({ chatId, threadId, status: "active" });
  }

  byId(id: string) {
    return this.c.projects.findOne({ _id: id });
  }

  byName(name: string) {
    return this.c.projects.findOne({ name: { $regex: `^${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, $options: "i" }, status: "active" });
  }

  listActive() {
    return this.c.projects.find({ status: "active" }).sort({ lastActivityAt: -1 }).toArray();
  }

  /** Bind a topic to a directory. One active project per topic and per name. */
  async link(p: { name: string; chatId: number; threadId: number; workingDirectory: string; userId: number }): Promise<ProjectDoc> {
    const now = new Date();
    // Its topic was deleted: move that project here, keeping sessions and settings.
    const orphan = await this.c.projects.findOne({ workingDirectory: p.workingDirectory, status: "active", topicGoneAt: { $exists: true } });
    if (orphan) {
      try {
        const moved = await this.c.projects.findOneAndUpdate(
          { _id: orphan._id },
          { $set: { chatId: p.chatId, threadId: p.threadId, updatedAt: now }, $unset: { topicGoneAt: "" } },
          { returnDocument: "after" },
        );
        await audit(this.c, { userId: p.userId, action: "project.move", projectId: orphan._id, detail: { threadId: p.threadId } });
        return moved!;
      } catch (e) {
        if (isDuplicateKey(e)) throw new ProjectError("Topic này đã gắn project khác");
        throw e;
      }
    }
    const doc: ProjectDoc = {
      _id: randomBytes(6).toString("hex"),
      name: validateProjectName(p.name),
      chatId: p.chatId,
      threadId: p.threadId,
      workingDirectory: p.workingDirectory,
      activeSessionId: null,
      model: this.defaults.model,
      effort: this.defaults.effort ?? null,
      permissionMode: this.defaults.permissionMode,
      status: "active",
      createdAt: now,
      updatedAt: now,
      lastActivityAt: now,
    };
    try {
      await this.c.projects.insertOne(doc);
    } catch (e) {
      if (isDuplicateKey(e)) throw new ProjectError("Topic này đã gắn project khác, hoặc tên project đã tồn tại");
      throw e;
    }
    await audit(this.c, { userId: p.userId, action: "project.link", projectId: doc._id, detail: { dir: p.workingDirectory } });
    return doc;
  }

  async update(id: string, set: Partial<Pick<ProjectDoc, "name" | "model" | "effort" | "permissionMode" | "workingDirectory" | "systemPrompt">>, userId: number) {
    if (set.name) set.name = validateProjectName(set.name);
    try {
      await this.c.projects.updateOne({ _id: id }, { $set: { ...set, updatedAt: new Date() } });
    } catch (e) {
      if (isDuplicateKey(e)) throw new ProjectError("Tên project đã tồn tại");
      throw e;
    }
    await audit(this.c, { userId, action: "project.update", projectId: id, detail: set });
  }

  async markTopicGone(id: string) {
    await this.c.projects.updateOne({ _id: id }, { $set: { topicGoneAt: new Date() } });
  }

  /** Delete the project and everything the bot stored for it. Never touches its working directory. */
  async remove(id: string, userId: number) {
    const f = { projectId: id };
    await Promise.all([this.c.tasks.deleteMany(f), this.c.sessions.deleteMany(f), this.c.schedules.deleteMany(f), this.c.approvals.deleteMany(f)]);
    await this.c.projects.deleteOne({ _id: id });
    await audit(this.c, { userId, action: "project.delete", projectId: id });
  }

  /** Archive never touches files on disk. */
  async archive(id: string, userId: number) {
    await this.c.projects.updateOne({ _id: id }, { $set: { status: "archived", updatedAt: new Date() } });
    await audit(this.c, { userId, action: "project.archive", projectId: id });
  }

  /** Returns the session to use for the next turn, creating one if needed. */
  async ensureSession(project: ProjectDoc, firstPrompt: string): Promise<{ sessionId: string; isNew: boolean }> {
    if (project.activeSessionId) {
      const s = await this.c.sessions.findOne({ _id: project.activeSessionId });
      if (s) return { sessionId: s._id, isNew: s.turns === 0 };
    }
    const s = await this.newSession(project._id, firstPrompt);
    return { sessionId: s._id, isNew: true };
  }

  async newSession(projectId: string, title = ""): Promise<SessionDoc> {
    const now = new Date();
    const s: SessionDoc = { _id: randomUUID(), projectId, title: title.slice(0, 80), turns: 0, createdAt: now, lastActivityAt: now };
    await this.c.sessions.insertOne(s);
    await this.c.projects.updateOne({ _id: projectId }, { $set: { activeSessionId: s._id, updatedAt: now } });
    return s;
  }

  listSessions(projectId: string, limit = 10) {
    return this.c.sessions.find({ projectId }).sort({ lastActivityAt: -1 }).limit(limit).toArray();
  }

  async resumeSession(projectId: string, sessionIdPrefix: string): Promise<SessionDoc> {
    const p = sessionIdPrefix.trim().toLowerCase();
    if (!/^[0-9a-f-]{4,36}$/.test(p)) throw new ProjectError("Session id không hợp lệ");
    const matches = await this.c.sessions.find({ projectId, _id: { $regex: `^${p}` } }).limit(2).toArray();
    if (matches.length !== 1) throw new ProjectError(matches.length ? "Có nhiều session khớp, nhập dài hơn" : "Không tìm thấy session của project này");
    await this.c.projects.updateOne({ _id: projectId }, { $set: { activeSessionId: matches[0]!._id, updatedAt: new Date() } });
    return matches[0]!;
  }

  /** Take over a session the agent created elsewhere (e.g. in the terminal) and make it active. */
  async adoptSession(projectId: string, id: string, title: string): Promise<SessionDoc> {
    const now = new Date();
    // turns: 1 => the next run uses --resume (the transcript already exists).
    await this.c.sessions.updateOne({ _id: id }, { $setOnInsert: { _id: id, projectId, title: title.slice(0, 80), turns: 1, createdAt: now, lastActivityAt: now } }, { upsert: true });
    const s = await this.c.sessions.findOne({ _id: id });
    if (!s || s.projectId !== projectId) throw new ProjectError("Session này thuộc project khác");
    await this.c.projects.updateOne({ _id: projectId }, { $set: { activeSessionId: id, updatedAt: now } });
    return s;
  }

  async touchSession(sessionId: string, projectId: string) {
    const now = new Date();
    await this.c.sessions.updateOne({ _id: sessionId }, { $inc: { turns: 1 }, $set: { lastActivityAt: now } });
    await this.c.projects.updateOne({ _id: projectId }, { $set: { lastActivityAt: now } });
  }

  /** Claude no longer knows this session (transcript deleted): start fresh next turn. */
  async dropSession(projectId: string, sessionId: string) {
    await this.c.projects.updateOne({ _id: projectId, activeSessionId: sessionId }, { $set: { activeSessionId: null } });
  }
}
