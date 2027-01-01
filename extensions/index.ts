/**
 * pi-check：把 skill 中能由程序判断的要求，按时机交给规则程序执行。
 * 设计见 docs/pi-check-design.pdf。本文件只负责把 pi 的事件接到 Engine 上。
 */

import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { confirmText, quoteArg } from "../src/confirm.ts";
import { Engine, type Host, type UserEntry } from "../src/engine.ts";
import { EventRemote } from "../src/remote.ts";
import { PiPrintReviewer, SubagentReviewer } from "../src/reviewer.ts";
import { Store } from "../src/store.ts";
import { showConfirm, showOverview, showRequests } from "./confirm-view.ts";

const MESSAGE_TYPE = "pi-check";
const ENTRY_TYPE = "pi-check-report";

/** 注册记录与快照所在的目录，默认 pi 的配置目录。PI_CHECK_HOME 可覆盖，供测试使用。 */
const storeBase = () => process.env.PI_CHECK_HOME ?? getAgentDir();

/**
 * 同一进程中的主会话。pi-subagents 在同一进程内启动子 agent，子 agent 的扩展实例
 * 在主会话仍然存活时开始；据此判断，子 agent 只执行保护、tool_call 与 tool_result（设计 §9）。
 */
const PRIMARY = Symbol.for("pi-check.primary");
type Global = typeof globalThis & { [PRIMARY]?: object };

export default function piCheck(pi: ExtensionAPI): void {
  if (process.env.PI_CHECK_REVIEWER === "1") return;

  let ctxRef: ExtensionContext | undefined;
  let engine: Engine | undefined;
  const token = {};

  // 审查者：pi-subagents 可用（收到 subagents:ready，且在 TUI/RPC 界面）时用子 agent，审查过程在界面中可见；
  // 否则另起 pi -p。必须在工厂函数中订阅，subagents:ready 在 pi-subagents 的 session_start 中发出。
  const reviewer = new SubagentReviewer({
    events: pi.events,
    fallback: new PiPrintReviewer(),
    mode: () => ctxRef?.mode ?? "print",
  });

  // 远端提供者（中立协议 remote:rpc:*，例如 pi-ssh）。在工厂函数中订阅，才收得到所有 remote:state 广播。
  const remote = new EventRemote(pi.events);

  const host: Host = {
    isIdle: () => ctxRef?.isIdle() ?? true,
    hasUI: () => ctxRef?.hasUI ?? false,
    mode: () => ctxRef?.mode ?? "print",
    isProjectTrusted: () => ctxRef?.isProjectTrusted() ?? false,
    notify: (text, level) => {
      if (ctxRef?.hasUI) ctxRef.ui.notify(text, level);
      else if (level !== "info") process.stderr.write(`${text}\n`);
    },
    select: async (title, options) => (ctxRef?.hasUI ? ctxRef.ui.select(title, options, { blockedKind: "permission" }) : undefined),
    confirmRuleSet: async (view) => {
      const ctx = ctxRef;
      if (!ctx?.hasUI) return false;
      if (ctx.mode === "tui") return showConfirm(ctx.ui, view);
      // RPC 等没有终端组件的界面：用纯文本
      const choice = await ctx.ui.select(confirmText(view), ["确认生效", "拒绝"], { blockedKind: "permission" });
      return choice === "确认生效";
    },
    input: async (title, prefill) => {
      const ctx = ctxRef;
      if (!ctx?.hasUI) return undefined;
      // ui.input 不能预填；有预填内容时用单行也能用的 editor
      if (prefill !== undefined) return ctx.ui.editor(title, prefill).then((v) => v?.replace(/\s*\n\s*/g, " "));
      return ctx.ui.input(title, undefined, { blockedKind: "question" });
    },
    showRequests: async (view, args) => {
      const ctx = ctxRef;
      if (!ctx?.hasUI || ctx.mode !== "tui") return null;
      return showRequests(ctx.ui, view, args.map((a) => a.map(quoteArg).join(" ")));
    },
    showOverview: async (view, live) => {
      const ctx = ctxRef;
      if (!ctx?.hasUI || ctx.mode !== "tui") return null;
      return showOverview(ctx.ui, view, live);
    },
    setStatus: (text) => {
      if (ctxRef?.hasUI) ctxRef.ui.setStatus("pi-check", text);
    },
    sendToAgent: (text, { wake }) => {
      pi.sendMessage({ customType: MESSAGE_TYPE, content: text, display: true }, { deliverAs: "steer", triggerTurn: wake });
    },
    appendUserEntry: (data: UserEntry) => {
      pi.appendEntry(ENTRY_TYPE, data);
      if (!ctxRef?.hasUI && data.level !== "info") process.stderr.write(`[pi-check] ${data.title}\n${data.body}\n`);
    },
    emit: (event, data) => pi.events.emit(event, data),
    reviewer,
    remote,
  };

  pi.registerEntryRenderer<UserEntry>(ENTRY_TYPE, (entry, _options, theme) => {
    const d = entry.data;
    if (!d) return undefined;
    const color = d.level === "error" ? "error" : d.level === "warning" ? "warning" : "accent";
    return new Text(`${theme.fg(color, theme.bold(`[pi-check] ${d.title}`))}\n${theme.fg("muted", d.body)}`, 1, 0);
  });

  pi.on("session_start", async (event, ctx) => {
    ctxRef = ctx;
    engine?.shutdown();
    const g = globalThis as Global;
    const isChild = g[PRIMARY] !== undefined && g[PRIMARY] !== token;
    if (!isChild) g[PRIMARY] = token;
    engine = new Engine(host, new Store(storeBase()), isChild);
    await engine.start(ctx.cwd, event.reason);
    if (!isChild) pi.events.emit("pi-check:ready", { rules: engine.active.size });
  });

  pi.on("session_shutdown", async () => {
    engine?.shutdown();
    const g = globalThis as Global;
    if (g[PRIMARY] === token) delete g[PRIMARY];
  });

  pi.on("before_agent_start", async (event, ctx) => {
    ctxRef = ctx;
    const text = engine?.beforeAgentStart(event.messageType === "user");
    if (!text) return undefined;
    return { message: { customType: MESSAGE_TYPE, content: text, display: true } };
  });

  pi.on("tool_call", async (event, ctx) => {
    ctxRef = ctx;
    if (!engine) return undefined;
    return engine.toolCall(event.toolName, event.input as Record<string, unknown>, ctx.cwd, event.toolCallId);
  });

  pi.on("tool_result", async (event, ctx) => {
    engine?.toolResult(event.toolName, event.input, event.isError, ctx.cwd, (event as { details?: unknown }).details, event.toolCallId);
    return undefined;
  });

  pi.on("turn_end", async (event, ctx) => {
    ctxRef = ctx;
    const message = await engine?.turnEnd();
    if (!message) return undefined;
    return {
      entries: [...event.entries, { type: "custom_message", customType: MESSAGE_TYPE, content: message, display: true }],
      continue: true,
    };
  });

  pi.on("agent_before_settle", async (event, ctx) => {
    ctxRef = ctx;
    if (!engine || event.outcome === "aborted") return undefined;
    const outcome = await engine.beforeSettle();
    if (!outcome.message) return undefined;
    return {
      entries: [...event.entries, { type: "custom_message", customType: MESSAGE_TYPE, content: outcome.message, display: true }],
      continue: outcome.continue,
    };
  });

  pi.on("agent_settled", async (event, ctx) => {
    ctxRef = ctx;
    engine?.settled(event.aborted);
  });

  pi.on("session_compact", async (_event, ctx) => {
    ctxRef = ctx;
    await engine?.compacted();
  });

  pi.registerTool({
    name: "check_register",
    label: "Check Register",
    description:
      "注册一个 skill 的 pi-check 规则。参数是 skill 中 check/ 文件夹的绝对路径。" +
      "返回：已生效、等待确认（用户确认后才生效）、已拒绝，或字段有误（指出哪条规则写错）。已注册时直接返回当前规则。",
    promptSnippet: "Register a skill's pi-check rules (check/ folder) so they are enforced",
    promptGuidelines: [
      "Call check_register when a skill tells you to register its check/ folder; pass the absolute path of that folder.",
      "When pi-check blocks an action or reports a rule failure, fix the problem as described; do not work around the rule or edit the rules. Raise disagreements with the user.",
    ],
    parameters: Type.Object({
      path: Type.String({ description: "skill 中 check/ 文件夹的绝对路径" }),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      ctxRef = ctx;
      if (!engine) engine = new Engine(host, new Store(storeBase()));
      const text = await engine.register(params.path, ctx.cwd);
      return { content: [{ type: "text", text }], details: {} };
    },
  });

  pi.registerTool({
    name: "check_run",
    label: "Check Run",
    description:
      "发起一条 pi-check 独立审查（manual 规则，type = agent）。立即返回：已开始、正在审查、仍然有效或已达上限。" +
      "审查在后台运行，完成后会通知你；期间去做不改变所查内容的工作，不要等待或反复查询。",
    promptSnippet: "Start a background pi-check independent review (name, id)",
    promptGuidelines: [
      "Use check_run only for review rules a skill tells you to start; after it returns 已开始, continue other work and wait for the completion notice instead of polling.",
    ],
    parameters: Type.Object({
      name: Type.String({ description: "规则集名字" }),
      id: Type.String({ description: "规则 id" }),
    }),
    async execute(_id, params, signal, _onUpdate, ctx) {
      ctxRef = ctx;
      const text = engine ? await engine.agentRunReview(params.name, params.id, signal) : "pi-check 还没有启动";
      return { content: [{ type: "text", text }], details: {} };
    },
  });

  pi.registerTool({
    name: "check_request",
    label: "Check Request",
    description:
      "请求用户运行一条只能由用户运行的 pi-check 规则（manual + script，例如批准一项决定）。" +
      "立即返回「已提交，等用户决定」或「已在等待」，不会等用户；用户用 /check requests 运行、改参数后运行或拒绝，结果作为消息送给你。",
    promptSnippet: "Ask the user to run a user-only pi-check rule (name, id, args, reason)",
    promptGuidelines: [
      "Use check_request when pi-check says a command can only be run by the user, or a skill tells you to request a user decision; give a clear reason. Do not wait or poll for the result.",
    ],
    parameters: Type.Object({
      name: Type.String({ description: "规则集名字" }),
      id: Type.String({ description: "规则 id" }),
      args: Type.Optional(Type.Array(Type.String(), { description: "建议的参数，用户可以修改" })),
      reason: Type.String({ description: "给用户看的理由：为什么需要运行、建议怎么决定" }),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      ctxRef = ctx;
      const text = engine ? await engine.requestRun(params.name, params.id, params.args ?? [], params.reason) : "pi-check 还没有启动";
      return { content: [{ type: "text", text }], details: {} };
    },
  });

  // 快捷键：打开 /check 面板。alt+down 在主界面没有被 pi 占用（只在模型排序界面中使用）
  pi.registerShortcut("alt+down", {
    description: "pi-check：打开 /check 面板",
    handler: async (ctx) => {
      ctxRef = ctx;
      if (!engine) {
        engine = new Engine(host, new Store(storeBase()));
        await engine.start(ctx.cwd, "startup");
      }
      await engine.command("");
    },
  });

  pi.registerCommand("check", {
    description: "pi-check：查看规则与结果；requests 处理 agent 的请求；confirm/remove/stop <name>；或运行 manual 规则 <name> <id> [参数]",
    getArgumentCompletions: (prefix) => {
      const words = prefix.split(/\s+/);
      if (words.length > 1 || !engine) return null;
      const items = ["confirm", "remove", "stop", "requests", ...engine.active.keys()].filter((v) => v.startsWith(words[0] ?? ""));
      return items.length ? items.map((v) => ({ value: v, label: v })) : null;
    },
    handler: async (args, ctx) => {
      ctxRef = ctx;
      if (!engine) {
        engine = new Engine(host, new Store(storeBase()));
        await engine.start(ctx.cwd, "startup");
      }
      await engine.command(args);
    },
  });
}
