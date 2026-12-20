import { afterAll, beforeEach, expect, test } from "bun:test";
import type { AgentEvent, AgentProvider, AgentRun, AgentRunInput } from "../src/agents/types.ts";
import type { Database, ProjectDoc, TaskDoc } from "../src/database/db.ts";
import { ApprovalService } from "../src/permissions/approvals.ts";
import { ProjectService } from "../src/projects/projectService.ts";
import { TaskQueue, TopicGoneError, type TaskOutcome, type TaskUI } from "../src/queue/taskQueue.ts";
import { stopTestMongo, testDb } from "./helpers/mongo.ts";

afterAll(stopTestMongo);

/** A controllable fake run: the test pushes events and decides how it ends. */
class FakeRun implements AgentRun {
  pid = 99999;
  private q: AgentEvent[] = [];
  private wake?: () => void;
  private ended = false;
  interrupted = false;
  exitCode: number | null = 0;
  stderr = "";
  private resolveExit!: (v: { code: number | null; stderr: string }) => void;
  exited = new Promise<{ code: number | null; stderr: string }>((r) => (this.resolveExit = r));
  constructor(public input: AgentRunInput) {}
  push(ev: AgentEvent) {
    this.q.push(ev);
    this.wake?.();
  }
  end(code: number | null = 0, stderr = "") {
    this.exitCode = code;
    this.stderr = stderr;
    this.ended = true;
    this.wake?.();
  }
  finish(text = "ok") {
    this.push({ type: "init", sessionId: this.input.sessionId, model: "m" });
    this.push({ type: "result", ok: true, text, sessionId: this.input.sessionId, numTurns: 1, durationMs: 1, usageLimited: false });
    this.end();
  }
  interrupt() {
    this.interrupted = true;
    this.end(130);
  }
  events = (async function* (this: FakeRun) {
    for (;;) {
      while (this.q.length) yield this.q.shift()!;
      if (this.ended) break;
      await new Promise<void>((r) => (this.wake = r));
    }
    this.resolveExit({ code: this.exitCode, stderr: this.stderr });
  }).call(this);
}

class FakeProvider implements AgentProvider {
  name = "fake";
  displayName = "Fake";
  async listModels() {
    return [];
  }
  runs: FakeRun[] = [];
  run(input: AgentRunInput) {
    const r = new FakeRun(input);
    this.runs.push(r);
    return r;
  }
}

class FakeUI implements TaskUI {
  finishedCalls: Array<{ task: TaskDoc; outcome: TaskOutcome }> = [];
  interruptedCalls: TaskDoc[] = [];
  startError: Error | null = null;
  async started() {
    if (this.startError) throw this.startError;
    return 1;
  }
  event() {}
  async finished(task: TaskDoc, _p: ProjectDoc, outcome: TaskOutcome) {
    this.finishedCalls.push({ task, outcome });
  }
  async interrupted(t: TaskDoc) {
    this.interruptedCalls.push(t);
  }
  async downloadImage() {
    return { mediaType: "image/png", base64: "AA==" };
  }
}

let db: Database, projects: ProjectService, provider: FakeProvider, ui: FakeUI, queue: TaskQueue;
const killed: number[] = [];

async function setup(maxConcurrent = 2) {
  db = await testDb();
  projects = new ProjectService(db.c, { model: "sonnet", permissionMode: "default" });
  provider = new FakeProvider();
  ui = new FakeUI();
  queue = new TaskQueue(db.c, projects, provider, new ApprovalService(db.c, 60_000), { maxConcurrent, timeoutMs: 60_000, isOurProcess: (pid) => (killed.push(pid), false), retryDelaysMs: [1, 1] });
  queue.ui = ui;
}

const until = async (cond: () => boolean | Promise<boolean>, ms = 2000) => {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error("timeout waiting for condition");
    await Bun.sleep(5);
  }
};

const mk = (name: string, threadId: number) => projects.link({ name, chatId: -100, threadId, workingDirectory: `/tmp/${name}`, userId: 1 });
const statusOf = async (id: string) => (await db.c.tasks.findOne({ _id: id }))!.status;

beforeEach(async () => {
  await setup();
});

test("two topics run concurrently, each in its own cwd and session", async () => {
  const web = await mk("Website", 10);
  const be = await mk("Backend", 20);
  await queue.enqueue({ project: web, prompt: "a", userId: 1 });
  await queue.enqueue({ project: be, prompt: "b", userId: 1 });
  await until(() => provider.runs.length === 2);
  const [r1, r2] = provider.runs;
  expect(new Set([r1!.input.cwd, r2!.input.cwd])).toEqual(new Set(["/tmp/Website", "/tmp/Backend"]));
  expect(r1!.input.sessionId).not.toBe(r2!.input.sessionId);
  r1!.finish();
  r2!.finish();
  await until(() => ui.finishedCalls.length === 2);
  expect(ui.finishedCalls.every((c) => c.outcome.status === "completed")).toBe(true);
});

test("tasks in one topic run one at a time, in order, and keep the session", async () => {
  const web = await mk("Website", 10);
  const t1 = await queue.enqueue({ project: web, prompt: "first", userId: 1 });
  const t2 = await queue.enqueue({ project: web, prompt: "second", userId: 1 });
  expect(t2.ahead).toBe(1);
  await until(() => provider.runs.length === 1);
  await Bun.sleep(30);
  expect(provider.runs.length).toBe(1);
  expect(await statusOf(t2.task._id)).toBe("queued");
  provider.runs[0]!.finish();
  await until(() => provider.runs.length === 2);
  expect(provider.runs[1]!.input.prompt).toBe("second");
  expect(provider.runs[0]!.input.isNewSession).toBe(true);
  expect(provider.runs[1]!.input.isNewSession).toBe(false); // resume
  expect(provider.runs[1]!.input.sessionId).toBe(provider.runs[0]!.input.sessionId);
  provider.runs[1]!.finish();
  await until(async () => (await statusOf(t2.task._id)) === "completed");
  expect(await statusOf(t1.task._id)).toBe("completed");
});

test("global concurrency limit is respected", async () => {
  const ps = await Promise.all([mk("A", 1), mk("B", 2), mk("C", 3)]);
  for (const p of ps) await queue.enqueue({ project: p, prompt: p.name, userId: 1 });
  await until(() => provider.runs.length === 2);
  await Bun.sleep(30);
  expect(provider.runs.length).toBe(2);
  provider.runs[0]!.finish();
  await until(() => provider.runs.length === 3);
});

test("cancel a running task interrupts the process", async () => {
  const p = await mk("A", 1);
  const { task } = await queue.enqueue({ project: p, prompt: "x", userId: 1 });
  await until(() => provider.runs.length === 1);
  expect(await queue.cancel(task._id, 1)).toBe(true);
  await until(async () => (await statusOf(task._id)) === "cancelled");
  expect(provider.runs[0]!.interrupted).toBe(true);
  expect(await db.c.tasks.findOne({ _id: task._id })).not.toHaveProperty("runningKey");
});

test("crash without a result marks the task failed with stderr", async () => {
  const p = await mk("A", 1);
  const { task } = await queue.enqueue({ project: p, prompt: "x", userId: 1 });
  await until(() => provider.runs.length === 1);
  provider.runs[0]!.end(1, "segfault-ish");
  await until(async () => (await statusOf(task._id)) === "failed");
  expect((await db.c.tasks.findOne({ _id: task._id }))!.error).toContain("segfault-ish");
  expect((await db.c.tasks.findOne({ _id: task._id }))!.prompt).toBe("x"); // kept for /retry
});

test("usage limit pauses the queue until reset and does not auto-retry", async () => {
  const a = await mk("A", 1);
  const b = await mk("B", 2);
  const t1 = await queue.enqueue({ project: a, prompt: "x", userId: 1 });
  await until(() => provider.runs.length === 1);
  const resetsAt = Math.floor(Date.now() / 1000) + 3600;
  const r = provider.runs[0]!;
  r.push({ type: "rate_limit", info: { status: "rejected", resetsAt } });
  r.push({ type: "result", ok: false, text: "limit", sessionId: "s", numTurns: 0, durationMs: 0, usageLimited: true });
  r.end(1);
  await until(async () => (await statusOf(t1.task._id)) === "failed");
  expect(queue.pausedUntil?.getTime()).toBe(resetsAt * 1000);
  await queue.enqueue({ project: b, prompt: "y", userId: 1 });
  await Bun.sleep(30);
  expect(provider.runs.length).toBe(1);
  const persisted = await db.c.settings.findOne({ _id: "queue" });
  expect((persisted!.value as any).pausedUntil).toBeTruthy();
});

test("session missing on disk drops the session so the next turn starts fresh", async () => {
  const p = await mk("A", 1);
  const { task } = await queue.enqueue({ project: p, prompt: "x", userId: 1 });
  await until(() => provider.runs.length === 1);
  const r = provider.runs[0]!;
  r.push({ type: "result", ok: false, text: "No conversation found with session ID: abc", sessionId: "", numTurns: 0, durationMs: 0, usageLimited: false });
  r.end(1);
  await until(async () => (await statusOf(task._id)) === "failed");
  expect((await projects.byId(p._id))!.activeSessionId).toBeNull();
});

test("recovery after restart: running => interrupted, queued kept, nothing re-run", async () => {
  const p = await mk("A", 1);
  const base = { projectId: p._id, sessionId: "", chatId: -100, threadId: 1, requestedBy: 1, imageFileIds: [], priority: 0, createdAt: new Date() };
  await db.c.tasks.insertMany([
    { ...base, _id: "aaaaaaaaaaaa", prompt: "was running", status: "running", runningKey: p._id, pid: 4242 },
    { ...base, _id: "bbbbbbbbbbbb", prompt: "waiting", status: "queued" },
  ]);
  killed.length = 0;
  expect(await queue.recover()).toBe(1);
  expect(killed).toEqual([4242]); // only checked, not killed: isOurProcess returned false
  expect(await statusOf("aaaaaaaaaaaa")).toBe("interrupted");
  expect(ui.interruptedCalls.map((t) => t._id)).toEqual(["aaaaaaaaaaaa"]);
  await queue.tick();
  await until(() => provider.runs.length === 1);
  expect(provider.runs[0]!.input.prompt).toBe("waiting");
  // /retry re-queues the interrupted one explicitly
  provider.runs[0]!.finish();
  await until(async () => (await statusOf("bbbbbbbbbbbb")) === "completed");
  const r = await queue.retryLast(p._id, 1);
  expect(r?.task.prompt).toBe("was running");
});

test("pause stops new claims and persists", async () => {
  const p = await mk("A", 1);
  await queue.setPaused(true);
  await queue.enqueue({ project: p, prompt: "x", userId: 1 });
  await Bun.sleep(30);
  expect(provider.runs.length).toBe(0);
  await queue.setPaused(false);
  await until(() => provider.runs.length === 1);
});

test("transient API failure before any tool ran is retried (resuming the session), then succeeds", async () => {
  const p = await mk("A", 1);
  const { task } = await queue.enqueue({ project: p, prompt: "x", userId: 1 });
  await until(() => provider.runs.length === 1);
  const r1 = provider.runs[0]!;
  expect(r1.input.isNewSession).toBe(true);
  r1.push({ type: "init", sessionId: r1.input.sessionId, model: "m" });
  r1.push({ type: "result", ok: false, text: "API Error: 529 overloaded_error", sessionId: "", numTurns: 0, durationMs: 0, usageLimited: false });
  r1.end(1);
  await until(() => provider.runs.length === 2);
  expect(provider.runs[1]!.input.isNewSession).toBe(false); // transcript exists now
  expect(provider.runs[1]!.input.sessionId).toBe(r1.input.sessionId);
  provider.runs[1]!.finish("done");
  await until(async () => (await statusOf(task._id)) === "completed");
});

test("transient failure after a tool ran is NOT retried; retries are bounded", async () => {
  const p = await mk("A", 1);
  const { task } = await queue.enqueue({ project: p, prompt: "x", userId: 1 });
  await until(() => provider.runs.length === 1);
  const r = provider.runs[0]!;
  r.push({ type: "tool_use", id: "t1", name: "Bash", summary: "ls" });
  r.end(1, "socket hang up");
  await until(async () => (await statusOf(task._id)) === "failed");
  expect(provider.runs.length).toBe(1);

  const t2 = await queue.enqueue({ project: p, prompt: "y", userId: 1 });
  for (let i = 1; i <= 3; i++) {
    await until(() => provider.runs.length === 1 + i);
    provider.runs[i]!.end(1, "fetch failed");
  }
  await until(async () => (await statusOf(t2.task._id)) === "failed");
  expect(provider.runs.length).toBe(4); // 1 try + 2 retries
});

test("deleted topic: task fails, project is flagged, /link of the same dir in a new topic moves it", async () => {
  const p = await mk("A", 1);
  await projects.newSession(p._id, "keep me");
  ui.startError = new TopicGoneError("gone");
  const { task } = await queue.enqueue({ project: p, prompt: "x", userId: 1 });
  await until(async () => (await statusOf(task._id)) === "failed");
  expect(provider.runs.length).toBe(0);
  expect((await projects.byId(p._id))!.topicGoneAt).toBeInstanceOf(Date);
  const moved = await projects.link({ name: "whatever", chatId: -100, threadId: 77, workingDirectory: p.workingDirectory, userId: 1 });
  expect(moved._id).toBe(p._id);
  expect(moved.threadId).toBe(77);
  expect(moved.topicGoneAt).toBeUndefined();
  expect(moved.activeSessionId).toBeTruthy();
  expect((await projects.byTopic(-100, 77))!._id).toBe(p._id);
});

test("written files are recorded on the task and passed to the UI; inbox dir is added when present", async () => {
  const { mkdirSync, mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const inboxRoot = mkdtempSync(join(tmpdir(), "agt-inbox-"));
  queue = new TaskQueue(db.c, projects, provider, new ApprovalService(db.c, 60_000), { maxConcurrent: 2, timeoutMs: 60_000, retryDelaysMs: [1], inboxRoot });
  queue.ui = ui;
  const p = await mk("A", 1);
  const t1 = await queue.enqueue({ project: p, prompt: "x", userId: 1 });
  await until(() => provider.runs.length === 1);
  expect(provider.runs[0]!.input.addDirs).toEqual([]); // no inbox yet
  const r = provider.runs[0]!;
  r.push({ type: "tool_use", id: "1", name: "Write", summary: "Write", writes: "/tmp/A/out.csv" });
  r.push({ type: "tool_use", id: "2", name: "Write", summary: "Write", writes: "/tmp/A/out.csv" });
  r.finish();
  await until(async () => (await statusOf(t1.task._id)) === "completed");
  expect((await db.c.tasks.findOne({ _id: t1.task._id }))!.writtenFiles).toEqual(["/tmp/A/out.csv"]);
  expect(ui.finishedCalls.at(-1)!.outcome.files).toEqual(["/tmp/A/out.csv"]);

  expect(provider.runs[0]!.input.systemPrompt).toBeNull();

  mkdirSync(join(inboxRoot, p._id));
  await projects.update(p._id, { systemPrompt: "be brief" }, 1);
  await queue.enqueue({ project: (await projects.byId(p._id))!, prompt: "y", userId: 1 });
  await until(() => provider.runs.length === 2);
  expect(provider.runs[1]!.input.addDirs).toEqual([join(inboxRoot, p._id)]);
  expect(provider.runs[1]!.input.systemPrompt).toBe("be brief");
  provider.runs[1]!.finish();
});
