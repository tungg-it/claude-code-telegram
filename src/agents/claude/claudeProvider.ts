import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CONFIG_KEYS } from "../../config.ts";
import { homedir } from "node:os";
import type { AgentEvent, AgentProvider, AgentRun, AgentRunInput, ModelInfo, RateLimitInfo, SkillInfo } from "../types.ts";
import { listClaudeSessions } from "./sessions.ts";
import { parseStreamLine } from "./streamParser.ts";

// Marker that lets crash recovery recognise our own claude processes (see sessions/orphans.ts).
export const PERMISSION_TOOL = "mcp__agenttele__approve";
const PERMISSION_SCRIPT = join(import.meta.dir, "permissionMcp.ts");

const SYSTEM_APPEND =
  "The user is talking to you through a Telegram topic on a phone. Keep replies concise and " +
  "scannable; Markdown and fenced code blocks are rendered. Permission prompts are relayed to the " +
  "user as buttons; never ask them to approve something by typing.";

export interface ClaudeProviderOptions {
  claudeBin: string;
  runDir: string; // private dir (0700) for per-task MCP config files
  bridgeUrl: string;
  bridgeToken: string;
  approvalTimeoutMs: number;
  disabledPlugins?: string[];
}

/**
 * Child env without our secrets. Besides leaking the bot token / DB password to anything
 * Claude runs, a forwarded TELEGRAM_BOT_TOKEN made the user's Telegram channel plugin start
 * polling our bot from inside claude => 409 Conflict that killed the daemon.
 */
export function childEnv(extra: Record<string, string>): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env, ...extra };
  for (const k of CONFIG_KEYS) if (k !== "LOG_LEVEL") delete env[k];
  return env;
}

export function buildClaudeArgs(input: AgentRunInput, mcpConfigPath: string, disabledPlugins: string[] = []): string[] {
  const settings = disabledPlugins.length ? ["--settings", JSON.stringify({ enabledPlugins: Object.fromEntries(disabledPlugins.map((p) => [p, false])) })] : [];
  return [
    ...settings,
    "-p",
    "--input-format", "stream-json",
    "--output-format", "stream-json",
    "--verbose",
    "--include-partial-messages",
    "--model", input.model,
    ...(input.effort ? ["--effort", input.effort] : []),
    "--permission-mode", input.permissionMode,
    ...(input.addDirs ?? []).flatMap((d) => ["--add-dir", d]),
    "--mcp-config", mcpConfigPath,
    "--permission-prompt-tool", PERMISSION_TOOL,
    // Claude Code snapshots the system prompt per conversation and reuses it on --resume, so this
    // stays byte-identical (prompt-cache hits) and a changed project prompt only applies to new sessions.
    "--append-system-prompt", input.systemPrompt ? `${SYSTEM_APPEND}\n\n${input.systemPrompt}` : SYSTEM_APPEND,
    // cwd/git status move to the first user message: the system prefix is then shared by all projects' caches.
    "--exclude-dynamic-system-prompt-sections",
    ...(input.isNewSession ? ["--session-id", input.sessionId] : ["--resume", input.sessionId]),
  ];
}

export function buildUserMessage(input: AgentRunInput): string {
  const content: unknown[] = input.images.map((im) => ({
    type: "image",
    source: { type: "base64", media_type: im.mediaType, data: im.base64 },
  }));
  content.push({ type: "text", text: input.prompt });
  return JSON.stringify({ type: "user", message: { role: "user", content } }) + "\n";
}

async function* lines(stream: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const dec = new TextDecoder();
  let buf = "";
  for await (const chunk of stream) {
    buf += dec.decode(chunk, { stream: true });
    let nl: number;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line) yield line;
    }
  }
  if (buf.trim()) yield buf.trim();
}

/** Map the `models` array of Claude Code's `initialize` control response. Pure. */
export function parseClaudeModels(models: unknown): ModelInfo[] {
  if (!Array.isArray(models)) return [];
  return models
    .filter((m) => m && typeof m.value === "string" && m.value !== "default")
    .map((m) => ({
      id: m.value,
      displayName: String(m.displayName ?? m.value),
      description: String(m.description ?? ""),
      efforts: m.supportsEffort && Array.isArray(m.supportedEffortLevels) ? m.supportedEffortLevels.map(String) : [],
      more: m.overflow === true,
    }));
}

/**
 * Keep the installed skills from the `commands` array of the `initialize` response. Built-in CLI
 * commands (clear, model, ...) carry no `source` and no `plugin:` prefix, so they are dropped. Pure.
 */
export function parseClaudeSkills(commands: unknown): SkillInfo[] {
  if (!Array.isArray(commands)) return [];
  return commands
    .filter((c) => c && typeof c.name === "string" && (typeof c.source === "string" || c.name.includes(":")))
    .map((c) => {
      const ending = typeof c.descriptionEnding === "string" ? c.descriptionEnding : "";
      let description = String(c.description ?? "");
      if (ending && description.endsWith(ending)) description = description.slice(0, -ending.length);
      const plugin = c.name.includes(":") ? c.name.split(":")[0] : null;
      if (plugin && description.startsWith(`(${plugin}) `)) description = description.slice(plugin.length + 3);
      return { name: c.name, description: description.trim(), source: plugin ? `plugin ${plugin}` : String(c.source) };
    });
}

const INIT_CACHE_MS = 10 * 60_000;

export class ClaudeProvider implements AgentProvider {
  readonly name = "claude";
  readonly displayName = "Claude Code";
  private initCache = new Map<string, { at: number; res: any }>();
  constructor(private o: ClaudeProviderOptions) {
    mkdirSync(o.runDir, { recursive: true, mode: 0o700 });
  }

  /**
   * Ask the CLI for its catalog via the stream-json `initialize` control request — the same call
   * the Agent SDK's supportedModels()/supportedCommands() make. No model turn is sent, so it costs
   * no usage. Cached per cwd (project skills depend on it).
   */
  private async initialize(cwd: string): Promise<any> {
    const hit = this.initCache.get(cwd);
    if (hit && Date.now() - hit.at < INIT_CACHE_MS) return hit.res;
    const settings = this.o.disabledPlugins?.length ? ["--settings", JSON.stringify({ enabledPlugins: Object.fromEntries(this.o.disabledPlugins.map((p) => [p, false])) })] : [];
    const proc = Bun.spawn([this.o.claudeBin, "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", ...settings], {
      cwd,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "ignore",
      env: childEnv({}),
    });
    const timer = setTimeout(() => proc.kill(), 30_000);
    try {
      proc.stdin.write(JSON.stringify({ type: "control_request", request_id: "init", request: { subtype: "initialize" } }) + "\n");
      proc.stdin.flush();
      for await (const line of lines(proc.stdout)) {
        let o: any;
        try {
          o = JSON.parse(line);
        } catch {
          continue;
        }
        if (o.type !== "control_response") continue;
        const res = o.response?.response ?? o.response ?? {};
        this.initCache.set(cwd, { at: Date.now(), res });
        return res;
      }
      return {};
    } finally {
      clearTimeout(timer);
      proc.kill();
    }
  }

  async listModels(): Promise<ModelInfo[]> {
    return parseClaudeModels((await this.initialize(homedir())).models);
  }

  listSessions(cwd: string) {
    return listClaudeSessions(cwd);
  }

  async listSkills(cwd: string): Promise<SkillInfo[]> {
    return parseClaudeSkills((await this.initialize(cwd)).commands);
  }

  run(input: AgentRunInput): AgentRun {
    // Token lives in a 0600 file, not argv, so it never shows up in `ps`.
    const mcpPath = join(this.o.runDir, `${input.taskId}.mcp.json`);
    writeFileSync(
      mcpPath,
      JSON.stringify({
        mcpServers: {
          agenttele: {
            command: process.execPath,
            args: [PERMISSION_SCRIPT],
            env: { AGENT_TELE_BRIDGE_URL: this.o.bridgeUrl, AGENT_TELE_BRIDGE_TOKEN: this.o.bridgeToken, AGENT_TELE_TASK_ID: input.taskId },
          },
        },
      }),
      { mode: 0o600 },
    );
    chmodSync(mcpPath, 0o600);

    const proc = Bun.spawn([this.o.claudeBin, ...buildClaudeArgs(input, mcpPath, this.o.disabledPlugins)], {
      cwd: input.cwd,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      env: childEnv({ MCP_TOOL_TIMEOUT: String(this.o.approvalTimeoutMs + 60_000) }),
    });
    proc.stdin.write(buildUserMessage(input));
    proc.stdin.end();

    const stderrP = new Response(proc.stderr).text().catch(() => "");
    const exited = proc.exited.then(async (code) => {
      rmSync(mcpPath, { force: true });
      return { code, stderr: (await stderrP).slice(-2000) };
    });

    let killTimer: ReturnType<typeof setTimeout> | undefined;
    async function* events(): AsyncGenerator<AgentEvent> {
      let rl: RateLimitInfo | undefined;
      try {
        for await (const line of lines(proc.stdout)) {
          for (const ev of parseStreamLine(line, rl)) {
            if (ev.type === "rate_limit") rl = ev.info;
            yield ev;
          }
        }
      } finally {
        clearTimeout(killTimer);
      }
    }

    return {
      pid: proc.pid,
      events: events(),
      exited,
      interrupt: () => {
        if (proc.exitCode !== null) return;
        proc.kill("SIGINT");
        killTimer = setTimeout(() => proc.exitCode === null && proc.kill("SIGKILL"), 5_000);
      },
    };
  }
}
