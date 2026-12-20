import { expect, test } from "bun:test";
import { parseStreamLine, summarizeTool } from "../src/agents/claude/streamParser.ts";

// Shapes captured from `claude -p --output-format stream-json --verbose` (Claude Code 2.1.353).
const L = (o: unknown) => JSON.stringify(o);

test("init, tool_use, tool_result, text, result", () => {
  expect(parseStreamLine(L({ type: "system", subtype: "init", session_id: "s1", model: "claude-haiku-5-5" }))).toEqual([{ type: "init", sessionId: "s1", model: "claude-haiku-5-5" }]);
  expect(
    parseStreamLine(L({ type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "touch hello.txt", description: "Create file" } }] } })),
  ).toEqual([{ type: "tool_use", id: "t1", name: "Bash", summary: "Bash: Create file" }]);
  expect(parseStreamLine(L({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", is_error: true, content: "denied" }] } }))).toEqual([
    { type: "tool_result", id: "t1", isError: true },
  ]);
  expect(parseStreamLine(L({ type: "assistant", message: { content: [{ type: "thinking", thinking: "" }, { type: "text", text: "Done." }] } }))).toEqual([{ type: "text", text: "Done." }]);
  const [r] = parseStreamLine(L({ type: "result", subtype: "success", is_error: false, result: "Done.", session_id: "s1", num_turns: 2, duration_ms: 2427 }));
  expect(r).toEqual({ type: "result", ok: true, text: "Done.", sessionId: "s1", numTurns: 2, durationMs: 2427, usageLimited: false });
});

test("ignores hooks, thinking tokens, garbage and subagent traffic", () => {
  expect(parseStreamLine(L({ type: "system", subtype: "hook_started" }))).toEqual([]);
  expect(parseStreamLine(L({ type: "system", subtype: "thinking_tokens" }))).toEqual([]);
  expect(parseStreamLine("not json")).toEqual([]);
  expect(parseStreamLine(L({ type: "assistant", parent_tool_use_id: "x", message: { content: [{ type: "text", text: "sub" }] } }))).toEqual([]);
});

test("usage limit detection from rate_limit_event or result text", () => {
  const [rl] = parseStreamLine(L({ type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: 1797769200, rateLimitType: "five_hour", unifiedWindows: { five_hour: { utilization: 1 } } } }));
  expect(rl).toMatchObject({ type: "rate_limit", info: { status: "rejected", resetsAt: 1797769200 } });
  const err = L({ type: "result", subtype: "error_during_execution", is_error: true, result: "boom", session_id: "s" });
  expect(parseStreamLine(err, (rl as any).info)[0]).toMatchObject({ ok: false, usageLimited: true });
  expect(parseStreamLine(err)[0]).toMatchObject({ ok: false, usageLimited: false });
  expect(parseStreamLine(L({ type: "result", subtype: "success", is_error: true, result: "Claude usage limit reached", session_id: "s" }))[0]).toMatchObject({ usageLimited: true });
});

test("summarizeTool truncates and picks the meaningful field", () => {
  expect(summarizeTool("Read", { file_path: "/a/b.ts" })).toBe("Read: /a/b.ts");
  expect(summarizeTool("Grep", { pattern: "x".repeat(200) }).length).toBeLessThanOrEqual(86);
  expect(summarizeTool("TodoWrite", {})).toBe("TodoWrite");
});

test("partial messages: message_start resets, text deltas stream, other stream events ignored", () => {
  const se = (event: unknown) => JSON.stringify({ type: "stream_event", event, parent_tool_use_id: null, session_id: "s" });
  expect(parseStreamLine(se({ type: "message_start", message: {} }))).toEqual([{ type: "partial", text: "", reset: true }]);
  expect(parseStreamLine(se({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Xin " } }))).toEqual([{ type: "partial", text: "Xin " }]);
  expect(parseStreamLine(se({ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: "{" } }))).toEqual([]);
  expect(parseStreamLine(JSON.stringify({ type: "stream_event", event: { type: "message_start" }, parent_tool_use_id: "sub" }))).toEqual([]);
});

test("Write tool_use carries the written path; other tools do not", () => {
  const msg = (name: string, input: unknown) => JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "t", name, input }] }, parent_tool_use_id: null });
  expect(parseStreamLine(msg("Write", { file_path: "/p/out.csv", content: "a" }))[0]).toMatchObject({ type: "tool_use", writes: "/p/out.csv" });
  expect(parseStreamLine(msg("Edit", { file_path: "/p/a.ts" }))[0]).not.toHaveProperty("writes");
});
