import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { z } from "zod";

const csv = (s: string | undefined) =>
  (s ?? "")
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean);

const expandHome = (p: string) => (p.startsWith("~/") || p === "~" ? join(homedir(), p.slice(1)) : p);

// Modes we allow from Telegram. bypassPermissions / dontAsk are deliberately excluded.
export const PERMISSION_MODES = ["default", "acceptEdits", "plan", "auto"] as const;
export type PermissionMode = (typeof PERMISSION_MODES)[number];

// Values accepted by `claude --effort` (verified with `claude --help`, Claude Code 2.1.353).
export const EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;
export type EffortLevel = (typeof EFFORT_LEVELS)[number];

const schema = z.object({
  TELEGRAM_BOT_TOKEN: z.string().min(20, "TELEGRAM_BOT_TOKEN is required"),
  ALLOWED_USER_IDS: z.string().transform(csv).pipe(z.array(z.string().regex(/^\d+$/)).min(1, "ALLOWED_USER_IDS must list at least one user")),
  ALLOWED_CHAT_IDS: z.string().transform(csv).pipe(z.array(z.string().regex(/^-?\d+$/)).min(1, "ALLOWED_CHAT_IDS must list at least one group")),
  MONGODB_URI: z.string().default("mongodb://127.0.0.1:27017"),
  MONGODB_DB: z.string().default("agent_tele"),
  WORKSPACE_ROOTS: z
    .string()
    .default("~/Projects")
    .transform((s) => csv(s).map((p) => resolve(expandHome(p))))
    .pipe(z.array(z.string()).min(1)),
  DATA_DIR: z.string().default("~/.agent-tele").transform((p) => resolve(expandHome(p))),
  CLAUDE_BIN: z.string().default("claude").transform(expandHome),
  // Plugins switched off for bot-driven runs only (e.g. a Telegram channel plugin that would
  // otherwise start, fail without a token, and confuse Claude). Format: name@marketplace.
  CLAUDE_DISABLED_PLUGINS: z.string().default("").transform(csv),
  DEFAULT_MODEL: z.string().default("sonnet"),
  DEFAULT_EFFORT: z.enum(EFFORT_LEVELS).optional(), // unset = Claude Code's own default
  DEFAULT_PERMISSION_MODE: z.enum(PERMISSION_MODES).default("auto"),
  MAX_CONCURRENT_TASKS: z.coerce.number().int().min(1).max(10).default(2),
  TASK_TIMEOUT_MIN: z.coerce.number().min(1).default(60),
  APPROVAL_TTL_MIN: z.coerce.number().min(1).max(60).default(10),
  // Command chatter (your /command + the bot's reply) is deleted after this many seconds.
  // Task cards, Claude's answers and approval prompts are never auto-deleted. 0 = keep everything.
  COMMAND_REPLY_TTL_SEC: z.coerce.number().int().min(0).default(60),
  // Where the LaunchAgent writes our stdout (scripts/agentctl.sh); read by /logs.
  LOG_FILE: z.string().default("~/Library/Logs/agent-tele/agent-tele.log").transform((p) => resolve(expandHome(p))),
  LOG_LEVEL: z.enum(["trace", "debug", "info", "warn", "error"]).default("info"),
});

export type Config = z.infer<typeof schema>;

/** Our own env keys (token, DB URI, ...). Never forwarded to child agent processes. */
export const CONFIG_KEYS: readonly string[] = Object.keys(schema.shape);

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const r = schema.safeParse(env);
  if (!r.success) {
    const msg = r.error.issues.map((i) => `  - ${i.path.join(".")}: ${i.message}`).join("\n");
    throw new Error(`Invalid configuration:\n${msg}`);
  }
  return r.data;
}
