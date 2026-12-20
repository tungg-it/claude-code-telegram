// Opt-in: drives the REAL Claude Code CLI (uses your Claude Pro login, a few haiku tokens).
//   AGENT_TELE_E2E=1 bun test tests/e2e.claude.test.ts
import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClaudeProvider } from "../src/agents/claude/claudeProvider.ts";
import type { AgentEvent } from "../src/agents/types.ts";
import { ApprovalService, startApprovalBridge } from "../src/permissions/approvals.ts";
import { stopTestMongo, testDb } from "./helpers/mongo.ts";

const enabled = process.env.AGENT_TELE_E2E === "1";
const work = realpathSync(mkdtempSync(join(tmpdir(), "agt-e2e-")));
afterAll(async () => {
  rmSync(work, { recursive: true, force: true });
  await stopTestMongo();
});

test.skipIf(!enabled)("real claude: permission relay approves one Bash call, resume keeps context", async () => {
  const db = await testDb();
  const svc = new ApprovalService(db.c, 60_000);
  const asked: string[] = [];
  // Auto-decide like a user tapping "Approve once" for touch, "Reject" for anything else.
  svc.notifier = {
    requested: async (a) => {
      asked.push(a.toolName + " " + a.input);
      setTimeout(() => void svc.decide(a._id, 1, a.input.includes("touch") ? "approved" : "rejected"), 50);
      return 1;
    },
    resolved: async () => {},
  };
  const bridge = startApprovalBridge(svc, "e2e-token");
  const provider = new ClaudeProvider({ claudeBin: process.env.CLAUDE_BIN ?? "claude", runDir: join(work, ".run"), bridgeUrl: bridge.url, bridgeToken: "e2e-token", approvalTimeoutMs: 60_000 });
  const sessionId = crypto.randomUUID();
  const run1 = async (taskId: string, prompt: string, isNewSession: boolean) => {
    await db.c.tasks.insertOne({ _id: taskId, projectId: "p", sessionId, chatId: 1, threadId: 1, requestedBy: 1, prompt, imageFileIds: [], status: "running", priority: 0, createdAt: new Date() });
    const run = provider.run({ taskId, sessionId, isNewSession, cwd: work, prompt, images: [], model: "haiku", permissionMode: "default" });
    const evs: AgentEvent[] = [];
    for await (const e of run.events) evs.push(e);
    await run.exited;
    return evs;
  };
  const evs = await run1("e2e1", "Use the Bash tool to run exactly: touch approved.txt  — then reply with the single word DONE.", true);
  expect(asked.some((a) => a.includes("touch"))).toBe(true);
  expect(existsSync(join(work, "approved.txt"))).toBe(true);
  expect(evs.find((e) => e.type === "result")).toMatchObject({ ok: true, sessionId });
  const evs2 = await run1("e2e2", "What file did you create in the previous turn? Answer with just the filename.", false);
  const r2 = evs2.find((e) => e.type === "result") as any;
  expect(r2.text).toContain("approved.txt");
  bridge.stop();
  await db.client.close();
}, 180_000);
