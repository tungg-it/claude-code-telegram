import { existsSync, mkdirSync, readdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export class PathError extends Error {}

const isInside = (child: string, parent: string) => {
  const rel = relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
};

function resolveRoots(roots: string[]): string[] {
  const real = [...new Set(roots.filter((r) => existsSync(r)).map((r) => realpathSync(r)))];
  if (!real.length) throw new PathError("Chưa có WORKSPACE_ROOTS nào tồn tại trên máy");
  return real;
}

/**
 * Resolve a user-supplied path to a real directory inside one of the workspace roots.
 * Relative paths are taken against the first root. Symlinks are resolved with realpath,
 * so a link pointing outside the roots is rejected. The root itself is not accepted:
 * a project must be a subdirectory.
 */
export function resolveWorkspacePath(input: string, roots: string[], opts: { create?: boolean } = {}): string {
  const raw = input.trim();
  if (!raw) throw new PathError("Đường dẫn trống");
  if (raw.includes("\0")) throw new PathError("Đường dẫn không hợp lệ");
  const expanded = raw === "~" || raw.startsWith("~/") ? join(homedir(), raw.slice(1)) : raw;
  const realRoots = resolveRoots(roots);
  const abs = isAbsolute(expanded) ? resolve(expanded) : resolve(realRoots[0]!, expanded);

  if (!existsSync(abs)) {
    if (!opts.create) throw new PathError(`Thư mục không tồn tại: ${abs}`);
    // Validate the nearest existing ancestor before creating anything.
    let parent = abs;
    while (!existsSync(parent)) parent = resolve(parent, "..");
    const realParent = realpathSync(parent);
    const target = resolve(realParent, relative(parent, abs));
    if (!realRoots.some((r) => isInside(target, r) && target !== r)) throw new PathError("Đường dẫn nằm ngoài WORKSPACE_ROOTS");
    mkdirSync(target, { recursive: true });
  }

  const real = realpathSync(abs);
  if (!statSync(real).isDirectory()) throw new PathError(`Không phải thư mục: ${real}`);
  if (!realRoots.some((r) => isInside(real, r) && real !== r)) {
    throw new PathError(`Đường dẫn nằm ngoài WORKSPACE_ROOTS (${realRoots.join(", ")})`);
  }
  return real;
}

/**
 * One level of the folder picker. `input` "" is the top: the only root, or the list of roots
 * (then `dir` is ""). `parent` is null when there is nowhere to go up to.
 * shortcut: symlinked folders are not listed; typing their path still works.
 */
export function browseWorkspace(input: string, roots: string[]): { dir: string; isRoot: boolean; parent: string | null; folders: string[] } {
  const realRoots = resolveRoots(roots);
  if (!input && realRoots.length > 1) return { dir: "", isRoot: true, parent: null, folders: realRoots };
  const abs = input || realRoots[0]!;
  if (!existsSync(abs)) throw new PathError(`Thư mục không tồn tại: ${abs}`);
  const dir = realpathSync(abs);
  if (!realRoots.some((r) => isInside(dir, r))) throw new PathError("Đường dẫn nằm ngoài WORKSPACE_ROOTS");
  let folders: string[];
  try {
    folders = readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.name.startsWith(".") && e.name !== "node_modules")
      .map((e) => e.name)
      .sort((a, b) => a.localeCompare(b))
      .map((n) => join(dir, n));
  } catch {
    throw new PathError(`Không đọc được thư mục: ${dir}`); // e.g. macOS privacy protection
  }
  const isRoot = realRoots.includes(dir);
  return { dir, isRoot, parent: !isRoot ? dirname(dir) : realRoots.length > 1 ? "" : null, folders };
}

/**
 * Resolve a user-supplied path (relative to `base`, or absolute) to an existing real path inside
 * `base`. Symlinks are followed with realpath, so a link pointing outside is rejected.
 */
export function resolveInside(base: string, input: string): string {
  const raw = input.trim() || ".";
  if (raw.includes("\0")) throw new PathError("Đường dẫn không hợp lệ");
  const realBase = realpathSync(base);
  const abs = resolve(realBase, raw);
  if (!existsSync(abs)) throw new PathError(`Không tồn tại: ${raw}`);
  const real = realpathSync(abs);
  if (!isInside(real, realBase)) throw new PathError("Chỉ được truy cập trong thư mục của project");
  return real;
}

export const tildify = (p: string) => {
  const h = homedir();
  return p === h || p.startsWith(h + sep) ? "~" + p.slice(h.length) : p;
};
