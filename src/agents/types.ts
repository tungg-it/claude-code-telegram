// Provider-neutral contract. One `run` = one turn in a persistent, resumable session.
// Claude Code keeps the conversation on disk, so there is no long-lived process to manage
// between turns: idle sessions cost nothing, and a crash only loses the in-flight turn.

export interface AgentImage {
  mediaType: string;
  base64: string;
}

export interface AgentRunInput {
  taskId: string;
  sessionId: string;
  isNewSession: boolean;
  cwd: string;
  prompt: string;
  images: AgentImage[];
  model: string;
  effort?: string | null;
  permissionMode: string;
  addDirs?: string[]; // extra readable directories (e.g. the project's inbox)
  systemPrompt?: string | null; // per-project instructions, appended to the system prompt
}

export interface RateLimitInfo {
  status: string; // "allowed" | "allowed_warning" | "rejected" ...
  resetsAt?: number; // unix seconds
  rateLimitType?: string;
  windows?: Record<string, { utilization?: number; resetsAt?: number; status?: string }>;
}

export type AgentEvent =
  | { type: "init"; sessionId: string; model: string }
  | { type: "text"; text: string }
  /** Live text of the assistant message being written; `reset` starts a new message. */
  | { type: "partial"; text: string; reset?: boolean }
  | { type: "tool_use"; id: string; name: string; summary: string; writes?: string } // writes: file a Write call creates/overwrites
  | { type: "tool_result"; id: string; isError: boolean }
  | { type: "rate_limit"; info: RateLimitInfo }
  | {
      type: "result";
      ok: boolean;
      text: string;
      sessionId: string;
      numTurns: number;
      durationMs: number;
      usageLimited: boolean;
    };

export interface AgentRun {
  pid: number | undefined;
  events: AsyncIterable<AgentEvent>;
  /** Ask the agent to stop the current turn; escalates to SIGKILL after a grace period. */
  interrupt(): void;
  exited: Promise<{ code: number | null; stderr: string }>;
}

/** A model as the agent CLI itself reports it (not hard-coded by us). */
export interface ModelInfo {
  id: string; // value passed back to the CLI (--model / model)
  displayName: string;
  description: string;
  efforts: string[]; // empty = model has no effort setting
  defaultEffort?: string;
  more?: boolean; // older/secondary models, shown behind "Khác…"
}

/** An installed skill as the agent CLI reports it; invoked by sending `/<name> <args>` as the prompt. */
export interface SkillInfo {
  name: string;
  description: string;
  source: string; // "user" | "project" | "plugin <name>" | ...
}

export interface AgentProvider {
  readonly name: string;
  readonly displayName: string;
  run(input: AgentRunInput): AgentRun;
  /** Models offered by this agent, from the agent itself. May be cached. */
  listModels(): Promise<ModelInfo[]>;
  /** Installed skills visible from `cwd`. Optional: providers without skills omit it. */
  listSkills?(cwd: string): Promise<SkillInfo[]>;
  /** Sessions the agent itself knows for this cwd, including ones started outside the bot. */
  listSessions?(cwd: string): Promise<SessionInfo[]>;
}

export interface SessionInfo {
  id: string;
  title: string;
  lastActivityAt: Date;
}
