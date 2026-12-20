import { readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { SessionInfo } from "../types.ts";

// Claude Code keeps every session (CLI or `claude -p`) as ~/.claude/projects/<encoded cwd>/<uuid>.jsonl.
// Reading that directory is what lets the bot see sessions started in the terminal, and vice versa.

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Claude Code's directory name for a cwd: every non-alphanumeric char becomes "-". */
export const encodeCwd = (cwd: string) => cwd.replace(/[^A-Za-z0-9]/g, "-");

const lastMatch = (text: string, re: RegExp) => {
  let v: string | undefined;
  for (const m of text.matchAll(re)) v = m[1];
  if (v === undefined) return "";
  try {
    return JSON.parse(`"${v}"`) as string;
  } catch {
    return "";
  }
};

/** Title like the CLI's /resume list: custom title, else AI title, else the first real prompt. Pure. */
export function transcriptTitle(text: string): string {
  const custom = lastMatch(text, /^\{"type":"custom-title","customTitle":"((?:[^"\\]|\\.)*)"/gm);
  if (custom) return custom;
  const ai = lastMatch(text, /^\{"type":"ai-title","aiTitle":"((?:[^"\\]|\\.)*)"/gm);
  if (ai) return ai;
  for (const line of text.split("\n", 400)) {
    if (!line.includes('"type":"user"')) continue;
    try {
      const o = JSON.parse(line);
      if (o.type !== "user" || o.isMeta) continue;
      const c = o.message?.content;
      const t = typeof c === "string" ? c : Array.isArray(c) ? (c.find((b: { type?: string }) => b?.type === "text")?.text ?? "") : "";
      const clean = t.replace(/<[^>]+>[\s\S]*?<\/[^>]+>/g, "").trim(); // drop <command-name>…, <pasted_content>…
      if (clean) return clean.replace(/\s+/g, " ").slice(0, 80);
    } catch {
      /* partial line */
    }
  }
  return "";
}

/** Most recent sessions for a cwd, newest first. Only the newest `limit` transcripts are read. */
export async function listClaudeSessions(cwd: string, limit = 10, root = join(homedir(), ".claude", "projects")): Promise<SessionInfo[]> {
  const dir = join(root, encodeCwd(cwd));
  let files: Array<{ id: string; path: string; mtime: Date }>;
  try {
    files = readdirSync(dir)
      .filter((f) => f.endsWith(".jsonl") && UUID_RE.test(f.slice(0, -6)))
      .map((f) => ({ id: f.slice(0, -6), path: join(dir, f), mtime: statSync(join(dir, f)).mtime }));
  } catch {
    return [];
  }
  files.sort((a, b) => b.mtime.getTime() - a.mtime.getTime());
  return Promise.all(files.slice(0, limit).map(async (f) => ({ id: f.id, title: transcriptTitle(await Bun.file(f.path).text()), lastActivityAt: f.mtime })));
}
