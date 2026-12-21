import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isAuthorized, makeAllowlist } from "../src/security/auth.ts";
import { browseWorkspace, PathError, resolveInside, resolveWorkspacePath } from "../src/security/paths.ts";

let base: string, root: string, outside: string;
beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "agt-")));
  root = join(base, "Projects");
  outside = join(base, "secret");
  mkdirSync(join(root, "website"), { recursive: true });
  mkdirSync(outside);
  writeFileSync(join(root, "file.txt"), "x");
  symlinkSync(outside, join(root, "evil-link"));
  symlinkSync(join(root, "website"), join(root, "good-link"));
});
afterAll(() => rmSync(base, { recursive: true, force: true }));

test("authorization requires both user and chat in allowlist", () => {
  const a = makeAllowlist(["111"], ["-100222"]);
  expect(isAuthorized(a, 111, -100222)).toBe(true);
  expect(isAuthorized(a, 999, -100222)).toBe(false); // stranger in our group
  expect(isAuthorized(a, 111, 111)).toBe(false); // our user, but in a DM / other chat
  expect(isAuthorized(a, undefined, -100222)).toBe(false);
  expect(isAuthorized(makeAllowlist([], []), 111, -100222)).toBe(false); // empty = deny
});

test("resolves relative and absolute paths inside roots", () => {
  expect(resolveWorkspacePath("website", [root])).toBe(join(root, "website"));
  expect(resolveWorkspacePath(join(root, "website"), [root])).toBe(join(root, "website"));
  expect(resolveWorkspacePath("good-link", [root])).toBe(join(root, "website")); // symlink inside is fine
});

test("rejects escapes, symlinks out, files, the root itself, and missing dirs", () => {
  const bad = ["../secret", outside, "evil-link", "file.txt", root, ".", "nope", "website/../../secret", "a\0b", " "];
  for (const p of bad) expect(() => resolveWorkspacePath(p, [root]), p).toThrow(PathError);
});

test("create: makes a new dir only inside roots", () => {
  expect(resolveWorkspacePath("new-app", [root], { create: true })).toBe(join(root, "new-app"));
  expect(() => resolveWorkspacePath("evil-link/sub", [root], { create: true })).toThrow(PathError);
  expect(() => resolveWorkspacePath(join(outside, "x"), [root], { create: true })).toThrow(PathError);
});

test("resolveInside: files and dirs inside the project only, symlinks followed", () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "agt-in-")));
  const outside = realpathSync(mkdtempSync(join(tmpdir(), "agt-out-")));
  mkdirSync(join(base, "src"));
  writeFileSync(join(base, "src", "a.ts"), "x");
  writeFileSync(join(outside, "secret"), "x");
  symlinkSync(join(outside, "secret"), join(base, "link"));
  expect(resolveInside(base, "")).toBe(base);
  expect(resolveInside(base, "src/a.ts")).toBe(join(base, "src", "a.ts"));
  expect(resolveInside(base, join(base, "src"))).toBe(join(base, "src"));
  for (const bad of ["../", "src/../../", join(outside, "secret"), "link", "nope.txt", "a\0b"]) expect(() => resolveInside(base, bad)).toThrow(PathError);
  rmSync(base, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});

test("browseWorkspace: several roots, hidden folders, parents, no way outside", () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "agt-browse-")));
  const [a, b] = [join(base, "a"), join(base, "b")];
  mkdirSync(join(a, "app", "src"), { recursive: true });
  mkdirSync(join(a, ".git"));
  mkdirSync(b);
  symlinkSync(b, join(a, "out"));
  expect(browseWorkspace("", [a, b])).toEqual({ dir: "", isRoot: true, parent: null, folders: [a, b] });
  expect(browseWorkspace("", [a])).toEqual({ dir: a, isRoot: true, parent: null, folders: [join(a, "app")] });
  expect(browseWorkspace(a, [a, b]).parent).toBe("");
  expect(browseWorkspace(join(a, "app"), [a])).toMatchObject({ isRoot: false, parent: a });
  expect(() => browseWorkspace(base, [a])).toThrow(PathError);
  expect(() => browseWorkspace(join(a, "out"), [a])).toThrow(PathError);
});
