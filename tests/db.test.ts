import { afterAll, expect, test } from "bun:test";
import { MongoMemoryServer } from "mongodb-memory-server";
import { connectDatabase, isDuplicateKey } from "../src/database/db.ts";
import { stopTestMongo, testDb } from "./helpers/mongo.ts";

afterAll(stopTestMongo);

const base = { name: "A", workingDirectory: "/x", activeSessionId: null, model: "sonnet", permissionMode: "default" as const, createdAt: new Date(), updatedAt: new Date(), lastActivityAt: new Date() };

test("one active project per (chatId, threadId); archived ones don't block", async () => {
  const { c, client } = await testDb();
  await c.projects.insertOne({ ...base, _id: "p1", chatId: -1, threadId: 5, status: "active" });
  const dup = await c.projects.insertOne({ ...base, _id: "p2", name: "B", chatId: -1, threadId: 5, status: "active" }).catch((e) => e);
  expect(isDuplicateKey(dup)).toBe(true);
  await c.projects.updateOne({ _id: "p1" }, { $set: { status: "archived" } });
  await c.projects.insertOne({ ...base, _id: "p3", name: "C", chatId: -1, threadId: 5, status: "active" });
  expect(await c.projects.countDocuments({ status: "active" })).toBe(1);
  await client.close();
});

test("runningKey unique index allows a single active task per project", async () => {
  const { c, client } = await testDb();
  const t = { projectId: "p", sessionId: "", chatId: 1, threadId: 1, requestedBy: 1, prompt: "x", imageFileIds: [], status: "running" as const, priority: 0, createdAt: new Date() };
  await c.tasks.insertOne({ ...t, _id: "a", runningKey: "p" });
  expect(isDuplicateKey(await c.tasks.insertOne({ ...t, _id: "b", runningKey: "p" }).catch((e) => e))).toBe(true);
  await c.tasks.insertOne({ ...t, _id: "c", status: "queued" }); // no runningKey => fine
  await client.close();
});

test("processed update ids are deduplicated", async () => {
  const { c, client } = await testDb();
  await c.processedUpdates.insertOne({ _id: 42, at: new Date() });
  expect(isDuplicateKey(await c.processedUpdates.insertOne({ _id: 42, at: new Date() }).catch((e) => e))).toBe(true);
  await client.close();
});

test("MongoDB restart mid-run: the driver reconnects on its own, no app restart needed", async () => {
  const server = await MongoMemoryServer.create();
  const db = await connectDatabase(server.getUri(), "reconnect");
  try {
    await db.c.settings.insertOne({ _id: "a", value: 1, updatedAt: new Date() });
    await server.stop({ doCleanup: false });
    await server.start(true); // same port, same data dir
    const doc = await db.c.settings.findOne({ _id: "a" });
    expect(doc?.value).toBe(1);
    await db.c.settings.insertOne({ _id: "b", value: 2, updatedAt: new Date() });
  } finally {
    await db.client.close();
    await server.stop();
  }
}, 60_000);
