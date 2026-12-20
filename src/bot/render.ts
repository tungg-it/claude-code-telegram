// Pure rendering helpers for status cards. Only real events are shown; nothing is invented.

export interface Step {
  id: string;
  summary: string;
  state: "running" | "done" | "error";
}

export interface CardState {
  projectName: string;
  model: string;
  cwd: string;
  phase: "starting" | "running" | "waiting_approval" | "completed" | "failed" | "cancelled";
  elapsedMs: number;
  steps: Step[];
  preview?: string; // text Claude is writing right now
  note?: string;
}

const PHASE_ICON: Record<CardState["phase"], string> = {
  starting: "🟡",
  running: "🟢",
  waiting_approval: "🔔",
  completed: "✅",
  failed: "❌",
  cancelled: "⏹",
};

const PHASE_LABEL: Record<CardState["phase"], string> = {
  starting: "Starting",
  running: "Running",
  waiting_approval: "Waiting approval",
  completed: "Done",
  failed: "Failed",
  cancelled: "Stopped",
};

export function formatDuration(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${String(m).padStart(2, "0")}:${ss}`;
}

const STEP_ICON: Record<Step["state"], string> = { running: "🔄", done: "✅", error: "⚠️" };
const MAX_STEPS = 10;
const MAX_PREVIEW = 500;

export function renderCard(s: CardState): string {
  const lines = [
    `${PHASE_ICON[s.phase]} ${s.projectName}`,
    `🤖 ${s.model}`,
    `📂 ${s.cwd}`,
    `⏱ ${PHASE_LABEL[s.phase]} ${formatDuration(s.elapsedMs)}`,
  ];
  if (s.steps.length) {
    lines.push("");
    const hidden = s.steps.length - MAX_STEPS;
    if (hidden > 0) lines.push(`… ${hidden} bước trước`);
    for (const st of s.steps.slice(-MAX_STEPS)) lines.push(`${STEP_ICON[st.state]} ${st.summary}`);
  }
  if (s.preview?.trim()) lines.push("", `✍️ ${s.preview.length > MAX_PREVIEW ? "…" + s.preview.slice(-MAX_PREVIEW).trimStart() : s.preview.trim()}`);
  if (s.note) lines.push("", s.note);
  return lines.join("\n");
}

export function modelLabel(model: string, effort?: string | null): string {
  const base = baseModelLabel(model);
  return effort ? `${base} · ${effort}` : base;
}

function baseModelLabel(model: string): string {
  const m = model.toLowerCase();
  for (const k of ["fable", "opus", "sonnet", "haiku"]) if (m.includes(k)) return `Claude ${k[0]!.toUpperCase()}${k.slice(1)}`;
  return model;
}
