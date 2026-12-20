import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BSON, MongoClient, type Collection, type Db } from "mongodb";
import type { PermissionMode } from "../config.ts";

// MongoDB holds app metadata/state only. Conversation content stays in Claude Code's
// native transcripts (~/.claude/projects); we only keep the session id that points at it.

export interface ProjectDoc {
  _id: string;
  name: string;
  chatId: number;
  threadId: number;
  workingDirectory: string;
  activeSessionId: string | null;
  model: string;
  effort?: string | null; // provider-defined level; null/absent = agent default
  systemPrompt?: string | null; // appended to the agent's system prompt (/prompt)
  permissionMode: PermissionMode;
  status: "active" | "archived";
  topicGoneAt?: Date; // its Telegram topic was deleted; /link in a new topic moves the project there
  createdAt: Date;
  updatedAt: Date;
  lastActivityAt: Date;
}

export interface SessionDoc {
  _id: string; // Claude Code session UUID
  projectId: string;
  title: string;
  turns: number;
  createdAt: Date;
  lastActivityAt: Date;
}

export const TASK_STATES = ["queued", "running", "waiting_approval", "completed", "failed", "cancelled", "interrupted"] as const;
export type TaskStatus = (typeof TASK_STATES)[number];
export const ACTIVE_TASK_STATES: TaskStatus[] = ["running", "waiting_approval"];

export interface TaskDoc {
  _id: string;
  projectId: string;
  sessionId: string;
  chatId: number;
  threadId: number;
  requestedBy: number;
  prompt: string; // trimmed to a preview once the task is finished
  imageFileIds: string[];
  status: TaskStatus;
  priority: number;
  runningKey?: string; // = projectId while active; unique index => one active task per project
  pid?: number;
  statusMessageId?: number;
  error?: string;
  resultPreview?: string;
  numTurns?: number;
  writtenFiles?: string[]; // absolute paths Claude wrote with the Write tool (offered for download)
  createdAt: Date;
  startedAt?: Date;
  finishedAt?: Date;
}

export interface ApprovalDoc {
  _id: string;
  taskId: string;
  projectId: string;
  sessionId: string;
  requestedBy: number;
  toolName: string;
  toolUseId: string | null;
  input: string; // JSON, capped
  status: "pending" | "approved" | "rejected" | "expired";
  chatId: number;
  threadId: number;
  messageId?: number;
  createdAt: Date;
  expiresAt: Date;
  decidedBy?: number;
  decidedAt?: Date;
}

export interface ScheduleDoc {
  _id: string;
  projectId: string;
  cron: string; // 5-field, local time
  prompt: string;
  enabled: boolean;
  createdBy: number; // tasks run as this user (approvals go to them)
  createdAt: Date;
  nextRunAt: Date;
  lastRunAt?: Date;
  lastTaskId?: string;
}

export interface SettingDoc {
  _id: string;
  value: unknown;
  updatedAt: Date;
}

export interface AuditDoc {
  at: Date;
  userId: number | null;
  action: string;
  projectId?: string;
  detail?: Record<string, unknown>;
}

export interface Collections {
  projects: Collection<ProjectDoc>;
  sessions: Collection<SessionDoc>;
  tasks: Collection<TaskDoc>;
  approvals: Collection<ApprovalDoc>;
  settings: Collection<SettingDoc>;
  schedules: Collection<ScheduleDoc>;
  auditLogs: Collection<AuditDoc>;
  processedUpdates: Collection<{ _id: number; at: Date }>;
}

export interface Database {
  client: MongoClient;
  db: Db;
  c: Collections;
}

export async function connectDatabase(uri: string, dbName: string): Promise<Database> {
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 10_000, appName: "agent-tele" });
  await client.connect();
  const db = client.db(dbName);
  const c: Collections = {
    projects: db.collection("projects"),
    sessions: db.collection("sessions"),
    tasks: db.collection("tasks"),
    approvals: db.collection("approvals"),
    settings: db.collection("settings"),
    schedules: db.collection("schedules"),
    auditLogs: db.collection("audit_logs"),
    processedUpdates: db.collection("processed_updates"),
  };
  await ensureIndexes(c);
  return { client, db, c };
}

const DAY = 86_400;

export async function ensureIndexes(c: Collections): Promise<void> {
  await Promise.all([
    // Routing key: one active project per (chat, topic).
    c.projects.createIndex({ chatId: 1, threadId: 1 }, { unique: true, partialFilterExpression: { status: "active" } }),
    c.projects.createIndex({ name: 1 }, { unique: true, partialFilterExpression: { status: "active" } }),
    c.sessions.createIndex({ projectId: 1, lastActivityAt: -1 }),
    c.tasks.createIndex({ status: 1, priority: -1, createdAt: 1 }),
    c.tasks.createIndex({ projectId: 1, createdAt: -1 }),
    c.tasks.createIndex({ runningKey: 1 }, { unique: true, partialFilterExpression: { runningKey: { $exists: true } } }),
    c.approvals.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 7 * DAY }),
    c.approvals.createIndex({ taskId: 1 }),
    c.auditLogs.createIndex({ at: 1 }, { expireAfterSeconds: 90 * DAY }),
    c.schedules.createIndex({ enabled: 1, nextRunAt: 1 }),
    c.schedules.createIndex({ projectId: 1 }),
    c.processedUpdates.createIndex({ at: 1 }, { expireAfterSeconds: 3 * DAY }),
  ]);
}

/**
 * Dump every collection (except the update-dedupe log) as canonical EJSON, one doc per line.
 * Restore: `mongoimport --db <db> --collection <name> --file <name>.json`. Returns doc counts.
 */
export async function backupDatabase(c: Collections, dir: string): Promise<Record<string, number>> {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const counts: Record<string, number> = {};
  for (const [name, coll] of Object.entries(c) as Array<[string, Collection<any>]>) {
    if (name === "processedUpdates") continue;
    const docs = await coll.find().toArray();
    writeFileSync(join(dir, `${coll.collectionName}.json`), docs.map((d) => BSON.EJSON.stringify(d, { relaxed: false }) + "\n").join(""), { mode: 0o600 });
    counts[coll.collectionName] = docs.length;
  }
  return counts;
}

export const isDuplicateKey = (e: unknown) => (e as { code?: number })?.code === 11000;

export async function audit(c: Collections, entry: Omit<AuditDoc, "at">): Promise<void> {
  await c.auditLogs.insertOne({ at: new Date(), ...entry }).catch(() => {});
}
