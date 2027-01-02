/**
 * 项目根目录、路径还原与文件指纹。
 *
 * - 项目根目录：git 工作树的顶层，不在 git 中时是当前目录。
 * - 仓库标识：git 公共目录，同一仓库的多个 worktree 共用注册（设计 §2）。
 * - 路径先还原成真实路径，`..` 和软链接不能绕过规则（设计 §4.1）。
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export interface Project {
  /** 工作树根目录（真实路径） */
  root: string;
  /** 注册记录的键：git 公共目录或根目录的真实路径 */
  repoKey: string;
  /** 检查结果的键：工作树根目录的真实路径 */
  worktreeKey: string;
  isGit: boolean;
  /** 远端项目的主机（与 details.sshHost 相同）；本机项目为 undefined */
  host?: string;
}

function git(cwd: string, args: string[]): string | undefined {
  try {
    return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000 }).trim();
  } catch {
    return undefined;
  }
}

export function detectProject(cwd: string): Project {
  const real = safeRealpath(cwd);
  const top = git(real, ["rev-parse", "--show-toplevel"]);
  if (!top) return { root: real, repoKey: real, worktreeKey: real, isGit: false };
  const root = safeRealpath(top);
  const common = git(root, ["rev-parse", "--git-common-dir"]);
  const commonAbs = common ? safeRealpath(isAbsolute(common) ? common : join(root, common)) : root;
  return { root, repoKey: commonAbs, worktreeKey: root, isGit: true };
}

function safeRealpath(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

/**
 * 还原成真实的绝对路径。文件还不存在时，还原最深的已存在祖先目录，再接上其余部分。
 */
export function realPath(p: string, cwd: string): string {
  let abs = resolve(cwd, p);
  const tail: string[] = [];
  for (let i = 0; i < 4096; i++) {
    try {
      const real = realpathSync(abs);
      return tail.length ? join(real, ...tail.reverse()) : real;
    } catch {
      const parent = dirname(abs);
      if (parent === abs) break;
      tail.push(basename(abs));
      abs = parent;
    }
  }
  return resolve(cwd, p);
}

/** 相对项目根目录、以 `/` 分隔；在项目外时返回 undefined。 */
export function projectRelative(absReal: string, root: string): string | undefined {
  const rel = relative(root, absReal);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) return undefined;
  return rel.split(sep).join("/");
}

export function isInside(absReal: string, dir: string): boolean {
  const rel = relative(dir, absReal);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

// ── 文件指纹 ────────────────────────────────────────────────────────────────

const SKIP_DIRS = new Set([".git", "node_modules", "__pycache__", ".venv", ".mypy_cache", ".pytest_cache", ".ruff_cache"]);
const MAX_FILES = 50_000;

/** 注册时文件数达到这个数就提醒：多半不是一个项目（如 home），每次检查都要列出全部文件 */
export const LARGE_PROJECT_FILES = 20_000;

/** 项目中的文件（相对路径）。git 项目用 `git ls-files`，包含未跟踪但未忽略的文件。 */
export function listProjectFiles(project: Project, limit = MAX_FILES): string[] {
  if (project.isGit) {
    const out = gitRaw(project.root, ["ls-files", "-z", "-co", "--exclude-standard"]);
    if (out !== undefined) return out.split("\0").filter(Boolean).slice(0, limit);
  }
  const files: string[] = [];
  const walk = (dir: string, prefix: string) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (files.length >= limit) return;
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name)) walk(join(dir, e.name), `${prefix}${e.name}/`);
      } else if (e.isFile()) files.push(`${prefix}${e.name}`);
    }
  };
  walk(project.root, "");
  return files;
}

function gitRaw(cwd: string, args: string[]): string | undefined {
  try {
    return execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 15000,
      maxBuffer: 64 * 1024 * 1024,
    });
  } catch {
    return undefined;
  }
}

interface CacheEntry {
  mtimeMs: number;
  size: number;
  ino: number;
  hash: string;
}

/** 按 (mtime, size, inode) 缓存的内容哈希。文件不存在时返回 "-"。 */
export class FileHasher {
  private cache = new Map<string, CacheEntry>();

  hash(abs: string): string {
    let st;
    try {
      st = statSync(abs);
    } catch {
      this.cache.delete(abs);
      return "-";
    }
    if (!st.isFile()) return "-";
    const hit = this.cache.get(abs);
    if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size && hit.ino === st.ino) return hit.hash;
    let hash: string;
    try {
      hash = createHash("sha256").update(readFileSync(abs)).digest("hex").slice(0, 32);
    } catch {
      return "-";
    }
    this.cache.set(abs, { mtimeMs: st.mtimeMs, size: st.size, ino: st.ino, hash });
    return hash;
  }

  /** 一组文件的合并指纹（与顺序无关）。 */
  fingerprint(root: string, rels: readonly string[]): string {
    const h = createHash("sha256");
    for (const rel of [...rels].sort()) h.update(`${rel}\0${this.hash(join(root, rel))}\n`);
    return h.digest("hex").slice(0, 32);
  }
}

// ── 文件夹快照的哈希 ────────────────────────────────────────────────────────

const SNAPSHOT_SKIP = new Set(["__pycache__", ".pytest_cache", ".ruff_cache", ".mypy_cache", ".DS_Store", "node_modules"]);

/** 文件夹中的全部文件（相对路径，排序），跳过缓存目录。 */
export function listFolder(dir: string, exclude: (rel: string) => boolean = () => false): string[] {
  const out: string[] = [];
  const walk = (abs: string, prefix: string) => {
    for (const e of readdirSync(abs, { withFileTypes: true })) {
      if (SNAPSHOT_SKIP.has(e.name) || e.name.endsWith(".pyc")) continue;
      const rel = `${prefix}${e.name}`;
      if (exclude(rel)) continue;
      if (e.isDirectory()) walk(join(abs, e.name), `${rel}/`);
      else if (e.isFile()) out.push(rel);
    }
  };
  if (existsSync(dir)) walk(dir, "");
  return out.sort();
}

export interface FolderDigest {
  hash: string;
  /** 相对路径 → 内容哈希 */
  files: Record<string, string>;
}

export function digestFolder(dir: string, exclude?: (rel: string) => boolean): FolderDigest {
  const files: Record<string, string> = {};
  const h = createHash("sha256");
  for (const rel of listFolder(dir, exclude)) {
    const fileHash = createHash("sha256").update(readFileSync(join(dir, rel))).digest("hex");
    files[rel] = fileHash;
    h.update(`${rel}\0${fileHash}\n`);
  }
  return { hash: h.digest("hex").slice(0, 24), files };
}

/** 两次摘要之间改动的文件：新增、删除、修改。 */
export function diffDigests(before: Record<string, string>, after: Record<string, string>): string[] {
  const out: string[] = [];
  for (const rel of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (before[rel] !== after[rel]) {
      out.push(`${rel}${!(rel in before) ? "（新增）" : !(rel in after) ? "（删除）" : ""}`);
    }
  }
  return out.sort();
}

export const excludeTests = (rel: string): boolean => rel === "tests" || rel.startsWith("tests/");
