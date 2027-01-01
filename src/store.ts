/**
 * 注册记录、快照与检查结果的存储。都放在 pi 的配置目录中，不放进项目（设计 §2）：
 *
 *   <agentDir>/pi-check/
 *     registry.json             仓库 → 规则集 → 已确认的快照、等待确认的改动；用户级规则集在键 USER_KEY 下
 *     snapshots/<hash>/         确认时 check/ 文件夹的完整副本，规则从这里运行
 *     state/<worktree>.json     每个 worktree 的检查结果：上次通过时的文件指纹、未完成的后台任务
 *     locks/<worktree>.review   每个 worktree 同时只有一个审查
 *     reviews/<worktree>/       没能写入 output 的审查回复（过期、格式不对、规则程序出错时保存，不丢内容）
 *     requests/<worktree>.json  agent 用 check_request 提交、等用户决定的请求（远端项目用远端的 worktreeKey）
 */

import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

/** 注册表中用户级规则集的键：对所有项目生效。不会与项目的键（绝对路径或 ssh://）冲突。 */
export const USER_KEY = "@user";

export interface RuleSetRecord {
  name: string;
  /** 用户级：对所有项目生效，由用户用 /check global add 登记（读取时补上，不写入） */
  user?: boolean;
  /** skill 中 check/ 文件夹的真实路径 */
  source: string;
  /** 已确认的快照；undefined 表示从未确认 */
  confirmed?: { hash: string; at: string; files: Record<string, string> };
  copyToProject: boolean;
}

export interface Registry {
  version: 1;
  /** repoKey → name → 记录 */
  repos: Record<string, Record<string, RuleSetRecord>>;
}

export interface PassRecord {
  /** 上次通过时相关文件的内容哈希 */
  files: Record<string, string>;
  at: string;
}

export interface WorktreeState {
  version: 1;
  /** "<name>/<id>" → 上次通过 */
  passed: Record<string, PassRecord>;
  /** 上次会话结束时还没完成的后台任务 */
  unfinished: { key: string; kind: string; startedAt: string }[];
}

/** agent 请求用户运行的一条只由用户执行的规则（check_request） */
export interface CheckRequest {
  id: string;
  name: string;
  ruleId: string;
  args: string[];
  /** 给用户看的理由；重复提交时更新 */
  reason: string;
  createdAt: string;
  updatedAt: string;
  worktreeKey: string;
}

export interface RequestsFile {
  version: 1;
  requests: CheckRequest[];
}

export function hashKey(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

function readJson<T>(path: string, fallback: T): T {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return fallback;
  }
}

/** 先写临时文件再改名，避免并发的 pi 进程读到写了一半的文件。 */
export function writeJsonAtomic(path: string, data: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`);
  renameSync(tmp, path);
}

export class Store {
  readonly root: string;

  constructor(agentDir: string) {
    this.root = join(agentDir, "pi-check");
  }

  get registryPath(): string {
    return join(this.root, "registry.json");
  }

  snapshotDir(hash: string): string {
    return join(this.root, "snapshots", hash);
  }

  readRegistry(): Registry {
    const r = readJson<Registry>(this.registryPath, { version: 1, repos: {} });
    r.repos ??= {};
    return r;
  }

  /** 读-改-写注册记录。 */
  updateRegistry(fn: (r: Registry) => void): Registry {
    const r = this.readRegistry();
    fn(r);
    writeJsonAtomic(this.registryPath, r);
    return r;
  }

  repo(repoKey: string): Record<string, RuleSetRecord> {
    return this.readRegistry().repos[repoKey] ?? {};
  }

  /** 把 check/ 复制成快照。已存在相同哈希的快照时直接复用。 */
  saveSnapshot(source: string, hash: string): string {
    const dir = this.snapshotDir(hash);
    if (existsSync(join(dir, "check.toml"))) return dir;
    const tmp = `${dir}.${process.pid}.tmp`;
    rmSync(tmp, { recursive: true, force: true });
    cpSync(source, tmp, {
      recursive: true,
      filter: (src) => !/(^|[\\/])(__pycache__|\.pytest_cache|\.ruff_cache|\.mypy_cache|node_modules)$/.test(src),
    });
    rmSync(dir, { recursive: true, force: true });
    renameSync(tmp, dir);
    return dir;
  }

  statePath(worktreeKey: string): string {
    return join(this.root, "state", `${hashKey(worktreeKey)}.json`);
  }

  readState(worktreeKey: string): WorktreeState {
    const s = readJson<WorktreeState>(this.statePath(worktreeKey), { version: 1, passed: {}, unfinished: [] });
    s.passed ??= {};
    s.unfinished ??= [];
    return s;
  }

  updateState(worktreeKey: string, fn: (s: WorktreeState) => void): WorktreeState {
    const s = this.readState(worktreeKey);
    fn(s);
    writeJsonAtomic(this.statePath(worktreeKey), s);
    return s;
  }

  requestsPath(worktreeKey: string): string {
    return join(this.root, "requests", `${hashKey(worktreeKey)}.json`);
  }

  /** 尚未处理的请求 */
  readRequests(worktreeKey: string): CheckRequest[] {
    const f = readJson<RequestsFile>(this.requestsPath(worktreeKey), { version: 1, requests: [] });
    return Array.isArray(f.requests) ? f.requests : [];
  }

  /** 读-改-写请求列表。 */
  updateRequests<T>(worktreeKey: string, fn: (list: CheckRequest[]) => T): T {
    const list = this.readRequests(worktreeKey);
    const out = fn(list);
    writeJsonAtomic(this.requestsPath(worktreeKey), { version: 1, requests: list } satisfies RequestsFile);
    return out;
  }

  /** 没能写入 output 的审查回复存放在这里 */
  reviewsDir(worktreeKey: string): string {
    return join(this.root, "reviews", hashKey(worktreeKey));
  }

  lockPath(worktreeKey: string): string {
    return join(this.root, "locks", `${hashKey(worktreeKey)}.review`);
  }

  /** 取得本 worktree 的审查锁。持有者进程已不存在时接管。成功返回 true。 */
  acquireReviewLock(worktreeKey: string, owner: string): boolean {
    const path = this.lockPath(worktreeKey);
    mkdirSync(dirname(path), { recursive: true });
    const current = readJson<{ pid: number; owner: string } | null>(path, null);
    if (current && current.pid !== process.pid && pidAlive(current.pid)) return false;
    if (current && current.pid === process.pid && current.owner !== owner) return false;
    writeJsonAtomic(path, { pid: process.pid, owner, at: new Date().toISOString() });
    return true;
  }

  releaseReviewLock(worktreeKey: string, owner: string): void {
    const path = this.lockPath(worktreeKey);
    const current = readJson<{ pid: number; owner: string } | null>(path, null);
    if (current && current.pid === process.pid && current.owner === owner) rmSync(path, { force: true });
  }

  /** 正在审查的锁持有者（其他进程或本进程），没有时返回 undefined。 */
  reviewLockHolder(worktreeKey: string): { pid: number; owner: string } | undefined {
    const current = readJson<{ pid: number; owner: string } | null>(this.lockPath(worktreeKey), null);
    if (!current || !pidAlive(current.pid)) return undefined;
    return current;
  }
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}
