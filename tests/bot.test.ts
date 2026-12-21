import { afterAll, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Bot } from "grammy";
import type { AgentProvider } from "../src/agents/types.ts";
import { createBot } from "../src/bot/bot.ts";
import { loadConfig } from "../src/config.ts";
import type { Database } from "../src/database/db.ts";
import { ApprovalService } from "../src/permissions/approvals.ts";
import { ProjectService } from "../src/projects/projectService.ts";
import { TaskQueue } from "../src/queue/taskQueue.ts";
import { Scheduler } from "../src/scheduler/scheduler.ts";
import { makeAllowlist } from "../src/security/auth.ts";
import { stopTestMongo, testDb } from "./helpers/mongo.ts";

afterAll(stopTestMongo);

const OWNER = 111;
const GROUP = -1001234;
const root = realpathSync(mkdtempSync(join(tmpdir(), "agt-bot-")));
mkdirSync(join(root, "website"));
mkdirSync(join(root, "backend"));

let calls: Array<{ method: string; payload: any }>;
let db: Database, bot: Bot, queue: TaskQueue, projects: ProjectService, approvals: ApprovalService;
let updateId = 1;

let extraEnv: Record<string, string> = {};
beforeEach(async () => {
  calls = [];
  db = await testDb();
  const config = loadConfig({ TELEGRAM_BOT_TOKEN: "123456:" + "A".repeat(35), ALLOWED_USER_IDS: String(OWNER), ALLOWED_CHAT_IDS: String(GROUP), WORKSPACE_ROOTS: root, DATA_DIR: join(root, ".data"), LOG_FILE: join(root, "bot.log"), ...extraEnv });
  projects = new ProjectService(db.c, { model: "sonnet", permissionMode: "default" });
  approvals = new ApprovalService(db.c, 60_000);
  // Codex-shaped catalog on purpose: the bot must not assume Claude's model names or effort levels.
  const noProvider: AgentProvider = {
    name: "fake", displayName: "Fake CLI",
    run: () => { throw new Error("not in this test"); },
    listModels: async () => [
      { id: "gpt-6.1-terra", displayName: "GPT-6.1 Terra", description: "default", efforts: ["low", "medium", "high", "xhigh", "max", "ultra"], defaultEffort: "low" },
      { id: "plain-model", displayName: "Plain", description: "no effort knob", efforts: [] },
      { id: "old-model", displayName: "Old", description: "legacy", efforts: ["low", "high"], more: true },
    ],
    listSessions: async (cwd: string) => (cwd.endsWith("website") ? [{ id: "cccccccc-0000-4000-8000-000000000001", title: "Làm từ terminal", lastActivityAt: new Date(Date.now() - 3600_000) }] : []),
    listSkills: async () => [
      { name: "tdd", description: "Test-driven development", source: "user" },
      { name: "skill-creator", description: "Create new skills", source: "synced" },
      { name: "new-feature", description: "Scaffold a feature", source: "project" },
      { name: "superpowers:brainstorming", description: "Explore ideas before building", source: "plugin superpowers" },
      ...Array.from({ length: 10 }, (_, i) => ({ name: `extra-${i}`, description: "filler", source: "user" })),
    ],
  };
  queue = new TaskQueue(db.c, projects, noProvider, approvals, { maxConcurrent: 2, timeoutMs: 1000 });
  await queue.setPaused(true); // keep tasks queued: we only test routing here
  const raw = new Bot(config.TELEGRAM_BOT_TOKEN, { botInfo: { id: 1, is_bot: true, first_name: "t", username: "t_bot", can_join_groups: true, can_read_all_group_messages: true, supports_inline_queries: false, can_connect_to_business: false, has_main_web_app: false } as any });
  // Fake Telegram API: record every call, never touch the network.
  raw.api.config.use(async (_prev, method, payload) => {
    calls.push({ method, payload });
    const result =
      method === "createForumTopic" ? { message_thread_id: 500, name: (payload as any).name, icon_color: 0 } :
      method === "sendMessage" ? { message_id: calls.length, date: 0, chat: { id: GROUP, type: "supergroup" }, text: "" } :
      method === "getFile" ? { file_id: (payload as any).file_id, file_unique_id: "u", file_path: "documents/file_1.txt" } : true;
    return { ok: true, result } as any;
  });
  bot = createBot({ config, db, allow: makeAllowlist([String(OWNER)], [String(GROUP)]), projects, queue, approvals, provider: noProvider, scheduler: new Scheduler(db.c, projects, queue), startedAt: new Date(), claudeVersion: "test" }, raw);
});

function msg(text: string, opts: { from?: number; chat?: number; thread?: number; id?: number } = {}) {
  const thread = opts.thread;
  return {
    update_id: opts.id ?? updateId++,
    message: {
      message_id: updateId,
      date: 0,
      chat: { id: opts.chat ?? GROUP, type: "supergroup", title: "AI", is_forum: true },
      from: { id: opts.from ?? OWNER, is_bot: false, first_name: "u" },
      text,
      ...(thread ? { message_thread_id: thread, is_topic_message: true } : {}),
      ...(text.startsWith("/") ? { entities: [{ type: "bot_command", offset: 0, length: text.split(" ")[0]!.length }] } : {}),
    },
  } as any;
}

const sent = () => calls.filter((c) => c.method === "sendMessage");

test("strangers and other chats are ignored silently", async () => {
  await bot.handleUpdate(msg("/help", { from: 999 }));
  await bot.handleUpdate(msg("/help", { chat: -1009999 }));
  expect(calls.length).toBe(0);
});

test("duplicate updates are handled once", async () => {
  await bot.handleUpdate(msg("/help", { id: 5000 }));
  await bot.handleUpdate(msg("/help", { id: 5000 }));
  expect(sent().length).toBe(1);
});

test("/create makes a topic and project; messages route to the right project", async () => {
  await bot.handleUpdate(msg("/create Website website"));
  expect(calls.find((c) => c.method === "createForumTopic")?.payload.name).toBe("Website");
  const web = await projects.byName("Website");
  expect(web).toMatchObject({ threadId: 500, workingDirectory: join(root, "website") });

  await bot.handleUpdate(msg("/link backend Backend", { thread: 600 }));
  const be = await projects.byName("Backend");
  expect(be?.threadId).toBe(600);

  await bot.handleUpdate(msg("fix the header", { thread: 500 }));
  await bot.handleUpdate(msg("write user tests", { thread: 600 }));
  const tasks = await db.c.tasks.find().sort({ createdAt: 1 }).toArray();
  expect(tasks.map((t) => [t.projectId, t.threadId, t.prompt])).toEqual([
    [web!._id, 500, "fix the header"],
    [be!._id, 600, "write user tests"],
  ]);
  // Replies go back to the originating topic.
  expect(sent().at(-1)!.payload.message_thread_id).toBe(600);
});

test("folder picker: /create browses, selects, makes a folder; double tap, wrong topic, taken name; /link in a topic", async () => {
  mkdirSync(join(root, "apps", "shop", "node_modules"), { recursive: true });
  for (let i = 10; i < 25; i++) mkdirSync(join(root, "apps", `z${i}`), { recursive: true });
  const kb = () => calls.filter((c) => c.payload.reply_markup?.inline_keyboard).at(-1)!.payload.reply_markup.inline_keyboard.flat() as Array<{ text: string; callback_data: string }>;
  const btn = (label: string) => kb().find((b) => b.text.includes(label))!.callback_data;
  let pickerId = 0;
  const open = async (text: string, thread?: number) => {
    await bot.handleUpdate(msg(text, { thread }));
    pickerId = calls.lastIndexOf(sent().at(-1)!) + 1; // the fake API's message_id
  };
  const tap = (data: string, thread?: number) => bot.handleUpdate({ update_id: updateId++, callback_query: { id: String(updateId), chat_instance: "x", data, from: { id: OWNER, is_bot: false, first_name: "u" }, message: { message_id: pickerId, date: 0, chat: { id: GROUP, type: "supergroup" }, ...(thread ? { message_thread_id: thread, is_topic_message: true } : {}) } } } as any);
  const topics = () => calls.filter((c) => c.method === "createForumTopic").map((c) => c.payload.name);

  await open("/create");
  expect(kb().some((b) => /✅|➕|⬆️|\.data/.test(b.text))).toBe(false); // the root itself cannot be a project
  await tap(btn("apps"));
  expect(kb().some((b) => b.text.includes("z24"))).toBe(false);
  await tap(btn("▶️"));
  expect(kb().some((b) => b.text.includes("z24"))).toBe(true);
  await tap(btn("◀️"));
  await tap(btn("shop"));
  expect(kb().map((b) => b.text)).toEqual(['✅ Chọn "shop"', "⬆️ Lên trên", "Huỷ"]);
  const select = btn("✅");
  await tap(select, 901); // same button from another topic
  expect(topics()).toEqual([]);
  await Promise.all([tap(select), tap(select)]);
  expect(topics()).toEqual(["shop"]);
  expect(await projects.byName("shop")).toMatchObject({ threadId: 500, workingDirectory: join(root, "apps", "shop") });

  // Taken name: told so, no second topic, and the picker stays usable.
  await open("/create");
  await tap(btn("apps"));
  await tap(btn("🔗 shop"));
  await tap(btn("✅"));
  expect(sent().at(-1)!.payload.text).toContain("đã tồn tại");
  expect(topics()).toEqual(["shop"]);
  await tap(btn("⬆️"));
  expect(kb().some((b) => b.text.includes("z10"))).toBe(true);

  // Own name + new folder where you are; nothing is written before the tap.
  await db.c.projects.deleteMany({});
  await open("/create Blog");
  await tap(btn("apps"));
  expect(readdirSync(join(root, "apps"))).not.toContain("blog");
  await tap(btn("➕"));
  expect(await projects.byName("Blog")).toMatchObject({ workingDirectory: join(root, "apps", "blog") });

  await open("/link", 610);
  await tap(btn("backend"), 610);
  await tap(btn("✅"), 610);
  expect(await projects.byTopic(GROUP, 610)).toMatchObject({ name: "backend", workingDirectory: join(root, "backend") });
});

test("unlinked topic gets a hint, General chatter is ignored", async () => {
  await bot.handleUpdate(msg("hello", { thread: 700 }));
  expect(sent().at(-1)!.payload.text).toContain("/link");
  const before = calls.length;
  await bot.handleUpdate(msg("just chatting"));
  expect(calls.length).toBe(before);
  expect(await db.c.tasks.countDocuments()).toBe(0);
});

test("/link refuses paths outside the workspace roots", async () => {
  await bot.handleUpdate(msg("/link /etc", { thread: 800 }));
  expect(sent().at(-1)!.payload.text).toContain("⚠️");
  expect(await projects.byTopic(GROUP, 800)).toBeNull();
});

test("approval callback: wrong topic refused, right one decides once", async () => {
  await bot.handleUpdate(msg("/link website Website", { thread: 900 }));
  const p = (await projects.byTopic(GROUP, 900))!;
  await db.c.tasks.insertOne({ _id: "t00000000001", projectId: p._id, sessionId: "s", chatId: GROUP, threadId: 900, requestedBy: OWNER, prompt: "x", imageFileIds: [], status: "running", priority: 0, createdAt: new Date() });
  const pending = approvals.request({ taskId: "t00000000001", toolName: "Bash", input: { command: "rm -rf build" }, toolUseId: null });
  let a = null;
  while (!(a = await db.c.approvals.findOne({ taskId: "t00000000001" }))) await Bun.sleep(5);
  const cb = (thread: number, from = OWNER) => ({
    update_id: updateId++,
    callback_query: { id: String(updateId), chat_instance: "x", data: `ap:${a!._id}:a`, from: { id: from, is_bot: false, first_name: "u" }, message: { message_id: 1, date: 0, chat: { id: GROUP, type: "supergroup" }, message_thread_id: thread, is_topic_message: true } },
  }) as any;
  await bot.handleUpdate(cb(901)); // posted in another topic
  expect((await db.c.approvals.findOne({ _id: a._id }))!.status).toBe("pending");
  await bot.handleUpdate(cb(900, 999)); // stranger
  expect((await db.c.approvals.findOne({ _id: a._id }))!.status).toBe("pending");
  await bot.handleUpdate(cb(900));
  await bot.handleUpdate(cb(900)); // double tap
  expect(await pending).toEqual({ behavior: "allow" });
  const answers = calls.filter((c) => c.method === "answerCallbackQuery").map((c) => c.payload.text);
  expect(answers).toEqual(["Yêu cầu không hợp lệ", "Không có quyền", "Đã duyệt", "Đã xử lý: approved"]);
});

test("/model: catalog from the provider, then effort step; validation follows the model", async () => {
  await bot.handleUpdate(msg("/link website Website", { thread: 950 }));
  const id = (await projects.byTopic(GROUP, 950))!._id;
  const tap = (data: string) => ({ update_id: updateId++, callback_query: { id: String(updateId), chat_instance: "x", data, from: { id: OWNER, is_bot: false, first_name: "u" }, message: { message_id: 1, date: 0, chat: { id: GROUP, type: "supergroup" }, message_thread_id: 950, is_topic_message: true } } }) as any;
  const lastButtons = () => calls.filter((c) => c.method === "sendMessage" || c.method === "editMessageText").at(-1)!.payload.reply_markup?.inline_keyboard.flat().map((b: any) => b.callback_data) ?? [];

  // Step 1: model list from the provider; secondary models hidden behind "Khác…"
  await bot.handleUpdate(msg("/model", { thread: 950 }));
  expect(lastButtons()).toEqual([`m1:${id}:gpt-6.1-terra`, `m1:${id}:plain-model`, `m0:${id}:more`]);
  await bot.handleUpdate(tap(`m0:${id}:more`));
  expect(lastButtons()).toContain(`m1:${id}:old-model`);

  // Step 2: picking a model asks for that model's efforts (incl. provider-specific "ultra"); nothing saved yet
  await bot.handleUpdate(tap(`m1:${id}:gpt-6.1-terra`));
  expect(lastButtons()).toContain(`m2:${id}:gpt-6.1-terra:ultra`);
  expect((await projects.byId(id))!.model).toBe("sonnet");
  await bot.handleUpdate(tap(`m2:${id}:gpt-6.1-terra:ultra`));
  expect(await projects.byId(id)).toMatchObject({ model: "gpt-6.1-terra", effort: "ultra" });

  // A model without an effort knob is saved right away, effort cleared
  await bot.handleUpdate(tap(`m1:${id}:plain-model`));
  expect(await projects.byId(id)).toMatchObject({ model: "plain-model", effort: null });

  // Typed forms are validated against the catalog
  await bot.handleUpdate(msg("/model gpt-6.1-terra high", { thread: 950 }));
  expect(await projects.byId(id)).toMatchObject({ model: "gpt-6.1-terra", effort: "high" });
  await bot.handleUpdate(msg("/model old-model ultra", { thread: 950 }));
  expect(sent().at(-1)!.payload.text).toContain("hỗ trợ effort: low, high");
  await bot.handleUpdate(msg("/model opus", { thread: 950 }));
  expect(sent().at(-1)!.payload.text).toContain("không có model");
  await bot.handleUpdate(msg("/model gpt-6.1-terra", { thread: 950 })); // no effort typed => effort step
  expect(lastButtons()).toContain(`m2:${id}:gpt-6.1-terra:max`);
  await bot.handleUpdate(msg("/effort default", { thread: 950 }));
  expect((await projects.byId(id))!.effort).toBeNull();
  await bot.handleUpdate(tap(`m2:${id}:gpt-6.1-terra:bogus`));
  expect((await projects.byId(id))!.effort).toBeNull();
});

test("command chatter is auto-deleted; task prompts are not", async () => {
  extraEnv = { COMMAND_REPLY_TTL_SEC: "1" };
  try {
    calls = [];
    // rebuild the bot with the short TTL (beforeEach already ran with the default)
    const cfg = loadConfig({ TELEGRAM_BOT_TOKEN: "123456:" + "A".repeat(35), ALLOWED_USER_IDS: String(OWNER), ALLOWED_CHAT_IDS: String(GROUP), WORKSPACE_ROOTS: root, COMMAND_REPLY_TTL_SEC: "1" });
    const raw = new Bot(cfg.TELEGRAM_BOT_TOKEN, { botInfo: (bot as any).botInfo });
    raw.api.config.use(async (_prev, method, payload) => {
      calls.push({ method, payload });
      return { ok: true, result: method === "sendMessage" ? { message_id: 1000 + calls.length, date: 0, chat: { id: GROUP, type: "supergroup" }, text: "" } : true } as any;
    });
    const b = createBot({ config: cfg, db, allow: makeAllowlist([String(OWNER)], [String(GROUP)]), projects, queue, approvals, provider: { name: "x", displayName: "X", run: () => { throw 0; }, listModels: async () => [] }, scheduler: new Scheduler(db.c, projects, queue), startedAt: new Date(), claudeVersion: "t" }, raw);
    const cmd = msg("/link website Website", { thread: 970 });
    cmd.message.message_id = 7001;
    await b.handleUpdate(cmd);
    const replyId = 1000 + calls.findIndex((c) => c.method === "sendMessage") + 1;
    const task = msg("do the thing", { thread: 970 });
    task.message.message_id = 7002;
    await b.handleUpdate(task);
    await Bun.sleep(1300);
    const deleted = calls.filter((c) => c.method === "deleteMessage").map((c) => c.payload.message_id);
    expect(deleted).toContain(7001); // the /command
    expect(deleted).toContain(replyId); // the bot's reply
    expect(deleted).not.toContain(7002); // the task prompt stays as conversation history
  } finally {
    extraEnv = {};
  }
});

test("/skill: groups, paging, search, ⭐ recent, run now, bare /name asks, inline live search", async () => {
  await bot.handleUpdate(msg("/link website Website", { thread: 980 }));
  const tap = (data: string) => ({ update_id: updateId++, callback_query: { id: String(updateId), chat_instance: "x", data, from: { id: OWNER, is_bot: false, first_name: "u" }, message: { message_id: 1, date: 0, chat: { id: GROUP, type: "supergroup" }, message_thread_id: 980, is_topic_message: true } } }) as any;
  const last = () => calls.filter((c) => c.method === "sendMessage" || c.method === "editMessageText").at(-1)!.payload;
  const buttons = () => last().reply_markup?.inline_keyboard.flat().map((b: any) => b.callback_data).filter(Boolean) ?? [];
  const prompts = async () => (await db.c.tasks.find({ threadId: 980 }).sort({ createdAt: 1 }).toArray()).map((t) => t.prompt);

  // Home: one button per source group (project first), no flat 14-item list
  await bot.handleUpdate(msg("/skill", { thread: 980 }));
  expect(last().text).toContain("14 skill");
  expect(buttons()).toEqual(["sk:g:project:0", "sk:g:user:0", "sk:g:superpowers:0", "sk:g:synced:0"]);
  // Group → paged list → back home
  await bot.handleUpdate(tap("sk:g:user:0"));
  expect(last().text).toContain("👤 Của bạn — 11 skill · trang 1/2");
  expect(buttons()).toContain("sk:g:user:1");
  await bot.handleUpdate(tap("sk:g:user:1"));
  expect(last().text).toContain("trang 2/2");
  expect(buttons()).toContain("sk:h");

  // Search by description words → detail → "use + type request"
  await bot.handleUpdate(msg("/skill ideas build", { thread: 980 }));
  expect(buttons()).toEqual(["sk:s:superpowers:brainstorming", "sk:h"]);
  await bot.handleUpdate(tap("sk:s:superpowers:brainstorming"));
  expect(buttons()).toEqual(["sk:u:superpowers:brainstorming", "sk:r:superpowers:brainstorming", "sk:h"]);
  await bot.handleUpdate(tap("sk:u:superpowers:brainstorming"));
  await bot.handleUpdate(msg("a landing page", { thread: 980 }));
  await bot.handleUpdate(msg("second message is plain", { thread: 980 }));
  // Run now without a request
  await bot.handleUpdate(tap("sk:r:tdd"));
  // Typed with args runs; bare /name asks for the request first; unknown is refused
  await bot.handleUpdate(msg("/TDD@t_bot fix the parser", { thread: 980 }));
  await bot.handleUpdate(msg("/skill-creator", { thread: 980 }));
  expect(last().text).toContain("/skill-creator — gửi yêu cầu");
  await bot.handleUpdate(msg("for PDFs", { thread: 980 }));
  await bot.handleUpdate(msg("/nope hi", { thread: 980 }));
  expect(sent().at(-1)!.payload.text).toContain("Lệnh không tồn tại");
  expect(await prompts()).toEqual(["/superpowers:brainstorming a landing page", "second message is plain", "/tdd", "/tdd fix the parser", "/skill-creator for PDFs"]);

  // ⭐ Recent: most used first on the home screen
  await bot.handleUpdate(msg("/skill", { thread: 980 }));
  expect(buttons().slice(0, 3)).toEqual(["sk:s:tdd", "sk:s:skill-creator", "sk:s:superpowers:brainstorming"]); // ties: most recent first

  // Inline live search: allowlisted user gets filtered results; strangers get nothing
  const inline = (from: number, query: string) => ({ update_id: updateId++, inline_query: { id: String(updateId), from: { id: from, is_bot: false, first_name: "u" }, query, offset: "" } }) as any;
  await bot.handleUpdate(inline(OWNER, "brain"));
  const ans = calls.filter((c) => c.method === "answerInlineQuery").at(-1)!.payload;
  expect(ans.results.map((r: any) => r.title)).toEqual(["/superpowers:brainstorming"]);
  expect(ans.results[0].input_message_content.message_text).toBe("/superpowers:brainstorming");
  await bot.handleUpdate(inline(999, "brain"));
  expect(calls.filter((c) => c.method === "answerInlineQuery").at(-1)!.payload.results).toEqual([]);
});

test("skills whose name starts with a bot command (/skill-creator, /new-feature) still run as skills", async () => {
  await bot.handleUpdate(msg("/link website Website", { thread: 980 }));
  // Telegram's bot_command entity only covers [A-Za-z0-9_], so "/skill-creator" carries an entity for "/skill".
  for (const [text, cmdLen] of [["/skill-creator make one for PDFs", 6], ["/new-feature login page", 4]] as const) {
    const u = msg(text, { thread: 980 });
    u.message.entities = [{ type: "bot_command", offset: 0, length: cmdLen }];
    await bot.handleUpdate(u);
  }
  const prompts = (await db.c.tasks.find({ threadId: 980 }).sort({ createdAt: 1 }).toArray()).map((t) => t.prompt);
  expect(prompts).toEqual(["/skill-creator make one for PDFs", "/new-feature login page"]);
  // the real /skill and /new commands still work
  await bot.handleUpdate(msg("/skill tdd", { thread: 980 }));
  expect(sent().at(-1)!.payload.text).toContain("/tdd");
});

test("/clear starts a fresh session like /new", async () => {
  await bot.handleUpdate(msg("/link website Website", { thread: 981 }));
  const before = (await projects.byTopic(GROUP, 981))!.activeSessionId;
  await bot.handleUpdate(msg("/clear", { thread: 981 }));
  const after = (await projects.byTopic(GROUP, 981))!.activeSessionId;
  expect(after).toBeTruthy();
  expect(after).not.toBe(before);
  expect(sent().at(-1)!.payload.text).toContain("Session mới");
  expect(await db.c.tasks.countDocuments({ threadId: 981 })).toBe(0);
});

const cbq = (data: string, thread = 0) =>
  ({
    update_id: updateId++,
    callback_query: { id: String(updateId), chat_instance: "x", data, from: { id: OWNER, is_bot: false, first_name: "u" }, message: { message_id: 1, date: 0, chat: { id: GROUP, type: "supergroup" }, ...(thread ? { message_thread_id: thread, is_topic_message: true } : {}) } },
  }) as any;

test("/status in General lists approvals waiting for me, with a link", async () => {
  await bot.handleUpdate(msg("/link website Website", { thread: 900 }));
  const p = (await projects.byTopic(GROUP, 900))!;
  await db.c.tasks.insertOne({ _id: "t00000000002", projectId: p._id, sessionId: "s", chatId: GROUP, threadId: 900, requestedBy: OWNER, prompt: "x", imageFileIds: [], status: "running", priority: 0, createdAt: new Date() });
  void approvals.request({ taskId: "t00000000002", toolName: "Bash", input: {}, toolUseId: null });
  while (!(await db.c.approvals.findOne({ taskId: "t00000000002" }))) await Bun.sleep(5);
  await db.c.approvals.updateOne({ taskId: "t00000000002" }, { $set: { messageId: 42 } }); // no notifier in this test
  await bot.handleUpdate(msg("/status"));
  const out = sent().at(-1)!.payload;
  expect(out.parse_mode).toBe("HTML");
  expect(out.text).toContain("Đang chờ bạn duyệt (1)");
  expect(out.text).toMatch(/🔔 Website: Bash → <a href="https:\/\/t.me\/c\/1234\/900\/\d+">/);
  await approvals.rejectAllForTask("t00000000002");
});

test("/logs: tail, level filter, secrets scrubbed", async () => {
  const line = (level: string, msg: string, extra = {}) => JSON.stringify({ level, time: Date.now(), pid: 1, hostname: "h", msg, ...extra });
  writeFileSync(join(root, "bot.log"), [line("info", "boot"), line("warn", "slow", { uri: "mongodb+srv://me:secret@x.net/" }), line("error", "boom " + "123456:" + "B".repeat(35))].join("\n") + "\n");
  await bot.handleUpdate(msg("/logs"));
  let t = sent().at(-1)!.payload.text as string;
  expect(t).toContain("INFO boot");
  expect(t).not.toContain("secret");
  expect(t).not.toContain("B".repeat(35));
  await bot.handleUpdate(msg("/logs 5 error"));
  t = sent().at(-1)!.payload.text;
  expect(t).toContain("ERROR boom [bot-token]");
  expect(t).not.toContain("boot");
});

test("/backup asks first, then writes one EJSON file per collection", async () => {
  await bot.handleUpdate(msg("/link website Website", { thread: 900 }));
  await bot.handleUpdate(msg("/backup"));
  expect(sent().at(-1)!.payload.reply_markup.inline_keyboard[0][0].callback_data).toBe("cf:backup");
  expect(() => readdirSync(join(root, ".data", "backups"))).toThrow(); // nothing yet
  await bot.handleUpdate(cbq("cf:backup"));
  const [dir] = readdirSync(join(root, ".data", "backups"));
  const projectsDump = readFileSync(join(root, ".data", "backups", dir!, "projects.json"), "utf8").trim().split("\n");
  expect(projectsDump.length).toBe(1);
  expect(JSON.parse(projectsDump[0]!).createdAt).toHaveProperty("$date"); // canonical EJSON keeps types
  expect(sent().at(-1)!.payload.text).toContain("projects: 1");
  expect(await db.c.auditLogs.countDocuments({ action: "db.backup" })).toBe(1);
});

test("database down: allowlisted users get told, strangers get nothing", async () => {
  await db.client.close();
  await bot.handleUpdate(msg("/status", { from: 999 }));
  expect(sent()).toHaveLength(0);
  await bot.handleUpdate(msg("/status"));
  expect(sent().at(-1)!.payload.text).toContain("Mất kết nối MongoDB");
});

test("/files lists the project dir, /download sends a file, escapes are refused", async () => {
  writeFileSync(join(root, "website", "index.html"), "<h1>hi</h1>");
  mkdirSync(join(root, "website", "css"), { recursive: true });
  await bot.handleUpdate(msg("/link website Website", { thread: 900 }));
  await bot.handleUpdate(msg("/files", { thread: 900 }));
  const t = sent().at(-1)!.payload.text as string;
  expect(t.indexOf("📁 css/")).toBeLessThan(t.indexOf("📄 index.html"));
  await bot.handleUpdate(msg("/download index.html", { thread: 900 }));
  expect(calls.at(-1)!.method).toBe("sendDocument");
  expect(calls.at(-1)!.payload.message_thread_id).toBe(900);
  await bot.handleUpdate(msg("/download ../backend", { thread: 900 }));
  expect(sent().at(-1)!.payload.text).toContain("Chỉ được truy cập trong thư mục của project");
});

test("a document is saved to the project inbox and its path goes into the prompt", async () => {
  await bot.handleUpdate(msg("/link website Website", { thread: 900 }));
  const p = (await projects.byTopic(GROUP, 900))!;
  const realFetch = globalThis.fetch;
  let fetched = "";
  globalThis.fetch = (async (url: string) => ((fetched = String(url)), new Response("hello doc"))) as any;
  try {
    const u = msg("", { thread: 900 });
    delete u.message.text;
    u.message.document = { file_id: "F1", file_unique_id: "u", file_name: "báo cáo Q4.txt", file_size: 9 };
    u.message.caption = "Tóm tắt file này";
    await bot.handleUpdate(u);
  } finally {
    globalThis.fetch = realFetch;
  }
  expect(fetched).toContain("/documents/file_1.txt");
  const task = (await db.c.tasks.findOne({ projectId: p._id }))!;
  const path = /\[Tệp đính kèm: (.+)\]/.exec(task.prompt)![1]!;
  expect(task.prompt.startsWith("Tóm tắt file này")).toBe(true);
  expect(path.startsWith(join(root, ".data", "inbox", p._id))).toBe(true);
  expect(path).toMatch(/báo_cáo_Q4\.txt$/);
  expect(readFileSync(path, "utf8")).toBe("hello doc");

  const big = msg("", { thread: 900 });
  delete big.message.text;
  big.message.document = { file_id: "F2", file_unique_id: "u2", file_name: "big.bin", file_size: 30 * 1024 * 1024 };
  await bot.handleUpdate(big);
  expect(sent().at(-1)!.payload.text).toContain("quá lớn");
});

test("download button for a written file: right topic only, inside the project only", async () => {
  writeFileSync(join(root, "website", "out.csv"), "a,b");
  await bot.handleUpdate(msg("/link website Website", { thread: 900 }));
  const p = (await projects.byTopic(GROUP, 900))!;
  await db.c.tasks.insertOne({ _id: "d00000000001", projectId: p._id, sessionId: "s", chatId: GROUP, threadId: 900, requestedBy: OWNER, prompt: "x", imageFileIds: [], status: "completed", priority: 0, createdAt: new Date(), writtenFiles: [join(root, "website", "out.csv"), "/etc/hosts"] });
  await bot.handleUpdate(cbq("dl:d00000000001:0", 901));
  expect(calls.some((c) => c.method === "sendDocument")).toBe(false);
  await bot.handleUpdate(cbq("dl:d00000000001:0", 900));
  expect(calls.at(-1)!.method).toBe("sendDocument");
  await bot.handleUpdate(cbq("dl:d00000000001:1", 900));
  expect(sent().at(-1)!.payload.text).toContain("Chỉ được truy cập trong thư mục của project");
});

test("/schedule add, list, off, del — scoped to the topic's project", async () => {
  await bot.handleUpdate(msg("/link website Website", { thread: 900 }));
  await bot.handleUpdate(msg("/schedule add 0 9 * * 1-5 Tóm tắt commit hôm qua", { thread: 900 }));
  const id = /lịch ([0-9a-f]{8})/.exec(sent().at(-1)!.payload.text)![1]!;
  await bot.handleUpdate(msg("/schedule", { thread: 900 }));
  expect(sent().at(-1)!.payload.text).toContain(`⏰ ${id} · 0 9 * * 1-5`);
  await bot.handleUpdate(msg(`/schedule off ${id}`, { thread: 900 }));
  expect(sent().at(-1)!.payload.text).toContain("Đã tắt");
  await bot.handleUpdate(msg("/schedule add * * * * * spam", { thread: 900 }));
  expect(sent().at(-1)!.payload.text).toContain("dày quá");
  await bot.handleUpdate(msg(`/schedule del ${id}`, { thread: 900 }));
  expect(await db.c.schedules.countDocuments()).toBe(0);
});

test("/dashboard: summary with buttons; pause/resume edit it in place", async () => {
  await bot.handleUpdate(msg("/link website Website", { thread: 900 }));
  await queue.setPaused(false);
  const p = (await projects.byTopic(GROUP, 900))!;
  await db.c.tasks.insertOne({ _id: "r00000000001", projectId: p._id, sessionId: "s", chatId: GROUP, threadId: 900, requestedBy: OWNER, prompt: "x", imageFileIds: [], status: "running", priority: 0, createdAt: new Date(), startedAt: new Date() });
  await bot.handleUpdate(msg("/dashboard"));
  const kb = sent().at(-1)!.payload.reply_markup.inline_keyboard;
  expect(kb[0].map((b: any) => b.callback_data)).toEqual(["dash:refresh", "dash:pause"]);
  expect(kb[1][0]).toMatchObject({ callback_data: "stop:r00000000001" });
  expect(kb[1][0].text).toContain("Dừng Website");
  await bot.handleUpdate(cbq("dash:pause"));
  expect(queue.paused).toBe(true);
  const edit = calls.filter((c) => c.method === "editMessageText").at(-1)!.payload;
  expect(edit.reply_markup.inline_keyboard[0][1].callback_data).toBe("dash:resume");
  expect(edit.text).toContain("Hàng đợi đang tạm dừng");
  await bot.handleUpdate(cbq("dash:resume"));
  expect(queue.paused).toBe(false);
  await queue.setPaused(true);
});

test("/sessions shows terminal sessions for the folder; /resume adopts one so the next turn resumes it", async () => {
  await bot.handleUpdate(msg("/link website Website", { thread: 900 }));
  const p = (await projects.byTopic(GROUP, 900))!;
  await projects.newSession(p._id, "từ bot");
  await bot.handleUpdate(msg("/sessions", { thread: 900 }));
  const t = sent().at(-1)!.payload.text as string;
  expect(t).toContain("💻 <code>cccccccc</code>");
  expect(t).toContain("Làm từ terminal");
  expect(t).toMatch(/<code>cd .* &amp;&amp; claude --resume [0-9a-f-]{36}<\/code>/);
  const out = sent().at(-1)!.payload;
  expect(out.parse_mode).toBe("HTML");
  const buttons = out.reply_markup.inline_keyboard.flat();
  expect(buttons).toHaveLength(1); // the active session gets no button
  expect(buttons[0].callback_data).toBe(`rs:${p._id}:cccccccc-0000-4000-8000-000000000001`);
  await bot.handleUpdate(cbq(buttons[0].callback_data, 901)); // other topic: refused
  expect((await projects.byId(p._id))!.activeSessionId).not.toBe("cccccccc-0000-4000-8000-000000000001");
  await bot.handleUpdate(cbq(buttons[0].callback_data, 900));
  expect(sent().at(-1)!.payload.text).toContain("Đã chuyển sang session <code>cccccccc</code> — Làm từ terminal");
  expect(sent().at(-1)!.payload.text).not.toContain("⚠️");
  const after = (await projects.byId(p._id))!;
  expect(after.activeSessionId).toBe("cccccccc-0000-4000-8000-000000000001");
  expect(await projects.ensureSession(after, "x")).toEqual({ sessionId: "cccccccc-0000-4000-8000-000000000001", isNew: false });
  await bot.handleUpdate(msg("/resume dddddddd", { thread: 900 }));
  expect(sent().at(-1)!.payload.text).toContain("Không tìm thấy session");
});

test("/prompt sets, shows and clears the project's instructions; the queue passes them to the agent", async () => {
  await bot.handleUpdate(msg("/create Website website") as any);
  const p = (await projects.byName("Website"))!;
  await bot.handleUpdate(msg("/prompt Luôn trả lời tiếng Việt", { thread: p.threadId }) as any);
  expect((await projects.byId(p._id))!.systemPrompt).toBe("Luôn trả lời tiếng Việt");
  expect(calls.at(-1)!.payload.text).toContain("/new");
  await bot.handleUpdate(msg("/prompt", { thread: p.threadId }) as any);
  expect(calls.at(-1)!.payload.text).toContain("Luôn trả lời tiếng Việt");
  await bot.handleUpdate(msg("/prompt " + "x".repeat(2001), { thread: p.threadId }) as any);
  expect((await projects.byId(p._id))!.systemPrompt).toBe("Luôn trả lời tiếng Việt");
  await bot.handleUpdate(msg("/prompt off", { thread: p.threadId }) as any);
  expect((await projects.byId(p._id))!.systemPrompt).toBeNull();
});

test("/delete asks first; confirm removes the project's data and topic, keeps files; wrong topic and running task are refused", async () => {
  await bot.handleUpdate(msg("/link website Website", { thread: 900 }));
  const p = (await projects.byName("Website"))!;
  await bot.handleUpdate(msg("/schedule add 0 9 * * * báo cáo", { thread: 900 }));
  await bot.handleUpdate(msg("làm gì đó", { thread: 900 })); // queued (queue paused)
  mkdirSync(join(root, ".data", "inbox", p._id), { recursive: true });
  await bot.handleUpdate(msg("/delete", { thread: 900 }));
  expect(calls.filter((x) => x.method === "sendMessage").at(-1)!.payload.reply_markup.inline_keyboard[0][0].callback_data).toBe(`cf:delete:${p._id}`);

  await bot.handleUpdate(cbq(`cf:delete:${p._id}`, 901)); // tapped from another topic
  expect(await projects.byId(p._id)).not.toBeNull();

  await db.c.tasks.updateOne({ projectId: p._id }, { $set: { status: "running", runningKey: p._id } });
  await bot.handleUpdate(cbq(`cf:delete:${p._id}`, 900));
  expect(await projects.byId(p._id)).not.toBeNull();
  await db.c.tasks.updateOne({ projectId: p._id }, { $set: { status: "queued" }, $unset: { runningKey: "" } });

  await bot.handleUpdate(cbq(`cf:delete:${p._id}`, 900));
  expect(await projects.byId(p._id)).toBeNull();
  for (const coll of [db.c.tasks, db.c.sessions, db.c.schedules] as any[]) expect(await coll.countDocuments({ projectId: p._id })).toBe(0);
  expect(calls.some((x) => x.method === "deleteForumTopic" && x.payload.message_thread_id === 900)).toBe(true);
  expect(() => readdirSync(join(root, ".data", "inbox", p._id))).toThrow();
  expect(readdirSync(root)).toContain("website"); // working directory untouched
  expect(await db.c.auditLogs.countDocuments({ action: "project.delete" })).toBe(1);
  await bot.handleUpdate(msg("/link website Website", { thread: 900 })); // name and topic are free again
  expect(await projects.byName("Website")).not.toBeNull();
});

test("/mode without args shows one button per mode; a tap switches at once, only from the project's topic", async () => {
  await bot.handleUpdate(msg("/link website Website", { thread: 900 }));
  const p = (await projects.byName("Website"))!;
  await bot.handleUpdate(msg("/mode", { thread: 900 }));
  const kb = calls.filter((x) => x.method === "sendMessage").at(-1)!.payload.reply_markup.inline_keyboard.flat();
  expect(kb.map((b: any) => b.callback_data)).toEqual([...["default", "acceptEdits", "plan", "auto"].map((m) => `cf:mode:${p._id}:${m}`), "cf:no"]);
  expect(kb[0].text).toBe("● default");
  await bot.handleUpdate(cbq(`cf:mode:${p._id}:auto`, 901)); // another topic
  expect((await projects.byId(p._id))!.permissionMode).toBe("default");
  await bot.handleUpdate(cbq(`cf:mode:${p._id}:bypassPermissions`, 900)); // never offered, refused anyway
  expect((await projects.byId(p._id))!.permissionMode).toBe("default");
  await bot.handleUpdate(cbq(`cf:mode:${p._id}:auto`, 900));
  expect((await projects.byId(p._id))!.permissionMode).toBe("auto");
});
