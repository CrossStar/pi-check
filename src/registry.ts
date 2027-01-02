/**
 * 注册、确认与快照（设计 §2）：
 *
 *  - agent 调用 check_register(path) 注册；插件校验字段，写错就拒绝。
 *  - 用户确认后才生效。确认时保存整个 check/ 文件夹的快照，并从快照运行。
 *  - 之后文件夹有任何改动，旧快照继续生效，直到用户重新确认。
 *  - copy_to_project = true 时，确认的同时把快照（tests/ 除外）复制到项目的 checks/<name>/。
 */

import { existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { ConfigError, loadRuleSet } from "./config.ts";
import { diffDigests, digestFolder, excludeTests, listFolder, type Project, realPath } from "./project.ts";
import { type RuleSetRecord, type Store, USER_KEY } from "./store.ts";
import type { RuleSet } from "./types.ts";

export interface Active {
  record: RuleSetRecord;
  ruleSet: RuleSet;
  /** 快照文件夹 */
  snapshot: string;
}

export type SourceState =
  | { kind: "same" }
  | { kind: "changed"; files: string[] }
  | { kind: "missing" };

export type CopyState = { kind: "none" } | { kind: "same" } | { kind: "differs"; files: string[] } | { kind: "missing" };

/** 找到 check/ 文件夹：给的是 check/ 本身，或包含 check/ 的 skill 文件夹。 */
export function resolveCheckDir(path: string, cwd: string): string | undefined {
  // 用户在 /check 中输入、agent 在 check_register 中给的路径都不经过 shell，~ 要自己展开
  const expanded = path === "~" ? homedir() : path.startsWith("~/") ? join(homedir(), path.slice(2)) : path;
  const abs = realPath(expanded, cwd);
  if (existsSync(join(abs, "check.toml"))) return abs;
  if (existsSync(join(abs, "check", "check.toml"))) return join(abs, "check");
  return undefined;
}

export function projectCopyDir(project: Project, name: string): string {
  return join(project.root, "checks", name);
}

export function sourceState(record: RuleSetRecord): SourceState {
  if (!existsSync(join(record.source, "check.toml"))) return { kind: "missing" };
  const now = digestFolder(record.source);
  if (record.confirmed && now.hash === record.confirmed.hash) return { kind: "same" };
  return { kind: "changed", files: diffDigests(record.confirmed?.files ?? {}, now.files) };
}

/** 项目副本与已确认的快照（tests/ 除外）是否一致。 */
export function copyState(project: Project, record: RuleSetRecord, store: Store): CopyState {
  if (!record.copyToProject || !record.confirmed) return { kind: "none" };
  const dir = projectCopyDir(project, record.name);
  if (!existsSync(dir)) return { kind: "missing" };
  const expected = digestFolder(store.snapshotDir(record.confirmed.hash), excludeTests);
  const actual = digestFolder(dir, excludeTests);
  if (expected.hash === actual.hash) return { kind: "same" };
  return { kind: "differs", files: diffDigests(expected.files, actual.files) };
}

/** 用快照更新项目副本：写入快照中的文件，删除副本中多出的文件。返回改动的文件。 */
export function writeProjectCopy(project: Project, record: RuleSetRecord, store: Store): string[] {
  if (!record.confirmed) return [];
  const snap = store.snapshotDir(record.confirmed.hash);
  const dir = projectCopyDir(project, record.name);
  const before = existsSync(dir) ? digestFolder(dir, excludeTests).files : {};
  const wanted = listFolder(snap, excludeTests);
  for (const rel of wanted) {
    const target = join(dir, rel);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, readFileSync(join(snap, rel)));
  }
  const keep = new Set(wanted);
  for (const rel of listFolder(dir, excludeTests)) if (!keep.has(rel)) rmSync(join(dir, rel), { force: true });
  removeEmptyDirs(dir);
  const after = digestFolder(dir, excludeTests).files;
  return diffDigests(before, after).map((f) => `checks/${record.name}/${f}`);
}

function removeEmptyDirs(dir: string): void {
  if (!existsSync(dir)) return;
  for (const e of readdirSync(dir)) {
    const p = join(dir, e);
    if (statSync(p).isDirectory()) {
      removeEmptyDirs(p);
      if (readdirSync(p).length === 0) rmSync(p, { recursive: true, force: true });
    }
  }
}

/** 读取并校验一个 check/ 文件夹；返回规则集或全部问题。 */
export function inspectSource(dir: string): { ruleSet: RuleSet } | { problems: string[] } {
  try {
    return { ruleSet: loadRuleSet(dir) };
  } catch (error) {
    if (error instanceof ConfigError) return { problems: error.problems };
    return { problems: [(error as Error).message] };
  }
}

/** 确认：保存快照，更新注册记录。返回新的记录。 */
export function confirm(store: Store, key: string, source: string, ruleSet: RuleSet): RuleSetRecord {
  const digest = digestFolder(source);
  store.saveSnapshot(source, digest.hash);
  const record: RuleSetRecord = {
    name: ruleSet.name,
    source,
    copyToProject: ruleSet.copyToProject,
    confirmed: { hash: digest.hash, at: new Date().toISOString(), files: digest.files },
  };
  store.updateRegistry((r) => {
    r.repos[key] ??= {};
    (r.repos[key] as Record<string, RuleSetRecord>)[ruleSet.name] = record;
  });
  return key === USER_KEY ? { ...record, user: true } : record;
}

/** 记下等待确认的注册（还没有快照，不生效）。已有确认过的版本时不改动。 */
export function recordPending(store: Store, key: string, source: string, ruleSet: RuleSet): void {
  store.updateRegistry((r) => {
    const repo = (r.repos[key] ??= {});
    const existing = repo[ruleSet.name];
    if (existing?.confirmed && existing.source === source) return;
    repo[ruleSet.name] = { name: ruleSet.name, source, copyToProject: ruleSet.copyToProject };
  });
}

export function removeRecord(store: Store, key: string, name: string): boolean {
  let found = false;
  store.updateRegistry((r) => {
    const repo = r.repos[key];
    if (repo && name in repo) {
      delete repo[name];
      if (Object.keys(repo).length === 0) delete r.repos[key];
      found = true;
    }
  });
  return found;
}

/**
 * 清理本机的过期注册：项目目录已经删除、没有规则集的空记录、以及同一项目的旧键
 * （目录后来成了 git 仓库，键从目录变成 git 公共目录）。远端的键只清空记录。返回清掉的键。
 */
export function pruneRegistry(store: Store, detect: (dir: string) => Project): string[] {
  /** 清掉的、原来有规则集的键（空记录悄悄清掉） */
  const dropped: string[] = [];
  store.updateRegistry((r) => {
    for (const [key, repo] of Object.entries(r.repos)) {
      if (key === USER_KEY) continue;
      const empty = Object.keys(repo).length === 0;
      let stale = false;
      if (!key.startsWith("ssh://")) {
        if (!existsSync(key)) stale = true;
        else if (!key.endsWith("/.git") && detect(key).repoKey !== key) stale = true;
      }
      if (empty || stale) {
        delete r.repos[key];
        if (!empty) dropped.push(key);
      }
    }
  });
  return dropped;
}

/**
 * 一个项目上的全部规则集：用户级的加上项目自己的。同名时项目的优先。
 * 用户级的记录带 user: true，修改时写回 USER_KEY。
 */
export function recordsFor(store: Store, repoKey: string): Record<string, RuleSetRecord> {
  const r = store.readRegistry().repos;
  const user = Object.fromEntries(Object.entries(r[USER_KEY] ?? {}).map(([n, rec]) => [n, { ...rec, user: true }]));
  return { ...user, ...(r[repoKey] ?? {}) };
}

/** 把用户级规则集的同一来源从各项目的注册中去掉（改为用户级后，项目中的那份多余了）。返回去掉的项目数。 */
export function dropProjectCopies(store: Store, name: string, source: string): number {
  let n = 0;
  store.updateRegistry((r) => {
    for (const [key, repo] of Object.entries(r.repos)) {
      if (key === USER_KEY) continue;
      if (repo[name]?.source === source) {
        delete repo[name];
        if (Object.keys(repo).length === 0) delete r.repos[key];
        n++;
      }
    }
  });
  return n;
}

/** 从快照加载一个已确认的规则集。快照损坏时返回问题。 */
export function loadActive(store: Store, record: RuleSetRecord): Active | { problem: string } {
  if (!record.confirmed) return { problem: "尚未确认" };
  const snapshot = store.snapshotDir(record.confirmed.hash);
  if (!existsSync(join(snapshot, "check.toml"))) return { problem: `快照 ${snapshot} 不存在，请重新确认` };
  try {
    return { record, ruleSet: loadRuleSet(snapshot), snapshot };
  } catch (error) {
    return { problem: `快照无法读取：${(error as Error).message}` };
  }
}
