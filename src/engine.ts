/**
 * pi-check 的核心：按事件匹配规则、运行、记录结果、决定后果。
 * 不直接依赖 pi，通过 Host 与 pi 交互，便于测试。各事件的语义见 docs/pi-check-design.pdf 第 4–9 节。
 *
 * 规则按「作用域」运行：一个作用域是一个项目加上它所在的位置（Site）与注册在该项目上的规则集。
 *  - 本机项目：会话开始时的 cwd 所在项目，位置是 LocalSite（原来的行为）。
 *  - 远端项目：经中立协议（Host.remote）连上远端时，按「主机 + 远端项目根目录」各一个，位置是 RemoteSite。
 * 没有远端提供者时只有本机作用域，行为与原来完全相同。
 */

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, posix } from "node:path";
import { randomBytes } from "node:crypto";
import { buildConfirmView, buildRequestsView, type ConfirmView, type Status, quoteArg, type RequestItem, requestCommand, requestsText, ruleSummary, describeWhen, WHEN_TEXT } from "./confirm.ts";
import { matchesAny } from "./glob.ts";
import {
  confirm as confirmRecord,
  dropProjectCopies,
  inspectSource,
  pruneRegistry,
  loadActive,
  projectCopyDir,
  recordPending,
  recordsFor,
  removeRecord,
  resolveCheckDir,
  sourceState,
  type Active,
} from "./registry.ts";
import { nextCron, parseCron } from "./cron.ts";
import { detectProject, isInside, type Project, projectRelative, realPath } from "./project.ts";
import { USER_KEY } from "./store.ts";
import { type DirInfo, type Remote, RemoteError, RemoteSite, remoteProject, REMOTE_CACHE } from "./remote.ts";
import { checkStillValid, localReviewIO, runReview, type ReviewIO, type ReviewResult } from "./review.ts";
import { PiPrintReviewer, type Reviewer } from "./reviewer.ts";
import { clip, clipAll, PER_RULE_LIMIT, substitute, type RunResult, type Vars } from "./runner.ts";
import { matchCommands, programWords, splitArgs, splitCommandWords } from "./shell.ts";
import { combineHashes, LocalSite, type Site, type SiteRun } from "./site.ts";
import type { CheckRequest, RuleSetRecord, Store } from "./store.ts";
import { type Initiator, type TaskInfo, Tasks } from "./tasks.ts";
import { RESERVED_NAMES, type AgentDo, type EventName, type Rule, type RuleSet, type ScriptDo } from "./types.ts";

export const MAX_AGENT_REVIEWS = 3;
export const EDIT_TOOLS = new Set(["write", "edit"]);
export const SHELL_TOOLS = new Set(["bash"]);
const RECENT_LIMIT = 50;

export interface Host {
  isIdle(): boolean;
  hasUI(): boolean;
  /** "tui" | "rpc" | "json" | "print" */
  mode(): string;
  isProjectTrusted(): boolean;
  notify(text: string, level: "info" | "warning" | "error"): void;
  select(title: string, options: string[]): Promise<string | undefined>;
  /** 请用户确认规则集；true 表示确认生效。TUI 中显示成可滚动的列表，其他界面用 confirmText 的纯文本。 */
  confirmRuleSet(view: ConfirmView): Promise<boolean>;
  setStatus(text: string | undefined): void;
  /** 发给 agent 的消息（进入上下文）。wake：agent 空闲时唤醒它。 */
  sendToAgent(text: string, opts: { wake: boolean }): void;
  /** 只给用户看的记录（不进入上下文）。 */
  appendUserEntry(data: UserEntry): void;
  emit(event: string, data: unknown): void;
  /** 执行审查者；不提供时另起 pi -p（PiPrintReviewer） */
  reviewer?: Reviewer;
  /** 远端提供者（中立协议 remote:rpc:*）；不提供或没有回应时当作没有远端 */
  remote?: Remote;
  /** 请用户输入一行文字；prefill 是预填的内容。取消时 undefined */
  input?(title: string, prefill?: string): Promise<string | undefined>;
  /**
   * TUI 中的请求列表（与确认规则集相同的界面）：y 运行、e 编辑参数后运行、n 拒绝、Esc 以后再说。
   * 返回 null 表示当前界面不支持，改用 select 与 input。
   */
  showRequests?(view: ConfirmView, args: readonly (readonly string[])[]): Promise<RequestChoice | null>;
  /**
   * TUI 中的 /check 面板（与确认规则集相同的布局）。每项可用的操作在 section.actions 中。
   * 返回用户选的操作；null 表示当前界面不支持，改用纯文本。
   */
  showOverview?(view: ConfirmView, live: OverviewLive): Promise<OverviewChoice | null>;
}

/** /check 面板中一项可用的操作：key 是按键，label 是底部提示 */
export interface OverviewAction {
  key: string;
  label: string;
}

export type OverviewChoice = { index: number; key: string } | { action: "close" };

/** 面板打开期间的更新：后台任务开始、结束或有新结果时，用新内容重画。返回取消订阅的函数。 */
export type OverviewLive = (onView: (view: ConfirmView) => void) => () => void;

/** 用户在请求列表中的决定 */
export type RequestChoice =
  | { action: "run"; index: number }
  | { action: "edit"; index: number; args: string }
  | { action: "reject"; index: number }
  | { action: "later" };

export interface UserEntry {
  title: string;
  body: string;
  level: "info" | "warning" | "error";
}

export interface Report {
  key: string;
  event: EventName;
  initiator: Initiator;
  verdict: "pass" | "fail" | "error" | "skipped" | ReviewResult["status"];
  output: string;
  at: Date;
  durationMs?: number;
}

/** 一个项目、它所在的位置与注册在它上面的规则集 */
export interface Scope {
  project: Project;
  site: Site;
  active: Map<string, Active>;
  /** tool_result 规则最后一次见到的文件内容（相对路径 → 哈希），用于在停下时补查 */
  seen: Map<string, string>;
  /** 远端：建立时记下现有文件的指纹（后台进行），补查之前等它完成 */
  baseline?: Promise<void>;
  /** 远端：会话开始的规则与过期提醒已处理 */
  started: boolean;
  /** 远端：上次停下以来有过远端操作 */
  dirty: boolean;
  /**
   * 不是 git 仓库、根目录就是 home 或 /：不是一个项目，只是工作时所在的目录。
   * 编辑过的文件照常检查（用户级规则），但从不列出全部文件：不记基线、停下时不补查、不跑定时规则，也不能在这里注册项目规则。
   */
  loose: boolean;
}

/** 不是 git 仓库、根目录是 home 或 / 的目录不是项目 */
function isLoose(project: Project, home: string | undefined): boolean {
  return !project.isGit && (project.root === "/" || (!!home && project.root === home));
}

interface Found {
  scope: Scope;
  active: Active;
  rule: Rule;
  key: string;
}

export interface SettleOutcome {
  /** 交给 agent 的问题；有值时要求继续 */
  message?: string;
  continue: boolean;
}

export type BlockDecision = { block: true; reason: string } | undefined;

type Connected = { connected: true; host: string; cwd: string };
/** 工具所指的主机正在连接、重连时，tool_call 最多等这么久 */
const SELECTED_WAIT_MS = 20_000;

const ruleKey = (name: string, id: string) => `${name}/${id}`;
const tag = "[pi-check]";

function scopeKey(scope: Scope, name: string, id: string): string {
  return scope.project.host ? `${ruleKey(name, id)}@${scope.project.host}` : ruleKey(name, id);
}

/** 启动程序的前缀：解释器、uv run、env 等，以及它们的选项 */
const LAUNCHER = /^(uv|uvx|run|env|exec|time|nohup|bash|sh|zsh|fish|node|deno|bun|python[\d.]*|pypy[\d.]*)$/;

/**
 * 这段命令是否在运行 isTarget 认出的程序：程序是第一个词，或前面只有启动前缀（解释器、uv run 及其选项）。
 * `cat rules/x.py`、`grep … rules/x.py` 这类读文件的命令不算。
 */
function runsProgram(words: string[], isTarget: (w: string) => boolean): boolean {
  for (const w of words) {
    if (isTarget(w)) return true;
    if (w.startsWith("-") || LAUNCHER.test(w.split("/").pop() ?? w)) continue;
    return false;
  }
  return false;
}

/** 唤醒 agent 的那一轮的消息：本轮全部问题放在一起，并说明只有这一轮 */
function roundMessage(parts: string[]): string {
  return (
    `${tag} 停下后的检查与审查发现以下问题。这是这次用户输入后唯一的一轮：请一次处理全部问题，` +
    `处理不了的写明原因告诉用户；之后再有问题，pi-check 只告诉用户，不再让你继续。\n\n${clipAll(parts)}`
  );
}

/** agent 直接运行规则程序时的说明：这条规则由谁、在什么时候运行 */
function directRunReason(f: Found): string {
  const name = f.active.ruleSet.name;
  const id = f.rule.id;
  if (f.rule.when.event === "manual") {
    return f.rule.do.type === "agent"
      ? `这是独立审查 ${name}/${id} 的任务程序，由审查流程调用。发起审查用 check_run（name=${name} id=${id}）。`
      : `这条命令只能由用户运行：/check ${name} ${id} [参数]。需要时用 check_request 请用户运行，并说明理由。`;
  }
  const bg = f.rule.do.type === "script" && f.rule.do.background ? "（后台）" : "";
  return `这是规则 ${name}/${id} 的程序，由 pi-check 自动运行${bg}：${describeWhen(f.rule)}。结果会送给你，不用手动运行；继续工作即可。`;
}

function where(scope: Scope): string {
  return scope.project.host ? `远端 ${scope.project.host}:${scope.project.root}` : scope.project.root;
}

function insidePosix(p: string, dir: string): boolean {
  const rel = posix.relative(dir, p);
  return rel === "" || (!rel.startsWith("..") && !posix.isAbsolute(rel));
}

export class Engine {
  local?: Scope;
  /** 本机项目上已生效的规则集（与 local.active 是同一个对象） */
  readonly active = new Map<string, Active>();
  /** 本次会话遇到过的远端项目：worktreeKey → 作用域 */
  readonly remoteScopes = new Map<string, Scope>();
  private readonly sites = new Map<string, RemoteSite>();
  readonly tasks: Tasks;
  readonly recent: Report[] = [];
  private readonly localSite = new LocalSite();
  private turnEdits = new Map<Scope, Set<string>>();
  /** 本轮远端编辑：到 turn_end 再批量求项目 */
  private remoteEdits: { host: string; path: string; cwd?: string; precheck: boolean }[] = [];
  /** 本轮要告诉 agent 的事（规则没有执行等） */
  private turnNotices: string[] = [];
  /** 执行前已按远端检查过的工具调用 */
  private remoteCalls = new Set<string>();
  /**
   * 用户每次输入后，pi-check 最多让 agent 多做一轮：停下时的检查、后台检查与 agent 发起的审查，
   * 结果攒在 batch 中，等后台任务全部结束后合成一条消息，一次交给 agent。
   */
  private woken = false;
  private batch: string[] = [];
  private agentReviews = 0;
  private askAllowed = new Set<string>();
  private pendingContext: string[] = [];
  private timers: NodeJS.Timeout[] = [];
  private disposed = false;
  private inBeforeSettle = false;
  private offRemote?: () => void;
  /** 远端状态变化后的处理（测试中等它完成） */
  remoteWork: Promise<void> = Promise.resolve();
  /** 正在进行的探测；tool_call 等它完成，免得在探测期间把远端编辑当作本机 */
  private probing?: Promise<unknown>;
  private remoteStarted = false;

  readonly host: Host;
  readonly store: Store;
  private readonly defaultReviewer = new PiPrintReviewer();
  /** 由 pi-subagents 启动的子 agent：只执行保护、tool_call 与 tool_result */
  readonly isChild: boolean;

  constructor(host: Host, store: Store, isChild = false) {
    this.host = host;
    this.store = store;
    this.isChild = isChild;
    this.tasks = new Tasks(() => {
      this.updateStatus();
      this.changed();
      this.scheduleFlush();
    });
    if (host.remote) {
      this.offRemote = host.remote.onChange((s) => {
        for (const site of this.sites.values()) site.invalidate();
        if (s.connected) this.remoteWork = this.remoteWork.then(() => this.onRemoteConnected()).catch(() => {});
        this.updateStatus();
      });
    }
  }

  get project(): Project | undefined {
    return this.local?.project;
  }

  get reviewer(): Reviewer {
    return this.host.reviewer ?? this.defaultReviewer;
  }

  // ── 生命周期 ──────────────────────────────────────────────────────────────

  /** 会话开始：找到项目、加载已确认的规则集、启动定时器、运行 session_start 规则。 */
  async start(cwd: string, reason: string): Promise<void> {
    if (!this.isChild && reason === "startup") {
      const dropped = pruneRegistry(this.store, detectProject);
      const shown = dropped.filter((k) => !k.startsWith("ssh://"));
      if (shown.length) this.host.notify(`pi-check：清掉了 ${shown.length} 个过期的注册（项目已删除或已改为 git 仓库）：${shown.join("、")}`, "info");
    }
    this.setLocal(detectProject(cwd));
    this.probeRemote();
    this.reload();
    const local = this.local as Scope;
    if (this.active.size === 0 && !this.hasRecords(local)) return;
    if (!this.isChild) {
      this.reportUnfinished();
      await this.reportStaleness(local);
      this.startTimers();
    }
    await this.baselineSeen(local);
    if (!this.isChild && reason !== "reload") {
      const parts = await this.runContextRules(local, "session_start");
      this.pendingContext.push(...parts);
    }
    this.updateStatus();
  }

  /**
   * 探测远端提供者：先 ping 再取状态，不阻塞。提供者可能比 pi-check 晚注册，
   * 所以会话开始与每次用户输入时（还没找到提供者时）各探测一次；之后跟踪广播。
   */
  private probeRemote(): void {
    const remote = this.host.remote;
    if (!remote || this.probing) return;
    if (remote.available) {
      // 已经找到提供者（同一个 EventRemote 在会话之间共用）：按当前状态处理
      if (!this.remoteStarted && remote.state().connected) {
        this.remoteStarted = true;
        this.remoteWork = this.remoteWork.then(() => this.onRemoteConnected()).catch(() => {});
      }
      return;
    }
    this.remoteStarted = true;
    const p = (async () => {
      const s = await remote.probe();
      // 探测前已经连上（状态没有变化，不会触发 onChange）
      if (s?.connected) this.remoteWork = this.remoteWork.then(() => this.onRemoteConnected()).catch(() => {});
    })()
      .catch(() => {})
      .finally(() => {
        if (this.probing === p) this.probing = undefined;
      });
    this.probing = p;
  }

  private setLocal(project: Project): void {
    this.local = { project, site: this.localSite, active: this.active, seen: new Map(), started: true, dirty: false, loose: isLoose(project, realPath(homedir(), "/")) };
  }

  /** 重新读取注册记录与快照。 */
  reload(): void {
    if (this.local) this.loadScope(this.local);
    for (const scope of this.remoteScopes.values()) this.loadScope(scope);
  }

  /** 一个项目上的全部规则集：用户级的加上项目自己的。 */
  private records(scope: Scope): Record<string, RuleSetRecord> {
    return recordsFor(this.store, scope.project.repoKey);
  }

  private loadScope(scope: Scope): void {
    scope.active.clear();
    // 用户级规则集是用户自己登记、对所有项目生效的，在没有信任的项目中也生效；项目的只在信任的项目中生效
    const trusted = this.host.isProjectTrusted();
    for (const record of Object.values(this.records(scope))) {
      if (!record.confirmed || (!record.user && !trusted)) continue;
      const loaded = loadActive(this.store, record);
      if ("problem" in loaded) this.tellUser(`规则集 ${record.name} 无法加载`, loaded.problem, "error");
      else scope.active.set(record.name, loaded);
    }
  }

  private hasRecords(scope: Scope | undefined): boolean {
    return !!scope && Object.keys(this.records(scope)).length > 0;
  }

  shutdown(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.offRemote?.();
    for (const t of this.timers) clearTimeout(t);
    this.timers = [];
    const stopped = this.tasks.stopAll();
    if (this.project && stopped.length > 0) {
      this.store.updateState(this.project.worktreeKey, (s) => {
        s.unfinished = stopped.map((t) => ({ key: t.key, kind: t.kind, startedAt: t.startedAt.toISOString() }));
      });
    }
  }

  /** 用户输入开始一次运行时调用。返回要放进上下文的内容（会话开始、压缩之后的规则输出）。 */
  beforeAgentStart(fromUser: boolean): string | undefined {
    this.probeRemote();
    if (fromUser) {
      this.woken = false;
      this.agentReviews = 0;
      this.askAllowed.clear();
    }
    if (this.pendingContext.length === 0) return undefined;
    const text = clipAll(this.pendingContext);
    this.pendingContext = [];
    return text;
  }

  // ── 远端 ────────────────────────────────────────────────────────────────────

  /** 远端已连接时返回主机与远端 cwd；没有提供者或未连接时 undefined（不发任何请求）。 */
  private connected(): Connected | undefined {
    const r = this.host.remote;
    if (!r?.available) return undefined;
    const s = r.state();
    if (!s.connected || !s.host || !s.cwd) return undefined;
    return s as Connected;
  }

  /** 等工具所指的主机连上；超时返回 undefined。 */
  private async waitConnected(host: string): Promise<Connected | undefined> {
    const remote = this.host.remote as Remote;
    const ok = () => {
      const c = this.connected();
      return c && c.host === host ? c : undefined;
    };
    if (ok()) return ok();
    return new Promise((resolve) => {
      const timer = setTimeout(() => done(undefined), SELECTED_WAIT_MS);
      timer.unref?.();
      const off = remote.onChange((s) => {
        if (s.connected ? s.host === host : s.selected === host) return void (s.connected && done(ok()));
        done(undefined); // 改连了别的主机或断开：不再等
      });
      const done = (c: Connected | undefined) => {
        clearTimeout(timer);
        off();
        resolve(c);
      };
    });
  }

  private site(host: string): RemoteSite {
    let site = this.sites.get(host);
    if (!site) {
      site = new RemoteSite(host, this.host.remote as Remote);
      this.sites.set(host, site);
    }
    return site;
  }

  /** 这台主机上有没有注册过规则集。没有时远端操作什么都不做，也不发请求。 */
  private hostHasRecords(host: string): boolean {
    const prefix = `ssh://${host}/`;
    const repos = this.store.readRegistry().repos;
    return Object.keys(repos[USER_KEY] ?? {}).length > 0 || Object.keys(repos).some((k) => k.startsWith(prefix));
  }

  private remoteScope(project: Project, site: RemoteSite): Scope {
    const hit = this.remoteScopes.get(project.worktreeKey);
    if (hit) return hit;
    const scope: Scope = { project, site, active: new Map(), seen: new Map(), started: false, dirty: false, loose: isLoose(project, site.home) };
    this.remoteScopes.set(project.worktreeKey, scope);
    this.loadScope(scope);
    this.prepareRemote(scope);
    if (this.local) this.armTimers(scope);
    return scope;
  }

  /** 新的远端作用域：后台记下现有文件的指纹。 */
  private prepareRemote(scope: Scope): void {
    if (scope.loose) return;
    const globs = this.editGlobs(scope);
    if (globs.length > 0) {
      scope.baseline = (async () => {
        const hashes = await scope.site.hashGlobs(scope.project, globs);
        for (const [rel, h] of Object.entries(hashes)) if (!scope.seen.has(rel)) scope.seen.set(rel, h);
      })().catch(() => {});
    }
  }

  /**
   * 求远端路径所在的项目。一次 exec 还原这些路径的目录与 cwd（按主机和目录缓存）：
   * 项目根目录是 git 顶层；不在 git 中时，在 cwd 之内的文件属于 cwd 这个项目。
   */
  private async locate(
    host: string,
    cwd: string,
    paths: readonly string[],
  ): Promise<{ ok: true; cwdScope?: Scope; items: { abs: string; real: string; scope?: Scope; rel?: string }[] } | { ok: false; error: string }> {
    const site = this.site(host);
    const dirs = paths.map((p) => posix.dirname(p));
    const r = await site.resolvePaths([...dirs, cwd]);
    if (!r.ok) return r;
    const cwdInfo = r.infos.get(cwd) as DirInfo;
    const scopeOf = (info: DirInfo, real: string): Scope | undefined => {
      if (info.top) return this.remoteScope(remoteProject(host, info.top, info.common), site);
      if (!cwdInfo.top && insidePosix(real, cwdInfo.real)) return this.remoteScope(remoteProject(host, cwdInfo.real, undefined), site);
      return undefined;
    };
    const cwdScope = scopeOf(cwdInfo, cwdInfo.real);
    const items = paths.map((abs, i) => {
      const info = r.infos.get(dirs[i] as string) as DirInfo;
      const real = posix.join(info.real, posix.basename(abs));
      const scope = scopeOf(info, real);
      const rel = scope ? posix.relative(scope.project.root, real) : undefined;
      const inside = rel !== undefined && rel !== "" && !rel.startsWith("..") && !posix.isAbsolute(rel);
      return { abs, real, ...(scope && inside ? { scope, rel } : {}) };
    });
    return { ok: true, ...(cwdScope ? { cwdScope } : {}), items };
  }

  /** 远端 cwd 所在的项目；未连接、求不出时 undefined（error 写明原因）。 */
  private async cwdScope(): Promise<{ scope?: Scope; error?: string; conn?: Connected }> {
    const conn = this.connected();
    if (!conn) return {};
    // 这台主机上没有注册任何规则集：不发请求，与没装插件时相同
    if (!this.hostHasRecords(conn.host)) return { conn };
    const r = await this.locate(conn.host, conn.cwd, []);
    if (!r.ok) return { error: r.error, conn };
    return { ...(r.cwdScope ? { scope: r.cwdScope } : {}), conn };
  }

  /** 连上远端（或 cd 到别的目录）：当前远端项目的会话开始规则与过期提醒，只做一次。 */
  private async onRemoteConnected(): Promise<void> {
    if (this.disposed || this.isChild) return;
    const conn = this.connected();
    if (!conn || !this.hostHasRecords(conn.host)) return this.updateStatus();
    const { scope } = await this.cwdScope();
    this.updateStatus();
    if (!scope) return;
    // 预热：确认快照已在远端，之后的 tool_call 只需一次往返
    for (const a of scope.active.values()) {
      if (!a.record.copyToProject && a.ruleSet.rules.some((r) => r.do.type === "script")) void (scope.site as RemoteSite).ensureSnapshot(a);
    }
    if (scope.started || scope.active.size === 0) return;
    scope.started = true;
    await this.reportStaleness(scope);
    const parts = await this.runContextRules(scope, "session_start");
    if (parts.length === 0) return;
    if (this.host.isIdle()) this.pendingContext.push(...parts);
    else this.host.sendToAgent(clipAll(parts), { wake: false });
  }

  // ── tool_call：执行之前，可拦下 ───────────────────────────────────────────

  async toolCall(toolName: string, input: Record<string, unknown>, cwd: string, callId?: string): Promise<BlockDecision> {
    // 探测还没结束：提供者存在时几个微任务内就有回应；没有提供者时不多等（最多 50 毫秒）
    if (this.probing && (EDIT_TOOLS.has(toolName) || SHELL_TOOLS.has(toolName))) {
      await Promise.race([this.probing, new Promise((r) => setTimeout(r, 50).unref())]);
    }
    let conn = this.connected();
    // 工具仍指向一台正在连接、重连的主机：这次调用会在那台主机执行，等它连上再按远端检查，不当作本机操作
    const selected = this.host.remote?.available ? this.host.remote.state().selected : undefined;
    if (!conn && selected && (EDIT_TOOLS.has(toolName) || SHELL_TOOLS.has(toolName)) && this.hostHasRecords(selected)) {
      conn = await this.waitConnected(selected);
      if (!conn) {
        if (callId) this.remoteCalls.add(callId);
        return this.cannotCheck(`在远端 ${selected} 上${EDIT_TOOLS.has(toolName) ? "编辑" : "运行命令"}`, `远端 ${selected} 正在连接或重连，${Math.round(SELECTED_WAIT_MS / 1000)} 秒内没有连上`);
      }
    }
    if (conn && (EDIT_TOOLS.has(toolName) || SHELL_TOOLS.has(toolName))) {
      if (callId) this.remoteCalls.add(callId);
      if (!this.hostHasRecords(conn.host)) return undefined;
      if (EDIT_TOOLS.has(toolName) && typeof input.path === "string") return this.guardRemoteEdit(conn, input.path);
      if (SHELL_TOOLS.has(toolName) && typeof input.command === "string") return this.guardRemoteCommand(conn, input.command);
      return undefined;
    }
    const local = this.local;
    if (!local || (this.active.size === 0 && !this.hasRecords(local))) return undefined;
    if (EDIT_TOOLS.has(toolName) && typeof input.path === "string") return this.guardEdit(input.path, cwd);
    if (SHELL_TOOLS.has(toolName) && typeof input.command === "string") return this.guardCommand(local, input.command, cwd);
    return undefined;
  }

  private async guardEdit(path: string, cwd: string): Promise<BlockDecision> {
    const scope = this.local as Scope;
    const abs = realPath(path, cwd);
    if (isInside(abs, this.store.root)) {
      return { block: true, reason: `${tag} ${path} 是 pi-check 的注册记录或规则快照，只能由用户通过 /check 修改。` };
    }
    for (const record of Object.values(this.records(scope))) {
      if (isInside(abs, record.source)) {
        return {
          block: true,
          reason: `${tag} ${path} 属于规则集 ${record.name} 的规则文件夹，agent 不能修改。认为规则不合理时，向用户提出。`,
        };
      }
    }
    const rel = projectRelative(abs, scope.project.root);
    if (rel === undefined) return undefined;
    return this.guardRel(scope, rel, (a) => isInside(abs, projectCopyDir(scope.project, a.ruleSet.name)));
  }

  /** 远端编辑：按 state.cwd 解析，求远端项目，匹配它的保护与 tool_call 规则。 */
  private async guardRemoteEdit(conn: Connected, path: string): Promise<BlockDecision> {
    const site = this.site(conn.host);
    const abs = site.realPath(path, conn.cwd);
    const loc = await this.locate(conn.host, conn.cwd, [abs]);
    if (!loc.ok) return this.cannotCheck(`编辑远端 ${conn.host} 上的 ${path}`, `求不出远端项目（${loc.error}）`);
    const item = loc.items[0] as (typeof loc.items)[number];
    if (site.home && insidePosix(item.real, `${site.home}/${posix.dirname(REMOTE_CACHE)}`)) {
      return { block: true, reason: `${tag} ${path} 是 pi-check 在远端的规则快照，agent 不能修改。` };
    }
    const { scope, rel } = item;
    if (!scope || rel === undefined || (scope.active.size === 0 && !this.hasRecords(scope))) return undefined;
    return this.guardRel(scope, rel, (a) => a.record.copyToProject && insidePosix(item.real, posix.join(scope.project.root, "checks", a.ruleSet.name)));
  }

  /** 前提条件无法检查（远端不可用等）：与规则程序出错相同，问用户是否放行，无法询问时拦下。 */
  private async cannotCheck(what: string, why: string): Promise<BlockDecision> {
    const msg = `${what}之前，pi-check 的保护与操作前规则没能执行：${why}`;
    if (!this.host.hasUI()) return { block: true, reason: `${tag} ${msg}。无法询问用户，已拦下。这不是你的代码的问题，请告诉用户。` };
    const choice = await this.host.select(`${msg}\n是否放行这次操作？`, ["放行", "拦下"]);
    if (choice === "放行") return undefined;
    return { block: true, reason: `${tag} ${msg}。用户选择拦下。这不是你的代码的问题。` };
  }

  private async guardRel(scope: Scope, rel: string, inCopy: (a: Active) => boolean): Promise<BlockDecision> {
    const shown = scope.project.host ? `${rel}（远端 ${scope.project.host}）` : rel;
    for (const a of scope.active.values()) {
      if (matchesAny(rel, a.ruleSet.protect.deny)) {
        return { block: true, reason: `${tag} ${shown} 受规则集 ${a.ruleSet.name} 保护（protect.deny），agent 不能编辑。` };
      }
    }
    for (const a of scope.active.values()) {
      const copy = a.record.copyToProject && inCopy(a);
      const ask = matchesAny(rel, a.ruleSet.protect.ask);
      if (!copy && !ask) continue;
      const why = copy ? `规则集 ${a.ruleSet.name} 在项目中的规则副本` : `规则集 ${a.ruleSet.name} 要求编辑前先问用户`;
      const decision = await this.askUser(scope, rel, why);
      if (decision) return decision;
    }
    return this.runToolCallRules(
      [...this.rules(scope, "tool_call")].filter((f) => f.rule.when.event === "tool_call" && !!f.rule.when.edit && matchesAny(rel, f.rule.when.edit)).map((f) => ({ f, extra: { files: [rel] } })),
    );
  }

  private async askUser(scope: Scope, rel: string, why: string): Promise<BlockDecision> {
    const key = `${scope.project.worktreeKey}\0${rel}`;
    const shown = scope.project.host ? `${rel}（远端 ${scope.project.host}）` : rel;
    if (this.askAllowed.has(key)) return undefined;
    if (!this.host.hasUI()) {
      return { block: true, reason: `${tag} 编辑 ${shown} 需要用户同意（${why}），当前无法询问用户，已拦下。` };
    }
    const choice = await this.host.select(`agent 要编辑 ${shown}\n${why}。是否允许？`, ["允许", "拒绝"]);
    if (choice === "允许") {
      this.askAllowed.add(key);
      return undefined;
    }
    return { block: true, reason: `${tag} 用户没有同意编辑 ${shown}（${why}）。` };
  }

  private async guardRemoteCommand(conn: Connected, command: string): Promise<BlockDecision> {
    const { scope, error } = await this.cwdScope();
    if (error) return this.cannotCheck(`在远端 ${conn.host} 运行命令`, `求不出远端项目（${error}）`);
    if (!scope || (scope.active.size === 0 && !this.hasRecords(scope))) return undefined;
    return this.guardCommand(scope, command, conn.cwd);
  }

  private async guardCommand(scope: Scope, command: string, cwd: string): Promise<BlockDecision> {
    const direct = this.ruleProgramCommand(command, cwd, scope);
    if (direct) return { block: true, reason: `${tag} ${directRunReason(direct)}` };
    const runs: { f: Found; extra: Partial<Vars> }[] = [];
    for (const f of this.rules(scope, "tool_call")) {
      const when = f.rule.when;
      if (when.event !== "tool_call" || !when.command) continue;
      for (const segment of matchCommands(command, when.command, when.unless)) runs.push({ f, extra: { command: segment } });
    }
    return this.runToolCallRules(runs);
  }

  /**
   * agent 直接运行规则程序时，返回对应的规则：
   * - 只由用户执行的规则（manual + script）：按 run 认出（含不在规则文件夹中的程序）；
   * - 自动运行的规则（其余时机）与独立审查的 prompt 命令：只认规则文件夹中的程序（{here}/…），
   *   不拦 run 中引用的通用工具（如 ruff、pytest），agent 开发时仍能使用它们。
   */
  ruleProgramCommand(command: string, cwd: string, scope: Scope | undefined = this.local): Found | undefined {
    if (!scope) return undefined;
    const site = scope.site;
    const commands = splitCommandWords(command).map(programWords).filter((w) => w.length > 0);
    // 跟踪同一段命令中的 cd，让 `cd checks/x && python rules/decide.py` 也能认出来
    const cwds: string[] = [];
    let dir = cwd;
    for (const words of commands) {
      cwds.push(dir);
      if (words[0] === "cd" && words[1] && !words[1].includes("$(…)")) dir = site.realPath(words[1], dir);
    }
    const all = [...scope.active.values()].flatMap((active) => active.ruleSet.rules.map((rule) => ({ scope, active, rule, key: scopeKey(scope, active.ruleSet.name, rule.id) })));
    // 只由用户执行的规则优先：同一个程序既是自动规则又是手动规则时，按更严格的说明
    const userOnly = (f: Found) => f.rule.when.event === "manual" && f.rule.do.type === "script";
    for (const f of [...all.filter(userOnly), ...all.filter((f) => !userOnly(f))]) {
      const run = f.rule.do.type === "script" ? f.rule.do.run : typeof f.rule.do.prompt === "string" ? [] : f.rule.do.prompt;
      const scriptArg = run.find((a) => a.startsWith("{here}/"));
      if (scriptArg) {
        const rel = scriptArg.slice("{here}/".length);
        const targets = new Set(site.ruleDirs(f.active, scope.project).map((d) => site.realPath(join(d, rel), "/")));
        for (const [k, words] of commands.entries()) {
          const at = cwds[k] ?? cwd;
          if (runsProgram(words, (w) => !w.includes("$(…)") && targets.has(site.realPath(w, at)))) return f;
        }
      } else if (userOnly(f)) {
        const argv = substitute(run, this.vars(f));
        for (const words of commands) {
          for (let i = 0; i + argv.length <= words.length; i++) {
            if (argv.every((a, j) => words[i + j] === a)) return f;
          }
        }
      }
    }
    return undefined;
  }

  /** 运行 tool_call 规则：同一位置的规则合并成一次运行（远端一次 exec）。 */
  private async runToolCallRules(runs: { f: Found; extra: Partial<Vars> }[]): Promise<BlockDecision> {
    const scripts = runs.filter((r) => r.f.rule.do.type === "script");
    if (scripts.length === 0) return undefined;
    const results = await this.runScriptRules(scripts.map((r) => ({ ...r, initiator: "hook" as const })));
    const reasons: string[] = [];
    for (const [i, { f }] of scripts.entries()) {
      const res = results[i] as RunResult;
      if (res.verdict === "fail") reasons.push(`${tag} 规则 ${f.key} 拦下了这次操作：\n${clip(res.output, PER_RULE_LIMIT)}`);
      if (res.verdict === "error") {
        const msg = `规则 ${f.key} ${res.notRun ? "没能运行" : "自己出错"}：${clip(res.output, 500)}`;
        if (!this.host.hasUI()) {
          reasons.push(`${tag} ${msg}。无法询问用户，已拦下。这不是你的代码的问题，请告诉用户。`);
          continue;
        }
        const choice = await this.host.select(`${msg}\n是否放行这次操作？`, ["放行", "拦下"]);
        if (choice !== "放行") reasons.push(`${tag} ${msg}。用户选择拦下。这不是你的代码的问题。`);
      }
    }
    return reasons.length ? { block: true, reason: reasons.join("\n\n") } : undefined;
  }

  // ── tool_result：编辑之后，每轮合并一次 ─────────────────────────────────────

  toolResult(toolName: string, input: Record<string, unknown>, isError: boolean, cwd: string, details?: unknown, callId?: string): void {
    const sshHost = (details as { sshHost?: unknown } | undefined)?.sshHost;
    if (typeof sshHost === "string" && sshHost) return this.remoteToolResult(sshHost, toolName, input, isError, callId);
    if (!this.local || isError || !EDIT_TOOLS.has(toolName) || typeof input.path !== "string") return;
    const rel = projectRelative(realPath(input.path, cwd), this.local.project.root);
    if (rel !== undefined) this.addTurnEdit(this.local, rel);
  }

  private addTurnEdit(scope: Scope, rel: string): void {
    let set = this.turnEdits.get(scope);
    if (!set) this.turnEdits.set(scope, (set = new Set()));
    set.add(rel);
  }

  /** 远端执行的工具结果（带 details.sshHost）。远端编辑到 turn_end 再批量求项目并运行规则。 */
  private remoteToolResult(sshHost: string, toolName: string, input: Record<string, unknown>, isError: boolean, callId?: string): void {
    // 只标记命令所在目录的项目：命令在别的目录执行时，与其他项目无关
    const at = this.connected();
    if (at?.host === sshHost) {
      for (const scope of this.remoteScopes.values()) if (scope.project.host === sshHost && insidePosix(at.cwd, scope.project.root)) scope.dirty = true;
    }
    const precheck = !!callId && this.remoteCalls.delete(callId);
    if (isError || !EDIT_TOOLS.has(toolName) || typeof input.path !== "string") return;
    // 这台主机上没有注册任何规则集：与本机未注册时相同，什么都不做
    if (!this.hostHasRecords(sshHost)) return;
    const conn = this.connected();
    this.remoteEdits.push({ host: sshHost, path: input.path, ...(conn?.host === sshHost ? { cwd: conn.cwd } : {}), precheck });
  }

  /** 一轮结束：把这一轮改过的文件一次传给 tool_result 规则。返回给 agent 的问题。 */
  async turnEnd(): Promise<string | undefined> {
    const edits = this.turnEdits;
    this.turnEdits = new Map();
    const remote = this.remoteEdits;
    this.remoteEdits = [];
    const notices = this.turnNotices;
    this.turnNotices = [];
    if (remote.length > 0) await this.collectRemoteEdits(remote, edits, notices);
    const parts: string[] = [];
    for (const [scope, files] of edits) {
      const msg = await this.runEditRules(scope, [...files], "hook");
      if (msg) parts.push(msg.replace(`${tag} `, ""));
    }
    parts.push(...notices);
    return parts.length ? `${tag} ${clipAll(parts)}` : undefined;
  }

  /**
   * 按主机批量求远端编辑所在的项目，归入各自的作用域。拿不到远端状态或求不出项目时，
   * 明确告诉 agent 这些编辑没有经过检查（不能当作合格）。
   */
  private async collectRemoteEdits(remote: typeof this.remoteEdits, edits: Map<Scope, Set<string>>, notices: string[]): Promise<void> {
    if (remote.some((e) => !e.cwd) && this.host.remote && !this.connected()) await this.host.remote.probe().catch(() => undefined);
    const byHost = new Map<string, typeof remote>();
    for (const e of remote) byHost.set(e.host, [...(byHost.get(e.host) ?? []), e]);
    for (const [host, list] of byHost) {
      const conn = this.connected();
      const names = list.map((e) => e.path).join("、");
      if (!conn || conn.host !== host) {
        const why = !this.host.remote?.available
          ? "没有远端提供者回应（pi-check 不知道远端的状态，无法在远端运行规则）"
          : conn
            ? `当前连接的是 ${conn.host}，不是 ${host}`
            : "远端此刻没有连接（连接中、重连中或已断开）";
        notices.push(`远端 ${host} 上编辑的 ${names} 没有经过 pi-check 规则检查：${why}。这不是你的代码的问题；请告诉用户，需要时连上后重新检查。`);
        continue;
      }
      const site = this.site(host);
      const abs = list.map((e) => site.realPath(e.path, e.cwd ?? conn.cwd));
      const loc = await this.locate(host, conn.cwd, abs);
      if (!loc.ok) {
        notices.push(`远端 ${host} 上编辑的 ${names} 没有经过 pi-check 规则检查：求不出远端项目（${loc.error}）。这不是你的代码的问题，请告诉用户。`);
        continue;
      }
      for (const [i, item] of loc.items.entries()) {
        if (!item.scope || item.rel === undefined) continue;
        const set = edits.get(item.scope) ?? new Set<string>();
        edits.set(item.scope, set);
        item.scope.dirty = true;
        set.add(item.rel);
        if (!(list[i] as (typeof list)[number]).precheck && this.hasGuards(item.scope, item.rel)) {
          notices.push(`远端 ${host} 上的 ${item.rel} 在编辑之前没有按远端检查（当时 pi-check 不知道已连上远端），保护与操作前规则没有执行。请告诉用户核对这次编辑。`);
        }
      }
    }
  }

  /** 这个文件有没有保护或 tool_call edit 规则 */
  private hasGuards(scope: Scope, rel: string): boolean {
    for (const a of scope.active.values()) {
      if (matchesAny(rel, a.ruleSet.protect.deny) || matchesAny(rel, a.ruleSet.protect.ask)) return true;
      if (a.ruleSet.rules.some((r) => r.when.event === "tool_call" && !!r.when.edit && matchesAny(rel, r.when.edit))) return true;
    }
    return false;
  }

  /**
   * 对一批文件运行 tool_result 规则。前台规则合并运行（远端一次 exec），问题合并返回；后台规则完成后再送达。
   * known：已经求出的文件指纹，用来记为已检查，省一次求指纹。
   */
  private async runEditRules(scope: Scope, files: string[], initiator: Initiator, known?: Record<string, string>): Promise<string | undefined> {
    const problems: string[] = [];
    const fg: { f: Found; extra: Partial<Vars>; initiator: Initiator }[] = [];
    for (const f of this.rules(scope, "tool_result")) {
      const when = f.rule.when;
      if (when.event !== "tool_result" || f.rule.do.type !== "script") continue;
      const matched = files.filter((p) => matchesAny(p, when.edit));
      if (matched.length === 0) continue;
      if (f.rule.do.background) {
        this.startBackgroundScript(f, { files: matched }, initiator, () => this.fingerprint(scope, matched));
        continue;
      }
      fg.push({ f, extra: { files: matched }, initiator });
    }
    const hashing = known ? Promise.resolve(known) : scope.site.hashFiles(scope.project, files).catch(() => undefined);
    const [results, hashes] = await Promise.all([this.runScriptRules(fg), hashing]);
    for (const [i, { f }] of fg.entries()) {
      const res = results[i] as RunResult;
      if (res.verdict === "fail") problems.push(`规则 ${f.key} 发现问题：\n${res.output}`);
      if (res.verdict === "error") {
        this.reportRuleError(f.key, res);
        if (res.notRun) problems.push(`规则 ${f.key} 没有执行（${res.notRun}），${files.length > 1 ? "这些文件" : "这个文件"}没有经过检查。这不是你的代码的问题，请告诉用户。`);
      }
    }
    if (hashes) for (const rel of files) if (hashes[rel] !== undefined) scope.seen.set(rel, hashes[rel] as string);
    return problems.length ? `${tag} ${clipAll(problems)}` : undefined;
  }

  // ── agent_settled：准备停下时，可续跑 ───────────────────────────────────────

  async beforeSettle(): Promise<SettleOutcome> {
    if (this.isChild) return { continue: false };
    const scopes = [this.local, ...this.remoteScopes.values()].filter((s): s is Scope => !!s && s.active.size > 0);
    if (scopes.length === 0) return { continue: false };
    this.inBeforeSettle = true;
    try {
      const problems: string[] = [];
      for (const scope of scopes) await this.settleScope(scope, problems);
      // pi -p 跑完就退出，所以停下之前等后台任务结束；结果以 steer 送达，必要时继续
      if (this.host.mode() === "print" || this.host.mode() === "json") await this.tasks.whenIdle();

      this.batch.push(...problems);
      // 后台任务还在运行：先停下，等它们结束后把全部结果合成一条消息
      if (this.batch.length === 0 || this.tasks.list().length > 0) return this.settledResult({ continue: false });
      const parts = this.batch;
      this.batch = [];
      if (!this.woken) {
        this.woken = true;
        return this.settledResult({ message: roundMessage(parts), continue: true });
      }
      this.tellUser("停下时的检查仍不合格（本轮已让 agent 多做过一轮，不再要求它继续）", clipAll(parts), "warning");
      return this.settledResult({ continue: false });
    } finally {
      this.inBeforeSettle = false;
      this.scheduleFlush();
    }
  }

  /** 后台任务全部结束、agent 已停下时，把攒下的结果一次交给 agent（每次用户输入后最多唤醒一次）。 */
  private scheduleFlush(): void {
    // 任务结束时，同一规则合并的重跑在 onChange 之后才启动，所以晚一拍再看
    setTimeout(() => this.flush(), 0);
  }

  private flush(): void {
    if (this.disposed || this.inBeforeSettle || this.batch.length === 0 || this.tasks.list().length > 0) return;
    const parts = this.batch;
    this.batch = [];
    if (!this.host.isIdle()) {
      this.host.sendToAgent(clipAll(parts.map((p) => `${tag} ${p}`)), { wake: false });
      return;
    }
    if (!this.woken) {
      this.woken = true;
      this.host.sendToAgent(roundMessage(parts), { wake: true });
      return;
    }
    this.host.sendToAgent(clipAll(parts.map((p) => `${tag} ${p}`)), { wake: false });
    this.tellUser("检查与审查的结果（本轮已让 agent 多做过一轮，未唤醒；发一句话让它继续）", clipAll(parts), "warning");
  }

  private async settleScope(scope: Scope, problems: string[]): Promise<void> {
    if (scope.loose) return;
    if (scope.project.host) {
      if (!scope.dirty) return;
      const conn = this.connected();
      if (!conn || conn.host !== scope.project.host) {
        this.tellUser("远端项目停下时的检查没有执行", `${where(scope)}\n远端此刻没有连接。连上后，下次停下时再检查。`, "warning");
        return;
      }
      scope.dirty = false;
    }
    const editGlobs = this.editGlobs(scope);
    const settled = [...this.rules(scope, "agent_settled")];
    const changedGlobs = settled.flatMap((f) => (f.rule.when.event === "agent_settled" ? (f.rule.when.changed ?? []) : []));
    let all: Record<string, string>;
    try {
      all = await scope.site.hashGlobs(scope.project, [...new Set([...editGlobs, ...changedGlobs])]);
    } catch (error) {
      if (scope.project.host) scope.dirty = true;
      const why = error instanceof RemoteError ? error.message : String(error);
      this.tellUser("远端项目停下时的检查没有执行", `${where(scope)}\n${why}`, "warning");
      this.host.sendToAgent(`${tag} ${where(scope)} 停下时的检查没有执行：${why}。这不是你的代码的问题。`, { wake: false });
      return;
    }
    await scope.baseline;
    // 用脚本生成的文件不经过编辑工具：找出内容变了、还没检查过的文件，合并补查一次 edit 规则
    const unseen = Object.keys(all).filter((rel) => matchesAny(rel, editGlobs) && all[rel] !== "-" && scope.seen.get(rel) !== all[rel]);
    if (unseen.length > 0) {
      const msg = await this.runEditRules(scope, unseen, "hook", all);
      if (msg) problems.push(msg.replace(`${tag} `, ""));
    }
    const fg: { f: Found; extra: Partial<Vars>; current?: Record<string, string> }[] = [];
    for (const f of settled) {
      const when = f.rule.when;
      if (when.event !== "agent_settled") continue;
      const changed = when.changed ? this.changedSincePass(scope, f.key, when.changed, all) : undefined;
      if (changed && changed.changed.length === 0) continue;
      const extra = changed ? { files: changed.changed } : {};
      if (f.rule.do.type === "agent") {
        this.startReview(f, "hook");
        continue;
      }
      if (f.rule.do.background) {
        this.startBackgroundScript(f, extra, "hook", () => (when.changed ? this.fingerprintGlobs(scope, when.changed) : Promise.resolve("")), changed?.current);
        continue;
      }
      fg.push({ f, extra, ...(changed ? { current: changed.current } : {}) });
    }
    const results = await this.runScriptRules(fg.map((r) => ({ ...r, initiator: "hook" as const })));
    for (const [i, { f, current }] of fg.entries()) {
      const res = results[i] as RunResult;
      if (res.verdict === "pass" && current) this.savePass(scope, f.key, current);
      if (res.verdict === "fail") problems.push(`规则 ${f.key} 不合格：\n${res.output}`);
      if (res.verdict === "error") this.reportRuleError(f.key, res);
    }
  }

  private settledResult(outcome: SettleOutcome): SettleOutcome {
    this.host.emit("pi-check:settled", {
      continue: outcome.continue,
      background: this.tasks.list().map((t) => ({ key: t.key, kind: t.kind, startedAt: t.startedAt.toISOString() })),
    });
    return outcome;
  }

  /** agent 已停下（包括中断）。中断时 pi 不触发 agent_before_settle，这里补发通知。 */
  settled(aborted: boolean): void {
    if (aborted && !this.isChild && this.anyActive()) this.settledResult({ continue: false });
  }

  private anyActive(): boolean {
    return this.active.size > 0 || [...this.remoteScopes.values()].some((s) => s.active.size > 0);
  }

  // ── session_compact ─────────────────────────────────────────────────────────

  async compacted(): Promise<void> {
    if (this.isChild) return;
    const parts: string[] = [];
    if (this.local) parts.push(...(await this.runContextRules(this.local, "session_compact")));
    const { scope } = await this.cwdScope();
    if (scope) parts.push(...(await this.runContextRules(scope, "session_compact")));
    if (parts.length === 0) return;
    if (this.host.isIdle()) this.pendingContext.push(...parts);
    else this.host.sendToAgent(clipAll(parts), { wake: false });
  }

  /** 运行 session_start / session_compact 规则：不判断，输出放进上下文。出错只告诉用户。 */
  private async runContextRules(scope: Scope, event: "session_start" | "session_compact"): Promise<string[]> {
    const fs = [...this.rules(scope, event)].filter((f) => f.rule.do.type === "script");
    const results = await this.runScriptRules(fs.map((f) => ({ f, extra: {}, initiator: "hook" as const })));
    const parts: string[] = [];
    for (const [i, f] of fs.entries()) {
      const res = results[i] as RunResult;
      if (res.verdict === "error") this.reportRuleError(f.key, res);
      else if (res.output.trim()) parts.push(`${tag} ${f.key}：\n${res.output.trim()}`);
    }
    return parts;
  }

  // ── 后台任务与结果送达 ──────────────────────────────────────────────────────

  /**
   * 后台运行一条 script 规则。开始时记下所查内容，完成时再核对，不一致就丢弃结果并重跑。
   * 合格时不出声；不合格时按发起者送达。
   */
  private startBackgroundScript(
    f: Found,
    extra: Partial<Vars>,
    initiator: Initiator,
    fingerprint: () => Promise<string>,
    passFiles?: Record<string, string>,
    extraArgs?: string[],
    after?: (res: RunResult | "aborted") => void,
  ): void {
    this.tasks.start(f.key, "script", initiator, async (signal) => {
      const before = await fingerprint().catch(() => "?");
      const res = await this.runScriptRule(f, extra, initiator, signal, extraArgs);
      if (this.disposed) return;
      if (signal.aborted) return after?.("aborted");
      const now = await fingerprint().catch(() => "?");
      if (before !== now && before !== "?") {
        this.record(f, initiator, "skipped", "运行期间内容改过，结果作废，自动重跑");
        this.startBackgroundScript(f, extra, initiator, fingerprint, undefined, extraArgs, after);
        return;
      }
      if (res.verdict === "pass" && passFiles) this.savePass(f.scope, f.key, passFiles);
      this.deliverScript(f, initiator, res);
      after?.(res);
    });
  }

  private deliverScript(f: Found, initiator: Initiator, res: RunResult): void {
    if (initiator === "user") {
      const level = res.verdict === "pass" ? "info" : res.verdict === "fail" ? "warning" : "error";
      const title = { pass: "完成", fail: "不合格", error: "出错" }[res.verdict];
      this.tellUser(`/check ${f.active.ruleSet.name} ${f.rule.id}：${title}`, res.output || "（没有输出）", level);
      return;
    }
    if (res.verdict === "error") return this.reportRuleError(f.key, res);
    if (res.verdict !== "fail") return;
    const text = `后台检查 ${f.key} 发现问题：\n${clip(res.output, PER_RULE_LIMIT)}`;
    if (initiator === "timer") {
      // agent 在工作时提醒它，空闲时只告诉用户
      if (!this.host.isIdle()) this.host.sendToAgent(`${tag} ${text}`, { wake: false });
      else this.tellUser(`定时检查 ${f.key} 不合格`, res.output, "warning");
      return;
    }
    this.deliverToAgent(text);
  }

  /**
   * 送给 agent：在工作时下一步之前送到；停下时（或正在停下）攒进 batch，
   * 后台任务全部结束后与其他结果合成一条消息，一次唤醒它（见 flush）。
   */
  private deliverToAgent(text: string): void {
    if (this.disposed) return;
    if (!this.host.isIdle() && !this.inBeforeSettle) {
      this.host.sendToAgent(`${tag} ${text}`, { wake: false });
      return;
    }
    this.batch.push(text);
    this.scheduleFlush();
  }

  /** 审查所在的位置：本机项目目录，或远端项目（prompt 与 output 在远端，审查者读本机镜像） */
  private reviewIO(f: Found): ReviewIO {
    const output = (f.rule.do as AgentDo).output;
    const site = f.scope.site;
    return site instanceof RemoteSite ? site.reviewIO(f.scope.project, output, f.active) : localReviewIO(f.scope.project.root, output);
  }

  /** 启动一次独立审查。返回给发起者的状态。 */
  /** passFiles：定时审查开始时 changed 所匹配文件的指纹；审查完成或仍然有效时记为基线，内容不变就不再启动。 */
  startReview(f: Found, initiator: Initiator, passFiles?: Record<string, string>): "started" | "running" {
    const project = f.scope.project;
    if (this.tasks.isRunning(f.key) || this.store.reviewLockHolder(project.worktreeKey)) return "running";
    const info = this.tasks.start(f.key, "review", initiator, async (signal, task) => {
      const owner = `${f.key}#${task.id}`;
      if (!this.store.acquireReviewLock(project.worktreeKey, owner)) {
        this.deliverReview(f, initiator, { status: "error", message: "本 worktree 已有一个审查在运行，这次没有启动。" });
        return;
      }
      try {
        const start = Date.now();
        const res = await runReview({
          action: f.rule.do as AgentDo,
          vars: this.vars(f),
          signal,
          reviewer: this.reviewer,
          label: f.key,
          saveDir: this.store.reviewsDir(project.worktreeKey),
          io: this.reviewIO(f),
        });
        this.record(f, initiator, res.status, res.message, Date.now() - start);
        if (passFiles && (res.status === "written" || res.status === "valid")) this.savePass(f.scope, f.key, passFiles);
        if (!this.disposed) this.deliverReview(f, initiator, res);
      } finally {
        this.store.releaseReviewLock(project.worktreeKey, owner);
      }
    });
    return info ? "started" : "running";
  }

  private deliverReview(f: Found, initiator: Initiator, res: ReviewResult): void {
    if (res.status === "aborted") return;
    const output = (f.rule.do as AgentDo).output;
    const ok = res.status === "written" || res.status === "valid";
    if (initiator === "timer" && res.status === "valid") return; // 定时检查发现无事可做：不打扰
    if (initiator === "user" || initiator === "timer") {
      this.tellUser(`审查 ${f.key}`, res.message, ok ? "info" : "warning");
      return;
    }
    const next = res.status === "written" ? `请读 ${output} 并处理其中的意见。` : res.status === "stale" ? "需要时重新发起审查。" : "";
    this.deliverToAgent(`独立审查 ${f.key}：${res.message}${next ? `\n${next}` : ""}`);
  }

  // ── check_run：agent 发起独立审查 ─────────────────────────────────────────

  async agentRunReview(name: string, id: string, signal?: AbortSignal): Promise<string> {
    if (this.isChild) return "子 agent 不能发起审查，由主 agent 发起。";
    const conn = this.connected();
    let scope = this.local;
    if (conn) {
      const r = await this.cwdScope();
      if (r.scope?.active.has(name)) scope = r.scope;
      else if (r.error && this.hostHasRecords(conn.host)) return `没有开始：求不出远端 ${conn.host} 上的项目（${r.error}）。这不是你的代码的问题，请告诉用户。`;
    }
    const f = this.find(scope, name, id);
    if (typeof f === "string") return f;
    if (f.rule.do.type !== "agent" || f.rule.when.event !== "manual") {
      return `规则 ${f.key} 不是可由 agent 发起的审查（需要 event = "manual" 且 type = "agent"）。`;
    }
    const project = f.scope.project;
    if (this.tasks.isRunning(f.key) || this.store.reviewLockHolder(project.worktreeKey)) {
      return "正在审查：本 worktree 已有一个审查在运行，完成后会通知你，不要反复查询。";
    }
    if (this.agentReviews >= MAX_AGENT_REVIEWS) {
      return `已达上限：用户这次输入后你已发起 ${MAX_AGENT_REVIEWS} 次审查。请把情况告诉用户，由用户决定。`;
    }
    const check = await checkStillValid(f.rule.do, this.vars(f), signal ?? new AbortController().signal, this.reviewIO(f));
    if (check.error) {
      this.reportRuleError(f.key, { verdict: "error", output: check.error, code: null, timedOut: false, durationMs: 0 });
      return `没有开始：规则 ${f.key} 的 prompt 命令出错，已告诉用户。这不是你的代码的问题。`;
    }
    if (check.valid) return `仍然有效：现有审查不需要重做。${check.summary ? `\n${check.summary}` : ""}`;
    this.agentReviews++;
    const state = this.startReview(f, "agent");
    if (state === "running") return "正在审查：完成后会通知你，不要反复查询。";
    return `已开始：审查在后台运行，结果写入 ${f.rule.do.output}。先去做不改变所查内容的工作，不要等待或反复查询；完成后会通知你。`;
  }

  // ── /check 命令 ─────────────────────────────────────────────────────────────

  async command(args: string): Promise<void> {
    const words = splitArgs(args.trim());
    const [first, second, ...rest] = words;
    if (!first) return this.showOverview();
    if (first === "confirm") return void (await this.confirmCommand(second));
    if (first === "remove") return this.removeCommand(second);
    if (first === "global") return this.globalCommand(second, rest);
    if (first === "stop") return this.stopCommand(second, rest[0]);
    if (first === "requests" && !second) return this.requestsCommand();
    if (!second) return this.showOverview(first);
    return this.manualCommand(first, second, rest);
  }

  /** 用户命令作用的项目：连上远端且远端项目注册了这个名字（或不指定名字）时是远端项目，否则本机。 */
  private async commandScope(name?: string): Promise<Scope | undefined> {
    const { scope } = await this.cwdScope();
    if (scope && (!name || this.records(scope)[name])) return scope;
    return this.local;
  }

  /** /check：TUI 中是可交互的面板，其他界面是纯文本 */
  private async showOverview(only?: string): Promise<void> {
    if (!this.local) return this.host.notify("pi-check：还没有项目", "warning");
    if (this.host.hasUI() && this.host.showOverview && !only) {
      for (;;) {
        const panel = await this.overviewPanel();
        const choice = await this.host.showOverview(panel.view, (onView) => {
          const fn = () => void this.overviewPanel().then((p) => {
            panel.run = p.run;
            onView(p.view);
          });
          this.changeListeners.add(fn);
          return () => this.changeListeners.delete(fn);
        });
        if (choice === null) break; // 不支持面板：退回纯文本
        if ("action" in choice) return;
        const act = panel.run[choice.index]?.[choice.key];
        if (!act) return;
        const again = await act();
        if (!again) return;
      }
    }
    return this.overviewText(only);
  }

  /** 面板的内容：待决定的请求、规则集、后台任务、最近结果。run[i][key] 执行第 i 项的操作，返回 true 时重新打开面板。 */
  private async overviewPanel(): Promise<{ view: ConfirmView; run: Record<string, () => Promise<boolean>>[] }> {
    const sections: ConfirmView["sections"] = [];
    const run: Record<string, () => Promise<boolean>>[] = [];
    const add = (sec: ConfirmView["sections"][number], acts: [OverviewAction, () => Promise<boolean>][] = []) => {
      sections.push({ ...sec, ...(acts.length ? { actions: acts.map(([a]) => a) } : {}) });
      run.push(Object.fromEntries(acts.map(([a, f]) => [a.key, f])));
    };
    const { scope: remote, error, conn } = await this.cwdScope();
    const scopes: Scope[] = [];
    if (remote) scopes.push(remote);
    for (const s of this.remoteScopes.values()) if (s !== remote && this.hasRecords(s)) scopes.push(s);
    scopes.push(this.local as Scope);

    const requests = this.pendingRequests();
    if (requests.length) {
      const first = requests[0] as (typeof requests)[number];
      add(
        {
          group: "待你决定",
          status: { icon: "⚠", text: "待决定", tone: "warning" },
          label: `${requests.length} 个请求`,
          when: "请求",
          summary: `${first.req.name} ${first.req.ruleId}：${first.req.reason.split("\n")[0]}${requests.length > 1 ? ` 等 ${requests.length} 个` : ""}`,
          body: requests.map((p, i) => `${i + 1}. ${requestCommand(p.req.name, p.req.ruleId, p.req.args)}\n   理由：${p.req.reason}`).join("\n\n"),
          attention: true,
        },
        [[{ key: "enter", label: "Enter 处理" }, async () => (await this.requestsCommand(), true)]],
      );
    }
    if (conn && error) add({ group: "待你决定", status: { icon: "✗", text: "出错", tone: "error" }, label: "远端", when: conn.host, summary: "求不出远端项目", body: error, attention: true });

    // 用户级规则集：对所有项目生效，只列一次；详情写明在哪些项目中生效
    const userRecords = Object.values(this.store.repo(USER_KEY)).map((r) => ({ ...r, user: true }));
    for (const record of userRecords) {
      const live = scopes.filter((sc) => sc.active.get(record.name)?.record.user);
      const shadowed = scopes.filter((sc) => this.store.repo(sc.project.repoKey)[record.name]);
      const where_ = [
        "范围：所有项目，本机与远端都一样",
        ...(live.length ? ["本会话中生效于：", ...live.map((sc) => `  • ${place(sc)} ${shortHome(sc.project.root)}${sc.loose ? "（不是项目，只检查编辑过的文件）" : ""}`)] : []),
        ...(shadowed.length ? ["被项目中的同名规则集取代：", ...shadowed.map((sc) => `  • ${place(sc)} ${shortHome(sc.project.root)}`)] : []),
      ];
      const { section, acts } = await this.recordSection(live[0] ?? (this.local as Scope), record, where_);
      add({ ...section, group: "用户级 · 所有项目", when: "用户级" }, acts);
    }

    // 每个项目：只列它自己注册的规则集
    for (const scope of scopes) {
      const records = Object.values(this.store.repo(scope.project.repoKey));
      const group = `${place(scope)} · ${shortHome(scope.project.root)}`;
      if (records.length === 0) {
        // 只为当前所在的项目写一行「没有」，其他没有项目规则的位置不占行（用户级那一项已写明在哪里生效）
        if (scope !== scopes[0] || scope.loose) continue;
        const body = `项目：${where(scope)}\n\n注册：让 agent 按 skill 调用 check_register。${userRecords.length ? "\n上面的用户级规则集仍对这里生效。" : ""}`;
        add({ group, status: { icon: "○", text: "没有", tone: "muted" }, label: "（没有项目规则）", summary: "本项目没有注册规则", body });
        continue;
      }
      for (const record of records) {
        const { section, acts } = await this.recordSection(scope, record, [`项目：${where(scope)}`]);
        add({ ...section, group, when: "项目" }, acts);
      }
    }

    for (const t of this.tasks.list()) {
      const [name, id] = t.key.replace(/@.*$/, "").split("/") as [string, string];
      add(
        {
          group: "运行中",
          status: { icon: "●", text: "运行中", tone: "accent" },
          label: t.key,
          when: elapsedShort(t.startedAt),
          summary: t.kind === "review" ? "独立审查" : "规则程序",
          body: `开始于 ${t.startedAt.toLocaleTimeString()}，已运行 ${elapsed(t.startedAt)}\n发起：${t.initiator}`,
        },
        [[{ key: "s", label: "s 停止" }, async () => (this.stopCommand(name, id), true)]],
      );
    }

    // 最近结果：每条规则只留最近一次，最新的在前
    const latest = new Map<string, Report>();
    for (const r of this.recent) latest.set(r.key, r);
    const recent = [...latest.values()].reverse().slice(0, 8);
    for (const r of recent) {
      const st = verdictStatus(r.verdict);
      const out = r.output.trim();
      add({
        group: "最近结果",
        status: st,
        label: r.key,
        when: `${elapsedShort(r.at)} 前`,
        summary: `${verdictText(r.verdict)}${r.durationMs ? ` · ${(r.durationMs / 1000).toFixed(1)}s` : ""}${st.tone === "error" || st.tone === "warning" ? ` · ${out.split("\n")[0] ?? ""}` : ""}`,
        body: [`${r.at.toLocaleTimeString()}  ${verdictText(r.verdict)}${r.durationMs ? `，用时 ${(r.durationMs / 1000).toFixed(1)} 秒` : ""}`, `时机：${WHEN_TEXT[r.event]} · 发起：${r.initiator}`, ...(out ? ["", out] : [])].join("\n"),
      });
    }

    const stats = [...this.sites.values()].filter((s) => s.stats.calls > 0);
    const uses = [...this.active.values(), ...[...this.remoteScopes.values()].flatMap((s) => [...s.active.values()])].some((a) => a.ruleSet.rules.some((r) => r.do.type === "agent"));
    const foot = [uses ? `审查者：${this.reviewer.describe()}` : "", stats.length ? `远端往返：${stats.map((s) => `${s.host} ${s.stats.calls} 次`).join("，")}` : ""].filter(Boolean).join(" · ");
    const running = this.tasks.list().length;
    const failing = recent.filter((r) => r.verdict === "fail" || r.verdict === "error").length;
    const badges: NonNullable<ConfirmView["badges"]> = [];
    if (requests.length) badges.push({ text: `⚠ ${requests.length} 待你决定`, tone: "warning" });
    if (running) badges.push({ text: `● ${running} 运行中`, tone: "accent" });
    if (failing) badges.push({ text: `✗ ${failing} 未通过`, tone: "error" });
    if (!badges.length) badges.push({ text: "✓ 没有待处理的事", tone: "success" });
    const view: ConfirmView = {
      name: "check",
      title: "规则与检查",
      source: [where(scopes[0] as Scope), foot].filter(Boolean).join(" · "),
      overview: [requests.length ? `待你决定 ${requests.length}` : "", running ? `运行中 ${running}` : ""].filter(Boolean).join(" · "),
      badges,
      columns: ["状态", "名称", "范围 / 时间", "说明"],
      sections,
    };
    return { view, run };
  }

  /** 面板中一个规则集的一行与详情。where_：详情开头说明它在哪里生效的几行。 */
  private async recordSection(scope: Scope, record: RuleSetRecord, where_: string[]): Promise<{ section: ConfirmView["sections"][number]; acts: [OverviewAction, () => Promise<boolean>][] }> {
    const a = scope.active.get(record.name);
    const src = sourceState(record);
    const pending = !record.confirmed;
    const changed = !pending && src.kind === "changed";
    const status = pending ? "等待确认" : src.kind === "same" ? "已生效" : src.kind === "missing" ? "已生效，来源不见了" : `skill 有改动（${src.files.length} 个文件）`;
    let copyBad = false;
    const lines = [`状态：${status}`, ...where_, `来源：${shortHome(record.source)}`];
    if (a) {
      lines.push("", "规则：");
      for (const r of a.ruleSet.rules) lines.push(`  • ${r.id}　${WHEN_TEXT[r.when.event]}${r.do.type === "agent" ? " · 审查" : r.do.background ? " · 后台" : ""}　${ruleSummary(r)}`);
      const p = a.ruleSet.protect;
      if (p.deny.length) lines.push("", `不能编辑：${p.deny.join("、")}`);
      if (p.ask.length) lines.push(`编辑前先问：${p.ask.join("、")}`);
    }
    if (record.copyToProject) {
      try {
        const copy = await scope.site.copyState(scope.project, record, this.store);
        if (copy.kind === "differs" || copy.kind === "missing") {
          copyBad = true;
          lines.push("", `项目副本 checks/${record.name}/ ${copy.kind === "missing" ? "不见了" : "与已确认的规则不同"}；按 c 重新生成。`);
        }
      } catch (e) {
        lines.push("", `项目副本无法检查：${(e as Error).message}`);
      }
    }
    if (changed) lines.push("", "改动的文件：", ...(src.kind === "changed" ? src.files.map((f) => `  • ${f}`) : []));
    const acts: [OverviewAction, () => Promise<boolean>][] = [];
    // 用户级的确认不依赖当前项目；项目的确认作用于这个项目（远端项目要连在那里）
    const confirm = async () => (await (record.user ? this.confirmUserCommand(record.name) : this.confirmCommand(record.name)), true);
    if (pending || changed) acts.push([{ key: "c", label: "c 确认改动" }, confirm]);
    else if (copyBad) acts.push([{ key: "c", label: "c 重新生成副本" }, confirm]);
    const protects = a ? a.ruleSet.protect.deny.length + a.ruleSet.protect.ask.length : 0;
    const st: Status = pending
      ? { icon: "◌", text: "待确认", tone: "warning" }
      : changed
        ? { icon: "↻", text: "有改动", tone: "warning" }
        : src.kind === "missing" || copyBad
          ? { icon: "!", text: "已生效", tone: "warning" }
          : { icon: "✓", text: "已生效", tone: "success" };
    const facts = a ? [`${a.ruleSet.rules.length} 条规则`, ...(protects ? [`${protects} 处保护`] : [])] : [];
    const issue = pending ? "按 c 确认后生效" : changed ? `skill 改了 ${src.kind === "changed" ? src.files.length : 0} 个文件，按 c 确认` : src.kind === "missing" ? "来源不见了，按快照执行" : copyBad ? "项目副本与规则不同，按 c 重新生成" : "";
    return {
      section: {
        status: st,
        label: record.name,
        summary: [issue, ...facts].filter(Boolean).join(" · "),
        body: lines.join("\n"),
        ...(pending || changed || copyBad ? { attention: true } : {}),
      },
      acts,
    };
  }

  /** 确认用户级规则集的改动（与当前项目无关） */
  private async confirmUserCommand(name: string): Promise<string> {
    const record = this.store.repo(USER_KEY)[name];
    if (!record || !this.local) return "没有这个用户级规则集";
    const result = await this.reviewAndConfirm(this.local, record.source, { ...record, user: true });
    this.host.notify(result, result.startsWith("已生效") ? "info" : "warning");
    return result;
  }

  private async overviewText(only?: string): Promise<void> {
    if (!this.local) return;
    const lines: string[] = [];
    const { scope: remote, error, conn } = await this.cwdScope();
    const scopes: Scope[] = [];
    if (remote) scopes.push(remote);
    for (const s of this.remoteScopes.values()) if (s !== remote && this.hasRecords(s)) scopes.push(s);
    scopes.push(this.local);
    if (conn && error) lines.push(`远端 ${conn.host} 已连接，但求不出远端项目：${error}`);
    const user = Object.values(this.store.repo(USER_KEY)).filter((r) => !only || r.name === only);
    if (user.length) {
      lines.push("【用户级 · 所有项目】");
      for (const record of user) await this.describeRecord(this.local, { ...record, user: true }, lines);
    }
    for (const scope of scopes) {
      const records = Object.values(this.store.repo(scope.project.repoKey)).filter((r) => !only || r.name === only);
      if (records.length === 0 && (only || scope !== this.local)) continue;
      lines.push(`【${scope.project.host ? "远端" : "本机"}】${where(scope)}`);
      if (records.length === 0) {
        lines.push("本项目没有注册项目规则。");
        continue;
      }
      for (const record of records) await this.describeRecord(scope, record, lines);
    }
    if (only && !user.length && !scopes.some((sc) => this.store.repo(sc.project.repoKey)[only])) lines.push(`没有名为 ${only} 的规则集。`);
    if (!only && !user.length && scopes.every((sc) => !Object.keys(this.store.repo(sc.project.repoKey)).length)) lines.push("没有登记任何规则，pi-check 不起作用。");
    const requests = this.pendingRequests();
    if (requests.length) lines.push("", `待你决定的请求：${requests.length} 个，处理：/check requests`);
    const tasks = this.tasks.list();
    if ([...this.active.values()].some((a) => a.ruleSet.rules.some((r) => r.do.type === "agent"))) {
      lines.push("", `审查者：${this.reviewer.describe()}`);
    }
    const stats = [...this.sites.values()].filter((s) => s.stats.calls > 0);
    if (stats.length) lines.push("", `远端往返：${stats.map((s) => `${s.host} ${s.stats.calls} 次 exec，上传快照 ${s.stats.uploads} 次`).join("；")}`);
    if (tasks.length) {
      lines.push("", "后台任务：");
      for (const t of tasks) lines.push(`  #${t.id} ${t.key}（${t.kind === "review" ? "审查" : "规则程序"}，${elapsed(t.startedAt)}）  停止：/check stop ${t.key.replace(/@.*$/, "").replace("/", " ")}`);
    }
    const recent = this.recent.filter((r) => !only || r.key.startsWith(`${only}/`)).slice(-10);
    if (recent.length) {
      lines.push("", "最近结果：");
      for (const r of recent) lines.push(`  ${r.at.toLocaleTimeString()} ${r.key} [${r.event}] ${verdictText(r.verdict)}${r.durationMs ? ` ${(r.durationMs / 1000).toFixed(1)}s` : ""}`);
    }
    this.host.appendUserEntry({ title: "pi-check", body: lines.join("\n"), level: "info" });
  }

  private async describeRecord(scope: Scope, record: RuleSetRecord, lines: string[]): Promise<void> {
    const a = scope.active.get(record.name);
    const src = sourceState(record);
    const status = !record.confirmed
      ? "等待确认"
      : src.kind === "same"
        ? "已生效"
        : src.kind === "missing"
          ? "已生效（skill 中的规则文件夹不见了）"
          : `已生效，skill 有改动等待确认（${src.files.length} 个文件）`;
    lines.push(`■ ${record.name}：${status}`, `  来源：${record.source}`);
    if (!a) return;
    for (const r of a.ruleSet.rules) {
      lines.push(`  - ${r.id}：${r.when.event} → ${r.do.type}${r.do.type === "script" && r.do.background ? "（后台）" : ""}`);
    }
    const p = a.ruleSet.protect;
    if (p.deny.length) lines.push(`  不能编辑：${p.deny.join("、")}`);
    if (p.ask.length) lines.push(`  编辑前先问：${p.ask.join("、")}`);
    try {
      const copy = await scope.site.copyState(scope.project, record, this.store);
      if (copy.kind === "differs" || copy.kind === "missing") lines.push(`  项目副本 checks/${record.name}/ 与已确认的规则不同`);
    } catch (error) {
      lines.push(`  项目副本无法检查：${(error as Error).message}`);
    }
  }

  /** 用户确认改动后的规则。 */
  async confirmCommand(name: string | undefined): Promise<string> {
    if (!this.local) return "没有项目";
    if (!name) {
      this.host.notify("用法：/check confirm <name>", "warning");
      return "缺少名字";
    }
    const scope = (await this.commandScope(name)) as Scope;
    const record = this.records(scope)[name];
    if (!record) {
      this.host.notify(`没有名为 ${name} 的规则集`, "warning");
      return "没有这个规则集";
    }
    const result = await this.reviewAndConfirm(scope, record.source, record);
    this.host.notify(result, result.startsWith("已生效") ? "info" : "warning");
    return result;
  }

  private async removeCommand(name: string | undefined): Promise<void> {
    if (!this.local || !name) return this.host.notify("用法：/check remove <name>", "warning");
    const scope = (await this.commandScope(name)) as Scope;
    if (this.records(scope)[name]?.user && !this.store.repo(scope.project.repoKey)[name]) {
      return this.host.notify(`${name} 是用户级规则集，对所有项目生效；移除用 /check global remove ${name}`, "warning");
    }
    if (!removeRecord(this.store, scope.project.repoKey, name)) return this.host.notify(`没有名为 ${name} 的规则集`, "warning");
    this.tasks.stop((t) => t.key === `${name}` || t.key.startsWith(`${name}/`));
    this.restartRules();
    this.host.notify(`已移除规则集 ${name}${scope.project.host ? `（${where(scope)}）` : ""}。项目中的 checks/${name}/ 副本（如有）保持不变。`, "info");
  }

  private stopCommand(name: string | undefined, id: string | undefined): void {
    if (!name || !id) return this.host.notify("用法：/check stop <name> <id>", "warning");
    const k = ruleKey(name, id);
    const n = this.tasks.stop((t) => t.key === k || t.key.startsWith(`${k}@`));
    this.host.notify(n ? `已停止 ${name}/${id}` : `${name}/${id} 没有在运行`, n ? "info" : "warning");
  }

  private async manualCommand(name: string, id: string, args: string[]): Promise<void> {
    if (this.isChild) return;
    const scope = await this.commandScope(name);
    const err = this.runManual(scope, name, id, args);
    if (err) this.host.notify(err, "warning");
  }

  /**
   * 运行 manual 规则：/check <name> <id> [参数] 与用户批准的 check_request 都走这里。
   * after：规则程序结束（或被停止）后调用，用于把结果回告 agent。返回错误时没有运行。
   */
  private runManual(scope: Scope | undefined, name: string, id: string, args: string[], after?: (res: RunResult | "aborted") => void): string | undefined {
    const f = this.find(scope, name, id);
    if (typeof f === "string") return f;
    if (f.rule.when.event !== "manual") return `规则 ${f.key} 不是 manual 规则，不能手动运行`;
    if (f.rule.do.type === "agent") {
      if (after) return `规则 ${f.key} 是独立审查，不能经请求运行`;
      const state = this.startReview(f, "user");
      this.host.notify(state === "started" ? `审查 ${f.key} 已在后台开始，完成后通知你。` : "本 worktree 已有一个审查在运行。", "info");
      return undefined;
    }
    this.startBackgroundScript(f, {}, "user", () => Promise.resolve(""), undefined, args, after);
    return undefined;
  }

  // ── check_request：agent 请求用户运行只由用户执行的规则 ────────────────────

  /**
   * agent 提交请求：校验后登记，立即返回，不弹出对话框。规则必须是 manual + script
   * （与 ruleProgramCommand 的依据相同：这类规则 agent 不能自己运行）。
   */
  async requestRun(name: string, id: string, args: readonly string[], reason: string): Promise<string> {
    if (this.isChild) return "已拒绝：子 agent 不能提交请求，由主 agent 提交。";
    if (!reason.trim()) return "已拒绝：reason 不能为空，写明为什么需要用户运行这条规则。";
    const scope = await this.commandScope(name);
    const f = this.find(scope, name, id);
    if (typeof f === "string") return `已拒绝：${f}。`;
    if (f.rule.when.event !== "manual") return `已拒绝：规则 ${f.key} 的时机是 ${f.rule.when.event}，不是 manual，不能请求用户运行。`;
    if (f.rule.do.type !== "script") {
      return `已拒绝：规则 ${f.key} 是独立审查（type = "agent"），不是只能由用户运行的规则；需要时用 check_run 发起。`;
    }
    const worktreeKey = f.scope.project.worktreeKey;
    const now = new Date().toISOString();
    const result = this.store.updateRequests(worktreeKey, (list) => {
      const same = list.find((r) => r.name === name && r.ruleId === id && sameArgs(r.args, args));
      if (same) {
        same.reason = reason;
        same.updatedAt = now;
        return { req: same, dup: true };
      }
      const req: CheckRequest = { id: randomBytes(4).toString("hex"), name, ruleId: id, args: [...args], reason, createdAt: now, updatedAt: now, worktreeKey };
      list.push(req);
      return { req, dup: false };
    });
    const command = requestCommand(name, id, args);
    this.updateStatus();
    if (result.dup) return `已在等待：同样的请求已经提交过，还没有处理，已更新理由。\n命令：${command}`;
    this.host.notify(`pi-check：agent 请求你运行 ${command}\n理由：${reason}\n处理：/check requests`, "info");
    this.host.emit("pi-check:attention", { title: "agent 请求你运行一条规则", body: `${command}\n理由：${reason}`, level: "info" });
    return `已提交，等用户决定：${command}。用户用 /check requests 处理，运行结果或拒绝理由会作为消息送给你。不要等待或反复查询，先做其他工作。`;
  }

  /** 当前可见的作用域中尚未处理的请求 */
  pendingRequests(): { req: CheckRequest; scope: Scope }[] {
    const scopes = [this.local, ...this.remoteScopes.values()].filter((s): s is Scope => !!s);
    const out: { req: CheckRequest; scope: Scope }[] = [];
    for (const scope of scopes) for (const req of this.store.readRequests(scope.project.worktreeKey)) out.push({ req, scope });
    return out.sort((a, b) => a.req.createdAt.localeCompare(b.req.createdAt));
  }

  private requestItem({ req, scope }: { req: CheckRequest; scope: Scope }): RequestItem {
    const rule = scope.active.get(req.name)?.ruleSet.rules.find((r) => r.id === req.ruleId);
    return {
      name: req.name,
      ruleId: req.ruleId,
      args: req.args,
      reason: req.reason,
      createdAt: req.createdAt,
      updatedAt: req.updatedAt,
      where: where(scope),
      remote: !!scope.project.host,
      ...(rule ? { rule } : {}),
    };
  }

  /** /check requests：逐个处理，直到用户选择以后再说或没有请求。没有界面时只列出。 */
  async requestsCommand(): Promise<void> {
    if (this.isChild) return;
    await this.cwdScope();
    for (;;) {
      const pending = this.pendingRequests();
      const items = pending.map((p) => this.requestItem(p));
      if (!this.host.hasUI() || pending.length === 0) {
        this.host.appendUserEntry({ title: "pi-check：待你决定的请求", body: requestsText(items), level: "info" });
        return;
      }
      const choice = await this.chooseRequest(items);
      if (!choice || choice.action === "later") return;
      const picked = pending[choice.index];
      if (!picked) return;
      if (choice.action === "reject") {
        // 理由可以留空；在输入框按 Esc 表示不拒绝了，回到列表
        const reason = this.host.input ? await this.host.input("拒绝理由（可以留空，会告诉 agent）") : "";
        if (reason === undefined) continue;
        this.decide(picked, { action: "reject", reason: reason.trim() });
      } else {
        const args = choice.action === "edit" ? splitArgs(choice.args.trim()) : picked.req.args;
        this.decide(picked, { action: "run", args });
      }
    }
  }

  /** TUI 用列表界面；其他界面用 select 与 input */
  private async chooseRequest(items: RequestItem[]): Promise<RequestChoice | undefined> {
    const tui = await this.host.showRequests?.(buildRequestsView(items), items.map((i) => i.args));
    if (tui) return tui;
    const later = "以后再说";
    const labels = items.map((it, i) => `${i + 1}. ${requestCommand(it.name, it.ruleId, it.args)} —— ${it.reason.split("\n")[0]}`);
    const picked = await this.host.select("pi-check：agent 请求你运行的规则（选择一个处理）", [...labels, later]);
    const index = picked ? labels.indexOf(picked) : -1;
    const item = items[index];
    if (!item) return { action: "later" };
    const detail = buildRequestsView([item]).sections[0]?.body ?? "";
    const acts = ["运行", "修改参数后运行", "拒绝", later];
    const act = await this.host.select(`${detail}\n\n怎么处理？`, acts);
    if (act === "运行") return { action: "run", index };
    if (act === "拒绝") return { action: "reject", index };
    if (act === "修改参数后运行") {
      const edited = await this.host.input?.(`参数（运行 /check ${item.name} ${item.ruleId} <参数>）`, item.args.map(quoteArg).join(" "));
      return edited === undefined ? { action: "later" } : { action: "edit", index, args: edited };
    }
    return { action: "later" };
  }

  /** 用户的决定：运行（与 /check <name> <id> <args> 相同的路径）或拒绝；结果回告 agent。 */
  private decide(p: { req: CheckRequest; scope: Scope }, d: { action: "run"; args: string[] } | { action: "reject"; reason: string }): void {
    const { req, scope } = p;
    this.store.updateRequests(req.worktreeKey, (list) => {
      const i = list.findIndex((r) => r.id === req.id);
      if (i >= 0) list.splice(i, 1);
    });
    this.updateStatus();
    const asked = requestCommand(req.name, req.ruleId, req.args);
    const head = `${tag} 你请求的 ${asked}（理由：${clip(req.reason, 200)}）`;
    if (d.action === "reject") {
      this.deliverUserDecision(`${head}：用户拒绝了，没有运行。${d.reason ? `\n用户的理由：${d.reason}` : "用户没有写理由。"}`);
      return;
    }
    const ran = requestCommand(req.name, req.ruleId, d.args);
    const edited = ran !== asked ? `用户把参数改为 ${ran} 后运行` : "用户批准并运行了";
    const err = this.runManual(scope, req.name, req.ruleId, d.args, (res) => {
      if (res === "aborted") {
        this.deliverUserDecision(`${head}：${edited}，但用户在完成前停止了它。`);
        return;
      }
      const verdict = res.verdict === "pass" ? "合格（退出码 0）" : res.verdict === "fail" ? "不合格（退出码 3）" : `规则程序出错${res.notRun ? "，没能运行" : ""}`;
      this.deliverUserDecision(`${head}：${edited}。结果：${verdict}。\n${clip(res.output || "（没有输出）", PER_RULE_LIMIT)}`);
    });
    if (err) {
      this.tellUser(`没能运行 ${ran}`, err, "warning");
      this.deliverUserDecision(`${head}：${edited}，但没能运行：${err}`);
    }
  }

  /** 用户的决定送给 agent：工作时下一步之前送到，空闲时唤醒（用户的操作，不占后台唤醒的次数）。 */
  private deliverUserDecision(text: string): void {
    if (this.disposed) return;
    this.host.sendToAgent(text, { wake: this.host.isIdle() && !this.inBeforeSettle });
  }

  // ── check_register ──────────────────────────────────────────────────────────

  async register(path: string, cwd: string): Promise<string> {
    if (this.isChild) return "已拒绝：子 agent 不能注册规则。";
    if (!this.local) this.setLocal(detectProject(cwd));
    const userDir = resolveCheckDir(path, cwd);
    const user = userDir ? Object.values(this.store.repo(USER_KEY)).find((r) => r.source === userDir) : undefined;
    if (user) {
      // 用户已把它登记为用户级，对所有项目生效（含远端与没有信任的项目）：agent 不必注册
      const same = user.confirmed && sourceState(user).kind === "same";
      return same
        ? `已生效（用户级，对所有项目生效，不必注册）：规则集 ${user.name}。`
        : `已生效（用户级）：规则集 ${user.name} 的 skill 有改动，旧规则继续生效，等用户运行 /check confirm ${user.name}。`;
    }
    if (!this.host.isProjectTrusted()) return "已拒绝：pi-check 只在 pi 已信任的项目中可用。请用户先用 /trust 信任本项目。";
    // 连上远端时注册到当前远端 cwd 对应的远端项目
    let scope = this.local as Scope;
    const conn = this.connected();
    if (conn) {
      const r = await this.locate(conn.host, conn.cwd, []).then((l) => (l.ok ? { scope: l.cwdScope, error: undefined } : { scope: undefined, error: l.error }));
      if (!r.scope) return `已拒绝：已连上远端 ${conn.host}，但求不出远端项目${r.error ? `（${r.error}）` : ""}。`;
      scope = r.scope;
    }
    // check/ 文件夹是本机路径（skill 在本机）
    const dir = resolveCheckDir(path, cwd);
    if (!dir) return `字段有误：${path} 中找不到 check.toml（参数应为 skill 中 check/ 文件夹在本机的路径）。`;
    const inspected = inspectSource(dir);
    if ("problems" in inspected) return `字段有误，没有注册：\n${inspected.problems.map((p) => `- ${p}`).join("\n")}`;
    const name = inspected.ruleSet.name;
    if (RESERVED_NAMES.has(name)) return `字段有误：${name} 是保留字。`;
    const at = scope.project.host ? `（${where(scope)}）` : "";
    if (scope.loose) {
      return `已拒绝：${where(scope)} 是 home 或根目录，不是一个项目。到项目目录（git 仓库的根目录）中再注册；对所有项目生效的规则由用户用 /check global add 登记。`;
    }
    if (inspected.ruleSet.requiresGit && !scope.project.isGit) {
      return `已拒绝：规则集 ${name} 要求项目是 git 仓库，${where(scope)} 不是。先在项目根目录运行 git init，或到项目目录中再注册。`;
    }
    const existing = this.records(scope)[name];
    if (existing?.confirmed && existing.source === dir) {
      const src = sourceState(existing);
      const copy = await this.copyNote(scope, existing);
      if (src.kind === "same") return `已生效${at}：${this.summary(scope.active.get(name)?.ruleSet ?? inspected.ruleSet)}${copy}`;
      if (!this.host.hasUI()) {
        return `等待确认${at}：规则有改动，旧规则继续生效。请用户运行 /check confirm ${name}。${copy}`;
      }
    }
    const warning = existing?.confirmed ? undefined : await this.projectWarning(scope);
    if (!existing?.confirmed || existing.source !== dir) recordPending(this.store, scope.project.repoKey, dir, inspected.ruleSet);
    if (!this.host.hasUI()) return `等待确认${at}：请用户运行 /check confirm ${name} 后规则才生效。${warning ? `\n注意：${warning}` : ""}`;
    const record = this.records(scope)[name] as RuleSetRecord;
    const result = await this.reviewAndConfirm(scope, dir, existing?.source === dir ? record : { ...record, source: dir }, warning);
    return warning ? `${result}\n注意：${warning}` : result;
  }

  /** 注册到一个项目前看一眼：是 home 或根目录、文件太多时提醒（不拦）。看不了时也说明。 */
  private async projectWarning(scope: Scope): Promise<string | undefined> {
    let p;
    try {
      p = await scope.site.probeProject(scope.project);
    } catch (error) {
      return `没能检查 ${where(scope)} 是否像一个项目：${(error as Error).message}`;
    }
    const out: string[] = [];
    if (!scope.project.isGit) out.push(`${where(scope)} 不是 git 仓库，项目就是这个目录本身。`);
    if (p.timedOut) out.push("数文件超时，文件非常多；每次检查都要列出全部文件，会很慢甚至超时。");
    else if (p.large) out.push(`文件至少 ${p.files} 个；每次检查都要列出全部文件，会很慢甚至超时。`);
    if (!p.large && !p.timedOut) return undefined;
    out.push("通常应在项目目录（git 仓库的根目录）中注册。确认后要撤销，用 /check remove <name>。");
    return out.join("\n");
  }

  /** 向用户展示全部规则（及改动的文件），确认后保存快照。 */
  private async reviewAndConfirm(scope: Scope, dir: string, record: RuleSetRecord, warning?: string): Promise<string> {
    const project = scope.project;
    const at = project.host ? `（${where(scope)}）` : "";
    const inspected = inspectSource(dir);
    if ("problems" in inspected) return `字段有误：\n${inspected.problems.map((p) => `- ${p}`).join("\n")}`;
    const rs = inspected.ruleSet;
    const src = record.confirmed && record.source === dir ? sourceState(record) : undefined;
    if (src?.kind === "same") {
      // 规则没变，但项目副本可能缺了或是旧的（删掉、切到旧分支）：用户运行 /check confirm 就是要重新生成它
      const note = record.copyToProject ? await this.restoreCopy(scope, record, rs.name) : "";
      return `已生效${at}：${this.summary(rs)}${note}`;
    }
    const changedFiles = src?.kind === "changed" ? src.files : undefined;
    const replacing = record.confirmed && record.source !== dir ? record.source : undefined;
    const place = record.user ? `${dir}\n用户级：对所有项目生效，本机与远端都一样` : project.host ? `${dir}\n生效于 ${where(scope)}` : dir;
    const ok = await this.host.confirmRuleSet(buildConfirmView(rs, place, { changedFiles, replacing, ...(warning ? { warning } : {}) }));
    if (!ok) {
      return record.confirmed ? `已拒绝：用户没有确认改动，旧规则继续生效。` : `已拒绝：用户没有确认，规则不生效。`;
    }
    if (record.user && rs.copyToProject) return "已拒绝：用户级规则集不能写进项目（copy_to_project = true），请把它注册到项目上。";
    const confirmed = confirmRecord(this.store, record.user ? USER_KEY : project.repoKey, dir, rs);
    let copyNote = confirmed.copyToProject ? await this.restoreCopy(scope, confirmed, rs.name) : "";
    if (record.user) {
      const dropped = dropProjectCopies(this.store, rs.name, dir);
      if (dropped) copyNote += `\n已从 ${dropped} 个项目的注册中去掉同一来源的 ${rs.name}，改由用户级生效。`;
    }
    this.restartRules();
    return `已生效${record.user ? "（用户级，对所有项目生效）" : at}：${this.summary(rs)}${copyNote}`;
  }

  /** /check global add <check 文件夹> | remove <name>：用户级规则集，对所有项目生效。只由用户运行。 */
  private async globalCommand(sub: string | undefined, rest: string[]): Promise<void> {
    const usage = "用法：/check global add <skill 的 check/ 文件夹> | /check global remove <name>";
    if (sub === "remove" && rest[0]) {
      const name = rest[0];
      if (!removeRecord(this.store, USER_KEY, name)) return this.host.notify(`没有名为 ${name} 的用户级规则集`, "warning");
      this.tasks.stop((t) => t.key.startsWith(`${name}/`));
      this.restartRules();
      return this.host.notify(`已移除用户级规则集 ${name}。`, "info");
    }
    if (sub !== "add" || !rest[0]) return this.host.notify(usage, "warning");
    if (!this.local) return this.host.notify("pi-check：还没有项目", "warning");
    const dir = resolveCheckDir(rest[0], this.local.project.root);
    if (!dir) return this.host.notify(`${rest[0]} 中找不到 check.toml`, "warning");
    const inspected = inspectSource(dir);
    if ("problems" in inspected) return this.host.notify(`字段有误，没有登记：\n${inspected.problems.join("\n")}`, "warning");
    const rs = inspected.ruleSet;
    if (rs.copyToProject) return this.host.notify(`规则集 ${rs.name} 要写进项目（copy_to_project = true），不能作为用户级；请让 agent 注册到项目上。`, "warning");
    const existing = this.store.repo(USER_KEY)[rs.name];
    const record: RuleSetRecord = existing ? { ...existing, user: true } : { name: rs.name, source: dir, copyToProject: false, user: true };
    const result = await this.reviewAndConfirm(this.local, dir, existing?.source === dir ? record : { ...record, source: dir });
    this.host.notify(result, result.startsWith("已生效") ? "info" : "warning");
  }

  /** 让项目副本与已确认的快照一致：缺的补上、不同的覆盖。返回给用户看的说明（没有改动时为空）。 */
  private async restoreCopy(scope: Scope, record: RuleSetRecord, name: string): Promise<string> {
    const at = scope.project.host ? `（${where(scope)}）` : "";
    try {
      const changed = await scope.site.writeCopy(scope.project, record, this.store);
      if (changed.length === 0) return "";
      this.host.sendToAgent(`${tag} 用户确认了规则集 ${name}，项目里的 checks/${name}/ 已更新${at}，请提交这些改动。`, { wake: false });
      return `\n项目副本已更新（${changed.length} 个文件），请提交 checks/${name}/。`;
    } catch (error) {
      return `\n注意：项目副本 checks/${name}/ 没能写入（${(error as Error).message}）。需要时请用户重新运行 /check confirm ${name}。`;
    }
  }

  private async copyNote(scope: Scope, record: RuleSetRecord): Promise<string> {
    let c;
    try {
      c = await scope.site.copyState(scope.project, record, this.store);
    } catch (error) {
      return `\n注意：无法检查项目里的 checks/${record.name}/（${(error as Error).message}）。`;
    }
    if (c.kind === "missing") return `\n注意：项目里缺少规则副本 checks/${record.name}/，请用户运行 /check confirm ${record.name} 重新生成。`;
    if (c.kind === "differs") {
      return `\n注意：项目里的 checks/${record.name}/ 与已确认的规则不同（可能切到了旧分支）：${c.files.join("、")}。操作不受影响；需要时请用户运行 /check confirm ${record.name}。`;
    }
    return "";
  }

  private summary(rs: RuleSet): string {
    const parts: string[] = [];
    if (rs.rules.length) parts.push(`${rs.rules.length} 条规则（${rs.rules.map((r) => r.id).join("、")}）`);
    const { deny, ask } = rs.protect;
    if (deny.length) parts.push(`禁止 agent 编辑 ${deny.join("、")}`);
    if (ask.length) parts.push(`编辑 ${ask.join("、")} 前先问用户`);
    return `规则集 ${rs.name}，${parts.length ? parts.join("；") : "没有规则也没有保护"}。`;
  }

  private restartRules(): void {
    for (const t of this.timers) clearTimeout(t);
    this.timers = [];
    this.reload();
    this.startTimers();
    if (this.local) void this.baselineSeen(this.local);
    for (const scope of this.remoteScopes.values()) {
      scope.seen.clear();
      this.prepareRemote(scope);
    }
    this.updateStatus();
  }

  // ── 会话开始时的提醒 ────────────────────────────────────────────────────────

  private reportUnfinished(): void {
    if (!this.project) return;
    const state = this.store.readState(this.project.worktreeKey);
    if (state.unfinished.length === 0) return;
    const list = state.unfinished.map((t) => `${t.key}（${t.kind === "review" ? "审查" : "规则程序"}，开始于 ${new Date(t.startedAt).toLocaleString()}）`);
    this.tellUser("上次会话结束时没有完成的后台任务", `${list.join("\n")}\n旧文件保持不变，需要时重新运行。`, "info");
    this.store.updateState(this.project.worktreeKey, (s) => {
      s.unfinished = [];
    });
  }

  private async reportStaleness(scope: Scope): Promise<void> {
    const at = scope.project.host ? `（${where(scope)}）` : "";
    // 用户级规则集只在本机项目开会话时提醒一次，不随每个远端项目重复
    const records = scope === this.local ? this.records(scope) : this.store.repo(scope.project.repoKey);
    for (const record of Object.values(records)) {
      if (!record.confirmed) {
        this.tellUser(`规则集 ${record.name} 等待确认${at}`, `运行 /check confirm ${record.name} 后生效。`, "info");
        continue;
      }
      const src = sourceState(record);
      if (src.kind === "changed") {
        this.tellUser(
          `规则集 ${record.name} 的 skill 有改动，尚未确认`,
          `旧规则继续生效。改动的文件：\n${src.files.join("\n")}\n确认：/check confirm ${record.name}`,
          "info",
        );
      } else if (src.kind === "missing") {
        this.tellUser(`规则集 ${record.name} 的来源不见了`, `${record.source}\n仍按已确认的快照执行。移除：/check remove ${record.name}`, "warning");
      }
      const note = await this.copyNote(scope, record);
      if (note) {
        this.tellUser(`规则集 ${record.name} 的项目副本过期${at}`, note.trim(), "info");
        this.pendingContext.push(`${tag}${note}`);
      }
    }
  }

  // ── timer ───────────────────────────────────────────────────────────────────

  /** 本机项目与已知的远端项目各自的定时规则。远端项目的在到点时没有连上就跳过，不排队。 */
  private startTimers(): void {
    if (this.isChild || this.disposed || !this.local) return;
    this.armTimers(this.local);
    for (const scope of this.remoteScopes.values()) this.armTimers(scope);
  }

  private armTimers(scope: Scope): void {
    if (this.isChild || this.disposed || scope.loose) return;
    for (const f of this.rules(scope, "timer")) {
      const when = f.rule.when;
      if (when.event !== "timer") continue;
      if (when.everyMs) {
        const t = setInterval(() => this.fireTimer(f), when.everyMs);
        t.unref();
        this.timers.push(t);
      } else if (when.cron) {
        const cron = parseCron(when.cron);
        const arm = () => {
          if (this.disposed) return;
          const delay = Math.max(1000, nextCron(cron, new Date()).getTime() - Date.now());
          const t = setTimeout(() => {
            this.fireTimer(f);
            arm();
          }, Math.min(delay, 2 ** 31 - 1));
          t.unref();
          this.timers.push(t);
        };
        arm();
      }
    }
  }

  async fireTimer(f: Found): Promise<void> {
    if (this.disposed) return;
    const when = f.rule.when;
    if (when.event !== "timer") return;
    const host = f.scope.project.host;
    if (host && this.connected()?.host !== host) {
      this.record(f, "timer", "skipped", `远端 ${host} 此刻没有连接，这次没有运行`);
      return;
    }
    const scope = when.changed ? await this.changedSincePassFresh(f.scope, f.key, when.changed) : undefined;
    if (scope && scope.changed.length === 0) return;
    if (f.rule.do.type === "agent") {
      this.startReview(f, "timer", scope?.current);
      return;
    }
    this.startBackgroundScript(
      f,
      scope ? { files: scope.changed } : {},
      "timer",
      () => (when.changed ? this.fingerprintGlobs(f.scope, when.changed) : Promise.resolve("")),
      scope?.current,
    );
  }

  // ── 文件指纹 ────────────────────────────────────────────────────────────────

  private editGlobs(scope: Scope): string[] {
    const out: string[] = [];
    for (const f of this.rules(scope, "tool_result")) if (f.rule.when.event === "tool_result") out.push(...f.rule.when.edit);
    return out;
  }

  private async baselineSeen(scope: Scope): Promise<void> {
    scope.seen.clear();
    if (scope.loose) return;
    const globs = this.editGlobs(scope);
    if (globs.length === 0) return;
    for (const [rel, h] of Object.entries(await scope.site.hashGlobs(scope.project, globs))) scope.seen.set(rel, h);
  }

  /** 内容变了、还没被 tool_result 规则检查过的文件（本机项目）。 */
  async unseenFiles(): Promise<string[]> {
    const scope = this.local;
    if (!scope || scope.loose) return [];
    const globs = this.editGlobs(scope);
    if (globs.length === 0) return [];
    const all = await scope.site.hashGlobs(scope.project, globs);
    return Object.keys(all).filter((rel) => all[rel] !== "-" && scope.seen.get(rel) !== all[rel]);
  }

  /** 与上次通过时比较，改动（含新增、删除）的文件。all：项目中（至少包含 globs 所匹配的）文件指纹。 */
  private changedSincePass(scope: Scope, key: string, globs: string[], all: Record<string, string>): { changed: string[]; current: Record<string, string> } {
    const current: Record<string, string> = {};
    for (const [rel, h] of Object.entries(all)) if (matchesAny(rel, globs)) current[rel] = h;
    const pass = this.store.readState(scope.project.worktreeKey).passed[key];
    if (!pass) return { changed: Object.keys(current).sort(), current };
    const changed = new Set<string>();
    for (const [rel, h] of Object.entries(current)) if (pass.files[rel] !== h) changed.add(rel);
    for (const rel of Object.keys(pass.files)) if (!(rel in current)) changed.add(rel);
    return { changed: [...changed].sort(), current };
  }

  private async changedSincePassFresh(scope: Scope, key: string, globs: string[]): Promise<{ changed: string[]; current: Record<string, string> }> {
    return this.changedSincePass(scope, key, globs, await scope.site.hashGlobs(scope.project, globs));
  }

  private savePass(scope: Scope, key: string, files: Record<string, string>): void {
    this.store.updateState(scope.project.worktreeKey, (s) => {
      s.passed[key] = { files, at: new Date().toISOString() };
    });
  }

  private async fingerprint(scope: Scope, files: string[]): Promise<string> {
    return combineHashes(await scope.site.hashFiles(scope.project, files));
  }

  private async fingerprintGlobs(scope: Scope, globs: string[]): Promise<string> {
    return combineHashes(await scope.site.hashGlobs(scope.project, globs));
  }

  // ── 工具函数 ────────────────────────────────────────────────────────────────

  private *rules(scope: Scope | undefined, event: EventName): Generator<Found> {
    if (!scope) return;
    for (const active of scope.active.values()) {
      for (const rule of active.ruleSet.rules) {
        if (rule.when.event !== event) continue;
        yield { scope, active, rule, key: scopeKey(scope, active.ruleSet.name, rule.id) };
      }
    }
  }

  private find(scope: Scope | undefined, name: string, id: string): Found | string {
    const active = scope?.active.get(name);
    if (!scope || !active) return `没有已生效的规则集 ${name}`;
    const rule = active.ruleSet.rules.find((r) => r.id === id);
    if (!rule) return `规则集 ${name} 中没有规则 ${id}`;
    return { scope, active, rule, key: scopeKey(scope, name, id) };
  }

  private vars(f: Found): Vars {
    return { here: f.scope.site.here(f.active, f.scope.project), project: f.scope.project.root };
  }

  private siteRun(f: Found, extra: Partial<Vars>, signal?: AbortSignal, extraArgs?: readonly string[]): SiteRun {
    const action = f.rule.do as ScriptDo;
    return {
      active: f.active,
      project: f.scope.project,
      run: action.run,
      timeoutMs: action.timeoutMs,
      ...(extra.files ? { files: extra.files } : {}),
      ...(extra.command !== undefined ? { command: extra.command } : {}),
      ...(extraArgs ? { extraArgs } : {}),
      ...(signal ? { signal } : {}),
      env: { PI_CHECK: "1", PI_CHECK_RULE: ruleKey(f.active.ruleSet.name, f.rule.id), PI_CHECK_EVENT: f.rule.when.event },
    };
  }

  private async runScriptRule(f: Found, extra: Partial<Vars>, initiator: Initiator, signal?: AbortSignal, extraArgs?: string[]): Promise<RunResult> {
    const res = await f.scope.site.run(this.siteRun(f, extra, signal, extraArgs));
    this.record(f, initiator, res.verdict, res.output, res.durationMs);
    return res;
  }

  /** 运行多条 script 规则；同一位置的合并成一次（远端一次 exec）。结果与输入顺序相同。 */
  private async runScriptRules(runs: readonly { f: Found; extra: Partial<Vars>; initiator: Initiator }[]): Promise<RunResult[]> {
    const results: RunResult[] = new Array(runs.length);
    const bySite = new Map<Site, number[]>();
    for (const [i, r] of runs.entries()) bySite.set(r.f.scope.site, [...(bySite.get(r.f.scope.site) ?? []), i]);
    await Promise.all(
      [...bySite].map(async ([site, idx]) => {
        const out = await site.runMany(idx.map((i) => this.siteRun((runs[i] as (typeof runs)[number]).f, (runs[i] as (typeof runs)[number]).extra)));
        for (const [k, i] of idx.entries()) {
          const res = out[k] as RunResult;
          const r = runs[i] as (typeof runs)[number];
          results[i] = res;
          this.record(r.f, r.initiator, res.verdict, res.output, res.durationMs);
        }
      }),
    );
    return results;
  }

  private record(f: Found, initiator: Initiator, verdict: Report["verdict"], output: string, durationMs?: number): void {
    this.recent.push({ key: f.key, event: f.rule.when.event, initiator, verdict, output, at: new Date(), ...(durationMs !== undefined ? { durationMs } : {}) });
    if (this.recent.length > RECENT_LIMIT) this.recent.splice(0, this.recent.length - RECENT_LIMIT);
    this.changed();
  }

  /** /check 面板打开时的订阅者 */
  private readonly changeListeners = new Set<() => void>();

  private changed(): void {
    for (const fn of this.changeListeners) fn();
  }

  /** 规则程序出错、超时或没能运行：只告诉用户，不要求 agent 改代码。 */
  private reportRuleError(key: string, res: RunResult): void {
    this.tellUser(
      `规则 ${key} ${res.notRun ? "没能运行" : "自己出错"}`,
      `${res.output || "（没有输出）"}\n这不是被检查代码的问题，没有要求 agent 修改。`,
      "error",
    );
  }

  tellUser(title: string, body: string, level: UserEntry["level"]): void {
    if (this.disposed) return;
    this.host.notify(`pi-check：${title}`, level);
    this.host.appendUserEntry({ title, body, level });
    this.host.emit("pi-check:attention", { title, body, level });
  }

  private updateStatus(): void {
    if (this.disposed) return;
    const n = this.isChild ? 0 : this.pendingRequests().length;
    const waiting = n > 0 ? ` · 待你决定 ${n}` : "";
    const tasks = this.tasks.list();
    if (tasks.length > 0) {
      this.host.setStatus(`⟳ check: ${tasks.map((t) => t.key).join(", ")}${waiting}`);
      return;
    }
    const conn = this.connected();
    const remote = conn ? [...this.remoteScopes.values()].find((s) => s.project.host === conn.host && s.active.size > 0 && insidePosix(conn.cwd, s.project.root)) : undefined;
    if (remote) this.host.setStatus(`✓ check ⇄ ${conn?.host}${waiting}`);
    else if (this.active.size > 0) this.host.setStatus(`✓ check${waiting}`);
    else this.host.setStatus(n > 0 ? `check · 待你决定 ${n}` : undefined);
  }

  /** 测试用：当前的计数 */
  get counters(): { woken: boolean; agentReviews: number } {
    return { woken: this.woken, agentReviews: this.agentReviews };
  }

  get running(): TaskInfo[] {
    return this.tasks.list();
  }

  hasProjectCopy(name: string): boolean {
    return !!this.project && existsSync(projectCopyDir(this.project, name));
  }
}


function sameArgs(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

/** 作用域所在的位置：本机、远端 <主机> */
function place(scope: Scope): string {
  return scope.project.host ? `远端 ${scope.project.host}` : "本机";
}

/** 本机 home 下的路径写成 ~/…（远端路径原样） */
function shortHome(p: string): string {
  const home = homedir();
  return p === home ? "~" : p.startsWith(`${home}/`) ? `~${p.slice(home.length)}` : p;
}

function elapsedShort(since: Date): string {
  const s = Math.max(0, Math.round((Date.now() - since.getTime()) / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m${String(s % 60).padStart(2, "0")}s`;
  const h = Math.floor(m / 60);
  return h < 48 ? `${h}h${String(m % 60).padStart(2, "0")}m` : `${Math.floor(h / 24)}d${String(h % 24).padStart(2, "0")}h`;
}

function verdictStatus(v: Report["verdict"]): Status {
  switch (v) {
    case "pass":
    case "valid":
    case "written":
      return { icon: "✓", text: "通过", tone: "success" };
    case "fail":
      return { icon: "✗", text: "不合格", tone: "error" };
    case "error":
    case "bad-format":
      return { icon: "!", text: "出错", tone: "error" };
    case "stale":
    case "skipped":
      return { icon: "↻", text: "作废", tone: "warning" };
    default:
      return { icon: "■", text: "已停止", tone: "muted" };
  }
}

function elapsed(since: Date): string {
  const s = Math.round((Date.now() - since.getTime()) / 1000);
  return s < 60 ? `${s} 秒` : `${Math.floor(s / 60)} 分 ${s % 60} 秒`;
}

function verdictText(v: Report["verdict"]): string {
  const map: Record<string, string> = {
    pass: "合格",
    fail: "不合格",
    error: "出错",
    skipped: "作废重跑",
    written: "审查完成",
    valid: "审查仍有效",
    stale: "审查作废",
    "bad-format": "审查格式不对",
    aborted: "已停止",
  };
  return map[v] ?? v;
}
