/**
 * 「位置」：规则在哪里运行、文件在哪里读。Engine 只通过这个接口读文件指纹、判断文件是否存在、
 * 运行规则程序、维护项目副本；本机实现就是原来的代码，远端实现（src/remote.ts）经中立协议的 exec 完成。
 */

import { createHash } from "node:crypto";
import { join } from "node:path";
import { matchesAny } from "./glob.ts";
import { FileHasher, LARGE_PROJECT_FILES, listProjectFiles, type Project, realPath } from "./project.ts";
import { copyState, type Active, type CopyState, projectCopyDir, writeProjectCopy } from "./registry.ts";
import { runScript, type RunResult } from "./runner.ts";
import type { RuleSetRecord, Store } from "./store.ts";

export interface SiteRun {
  active: Active;
  project: Project;
  run: readonly string[];
  timeoutMs: number;
  files?: readonly string[];
  command?: string;
  extraArgs?: readonly string[];
  env: Record<string, string>;
  signal?: AbortSignal;
}

export interface Site {
  /** 远端主机（与 details.sshHost 相同）；本机为 undefined */
  readonly host?: string;
  /** 项目中匹配 globs 的文件 → 内容哈希（本机：已跟踪但删掉的文件为 "-"；远端不列出） */
  hashGlobs(project: Project, globs: readonly string[]): Promise<Record<string, string>>;
  /** 指定文件 → 内容哈希；不存在时为 "-" */
  hashFiles(project: Project, rels: readonly string[]): Promise<Record<string, string>>;
  /** 运行一条 script 规则：0 合格，3 不合格，其他是规则程序出错；没能运行时 notRun 写明原因 */
  run(req: SiteRun): Promise<RunResult>;
  /** 运行多条规则；远端合并成一次 exec，本机依次运行 */
  runMany(reqs: readonly SiteRun[]): Promise<RunResult[]>;
  /** 还原路径：本机还原软链接；远端按字面解析 */
  realPath(p: string, cwd: string): string;
  /** 规则的 {here} */
  here(active: Active, project: Project): string;
  /** 规则文件夹可能出现的位置（识别只由用户执行的命令用） */
  ruleDirs(active: Active, project: Project): string[];
  copyState(project: Project, record: RuleSetRecord, store: Store): Promise<CopyState>;
  writeCopy(project: Project, record: RuleSetRecord, store: Store): Promise<string[]>;
  /** 注册前看一眼项目：文件多不多（数到 LARGE_PROJECT_FILES 为止）。 */
  probeProject(project: Project): Promise<ProjectProbe>;
}

export interface ProjectProbe {
  /** 数到的文件数；large 时是下限 */
  files: number;
  /** 文件数达到 LARGE_PROJECT_FILES，或列文件超时 */
  large: boolean;
  /** 列文件超时 */
  timedOut?: boolean;
}

/** 一组文件的合并指纹（与顺序无关）。 */
export function combineHashes(hashes: Record<string, string>): string {
  const h = createHash("sha256");
  for (const rel of Object.keys(hashes).sort()) h.update(`${rel}\0${hashes[rel]}\n`);
  return h.digest("hex").slice(0, 32);
}

export class LocalSite implements Site {
  readonly host = undefined;
  private readonly hasher = new FileHasher();

  async hashGlobs(project: Project, globs: readonly string[]): Promise<Record<string, string>> {
    const out: Record<string, string> = {};
    if (globs.length === 0) return out;
    for (const rel of listProjectFiles(project)) {
      if (!matchesAny(rel, globs)) continue;
      // 与原来相同：已跟踪但删掉的文件记为 "-"
      out[rel] = this.hasher.hash(join(project.root, rel));
    }
    return out;
  }

  async hashFiles(project: Project, rels: readonly string[]): Promise<Record<string, string>> {
    const out: Record<string, string> = {};
    for (const rel of rels) out[rel] = this.hasher.hash(join(project.root, rel));
    return out;
  }

  run(req: SiteRun): Promise<RunResult> {
    return runScript({
      run: req.run,
      vars: {
        here: req.active.snapshot,
        project: req.project.root,
        ...(req.files ? { files: req.files } : {}),
        ...(req.command !== undefined ? { command: req.command } : {}),
      },
      timeoutMs: req.timeoutMs,
      ...(req.signal ? { signal: req.signal } : {}),
      ...(req.extraArgs ? { extraArgs: req.extraArgs } : {}),
      env: req.env,
    });
  }

  async runMany(reqs: readonly SiteRun[]): Promise<RunResult[]> {
    const out: RunResult[] = [];
    for (const r of reqs) out.push(await this.run(r));
    return out;
  }

  realPath(p: string, cwd: string): string {
    return realPath(p, cwd);
  }

  here(active: Active, _project: Project): string {
    return active.snapshot;
  }

  ruleDirs(active: Active, project: Project): string[] {
    return [active.snapshot, active.record.source, projectCopyDir(project, active.ruleSet.name)];
  }

  async copyState(project: Project, record: RuleSetRecord, store: Store): Promise<CopyState> {
    return copyState(project, record, store);
  }

  async writeCopy(project: Project, record: RuleSetRecord, store: Store): Promise<string[]> {
    return writeProjectCopy(project, record, store);
  }

  async probeProject(project: Project): Promise<ProjectProbe> {
    const files = listProjectFiles(project, LARGE_PROJECT_FILES).length;
    return { files, large: files >= LARGE_PROJECT_FILES };
  }
}
