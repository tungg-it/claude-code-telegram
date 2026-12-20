import { randomBytes } from "node:crypto";
import type { Collections, ScheduleDoc } from "../database/db.ts";
import { audit } from "../database/db.ts";
import { logger } from "../logger.ts";
import { ProjectError, type ProjectService } from "../projects/projectService.ts";
import type { TaskQueue } from "../queue/taskQueue.ts";

// Standard 5-field cron (minute hour day-of-month month day-of-week), local time.
// Supports *, n, a-b, lists, and /step. Day-of-week 0 or 7 = Sunday.
const FIELDS: Array<[number, number]> = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]];
const MAX_PER_PROJECT = 10;
const MIN_GAP_MS = 15 * 60_000; // keeps a typo like "* * * * *" from burning the usage quota
const SEARCH_LIMIT_MIN = 366 * 24 * 60;

export interface Cron {
  sets: Array<Set<number>>;
  domStar: boolean;
  dowStar: boolean;
}

export function parseCron(expr: string): Cron {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) throw new ProjectError("Cron cần đúng 5 trường: phút giờ ngày tháng thứ");
  const sets = parts.map((p, i) => {
    const [lo, hi] = FIELDS[i]!;
    const set = new Set<number>();
    for (const item of p.split(",")) {
      const m = /^(\*|\d+(?:-\d+)?)(?:\/(\d+))?$/.exec(item);
      if (!m) throw new ProjectError(`Trường cron không hợp lệ: ${item}`);
      const step = m[2] ? Number(m[2]) : 1;
      let [a, b] = m[1] === "*" ? [lo, hi] : m[1]!.split("-").map(Number) as [number, number?];
      if (b === undefined) b = m[2] ? hi : a; // "5/15" = from 5 every 15
      if (step < 1 || a < lo || b > hi || a > b) throw new ProjectError(`Giá trị cron ngoài khoảng: ${item}`);
      for (let v = a; v <= b; v += step) set.add(i === 4 && v === 7 ? 0 : v);
    }
    return set;
  });
  return { sets, domStar: parts[2] === "*", dowStar: parts[4] === "*" };
}

/** First minute strictly after `from` that matches. Pure. */
export function cronNext(c: Cron, from: Date): Date {
  const d = new Date(from);
  d.setSeconds(0, 0);
  for (let i = 0; i < SEARCH_LIMIT_MIN; i++) {
    d.setMinutes(d.getMinutes() + 1);
    const [min, hour, dom, mon, dow] = c.sets as [Set<number>, Set<number>, Set<number>, Set<number>, Set<number>];
    if (!min.has(d.getMinutes()) || !hour.has(d.getHours()) || !mon.has(d.getMonth() + 1)) continue;
    // Classic cron: if both day fields are restricted, either one matching is enough.
    const domOk = dom.has(d.getDate());
    const dowOk = dow.has(d.getDay());
    if (c.domStar || c.dowStar ? domOk && dowOk : domOk || dowOk) return d;
  }
  throw new ProjectError("Cron không bao giờ chạy");
}

export class Scheduler {
  constructor(
    private c: Collections,
    private projects: ProjectService,
    private queue: TaskQueue,
  ) {}

  async add(p: { projectId: string; cron: string; prompt: string; userId: number }): Promise<ScheduleDoc> {
    const cron = parseCron(p.cron);
    const prompt = p.prompt.trim();
    if (!prompt) throw new ProjectError("Thiếu nội dung yêu cầu");
    // Smallest gap over the next ~day of runs.
    let t = cronNext(cron, new Date());
    const first = t;
    for (let i = 0; i < 100; i++) {
      const n = cronNext(cron, t);
      if (n.getTime() - t.getTime() < MIN_GAP_MS) throw new ProjectError("Lịch chạy dày quá: tối thiểu cách nhau 15 phút");
      t = n;
    }
    if ((await this.c.schedules.countDocuments({ projectId: p.projectId })) >= MAX_PER_PROJECT) throw new ProjectError(`Tối đa ${MAX_PER_PROJECT} lịch mỗi project`);
    const doc: ScheduleDoc = {
      _id: randomBytes(4).toString("hex"),
      projectId: p.projectId,
      cron: p.cron.trim().split(/\s+/).join(" "),
      prompt,
      enabled: true,
      createdBy: p.userId,
      createdAt: new Date(),
      nextRunAt: first,
    };
    await this.c.schedules.insertOne(doc);
    await audit(this.c, { userId: p.userId, action: "schedule.add", projectId: p.projectId, detail: { id: doc._id, cron: doc.cron } });
    return doc;
  }

  list(projectId: string) {
    return this.c.schedules.find({ projectId }).sort({ createdAt: 1 }).toArray();
  }

  async remove(projectId: string, id: string, userId: number) {
    const r = await this.c.schedules.deleteOne({ _id: id, projectId });
    if (r.deletedCount) await audit(this.c, { userId, action: "schedule.remove", projectId, detail: { id } });
    return r.deletedCount === 1;
  }

  async setEnabled(projectId: string, id: string, enabled: boolean) {
    const s = await this.c.schedules.findOne({ _id: id, projectId });
    if (!s) return false;
    const set = enabled ? { enabled, nextRunAt: cronNext(parseCron(s.cron), new Date()) } : { enabled };
    await this.c.schedules.updateOne({ _id: id }, { $set: set });
    return true;
  }

  /**
   * Enqueue due schedules. A schedule whose previous task is still queued/running is skipped
   * (no pile-up). Missed runs while the daemon was down collapse into one run.
   */
  async tick(now = new Date()): Promise<number> {
    let n = 0;
    const due = await this.c.schedules.find({ enabled: true, nextRunAt: { $lte: now } }).toArray();
    for (const s of due) {
      let nextRunAt: Date;
      try {
        nextRunAt = cronNext(parseCron(s.cron), now);
      } catch {
        await this.c.schedules.updateOne({ _id: s._id }, { $set: { enabled: false } });
        continue;
      }
      // Claim: only one tick moves nextRunAt forward.
      const claimed = await this.c.schedules.findOneAndUpdate({ _id: s._id, nextRunAt: s.nextRunAt }, { $set: { nextRunAt } });
      if (!claimed) continue;
      const project = await this.projects.byId(s.projectId);
      if (!project || project.status !== "active") continue;
      if (s.lastTaskId) {
        const prev = await this.c.tasks.findOne({ _id: s.lastTaskId, status: { $in: ["queued", "running", "waiting_approval"] } });
        if (prev) {
          logger.info({ schedule: s._id }, "previous scheduled task still pending; skipped");
          continue;
        }
      }
      const { task } = await this.queue.enqueue({ project, prompt: s.prompt, userId: s.createdBy });
      await this.c.schedules.updateOne({ _id: s._id }, { $set: { lastRunAt: now, lastTaskId: task._id } });
      n++;
    }
    return n;
  }
}
