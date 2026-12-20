import { afterAll, beforeEach, expect, test } from "bun:test";
import type { AgentProvider, AgentRunInput } from "../src/agents/types.ts";
import type { Database } from "../src/database/db.ts";
import { ApprovalService } from "../src/permissions/approvals.ts";
import { ProjectError, ProjectService } from "../src/projects/projectService.ts";
import { TaskQueue } from "../src/queue/taskQueue.ts";
import { cronNext, parseCron, Scheduler } from "../src/scheduler/scheduler.ts";
import { stopTestMongo, testDb } from "./helpers/mongo.ts";

afterAll(stopTestMongo);

const at = (s: string) => new Date(s); // local time
const next = (expr: string, from: string) => cronNext(parseCron(expr), at(from));

test("cron: fields, ranges, steps, lists, weekday rules", () => {
  expect(next("0 9 * * *", "2026-12-21T08:59:30")).toEqual(at("2026-12-21T09:00:00"));
  expect(next("0 9 * * *", "2026-12-21T09:00:00")).toEqual(at("2026-12-22T09:00:00")); // strictly after
  expect(next("*/30 * * * *", "2026-12-21T10:01:00")).toEqual(at("2026-12-21T10:30:00"));
  expect(next("15,45 8-9 * * *", "2026-12-21T09:20:00")).toEqual(at("2026-12-21T09:45:00"));
  // 2026-12-25 is a Friday; weekdays only => Monday 28th
  expect(next("0 9 * * 1-5", "2026-12-25T10:00:00")).toEqual(at("2026-12-28T09:00:00"));
  expect(next("0 9 * * 7", "2026-12-21T00:00:00")).toEqual(at("2026-12-27T09:00:00")); // 7 = Sunday
  // both day fields restricted => either matches (1st of month OR a Monday)
  expect(next("0 0 1 * 1", "2026-12-29T00:00:00")).toEqual(at("2027-01-01T00:00:00"));
  expect(next("0 0 1 * 1", "2026-12-20T00:00:00")).toEqual(at("2026-12-21T00:00:00"));
  for (const bad of ["* * * *", "60 * * * *", "0 24 * * *", "0 9 * * 8", "a * * * *", "5-1 * * * *", "*/0 * * * *"]) expect(() => parseCron(bad)).toThrow(ProjectError);
  expect(() => next("0 0 31 2 *", "2026-12-20T00:00:00")).toThrow(ProjectError); // Feb 31 never
});

let db: Database, projects: ProjectService, queue: TaskQueue, sched: Scheduler, runs: AgentRunInput[];

beforeEach(async () => {
  db = await testDb();
  projects = new ProjectService(db.c, { model: "sonnet", permissionMode: "default" });
  runs = [];
  const provider: AgentProvider = { name: "f", displayName: "F", listModels: async () => [], run: (i) => (runs.push(i), { pid: 1, events: (async function* () {})(), interrupt() {}, exited: new Promise(() => {}) }) };
  queue = new TaskQueue(db.c, projects, provider, new ApprovalService(db.c, 60_000), { maxConcurrent: 2, timeoutMs: 60_000 });
  queue.ui = { started: async () => 1, event() {}, finished: async () => {}, interrupted: async () => {}, downloadImage: async () => ({ mediaType: "", base64: "" }) };
  await queue.setPaused(true); // keep enqueued tasks queued
  sched = new Scheduler(db.c, projects, queue);
});

test("add validates: too frequent, empty prompt, per-project cap", async () => {
  const p = await projects.link({ name: "A", chatId: -1, threadId: 1, workingDirectory: "/tmp/a", userId: 7 });
  await expect(sched.add({ projectId: p._id, cron: "*/5 * * * *", prompt: "x", userId: 7 })).rejects.toThrow("dày quá");
  await expect(sched.add({ projectId: p._id, cron: "0 9 * * *", prompt: "  ", userId: 7 })).rejects.toThrow("Thiếu");
  for (let i = 0; i < 10; i++) await sched.add({ projectId: p._id, cron: `${i} 9 * * *`, prompt: "x", userId: 7 });
  await expect(sched.add({ projectId: p._id, cron: "30 9 * * *", prompt: "x", userId: 7 })).rejects.toThrow("Tối đa");
});

test("tick enqueues due schedules once, as the creator, and never piles up", async () => {
  const p = await projects.link({ name: "A", chatId: -1, threadId: 1, workingDirectory: "/tmp/a", userId: 7 });
  const s = await sched.add({ projectId: p._id, cron: "0 9 * * *", prompt: "báo cáo", userId: 7 });
  expect(await sched.tick(new Date(s.nextRunAt.getTime() - 1000))).toBe(0);
  const t0 = new Date(s.nextRunAt.getTime() + 1000);
  const [a, b] = await Promise.all([sched.tick(t0), sched.tick(t0)]); // concurrent ticks: one claim
  expect(a + b).toBe(1);
  const tasks = await db.c.tasks.find({ projectId: p._id }).toArray();
  expect(tasks.map((t) => [t.prompt, t.requestedBy])).toEqual([["báo cáo", 7]]);
  const after = (await db.c.schedules.findOne({ _id: s._id }))!;
  expect(after.nextRunAt.getTime() - s.nextRunAt.getTime()).toBe(24 * 3600_000);
  // next day: previous task still queued => skipped, but the schedule moves on
  expect(await sched.tick(new Date(after.nextRunAt.getTime() + 1000))).toBe(0);
  expect(await db.c.tasks.countDocuments({ projectId: p._id })).toBe(1);
  expect((await db.c.schedules.findOne({ _id: s._id }))!.nextRunAt > after.nextRunAt).toBe(true);
});

test("disabled schedules and archived projects do not run", async () => {
  const p = await projects.link({ name: "A", chatId: -1, threadId: 1, workingDirectory: "/tmp/a", userId: 7 });
  const s = await sched.add({ projectId: p._id, cron: "0 9 * * *", prompt: "x", userId: 7 });
  expect(await sched.setEnabled(p._id, s._id, false)).toBe(true);
  expect(await sched.tick(new Date(s.nextRunAt.getTime() + 1000))).toBe(0);
  await sched.setEnabled(p._id, s._id, true);
  await projects.archive(p._id, 7);
  const on = (await db.c.schedules.findOne({ _id: s._id }))!;
  expect(await sched.tick(new Date(on.nextRunAt.getTime() + 1000))).toBe(0);
  expect(await sched.setEnabled("other", s._id, false)).toBe(false); // scoped to its project
  expect(await sched.remove(p._id, s._id, 7)).toBe(true);
});
