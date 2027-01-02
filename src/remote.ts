/**
 * 远端：经 pi.events 上的中立协议（remote:rpc:ping / state / exec 与广播 remote:state）
 * 在远端项目中读文件指纹、运行规则程序、维护项目副本。不导入任何提供者（例如 pi-ssh）的代码；
 * 没有回应就当作没有远端。
 *
 * 远端项目的身份是「主机 + 远端项目根目录」：
 *   worktreeKey = ssh://<host><根目录>，repoKey = ssh://<host><git 公共目录>（不是 git 时同根目录）。
 *
 * 发到远端的脚本都由本文件生成；规则程序的退出码只认标记行 `__PI_CHECK_EXIT_<nonce>__=<序号>:<码>`（nonce 每次随机），
 * 缺标记就当作规则程序没能运行（例如 cwd 进不去时提供者直接返回 exitCode 1）。
 */

import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { posix } from "node:path";
import { globsToERE } from "./glob.ts";
import type { ProjectProbe, Site, SiteRun } from "./site.ts";
import { digestFolder, excludeTests, LARGE_PROJECT_FILES, listFolder, type Project, diffDigests } from "./project.ts";
import type { Active, CopyState } from "./registry.ts";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ReviewIO } from "./review.ts";
import { batchFiles, type ExecResult, substitute, type RunResult, type Verdict } from "./runner.ts";
import { type EventBus, rpc } from "./rpc.ts";
import type { RuleSetRecord, Store } from "./store.ts";

// ── 协议 ────────────────────────────────────────────────────────────────────

export const CH = {
  ping: "remote:rpc:ping",
  state: "remote:rpc:state",
  exec: "remote:rpc:exec",
  changed: "remote:state",
} as const;

export interface RemoteState {
  connected: boolean;
  host?: string;
  cwd?: string;
  /** 未连接时：工具仍指向的主机（连接中、重连中、离线）。这时调用的工具会等它，不在本机执行。 */
  selected?: string;
}

export interface ExecParams {
  command: string;
  cwd?: string;
  stdin?: string;
  timeoutMs?: number;
}

export interface ExecData {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  truncated?: boolean;
}

export type ExecReply = { ok: true; data: ExecData } | { ok: false; error: string };

/** Engine 看到的远端提供者。没有提供者时 available 为 false，state 为未连接。 */
export interface Remote {
  readonly available: boolean;
  /** 先 ping 再取 state；没有回应就当作没有提供者 */
  probe(): Promise<RemoteState | undefined>;
  /** 最近一次已知的状态（探测或广播） */
  state(): RemoteState;
  /** 重新取一次状态；没有提供者时返回 undefined */
  refresh(): Promise<RemoteState | undefined>;
  exec(p: ExecParams, waitMs: number): Promise<ExecReply>;
  onChange(fn: (s: RemoteState) => void): () => void;
}

const PING_MS = 500;
const STATE_MS = 1000;

/** 经 pi.events 的实现 */
export class EventRemote implements Remote {
  private found = false;
  private current: RemoteState = { connected: false };
  private listeners = new Set<(s: RemoteState) => void>();
  private probing?: Promise<RemoteState | undefined>;
  private readonly events: EventBus;

  constructor(events: EventBus) {
    this.events = events;
    events.on(CH.changed, (d) => {
      // 有广播就说明有提供者
      this.found = true;
      this.set(normalizeState(d));
    });
  }

  get available(): boolean {
    return this.found;
  }

  state(): RemoteState {
    return this.current;
  }

  private set(s: RemoteState): void {
    const changed = JSON.stringify(s) !== JSON.stringify(this.current);
    this.current = s;
    if (changed) for (const fn of this.listeners) fn(s);
  }

  /** 先 ping 再取 state；没有回应就当作没有提供者。并发调用合并。 */
  probe(): Promise<RemoteState | undefined> {
    this.probing ??= (async () => {
      try {
        const ping = await rpc(this.events, CH.ping, {}, PING_MS);
        if (!ping.success) return undefined;
        this.found = true;
        return await this.refresh();
      } finally {
        this.probing = undefined;
      }
    })();
    return this.probing;
  }

  async refresh(): Promise<RemoteState | undefined> {
    if (!this.found) return this.probe();
    const r = await rpc(this.events, CH.state, {}, STATE_MS);
    if (!r.success) return undefined;
    const s = normalizeState(r.data);
    this.set(s);
    return s;
  }

  async exec(p: ExecParams, waitMs: number): Promise<ExecReply> {
    const r = await rpc(this.events, CH.exec, { ...p }, waitMs);
    if (!r.success) return { ok: false, error: r.error };
    const d = r.data as Partial<ExecData> | undefined;
    if (!d || typeof d.stdout !== "string") return { ok: false, error: "回复格式不对" };
    return {
      ok: true,
      data: {
        exitCode: typeof d.exitCode === "number" ? d.exitCode : null,
        stdout: d.stdout,
        stderr: typeof d.stderr === "string" ? d.stderr : "",
        timedOut: !!d.timedOut,
        ...(d.truncated ? { truncated: true } : {}),
      },
    };
  }

  onChange(fn: (s: RemoteState) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
}

function normalizeState(d: unknown): RemoteState {
  const s = (d ?? {}) as Partial<RemoteState>;
  if (!s.connected || typeof s.host !== "string") return typeof s.selected === "string" && s.selected ? { connected: false, selected: s.selected } : { connected: false };
  return { connected: true, host: s.host, ...(typeof s.cwd === "string" ? { cwd: s.cwd } : {}) };
}

// ── 脚本 ────────────────────────────────────────────────────────────────────

/** 单引号引用，供 sh/bash 使用 */
export function q(s: string): string {
  if (s !== "" && /^[A-Za-z0-9_@%+=:,./-]+$/.test(s)) return s;
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

const NO_COPY = "__PI_CHECK_NO_COPY__";
const DIR_MARK = "__PI_CHECK_DIR__";
const HOME_MARK = "__PI_CHECK_HOME__=";
const SNAP_MARK = "__PI_CHECK_SNAPSHOT__=";
/** 远端快照缓存，相对远端 home */
export const REMOTE_CACHE = ".cache/pi-check/snapshots";
/** 把脚本经标准输入交给 bash：命令本身只有一个参数，不受单个参数 128 KB 的限制 */
const BASH_STDIN = "exec /bin/bash -s";

const SKIP_FIND = `\\( -name .git -o -name node_modules -o -name __pycache__ -o -name .venv -o -name .mypy_cache -o -name .pytest_cache -o -name .ruff_cache \\) -prune -o`;

/**
 * 求目录的真实路径与项目根目录。目录还不存在时，从最深的已存在祖先求，再接上其余部分。
 * 每个目录输出一行：标记、输入、真实路径、git 顶层（空表示不是 git）、git 公共目录，以 Tab 分隔。
 */
/**
 * pc_resolve <绝对路径>：还原软链接（文件还不存在时还原最深的已存在祖先），
 * 再从最深的已存在目录求 git 顶层与公共目录。输出一行，以 Tab 分隔：标记、输入、真实路径、顶层、公共目录。
 */
const RESOLVE_FN = [
  // 真实路径：home 是软链接时也能与项目根目录比较
  `printf '${HOME_MARK}%s\\n' "$(cd -- "$HOME" 2>/dev/null && pwd -P || printf %s "$HOME")"`,
  `pc_resolve() {`,
  `  pc_in=$1; p1=$1`,
  `  case $p1 in "~") p1=$HOME ;; "~/"*) p1="$HOME/\${p1#??}" ;; esac`,
  `  set -- "$p1"`,
  `  real=$(realpath -m -- "$1" 2>/dev/null) || real=""`,
  `  if [ -z "$real" ]; then`,
  `    d=$1; t=""`,
  `    while [ ! -d "$d" ]; do t="/$(basename -- "$d")$t"; p=$(dirname -- "$d"); [ "$p" = "$d" ] && break; d=$p; done`,
  `    real=$(cd -- "$d" 2>/dev/null && pwd -P)$t`,
  `  fi`,
  `  d=$real`,
  `  while [ ! -d "$d" ]; do p=$(dirname -- "$d"); [ "$p" = "$d" ] && break; d=$p; done`,
  `  top=$(git -C "$d" rev-parse --show-toplevel 2>/dev/null) && top=$(cd -- "$top" 2>/dev/null && pwd -P) || top=""`,
  `  common=""`,
  `  if [ -n "$top" ]; then common=$(cd -- "$d" && cd -- "$(git rev-parse --git-common-dir)" 2>/dev/null && pwd -P) || common=""; fi`,
  `  sum=""; [ -f "$real" ] && sum=$(sha256sum -- "$real" 2>/dev/null | cut -c1-64)`,
  `  printf '${DIR_MARK}\\t%s\\t%s\\t%s\\t%s\\t%s\\n' "$pc_in" "$real" "$top" "$common" "$sum"`,
  `}`,
];

export function resolveScript(dirs: readonly string[]): string {
  return [...RESOLVE_FN, ...dirs.map((d) => `pc_resolve ${q(d)}`)].join("\n");
}

export interface DirInfo {
  /** 真实路径 */
  real: string;
  /** git 顶层；不是 git 时为 undefined */
  top?: string;
  common?: string;
  /** 是文件时的内容哈希（前 32 位）；只在这次求出时有意义，不缓存 */
  hash?: string;
}

export function parseResolve(stdout: string): { home?: string; dirs: Map<string, DirInfo> } {
  const dirs = new Map<string, DirInfo>();
  let home: string | undefined;
  for (const line of stdout.split("\n")) {
    if (line.startsWith(HOME_MARK)) home = line.slice(HOME_MARK.length);
    if (!line.startsWith(`${DIR_MARK}\t`)) continue;
    const [, input, real, top, common, sum] = line.split("\t");
    if (!input || !real) continue;
    dirs.set(input, { real, ...(top ? { top } : {}), ...(common ? { common } : {}), ...(sum ? { hash: sum.slice(0, 32) } : {}) });
  }
  return { ...(home ? { home } : {}), dirs };
}

/** 列出项目中匹配 ERE 的文件并求 sha256（git 项目用 git ls-files，否则 find）。 */
export function hashGlobsScript(root: string, isGit: boolean, ere: string): string {
  const list = isGit
    ? `git -C ${q(root)} ls-files -z -co --exclude-standard`
    : `find . ${SKIP_FIND} -type f -print0 | sed -z 's|^\\./||'`;
  return [`cd -- ${q(root)} || exit 1`, `${list} | grep -zE ${q(ere)} | xargs -0 -r sha256sum -- 2>/dev/null`, `exit 0`].join("\n");
}

/** 数项目中的文件，数到 limit 为止 */
export function probeScript(root: string, isGit: boolean, limit: number): string {
  const list = isGit ? `git -C ${q(root)} ls-files -z -co --exclude-standard` : `find . ${SKIP_FIND} -type f -print0`;
  return [`cd -- ${q(root)} || exit 1`, `${list} 2>/dev/null | head -z -n ${limit} | tr -cd '\\0' | wc -c`, `exit 0`].join("\n");
}

/**
 * 远端命令没有正常结束时，说清楚是哪一种：超时、被终止（没有退出码）、还是失败（退出码与 stderr）。
 * what 是「列出远端文件」这样的动作；hint 是超时后该怎么办。
 */
export function execFailure(what: string, data: ExecData, timeoutMs: number, hint = ""): string {
  if (data.timedOut) return `${what}超时（${Math.round(timeoutMs / 1000)} 秒）${hint ? `：${hint}` : ""}`;
  const err = data.stderr.trim().slice(0, 1000);
  if (data.exitCode === null) return `${what}失败：远端进程被终止，没有退出码${err ? `（${err}）` : ""}`;
  return `${what}失败（退出码 ${data.exitCode}）${err ? `：${err}` : ""}`;
}

/** 列文件超时或太多时的建议 */
function tooManyHint(root: string): string {
  return `${root} 中文件太多，可能不是一个项目（例如 home）。用 /check 查看这里注册的规则集，/check remove <name> 移除，或到项目目录中工作`;
}

export function hashFilesScript(root: string, rels: readonly string[]): string {
  return [`cd -- ${q(root)} || exit 1`, ...rels.map((r) => `[ -f ${q(r)} ] && sha256sum -- ${q(r)} 2>/dev/null`), `exit 0`].join("\n");
}

/** sha256sum 的输出 → 相对路径 → 哈希（与本机一样取前 32 位） */
export function parseSha(stdout: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of stdout.split("\n")) {
    const m = /^\\?([0-9a-f]{64}) [ *](.+)$/.exec(line);
    if (!m) continue;
    let name = m[2] as string;
    if (line.startsWith("\\")) name = name.replace(/\\n/g, "\n").replace(/\\\\/g, "\\");
    out[name] = (m[1] as string).slice(0, 32);
  }
  return out;
}

/** 检查快照是否存在；stdin 有内容时上传（tar.gz 的 base64）：解到临时目录再 mv 到位。 */
export function snapshotScript(hash: string, upload: boolean): string {
  const lines = [
    `d="$HOME/${REMOTE_CACHE}/${hash}"`,
    `if [ -f "$d/check.toml" ]; then echo ${SNAP_MARK}present; exit 0; fi`,
  ];
  if (!upload) lines.push(`echo ${SNAP_MARK}absent`, `exit 0`);
  else
    lines.push(
      `mkdir -p "$HOME/${REMOTE_CACHE}" || exit 1`,
      `t=$(mktemp -d "$HOME/${REMOTE_CACHE}/.tmp.XXXXXX") || exit 1`,
      `if ! base64 -d | tar -xzf - -C "$t"; then rm -rf "$t"; echo "解包失败" >&2; exit 1; fi`,
      // mv -T：目标已存在（另一次上传抢先完成）时失败，不会把临时目录移进去
      `mv -T "$t" "$d" 2>/dev/null || rm -rf "$t"`,
      `[ -f "$d/check.toml" ] && echo ${SNAP_MARK}uploaded`,
    );
  return lines.join("\n");
}

/** 远端项目里 checks/<name>/（tests/ 与缓存除外）的文件哈希 */
export function copyHashScript(dir: string): string {
  return [
    `[ -d ${q(dir)} ] || { echo ${NO_COPY}; exit 0; }`,
    `cd -- ${q(dir)} || exit 1`,
    `find . \\( -path ./tests -o -name __pycache__ -o -name .pytest_cache -o -name .ruff_cache -o -name .mypy_cache -o -name node_modules \\) -prune -o -type f ! -name '*.pyc' ! -name .DS_Store -print0 | sed -z 's|^\\./||' | xargs -0 -r sha256sum --`,
    `exit 0`,
  ].join("\n");
}

/** 更新远端项目副本：stdin 是 tar.gz 的 base64；先删多出的文件，再解包覆盖。 */
export function writeCopyScript(dir: string, remove: readonly string[]): string {
  return [
    `mkdir -p -- ${q(dir)} && cd -- ${q(dir)} || exit 1`,
    ...remove.map((r) => `rm -f -- ${q(r)}`),
    `base64 -d | tar -xzf - || exit 1`,
    `find . -mindepth 1 -type d -empty -delete 2>/dev/null`,
    `exit 0`,
  ].join("\n");
}


export interface RulePlan {
  /** 远端 {here}：快照目录或项目副本 */
  here: string;
  /** here 是快照：缺失时需要上传；否则是项目副本，缺失时报错 */
  snapshot: boolean;
  /** 每批的完整参数列表 */
  batches: string[][];
  env: Record<string, string>;
  /** 每批的限时（秒）；远端有 GNU timeout 时生效 */
  timeoutSec: number;
}

/**
 * 一次 exec 运行多条规则。每条规则在子 shell 中运行，每批之后输出 `__PI_CHECK_EXIT<nonce>__=<序号>:<码>`，
 * 出错（非 0、3）就不再运行这条规则的后续批次；{here} 缺失时输出 `__PI_CHECK_MISSING<nonce>__=<序号>`。
 * 规则程序的标准输入是 /dev/null：脚本本身经标准输入送达，不能被规则程序读走。
 */
export function runRulesScript(plans: readonly { index: number; plan: RulePlan }[], nonce = ""): string {
  const exit = `__PI_CHECK_EXIT${nonce}__=`;
  const missing = `__PI_CHECK_MISSING${nonce}__=`;
  const lines = [`if command -v timeout >/dev/null 2>&1; then pc_t() { timeout -k 2 "$@"; }; else pc_t() { shift; "$@"; }; fi`];
  for (const { index, plan } of plans) {
    lines.push("(");
    lines.push(`  [ -f ${q(`${plan.here}/check.toml`)} ] || { printf '\\n${missing}%s\\n' ${index}; exit 0; }`);
    for (const [k, v] of Object.entries(plan.env)) lines.push(`  export ${k}=${q(v)}`);
    for (const argv of plan.batches) {
      lines.push(
        `  pc_t ${plan.timeoutSec} ${argv.map(q).join(" ")} </dev/null`,
        `  c=$?`,
        `  printf '\\n${exit}%s:%s\\n' ${index} "$c"`,
        `  case $c in 0|3) ;; *) exit 0 ;; esac`,
      );
    }
    lines.push(") </dev/null");
  }
  lines.push("exit 0");
  return lines.join("\n");
}

export interface ParsedRules {
  missing: Set<number>;
  batches: Map<number, { code: number; out: string }[]>;
  /** 最后一个标记之后的输出（没能运行完时的线索） */
  rest: string;
}

/** 解析运行输出：只认标记行，标记之前的标准输出属于那一批。 */
export function parseRules(stdout: string, nonce = ""): ParsedRules {
  const missing = new Set<number>();
  const batches = new Map<number, { code: number; out: string }[]>();
  if (!/^[A-Za-z0-9_]*$/.test(nonce)) throw new Error("nonce 只能含字母、数字与下划线");
  const re = new RegExp(`\\n__PI_CHECK_(EXIT|MISSING)${nonce}__=(\\d+)(?::(\\d+))?\\n`, "g");
  const text = `\n${stdout}`;
  let last = 0;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const index = Number(m[2]);
    const out = text.slice(last, m.index);
    last = m.index + m[0].length - 1; // 标记行末的换行留给下一个标记匹配开头
    if (m[1] === "MISSING") missing.add(index);
    else {
      const list = batches.get(index) ?? [];
      list.push({ code: Number(m[3]), out });
      batches.set(index, list);
    }
    re.lastIndex = last;
  }
  return { missing, batches, rest: text.slice(last) };
}

// ── 远端位置 ────────────────────────────────────────────────────────────────

/** 远端项目 */
export function remoteProject(host: string, root: string, common: string | undefined): Project {
  return { root, repoKey: `ssh://${host}${common ?? root}`, worktreeKey: `ssh://${host}${root}`, isGit: !!common, host };
}

export function isRemoteKey(key: string, host?: string): boolean {
  return host ? key.startsWith(`ssh://${host}/`) : key.startsWith("ssh://");
}

/** exec 往返的统计，供测试与 /check 显示时延 */
export interface ExecStats {
  calls: number;
  uploads: number;
}

const RESOLVE_MS = 15_000;
const HASH_MS = 60_000;
const UPLOAD_MS = 60_000;
/** 规则限时之外，等提供者回复的余量 */
const REPLY_GRACE_MS = 10_000;

/** 快照（tests/ 除外）的内容哈希与 tar.gz（base64），按快照目录缓存 */
const packed = new Map<string, { hash: string; files: Record<string, string>; b64?: string }>();

function packInfo(dir: string): { hash: string; files: Record<string, string> } {
  let p = packed.get(dir);
  if (!p) {
    const d = digestFolder(dir, excludeTests);
    p = { hash: d.hash, files: d.files };
    packed.set(dir, p);
  }
  return p;
}

function packTar(dir: string): string {
  const p = packed.get(dir) ?? (packInfo(dir), packed.get(dir));
  if (!p) throw new Error("快照不存在");
  if (!p.b64) {
    const files = listFolder(dir, excludeTests);
    p.b64 = execFileSync("tar", ["-czf", "-", "-C", dir, "--", ...files], { maxBuffer: 256 * 1024 * 1024 }).toString("base64");
  }
  return p.b64;
}

export class RemoteSite implements Site {
  readonly host: string;
  private readonly remote: Remote;
  home?: string;
  /** 已还原的路径（输入 → 真实路径与项目根目录） */
  private dirs = new Map<string, DirInfo>();
  /** 已确认远端存在的快照 */
  private present = new Set<string>();
  /** 正在检查或上传的快照，避免同一快照并发上传 */
  private ensuring = new Map<string, Promise<{ ok: true } | { ok: false; error: string }>>();
  readonly stats: ExecStats = { calls: 0, uploads: 0 };

  constructor(host: string, remote: Remote) {
    this.host = host;
    this.remote = remote;
  }

  /** 在远端执行一段 bash 脚本（经标准输入送达），stdin 另行附在脚本之后的 here-document 中。 */
  async script(body: string, opts: { cwd?: string; timeoutMs: number; stdin?: string }): Promise<ExecReply> {
    return this.exec(
      { command: body, cwd: opts.cwd ?? "/", timeoutMs: opts.timeoutMs, ...(opts.stdin !== undefined ? { stdin: opts.stdin } : {}) },
      opts.timeoutMs + REPLY_GRACE_MS,
    );
  }

  /** 远端项目的独立审查：prompt 命令与 output 在远端，审查者读本机的只读镜像 */
  reviewIO(project: Project, output: string, active: Active): ReviewIO {
    return new RemoteReviewIO(this, project, output, active);
  }

  private async exec(p: ExecParams, waitMs: number): Promise<ExecReply> {
    const s = this.remote.state();
    if (!s.connected || s.host !== this.host) {
      // 广播可能还没到，再问一次
      const now = await this.remote.refresh();
      if (!now?.connected || now.host !== this.host) {
        return { ok: false, error: now?.connected ? `当前连接的是 ${now.host}，不是 ${this.host}` : "远端没有连接（连接中、重连中或已断开）" };
      }
    }
    this.stats.calls++;
    const r = await this.remote.exec(p, waitMs);
    if (!r.ok && /not connected/i.test(r.error)) return { ok: false, error: "远端没有连接（连接中、重连中或已断开）" };
    return r.ok ? r : { ok: false, error: `exec 失败：${r.error}` };
  }

  /**
   * 一次 exec 还原多个绝对路径：真实路径、git 顶层与公共目录，是文件时附内容哈希。
   * 结果按输入缓存（哈希除外）；fresh 时不用缓存，用于需要哈希的场合。
   */
  async resolvePaths(paths: readonly string[], fresh = false): Promise<{ ok: true; infos: Map<string, DirInfo> } | { ok: false; error: string }> {
    const infos = new Map<string, DirInfo>();
    const todo: string[] = [];
    for (const p of new Set(paths)) {
      const hit = fresh ? undefined : this.dirs.get(p);
      if (hit) infos.set(p, hit);
      else todo.push(p);
    }
    if (todo.length === 0) return { ok: true, infos };
    const r = await this.exec({ command: BASH_STDIN, stdin: resolveScript(todo), cwd: "/", timeoutMs: RESOLVE_MS }, RESOLVE_MS + REPLY_GRACE_MS);
    if (!r.ok) return r;
    const parsed = parseResolve(r.data.stdout);
    if (parsed.home) this.home = parsed.home;
    for (const p of todo) {
      const info = parsed.dirs.get(p);
      if (!info) return { ok: false, error: execFailure(`求 ${p} 所在的项目`, r.data, RESOLVE_MS) };
      const { hash: _h, ...keep } = info;
      this.remember(p, keep);
      infos.set(p, info);
    }
    return { ok: true, infos };
  }

  private remember(dir: string, info: DirInfo): void {
    this.dirs.set(dir, info);
  }

  /** 远端目录改了（cd、重连）：已还原的路径作废，下次重新还原。 */
  invalidate(): void {
    this.dirs.clear();
  }

  async hashGlobs(project: Project, globs: readonly string[]): Promise<Record<string, string>> {
    if (globs.length === 0) return {};
    const r = await this.exec(
      { command: BASH_STDIN, stdin: hashGlobsScript(project.root, project.isGit, globsToERE(globs)), cwd: "/", timeoutMs: HASH_MS },
      HASH_MS + REPLY_GRACE_MS,
    );
    if (!r.ok) throw new RemoteError(r.error);
    if (r.data.timedOut || r.data.exitCode !== 0) throw new RemoteError(execFailure("列出远端文件", r.data, HASH_MS, tooManyHint(project.root)));
    if (r.data.truncated) throw new RemoteError(`列出远端文件：输出超过上限，被截断。${tooManyHint(project.root)}`);
    return parseSha(r.data.stdout);
  }

  async probeProject(project: Project): Promise<ProjectProbe> {
    const r = await this.exec({ command: BASH_STDIN, stdin: probeScript(project.root, project.isGit, LARGE_PROJECT_FILES), cwd: "/", timeoutMs: RESOLVE_MS }, RESOLVE_MS + REPLY_GRACE_MS);
    if (!r.ok) throw new RemoteError(r.error);
    if (r.data.timedOut) return { files: 0, large: true, timedOut: true };
    if (r.data.exitCode !== 0) throw new RemoteError(execFailure("数远端项目的文件", r.data, RESOLVE_MS));
    const files = Number(r.data.stdout.trim()) || 0;
    return { files, large: files >= LARGE_PROJECT_FILES };
  }

  async hashFiles(project: Project, rels: readonly string[]): Promise<Record<string, string>> {
    if (rels.length === 0) return {};
    const r = await this.exec({ command: BASH_STDIN, stdin: hashFilesScript(project.root, rels), cwd: "/", timeoutMs: HASH_MS }, HASH_MS + REPLY_GRACE_MS);
    if (!r.ok) throw new RemoteError(r.error);
    const found = parseSha(r.data.stdout);
    const out: Record<string, string> = {};
    for (const rel of rels) out[rel] = found[rel] ?? "-";
    return out;
  }


  /** 按字面解析成绝对路径（不还原软链接）。还不知道远端 home 时，`~` 开头的路径原样返回，由远端脚本展开。 */
  realPath(p: string, cwd: string): string {
    if (p === "~" || p.startsWith("~/")) {
      if (!this.home) return p;
      return posix.resolve(this.home, p === "~" ? "." : p.slice(2));
    }
    return posix.resolve(cwd, p);
  }

  snapshotHash(active: Active): string {
    return packInfo(active.snapshot).hash;
  }

  here(active: Active, project: Project): string {
    return this.hereInfo(active, project).dir;
  }

  /** 远端 {here}：copy_to_project 时是项目里的 checks/<name>/，否则是远端快照目录 */
  hereInfo(active: Active, project: Project): { dir: string; snapshot: boolean } {
    if (active.record.copyToProject) return { dir: posix.join(project.root, "checks", active.ruleSet.name), snapshot: false };
    return { dir: `${this.home ?? "~"}/${REMOTE_CACHE}/${this.snapshotHash(active)}`, snapshot: true };
  }

  ruleDirs(active: Active, project: Project): string[] {
    const dirs = [posix.join(project.root, "checks", active.ruleSet.name)];
    if (this.home) dirs.push(`${this.home}/${REMOTE_CACHE}/${this.snapshotHash(active)}`);
    return dirs;
  }

  /** 快照在远端不存在时上传。先查一次，没有才传。 */
  async ensureSnapshot(active: Active, knownAbsent = false): Promise<{ ok: true } | { ok: false; error: string }> {
    const hash = this.snapshotHash(active);
    if (this.present.has(hash)) return { ok: true };
    const inflight = this.ensuring.get(hash);
    if (inflight) return inflight;
    const p = (knownAbsent ? this.upload(active, hash) : this.checkOrUpload(active, hash)).finally(() => this.ensuring.delete(hash));
    this.ensuring.set(hash, p);
    return p;
  }

  private async checkOrUpload(active: Active, hash: string): Promise<{ ok: true } | { ok: false; error: string }> {
    const check = await this.exec({ command: snapshotScript(hash, false), cwd: "/", timeoutMs: RESOLVE_MS }, RESOLVE_MS + REPLY_GRACE_MS);
    if (!check.ok) return check;
    if (check.data.stdout.includes(`${SNAP_MARK}present`)) {
      this.present.add(hash);
      return { ok: true };
    }
    return this.upload(active, hash);
  }

  private async upload(active: Active, hash: string): Promise<{ ok: true } | { ok: false; error: string }> {
    let b64: string;
    try {
      b64 = packTar(active.snapshot);
    } catch (error) {
      return { ok: false, error: `打包快照失败：${(error as Error).message}` };
    }
    this.stats.uploads++;
    const r = await this.exec({ command: snapshotScript(hash, true), stdin: b64, cwd: "/", timeoutMs: UPLOAD_MS }, UPLOAD_MS + REPLY_GRACE_MS);
    if (!r.ok) return r;
    if (!/__PI_CHECK_SNAPSHOT__=(present|uploaded)/.test(r.data.stdout)) {
      return { ok: false, error: execFailure("上传快照", r.data, UPLOAD_MS) };
    }
    this.present.add(hash);
    return { ok: true };
  }

  async run(req: SiteRun): Promise<RunResult> {
    return (await this.runMany([req]))[0] as RunResult;
  }

  /** 一次 exec 运行多条规则；快照缺失时上传后只重跑缺快照的规则。 */
  async runMany(reqs: readonly SiteRun[]): Promise<RunResult[]> {
    const start = Date.now();
    const results: (RunResult | undefined)[] = reqs.map(() => undefined);
    const notRun = (why: string): RunResult => ({
      verdict: "error",
      output: `规则程序没有在远端 ${this.host} 运行：${why}`,
      code: null,
      timedOut: false,
      durationMs: Date.now() - start,
      notRun: why,
    });
    const fill = (indices: readonly number[], r: RunResult) => {
      for (const i of indices) results[i] ??= r;
    };
    if (reqs.length === 0) return [];
    const project = (reqs[0] as SiteRun).project;
    if (!this.home) {
      const r = await this.resolvePaths([project.root]);
      if (!r.ok) {
        fill(reqs.map((_, i) => i), notRun(r.error));
        return results as RunResult[];
      }
    }
    const plans = reqs.map((req) => this.plan(req));
    let pending = reqs.map((_, i) => i);
    for (let attempt = 0; attempt < 2 && pending.length > 0; attempt++) {
      if (reqs.some((r) => r.signal?.aborted)) {
        fill(pending, { verdict: "error", output: "已停止", code: null, timedOut: false, durationMs: Date.now() - start });
        break;
      }
      const budget = pending.reduce((n, i) => n + ((reqs[i] as SiteRun).timeoutMs + 3000) * Math.max(1, (plans[i] as RulePlan).batches.length), 0);
      // 标记带每次随机的 nonce：规则程序的输出伪造不了退出码
      const nonce = `_${randomBytes(6).toString("hex")}`;
      const rules = runRulesScript(pending.map((i) => ({ index: i, plan: plans[i] as RulePlan })), nonce);
      const r = await this.exec({ command: BASH_STDIN, stdin: rules, cwd: project.root, timeoutMs: budget }, budget + REPLY_GRACE_MS);
      if (!r.ok) {
        fill(pending, notRun(r.error));
        break;
      }
      const parsed = parseRules(r.data.stdout, nonce);
      const upload: number[] = [];
      for (const i of pending) {
        const plan = plans[i] as RulePlan;
        const req = reqs[i] as SiteRun;
        if (parsed.missing.has(i)) {
          if (plan.snapshot) upload.push(i);
          else
            results[i] = {
              verdict: "error",
              output: `远端项目缺少规则副本 checks/${req.active.ruleSet.name}/，请用户运行 /check confirm ${req.active.ruleSet.name} 重新生成。`,
              code: null,
              timedOut: false,
              durationMs: Date.now() - start,
            };
          continue;
        }
        if (plan.snapshot) this.present.add(this.snapshotHash(req.active));
        results[i] = combineRemote(parsed.batches.get(i) ?? [], parsed.rest, r.data, plan.batches.length, req.timeoutMs, Date.now() - start, this.host);
      }
      pending = [];
      for (const i of upload) {
        const active = (reqs[i] as SiteRun).active;
        this.present.delete(this.snapshotHash(active));
        // 运行时已经知道快照不在：直接上传，不再单独检查
        const up = await this.ensureSnapshot(active, true);
        if (up.ok) pending.push(i);
        else results[i] = notRun(up.error);
      }
    }
    fill(pending, notRun("上传快照后仍找不到快照"));
    return results as RunResult[];
  }

  private plan(req: SiteRun): RulePlan {
    const here = this.hereInfo(req.active, req.project);
    const vars = {
      here: here.dir,
      project: req.project.root,
      ...(req.files ? { files: req.files } : {}),
      ...(req.command !== undefined ? { command: req.command } : {}),
    };
    const usesFiles = req.run.includes("{files}");
    const files = req.files ?? [];
    const fixed = substitute(req.run, vars, []).concat(req.extraArgs ?? []);
    const fixedBytes = fixed.reduce((n, a) => n + Buffer.byteLength(a) + 1, 0);
    const batches = (usesFiles && files.length > 0 ? batchFiles(files, fixedBytes) : [files]).map((b) =>
      substitute(req.run, vars, b).concat(req.extraArgs ?? []),
    );
    return { here: here.dir, snapshot: here.snapshot, batches, env: req.env, timeoutSec: Math.max(1, Math.ceil(req.timeoutMs / 1000)) };
  }

  async copyState(project: Project, record: RuleSetRecord, store: Store): Promise<CopyState> {
    if (!record.copyToProject || !record.confirmed) return { kind: "none" };
    const dir = posix.join(project.root, "checks", record.name);
    const r = await this.exec({ command: BASH_STDIN, stdin: copyHashScript(dir), cwd: "/", timeoutMs: HASH_MS }, HASH_MS + REPLY_GRACE_MS);
    if (!r.ok) throw new RemoteError(r.error);
    if (r.data.stdout.startsWith(NO_COPY)) return { kind: "missing" };
    const expected = digestFolder(store.snapshotDir(record.confirmed.hash), excludeTests).files;
    const actual = parseShaFull(r.data.stdout);
    const files = diffDigests(expected, actual);
    return files.length ? { kind: "differs", files } : { kind: "same" };
  }

  async writeCopy(project: Project, record: RuleSetRecord, store: Store): Promise<string[]> {
    if (!record.confirmed) return [];
    const snap = store.snapshotDir(record.confirmed.hash);
    const dir = posix.join(project.root, "checks", record.name);
    const r0 = await this.exec({ command: BASH_STDIN, stdin: copyHashScript(dir), cwd: "/", timeoutMs: HASH_MS }, HASH_MS + REPLY_GRACE_MS);
    if (!r0.ok) throw new RemoteError(r0.error);
    const before = r0.data.stdout.startsWith(NO_COPY) ? {} : parseShaFull(r0.data.stdout);
    const wanted = digestFolder(snap, excludeTests).files;
    const changed = diffDigests(before, wanted);
    if (changed.length === 0) return [];
    const remove = Object.keys(before).filter((rel) => !(rel in wanted));
    const b64 = execFileSync("tar", ["-czf", "-", "-C", snap, "--", ...Object.keys(wanted)], { maxBuffer: 256 * 1024 * 1024 }).toString("base64");
    const r = await this.exec({ command: writeCopyScript(dir, remove), stdin: b64, cwd: "/", timeoutMs: UPLOAD_MS }, UPLOAD_MS + REPLY_GRACE_MS);
    if (!r.ok) throw new RemoteError(r.error);
    if (r.data.exitCode !== 0) throw new RemoteError(execFailure("写入远端项目副本", r.data, UPLOAD_MS));
    return changed.map((f) => `checks/${record.name}/${f}`);
  }
}

function parseShaFull(stdout: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of stdout.split("\n")) {
    const m = /^([0-9a-f]{64}) [ *](.+)$/.exec(line);
    if (m) out[m[2] as string] = m[1] as string;
  }
  return out;
}

export class RemoteError extends Error {}

/** 把各批结果合并成一次 RunResult，语义与本机 runScript 相同。缺标记就是规则程序没能运行。 */
function combineRemote(
  batches: readonly { code: number; out: string }[],
  rest: string,
  data: ExecData,
  expected: number,
  timeoutMs: number,
  durationMs: number,
  host: string,
): RunResult {
  const outputs: string[] = [];
  let verdict: Verdict = "pass";
  let code: number | null = 0;
  for (const b of batches) {
    code = b.code;
    if (b.code === 0) {
      if (b.out.trim()) outputs.push(b.out.trim());
      continue;
    }
    if (b.code === 3) {
      verdict = "fail";
      outputs.push(b.out.trim());
      continue;
    }
    const timedOut = b.code === 124 || b.code === 137;
    const why = timedOut
      ? `超过 ${Math.round(timeoutMs / 1000)} 秒，已结束`
      : `退出码 ${b.code}${b.code === 127 ? "（远端找不到命令，可能缺少依赖，例如 python3、uv）" : b.code === 126 ? "（远端命令不可执行）" : ""}`;
    outputs.push([why, b.out.trim(), data.stderr.trim()].filter(Boolean).join("\n"));
    return { verdict: "error", output: outputs.filter(Boolean).join("\n"), code: timedOut ? null : b.code, timedOut, durationMs };
  }
  if (batches.length < expected) {
    // 缺标记：规则程序没能运行完（超时、cwd 进不去、连接断了）
    if (data.timedOut) {
      outputs.push([`超过 ${Math.round(timeoutMs / 1000)} 秒，已结束`, rest.trim()].filter(Boolean).join("\n"));
      return { verdict: "error", output: outputs.filter(Boolean).join("\n"), code: null, timedOut: true, durationMs };
    }
    const why = `远端没有返回退出码标记（exitCode ${data.exitCode}）${data.stderr.trim() ? `：${data.stderr.trim().slice(0, 1000)}` : ""}`;
    outputs.push([`规则程序没有在远端 ${host} 运行：${why}`, rest.trim()].filter(Boolean).join("\n"));
    return { verdict: "error", output: outputs.filter(Boolean).join("\n"), code: null, timedOut: false, durationMs, notRun: why };
  }
  return { verdict, output: outputs.filter(Boolean).join("\n"), code, timedOut: false, durationMs };
}

// ── 远端项目的独立审查 ──────────────────────────────────────────────────────

/** 镜像中跳过的单个文件大小（字节）：数据、权重、日志不是审查对象 */
export const MIRROR_FILE_LIMIT = 1024 * 1024;
/** 镜像总大小上限（压缩后，字节） */
export const MIRROR_TOTAL_LIMIT = 64 * 1024 * 1024;
/** 每次取回的字节数：base64 之后约 0.93 MB，低于提供者每个输出流 1 MB 的上限 */
const MIRROR_CHUNK = 700_000;
const MIRROR_MS = 120_000;
const MIRROR_MARK = "__PI_CHECK_MIRROR__=";
const OUTPUT_ABSENT = "__PI_CHECK_NO_OUTPUT__";

/** 打包远端项目（git 项目用 git ls-files，否则 find），跳过大文件；输出临时文件路径、大小、文件数与跳过数。 */
export function mirrorPackScript(root: string, isGit: boolean): string {
  const list = isGit
    ? `git -C ${q(root)} ls-files -z -co --exclude-standard`
    : `find . ${SKIP_FIND} -type f -print0 | sed -z 's|^\\./||'`;
  return [
    `cd -- ${q(root)} || exit 1`,
    `t=$(mktemp) || exit 1; l=$(mktemp) || exit 1`,
    // 只要存在、不超过上限的普通文件
    `${list} | while IFS= read -r -d '' f; do [ -f "$f" ] && [ ! -L "$f" ] || continue; s=$(stat -c %s -- "$f" 2>/dev/null) || continue; if [ "$s" -le ${MIRROR_FILE_LIMIT} ]; then printf '%s\\0' "$f" >>"$l"; else echo "skip" >&2; fi; done 2>"$l.skip"`,
    `tar --null -czf "$t" -T "$l" 2>/dev/null || { rm -f "$t" "$l" "$l.skip"; echo "打包失败" >&2; exit 1; }`,
    `n=$(tr -cd '\\0' <"$l" | wc -c); k=$(grep -c skip "$l.skip" 2>/dev/null || true)`,
    `rm -f "$l" "$l.skip"`,
    `printf '${MIRROR_MARK}%s\\t%s\\t%s\\t%s\\n' "$t" "$(stat -c %s -- "$t")" "$n" "\${k:-0}"`,
  ].join("\n");
}

class RemoteReviewIO implements ReviewIO {
  private readonly site: RemoteSite;
  private readonly project: Project;
  private readonly output: string;
  private readonly active: Active;

  constructor(site: RemoteSite, project: Project, output: string, active: Active) {
    this.site = site;
    this.project = project;
    this.output = posix.resolve(project.root, output);
    this.active = active;
  }

  private async run(body: string, timeoutMs: number, stdin?: string): Promise<ExecData> {
    const r = await this.site.script(body, { cwd: this.project.root, timeoutMs, ...(stdin !== undefined ? { stdin } : {}) });
    if (!r.ok) throw new RemoteError(r.error);
    return r.data;
  }

  async exec(argv: readonly string[], opts: { timeoutMs: number; signal: AbortSignal; reply?: string }): Promise<ExecResult> {
    // prompt 命令在 {here} 中：用快照时先确认它在远端（与 script 规则相同，缺了就上传）
    if (!this.active.record.copyToProject) {
      const up = await this.site.ensureSnapshot(this.active);
      if (!up.ok) return { code: null, stdout: "", stderr: "", timedOut: false, aborted: false, spawnError: `远端 ${this.site.host}：${up.error}` };
    }
    const cmd = argv.map(q).join(" ");
    const body =
      opts.reply === undefined
        ? `${cmd} </dev/null`
        : // 回复经标准输入送达，写进远端临时文件，用完删掉
          [`f=$(mktemp) || exit 1`, `cat >"$f"`, `PI_CHECK_REVIEW_REPLY="$f" ${cmd} </dev/null`, `c=$?`, `rm -f "$f"`, `exit $c`].join("\n");
    const r = await this.site.script(body, { cwd: this.project.root, timeoutMs: opts.timeoutMs, ...(opts.reply !== undefined ? { stdin: opts.reply } : {}) });
    if (opts.signal.aborted) return { code: null, stdout: "", stderr: "", timedOut: false, aborted: true };
    if (!r.ok) return { code: null, stdout: "", stderr: "", timedOut: false, aborted: false, spawnError: `远端 ${this.site.host}：${r.error}` };
    return { code: r.data.exitCode, stdout: r.data.stdout, stderr: r.data.stderr, timedOut: r.data.timedOut, aborted: false };
  }

  async readTask(rel: string): Promise<string> {
    const d = await this.run(`cat -- ${q(posix.resolve(this.project.root, rel))}`, RESOLVE_MS);
    if (d.exitCode !== 0) throw new Error(execFailure(`读远端 ${rel}`, d, RESOLVE_MS));
    return d.stdout;
  }

  async readOutput(): Promise<Buffer | undefined> {
    const f = q(this.output);
    const d = await this.run(`if [ -f ${f} ]; then base64 -w0 <${f}; else echo ${OUTPUT_ABSENT}; fi`, RESOLVE_MS);
    if (d.exitCode !== 0) throw new RemoteError(d.stderr.trim() || `读远端 ${this.output} 失败`);
    if (d.stdout.startsWith(OUTPUT_ABSENT)) return undefined;
    if (d.truncated) throw new RemoteError(`远端 ${this.output} 太大，读不全`);
    return Buffer.from(d.stdout.trim(), "base64");
  }

  async writeOutput(data: string | Buffer): Promise<void> {
    const f = q(this.output);
    const tmp = q(`${this.output}.pi-check-tmp`);
    const body = [`mkdir -p -- ${q(posix.dirname(this.output))} || exit 1`, `base64 -d >${tmp} || { rm -f ${tmp}; exit 1; }`, `mv -f ${tmp} ${f}`].join("\n");
    const d = await this.run(body, UPLOAD_MS, Buffer.from(data).toString("base64"));
    if (d.exitCode !== 0) throw new RemoteError(execFailure(`写入远端 ${this.output}`, d, UPLOAD_MS));
  }

  async removeOutput(): Promise<void> {
    await this.run(`rm -f -- ${q(this.output)}`, RESOLVE_MS);
  }

  /** 把远端项目（跳过大文件）取回本机临时目录，审查者在其中只读 */
  async reviewerDir(signal: AbortSignal): Promise<{ cwd: string; cleanup(): Promise<void>; note: string }> {
    const pack = await this.run(mirrorPackScript(this.project.root, this.project.isGit), MIRROR_MS);
    const line = pack.stdout.split("\n").find((l) => l.startsWith(MIRROR_MARK));
    if (pack.exitCode !== 0 || !line) throw new RemoteError(execFailure("打包远端项目", pack, MIRROR_MS, tooManyHint(this.project.root)));
    const [tmp, sizeText, count, skipped] = line.slice(MIRROR_MARK.length).split("\t") as [string, string, string, string];
    const size = Number(sizeText);
    const drop = () => this.run(`rm -f -- ${q(tmp)}`, RESOLVE_MS).catch(() => undefined);
    if (!(size >= 0) || size > MIRROR_TOTAL_LIMIT) {
      await drop();
      throw new RemoteError(`远端项目打包后 ${Math.round(size / 1048576)} MB，超过镜像上限 ${MIRROR_TOTAL_LIMIT / 1048576} MB`);
    }
    const parts: Buffer[] = [];
    try {
      for (let off = 0; off < size; off += MIRROR_CHUNK) {
        if (signal.aborted) throw new Error("已停止");
        const d = await this.run(`tail -c +${off + 1} -- ${q(tmp)} | head -c ${MIRROR_CHUNK} | base64 -w0`, MIRROR_MS);
        if (d.exitCode !== 0) throw new RemoteError(execFailure("取回远端项目", d, MIRROR_MS));
        if (d.truncated) throw new RemoteError("取回远端项目失败：一段输出超过上限，被截断");
        parts.push(Buffer.from(d.stdout.trim(), "base64"));
      }
    } finally {
      await drop();
    }
    const base = mkdtempSync(join(tmpdir(), "pi-check-mirror-"));
    const dir = join(base, posix.basename(this.project.root) || "project");
    mkdirSync(dir);
    const archive = join(base, "project.tar.gz");
    writeFileSync(archive, Buffer.concat(parts));
    try {
      execFileSync("tar", ["-xzf", archive, "-C", dir]);
    } catch (error) {
      rmSync(base, { recursive: true, force: true });
      throw new Error(`解开远端项目失败：${(error as Error).message}`);
    } finally {
      rmSync(archive, { force: true });
    }
    const skip = Number(skipped) > 0 ? `，跳过 ${skipped} 个大于 ${MIRROR_FILE_LIMIT / 1048576} MB 的文件` : "";
    return {
      cwd: dir,
      cleanup: async () => rmSync(base, { recursive: true, force: true }),
      note: `审查者读的是远端 ${this.site.host}:${this.project.root} 的只读副本（${count} 个文件${skip}），审查意见写回远端。`,
    };
  }
}
