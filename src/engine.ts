/**
 * pi-check 的核心：按事件匹配规则、运行、记录结果、决定后果。
 * 不直接依赖 pi，通过 Host 与 pi 交互，便于测试。各事件的语义见 docs/pi-check-design.pdf 第 4–9 节。
 */

import { existsSync } from "node:fs";
import { join } from "node:path";
import { buildConfirmView, type ConfirmView } from "./confirm.ts";
import { matchesAny } from "./glob.ts";
import {
  copyState,
  confirm as confirmRecord,
  inspectSource,
  loadActive,
  projectCopyDir,
  recordPending,
  removeRecord,
  resolveCheckDir,
  sourceState,
  type Active,
  writeProjectCopy,
} from "./registry.ts";
import { nextCron, parseCron } from "./cron.ts";
import {
  detectProject,
  FileHasher,
  isInside,
  listProjectFiles,
  type Project,
  projectRelative,
  realPath,
} from "./project.ts";
import { checkStillValid, runReview, type ReviewResult } from "./review.ts";
import { PiPrintReviewer, type Reviewer } from "./reviewer.ts";
import { clip, clipAll, PER_RULE_LIMIT, runScript, substitute, type RunResult, type Vars } from "./runner.ts";
import { matchCommands, programWords, splitArgs, splitCommandWords } from "./shell.ts";
import type { RuleSetRecord, Store } from "./store.ts";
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
}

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

interface Found {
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

const ruleKey = (name: string, id: string) => `${name}/${id}`;
const tag = "[pi-check]";

export class Engine {
  project?: Project;
  active = new Map<string, Active>();
  readonly tasks: Tasks;
  readonly recent: Report[] = [];
  private readonly hasher = new FileHasher();
  /** tool_result 规则最后一次见到的文件内容（相对路径 → 哈希），用于在停下时补查 */
  private seen = new Map<string, string>();
  private turnEdits = new Set<string>();
  /** 本轮用户输入后的计数 */
  private settleContinued = false;
  private wakes = 0;
  private agentReviews = 0;
  private askAllowed = new Set<string>();
  private pendingContext: string[] = [];
  private timers: NodeJS.Timeout[] = [];
  private disposed = false;
  private inBeforeSettle = false;

  readonly host: Host;
  readonly store: Store;
  private readonly defaultReviewer = new PiPrintReviewer();
  /** 由 pi-subagents 启动的子 agent：只执行保护、tool_call 与 tool_result */
  readonly isChild: boolean;

  constructor(host: Host, store: Store, isChild = false) {
    this.host = host;
    this.store = store;
    this.isChild = isChild;
    this.tasks = new Tasks(() => this.updateStatus());
  }

  get reviewer(): Reviewer {
    return this.host.reviewer ?? this.defaultReviewer;
  }

  // ── 生命周期 ──────────────────────────────────────────────────────────────

  /** 会话开始：找到项目、加载已确认的规则集、启动定时器、运行 session_start 规则。 */
  async start(cwd: string, reason: string): Promise<void> {
    this.project = detectProject(cwd);
    this.reload();
    if (this.active.size === 0 && !this.hasRecords()) return;
    if (!this.isChild) {
      this.reportUnfinished();
      this.reportStaleness();
      this.startTimers();
    }
    this.baselineSeen();
    if (!this.isChild && reason !== "reload") {
      const parts = await this.runContextRules("session_start");
      this.pendingContext.push(...parts);
    }
    this.updateStatus();
  }

  /** 重新读取注册记录与快照。 */
  reload(): void {
    this.active.clear();
    if (!this.project) return;
    if (!this.host.isProjectTrusted()) return;
    for (const record of Object.values(this.store.repo(this.project.repoKey))) {
      if (!record.confirmed) continue;
      const loaded = loadActive(this.store, record);
      if ("problem" in loaded) this.tellUser(`规则集 ${record.name} 无法加载`, loaded.problem, "error");
      else this.active.set(record.name, loaded);
    }
  }

  private hasRecords(): boolean {
    return !!this.project && Object.keys(this.store.repo(this.project.repoKey)).length > 0;
  }

  shutdown(): void {
    if (this.disposed) return;
    this.disposed = true;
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
    if (fromUser) {
      this.settleContinued = false;
      this.wakes = 0;
      this.agentReviews = 0;
      this.askAllowed.clear();
    }
    if (this.pendingContext.length === 0) return undefined;
    const text = clipAll(this.pendingContext);
    this.pendingContext = [];
    return text;
  }

  // ── tool_call：执行之前，可拦下 ───────────────────────────────────────────

  async toolCall(toolName: string, input: Record<string, unknown>, cwd: string): Promise<BlockDecision> {
    if (!this.project || (this.active.size === 0 && !this.hasRecords())) return undefined;
    if (EDIT_TOOLS.has(toolName) && typeof input.path === "string") return this.guardEdit(input.path, cwd);
    if (SHELL_TOOLS.has(toolName) && typeof input.command === "string") return this.guardCommand(input.command, cwd);
    return undefined;
  }

  private async guardEdit(path: string, cwd: string): Promise<BlockDecision> {
    const project = this.project as Project;
    const abs = realPath(path, cwd);
    if (isInside(abs, this.store.root)) {
      return { block: true, reason: `${tag} ${path} 是 pi-check 的注册记录或规则快照，只能由用户通过 /check 修改。` };
    }
    for (const record of Object.values(this.store.repo(project.repoKey))) {
      if (isInside(abs, record.source)) {
        return {
          block: true,
          reason: `${tag} ${path} 属于规则集 ${record.name} 的规则文件夹，agent 不能修改。认为规则不合理时，向用户提出。`,
        };
      }
    }
    const rel = projectRelative(abs, project.root);
    if (rel === undefined) return undefined;
    for (const a of this.active.values()) {
      if (matchesAny(rel, a.ruleSet.protect.deny)) {
        return { block: true, reason: `${tag} ${rel} 受规则集 ${a.ruleSet.name} 保护（protect.deny），agent 不能编辑。` };
      }
    }
    for (const a of this.active.values()) {
      const copy = a.record.copyToProject && isInside(abs, projectCopyDir(project, a.ruleSet.name));
      const ask = matchesAny(rel, a.ruleSet.protect.ask);
      if (!copy && !ask) continue;
      const why = copy ? `规则集 ${a.ruleSet.name} 在项目中的规则副本` : `规则集 ${a.ruleSet.name} 要求编辑前先问用户`;
      const decision = await this.askUser(rel, why);
      if (decision) return decision;
    }
    return this.runToolCallRules((rule) => rule.when.event === "tool_call" && !!rule.when.edit && matchesAny(rel, rule.when.edit), {
      files: [rel],
    });
  }

  private async askUser(rel: string, why: string): Promise<BlockDecision> {
    if (this.askAllowed.has(rel)) return undefined;
    if (!this.host.hasUI()) {
      return { block: true, reason: `${tag} 编辑 ${rel} 需要用户同意（${why}），当前无法询问用户，已拦下。` };
    }
    const choice = await this.host.select(`agent 要编辑 ${rel}\n${why}。是否允许？`, ["允许", "拒绝"]);
    if (choice === "允许") {
      this.askAllowed.add(rel);
      return undefined;
    }
    return { block: true, reason: `${tag} 用户没有同意编辑 ${rel}（${why}）。` };
  }

  private async guardCommand(command: string, cwd: string): Promise<BlockDecision> {
    const userOnly = this.userOnlyCommand(command, cwd);
    if (userOnly) {
      return {
        block: true,
        reason: `${tag} 这条命令只能由用户运行：/check ${userOnly.name} ${userOnly.id} [参数]。需要时请用户运行，并说明理由。`,
      };
    }
    const reasons: string[] = [];
    for (const f of this.rules("tool_call")) {
      const when = f.rule.when;
      if (when.event !== "tool_call" || !when.command) continue;
      for (const segment of matchCommands(command, when.command, when.unless)) {
        const decision = await this.runToolCallRules((r) => r === f.rule, { command: segment });
        if (decision) reasons.push(decision.reason);
      }
    }
    return reasons.length ? { block: true, reason: reasons.join("\n") } : undefined;
  }

  /** agent 直接运行只由用户执行的命令（manual + script）时，返回对应的规则。 */
  userOnlyCommand(command: string, cwd: string): { name: string; id: string } | undefined {
    if (!this.project) return undefined;
    const commands = splitCommandWords(command).map(programWords).filter((w) => w.length > 0);
    // 跟踪同一段命令中的 cd，让 `cd checks/x && python rules/decide.py` 也能认出来
    const cwds: string[] = [];
    let dir = cwd;
    for (const words of commands) {
      cwds.push(dir);
      if (words[0] === "cd" && words[1] && !words[1].includes("$(…)")) dir = realPath(words[1], dir);
    }
    for (const f of this.rules("manual")) {
      if (f.rule.do.type !== "script") continue;
      const run = f.rule.do.run;
      const scriptArg = run.find((a) => a.startsWith("{here}/"));
      if (scriptArg) {
        const rel = scriptArg.slice("{here}/".length);
        const targets = new Set(
          [join(f.active.snapshot, rel), join(f.active.record.source, rel), join(projectCopyDir(this.project, f.active.ruleSet.name), rel)].map(
            (p) => realPath(p, "/"),
          ),
        );
        for (const [k, words] of commands.entries()) {
          const at = cwds[k] ?? cwd;
          if (words.some((w) => !w.includes("$(…)") && targets.has(realPath(w, at)))) return { name: f.active.ruleSet.name, id: f.rule.id };
        }
      } else {
        const argv = substitute(run, this.vars(f.active));
        for (const words of commands) {
          for (let i = 0; i + argv.length <= words.length; i++) {
            if (argv.every((a, j) => words[i + j] === a)) return { name: f.active.ruleSet.name, id: f.rule.id };
          }
        }
      }
    }
    return undefined;
  }

  private async runToolCallRules(pick: (r: Rule) => boolean, extra: Partial<Vars>): Promise<BlockDecision> {
    const reasons: string[] = [];
    for (const f of this.rules("tool_call")) {
      if (!pick(f.rule) || f.rule.do.type !== "script") continue;
      const res = await this.runScriptRule(f, extra, "hook");
      if (res.verdict === "fail") reasons.push(`${tag} 规则 ${f.key} 拦下了这次操作：\n${clip(res.output, PER_RULE_LIMIT)}`);
      if (res.verdict === "error") {
        const msg = `规则 ${f.key} 自己出错：${clip(res.output, 500)}`;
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

  toolResult(toolName: string, input: Record<string, unknown>, isError: boolean, cwd: string): void {
    if (!this.project || isError || !EDIT_TOOLS.has(toolName) || typeof input.path !== "string") return;
    const rel = projectRelative(realPath(input.path, cwd), this.project.root);
    if (rel !== undefined) this.turnEdits.add(rel);
  }

  /** 一轮结束：把这一轮改过的文件一次传给 tool_result 规则。返回给 agent 的问题。 */
  async turnEnd(): Promise<string | undefined> {
    const files = [...this.turnEdits];
    this.turnEdits.clear();
    if (files.length === 0) return undefined;
    return this.runEditRules(files, "hook");
  }

  /** 对一批文件运行 tool_result 规则。前台规则的问题合并返回；后台规则完成后再送达。 */
  private async runEditRules(files: string[], initiator: Initiator): Promise<string | undefined> {
    const problems: string[] = [];
    for (const f of this.rules("tool_result")) {
      const when = f.rule.when;
      if (when.event !== "tool_result" || f.rule.do.type !== "script") continue;
      const matched = files.filter((p) => matchesAny(p, when.edit));
      if (matched.length === 0) continue;
      if (f.rule.do.background) {
        this.startBackgroundScript(f, { files: matched }, initiator, () => this.fingerprint(matched));
        continue;
      }
      const res = await this.runScriptRule(f, { files: matched }, initiator);
      if (res.verdict === "fail") problems.push(`规则 ${f.key} 发现问题：\n${res.output}`);
      if (res.verdict === "error") this.reportRuleError(f.key, res);
    }
    this.markSeen(files);
    return problems.length ? `${tag} ${clipAll(problems)}` : undefined;
  }

  // ── agent_settled：准备停下时，可续跑 ───────────────────────────────────────

  async beforeSettle(): Promise<SettleOutcome> {
    if (this.isChild || !this.project || this.active.size === 0) return { continue: false };
    this.inBeforeSettle = true;
    try {
      const problems: string[] = [];
      // 用脚本生成的文件不经过编辑工具：找出内容变了、还没检查过的文件，合并补查一次 edit 规则
      const unseen = this.unseenFiles();
      if (unseen.length > 0) {
        const msg = await this.runEditRules(unseen, "hook");
        if (msg) problems.push(msg.replace(`${tag} `, ""));
      }
      for (const f of this.rules("agent_settled")) {
        const when = f.rule.when;
        if (when.event !== "agent_settled") continue;
        const scope = when.changed ? this.changedSincePass(f.key, when.changed) : undefined;
        if (scope && scope.changed.length === 0) continue;
        const extra = scope ? { files: scope.changed } : {};
        if (f.rule.do.type === "agent") {
          this.startReview(f, "hook");
          continue;
        }
        if (f.rule.do.background) {
          this.startBackgroundScript(f, extra, "hook", () => (when.changed ? this.fingerprintGlobs(when.changed) : ""), scope?.current);
          continue;
        }
        const res = await this.runScriptRule(f, extra, "hook");
        if (res.verdict === "pass" && scope) this.savePass(f.key, scope.current);
        if (res.verdict === "fail") problems.push(`规则 ${f.key} 不合格：\n${res.output}`);
        if (res.verdict === "error") this.reportRuleError(f.key, res);
      }
      // pi -p 跑完就退出，所以停下之前等后台任务结束；结果以 steer 送达，必要时继续
      if (this.host.mode() === "print" || this.host.mode() === "json") await this.tasks.whenIdle();

      if (problems.length === 0) return this.settledResult({ continue: false });
      if (!this.settleContinued) {
        this.settleContinued = true;
        const message = `${tag} 停下前的检查没有通过，请继续修改：\n\n${clipAll(problems)}`;
        return this.settledResult({ message, continue: true });
      }
      this.tellUser("停下时的检查仍不合格", clipAll(problems), "warning");
      return this.settledResult({ continue: false });
    } finally {
      this.inBeforeSettle = false;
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
    if (aborted && !this.isChild && this.active.size > 0) this.settledResult({ continue: false });
  }

  // ── session_compact ─────────────────────────────────────────────────────────

  async compacted(): Promise<void> {
    if (this.isChild) return;
    const parts = await this.runContextRules("session_compact");
    if (parts.length === 0) return;
    if (this.host.isIdle()) this.pendingContext.push(...parts);
    else this.host.sendToAgent(clipAll(parts), { wake: false });
  }

  /** 运行 session_start / session_compact 规则：不判断，输出放进上下文。出错只告诉用户。 */
  private async runContextRules(event: "session_start" | "session_compact"): Promise<string[]> {
    const parts: string[] = [];
    for (const f of this.rules(event)) {
      if (f.rule.do.type !== "script") continue;
      const res = await this.runScriptRule(f, {}, "hook");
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
    fingerprint: () => string,
    passFiles?: Record<string, string>,
    extraArgs?: string[],
  ): void {
    this.tasks.start(f.key, "script", initiator, async (signal) => {
      const before = fingerprint();
      const res = await this.runScriptRule(f, extra, initiator, signal, extraArgs);
      if (this.disposed || signal.aborted) return;
      if (before !== fingerprint()) {
        this.record(f, initiator, "skipped", "运行期间内容改过，结果作废，自动重跑");
        this.startBackgroundScript(f, extra, initiator, fingerprint, undefined, extraArgs);
        return;
      }
      if (res.verdict === "pass" && passFiles) this.savePass(f.key, passFiles);
      this.deliverScript(f, initiator, res);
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
    const text = `${tag} 后台检查 ${f.key} 发现问题：\n${clip(res.output, PER_RULE_LIMIT)}`;
    if (initiator === "timer") {
      // agent 在工作时提醒它，空闲时只告诉用户
      if (!this.host.isIdle()) this.host.sendToAgent(text, { wake: false });
      else this.tellUser(`定时检查 ${f.key} 不合格`, res.output, "warning");
      return;
    }
    this.deliverToAgent(text, false);
  }

  /**
   * 送给 agent：在工作时下一步之前送到；空闲时唤醒它（用户每次输入后最多一次），
   * 超过就只告诉用户。mustNotify：审查完成一定通知发起者，超过次数时仍放进上下文，只是不唤醒。
   */
  private deliverToAgent(text: string, mustNotify: boolean): void {
    if (this.disposed) return;
    const idle = this.host.isIdle() && !this.inBeforeSettle;
    if (!idle && !this.inBeforeSettle) {
      this.host.sendToAgent(text, { wake: false });
      return;
    }
    if (this.wakes < 1) {
      this.wakes++;
      this.host.sendToAgent(text, { wake: true });
      return;
    }
    if (mustNotify) this.host.sendToAgent(text, { wake: false });
    this.tellUser("后台检查的结果（已达唤醒上限，未唤醒 agent）", text.replace(`${tag} `, ""), "warning");
  }

  /** 启动一次独立审查。返回给发起者的状态。 */
  startReview(f: Found, initiator: Initiator): "started" | "running" {
    if (!this.project) return "running";
    if (this.tasks.isRunning(f.key) || this.store.reviewLockHolder(this.project.worktreeKey)) return "running";
    const project = this.project;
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
          vars: this.vars(f.active),
          signal,
          reviewer: this.reviewer,
          label: f.key,
          saveDir: this.store.reviewsDir(project.worktreeKey),
        });
        this.record(f, initiator, res.status, res.message, Date.now() - start);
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
    if (initiator === "user" || initiator === "timer") {
      this.tellUser(`审查 ${f.key}`, res.message, ok ? "info" : "warning");
      return;
    }
    const next = res.status === "written" ? `请读 ${output} 并处理其中的意见。` : res.status === "stale" ? "需要时重新发起审查。" : "";
    this.deliverToAgent(`${tag} 独立审查 ${f.key}：${res.message}${next ? `\n${next}` : ""}`, true);
  }

  // ── check_run：agent 发起独立审查 ─────────────────────────────────────────

  async agentRunReview(name: string, id: string, signal?: AbortSignal): Promise<string> {
    if (this.isChild) return "子 agent 不能发起审查，由主 agent 发起。";
    const f = this.find(name, id);
    if (typeof f === "string") return f;
    if (f.rule.do.type !== "agent" || f.rule.when.event !== "manual") {
      return `规则 ${f.key} 不是可由 agent 发起的审查（需要 event = "manual" 且 type = "agent"）。`;
    }
    if (this.tasks.isRunning(f.key) || (this.project && this.store.reviewLockHolder(this.project.worktreeKey))) {
      return "正在审查：本 worktree 已有一个审查在运行，完成后会通知你，不要反复查询。";
    }
    if (this.agentReviews >= MAX_AGENT_REVIEWS) {
      return `已达上限：用户这次输入后你已发起 ${MAX_AGENT_REVIEWS} 次审查。请把情况告诉用户，由用户决定。`;
    }
    const check = await checkStillValid(f.rule.do, this.vars(f.active), signal ?? new AbortController().signal);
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
    if (first === "stop") return this.stopCommand(second, rest[0]);
    if (!second) return this.showOverview(first);
    return this.manualCommand(first, second, rest);
  }

  private showOverview(only?: string): void {
    if (!this.project) return this.host.notify("pi-check：还没有项目", "warning");
    const records = Object.values(this.store.repo(this.project.repoKey)).filter((r) => !only || r.name === only);
    const lines: string[] = [];
    if (records.length === 0) lines.push(only ? `没有名为 ${only} 的规则集。` : "本项目没有注册规则，pi-check 不起作用。");
    for (const record of records) {
      const a = this.active.get(record.name);
      const src = sourceState(record);
      const status = !record.confirmed
        ? "等待确认"
        : src.kind === "same"
          ? "已生效"
          : src.kind === "missing"
            ? "已生效（skill 中的规则文件夹不见了）"
            : `已生效，skill 有改动等待确认（${src.files.length} 个文件）`;
      lines.push(`■ ${record.name}：${status}`, `  来源：${record.source}`);
      if (a) {
        for (const r of a.ruleSet.rules) lines.push(`  - ${r.id}：${r.when.event} → ${r.do.type}${r.do.type === "script" && r.do.background ? "（后台）" : ""}`);
        const p = a.ruleSet.protect;
        if (p.deny.length) lines.push(`  不能编辑：${p.deny.join("、")}`);
        if (p.ask.length) lines.push(`  编辑前先问：${p.ask.join("、")}`);
        const copy = copyState(this.project, record, this.store);
        if (copy.kind === "differs" || copy.kind === "missing") lines.push(`  项目副本 checks/${record.name}/ 与已确认的规则不同`);
      }
    }
    const tasks = this.tasks.list();
    if ([...this.active.values()].some((a) => a.ruleSet.rules.some((r) => r.do.type === "agent"))) {
      lines.push("", `审查者：${this.reviewer.describe()}`);
    }
    if (tasks.length) {
      lines.push("", "后台任务：");
      for (const t of tasks) lines.push(`  #${t.id} ${t.key}（${t.kind === "review" ? "审查" : "规则程序"}，${elapsed(t.startedAt)}）  停止：/check stop ${t.key.replace("/", " ")}`);
    }
    const recent = this.recent.filter((r) => !only || r.key.startsWith(`${only}/`)).slice(-10);
    if (recent.length) {
      lines.push("", "最近结果：");
      for (const r of recent) lines.push(`  ${r.at.toLocaleTimeString()} ${r.key} [${r.event}] ${verdictText(r.verdict)}${r.durationMs ? ` ${(r.durationMs / 1000).toFixed(1)}s` : ""}`);
    }
    this.host.appendUserEntry({ title: "pi-check", body: lines.join("\n"), level: "info" });
  }

  /** 用户确认改动后的规则。 */
  async confirmCommand(name: string | undefined): Promise<string> {
    if (!this.project) return "没有项目";
    if (!name) {
      this.host.notify("用法：/check confirm <name>", "warning");
      return "缺少名字";
    }
    const record = this.store.repo(this.project.repoKey)[name];
    if (!record) {
      this.host.notify(`没有名为 ${name} 的规则集`, "warning");
      return "没有这个规则集";
    }
    const result = await this.reviewAndConfirm(record.source, record);
    this.host.notify(result, result.startsWith("已生效") ? "info" : "warning");
    return result;
  }

  private removeCommand(name: string | undefined): void {
    if (!this.project || !name) return this.host.notify("用法：/check remove <name>", "warning");
    if (!removeRecord(this.store, this.project, name)) return this.host.notify(`没有名为 ${name} 的规则集`, "warning");
    this.tasks.stop((t) => t.key.startsWith(`${name}/`));
    this.restartRules();
    this.host.notify(`已移除规则集 ${name}。项目中的 checks/${name}/ 副本（如有）保持不变。`, "info");
  }

  private stopCommand(name: string | undefined, id: string | undefined): void {
    if (!name || !id) return this.host.notify("用法：/check stop <name> <id>", "warning");
    const n = this.tasks.stop((t) => t.key === ruleKey(name, id));
    this.host.notify(n ? `已停止 ${name}/${id}` : `${name}/${id} 没有在运行`, n ? "info" : "warning");
  }

  private manualCommand(name: string, id: string, args: string[]): void {
    if (this.isChild) return;
    const f = this.find(name, id);
    if (typeof f === "string") return this.host.notify(f, "warning");
    if (f.rule.when.event !== "manual") return this.host.notify(`规则 ${f.key} 不是 manual 规则，不能手动运行`, "warning");
    if (f.rule.do.type === "agent") {
      const state = this.startReview(f, "user");
      this.host.notify(state === "started" ? `审查 ${f.key} 已在后台开始，完成后通知你。` : "本 worktree 已有一个审查在运行。", "info");
      return;
    }
    this.startBackgroundScript(f, {}, "user", () => "", undefined, args);
  }

  // ── check_register ──────────────────────────────────────────────────────────

  async register(path: string, cwd: string): Promise<string> {
    if (this.isChild) return "已拒绝：子 agent 不能注册规则。";
    if (!this.project) this.project = detectProject(cwd);
    if (!this.host.isProjectTrusted()) return "已拒绝：pi-check 只在 pi 已信任的项目中可用。请用户先用 /trust 信任本项目。";
    const dir = resolveCheckDir(path, cwd);
    if (!dir) return `字段有误：${path} 中找不到 check.toml（参数应为 skill 中 check/ 文件夹的路径）。`;
    const inspected = inspectSource(dir);
    if ("problems" in inspected) return `字段有误，没有注册：\n${inspected.problems.map((p) => `- ${p}`).join("\n")}`;
    const name = inspected.ruleSet.name;
    if (RESERVED_NAMES.has(name)) return `字段有误：${name} 是保留字。`;
    const existing = this.store.repo(this.project.repoKey)[name];
    if (existing?.confirmed && existing.source === dir) {
      const src = sourceState(existing);
      const copy = this.copyNote(existing);
      if (src.kind === "same") return `已生效：${this.summary(this.active.get(name)?.ruleSet ?? inspected.ruleSet)}${copy}`;
      if (!this.host.hasUI()) {
        return `等待确认：规则有改动，旧规则继续生效。请用户运行 /check confirm ${name}。${copy}`;
      }
    }
    if (!existing?.confirmed || existing.source !== dir) recordPending(this.store, this.project, dir, inspected.ruleSet);
    if (!this.host.hasUI()) return `等待确认：请用户运行 /check confirm ${name} 后规则才生效。`;
    const record = this.store.repo(this.project.repoKey)[name] as RuleSetRecord;
    const result = await this.reviewAndConfirm(dir, existing?.source === dir ? record : { ...record, source: dir });
    return result;
  }

  /** 向用户展示全部规则（及改动的文件），确认后保存快照。 */
  private async reviewAndConfirm(dir: string, record: RuleSetRecord): Promise<string> {
    const project = this.project as Project;
    const inspected = inspectSource(dir);
    if ("problems" in inspected) return `字段有误：\n${inspected.problems.map((p) => `- ${p}`).join("\n")}`;
    const rs = inspected.ruleSet;
    const src = record.confirmed && record.source === dir ? sourceState(record) : undefined;
    if (src?.kind === "same") return `已生效：${this.summary(rs)}`;
    const changedFiles = src?.kind === "changed" ? src.files : undefined;
    const replacing = record.confirmed && record.source !== dir ? record.source : undefined;
    const ok = await this.host.confirmRuleSet(buildConfirmView(rs, dir, { changedFiles, replacing }));
    if (!ok) {
      return record.confirmed ? `已拒绝：用户没有确认改动，旧规则继续生效。` : `已拒绝：用户没有确认，规则不生效。`;
    }
    const confirmed = confirmRecord(this.store, project, dir, rs);
    let copyNote = "";
    if (confirmed.copyToProject) {
      const changed = writeProjectCopy(project, confirmed, this.store);
      if (changed.length) {
        copyNote = `\n项目副本已更新（${changed.length} 个文件），请提交 checks/${rs.name}/。`;
        this.host.sendToAgent(`${tag} 用户确认了规则集 ${rs.name}，项目里的 checks/${rs.name}/ 已更新，请提交这些改动。`, { wake: false });
      }
    }
    this.restartRules();
    return `已生效：${this.summary(rs)}${copyNote}`;
  }

  private copyNote(record: RuleSetRecord): string {
    if (!this.project) return "";
    const c = copyState(this.project, record, this.store);
    if (c.kind === "missing") return `\n注意：项目里缺少规则副本 checks/${record.name}/，请用户运行 /check confirm ${record.name} 重新生成。`;
    if (c.kind === "differs") {
      return `\n注意：项目里的 checks/${record.name}/ 与已确认的规则不同（可能切到了旧分支）：${c.files.join("、")}。操作不受影响；需要时请用户运行 /check confirm ${record.name}。`;
    }
    return "";
  }

  private summary(rs: RuleSet): string {
    return `规则集 ${rs.name}，${rs.rules.length} 条规则（${rs.rules.map((r) => r.id).join("、")}）。`;
  }

  private restartRules(): void {
    for (const t of this.timers) clearTimeout(t);
    this.timers = [];
    this.reload();
    this.startTimers();
    this.baselineSeen();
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

  private reportStaleness(): void {
    if (!this.project) return;
    for (const record of Object.values(this.store.repo(this.project.repoKey))) {
      if (!record.confirmed) {
        this.tellUser(`规则集 ${record.name} 等待确认`, `运行 /check confirm ${record.name} 后生效。`, "info");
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
      const note = this.copyNote(record);
      if (note) {
        this.tellUser(`规则集 ${record.name} 的项目副本过期`, note.trim(), "info");
        this.pendingContext.push(`${tag}${note}`);
      }
    }
  }

  // ── timer ───────────────────────────────────────────────────────────────────

  private startTimers(): void {
    if (this.isChild || this.disposed) return;
    for (const f of this.rules("timer")) {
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

  fireTimer(f: Found): void {
    if (this.disposed) return;
    const when = f.rule.when;
    if (when.event !== "timer") return;
    const scope = when.changed ? this.changedSincePass(f.key, when.changed) : undefined;
    if (scope && scope.changed.length === 0) return;
    if (f.rule.do.type === "agent") {
      this.startReview(f, "timer");
      return;
    }
    this.startBackgroundScript(
      f,
      scope ? { files: scope.changed } : {},
      "timer",
      () => (when.changed ? this.fingerprintGlobs(when.changed) : ""),
      scope?.current,
    );
  }

  // ── 文件指纹 ────────────────────────────────────────────────────────────────

  private editGlobs(): string[] {
    const out: string[] = [];
    for (const f of this.rules("tool_result")) if (f.rule.when.event === "tool_result") out.push(...f.rule.when.edit);
    return out;
  }

  private baselineSeen(): void {
    this.seen.clear();
    const globs = this.editGlobs();
    if (!this.project || globs.length === 0) return;
    for (const rel of listProjectFiles(this.project)) {
      if (matchesAny(rel, globs)) this.seen.set(rel, this.hasher.hash(join(this.project.root, rel)));
    }
  }

  private markSeen(files: string[]): void {
    if (!this.project) return;
    for (const rel of files) this.seen.set(rel, this.hasher.hash(join(this.project.root, rel)));
  }

  /** 内容变了、还没被 tool_result 规则检查过的文件。 */
  unseenFiles(): string[] {
    const globs = this.editGlobs();
    if (!this.project || globs.length === 0) return [];
    const out: string[] = [];
    for (const rel of listProjectFiles(this.project)) {
      if (!matchesAny(rel, globs)) continue;
      const h = this.hasher.hash(join(this.project.root, rel));
      if (h !== "-" && this.seen.get(rel) !== h) out.push(rel);
    }
    return out;
  }

  /** 与上次通过时比较，改动（含新增、删除）的文件。 */
  changedSincePass(key: string, globs: string[]): { changed: string[]; current: Record<string, string> } {
    const project = this.project as Project;
    const current: Record<string, string> = {};
    for (const rel of listProjectFiles(project)) {
      if (matchesAny(rel, globs)) current[rel] = this.hasher.hash(join(project.root, rel));
    }
    const pass = this.store.readState(project.worktreeKey).passed[key];
    if (!pass) return { changed: Object.keys(current).sort(), current };
    const changed = new Set<string>();
    for (const [rel, h] of Object.entries(current)) if (pass.files[rel] !== h) changed.add(rel);
    for (const rel of Object.keys(pass.files)) if (!(rel in current)) changed.add(rel);
    return { changed: [...changed].sort(), current };
  }

  private savePass(key: string, files: Record<string, string>): void {
    if (!this.project) return;
    this.store.updateState(this.project.worktreeKey, (s) => {
      s.passed[key] = { files, at: new Date().toISOString() };
    });
  }

  private fingerprint(files: string[]): string {
    return this.project ? this.hasher.fingerprint(this.project.root, files) : "";
  }

  private fingerprintGlobs(globs: string[]): string {
    if (!this.project) return "";
    return this.fingerprint(listProjectFiles(this.project).filter((rel) => matchesAny(rel, globs)));
  }

  // ── 工具函数 ────────────────────────────────────────────────────────────────

  private *rules(event: EventName): Generator<Found> {
    for (const active of this.active.values()) {
      for (const rule of active.ruleSet.rules) {
        if (rule.when.event === event) yield { active, rule, key: ruleKey(active.ruleSet.name, rule.id) };
      }
    }
  }

  private find(name: string, id: string): Found | string {
    const active = this.active.get(name);
    if (!active) return `没有已生效的规则集 ${name}`;
    const rule = active.ruleSet.rules.find((r) => r.id === id);
    if (!rule) return `规则集 ${name} 中没有规则 ${id}`;
    return { active, rule, key: ruleKey(name, id) };
  }

  private vars(active: Active): Vars {
    return { here: active.snapshot, project: (this.project as Project).root };
  }

  private async runScriptRule(
    f: Found,
    extra: Partial<Vars>,
    initiator: Initiator,
    signal?: AbortSignal,
    extraArgs?: string[],
  ): Promise<RunResult> {
    const action = f.rule.do as ScriptDo;
    const res = await runScript({
      run: action.run,
      vars: { ...this.vars(f.active), ...extra },
      timeoutMs: action.timeoutMs,
      ...(signal ? { signal } : {}),
      ...(extraArgs ? { extraArgs } : {}),
      env: { PI_CHECK: "1", PI_CHECK_RULE: f.key, PI_CHECK_EVENT: f.rule.when.event },
    });
    this.record(f, initiator, res.verdict, res.output, res.durationMs);
    return res;
  }

  private record(f: Found, initiator: Initiator, verdict: Report["verdict"], output: string, durationMs?: number): void {
    this.recent.push({ key: f.key, event: f.rule.when.event, initiator, verdict, output, at: new Date(), ...(durationMs !== undefined ? { durationMs } : {}) });
    if (this.recent.length > RECENT_LIMIT) this.recent.splice(0, this.recent.length - RECENT_LIMIT);
  }

  /** 规则程序出错或超时：只告诉用户，不要求 agent 改代码。 */
  private reportRuleError(key: string, res: RunResult): void {
    this.tellUser(`规则 ${key} 自己出错`, `${res.output || "（没有输出）"}\n这不是被检查代码的问题，没有要求 agent 修改。`, "error");
  }

  tellUser(title: string, body: string, level: UserEntry["level"]): void {
    if (this.disposed) return;
    this.host.notify(`pi-check：${title}`, level);
    this.host.appendUserEntry({ title, body, level });
    this.host.emit("pi-check:attention", { title, body, level });
  }

  private updateStatus(): void {
    if (this.disposed) return;
    const tasks = this.tasks.list();
    if (tasks.length === 0) {
      this.host.setStatus(this.active.size > 0 ? `✓ check` : undefined);
      return;
    }
    this.host.setStatus(`⟳ check: ${tasks.map((t) => t.key).join(", ")}`);
  }

  /** 测试用：当前的计数 */
  get counters(): { settleContinued: boolean; wakes: number; agentReviews: number } {
    return { settleContinued: this.settleContinued, wakes: this.wakes, agentReviews: this.agentReviews };
  }

  get running(): TaskInfo[] {
    return this.tasks.list();
  }

  hasProjectCopy(name: string): boolean {
    return !!this.project && existsSync(projectCopyDir(this.project, name));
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
