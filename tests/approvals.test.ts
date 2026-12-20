import { afterAll, expect, test } from "bun:test";
import type { ApprovalDoc, Database } from "../src/database/db.ts";
import { ApprovalService, startApprovalBridge } from "../src/permissions/approvals.ts";
import { stopTestMongo, testDb } from "./helpers/mongo.ts";

afterAll(stopTestMongo);

async function setup(ttlMs = 60_000) {
  const db: Database = await testDb();
  const svc = new ApprovalService(db.c, ttlMs);
  const posted: ApprovalDoc[] = [];
  const resolved: ApprovalDoc[] = [];
  svc.notifier = { requested: async (a) => (posted.push(a), 777), resolved: async (a) => void resolved.push(a) };
  await db.c.tasks.insertOne({ _id: "task1", projectId: "p", sessionId: "s", chatId: -100, threadId: 7, requestedBy: 111, prompt: "x", imageFileIds: [], status: "running", priority: 0, createdAt: new Date() });
  return { db, svc, posted, resolved };
}

const until = async (cond: () => boolean, ms = 2000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("timeout");
    await Bun.sleep(5);
  }
};

test("approve once: allow, task status flips, double tap is refused", async () => {
  const { db, svc, posted } = await setup();
  const p = svc.request({ taskId: "task1", toolName: "Bash", input: { command: "git push" }, toolUseId: "tu1" });
  await until(() => posted.length === 1);
  const a = posted[0]!;
  expect(a).toMatchObject({ chatId: -100, threadId: 7, toolName: "Bash", requestedBy: 111, sessionId: "s" });
  expect((await db.c.tasks.findOne({ _id: "task1" }))!.status).toBe("waiting_approval");

  const [r1, r2] = await Promise.all([svc.decide(a._id, 111, "approved"), svc.decide(a._id, 111, "approved")]);
  expect([r1.ok, r2.ok].sort()).toEqual([false, true]); // exactly one wins
  expect(await p).toEqual({ behavior: "allow" });
  expect((await db.c.tasks.findOne({ _id: "task1" }))!.status).toBe("running");
  expect(await svc.decide(a._id, 111, "rejected")).toEqual({ ok: false, reason: "Đã xử lý: approved" });
  expect(await db.c.auditLogs.countDocuments({ action: "approval.approved" })).toBe(1);
});

test("only the requesting user can decide", async () => {
  const { svc, posted } = await setup();
  const p = svc.request({ taskId: "task1", toolName: "Edit", input: {}, toolUseId: null });
  await until(() => posted.length === 1);
  const r = await svc.decide(posted[0]!._id, 222, "approved");
  expect(r.ok).toBe(false);
  await svc.decide(posted[0]!._id, 111, "rejected");
  expect(await p).toEqual({ behavior: "deny", message: "Rejected by user" });
});

test("expired approvals deny and cannot be approved later", async () => {
  const { svc, posted, resolved } = await setup(60);
  const r = await svc.request({ taskId: "task1", toolName: "Bash", input: {}, toolUseId: null });
  expect(r.behavior).toBe("deny");
  expect(r.message).toContain("expired");
  expect((await svc.decide(posted[0]!._id, 111, "approved")).ok).toBe(false);
  expect(resolved[0]!.status).toBe("expired");
});

test("requests for inactive tasks are denied without asking", async () => {
  const { svc, posted } = await setup();
  expect((await svc.request({ taskId: "nope", toolName: "Bash", input: {}, toolUseId: null })).behavior).toBe("deny");
  expect(posted.length).toBe(0);
});

test("cancelling a task rejects its pending approvals", async () => {
  const { svc, posted } = await setup();
  const p = svc.request({ taskId: "task1", toolName: "Bash", input: {}, toolUseId: null });
  await until(() => posted.length === 1);
  await svc.rejectAllForTask("task1");
  expect((await p).behavior).toBe("deny");
});

test("bridge: loopback only, bearer token required", async () => {
  const { svc, posted } = await setup();
  const bridge = startApprovalBridge(svc, "s3cret");
  expect(bridge.url).toStartWith("http://127.0.0.1:");
  const body = JSON.stringify({ taskId: "task1", toolName: "Bash", input: { command: "ls" } });
  expect((await fetch(`${bridge.url}/approval`, { method: "POST", body })).status).toBe(403);
  expect((await fetch(`${bridge.url}/approval`, { method: "POST", body, headers: { authorization: "Bearer wrong!" } })).status).toBe(403);
  const pending = fetch(`${bridge.url}/approval`, { method: "POST", body, headers: { authorization: "Bearer s3cret" } });
  await until(() => posted.length === 1);
  await svc.decide(posted[0]!._id, 111, "approved");
  expect(await (await pending).json()).toEqual({ behavior: "allow" });
  bridge.stop();
});

test("always allow: later requests of the same group in the same session skip the prompt", async () => {
  const { db, svc, posted } = await setup();
  const p = svc.request({ taskId: "task1", toolName: "Edit", input: {}, toolUseId: null });
  await until(() => posted.length === 1);
  expect((await svc.decide(posted[0]!._id, 111, "approved", true)).ok).toBe(true);
  expect(await p).toEqual({ behavior: "allow" });
  // Write is in the same "edits" group => no new prompt.
  expect(await svc.request({ taskId: "task1", toolName: "Write", input: {}, toolUseId: null })).toEqual({ behavior: "allow" });
  expect(posted.length).toBe(1);
  // Bash is not covered.
  const b = svc.request({ taskId: "task1", toolName: "Bash", input: {}, toolUseId: null });
  await until(() => posted.length === 2);
  await svc.decide(posted[1]!._id, 111, "rejected");
  expect((await b).behavior).toBe("deny");
  // Another session is not covered either.
  await db.c.tasks.updateOne({ _id: "task1" }, { $set: { sessionId: "other" } });
  void svc.request({ taskId: "task1", toolName: "Edit", input: {}, toolUseId: null });
  await until(() => posted.length === 3);
  await svc.decide(posted[2]!._id, 111, "rejected");
});
