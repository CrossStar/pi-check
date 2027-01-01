/**
 * 审查者：给一段任务，返回最后一条回复。独立审查（review.ts）只通过这个接口使用它，
 * 不关心审查者是另起的 pi -p 进程，还是 pi-subagents 中的子 agent。
 *
 * 两种实现：
 *  - PiPrintReviewer：另起 `pi -p`，不带会话、扩展、skill 与上下文文件，任务从标准输入传入。
 *  - SubagentReviewer：经 pi.events 调用 pi-subagents 的 RPC，启动类型为 pi-check-reviewer 的子 agent，
 *    审查过程在 pi 界面中可见。pi-subagents 不可用或调用失败时，回退到 PiPrintReviewer。
 *
 * 本文件不依赖 pi：事件总线只用到 on/emit 两个方法。
 */

import { existsSync } from "node:fs";
import { execArgv } from "./runner.ts";
import { REVIEW_TOOLS_DEFAULT } from "./types.ts";
import { type EventBus, rpc, type RpcReply } from "./rpc.ts";

export interface ReviewerRequest {
  /** 审查任务（prompt 命令的输出或任务文件的内容） */
  task: string;
  /** 附在任务后的要求：只读、最后一条回复写什么 */
  instruction: string;
  tools: string[];
  model?: string;
  timeoutMs: number;
  signal: AbortSignal;
  /** 项目根目录，审查者在这里工作 */
  cwd: string;
  /** 显示用，例如 "research/audit" */
  label: string;
}

export type ReviewerReply =
  | { ok: true; text: string; by: string }
  | { ok: false; reason: "aborted" | "timeout" | "error"; error: string; by: string };

export interface Reviewer {
  /** 显示在 /check 列表中，例如「pi-subagents」或「pi -p（pi-subagents 不可用：……）」 */
  describe(): string;
  run(req: ReviewerRequest): Promise<ReviewerReply>;
}

// ── pi -p ──────────────────────────────────────────────────────────────────

/** 启动 pi 的命令。优先使用当前进程的入口，保证与正在运行的 pi 是同一版本。 */
export function piCommand(): string[] {
  const override = process.env.PI_CHECK_PI_COMMAND;
  if (override) return override.split(" ").filter(Boolean);
  const entry = process.argv[1];
  if (entry && /(^|[\\/])(pi|cli\.(m?js|ts))$/.test(entry) && existsSync(entry)) return [process.execPath, entry];
  return ["pi"];
}

export function reviewerArgs(req: Pick<ReviewerRequest, "tools" | "model" | "instruction">): string[] {
  return [
    "-p",
    "--no-session",
    "--no-extensions",
    "--no-mcp",
    "--no-skills",
    "--no-prompt-templates",
    "--no-themes",
    "--no-context-files",
    "--tools",
    req.tools.join(","),
    ...(req.model ? ["--model", req.model] : []),
    "--",
    req.instruction,
  ];
}

export class PiPrintReviewer implements Reviewer {
  /** 测试时替换 pi 命令；默认每次调用 piCommand()，使 PI_CHECK_PI_COMMAND 随时生效 */
  private readonly command?: string[];

  constructor(command?: string[]) {
    this.command = command;
  }

  describe(): string {
    return "pi -p";
  }

  async run(req: ReviewerRequest): Promise<ReviewerReply> {
    const by = req.model ? `pi -p，模型 ${req.model}` : "pi -p";
    const argv = [...(this.command ?? piCommand()), ...reviewerArgs(req)];
    const r = await execArgv(argv, {
      cwd: req.cwd,
      timeoutMs: req.timeoutMs,
      signal: req.signal,
      stdin: req.task,
      env: { PI_CHECK_REVIEWER: "1" },
    });
    if (r.aborted || req.signal.aborted) return { ok: false, reason: "aborted", error: "已停止", by };
    if (r.timedOut) return { ok: false, reason: "timeout", error: "超时", by };
    const text = r.stdout.trim();
    if (r.code !== 0 || !text) {
      const why = r.spawnError ?? (r.code !== 0 ? `退出码 ${r.code}` : "没有回复");
      return { ok: false, reason: "error", error: `${why}\n${r.stderr.trim().slice(-2000)}`.trim(), by };
    }
    return { ok: true, text, by };
  }
}

// ── pi-subagents ───────────────────────────────────────────────────────────

export type { EventBus } from "./rpc.ts";

/** pi-check 作为 pi 包安装时，经 package.json 的 pi.subagents 声明的子 agent 类型（agents/pi-check-reviewer.md） */
export const REVIEWER_AGENT_TYPE = "pi-check-reviewer";

const PING_TIMEOUT_MS = 2000;
const SPAWN_TIMEOUT_MS = 30_000;

interface SettledEvent {
  id: string;
  type?: string;
  status?: string;
  result?: string;
  error?: string;
}

export interface SubagentReviewerOptions {
  events: EventBus;
  /** 回退用的审查者 */
  fallback: Reviewer;
  /** 当前界面："tui" | "rpc" | "json" | "print" */
  mode: () => string;
  /** pi-subagents 的进程内注册表，用于核对子 agent 的类型；默认读 globalThis */
  registry?: () => { getRecord(id: string): { type?: string } | undefined } | undefined;
}

/**
 * 经 pi-subagents 的跨扩展 RPC 启动审查者。
 *
 * 隔离：子 agent 类型 pi-check-reviewer 只有 read、grep、find、ls，不加载扩展与 skill（isolated），
 * pi-subagents 始终不加载上下文文件；spawn 时不继承对话（inheritContext: false）。
 * 子 agent 的类型在 spawn 时按名字解析，找不到时 pi-subagents 会换成 fallbackSubagent（可能带写入工具），
 * 所以启动后核对实际类型，不一致立即停止并回退到 pi -p。
 */
export class SubagentReviewer implements Reviewer {
  private ready = false;
  private lastProblem?: string;
  private readonly opts: SubagentReviewerOptions;

  constructor(opts: SubagentReviewerOptions) {
    this.opts = opts;
    opts.events.on("subagents:ready", () => {
      this.ready = true;
      this.lastProblem = undefined;
    });
    opts.events.on("subagents:disposed", () => {
      this.ready = false;
    });
  }

  /** 不能用 pi-subagents 的原因；可用时为 undefined */
  private unavailable(req?: Pick<ReviewerRequest, "tools">): string | undefined {
    if (!this.ready) return "没有加载 pi-subagents";
    const mode = this.opts.mode();
    if (mode !== "tui" && mode !== "rpc") return `${mode} 模式下不用子 agent`;
    if (req && !sameTools(req.tools, REVIEW_TOOLS_DEFAULT)) return `规则指定了工具 ${req.tools.join(",")}，子 agent 类型只有只读工具`;
    return undefined;
  }

  describe(): string {
    const why = this.unavailable() ?? this.lastProblem;
    return why ? `${this.opts.fallback.describe()}（pi-subagents 不可用：${why}）` : "pi-subagents";
  }

  private async fall(req: ReviewerRequest, why: string): Promise<ReviewerReply> {
    const reply = await this.opts.fallback.run(req);
    return { ...reply, by: `${reply.by}（未用 pi-subagents：${why}）` };
  }

  private rpc(channel: string, params: Record<string, unknown>, timeoutMs: number): Promise<RpcReply> {
    return rpc(this.opts.events, channel, params, timeoutMs);
  }

  private stop(id: string): void {
    void this.rpc("subagents:rpc:stop", { agentId: id }, PING_TIMEOUT_MS);
  }

  /** 告诉 pi-subagents 结果已由 pi-check 处理，不再通知主 agent */
  private consume(id: string): void {
    void this.rpc("subagents:rpc:consume", { agentId: id }, PING_TIMEOUT_MS);
  }

  /** 子 agent 实际用的模型（provider/id）；pi-subagents 在会话建立后记下。拿不到时 undefined */
  private registryModel(id: string): string | undefined {
    const reg =
      this.opts.registry?.() ??
      ((globalThis as Record<symbol, unknown>)[Symbol.for("pi-subagents:manager")] as
        | { getRecord(id: string): { invocation?: { modelId?: string } } | undefined }
        | undefined);
    try {
      return (reg?.getRecord(id) as { invocation?: { modelId?: string } } | undefined)?.invocation?.modelId;
    } catch {
      return undefined;
    }
  }

  private registryType(id: string): string | undefined {
    const reg =
      this.opts.registry?.() ??
      ((globalThis as Record<symbol, unknown>)[Symbol.for("pi-subagents:manager")] as
        | { getRecord(id: string): { type?: string } | undefined }
        | undefined);
    try {
      return reg?.getRecord(id)?.type;
    } catch {
      return undefined;
    }
  }

  async run(req: ReviewerRequest): Promise<ReviewerReply> {
    let by = "pi-subagents";
    const why = this.unavailable(req);
    if (why) return this.fall(req, why);
    const ping = await this.rpc("subagents:rpc:ping", {}, PING_TIMEOUT_MS);
    if (!ping.success) {
      this.lastProblem = `ping 失败：${ping.error}`;
      return this.fall(req, this.lastProblem);
    }
    if (req.signal.aborted) return { ok: false, reason: "aborted", error: "已停止", by };

    // spawn 的回应之前，子 agent 可能已经开始（甚至结束），所以先开始记录事件
    const startedTypes = new Map<string, string | undefined>();
    const settled = new Map<string, SettledEvent>();
    let myId: string | undefined;
    let onSettled: ((e: SettledEvent) => void) | undefined;
    const offs = [
      this.opts.events.on("subagents:started", (d) => {
        const e = d as SettledEvent;
        if (e?.id) startedTypes.set(e.id, e.type);
      }),
      ...["subagents:completed", "subagents:failed"].map((ch) =>
        this.opts.events.on(ch, (d) => {
          const e = d as SettledEvent;
          if (!e?.id) return;
          settled.set(e.id, e);
          if (e.id === myId) {
            // 同步 consume：pi-subagents 据此不再把结果作为通知送给主 agent
            this.consume(e.id);
            onSettled?.(e);
          }
        }),
      ),
    ];
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    req.signal.addEventListener("abort", onAbort, { once: true });
    try {
      const spawn = await this.rpc(
        "subagents:rpc:spawn",
        {
          type: REVIEWER_AGENT_TYPE,
          prompt: `${req.task}\n\n${req.instruction}`,
          options: {
            description: `pi-check 审查 ${req.label}`,
            isolated: true,
            inheritContext: false,
            cwd: req.cwd,
            signal: controller.signal,
            ...(req.model ? { model: req.model } : {}),
          },
        },
        SPAWN_TIMEOUT_MS,
      );
      if (!spawn.success) {
        this.lastProblem = `启动子 agent 失败：${spawn.error}`;
        return this.fall(req, this.lastProblem);
      }
      const id = (spawn.data as { id?: string } | undefined)?.id;
      if (!id) {
        this.lastProblem = "启动子 agent 没有返回 id";
        return this.fall(req, this.lastProblem);
      }
      myId = id;
      const actual = startedTypes.get(id) ?? this.registryType(id);
      if (actual?.toLowerCase() !== REVIEWER_AGENT_TYPE) {
        // 类型不对：pi-subagents 换成了别的类型（可能有写入工具）。立即停止，不让它审查。
        this.stop(id);
        this.consume(id);
        this.lastProblem = `pi-subagents 中没有 ${REVIEWER_AGENT_TYPE} 类型（实际为 ${actual ?? "未知"}；pi-check 需作为 pi 包安装）`;
        return this.fall(req, this.lastProblem);
      }

      const early = settled.get(id);
      const outcome = await new Promise<SettledEvent | "timeout" | "aborted">((resolve) => {
        if (early) {
          this.consume(id);
          resolve(early);
          return;
        }
        const timer = setTimeout(() => finish("timeout"), req.timeoutMs);
        const onStop = () => finish("aborted");
        function finish(v: SettledEvent | "timeout" | "aborted") {
          clearTimeout(timer);
          req.signal.removeEventListener("abort", onStop);
          resolve(v);
        }
        onSettled = finish;
        if (req.signal.aborted) finish("aborted");
        else req.signal.addEventListener("abort", onStop, { once: true });
      });
      if (outcome === "timeout" || outcome === "aborted") {
        controller.abort();
        this.stop(id);
        this.consume(id);
        return outcome === "aborted"
          ? { ok: false, reason: "aborted", error: "已停止", by }
          : { ok: false, reason: "timeout", error: "超时", by };
      }
      const model = this.registryModel(id);
      if (model) by = `pi-subagents，模型 ${model}`;
      const text = (outcome.result ?? "").trim();
      if (outcome.status === "completed" || outcome.status === "steered") {
        if (text) return { ok: true, text, by };
        return { ok: false, reason: "error", error: "子 agent 没有回复", by };
      }
      if (outcome.status === "stopped" && req.signal.aborted) return { ok: false, reason: "aborted", error: "已停止", by };
      return { ok: false, reason: "error", error: `子 agent ${outcome.status ?? "失败"}${outcome.error ? `：${outcome.error}` : ""}`, by };
    } finally {
      req.signal.removeEventListener("abort", onAbort);
      for (const off of offs) off();
    }
  }
}

function sameTools(a: readonly string[], b: readonly string[]): boolean {
  const x = [...new Set(a)].sort();
  const y = [...new Set(b)].sort();
  return x.length === y.length && x.every((v, i) => v === y[i]);
}
