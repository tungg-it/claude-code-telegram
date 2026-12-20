import { expect, test } from "bun:test";
import { formatDuration, renderCard } from "../src/bot/render.ts";
import { loadConfig } from "../src/config.ts";

const env = { TELEGRAM_BOT_TOKEN: "123456:" + "A".repeat(35), ALLOWED_USER_IDS: "1", ALLOWED_CHAT_IDS: "-1001" };

test("config refuses to start without allowlists", () => {
  expect(() => loadConfig({ ...env, ALLOWED_USER_IDS: "" })).toThrow(/ALLOWED_USER_IDS/);
  expect(() => loadConfig({ ...env, ALLOWED_CHAT_IDS: undefined })).toThrow();
  expect(() => loadConfig({ ...env, TELEGRAM_BOT_TOKEN: "" })).toThrow();
});

test("config never accepts bypassPermissions as default mode", () => {
  expect(() => loadConfig({ ...env, DEFAULT_PERMISSION_MODE: "bypassPermissions" })).toThrow();
  const c = loadConfig(env);
  expect(c.DEFAULT_PERMISSION_MODE).toBe("auto");
  expect(c.MAX_CONCURRENT_TASKS).toBe(2);
});

test("status card shows only real steps", () => {
  expect(formatDuration(135_000)).toBe("02:15");
  expect(formatDuration(3_725_000)).toBe("1:02:05");
  const card = renderCard({
    projectName: "Backend", model: "Claude Sonnet", cwd: "~/Projects/backend", phase: "running", elapsedMs: 135_000,
    steps: [{ id: "1", summary: "Read: src/a.ts", state: "done" }, { id: "2", summary: "Bash: bun test", state: "running" }],
  });
  expect(card).toBe("🟢 Backend\n🤖 Claude Sonnet\n📂 ~/Projects/backend\n⏱ Running 02:15\n\n✅ Read: src/a.ts\n🔄 Bash: bun test");
  const many = renderCard({ projectName: "X", model: "m", cwd: "/", phase: "completed", elapsedMs: 0, steps: Array.from({ length: 13 }, (_, i) => ({ id: String(i), summary: `s${i}`, state: "done" as const })) });
  expect(many).toContain("… 3 bước trước");
  expect(many).not.toContain("✅ s2\n");
});

test("card shows the live preview tail, capped", () => {
  const base = { projectName: "P", model: "m", cwd: "~", phase: "running" as const, elapsedMs: 0, steps: [] };
  expect(renderCard({ ...base, preview: "đang viết" })).toContain("✍️ đang viết");
  const long = renderCard({ ...base, preview: "a".repeat(2000) + "END" });
  expect(long).toContain("✍️ …");
  expect(long.endsWith("END")).toBe(true);
  expect(long.length).toBeLessThan(700);
  expect(renderCard({ ...base, preview: "  " })).not.toContain("✍️");
});
