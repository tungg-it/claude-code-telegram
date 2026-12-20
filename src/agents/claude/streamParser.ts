import type { AgentEvent, RateLimitInfo } from "../types.ts";

// Maps Claude Code `--output-format stream-json --verbose` lines to AgentEvents.
// Unknown line types (hooks, thinking_tokens, ui_status, ...) are ignored on purpose.

const USAGE_LIMIT_RE = /usage limit|limit reached|rate.?limit|out of (extra )?usage/i;

const cut = (s: string, n = 80) => (s.length > n ? s.slice(0, n - 1) + "…" : s);

export function summarizeTool(name: string, input: Record<string, unknown> | undefined): string {
  const i = input ?? {};
  const pick = (k: string) => (typeof i[k] === "string" ? (i[k] as string) : "");
  const s =
    pick("description") && name === "Bash"
      ? pick("description")
      : pick("command") || pick("file_path") || pick("pattern") || pick("url") || pick("query") || pick("description") || pick("prompt");
  return s ? `${name}: ${cut(s.replace(/\s+/g, " "))}` : name;
}

export function parseStreamLine(line: string, lastRateLimit?: RateLimitInfo): AgentEvent[] {
  let o: any;
  try {
    o = JSON.parse(line);
  } catch {
    return [];
  }
  if (!o || typeof o !== "object") return [];

  if (o.type === "system" && o.subtype === "init") {
    return [{ type: "init", sessionId: String(o.session_id ?? ""), model: String(o.model ?? "") }];
  }
  if (o.type === "rate_limit_event" && o.rate_limit_info) {
    const r = o.rate_limit_info;
    return [
      {
        type: "rate_limit",
        info: { status: String(r.status ?? ""), resetsAt: r.resetsAt, rateLimitType: r.rateLimitType, windows: r.unifiedWindows },
      },
    ];
  }
  // Subagent traffic carries parent_tool_use_id; only top-level turns drive the UI.
  if (o.parent_tool_use_id) return [];
  // --include-partial-messages: raw API stream events wrapped as {type:"stream_event", event}.
  if (o.type === "stream_event") {
    const e = o.event;
    if (e?.type === "message_start") return [{ type: "partial", text: "", reset: true }];
    if (e?.type === "content_block_delta" && e.delta?.type === "text_delta" && typeof e.delta.text === "string") return [{ type: "partial", text: e.delta.text }];
    return [];
  }
  if (o.type === "assistant" && Array.isArray(o.message?.content)) {
    const out: AgentEvent[] = [];
    for (const b of o.message.content) {
      if (b?.type === "text" && typeof b.text === "string" && b.text.trim()) out.push({ type: "text", text: b.text });
      if (b?.type === "tool_use") {
        const writes = b.name === "Write" && typeof b.input?.file_path === "string" ? { writes: b.input.file_path as string } : {};
        out.push({ type: "tool_use", id: String(b.id), name: String(b.name), summary: summarizeTool(String(b.name), b.input), ...writes });
      }
    }
    return out;
  }
  if (o.type === "user" && Array.isArray(o.message?.content)) {
    return o.message.content
      .filter((b: any) => b?.type === "tool_result")
      .map((b: any) => ({ type: "tool_result", id: String(b.tool_use_id), isError: b.is_error === true }) as AgentEvent);
  }
  if (o.type === "result") {
    const text = typeof o.result === "string" ? o.result : Array.isArray(o.errors) ? o.errors.join("\n") : "";
    const ok = o.subtype === "success" && o.is_error !== true;
    return [
      {
        type: "result",
        ok,
        text,
        sessionId: String(o.session_id ?? ""),
        numTurns: Number(o.num_turns ?? 0),
        durationMs: Number(o.duration_ms ?? 0),
        usageLimited: !ok && (lastRateLimit?.status === "rejected" || USAGE_LIMIT_RE.test(text)),
      },
    ];
  }
  return [];
}
