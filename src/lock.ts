import { closeSync, openSync, readFileSync, rmSync, writeSync } from "node:fs";

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** Exclusive pidfile lock: Telegram allows one getUpdates consumer per token. */
export function acquireLock(path: string): () => void {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(path, "wx", 0o600);
      writeSync(fd, String(process.pid));
      closeSync(fd);
      return () => rmSync(path, { force: true });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      const pid = Number(readFileSync(path, "utf8").trim());
      if (pid && pid !== process.pid && alive(pid)) throw new Error(`Another agent-tele instance is running (pid ${pid})`);
      rmSync(path, { force: true }); // stale lock from a crash
    }
  }
  throw new Error("Could not acquire lock");
}
