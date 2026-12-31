/**
 * 运行规则程序：参数列表、不经过 shell、在项目根目录运行、限时；
 * `{files}` 超过 128 KB 时分批运行，任何一批不合格就算不合格（设计 §4.3、§5）。
 */

import { spawn } from "node:child_process";

export type Verdict = "pass" | "fail" | "error";

export interface RunResult {
  verdict: Verdict;
  /** 规则程序的标准输出（不合格时是问题与改法）；出错时附标准错误 */
  output: string;
  /** 最后一批的退出码；超时或无法启动时为 null */
  code: number | null;
  timedOut: boolean;
  durationMs: number;
  /** 规则程序根本没有运行（远端不可用、exec 失败）的原因；这时 verdict 为 error */
  notRun?: string;
}

export interface Vars {
  here: string;
  project: string;
  files?: readonly string[];
  command?: string;
}

/** 参数总长上限（字节），留出余量给环境变量。 */
export const BATCH_LIMIT = 128 * 1024;
const OUTPUT_LIMIT = 1024 * 1024;

/** 把 `{here}` 等变量代入一条参数列表。`{files}` 只在整条参数时展开成多个参数。 */
export function substitute(args: readonly string[], vars: Vars, files?: readonly string[]): string[] {
  const out: string[] = [];
  for (const arg of args) {
    if (arg === "{files}") {
      out.push(...(files ?? vars.files ?? []));
      continue;
    }
    out.push(
      arg.replace(/\{(here|project|command|files)\}/g, (_, name: string) => {
        if (name === "here") return vars.here;
        if (name === "project") return vars.project;
        if (name === "command") return vars.command ?? "";
        return (files ?? vars.files ?? []).join(" ");
      }),
    );
  }
  return out;
}

/** 按参数总字节数把文件分批，每批至少一个文件。 */
export function batchFiles(files: readonly string[], fixedBytes: number, limit = BATCH_LIMIT): string[][] {
  const batches: string[][] = [];
  let current: string[] = [];
  let size = fixedBytes;
  for (const f of files) {
    const bytes = Buffer.byteLength(f) + 1;
    if (current.length > 0 && size + bytes > limit) {
      batches.push(current);
      current = [];
      size = fixedBytes;
    }
    current.push(f);
    size += bytes;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

export interface ExecOptions {
  cwd: string;
  timeoutMs: number;
  signal?: AbortSignal;
  stdin?: string;
  env?: Record<string, string>;
}

export interface ExecResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  aborted: boolean;
  spawnError?: string;
}

/** 启动一个进程组，超时或中止时结束整个进程组（含规则程序启动的子进程）。 */
export function execArgv(argv: readonly string[], opts: ExecOptions): Promise<ExecResult> {
  return new Promise((resolve) => {
    const [cmd, ...args] = argv;
    if (!cmd) {
      resolve({ code: null, stdout: "", stderr: "", timedOut: false, aborted: false, spawnError: "命令为空" });
      return;
    }
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let aborted = false;
    let settled = false;
    const child = spawn(cmd, args, {
      cwd: opts.cwd,
      env: { ...process.env, ...opts.env },
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });
    const kill = (sig: NodeJS.Signals) => {
      if (child.pid === undefined) return;
      try {
        if (process.platform !== "win32") process.kill(-child.pid, sig);
        else child.kill(sig);
      } catch {
        // 已退出
      }
    };
    let killTimer: NodeJS.Timeout | undefined;
    const terminate = () => {
      kill("SIGTERM");
      killTimer = setTimeout(() => kill("SIGKILL"), 3000);
      killTimer.unref();
    };
    const timer = setTimeout(() => {
      timedOut = true;
      terminate();
    }, opts.timeoutMs);
    timer.unref();
    const onAbort = () => {
      aborted = true;
      terminate();
    };
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    if (opts.signal?.aborted) onAbort();

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d: string) => {
      if (stdout.length < OUTPUT_LIMIT) stdout += d;
    });
    child.stderr.on("data", (d: string) => {
      if (stderr.length < OUTPUT_LIMIT) stderr += d;
    });
    child.stdin.on("error", () => {});
    child.stdin.end(opts.stdin ?? "");

    const finish = (r: Partial<ExecResult>) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      opts.signal?.removeEventListener("abort", onAbort);
      resolve({ code: null, stdout, stderr, timedOut, aborted, ...r });
    };
    child.on("error", (error) => finish({ spawnError: error.message }));
    child.on("close", (code) => finish({ code }));
  });
}

export interface ScriptRun {
  run: readonly string[];
  vars: Vars;
  timeoutMs: number;
  signal?: AbortSignal;
  /** 追加在参数末尾，例如 `/check <name> <id> [参数]` 中的参数 */
  extraArgs?: readonly string[];
  env?: Record<string, string>;
}

function describeError(r: ExecResult, timeoutMs: number): string {
  if (r.spawnError) return `无法启动：${r.spawnError}`;
  if (r.aborted) return "已停止";
  if (r.timedOut) return `超过 ${Math.round(timeoutMs / 1000)} 秒，已结束`;
  return `退出码 ${r.code}`;
}

/** 运行一条 script 规则。退出码 0 合格，3 不合格，其他或超时是规则程序自己出错。 */
export async function runScript(opts: ScriptRun): Promise<RunResult> {
  const start = Date.now();
  const usesFiles = opts.run.includes("{files}");
  const files = opts.vars.files ?? [];
  const fixed = substitute(opts.run, opts.vars, []).concat(opts.extraArgs ?? []);
  const fixedBytes = fixed.reduce((n, a) => n + Buffer.byteLength(a) + 1, 0);
  const batches = usesFiles && files.length > 0 ? batchFiles(files, fixedBytes) : [files];
  const outputs: string[] = [];
  let verdict: Verdict = "pass";
  let code: number | null = 0;
  let timedOut = false;
  for (const batch of batches) {
    const elapsed = Date.now() - start;
    const remaining = opts.timeoutMs - elapsed;
    if (remaining <= 0) {
      timedOut = true;
      verdict = "error";
      outputs.push(`超过 ${Math.round(opts.timeoutMs / 1000)} 秒，已结束`);
      break;
    }
    const argv = substitute(opts.run, opts.vars, batch).concat(opts.extraArgs ?? []);
    const r = await execArgv(argv, {
      cwd: opts.vars.project,
      timeoutMs: remaining,
      ...(opts.signal ? { signal: opts.signal } : {}),
      ...(opts.env ? { env: opts.env } : {}),
    });
    code = r.code;
    timedOut ||= r.timedOut;
    if (r.code === 0 && !r.timedOut && !r.aborted) {
      if (r.stdout.trim()) outputs.push(r.stdout.trim());
      continue;
    }
    if (r.code === 3 && !r.timedOut && !r.aborted) {
      verdict = "fail";
      outputs.push(r.stdout.trim());
      continue;
    }
    verdict = "error";
    const detail = [describeError(r, opts.timeoutMs), r.stdout.trim(), r.stderr.trim()].filter(Boolean).join("\n");
    outputs.push(detail);
    break;
  }
  return { verdict, output: outputs.filter(Boolean).join("\n"), code, timedOut, durationMs: Date.now() - start };
}

/** 放进上下文的内容：每条规则最多 2000 字，合计最多 4000 字（设计 §4.1）。 */
export const PER_RULE_LIMIT = 2000;
export const TOTAL_LIMIT = 4000;

export function clip(text: string, limit: number): string {
  const chars = Array.from(text);
  if (chars.length <= limit) return text;
  const note = `\n…（已截断，共 ${chars.length} 字）`;
  return chars.slice(0, Math.max(0, limit - note.length)).join("") + note;
}

export function clipAll(parts: readonly string[]): string {
  const clipped = parts.map((p) => clip(p, PER_RULE_LIMIT));
  return clip(clipped.join("\n\n"), TOTAL_LIMIT);
}
