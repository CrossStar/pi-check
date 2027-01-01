/** 审查者的选择：pi-subagents 可用时用子 agent，否则回退到 pi -p。pi-subagents 用假的事件总线代替。 */

import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { describe, it } from "node:test";
import { REVIEWER_AGENT_TYPE, type EventBus, type Reviewer, type ReviewerRequest, SubagentReviewer } from "../src/reviewer.ts";
import { registered, rule, setup, toml, until, write, NODE } from "./helpers.ts";

/** 与 pi 的 createEventBus 相同的语义：emit 同步分发 */
function bus(): EventBus & { emitter: EventEmitter } {
  const emitter = new EventEmitter();
  return {
    emitter,
    emit: (ch, data) => void emitter.emit(ch, data),
    on: (ch, h) => {
      emitter.on(ch, h);
      return () => emitter.off(ch, h);
    },
  };
}

interface FakeOptions {
  /** spawn 实际得到的类型（模拟 pi-subagents 找不到类型时换成 fallbackSubagent） */
  actualType?: string;
  /** 子 agent 的结果 */
  result?: { status: string; result?: string; error?: string };
  /** 不回应 spawn */
  silentSpawn?: boolean;
  /** 子 agent 一直运行，直到被停止 */
  hang?: boolean;
}

/** 假的 pi-subagents：回应 ping、spawn、stop、consume，按 pi-subagents 的顺序发出 started/completed。 */
function fakeSubagents(events: EventBus, o: FakeOptions = {}) {
  const log = { spawns: [] as Record<string, unknown>[], stops: [] as string[], consumes: [] as string[] };
  let n = 0;
  const reply = (ch: string, id: string, data: unknown) => events.emit(`${ch}:reply:${id}`, data);
  events.on("subagents:rpc:ping", (p) => reply("subagents:rpc:ping", (p as { requestId: string }).requestId, { success: true, data: { version: 2 } }));
  events.on("subagents:rpc:stop", (p) => {
    const { requestId, agentId } = p as { requestId: string; agentId: string };
    log.stops.push(agentId);
    reply("subagents:rpc:stop", requestId, { success: true });
    events.emit("subagents:failed", { id: agentId, type: o.actualType ?? REVIEWER_AGENT_TYPE, status: "stopped" });
  });
  events.on("subagents:rpc:consume", (p) => {
    const { requestId, agentId } = p as { requestId: string; agentId: string };
    log.consumes.push(agentId);
    reply("subagents:rpc:consume", requestId, { success: true });
  });
  events.on("subagents:rpc:spawn", (p) => {
    const params = p as { requestId: string; type: string; prompt: string; options: Record<string, unknown> };
    log.spawns.push(params);
    if (o.silentSpawn) return;
    const id = `agent-${++n}`;
    const type = o.actualType ?? params.type;
    // pi-subagents：spawn 同步启动，started 在 spawn 的回应之前发出
    events.emit("subagents:started", { id, type, description: params.options.description });
    queueMicrotask(() => reply("subagents:rpc:spawn", params.requestId, { success: true, data: { id } }));
    if (o.hang) return;
    setTimeout(() => {
      const r = o.result ?? { status: "completed", result: "# 审查\n子 agent 的意见" };
      events.emit(r.status === "completed" ? "subagents:completed" : "subagents:failed", { id, type, ...r });
    }, 20);
  });
  return log;
}

function fallback(): Reviewer & { calls: ReviewerRequest[] } {
  const calls: ReviewerRequest[] = [];
  return { calls, describe: () => "pi -p", run: async (req) => (calls.push(req), { ok: true, text: "回退的意见", by: "pi -p" }) };
}

const request = (over: Partial<ReviewerRequest> = {}): ReviewerRequest => ({
  task: "审查任务",
  instruction: "只读",
  tools: ["read", "grep", "find", "ls"],
  timeoutMs: 5000,
  signal: new AbortController().signal,
  cwd: "/tmp/proj",
  label: "research/audit",
  ...over,
});

function make(o: FakeOptions & { mode?: string; ready?: boolean } = {}) {
  const events = bus();
  const fb = fallback();
  const r = new SubagentReviewer({ events, fallback: fb, mode: () => o.mode ?? "tui" });
  const log = fakeSubagents(events, o);
  if (o.ready !== false) events.emit("subagents:ready", {});
  return { events, fb, r, log };
}

describe("SubagentReviewer", () => {
  it("pi-subagents 可用：启动隔离的 pi-check-reviewer 子 agent，取回最后的回复，并标记结果已处理", async () => {
    const { r, fb, log } = make();
    assert.equal(r.describe(), "pi-subagents");
    const reply = await r.run(request({ model: "x/y" }));
    assert.deepEqual(reply, { ok: true, text: "# 审查\n子 agent 的意见", by: "pi-subagents" });
    assert.equal(fb.calls.length, 0);
    const spawn = log.spawns[0] as { type: string; prompt: string; options: Record<string, unknown> };
    assert.equal(spawn.type, REVIEWER_AGENT_TYPE);
    assert.match(spawn.prompt, /^审查任务\n\n只读$/);
    assert.equal(spawn.options.isolated, true);
    assert.equal(spawn.options.inheritContext, false);
    assert.equal(spawn.options.cwd, "/tmp/proj");
    assert.equal(spawn.options.model, "x/y");
    assert.ok(spawn.options.signal instanceof AbortSignal);
    // 结果由 pi-check 处理，不再作为通知送给主 agent
    assert.deepEqual(log.consumes, ["agent-1"]);
  });

  it("审查结果写明子 agent 实际用的模型（取自 pi-subagents 的记录）", async () => {
    const events = bus();
    const registry = { getRecord: (id: string) => ({ type: REVIEWER_AGENT_TYPE, invocation: { modelId: `vm2api/claude-fable-5-2#${id}` } }) };
    const r = new SubagentReviewer({ events, fallback: fallback(), mode: () => "tui", registry: () => registry });
    fakeSubagents(events);
    events.emit("subagents:ready", {});
    const reply = await r.run(request());
    assert.equal(reply.by, "pi-subagents，模型 vm2api/claude-fable-5-2#agent-1");
  });

  it("没有收到 subagents:ready：回退到 pi -p，列表中写明原因", async () => {
    const { r, fb, log } = make({ ready: false });
    assert.match(r.describe(), /^pi -p（pi-subagents 不可用：没有加载 pi-subagents）$/);
    const reply = await r.run(request());
    assert.equal(reply.ok && reply.text, "回退的意见");
    assert.match(reply.by, /未用 pi-subagents/);
    assert.equal(fb.calls.length, 1);
    assert.equal(log.spawns.length, 0);
  });

  it("print/json 模式：回退到 pi -p", async () => {
    for (const mode of ["print", "json"]) {
      const { r, fb } = make({ mode });
      assert.match(r.describe(), new RegExp(`${mode} 模式`));
      await r.run(request());
      assert.equal(fb.calls.length, 1);
    }
  });

  it("规则指定了其他工具：子 agent 类型只有只读工具，回退到 pi -p", async () => {
    const { r, fb, log } = make();
    await r.run(request({ tools: ["read", "bash"] }));
    assert.equal(fb.calls.length, 1);
    assert.equal(log.spawns.length, 0);
  });

  it("pi-subagents 没有 pi-check-reviewer 类型、换成了别的类型：立即停止并回退", async () => {
    const { r, fb, log } = make({ actualType: "Implement" });
    const reply = await r.run(request());
    assert.equal(reply.ok && reply.text, "回退的意见");
    assert.deepEqual(log.stops, ["agent-1"]);
    assert.equal(fb.calls.length, 1);
    assert.match(r.describe(), /没有 pi-check-reviewer 类型/);
  });

  it("spawn 失败或没有回应：回退", async () => {
    const { events, fb } = make();
    events.emitter.removeAllListeners("subagents:rpc:spawn");
    events.on("subagents:rpc:spawn", (p) =>
      events.emit(`subagents:rpc:spawn:reply:${(p as { requestId: string }).requestId}`, { success: false, error: "No active session" }),
    );
    const r2 = new SubagentReviewer({ events, fallback: fb, mode: () => "tui" });
    events.emit("subagents:ready", {});
    const reply = await r2.run(request());
    assert.equal(reply.ok, true);
    assert.match(reply.by, /No active session/);
  });

  it("子 agent 出错：报告错误，不回退（审查已经开始过）", async () => {
    const { r, fb } = make({ result: { status: "error", error: "provider 出错" } });
    const reply = await r.run(request());
    assert.equal(reply.ok, false);
    assert.match(!reply.ok ? reply.error : "", /provider 出错/);
    assert.equal(fb.calls.length, 0);
  });

  it("停止与超时：停止子 agent", async () => {
    const a = make({ hang: true });
    const c = new AbortController();
    const p = a.r.run(request({ signal: c.signal }));
    await new Promise((res) => setTimeout(res, 30));
    c.abort();
    const reply = await p;
    assert.equal(!reply.ok && reply.reason, "aborted");
    assert.deepEqual(a.log.stops, ["agent-1"]);

    const b = make({ hang: true });
    const t = await b.r.run(request({ timeoutMs: 50 }));
    assert.equal(!t.ok && t.reason, "timeout");
    assert.deepEqual(b.log.stops, ["agent-1"]);
  });
});

describe("Engine 使用 Host 提供的审查者", () => {
  const PROMPT = `
import { existsSync, readFileSync } from "node:fs";
const reply = process.env.PI_CHECK_REVIEW_REPLY;
if (reply) { console.log("<!-- fp -->\\n" + readFileSync(reply, "utf8").trim()); process.exit(0); }
if (existsSync("review/audit.md") && readFileSync("review/audit.md", "utf8").startsWith("<!-- fp -->")) process.exit(0);
console.log("任务"); process.exit(3);
`;

  it("check_run 经 Host 的审查者执行；/check 列表与通知写明审查者", async () => {
    const s = setup(toml("research", rule("audit", `event = "manual"`, `type = "agent"\nprompt = ["${NODE}", "{here}/rules/p.mjs"]\noutput = "review/audit.md"`), `[protect]\ndeny = ["review/audit.md"]`), {
      "rules/p.mjs": PROMPT,
    });
    const calls: ReviewerRequest[] = [];
    s.host.reviewer = {
      describe: () => "pi-subagents",
      run: async (req) => (calls.push(req), { ok: true, text: "子 agent 的意见", by: "pi-subagents" }),
    };
    write(s.root, "src/a.py", "v1");
    await registered(s);
    assert.match(await s.engine.agentRunReview("research", "audit"), /^已开始/);
    await until(() => s.host.toAgent.length > 0);
    assert.match(s.host.toAgent[0]?.text ?? "", /审查完成.*审查者：pi-subagents/);
    assert.equal(calls[0]?.label, "research/audit");
    await s.engine.command("");
    assert.match(s.host.entries.at(-1)?.body ?? "", /审查者：pi-subagents/);
  });
});
