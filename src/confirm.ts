/**
 * 确认规则集时给用户看的内容。这里只组织数据，不依赖终端界面：
 * TUI 中由 extensions/confirm-view.ts 显示成可滚动的列表，其他界面用 confirmText 显示成纯文本。
 */

import type { EventName, Rule, RuleSet } from "./types.ts";

export interface ConfirmSection {
  /** 列表中的一行 */
  label: string;
  /** 列表中的第二列：什么时候执行 */
  when?: string;
  /** 列表中的第三列：一句话说明 */
  summary: string;
  /** 选中时下方显示的全文 */
  body: string;
  /** 需要用户特别注意（改动、替换） */
  attention?: boolean;
  /** /check 面板：这一项可用的操作（按键与底部提示） */
  actions?: { key: string; label: string }[];
  /** 列表第一列：状态图标与文字 */
  status?: Status;
  /** 所属分组；与上一项不同时，列表中先画一行组名 */
  group?: string;
}

/** 颜色用主题的名字：success 正常、warning 要你处理、error 出错、accent 进行中、muted 次要 */
export type Tone = "success" | "warning" | "error" | "accent" | "muted";

export interface Status {
  icon: string;
  text: string;
  tone: Tone;
}

export interface ConfirmView {
  name: string;
  source: string;
  /** 标题下方的一行概况 */
  overview: string;
  sections: ConfirmSection[];
  /** 标题栏左侧「check · 标题」中的标题 */
  title?: string;
  /** 标题栏右侧的摘要；没有时显示 overview */
  badges?: { text: string; tone: Tone }[];
  /** 列表的表头（状态、名称、时机或范围、说明）；没有时不画表头 */
  columns?: string[];
}

export const WHEN_TEXT: Record<EventName, string> = {
  tool_call: "操作前",
  tool_result: "编辑后",
  agent_settled: "停下时",
  timer: "定时",
  session_compact: "压缩后",
  session_start: "会话开始",
  manual: "手动",
};

export function buildConfirmView(
  rs: RuleSet,
  source: string,
  extra: { changedFiles?: string[]; replacing?: string; warning?: string },
): ConfirmView {
  const sections: ConfirmSection[] = [];
  if (extra.warning) {
    sections.push({ label: "注意", summary: extra.warning.split("\n")[0] as string, body: extra.warning, attention: true });
  }
  if (extra.replacing) {
    sections.push({
      label: "替换",
      summary: `将替换同名规则集，原来源 ${extra.replacing}`,
      body: `确认后，规则集 ${rs.name} 改为从下面的来源运行，原来源不再使用：\n\n原来源：${extra.replacing}\n新来源：${source}`,
      attention: true,
    });
  }
  if (extra.changedFiles?.length) {
    const n = extra.changedFiles.length;
    sections.push({
      label: "改动",
      summary: `${n} 个文件与上次确认时不同`,
      body: `与上次确认时相比，这些文件有改动。确认之前，旧规则继续生效。\n\n${extra.changedFiles.map((f) => `• ${f}`).join("\n")}`,
      attention: true,
    });
  }
  const protect = protectBody(rs);
  if (protect) sections.push({ label: "保护", summary: protectSummary(rs), body: protect });
  for (const r of rs.rules) {
    sections.push({ label: r.id, when: whenLabel(r), summary: ruleSummary(r), body: ruleBody(r) });
  }
  const counts = rs.rules.length || !(rs.protect.deny.length + rs.protect.ask.length) ? [`${rs.rules.length} 条规则`] : [];
  if (rs.protect.deny.length + rs.protect.ask.length) counts.push(`${rs.protect.deny.length + rs.protect.ask.length} 处保护`);
  if (rs.copyToProject) counts.push(`复制到 checks/${rs.name}/`);
  return { name: rs.name, source, overview: counts.join(" · "), sections, title: `确认规则集 ${rs.name}`, columns: ["项", "时机", "说明"] };
}

/** 没有 TUI 时的纯文本 */
export function confirmText(view: ConfirmView): string {
  const out = [`pi-check：确认规则集 ${view.name}？`, `来源：${view.source}`, view.overview];
  for (const s of view.sections) {
    out.push("", `【${s.label}】${s.when ? `${s.when} · ` : ""}${s.summary}`, ...s.body.split("\n").map((l) => `  ${l}`));
  }
  return out.join("\n");
}

function whenLabel(r: Rule): string {
  const base = WHEN_TEXT[r.when.event];
  if (r.do.type === "agent") return `${base} · 审查`;
  return r.do.background ? `${base} · 后台` : base;
}

/**
 * 规则说明的第一句。check.toml 的注释格式由 skill 决定，这里只做通用的清理：
 * 去掉装饰线、开头的编号与规则 id、「用途：」之类的标签。
 */
export function ruleSummary(r: Rule): string {
  for (const raw of r.note.split("\n")) {
    let line = raw.replace(/[─━═—-]{2,}/g, " ").trim();
    line = line.replace(new RegExp(`^\\d*[.、]?\\s*${escapeRegExp(r.id)}\\s*[：:]\\s*`), "");
    line = line.replace(/^[^\s：:]{1,6}[：:]\s*/, (m) => (/^(用途|说明|目的|作用)/.test(m) ? "" : m));
    line = line.replace(/[：:]$/, "").trim();
    if (line) return line;
  }
  return r.do.type === "script" ? r.do.run.join(" ") : `独立审查，意见写入 ${r.do.output}`;
}

export function ruleBody(r: Rule): string {
  const lines: string[] = [];
  lines.push(`时机：${describeWhen(r)}`);
  if (r.do.type === "script") {
    lines.push(`运行：${r.do.run.join(" ")}`);
    lines.push(`限时 ${r.do.timeoutMs / 1000} 秒${r.do.background ? "，后台运行" : ""}`);
  } else {
    const prompt = typeof r.do.prompt === "string" ? r.do.prompt : r.do.prompt.join(" ");
    lines.push(`独立审查：任务来自 ${prompt}`);
    lines.push(`意见写入 ${r.do.output}；审查者可用工具 ${r.do.tools.join("、")}；限时 ${r.do.timeoutMs / 1000} 秒`);
  }
  const note = trimNote(r.note);
  if (note) lines.push("", note);
  return lines.join("\n");
}

export function describeWhen(r: Rule): string {
  const w = r.when;
  switch (w.event) {
    case "tool_call":
      return w.command ? `运行匹配 ${w.commandSource} 的命令之前${w.unless ? `（除非匹配 ${w.unless.source}）` : ""}` : `编辑 ${w.edit.join("、")} 之前`;
    case "tool_result":
      return `编辑 ${w.edit.join("、")} 之后（同一轮合并运行）`;
    case "agent_settled":
      return w.changed ? `agent 停下时，${w.changed.join("、")} 有改动才运行` : "agent 停下时";
    case "timer":
      return `${w.cron ? `按 cron ${w.cron}` : `每 ${(w.everyMs ?? 0) / 1000} 秒`}${w.changed ? `，${w.changed.join("、")} 有改动才运行` : ""}`;
    case "session_compact":
      return "上下文压缩之后，输出放进上下文";
    case "session_start":
      return "会话开始时，输出放进上下文";
    case "manual":
      return r.do.type === "agent" ? "agent 用 check_run 或用户用 /check 发起" : "只由用户用 /check 运行";
  }
}

/** 去掉注释开头的装饰线和空行 */
function trimNote(note: string): string {
  const lines = note.split("\n");
  while (lines.length && (lines[0]?.trim() === "" || /^[─━═—\-\s\d]*[\w-]*[：:]?[^─━═—]*[─━═—]{3,}\s*$/.test(lines[0] ?? ""))) lines.shift();
  while (lines.length && lines.at(-1)?.trim() === "") lines.pop();
  return lines.join("\n");
}

function protectSummary(rs: RuleSet): string {
  const parts: string[] = [];
  if (rs.protect.deny.length) parts.push(`禁止编辑 ${rs.protect.deny.length} 处`);
  if (rs.protect.ask.length) parts.push(`先问你 ${rs.protect.ask.length} 处`);
  if (rs.copyToProject) parts.push("复制到项目");
  return parts.join("，");
}

function protectBody(rs: RuleSet): string {
  const lines: string[] = [];
  if (rs.protect.deny.length) lines.push("agent 不能编辑：", ...rs.protect.deny.map((p) => `• ${p}`));
  if (rs.protect.ask.length) lines.push(...(lines.length ? [""] : []), "agent 编辑前先问你：", ...rs.protect.ask.map((p) => `• ${p}`));
  if (rs.copyToProject) {
    lines.push(...(lines.length ? [""] : []), `确认后把规则复制到项目的 checks/${rs.name}/（tests/ 除外），供没有 agent 时使用，例如集群作业；由 agent 提交。`);
  }
  return lines.join("\n");
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// ── check_request：等用户决定的请求 ─────────────────────────────────────────

export interface RequestItem {
  name: string;
  ruleId: string;
  args: readonly string[];
  reason: string;
  createdAt: string;
  updatedAt: string;
  /** 项目（远端时含主机） */
  where: string;
  remote: boolean;
  /** 规则；规则集已移除或规则不存在时 undefined */
  rule?: Rule;
}

/** 一条请求对应的完整命令（与用户直接输入的相同） */
export function requestCommand(name: string, ruleId: string, args: readonly string[]): string {
  return ["/check", name, ruleId, ...args.map(quoteArg)].join(" ");
}

/** 与 splitArgs 相反：需要时加引号 */
export function quoteArg(a: string): string {
  if (a !== "" && !/[\s"'\\]/.test(a)) return a;
  return `"${a.replace(/(["\\])/g, "\\$1")}"`;
}

/** /check requests 的列表界面：每条请求一行，下方是理由、完整命令与规则说明 */
export function buildRequestsView(items: readonly RequestItem[]): ConfirmView {
  const sections: ConfirmSection[] = items.map((r) => {
    const command = requestCommand(r.name, r.ruleId, r.args);
    const body = [
      `理由：${r.reason}`,
      "",
      `完整命令：${command}`,
      `项目：${r.where}`,
      `提交于 ${new Date(r.createdAt).toLocaleString()}${r.updatedAt !== r.createdAt ? `，理由更新于 ${new Date(r.updatedAt).toLocaleString()}` : ""}`,
      "",
      r.rule ? `规则 ${r.name}/${r.ruleId}：\n${ruleBody(r.rule)}` : `规则 ${r.name}/${r.ruleId} 已不存在（规则集被移除或改过），运行会失败。`,
    ].join("\n");
    return {
      label: `${r.name} ${r.ruleId}`,
      when: `${r.remote ? "远端 · " : ""}${age(r.createdAt)}`,
      summary: r.reason.split("\n")[0] ?? "",
      body,
      ...(r.rule ? {} : { attention: true }),
    };
  });
  return {
    name: "requests",
    source: "agent 请求你运行只由用户执行的规则",
    overview: `${items.length} 个待你决定`,
    sections,
    title: "待你决定的请求",
    badges: [{ text: `⚠ ${items.length} 个待你决定`, tone: "warning" }],
    columns: ["规则", "提交", "理由"],
  };
}

/** 没有 TUI 时的纯文本列表 */
export function requestsText(items: readonly RequestItem[]): string {
  if (items.length === 0) return "没有待你决定的请求。";
  const out = [`待你决定的请求（${items.length} 个）：`];
  for (const [i, r] of items.entries()) {
    out.push("", `${i + 1}. ${requestCommand(r.name, r.ruleId, r.args)}${r.remote ? `（${r.where}）` : ""}`, `   理由：${r.reason}`);
  }
  out.push("", "在 TUI 或 RPC 界面中运行 /check requests 处理。");
  return out.join("\n");
}

function age(iso: string): string {
  const s = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 1000));
  if (s < 60) return "刚才";
  if (s < 3600) return `${Math.floor(s / 60)} 分钟前`;
  if (s < 86400) return `${Math.floor(s / 3600)} 小时前`;
  return `${Math.floor(s / 86400)} 天前`;
}
