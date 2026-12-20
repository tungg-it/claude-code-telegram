import pino from "pino";

// Bot tokens look like 123456:AA...; scrub them from any string that reaches the log.
const TOKEN_RE = /\d{6,}:[A-Za-z0-9_-]{30,}/g;

export const logger = pino({
  level: process.env.LOG_LEVEL ?? "info",
  redact: {
    paths: ["token", "*.token", "botToken", "*.botToken", "headers.authorization", "*.headers.authorization", "secret", "*.secret"],
    censor: "[redacted]",
  },
  hooks: {
    logMethod(args, method) {
      method.apply(
        this,
        args.map((a) => (typeof a === "string" ? a.replace(TOKEN_RE, "[bot-token]") : a)) as Parameters<typeof method>,
      );
    },
  },
  formatters: { level: (label) => ({ level: label }) },
});

// Credentials inside connection strings (mongodb+srv://user:pass@host).
const URI_CRED_RE = /\/\/[^/\s:@]+:[^@\s]+@/g;

export const scrub = (s: string) => s.replace(TOKEN_RE, "[bot-token]").replace(URI_CRED_RE, "//***@");

const LEVELS: Record<number, string> = { 10: "TRACE", 20: "DEBUG", 30: "INFO", 40: "WARN", 50: "ERROR", 60: "FATAL" };

/** Last `n` pino lines at or above `minLevel`, as short human lines, secrets scrubbed. Pure. */
export function formatLogTail(raw: string, n: number, minLevel = 0): string[] {
  const out: string[] = [];
  for (const line of raw.split("\n").reverse()) {
    if (out.length >= n) break;
    if (!line.trim()) continue;
    let o: Record<string, unknown>;
    try {
      o = JSON.parse(line);
    } catch {
      if (!minLevel) out.push(scrub(line).slice(0, 500)); // non-JSON output (stack traces, bun)
      continue;
    }
    const lvl = typeof o.level === "number" ? o.level : Number(Object.entries(LEVELS).find(([, v]) => v === String(o.level).toUpperCase())?.[0] ?? 30);
    if (lvl < minLevel) continue;
    const { level: _l, time, pid: _p, hostname: _h, msg, ...rest } = o;
    const t = typeof time === "number" ? new Date(time).toTimeString().slice(0, 8) : "";
    const extra = Object.keys(rest).length ? " " + JSON.stringify(rest) : "";
    out.push(scrub(`${t} ${LEVELS[lvl] ?? lvl} ${String(msg ?? "")}${extra}`).slice(0, 500));
  }
  return out.reverse();
}
