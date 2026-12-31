/** 独立审查（设计 §7；验收 9、10、11）。审查者用一个假的程序代替 pi。 */

import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { reviewerArgs, runReview } from "../src/review.ts";
import type { AgentDo } from "../src/types.ts";
import { NODE, registered, rule, setup, sleep, tempDir, toml, until, write } from "./helpers.ts";

/**
 * prompt 命令：src/ 的内容就是指纹。review/audit.md 第一行是 "fingerprint: <指纹>" 时审查有效（退出码 0），
 * 否则打印任务（含指纹）并以 3 退出。
 */
const PROMPT_JS = `
import { readFileSync, existsSync, readdirSync } from "node:fs";
const src = existsSync("src") ? readdirSync("src").sort().map((f) => f + ":" + readFileSync("src/" + f, "utf8")).join(",") : "";
const fp = Buffer.from(src).toString("base64");
const audit = existsSync("review/audit.md") ? readFileSync("review/audit.md", "utf8") : "";
if (audit.split("\\n")[0] === "fingerprint: " + fp) { console.log("审查有效"); process.exit(0); }
console.log("审查任务\\nfingerprint: " + fp);
process.exit(3);
`;

/** 假审查者：从标准输入读任务，按 REVIEWER_MODE 回复。 */
const REVIEWER_JS = `
import { readFileSync, writeFileSync, appendFileSync } from "node:fs";
const task = readFileSync(0, "utf8");
const fp = (task.match(/fingerprint: (.*)/) || [])[1];
const mode = process.env.REVIEWER_MODE || "ok";
if (process.env.REVIEWER_LOG) appendFileSync(process.env.REVIEWER_LOG, JSON.stringify(process.argv.slice(2)) + "\\n");
const delay = Number(process.env.REVIEWER_DELAY || 0);
setTimeout(() => {
  if (mode === "touch") writeFileSync("src/a.py", "changed during review");
  if (mode === "bad") console.log("没有指纹的意见");
  else console.log("fingerprint: " + fp + "\\nA1 src/a.py 意见");
}, delay);
`;

function reviewSetup(promptKind: "command" | "file" = "command") {
  const prompt = promptKind === "command" ? `["${NODE}", "{here}/rules/prompt.mjs"]` : `"{here}/task.md"`;
  const s = setup(
    toml(
      "research",
      rule("audit", `event = "manual"`, `type = "agent"\nprompt = ${prompt}\noutput = "review/audit.md"\ntimeout = 20`),
      `[protect]\ndeny = ["review/audit.md"]`,
    ),
    { "rules/prompt.mjs": PROMPT_JS, "task.md": "审查任务文件" },
  );
  const reviewer = write(tempDir("reviewer"), "reviewer.mjs", REVIEWER_JS);
  process.env.PI_CHECK_PI_COMMAND = `${NODE} ${reviewer}`;
  write(s.root, "src/a.py", "v1");
  return s;
}

const audit = (root: string) => readFileSync(join(root, "review/audit.md"), "utf8");

describe("runReview", () => {
  const action = (prompt: AgentDo["prompt"]): AgentDo => ({ type: "agent", prompt, output: "review/audit.md", tools: ["read", "grep", "find", "ls"], timeoutMs: 10000 });

  it("审查者不带对话历史、扩展和 skill，默认只有只读工具", () => {
    const args = reviewerArgs(action("t.md"), "review/audit.md");
    for (const flag of ["-p", "--no-session", "--no-extensions", "--no-skills", "--no-context-files"]) assert.ok(args.includes(flag), flag);
    assert.equal(args[args.indexOf("--tools") + 1], "read,grep,find,ls");
  });

  it("写入后格式不对，恢复旧文件", async () => {
    const s = reviewSetup();
    write(s.root, "review/audit.md", "旧意见");
    const reviewer = process.env.PI_CHECK_PI_COMMAND?.split(" ") ?? [];
    process.env.REVIEWER_MODE = "bad";
    try {
      const r = await runReview({
        action: action([NODE, join(s.check, "rules/prompt.mjs")]),
        vars: { here: s.check, project: s.root },
        signal: new AbortController().signal,
        reviewerCommand: reviewer,
      });
      assert.equal(r.status, "bad-format");
      assert.equal(audit(s.root), "旧意见");
    } finally {
      delete process.env.REVIEWER_MODE;
    }
  });
});

describe("check_run 与审查", () => {
  it("发起后立即返回；审查期间 agent 能继续编辑；agent 已停下时会被唤醒（验收 9）", async () => {
    const s = reviewSetup();
    await registered(s);
    process.env.REVIEWER_DELAY = "300";
    try {
      const t0 = Date.now();
      assert.match(await s.engine.agentRunReview("research", "audit"), /^已开始/);
      assert.ok(Date.now() - t0 < 2000);
      assert.equal(s.engine.running.length, 1);
      // 期间编辑不受影响
      assert.equal(await s.engine.toolCall("write", { path: "docs/x.md" }, s.root), undefined);
      assert.match(await s.engine.agentRunReview("research", "audit"), /^正在审查/);
      await until(() => s.host.toAgent.length > 0);
      assert.equal(s.host.toAgent[0]?.wake, true);
      assert.match(s.host.toAgent[0]?.text ?? "", /审查完成，意见已写入 review\/audit\.md/);
      assert.match(audit(s.root), /A1 src\/a\.py 意见/);
      // 现有审查仍然有效
      assert.match(await s.engine.agentRunReview("research", "audit"), /^仍然有效/);
    } finally {
      delete process.env.REVIEWER_DELAY;
    }
  });

  it("审查期间 agent 在工作时，结果在下一步之前送到，不唤醒", async () => {
    const s = reviewSetup();
    await registered(s);
    s.host.idle = false;
    await s.engine.agentRunReview("research", "audit");
    await until(() => s.host.toAgent.length > 0);
    assert.equal(s.host.toAgent[0]?.wake, false);
  });

  it("用户发起的审查完成后只告诉用户，不唤醒 agent；agent 第 4 次发起时被拒绝（验收 10）", async () => {
    const s = reviewSetup();
    await registered(s);
    await s.engine.command("research audit");
    await until(() => s.engine.running.length === 0 && s.host.entries.some((e) => /审查 research\/audit/.test(e.title)));
    assert.equal(s.host.toAgent.length, 0);
    s.engine.beforeAgentStart(true);
    for (let i = 0; i < 3; i++) {
      write(s.root, "src/a.py", `v${i + 10}`);
      assert.match(await s.engine.agentRunReview("research", "audit"), /^已开始/);
      await until(() => s.engine.running.length === 0);
    }
    write(s.root, "src/a.py", "v99");
    assert.match(await s.engine.agentRunReview("research", "audit"), /^已达上限/);
  });

  it("审查期间改了代码，结果作废，旧文件不变（验收 11）", async () => {
    const s = reviewSetup();
    write(s.root, "review/audit.md", "旧意见");
    await registered(s);
    process.env.REVIEWER_MODE = "touch";
    try {
      await s.engine.agentRunReview("research", "audit");
      await until(() => s.host.toAgent.length > 0);
      assert.match(s.host.toAgent[0]?.text ?? "", /结果作废/);
      assert.equal(audit(s.root), "旧意见");
    } finally {
      delete process.env.REVIEWER_MODE;
    }
  });

  it("prompt 是任务文件时，通知中写明审查开始的时间", async () => {
    const s = reviewSetup("file");
    await registered(s);
    assert.match(await s.engine.agentRunReview("research", "audit"), /^已开始/);
    await until(() => s.host.toAgent.length > 0);
    assert.match(s.host.toAgent[0]?.text ?? "", /审查开始于/);
  });

  it("/check stop 停止审查，旧文件不变", async () => {
    const s = reviewSetup();
    write(s.root, "review/audit.md", "旧意见");
    await registered(s);
    process.env.REVIEWER_DELAY = "5000";
    try {
      await s.engine.agentRunReview("research", "audit");
      await sleep(200);
      await s.engine.command("stop research audit");
      await until(() => s.engine.running.length === 0);
      assert.equal(audit(s.root), "旧意见");
      assert.ok(!existsSync(s.store.lockPath(s.engine.project?.worktreeKey ?? "")));
    } finally {
      delete process.env.REVIEWER_DELAY;
    }
  });

  it("审查意见文件受保护：agent 不能替审查者写结论", async () => {
    const s = reviewSetup();
    await registered(s);
    assert.ok(await s.engine.toolCall("write", { path: "review/audit.md" }, s.root));
  });
});
