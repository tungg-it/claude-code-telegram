import { afterAll, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildClaudeArgs, ClaudeProvider, PERMISSION_TOOL } from "../src/agents/claude/claudeProvider.ts";
import type { AgentEvent, AgentRunInput } from "../src/agents/types.ts";

const dir = mkdtempSync(join(tmpdir(), "agt-cp-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

// Fake `claude`: records argv + stdin + mcp file mode, then prints stream-json lines.
const fake = join(dir, "claude");
writeFileSync(
  fake,
  `#!/bin/bash
printf '%s\\n' "$@" > "${dir}/argv.txt"
env > "${dir}/env.txt"
cfg=""; prev=""; for a in "$@"; do [ "$prev" = "--mcp-config" ] && cfg="$a"; prev="$a"; done
stat -f '%Lp' "$cfg" > "${dir}/mode.txt"
cat > "${dir}/stdin.txt"
if [ "$FAKE_MODE" = "hang" ]; then trap 'exit 130' INT; while true; do sleep 0.05; done; fi
if [ "$FAKE_MODE" = "crash" ]; then echo "boom" >&2; exit 3; fi
echo '{"type":"system","subtype":"init","session_id":"S","model":"m"}'
echo '{"type":"assistant","message":{"content":[{"type":"tool_use","id":"t1","name":"Read","input":{"file_path":"a.ts"}}]}}'
echo '{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"t1","is_error":false}]}}'
printf '%s' '{"type":"result","subtype":"success","is_error":false,"result":"hi","session_id":"S","num_turns":1,"duration_ms":5}'
`,
);
chmodSync(fake, 0o755);

const input = (over: Partial<AgentRunInput> = {}): AgentRunInput => ({
  taskId: "task" + Math.random().toString(16).slice(2, 8), sessionId: "11111111-1111-1111-1111-111111111111", isNewSession: true,
  cwd: dir, prompt: "hello", images: [{ mediaType: "image/png", base64: "AA==" }], model: "sonnet", permissionMode: "default", ...over,
});
const provider = new ClaudeProvider({ claudeBin: fake, runDir: join(dir, "run"), bridgeUrl: "http://127.0.0.1:1", bridgeToken: "tok", approvalTimeoutMs: 1000 });

async function collect(run: { events: AsyncIterable<AgentEvent> }) {
  const out: AgentEvent[] = [];
  for await (const e of run.events) out.push(e);
  return out;
}

test("args: structured protocol, permission relay, never skips permissions", () => {
  const a = buildClaudeArgs(input(), "/x.json");
  expect(a).toContain("stream-json");
  expect(a.join(" ")).toContain(`--permission-prompt-tool ${PERMISSION_TOOL}`);
  expect(a.join(" ")).toContain("--session-id 11111111");
  expect(buildClaudeArgs(input({ isNewSession: false }), "/x.json").join(" ")).toContain("--resume 11111111");
  expect(a.some((x) => x.includes("dangerously") || x === "bypassPermissions")).toBe(false);
  expect(a).not.toContain("--settings");
  expect(a).not.toContain("--effort");
  expect(buildClaudeArgs(input({ model: "opus", effort: "high" }), "/x.json").join(" ")).toContain("--model opus --effort high");
  expect(a).toContain("--exclude-dynamic-system-prompt-sections");
  const sys = (x: string[]) => x[x.indexOf("--append-system-prompt") + 1]!;
  expect(sys(buildClaudeArgs(input({ systemPrompt: "Luôn trả lời tiếng Việt" }), "/x.json"))).toEndWith("\n\nLuôn trả lời tiếng Việt");
  expect(sys(a)).not.toContain("\n\n"); // no project prompt => the shared default only
  const s = buildClaudeArgs(input(), "/x.json", ["telegram@synced"]);
  expect(JSON.parse(s[s.indexOf("--settings") + 1]!)).toEqual({ enabledPlugins: { "telegram@synced": false } });
});

test("runs a turn: secrets are not forwarded to claude; parses events, sends image + text, private mcp config is cleaned up", async () => {
  process.env.FAKE_MODE = "";
  process.env.TELEGRAM_BOT_TOKEN = "123456:" + "S".repeat(35);
  process.env.MONGODB_URI = "mongodb+srv://u:p@h/";
  const run = provider.run(input());
  const evs = await collect(run);
  expect(evs.map((e) => e.type)).toEqual(["init", "tool_use", "tool_result", "result"]);
  expect(evs.at(-1)).toMatchObject({ ok: true, text: "hi" }); // last line had no trailing newline
  expect((await run.exited).code).toBe(0);
  expect(readFileSync(join(dir, "mode.txt"), "utf8").trim()).toBe("600");
  const sent = JSON.parse(readFileSync(join(dir, "stdin.txt"), "utf8"));
  expect(sent.message.content.map((c: any) => c.type)).toEqual(["image", "text"]);
  expect(readFileSync(join(dir, "argv.txt"), "utf8")).not.toContain("tok"); // token not in argv
  expect(readdirSync(join(dir, "run"))).toEqual([]);
  const env = readFileSync(join(dir, "env.txt"), "utf8");
  expect(env).not.toContain("TELEGRAM_BOT_TOKEN=");
  expect(env).not.toContain("MONGODB_URI=");
  expect(env).toContain("MCP_TOOL_TIMEOUT=");
  expect(statSync(join(dir, "run")).mode & 0o777).toBe(0o700);
});

test("crash: no result, exit code and stderr surface", async () => {
  process.env.FAKE_MODE = "crash";
  const run = provider.run(input());
  expect(await collect(run)).toEqual([]);
  expect(await run.exited).toEqual({ code: 3, stderr: "boom\n" });
});

test("interrupt stops a hung process", async () => {
  process.env.FAKE_MODE = "hang";
  const run = provider.run(input());
  await Bun.sleep(150);
  run.interrupt();
  await collect(run);
  expect((await run.exited).code).not.toBe(0);
  expect(existsSync(join(dir, "run"))).toBe(true);
});

test("parseClaudeModels maps the CLI's initialize response", async () => {
  const { parseClaudeModels } = await import("../src/agents/claude/claudeProvider.ts");
  // Trimmed from Claude Code 2.1.353 `initialize` control_response.models
  const models = parseClaudeModels([
    { value: "default", displayName: "Default (recommended)", supportsEffort: true, supportedEffortLevels: ["low"] },
    { value: "opus", displayName: "Opus 5.5", description: "For complex work", supportsEffort: true, supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"] },
    { value: "claude-haiku-4-5-20251001", displayName: "Haiku 4.5", description: "Fast", overflow: true, supportsThinkingOff: true },
    { bogus: true },
  ]);
  expect(models).toEqual([
    { id: "opus", displayName: "Opus 5.5", description: "For complex work", efforts: ["low", "medium", "high", "xhigh", "max"], more: false },
    { id: "claude-haiku-4-5-20251001", displayName: "Haiku 4.5", description: "Fast", efforts: [], more: true },
  ]);
  expect(parseClaudeModels(undefined)).toEqual([]);
});

test("parseClaudeSkills keeps installed skills, drops built-in commands", async () => {
  const { parseClaudeSkills } = await import("../src/agents/claude/claudeProvider.ts");
  // Shapes from Claude Code 2.1.353 `initialize` control_response.commands
  const skills = parseClaudeSkills([
    { name: "tdd", description: "Test-driven development. (user)", source: "user", descriptionEnding: " (user)" },
    { name: "superpowers:brainstorming", description: "(superpowers) Use before creative work" },
    { name: "docx", description: "Word documents", source: "synced" },
    { name: "compact", description: "Clear conversation history but keep a summary" },
    { bogus: 1 },
  ]);
  expect(skills).toEqual([
    { name: "tdd", description: "Test-driven development.", source: "user" },
    { name: "superpowers:brainstorming", description: "Use before creative work", source: "plugin superpowers" },
    { name: "docx", description: "Word documents", source: "synced" },
  ]);
  expect(parseClaudeSkills(null)).toEqual([]);
});
