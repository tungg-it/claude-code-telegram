import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodeCwd, listClaudeSessions, transcriptTitle } from "../src/agents/claude/sessions.ts";

const L = (o: unknown) => JSON.stringify(o);

test("encodeCwd matches Claude Code's folder naming", () => {
  expect(encodeCwd("/Users/tungit/Works/product/agent-tele")).toBe("-Users-tungit-Works-product-agent-tele");
  expect(encodeCwd("/a/b.c d")).toBe("-a-b-c-d");
});

test("title: custom > ai (last wins) > first real prompt, skipping meta and command wrappers", () => {
  const meta = L({ type: "user", isMeta: true, message: { content: "<local-command-caveat>x</local-command-caveat>" } });
  const cmd = L({ type: "user", message: { content: "<command-name>/clear</command-name>" } });
  const real = L({ type: "user", message: { content: [{ type: "text", text: "Sửa  lỗi\nđăng nhập" }] } });
  expect(transcriptTitle([meta, cmd, real].join("\n"))).toBe("Sửa lỗi đăng nhập");
  const ai = (t: string) => L({ type: "ai-title", aiTitle: t, sessionId: "s" });
  expect(transcriptTitle([real, ai("Cũ"), ai('Mới "1"')].join("\n"))).toBe('Mới "1"');
  expect(transcriptTitle([real, ai("A"), L({ type: "custom-title", customTitle: "Tên tôi đặt" })].join("\n"))).toBe("Tên tôi đặt");
  // a tool result that merely mentions ai-title must not count
  expect(transcriptTitle([real, L({ type: "user", message: { content: [{ type: "tool_result", content: '{"type":"ai-title","aiTitle":"fake"}' }] } })].join("\n"))).toBe("Sửa lỗi đăng nhập");
});

test("listClaudeSessions: newest first, uuid files only, limit, missing dir = []", async () => {
  const root = mkdtempSync(join(tmpdir(), "agt-sess-"));
  const dir = join(root, encodeCwd("/w/app"));
  mkdirSync(dir);
  const ids = ["11111111-1111-1111-1111-111111111111", "22222222-2222-2222-2222-222222222222", "33333333-3333-3333-3333-333333333333"];
  ids.forEach((id, i) => {
    writeFileSync(join(dir, `${id}.jsonl`), L({ type: "user", message: { content: `prompt ${i}` } }) + "\n");
    utimesSync(join(dir, `${id}.jsonl`), 1000 + i, 1000 + i);
  });
  writeFileSync(join(dir, "notes.jsonl"), "x");
  const list = await listClaudeSessions("/w/app", 2, root);
  expect(list.map((s) => [s.id, s.title])).toEqual([[ids[2], "prompt 2"], [ids[1], "prompt 1"]]);
  expect(await listClaudeSessions("/nope", 10, root)).toEqual([]);
});
