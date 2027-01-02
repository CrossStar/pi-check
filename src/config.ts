/**
 * 读取并校验 check.toml。字段写错就拒绝，并指出是哪条规则。
 * 校验与 pi-check-skill-writer/scripts/check_skill.py 保持一致。
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseToml } from "smol-toml";
import { parseCron } from "./cron.ts";
import {
  type AgentDo,
  EVENTS,
  type EventName,
  RESERVED_NAMES,
  REVIEW_TOOLS_DEFAULT,
  type Rule,
  type RuleSet,
  type ScriptDo,
  type When,
} from "./types.ts";

export class ConfigError extends Error {
  readonly problems: string[];
  constructor(problems: string[]) {
    super(problems.join("\n"));
    this.problems = problems;
  }
}

const WHEN_KEYS: Record<EventName, string[]> = {
  tool_call: ["command", "unless", "edit"],
  tool_result: ["edit"],
  agent_settled: ["changed"],
  timer: ["every", "cron", "changed"],
  session_compact: [],
  session_start: [],
  manual: [],
};
const AGENT_EVENTS = new Set<EventName>(["agent_settled", "timer", "manual"]);
const BACKGROUND_EVENTS = new Set<EventName>(["tool_result", "agent_settled"]);
const NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const FAST_EVENTS = new Set<EventName>(["tool_call", "tool_result"]);

type Table = Record<string, unknown>;

function isTable(v: unknown): v is Table {
  return typeof v === "object" && v !== null && !Array.isArray(v) && !(v instanceof Date);
}

function isStringList(v: unknown): v is string[] {
  return Array.isArray(v) && v.length > 0 && v.every((s) => typeof s === "string" && s.length > 0);
}

function unknownKeys(table: Table, allowed: readonly string[]): string[] {
  return Object.keys(table).filter((k) => !allowed.includes(k));
}

/** 正则使用 JavaScript 与 Python 都支持的写法；这里按 JavaScript 编译。 */
function compileRegex(source: unknown, key: string, out: string[]): RegExp | undefined {
  if (typeof source !== "string" || !source) {
    out.push(`${key} 是非空的正则字符串`);
    return undefined;
  }
  try {
    return new RegExp(source);
  } catch (error) {
    out.push(`${key} 不是合法的正则：${(error as Error).message}`);
    return undefined;
  }
}

export function parseEvery(text: unknown): number | undefined {
  const m = typeof text === "string" ? /^([1-9]\d*)([mh])$/.exec(text) : null;
  if (!m) return undefined;
  return Number(m[1]) * (m[2] === "h" ? 3_600_000 : 60_000);
}

function parseWhen(raw: Table, out: string[]): When | undefined {
  const event = raw.event as EventName;
  if (!EVENTS.includes(event)) {
    out.push(`event 写成 ${JSON.stringify(raw.event)}，只能是 ${EVENTS.join("、")}`);
    return undefined;
  }
  const keys = Object.keys(raw).filter((k) => k !== "event");
  for (const k of keys.filter((k) => !WHEN_KEYS[event].includes(k))) out.push(`event 是 ${event}，不能写 ${k}`);
  for (const k of ["edit", "changed"] as const) {
    if (k in raw && !isStringList(raw[k])) out.push(`${k} 是非空的字符串列表`);
  }
  switch (event) {
    case "tool_call": {
      const hasCommand = "command" in raw;
      if (hasCommand === "edit" in raw) {
        out.push("tool_call 要写 command 或 edit，二选一");
        return undefined;
      }
      if ("unless" in raw && !hasCommand) out.push("unless 只能和 command 一起写");
      if (!hasCommand) return { event, edit: raw.edit as string[] };
      const command = compileRegex(raw.command, "command", out);
      const unless = "unless" in raw ? compileRegex(raw.unless, "unless", out) : undefined;
      if (!command) return undefined;
      return { event, command, commandSource: raw.command as string, ...(unless ? { unless } : {}) };
    }
    case "tool_result":
      if (!("edit" in raw)) out.push("tool_result 要写 edit");
      return { event, edit: raw.edit as string[] };
    case "agent_settled":
      return { event, ...(raw.changed ? { changed: raw.changed as string[] } : {}) };
    case "timer": {
      if (("every" in raw) === ("cron" in raw)) {
        out.push("timer 要写 every 或 cron，二选一");
        return undefined;
      }
      const changed = raw.changed ? { changed: raw.changed as string[] } : {};
      if ("every" in raw) {
        const everyMs = parseEvery(raw.every);
        if (everyMs === undefined) out.push('every 写成 "30m" 或 "2h"');
        return { event, everyMs: everyMs ?? 0, ...changed };
      }
      try {
        parseCron(String(raw.cron));
      } catch (error) {
        out.push(`cron 写错了：${(error as Error).message}`);
      }
      return { event, cron: String(raw.cron), ...changed };
    }
    default:
      return { event } as When;
  }
}

const VARS = /\{(\w+)\}/g;

function checkVariables(args: readonly string[], when: When, out: string[]): void {
  const allowed = new Set(["here", "project"]);
  if ("edit" in when && when.edit) allowed.add("files");
  if ("changed" in when && when.changed) allowed.add("files");
  if (when.event === "tool_call" && when.command) allowed.add("command");
  for (const arg of args) {
    for (const m of arg.matchAll(VARS)) {
      if (!allowed.has(m[1] as string)) out.push(`这里不能用变量 {${m[1]}}`);
    }
  }
}

function parseDo(raw: Table, when: When, here: string, out: string[]): ScriptDo | AgentDo | undefined {
  const type = raw.type;
  const event = when.event;
  const timeout = raw.timeout;
  if ("timeout" in raw && (typeof timeout !== "number" || !(timeout > 0))) out.push("timeout 是大于 0 的秒数");
  if (type === "script") {
    for (const k of unknownKeys(raw, ["type", "run", "timeout", "background"])) out.push(`type 是 script，不能写 ${k}`);
    if (!("run" in raw)) out.push("type 是 script，缺少 run");
    else if (!isStringList(raw.run)) out.push("run 是非空的字符串列表");
    if ("background" in raw && (typeof raw.background !== "boolean" || !BACKGROUND_EVENTS.has(event))) {
      out.push("background 是 true 或 false，只能用于 tool_result、agent_settled");
    }
    const run = isStringList(raw.run) ? raw.run : [];
    checkVariables(run, when, out);
    checkHereFiles(run, here, out);
    const defaultSec = FAST_EVENTS.has(event) ? 10 : 60;
    return {
      type: "script",
      run,
      timeoutMs: (typeof timeout === "number" ? timeout : defaultSec) * 1000,
      background: raw.background === true,
    };
  }
  if (type === "agent") {
    for (const k of unknownKeys(raw, ["type", "prompt", "output", "tools", "model", "timeout"])) {
      out.push(`type 是 agent，不能写 ${k}`);
    }
    for (const k of ["prompt", "output"]) if (!(k in raw)) out.push(`type 是 agent，缺少 ${k}`);
    if (!AGENT_EVENTS.has(event)) out.push(`${event} 不能用 agent，只能用于 agent_settled、manual、timer`);
    const prompt = raw.prompt;
    if (prompt !== undefined && !(typeof prompt === "string" && prompt) && !isStringList(prompt)) {
      out.push("prompt 是文件路径，或命令的参数列表");
    }
    if ("output" in raw && (typeof raw.output !== "string" || !raw.output)) out.push("output 是文件路径");
    if ("tools" in raw && !isStringList(raw.tools)) out.push("tools 是非空的字符串列表");
    if ("model" in raw && typeof raw.model !== "string") out.push("model 是字符串");
    const promptArgs = Array.isArray(prompt) ? (prompt as string[]) : typeof prompt === "string" ? [prompt] : [];
    checkVariables(promptArgs, when, out);
    checkHereFiles(promptArgs, here, out);
    return {
      type: "agent",
      prompt: (prompt as string | string[]) ?? "",
      output: String(raw.output ?? ""),
      tools: isStringList(raw.tools) ? raw.tools : REVIEW_TOOLS_DEFAULT,
      ...(typeof raw.model === "string" ? { model: raw.model } : {}),
      timeoutMs: (typeof timeout === "number" ? timeout : 1800) * 1000,
    };
  }
  out.push(`type 写成 ${JSON.stringify(type)}，只能是 script、agent`);
  return undefined;
}

function checkHereFiles(args: readonly string[], here: string, out: string[]): void {
  for (const arg of args) {
    if (!arg.startsWith("{here}/")) continue;
    const rel = arg.slice("{here}/".length);
    if (rel.includes("{")) continue;
    try {
      readFileSync(join(here, rel));
    } catch {
      out.push(`找不到 check/${rel}`);
    }
  }
}

/** 每个 [[rule]] 前紧接着的注释，按出现顺序。 */
export function ruleComments(text: string): string[] {
  const out: string[] = [];
  let block: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.startsWith("#")) {
      block.push(trimmed.replace(/^#+\s?/, ""));
      continue;
    }
    if (/^\[\[\s*rule\s*\]\]/.test(trimmed)) out.push(block.join("\n").trim());
    block = [];
  }
  return out;
}

/** 解析 `<here>/check.toml`。有任何问题都抛出 ConfigError，列出全部问题。 */
export function loadRuleSet(here: string): RuleSet {
  let text: string;
  try {
    text = readFileSync(join(here, "check.toml"), "utf8");
  } catch {
    throw new ConfigError([`找不到 ${join(here, "check.toml")}`]);
  }
  return parseRuleSet(text, here);
}

export function parseRuleSet(text: string, here: string): RuleSet {
  let data: Table;
  try {
    data = parseToml(text) as Table;
  } catch (error) {
    throw new ConfigError([`check.toml 不是合法的 TOML：${(error as Error).message}`]);
  }
  const out: string[] = [];
  for (const k of unknownKeys(data, ["version", "name", "copy_to_project", "requires_git", "protect", "rule"])) out.push(`不认识的字段 ${k}`);
  if (data.version !== 1) out.push("version 要写 1");
  const name = data.name;
  if (typeof name !== "string" || !NAME.test(name) || RESERVED_NAMES.has(name)) {
    out.push(`name 只用小写字母、数字、连字符，且不能是 ${[...RESERVED_NAMES].join("、")}`);
  }
  if ("copy_to_project" in data && typeof data.copy_to_project !== "boolean") out.push("copy_to_project 是 true 或 false");
  if ("requires_git" in data && typeof data.requires_git !== "boolean") out.push("requires_git 是 true 或 false");

  const protectRaw = data.protect ?? {};
  const protect = { deny: [] as string[], ask: [] as string[] };
  if (!isTable(protectRaw)) out.push("protect 是一个表");
  else {
    for (const k of unknownKeys(protectRaw, ["deny", "ask"])) out.push(`protect 不能写 ${k}`);
    for (const k of ["deny", "ask"] as const) {
      if (!(k in protectRaw)) continue;
      if (isStringList(protectRaw[k])) protect[k] = protectRaw[k];
      else out.push(`protect.${k} 是非空的路径列表`);
    }
  }

  const rawRules = data.rule ?? [];
  if (!Array.isArray(rawRules)) out.push("rule 要写成 [[rule]]");
  const notes = ruleComments(text);
  const rules: Rule[] = [];
  const seen = new Set<string>();
  (Array.isArray(rawRules) ? rawRules : []).forEach((raw: unknown, index) => {
    const found: string[] = [];
    const table = isTable(raw) ? raw : {};
    const id = typeof table.id === "string" ? table.id : "";
    const key = id || `第 ${index + 1} 条`;
    for (const k of unknownKeys(table, ["id", "when", "do"])) found.push(`不认识的字段 ${k}`);
    if (!NAME.test(id)) found.push("id 只用小写字母、数字、连字符");
    if (seen.has(key)) found.push("id 重复");
    seen.add(key);
    const whenRaw = isTable(table.when) ? table.when : undefined;
    const doRaw = isTable(table.do) ? table.do : undefined;
    if (!whenRaw) found.push("缺少 [rule.when]");
    if (!doRaw) found.push("缺少 [rule.do]");
    const when = whenRaw ? parseWhen(whenRaw, found) : undefined;
    const action = when && doRaw ? parseDo(doRaw, when, here, found) : undefined;
    if (action?.type === "agent" && action.output && !protect.deny.includes(action.output)) {
      found.push(`把 ${action.output} 列进 protect.deny，否则 agent 可以绕过审查直接写它`);
    }
    out.push(...found.map((p) => `${key}：${p}`));
    if (when && action && found.length === 0) rules.push({ id, when, do: action, note: notes[index] ?? "" });
  });
  if (rules.length === 0 && protect.deny.length === 0 && protect.ask.length === 0 && out.length === 0) {
    out.push("没有任何规则");
  }
  if (out.length > 0) throw new ConfigError(out);
  return {
    name: name as string,
    copyToProject: data.copy_to_project === true,
    requiresGit: data.requires_git === true,
    protect,
    rules,
    here,
  };
}
