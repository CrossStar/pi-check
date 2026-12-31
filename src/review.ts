/**
 * 独立审查（设计 §7）：
 *
 *  1. 准备任务。运行 prompt 命令，它打印审查任务。退出码 0：现有审查仍然有效；3：需要审查。
 *  2. 启动审查者。另开一个 pi 进程，不带对话历史、扩展和 skill，默认只有 read、grep、find、ls。
 *  3. 核对。审查结束后再次运行 prompt 命令；打印的任务与开始时不同，说明内容改过，结果作废。
 *  4. 写入。把审查者的最后一条回复写入 output，再运行一次 prompt 命令；仍返回 3，
 *     说明格式不对，恢复旧文件。
 *
 * prompt 也可以只是一个任务文件，这时无法判断结果是否过期，通知中写明审查开始的时间。
 */

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { execArgv, substitute, type Vars } from "./runner.ts";
import type { AgentDo } from "./types.ts";

export type ReviewStatus = "written" | "valid" | "stale" | "bad-format" | "error" | "aborted";

export interface ReviewResult {
  status: ReviewStatus;
  /** 给发起者看的说明 */
  message: string;
}

const PROMPT_TIMEOUT_MS = 120_000;

/** 启动 pi 的命令。优先使用当前进程的入口，保证与正在运行的 pi 是同一版本。 */
export function piCommand(): string[] {
  const override = process.env.PI_CHECK_PI_COMMAND;
  if (override) return override.split(" ").filter(Boolean);
  const entry = process.argv[1];
  if (entry && /(^|[\\/])(pi|cli\.(m?js|ts))$/.test(entry) && existsSync(entry)) return [process.execPath, entry];
  return ["pi"];
}

export function reviewerArgs(action: AgentDo, output: string): string[] {
  const instruction =
    `按上面的任务独立审查当前项目。你只能读文件，不要尝试修改任何文件。` +
    `最后一条回复只写审查意见本身，按任务要求的格式；它会被原样写入 ${output}。`;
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
    action.tools.join(","),
    ...(action.model ? ["--model", action.model] : []),
    "--",
    instruction,
  ];
}

type Task = { kind: "valid"; text: string } | { kind: "review"; text: string } | { kind: "error"; text: string };

async function prepareTask(action: AgentDo, vars: Vars, signal: AbortSignal): Promise<Task> {
  if (typeof action.prompt === "string") {
    const path = resolve(vars.project, substitute([action.prompt], vars)[0] as string);
    try {
      return { kind: "review", text: readFileSync(path, "utf8") };
    } catch (error) {
      return { kind: "error", text: `读不了任务文件 ${path}：${(error as Error).message}` };
    }
  }
  const r = await execArgv(substitute(action.prompt, vars), { cwd: vars.project, timeoutMs: PROMPT_TIMEOUT_MS, signal });
  if (r.aborted) return { kind: "error", text: "已停止" };
  if (r.code === 0 && !r.timedOut) return { kind: "valid", text: r.stdout.trim() };
  if (r.code === 3 && !r.timedOut) return { kind: "review", text: r.stdout };
  const why = r.spawnError ?? (r.timedOut ? "超时" : `退出码 ${r.code}`);
  return { kind: "error", text: `prompt 命令出错（${why}）\n${r.stdout}\n${r.stderr}`.trim() };
}

/** 第 1 步：只准备任务，供 check_run 立即判断「仍然有效」。 */
export async function checkStillValid(
  action: AgentDo,
  vars: Vars,
  signal: AbortSignal,
): Promise<{ valid: boolean; error?: string; summary: string }> {
  if (typeof action.prompt === "string") return { valid: false, summary: "" };
  const t = await prepareTask(action, vars, signal);
  if (t.kind === "error") return { valid: false, error: t.text, summary: "" };
  return { valid: t.kind === "valid", summary: t.text };
}

export interface ReviewOptions {
  action: AgentDo;
  vars: Vars;
  signal: AbortSignal;
  /** 测试时替换审查者 */
  reviewerCommand?: string[];
}

export async function runReview(opts: ReviewOptions): Promise<ReviewResult> {
  const { action, vars, signal } = opts;
  const startedAt = new Date();
  const output = resolve(vars.project, action.output);

  // 1. 准备任务
  const task = await prepareTask(action, vars, signal);
  if (signal.aborted) return { status: "aborted", message: "审查已停止，旧文件保持不变。" };
  if (task.kind === "error") return { status: "error", message: task.text };
  if (task.kind === "valid") return { status: "valid", message: `现有审查仍然有效。${task.text ? `\n${task.text}` : ""}` };

  // 2. 启动审查者
  const argv = [...(opts.reviewerCommand ?? piCommand()), ...reviewerArgs(action, action.output)];
  const r = await execArgv(argv, {
    cwd: vars.project,
    timeoutMs: action.timeoutMs,
    signal,
    stdin: task.text,
    env: { PI_CHECK_REVIEWER: "1" },
  });
  if (r.aborted || signal.aborted) return { status: "aborted", message: "审查已停止，旧文件保持不变。" };
  if (r.timedOut) {
    return { status: "error", message: `审查者超过 ${Math.round(action.timeoutMs / 60000)} 分钟没有完成，已结束。旧文件保持不变。` };
  }
  const reply = r.stdout.trim();
  if (r.code !== 0 || !reply) {
    const why = r.spawnError ?? `退出码 ${r.code}`;
    return { status: "error", message: `审查者出错（${why}），旧文件保持不变。\n${r.stderr.trim().slice(-2000)}`.trim() };
  }

  // 3. 核对
  if (Array.isArray(action.prompt)) {
    const again = await prepareTask(action, vars, signal);
    if (signal.aborted) return { status: "aborted", message: "审查已停止，旧文件保持不变。" };
    if (again.kind !== "review" || again.text !== task.text) {
      return { status: "stale", message: "审查期间所查内容改过，结果作废，旧文件保持不变。需要时请重新发起审查。" };
    }
  }

  // 4. 写入
  const old = existsSync(output) ? readFileSync(output) : undefined;
  mkdirSync(dirname(output), { recursive: true });
  writeFileSync(output, `${reply}\n`);
  if (Array.isArray(action.prompt)) {
    const check = await prepareTask(action, vars, new AbortController().signal);
    if (check.kind !== "valid") {
      if (old === undefined) rmSync(output, { force: true });
      else writeFileSync(output, old);
      const why = check.kind === "review" ? "prompt 命令仍认为需要审查，审查意见的格式可能不对" : check.text;
      return { status: "bad-format", message: `审查意见没有写入：${why}。已恢复 ${basename(output)} 的旧内容。` };
    }
  }
  const when = typeof action.prompt === "string" ? `（审查开始于 ${startedAt.toLocaleString()}，之后的改动不在审查范围内）` : "";
  return { status: "written", message: `审查完成，意见已写入 ${action.output}${when}。` };
}
