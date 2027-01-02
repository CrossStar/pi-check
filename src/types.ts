/** check.toml 的类型。字段含义见 docs/pi-check-design.pdf 第 3–5 节。 */

export const EVENTS = [
  "tool_call",
  "tool_result",
  "agent_settled",
  "timer",
  "session_compact",
  "session_start",
  "manual",
] as const;
export type EventName = (typeof EVENTS)[number];

export type When =
  | { event: "tool_call"; command: RegExp; commandSource: string; unless?: RegExp; edit?: undefined }
  | { event: "tool_call"; edit: string[]; command?: undefined; unless?: undefined }
  | { event: "tool_result"; edit: string[] }
  | { event: "agent_settled"; changed?: string[] }
  | { event: "timer"; everyMs?: number; cron?: string; changed?: string[] }
  | { event: "session_compact" }
  | { event: "session_start" }
  | { event: "manual" };

export interface ScriptDo {
  type: "script";
  run: string[];
  /** 毫秒 */
  timeoutMs: number;
  background: boolean;
}

export interface AgentDo {
  type: "agent";
  /** 字符串：任务文件；列表：打印任务的命令 */
  prompt: string | string[];
  output: string;
  tools: string[];
  model?: string;
  timeoutMs: number;
}

export interface Rule {
  id: string;
  when: When;
  do: ScriptDo | AgentDo;
  /** check.toml 中紧接在 [[rule]] 前的注释，展示给用户确认 */
  note: string;
}

export interface RuleSet {
  name: string;
  copyToProject: boolean;
  /** 规则要求项目是 git 仓库（读 git 状态）：不是时拒绝注册 */
  requiresGit: boolean;
  protect: { deny: string[]; ask: string[] };
  rules: Rule[];
  /** check.toml 所在的文件夹（运行时是快照） */
  here: string;
}

export const RESERVED_NAMES = new Set(["confirm", "remove", "stop", "requests", "global"]);
export const REVIEW_TOOLS_DEFAULT = ["read", "grep", "find", "ls"];
