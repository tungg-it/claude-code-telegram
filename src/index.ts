import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { ClaudeProvider, PERMISSION_TOOL } from "./agents/claude/claudeProvider.ts";
import { COMMANDS, createBot } from "./bot/bot.ts";
import { TelegramUI } from "./bot/telegramUI.ts";
import { loadConfig } from "./config.ts";
import { connectDatabase } from "./database/db.ts";
import { acquireLock } from "./lock.ts";
import { logger, scrub } from "./logger.ts";
import { ApprovalService, startApprovalBridge } from "./permissions/approvals.ts";
import { ProjectService } from "./projects/projectService.ts";
import { TaskQueue } from "./queue/taskQueue.ts";
import { Scheduler } from "./scheduler/scheduler.ts";
import { makeAllowlist } from "./security/auth.ts";

/** A pid from before a restart is only killed if it is still one of our claude runs. */
function isOurClaudeProcess(pid: number): boolean {
  const r = Bun.spawnSync(["ps", "-o", "command=", "-p", String(pid)]);
  return r.exitCode === 0 && r.stdout.toString().includes(PERMISSION_TOOL);
}

function claudeVersion(bin: string): string {
  try {
    const r = Bun.spawnSync([bin, "--version"]);
    return r.exitCode === 0 ? r.stdout.toString().trim() : `claude not runnable (exit ${r.exitCode})`;
  } catch {
    return `claude not found at "${bin}"`;
  }
}

async function main() {
  const config = loadConfig();
  logger.level = config.LOG_LEVEL;
  mkdirSync(config.DATA_DIR, { recursive: true, mode: 0o700 });
  const releaseLock = acquireLock(join(config.DATA_DIR, "agent-tele.lock"));

  const version = claudeVersion(config.CLAUDE_BIN);
  logger.info({ claude: version, roots: config.WORKSPACE_ROOTS }, "starting agent-tele");

  const db = await connectDatabase(config.MONGODB_URI, config.MONGODB_DB);
  const approvals = new ApprovalService(db.c, config.APPROVAL_TTL_MIN * 60_000);
  const bridgeToken = randomBytes(24).toString("hex"); // per-process; never persisted
  const bridge = startApprovalBridge(approvals, bridgeToken);

  const provider = new ClaudeProvider({
    claudeBin: config.CLAUDE_BIN,
    runDir: join(config.DATA_DIR, "run"),
    bridgeUrl: bridge.url,
    bridgeToken,
    approvalTimeoutMs: config.APPROVAL_TTL_MIN * 60_000,
    disabledPlugins: config.CLAUDE_DISABLED_PLUGINS,
  });
  const projects = new ProjectService(db.c, { model: config.DEFAULT_MODEL, permissionMode: config.DEFAULT_PERMISSION_MODE, effort: config.DEFAULT_EFFORT });
  const queue = new TaskQueue(db.c, projects, provider, approvals, {
    maxConcurrent: config.MAX_CONCURRENT_TASKS,
    timeoutMs: config.TASK_TIMEOUT_MIN * 60_000,
    isOurProcess: isOurClaudeProcess,
    inboxRoot: join(config.DATA_DIR, "inbox"),
  });

  const scheduler = new Scheduler(db.c, projects, queue);
  const bot = createBot({
    config,
    db,
    allow: makeAllowlist(config.ALLOWED_USER_IDS, config.ALLOWED_CHAT_IDS),
    projects,
    queue,
    approvals,
    provider,
    scheduler,
    startedAt: new Date(),
    claudeVersion: version,
  });
  const ui = new TelegramUI(bot.api, config.TELEGRAM_BOT_TOKEN);
  queue.ui = ui;
  approvals.notifier = ui;

  await queue.loadState();
  const interrupted = await queue.recover();
  if (interrupted) logger.warn({ interrupted }, "marked in-flight tasks as interrupted");

  await bot.api.setMyCommands(COMMANDS.map(([command, description]) => ({ command, description }))).catch((e) => logger.warn({ err: scrub(String(e)) }, "setMyCommands failed"));
  // Wake the queue periodically so usage-limit pauses lift on their own; fire due schedules.
  const ticker = setInterval(() => {
    void queue.tick();
    scheduler.tick().catch((e) => logger.error({ err: String(e) }, "scheduler tick failed"));
  }, 60_000);

  let stopping = false;
  const shutdown = async (sig: string) => {
    if (stopping) return;
    stopping = true;
    logger.info({ sig }, "shutting down");
    clearInterval(ticker);
    await bot.stop().catch(() => {});
    // Running turns are interrupted; Claude has already persisted the transcript so far.
    const running = await db.c.tasks.find({ status: { $in: ["running", "waiting_approval"] } }).toArray();
    await Promise.all(running.map((t) => queue.cancel(t._id, 0)));
    const deadline = Date.now() + 8_000;
    while (queue.runningCount && Date.now() < deadline) await Bun.sleep(200);
    bridge.stop();
    await db.client.close().catch(() => {});
    releaseLock();
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));

  void queue.tick();
  logger.info("polling Telegram");
  await bot.start({ drop_pending_updates: false, allowed_updates: ["message", "callback_query", "inline_query"] });
}

main().catch((e) => {
  logger.fatal({ err: scrub(String(e?.stack ?? e)) }, "fatal");
  process.exit(1);
});
