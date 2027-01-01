/**
 * 独立审查（设计 §7）：
 *
 *  1. 准备任务。运行 prompt 命令，它打印审查任务。退出码 0：现有审查仍然有效；3：需要审查。
 *  2. 审查者执行。审查者（reviewer.ts：pi-subagents 的子 agent，或另起的 pi -p）不带对话历史、
 *     扩展和 skill，默认只有 read、grep、find、ls，只读文件，不写 output。
 *  3. 核对。审查结束后再次运行 prompt 命令；打印的任务与开始时不同，说明内容改过，结果作废。
 *  4. 生成并写入。机器用的元数据（如指纹）由 skill 的程序加，不让审查者照抄：
 *     把回复写进临时文件，带 PI_CHECK_REVIEW_REPLY=<路径> 再运行 prompt 命令——
 *       退出码 0：标准输出就是 output 的完整内容。原子写入后不带该变量再运行一次，
 *                必须返回 0；否则恢复旧文件，按规则程序出错报告。
 *       退出码 3：回复缺少必需内容，标准输出说明缺什么。把说明交回审查者整理一次（不重新审查），
 *                再走一遍第 3、4 步；仍不行就把原始回复存进 pi-check 的存储目录，不丢内容。
 *       其他：规则程序出错，原始回复同样保存。
 *
 * prompt 也可以只是一个任务文件：没有程序可以生成元数据，回复原样写入；
 * 也无法判断结果是否过期，通知中写明审查开始的时间。
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { type Reviewer, type ReviewerReply, type ReviewerRequest } from "./reviewer.ts";
import { execArgv, type ExecResult, substitute, type Vars } from "./runner.ts";
import type { AgentDo } from "./types.ts";

/**
 * 审查所在的位置：prompt 命令在哪里运行、output 写在哪里、审查者在哪个目录读文件。
 * 本机项目就是项目目录；远端项目的 prompt 命令与 output 在远端，审查者读本机的只读镜像（src/remote.ts）。
 */
export interface ReviewIO {
  /** 运行 prompt 命令（参数已替换变量），cwd 是项目根目录。reply 不为空时写进临时文件，经 PI_CHECK_REVIEW_REPLY 传给命令。 */
  exec(argv: readonly string[], opts: { timeoutMs: number; signal: AbortSignal; reply?: string }): Promise<ExecResult>;
  /** 读任务文件（prompt 是文件时），路径相对项目根目录 */
  readTask(rel: string): Promise<string>;
  readOutput(): Promise<Buffer | undefined>;
  /** 原子写入 output */
  writeOutput(data: string | Buffer): Promise<void>;
  removeOutput(): Promise<void>;
  /** 审查者读文件的目录；cleanup 在审查结束后调用。note 写进结果说明。 */
  reviewerDir(signal: AbortSignal): Promise<{ cwd: string; cleanup(): Promise<void>; note?: string }>;
}

/** 本机项目：直接在项目目录中运行与读写 */
export function localReviewIO(project: string, output: string): ReviewIO {
  const abs = resolve(project, output);
  return {
    async exec(argv, opts) {
      if (opts.reply === undefined) return execArgv(argv, { cwd: project, timeoutMs: opts.timeoutMs, signal: opts.signal });
      const dir = mkdtempSync(join(tmpdir(), "pi-check-reply-"));
      const file = join(dir, "reply.md");
      try {
        writeFileSync(file, opts.reply);
        return await execArgv(argv, { cwd: project, timeoutMs: opts.timeoutMs, signal: opts.signal, env: { [REPLY_ENV]: file } });
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
    async readTask(rel) {
      return readFileSync(resolve(project, rel), "utf8");
    },
    async readOutput() {
      return existsSync(abs) ? readFileSync(abs) : undefined;
    },
    async writeOutput(data) {
      writeAtomic(abs, data);
    },
    async removeOutput() {
      rmSync(abs, { force: true });
    },
    async reviewerDir() {
      return { cwd: project, cleanup: async () => {} };
    },
  };
}

export type ReviewStatus = "written" | "valid" | "stale" | "bad-format" | "error" | "aborted";

export interface ReviewResult {
  status: ReviewStatus;
  /** 给发起者看的说明 */
  message: string;
  /** 没有写入 output 时，审查者原始回复的保存位置 */
  saved?: string;
}

/** 第 4 步：prompt 命令从这个环境变量读审查者的回复 */
export const REPLY_ENV = "PI_CHECK_REVIEW_REPLY";

const PROMPT_TIMEOUT_MS = 120_000;
/** 回复缺少必需内容时，交回审查者整理的次数 */
const MAX_REPAIRS = 1;

export function reviewInstruction(output: string): string {
  return (
    `按上面的任务独立审查当前项目。你只能读文件，不要尝试修改任何文件。` +
    `一次列出你发现的全部问题，不要留到下一轮审查。` +
    `最后一条回复只写审查意见本身，按任务要求的格式；pi-check 会把它交给规则程序生成 ${output}。`
  );
}

/** 兜底的整理任务：原任务 + 上次的回复 + 程序的说明。只整理格式，不重新审查。 */
export function repairTask(task: string, reply: string, explanation: string): string {
  return [
    task.trim(),
    "",
    "---",
    "上面的任务已经审查完毕，审查者的回复如下（在 <reply> 与 </reply> 之间）：",
    "<reply>",
    reply.trim(),
    "</reply>",
    "",
    "检查程序认为这份回复缺少必需内容，说明如下：",
    explanation.trim() || "（程序没有给出说明）",
  ].join("\n");
}

export const REPAIR_INSTRUCTION =
  "不要重新审查，也不要读文件。只把上面的回复整理成符合任务要求格式的完整回复，保留其中的全部意见，" +
  "作为你的最后一条回复，不加其他文字。";

type Task = { kind: "valid"; text: string } | { kind: "review"; text: string } | { kind: "error"; text: string };

async function runPrompt(io: ReviewIO, action: AgentDo & { prompt: string[] }, vars: Vars, signal: AbortSignal, reply?: string) {
  return io.exec(substitute(action.prompt, vars), { timeoutMs: PROMPT_TIMEOUT_MS, signal, ...(reply !== undefined ? { reply } : {}) });
}

async function prepareTask(io: ReviewIO, action: AgentDo, vars: Vars, signal: AbortSignal): Promise<Task> {
  if (typeof action.prompt === "string") {
    const rel = substitute([action.prompt], vars)[0] as string;
    try {
      return { kind: "review", text: await io.readTask(rel) };
    } catch (error) {
      return { kind: "error", text: `读不了任务文件 ${rel}：${(error as Error).message}` };
    }
  }
  const r = await runPrompt(io, action as AgentDo & { prompt: string[] }, vars, signal);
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
  io: ReviewIO = localReviewIO(vars.project, action.output),
): Promise<{ valid: boolean; error?: string; summary: string }> {
  if (typeof action.prompt === "string") return { valid: false, summary: "" };
  const t = await prepareTask(io, action, vars, signal);
  if (t.kind === "error") return { valid: false, error: t.text, summary: "" };
  return { valid: t.kind === "valid", summary: t.text };
}

export interface ReviewOptions {
  action: AgentDo;
  vars: Vars;
  signal: AbortSignal;
  reviewer: Reviewer;
  /** 显示用，例如 "research/audit" */
  label: string;
  /** 没有写入 output 时保存原始回复的目录（pi-check 的存储目录中，不在项目里） */
  saveDir: string;
  /** 审查所在的位置；省略时是本机项目目录 */
  io?: ReviewIO;
}

type Finalized =
  | { kind: "written" }
  | { kind: "missing"; explanation: string }
  | { kind: "error"; message: string }
  | { kind: "aborted" };

const ABORTED: ReviewResult = { status: "aborted", message: "审查已停止，旧文件保持不变。" };

/** 先写临时文件再改名，读 output 的程序不会看到写了一半的内容。 */
function writeAtomic(path: string, data: string | Buffer): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.pi-check-${process.pid}.tmp`;
  writeFileSync(tmp, data);
  renameSync(tmp, path);
}

/** 第 4 步（prompt 是命令）：由程序生成 output，写入后再确认一次。 */
async function finalize(io: ReviewIO, action: AgentDo & { prompt: string[] }, vars: Vars, output: string, reply: string, signal: AbortSignal): Promise<Finalized> {
  const r = await runPrompt(io, action, vars, signal, `${reply}\n`);
  if (r.aborted || signal.aborted) return { kind: "aborted" };
  if (r.code === 3 && !r.timedOut) return { kind: "missing", explanation: r.stdout.trim() };
  if (r.code !== 0 || r.timedOut) {
    const why = r.spawnError ?? (r.timedOut ? "超时" : `退出码 ${r.code}`);
    return { kind: "error", message: `prompt 命令生成审查文件时出错（${why}）\n${r.stdout}\n${r.stderr}`.trim() };
  }
  if (!r.stdout.trim()) return { kind: "error", message: "prompt 命令生成审查文件时退出码为 0，但没有输出内容。" };

  const old = await io.readOutput();
  await io.writeOutput(r.stdout.endsWith("\n") ? r.stdout : `${r.stdout}\n`);
  const check = await prepareTask(io, action, vars, new AbortController().signal);
  if (check.kind === "valid") return { kind: "written" };
  if (old === undefined) await io.removeOutput();
  else await io.writeOutput(old);
  const why = check.kind === "review" ? "写入后 prompt 命令仍认为需要审查" : check.text;
  return { kind: "error", message: `prompt 命令生成的文件没有通过它自己的确认（${why}），已恢复 ${basename(output)} 的旧内容。` };
}

function saveReply(saveDir: string, label: string, reply: string, why: string): string {
  mkdirSync(saveDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const path = join(saveDir, `${label.replace(/[^\w.-]+/g, "-")}-${stamp}.md`);
  writeFileSync(path, `<!-- pi-check：没有写入 output 的审查回复。原因：${why.replace(/-->/g, "—>").split("\n")[0]} -->\n\n${reply}\n`);
  return path;
}

function reviewerFailure(reply: Extract<ReviewerReply, { ok: false }>, timeoutMs: number): ReviewResult {
  if (reply.reason === "aborted") return ABORTED;
  if (reply.reason === "timeout") {
    return { status: "error", message: `审查者（${reply.by}）超过 ${Math.round(timeoutMs / 60000)} 分钟没有完成，已结束。旧文件保持不变。` };
  }
  return { status: "error", message: `审查者（${reply.by}）出错，旧文件保持不变。\n${reply.error}`.trim() };
}

export async function runReview(opts: ReviewOptions): Promise<ReviewResult> {
  const { action, vars, signal } = opts;
  const io = opts.io ?? localReviewIO(vars.project, action.output);

  // 1. 准备任务
  const task = await prepareTask(io, action, vars, signal);
  if (signal.aborted) return ABORTED;
  if (task.kind === "error") return { status: "error", message: task.text };
  if (task.kind === "valid") return { status: "valid", message: `现有审查仍然有效。${task.text ? `\n${task.text}` : ""}` };

  let dir: Awaited<ReturnType<ReviewIO["reviewerDir"]>>;
  try {
    dir = await io.reviewerDir(signal);
  } catch (error) {
    if (signal.aborted) return ABORTED;
    return { status: "error", message: `准备审查者读文件的目录失败：${(error as Error).message}` };
  }
  try {
    const res = await review(opts, io, task.text, dir.cwd);
    return dir.note && res.status === "written" ? { ...res, message: `${res.message}\n${dir.note}` } : res;
  } finally {
    await dir.cleanup().catch(() => {});
  }
}

async function review(opts: ReviewOptions, io: ReviewIO, taskText: string, cwd: string): Promise<ReviewResult> {
  const { action, vars, signal, reviewer } = opts;
  const startedAt = new Date();
  const task = { text: taskText };
  const base: Omit<ReviewerRequest, "task" | "instruction"> = {
    tools: action.tools,
    ...(action.model ? { model: action.model } : {}),
    timeoutMs: action.timeoutMs,
    signal,
    cwd,
    label: opts.label,
  };

  // 2. 审查者执行
  const first = await reviewer.run({ ...base, task: task.text, instruction: reviewInstruction(action.output) });
  if (signal.aborted) return ABORTED;
  if (!first.ok) return reviewerFailure(first, action.timeoutMs);
  const by = `（审查者：${first.by}）`;

  // prompt 是任务文件：原样写入
  if (!Array.isArray(action.prompt)) {
    await io.writeOutput(`${first.text}\n`);
    return { status: "written", message: `审查完成，意见已写入 ${action.output}（审查开始于 ${startedAt.toLocaleString()}，之后的改动不在审查范围内）。${by}` };
  }
  const command = action as AgentDo & { prompt: string[] };

  let reply = first.text;
  for (let repairs = 0; ; repairs++) {
    // 3. 核对
    const again = await prepareTask(io, command, vars, signal);
    if (signal.aborted) return ABORTED;
    if (again.kind !== "review" || again.text !== task.text) {
      const saved = saveReply(opts.saveDir, opts.label, reply, "审查期间所查内容改过");
      return { status: "stale", message: `审查期间所查内容改过，结果作废，旧文件保持不变。需要时请重新发起审查。审查者的回复已保存到 ${saved}。${by}`, saved };
    }

    // 4. 生成并写入
    const fin = await finalize(io, command, vars, action.output, reply, signal);
    if (fin.kind === "aborted") return ABORTED;
    if (fin.kind === "written") {
      const note = repairs > 0 ? "（回复经审查者整理过一次格式）" : "";
      return { status: "written", message: `审查完成，意见已写入 ${action.output}${note}。${by}` };
    }
    if (fin.kind === "error") {
      const saved = saveReply(opts.saveDir, opts.label, reply, "规则程序出错");
      return { status: "error", message: `${fin.message}\n审查者的回复已保存到 ${saved}。这是规则程序的问题，不是被审查代码的问题。`, saved };
    }
    if (repairs >= MAX_REPAIRS) {
      const saved = saveReply(opts.saveDir, opts.label, reply, fin.explanation);
      return {
        status: "bad-format",
        message: `审查意见没有写入：整理后的回复仍缺少必需内容（${fin.explanation.split("\n")[0] || "程序没有说明"}）。${basename(action.output)} 保持旧内容；审查者的回复已保存到 ${saved}。${by}`,
        saved,
      };
    }
    // 兜底：交回审查者整理一次
    const fixed = await reviewer.run({ ...base, task: repairTask(task.text, reply, fin.explanation), instruction: REPAIR_INSTRUCTION });
    if (signal.aborted) return ABORTED;
    if (!fixed.ok) {
      const saved = saveReply(opts.saveDir, opts.label, reply, fin.explanation);
      return { ...reviewerFailure(fixed, action.timeoutMs), message: `整理回复格式时审查者出错（${fixed.error.split("\n")[0]}）。审查者的原始回复已保存到 ${saved}，旧文件保持不变。`, saved };
    }
    reply = fixed.text;
  }
}
