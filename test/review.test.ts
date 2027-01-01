/** 独立审查（设计 §7；验收 9、10、11）。审查者用一个假的程序代替 pi，或用假的 Reviewer。 */

import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { REPLY_ENV, runReview } from "../src/review.ts";
import { reviewerArgs, type Reviewer, type ReviewerRequest } from "../src/reviewer.ts";
import type { AgentDo } from "../src/types.ts";
import { NODE, registered, rule, setup, sleep, tempDir, toml, until, write } from "./helpers.ts";

/**
 * prompt 命令：src/ 的内容就是指纹。
 *  - 不带 PI_CHECK_REVIEW_REPLY：review/audit.md 第一行是 "fingerprint: <指纹>" 时审查有效（退出码 0），
 *    否则打印任务（含指纹）并以 3 退出。
 *  - 带 PI_CHECK_REVIEW_REPLY：回复中没有 "# 审查" 标题时以 3 退出并说明；否则输出「指纹 + 回复」。
 *    PROMPT_MODE=liar 时输出错误的指纹（程序自身不一致）。
 */
const PROMPT_JS = `
import { readFileSync, existsSync, readdirSync } from "node:fs";
const src = existsSync("src") ? readdirSync("src").sort().map((f) => f + ":" + readFileSync("src/" + f, "utf8")).join(",") : "";
const fp = Buffer.from(src).toString("base64");
const replyFile = process.env.${REPLY_ENV};
if (replyFile) {
  const reply = readFileSync(replyFile, "utf8").trim();
  if (!reply.includes("# 审查")) { console.log("回复缺少「# 审查」标题"); process.exit(3); }
  const mark = process.env.PROMPT_MODE === "liar" ? "wrong" : fp;
  console.log("fingerprint: " + mark + "\\n" + reply);
  process.exit(0);
}
const audit = existsSync("review/audit.md") ? readFileSync("review/audit.md", "utf8") : "";
if (audit.split("\\n")[0] === "fingerprint: " + fp) { console.log("审查有效"); process.exit(0); }
console.log("审查任务\\nfingerprint: " + fp);
process.exit(3);
`;

/**
 * 假审查者（代替 pi -p）：从标准输入读任务，按 REVIEWER_MODE 回复。回复中从不带指纹。
 *  ok：合格回复；touch：审查期间改代码；fixable：第一次缺标题，整理时补上；bad：始终缺标题。
 */
const REVIEWER_JS = `
import { readFileSync, writeFileSync, appendFileSync } from "node:fs";
const task = readFileSync(0, "utf8");
const repair = task.includes("<reply>");
const mode = process.env.REVIEWER_MODE || "ok";
if (process.env.REVIEWER_LOG) appendFileSync(process.env.REVIEWER_LOG, JSON.stringify({ args: process.argv.slice(2), repair }) + "\\n");
const delay = Number(process.env.REVIEWER_DELAY || 0);
setTimeout(() => {
  if (mode === "touch") writeFileSync("src/a.py", "changed during review");
  const good = "# 审查\\nA1 src/a.py 意见";
  if (mode === "bad" || (mode === "fixable" && !repair)) console.log("A1 src/a.py 意见（忘了标题）");
  else console.log(good);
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

/** 假的 Reviewer：按顺序返回给定的回复，记下收到的请求。 */
function fakeReviewer(replies: string[], name = "假审查者"): Reviewer & { calls: ReviewerRequest[] } {
  const calls: ReviewerRequest[] = [];
  return {
    calls,
    describe: () => name,
    run: async (req) => {
      calls.push(req);
      const text = replies[Math.min(calls.length - 1, replies.length - 1)] ?? "";
      return { ok: true, text, by: name };
    },
  };
}

async function withEnv<T>(vars: Record<string, string>, fn: () => Promise<T>): Promise<T> {
  const old = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  Object.assign(process.env, vars);
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(old)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

describe("runReview", () => {
  const action = (prompt: AgentDo["prompt"]): AgentDo => ({ type: "agent", prompt, output: "review/audit.md", tools: ["read", "grep", "find", "ls"], timeoutMs: 10000 });
  const run = (s: ReturnType<typeof reviewSetup>, reviewer: Reviewer, prompt?: AgentDo["prompt"]) =>
    runReview({
      action: action(prompt ?? [NODE, join(s.check, "rules/prompt.mjs")]),
      vars: { here: s.check, project: s.root },
      signal: new AbortController().signal,
      reviewer,
      label: "research/audit",
      saveDir: join(s.agentDir, "reviews"),
    });
  const saved = (s: ReturnType<typeof reviewSetup>) => {
    const dir = join(s.agentDir, "reviews");
    return existsSync(dir) ? readdirSync(dir).map((f) => join(dir, f)) : [];
  };

  it("pi -p 审查者不带对话历史、扩展和 skill，默认只有只读工具", () => {
    const args = reviewerArgs({ tools: ["read", "grep", "find", "ls"], instruction: "x" });
    for (const flag of ["-p", "--no-session", "--no-extensions", "--no-skills", "--no-context-files"]) assert.ok(args.includes(flag), flag);
    assert.equal(args[args.indexOf("--tools") + 1], "read,grep,find,ls");
  });

  it("回复不含指纹：由 prompt 命令补上指纹后写入，之后审查有效", async () => {
    const s = reviewSetup();
    const r = fakeReviewer(["# 审查\nA1 src/a.py 意见"]);
    const res = await run(s, r);
    assert.equal(res.status, "written", res.message);
    assert.match(audit(s.root), /^fingerprint: \S+\n# 审查\nA1 src\/a\.py 意见\n$/);
    assert.match(res.message, /审查者：假审查者/);
    assert.equal(r.calls.length, 1);
    assert.equal(r.calls[0]?.cwd, s.root);
    assert.deepEqual(r.calls[0]?.tools, ["read", "grep", "find", "ls"]);
    assert.match(r.calls[0]?.task ?? "", /审查任务/);
    assert.equal((await run(s, r)).status, "valid");
  });

  it("回复缺少必需内容：交回审查者整理一次，合格后写入", async () => {
    const s = reviewSetup();
    const r = fakeReviewer(["A1 src/a.py 意见", "# 审查\nA1 src/a.py 意见"]);
    const res = await run(s, r);
    assert.equal(res.status, "written", res.message);
    assert.match(res.message, /整理过一次格式/);
    assert.equal(r.calls.length, 2);
    // 整理任务带上原任务、上次的回复和程序的说明
    const repair = r.calls[1]?.task ?? "";
    assert.match(repair, /审查任务/);
    assert.match(repair, /<reply>\nA1 src\/a\.py 意见\n<\/reply>/);
    assert.match(repair, /缺少「# 审查」标题/);
    assert.match(r.calls[1]?.instruction ?? "", /不要重新审查/);
    assert.match(audit(s.root), /^fingerprint: /);
    assert.deepEqual(saved(s), []);
  });

  it("整理后仍缺内容：output 保持旧内容，原始回复保存在存储目录，通知含路径", async () => {
    const s = reviewSetup();
    write(s.root, "review/audit.md", "旧意见");
    const r = fakeReviewer(["第一次的意见", "第二次的意见"]);
    const res = await run(s, r);
    assert.equal(res.status, "bad-format");
    assert.equal(r.calls.length, 2);
    assert.equal(audit(s.root), "旧意见");
    const files = saved(s);
    assert.equal(files.length, 1);
    assert.equal(res.saved, files[0]);
    assert.ok(res.message.includes(files[0] as string));
    assert.match(readFileSync(files[0] as string, "utf8"), /第二次的意见/);
    assert.ok(!(files[0] as string).startsWith(s.root), "不写进项目");
  });

  it("prompt 命令生成的文件没有通过它自己的确认：恢复旧文件，按规则程序出错报告", async () => {
    const s = reviewSetup();
    write(s.root, "review/audit.md", "旧意见");
    const res = await withEnv({ PROMPT_MODE: "liar" }, () => run(s, fakeReviewer(["# 审查\nA1 意见"])));
    assert.equal(res.status, "error");
    assert.match(res.message, /没有通过它自己的确认/);
    assert.match(res.message, /不是被审查代码的问题/);
    assert.equal(audit(s.root), "旧意见");
    assert.equal(saved(s).length, 1);
  });

  it("prompt 是任务文件：回复原样写入", async () => {
    const s = reviewSetup("file");
    const res = await run(s, fakeReviewer(["随便什么格式"]), join(s.check, "task.md"));
    assert.equal(res.status, "written");
    assert.equal(audit(s.root), "随便什么格式\n");
  });

  it("审查者出错：旧文件不变", async () => {
    const s = reviewSetup();
    write(s.root, "review/audit.md", "旧意见");
    const failing: Reviewer = { describe: () => "x", run: async () => ({ ok: false, reason: "error", error: "崩了", by: "x" }) };
    const res = await run(s, failing);
    assert.equal(res.status, "error");
    assert.match(res.message, /崩了/);
    assert.equal(audit(s.root), "旧意见");
  });

  it("回退的 pi -p 路径：第一次缺标题，整理时补上", async () => {
    const s = reviewSetup();
    const log = join(tempDir("log"), "log.jsonl");
    const { PiPrintReviewer } = await import("../src/reviewer.ts");
    const res = await withEnv({ REVIEWER_MODE: "fixable", REVIEWER_LOG: log }, () => run(s, new PiPrintReviewer()));
    assert.equal(res.status, "written", res.message);
    const calls = readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { repair: boolean });
    assert.deepEqual(calls.map((c) => c.repair), [false, true]);
    assert.match(audit(s.root), /^fingerprint: \S+\n# 审查/);
  });
});

describe("定时的审查规则", () => {
  it("写入后记下基线：内容不变不再启动；仍然有效时不打扰用户", async () => {
    const s = setup(
      toml(
        "research",
        rule("curate", `event = "timer"\nevery = "2h"\nchanged = ["src/**"]`, `type = "agent"\nprompt = ["${NODE}", "{here}/rules/prompt.mjs"]\noutput = "review/audit.md"\ntimeout = 20`),
        `[protect]\ndeny = ["review/audit.md"]`,
      ),
      { "rules/prompt.mjs": PROMPT_JS },
    );
    const reviewer = fakeReviewer(["# 审查\n无"]);
    s.host.reviewer = reviewer;
    write(s.root, "src/a.py", "v1");
    await registered(s);
    const scope = (s.engine as unknown as { local: { active: Map<string, { ruleSet: { rules: unknown[] } }>; project: { worktreeKey: string } } }).local;
    const active = scope?.active.get("research");
    const found = { scope, active, rule: active?.ruleSet.rules[0], key: "research/curate" } as never;
    await s.engine.fireTimer(found);
    await until(() => s.engine.running.length === 0 && existsSync(join(s.root, "review/audit.md")));
    await until(() => s.host.entries.some((e) => /审查 research\/curate/.test(e.title)));
    assert.equal(reviewer.calls.length, 1);
    const shown = s.host.entries.length;
    // 内容没变：不启动
    await s.engine.fireTimer(found);
    await sleep(100);
    assert.equal(reviewer.calls.length, 1);
    assert.equal(s.engine.running.length, 0);
    // 改了：指纹变了，重新审查
    write(s.root, "src/b.txt", "");
    await s.engine.fireTimer(found);
    await until(() => s.engine.running.length === 0);
    await sleep(50);
    assert.equal(reviewer.calls.length, 2, "指纹变了就重新审查");
    assert.ok(s.host.entries.length > shown);
    // 没有基线（例如换了机器）而输出仍然有效（prompt 返回 0）：不启动审查者，也不打扰用户，并记下基线
    const before = s.host.entries.length;
    s.store.updateState(scope.project.worktreeKey, (st) => {
      delete st.passed["research/curate"];
    });
    await s.engine.fireTimer(found);
    await until(() => s.engine.running.length === 0);
    await sleep(100);
    assert.equal(reviewer.calls.length, 2);
    assert.equal(s.host.entries.length, before);
    assert.ok(s.store.readState(scope.project.worktreeKey).passed["research/curate"]);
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
      assert.match(s.host.toAgent[0]?.text ?? "", /审查者：pi -p/);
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
