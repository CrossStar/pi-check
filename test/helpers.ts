/** 测试用：临时项目、假 Host、规则文件夹。 */

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { confirmText } from "../src/confirm.ts";
import { Engine, type Host, type UserEntry } from "../src/engine.ts";
import { Store } from "../src/store.ts";

export interface FakeHost extends Host {
  idle: boolean;
  ui: boolean;
  modeName: string;
  trusted: boolean;
  /** select 的回答；按顺序取，取完后用 defaultAnswer */
  answers: (string | undefined)[];
  defaultAnswer: string | undefined;
  selects: string[];
  notes: { text: string; level: string }[];
  toAgent: { text: string; wake: boolean }[];
  entries: UserEntry[];
  events: { event: string; data: unknown }[];
  status: string | undefined;
}

export function fakeHost(): FakeHost {
  const h: FakeHost = {
    idle: true,
    ui: true,
    modeName: "tui",
    trusted: true,
    answers: [],
    defaultAnswer: undefined,
    selects: [],
    notes: [],
    toAgent: [],
    entries: [],
    events: [],
    status: undefined,
    isIdle: () => h.idle,
    hasUI: () => h.ui,
    mode: () => h.modeName,
    isProjectTrusted: () => h.trusted,
    notify: (text, level) => void h.notes.push({ text, level }),
    select: async (title) => {
      h.selects.push(title);
      return h.answers.length ? h.answers.shift() : h.defaultAnswer;
    },
    confirmRuleSet: async (view) => {
      h.selects.push(confirmText(view));
      const answer = h.answers.length ? h.answers.shift() : h.defaultAnswer;
      return answer === "确认生效";
    },
    setStatus: (text) => {
      h.status = text;
    },
    sendToAgent: (text, { wake }) => void h.toAgent.push({ text, wake }),
    appendUserEntry: (d) => void h.entries.push(d),
    emit: (event, data) => void h.events.push({ event, data }),
  };
  return h;
}

export function write(root: string, rel: string, text: string): string {
  const p = join(root, rel);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, text);
  return p;
}

export function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), `pi-check-${prefix}-`));
}

export function gitInit(root: string): void {
  execFileSync("git", ["init", "-q"], { cwd: root });
}

export const NODE = process.execPath;

/** 一个规则程序：参数中有包含 bad 的文件，或文件内容包含 BAD 时不合格。 */
export const LINT_JS = `
import { existsSync, readFileSync } from "node:fs";
const files = process.argv.slice(2);
const bad = files.filter((f) => f.includes("bad") || (existsSync(f) && readFileSync(f, "utf8").includes("BAD")));
if (bad.length) { console.log(bad.map((f) => f + "：去掉 BAD").join("\\n")); process.exit(3); }
`;

export interface Setup {
  root: string;
  skill: string;
  check: string;
  agentDir: string;
  host: FakeHost;
  engine: Engine;
  store: Store;
}

/** 建一个 git 项目和一个 skill 的 check/ 文件夹；返回尚未启动的 engine。 */
export function setup(checkToml: string, rules: Record<string, string> = {}): Setup {
  const root = tempDir("proj");
  gitInit(root);
  const skill = tempDir("skill");
  const check = join(skill, "check");
  write(check, "check.toml", checkToml);
  for (const [rel, body] of Object.entries(rules)) write(check, rel, body);
  const agentDir = tempDir("agent");
  const host = fakeHost();
  const store = new Store(agentDir);
  const engine = new Engine(host, store);
  return { root, skill, check, agentDir, host, engine, store };
}

/** 启动 engine，并注册、确认规则。 */
export async function registered(s: Setup): Promise<string> {
  await s.engine.start(s.root, "startup");
  s.host.answers.push("确认生效");
  return s.engine.register(s.check, s.root);
}

export const NOTE = "# 用途：测试\n# 时机：测试\n# 不满足时：测试\n";

export function rule(id: string, when: string, act: string): string {
  return `\n${NOTE}[[rule]]\nid = "${id}"\n[rule.when]\n${when}\n[rule.do]\n${act}\n`;
}

export function toml(name: string, body: string, head = ""): string {
  return `version = 1\nname = "${name}"\n${head}\n${body}`;
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function until(cond: () => boolean, timeoutMs = 10000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error("等待超时");
    await sleep(20);
  }
}
