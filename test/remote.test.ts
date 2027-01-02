/** 远端项目：用假的远端提供者模拟 pi.events、state 与 exec。exec 在本机临时目录中真的运行 bash。 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { Engine } from "../src/engine.ts";
import { CH, EventRemote, type RemoteState } from "../src/remote.ts";
import type { EventBus } from "../src/rpc.ts";
import { Store } from "../src/store.ts";
import { fakeHost, gitInit, LINT_JS, NODE, rule, setup, tempDir, toml, write } from "./helpers.ts";

function bus(): EventBus {
  const emitter = new EventEmitter();
  emitter.setMaxListeners(0);
  return {
    on: (ch, fn) => {
      emitter.on(ch, fn);
      return () => emitter.off(ch, fn);
    },
    emit: (ch, data) => void emitter.emit(ch, data),
  };
}

interface FakeProvider {
  events: EventBus;
  state: RemoteState;
  /** 远端的 HOME（快照缓存在这里） */
  home: string;
  execs: { command: string; cwd?: string; stdin?: string }[];
  /** 下一次 exec 的回复改为失败 */
  failNext?: string;
  set(s: RemoteState): void;
}

/** 与 pi-ssh 的约定相同：未连接时 exec 回复 success:false "not connected"；cwd 进不去时 exitCode 1、stderr 是 cd 的报错。 */
function fakeProvider(events: EventBus, state: RemoteState): FakeProvider {
  const p: FakeProvider = {
    events,
    state,
    home: realpathSync(tempDir("rhome")),
    execs: [],
    set(s) {
      p.state = s;
      events.emit(CH.changed, s);
    },
  };
  const reply = (ch: string, id: string, data: unknown) => events.emit(`${ch}:reply:${id}`, data);
  events.on(CH.ping, (d) => reply(CH.ping, (d as { requestId: string }).requestId, { success: true, data: { protocol: 1 } }));
  events.on(CH.state, (d) => reply(CH.state, (d as { requestId: string }).requestId, { success: true, data: p.state }));
  events.on(CH.exec, (d) => {
    const { requestId, command, cwd, stdin, timeoutMs } = d as { requestId: string; command: string; cwd?: string; stdin?: string; timeoutMs?: number };
    if (!p.state.connected) return reply(CH.exec, requestId, { success: false, error: "not connected" });
    if (p.failNext) {
      const error = p.failNext;
      p.failNext = undefined;
      return reply(CH.exec, requestId, { success: false, error });
    }
    p.execs.push({ command, ...(cwd ? { cwd } : {}), ...(stdin ? { stdin } : {}) });
    const script = `cd ${JSON.stringify(p.state.cwd)} || exit 1\n${cwd ? `cd ${JSON.stringify(cwd)} || exit 1\n` : ""}/bin/bash -c ${shq(command)}`;
    const child = spawn("/bin/sh", ["-c", script], { env: { ...process.env, HOME: p.home } });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (b) => (stdout += b));
    child.stderr.on("data", (b) => (stderr += b));
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs ?? 60000);
    child.on("close", (code) => {
      clearTimeout(timer);
      reply(CH.exec, requestId, { success: true, data: { exitCode: code, stdout, stderr, timedOut: code === null } });
    });
    // cd 失败时子进程可能在写入前就退出：与真实的 ssh 相同，忽略 EPIPE
    child.stdin.on("error", () => {});
    child.stdin.end(stdin ?? "");
  });
  return p;
}

const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

const lintRule = (event: string, globs = `["src/**"]`) =>
  rule("lint", `event = "${event}"\nedit = ${globs}`, `type = "script"\nrun = ["${NODE}", "{here}/rules/lint.mjs", "{files}"]`);

/** 本机项目 + 远端项目（本机临时目录模拟）+ 提供者。engine 已启动、远端已连接。 */
async function remoteSetup(checkToml: string, rules: Record<string, string> = { "rules/lint.mjs": LINT_JS }, opts: { connected?: boolean; git?: boolean; homeIsCwd?: boolean } = {}) {
  const s = setup(checkToml, rules);
  const events = bus();
  const rroot = realpathSync(tempDir("rproj"));
  if (opts.git !== false) gitInit(rroot);
  mkdirSync(join(rroot, "src"), { recursive: true });
  const provider = fakeProvider(events, opts.connected === false ? { connected: false } : { connected: true, host: "moon", cwd: rroot });
  if (opts.homeIsCwd) provider.home = rroot;
  const remote = new EventRemote(events);
  s.host.remote = remote;
  s.engine = new Engine(s.host, s.store);
  await s.engine.start(s.root, "startup");
  await settle(s.engine);
  return { ...s, rroot, provider, remote };
}

async function settle(engine: Engine): Promise<void> {
  for (let i = 0; i < 5; i++) {
    await engine.remoteWork;
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** 连上远端时注册并确认：注册到远端项目 */
async function registerRemote(r: Awaited<ReturnType<typeof remoteSetup>>): Promise<string> {
  r.host.answers.push("确认生效");
  return r.engine.register(r.check, r.root);
}

/** 模拟一次远端编辑：先 tool_call，再在远端写文件，再 tool_result（带 sshHost） */
async function remoteEdit(r: Awaited<ReturnType<typeof remoteSetup>>, path: string, text: string, id = `c${Math.random()}`) {
  const d = await r.engine.toolCall("write", { path }, r.root, id);
  if (d) return d;
  write(r.rroot, path, text);
  r.engine.toolResult("write", { path }, false, r.root, { sshHost: "moon" }, id);
  return undefined;
}

describe("远端项目：tool_result", () => {
  it("远端编辑触发远端运行，不合格时问题送达 agent；registry 键是远端项目", async () => {
    const r = await remoteSetup(toml("demo", lintRule("tool_result")));
    assert.match(await registerRemote(r), /^已生效（远端 moon:/);
    const keys = Object.keys(r.store.readRegistry().repos);
    assert.deepEqual(keys, [`ssh://moon${join(r.rroot, ".git")}`]);
    assert.equal(r.engine.active.size, 0, "本机项目没有注册");
    assert.equal(await remoteEdit(r, "src/a.py", "BAD"), undefined);
    assert.equal(await remoteEdit(r, "src/ok.py", "fine"), undefined);
    const msg = await r.engine.turnEnd();
    assert.match(msg ?? "", /src\/a\.py：去掉 BAD/);
    assert.doesNotMatch(msg ?? "", /ok\.py/);
    // 规则程序真的在远端（快照目录）运行
    assert.ok(existsSync(join(r.provider.home, ".cache/pi-check/snapshots")));
    // 规则运行在远端项目根目录，{files} 相对根目录
    assert.ok(r.provider.execs.some((e) => e.cwd === r.rroot));
  });

  it("快照有缓存时不重复上传；新的 RemoteSite 也只检查一次", async () => {
    const r = await remoteSetup(toml("demo", lintRule("tool_result")));
    await registerRemote(r);
    await remoteEdit(r, "src/a.py", "ok");
    await r.engine.turnEnd();
    const uploads = () => r.provider.execs.filter((e) => /base64 -d \| tar/.test(e.command)).length;
    assert.equal(uploads(), 1);
    await remoteEdit(r, "src/b.py", "ok");
    await r.engine.turnEnd();
    assert.equal(uploads(), 1);
    // 新会话：远端已有快照，不再上传
    const e2 = new Engine(r.host, r.store);
    await e2.start(r.root, "startup");
    await settle(e2);
    write(r.rroot, "src/c.py", "BAD");
    e2.toolResult("write", { path: "src/c.py" }, false, r.root, { sshHost: "moon" });
    assert.match((await e2.turnEnd()) ?? "", /c\.py：去掉 BAD/);
    assert.equal(uploads(), 1);
    assert.equal(readdirSync(join(r.provider.home, ".cache/pi-check/snapshots")).filter((d) => !d.startsWith(".")).length, 1);
  });

  it("同一轮里本地编辑和远端编辑各自正确处理", async () => {
    const r = await remoteSetup(toml("demo", lintRule("tool_result")));
    // 先在本机项目注册（未连接时），再在远端项目注册
    r.provider.set({ connected: false });
    await settle(r.engine);
    r.host.answers.push("确认生效");
    assert.match(await r.engine.register(r.check, r.root), /^已生效：/);
    r.provider.set({ connected: true, host: "moon", cwd: r.rroot });
    await settle(r.engine);
    assert.match(await registerRemote(r), /^已生效（远端/);
    // 本机编辑（没有 sshHost）
    write(r.root, "src/local_bad.py", "x");
    r.engine.toolResult("write", { path: "src/local_bad.py" }, false, r.root);
    await remoteEdit(r, "src/remote.py", "BAD");
    const msg = (await r.engine.turnEnd()) ?? "";
    assert.match(msg, /src\/local_bad\.py：去掉 BAD/);
    assert.match(msg, /src\/remote\.py：去掉 BAD/);
  });

  it("远端缺依赖时按「规则程序出错」处理，不要求 agent 改代码", async () => {
    const r = await remoteSetup(toml("demo", rule("lint", `event = "tool_result"\nedit = ["src/**"]`, `type = "script"\nrun = ["python3-not-installed", "{here}/x.py", "{files}"]`)), { "x.py": "" });
    assert.match(await registerRemote(r), /^已生效/);
    await remoteEdit(r, "src/a.py", "x");
    assert.equal(await r.engine.turnEnd(), undefined);
    const e = r.host.entries.find((x) => /自己出错/.test(x.title));
    assert.ok(e, JSON.stringify(r.host.entries));
    assert.match(e?.body ?? "", /退出码 127.*缺少依赖/);
    assert.match(e?.body ?? "", /没有要求 agent 修改/);
  });

  it("断开或 exec 失败时明确提示，不静默合格", async () => {
    const r = await remoteSetup(toml("demo", lintRule("tool_result")));
    await registerRemote(r);
    // exec 失败
    write(r.rroot, "src/a.py", "BAD");
    r.engine.toolResult("write", { path: "src/a.py" }, false, r.root, { sshHost: "moon" }, "x1");
    r.provider.failNext = "channel open failure";
    const m1 = (await r.engine.turnEnd()) ?? "";
    assert.match(m1, /没有经过 pi-check 规则检查|没有执行/);
    assert.match(m1, /channel open failure/);
    // 断开：state 报 connected:false
    r.provider.set({ connected: false });
    await settle(r.engine);
    r.engine.toolResult("write", { path: "src/b.py" }, false, r.root, { sshHost: "moon" }, "x2");
    const m2 = (await r.engine.turnEnd()) ?? "";
    assert.match(m2, /没有经过 pi-check 规则检查：远端此刻没有连接/);
  });

  it("cwd 进不去（提供者返回 exitCode 1、没有标记）：按规则程序没能运行处理，提示带 stderr", async () => {
    const r = await remoteSetup(toml("demo", lintRule("tool_result")));
    await registerRemote(r);
    await remoteEdit(r, "src/a.py", "BAD");
    // 让远端项目根目录消失：cd 失败
    const { renameSync } = await import("node:fs");
    renameSync(r.rroot, `${r.rroot}.gone`);
    const msg = (await r.engine.turnEnd()) ?? "";
    renameSync(`${r.rroot}.gone`, r.rroot);
    assert.match(msg, /没有执行/);
    assert.ok(r.host.entries.some((e) => /没能运行/.test(e.title) && /没有返回退出码标记.*exitCode 1/s.test(e.body)), JSON.stringify(r.host.entries));
  });

  it("远端没有注册规则集的项目：什么都不做，也不发 exec", async () => {
    const r = await remoteSetup(toml("demo", lintRule("tool_result")));
    assert.equal(await remoteEdit(r, "src/a.py", "BAD"), undefined);
    assert.equal(await r.engine.turnEnd(), undefined);
    assert.equal((await r.engine.beforeSettle()).continue, false);
    await r.engine.compacted();
    await r.engine.command("");
    assert.equal(r.provider.execs.length, 0);
  });

  it("有 sshHost 但没有提供者回应：明确提示规则没有执行", async () => {
    const r = await remoteSetup(toml("demo", lintRule("tool_result")));
    await registerRemote(r);
    // 新的 engine，提供者不回应（另一条总线）
    const host = fakeHost();
    host.remote = new EventRemote(bus());
    const e2 = new Engine(host, new Store(r.agentDir));
    await e2.start(r.root, "startup");
    e2.toolResult("write", { path: "src/a.py" }, false, r.root, { sshHost: "moon" });
    assert.match((await e2.turnEnd()) ?? "", /没有经过 pi-check 规则检查：没有远端提供者回应/);
  });
});

describe("远端项目：tool_call 与保护", () => {
  const body = toml(
    "research",
    rule("approve", `event = "manual"`, `type = "script"\nrun = ["${NODE}", "{here}/rules/decide.mjs", "approve"]`) +
      rule("lint-paths", `event = "tool_call"\nedit = ["src/**"]`, `type = "script"\nrun = ["${NODE}", "{here}/rules/lint.mjs", "{files}"]`) +
      rule(
        "no-force",
        `event = "tool_call"\ncommand = '\\bgit\\b.*\\bpush\\b.*\\s(--force|-f)(\\s|$)'`,
        `type = "script"\nrun = ["${NODE}", "-e", "console.log('不要强制推送：' + process.cwd()); process.exit(3)"]`,
      ),
    `copy_to_project = true\n[protect]\ndeny = ["experiments/**"]\nask = ["review/question.md"]`,
  );
  const files = { "rules/lint.mjs": LINT_JS, "rules/decide.mjs": "console.log('ok')" };

  it("protect.deny 在远端路径上拦截，相对路径按 state.cwd 解析；.. 不能绕过", async () => {
    const r = await remoteSetup(body, files);
    await registerRemote(r);
    // 项目副本写到了远端项目
    assert.ok(existsSync(join(r.rroot, "checks/research/check.toml")));
    assert.match((await r.engine.toolCall("write", { path: "experiments/a/r.json" }, r.root, "t1"))?.reason ?? "", /protect\.deny/);
    assert.match((await r.engine.toolCall("write", { path: "src/../experiments/x" }, r.root, "t2"))?.reason ?? "", /protect\.deny/);
    assert.match((await r.engine.toolCall("write", { path: join(r.rroot, "experiments/y") }, r.root, "t3"))?.reason ?? "", /远端 moon/);
    // cwd 在子目录：相对路径按 state.cwd 解析
    mkdirSync(join(r.rroot, "experiments"), { recursive: true });
    r.provider.set({ connected: true, host: "moon", cwd: join(r.rroot, "experiments") });
    await settle(r.engine);
    assert.match((await r.engine.toolCall("edit", { path: "z.json" }, r.root, "t4"))?.reason ?? "", /experiments\/z\.json.*protect\.deny/);
    // 本机同名路径不受远端规则影响：断开后不拦
    r.provider.set({ connected: false });
    await settle(r.engine);
    assert.equal(await r.engine.toolCall("write", { path: "experiments/a/r.json" }, r.root, "t5"), undefined);
  });

  it("ask 与项目副本先问用户；无法询问时拦下", async () => {
    const r = await remoteSetup(body, files);
    await registerRemote(r);
    r.host.answers.push("拒绝");
    assert.match((await r.engine.toolCall("edit", { path: "review/question.md" }, r.root))?.reason ?? "", /用户没有同意/);
    r.host.answers.push("拒绝");
    assert.match((await r.engine.toolCall("edit", { path: "checks/research/rules/lint.mjs" }, r.root))?.reason ?? "", /规则副本/);
    r.host.ui = false;
    assert.match((await r.engine.toolCall("edit", { path: "review/question.md" }, r.root))?.reason ?? "", /无法询问/);
  });

  it("tool_call 规则在远端运行（edit 与 command），合并成一次 exec；用户专用命令在远端也被拦下", async () => {
    const r = await remoteSetup(body, files);
    await registerRemote(r);
    // 第一次：求项目 + 运行（副本在远端项目里，无需上传）
    const before = r.provider.execs.length;
    assert.match((await r.engine.toolCall("write", { path: "src/final_bad.py" }, r.root, "a"))?.reason ?? "", /src\/final_bad\.py：去掉 BAD/);
    const first = r.provider.execs.length - before;
    assert.ok(first <= 2, `第一次 ${first} 次 exec`);
    // 之后：项目根目录已缓存，只有一次 exec
    const mid = r.provider.execs.length;
    assert.equal(await r.engine.toolCall("write", { path: "src/good.py" }, r.root, "b"), undefined);
    assert.equal(r.provider.execs.length - mid, 1);
    // command 规则在远端项目根目录运行
    const d = await r.engine.toolCall("bash", { command: "git status && git push --force" }, r.root, "c");
    assert.match(d?.reason ?? "", new RegExp(`不要强制推送：${r.rroot}`));
    // 用户专用命令：远端项目里的副本
    for (const cmd of ["python3 checks/research/rules/decide.mjs approve D1", `cd checks/research && node rules/decide.mjs approve`, `node ${r.rroot}/checks/research/rules/decide.mjs`]) {
      assert.match((await r.engine.toolCall("bash", { command: cmd }, r.root, "d"))?.reason ?? "", /只能由用户运行：\/check research approve/, cmd);
    }
    assert.equal(await r.engine.toolCall("bash", { command: "ls" }, r.root, "e"), undefined);
  });

  it("工具仍指向正在重连的主机（selected）：等它连上再按远端检查，不当作本机操作；等不到时问用户", async () => {
    const r = await remoteSetup(body, files);
    await registerRemote(r);
    r.provider.set({ connected: false, selected: "moon" });
    await settle(r.engine);
    const pending = r.engine.toolCall("write", { path: "experiments/a/r.json" }, r.root, "s1");
    await new Promise((res) => setTimeout(res, 30));
    r.provider.set({ connected: true, host: "moon", cwd: r.rroot });
    assert.match((await pending)?.reason ?? "", /远端 moon.*protect\.deny/);
    // 改连别的主机：不再等，按当时的状态处理
    r.provider.set({ connected: false, selected: "moon" });
    await settle(r.engine);
    const other = r.engine.toolCall("write", { path: "experiments/b.json" }, r.root, "s2");
    await new Promise((res) => setTimeout(res, 30));
    r.provider.set({ connected: false });
    r.host.ui = false;
    assert.match((await other)?.reason ?? "", /正在连接或重连.*已拦下/s);
  });

  it("远端求不出项目时：tool_call 问用户，无法询问时拦下", async () => {
    const r = await remoteSetup(body, files);
    await registerRemote(r);
    r.engine = new Engine(r.host, r.store);
    await r.engine.start(r.root, "startup");
    await settle(r.engine);
    r.provider.failNext = "channel open failure";
    r.host.ui = false;
    assert.match((await r.engine.toolCall("write", { path: "src/x.py" }, r.root, "z"))?.reason ?? "", /没能执行.*channel open failure.*已拦下/s);
  });
});

describe("远端项目：agent_settled、补查与其他", () => {
  it("agent_settled 按远端改动运行：只传改过的文件，通过后内容没变就不运行", async () => {
    const r = await remoteSetup(
      toml("demo", rule("check", `event = "agent_settled"\nchanged = ["src/**"]`, `type = "script"\nrun = ["${NODE}", "{here}/rules/lint.mjs", "{files}"]`)),
    );
    await registerRemote(r);
    write(r.rroot, "src/a.py", "BAD");
    write(r.rroot, "src/b.py", "ok");
    r.engine.toolResult("bash", { command: "gen" }, false, r.root, { sshHost: "moon" });
    const out = await r.engine.beforeSettle();
    assert.equal(out.continue, true);
    assert.match(out.message ?? "", /src\/a\.py：去掉 BAD/);
    write(r.rroot, "src/a.py", "fixed");
    r.engine.toolResult("bash", { command: "fix" }, false, r.root, { sshHost: "moon" });
    assert.equal((await r.engine.beforeSettle()).continue, false);
    const before = r.engine.recent.length;
    r.engine.toolResult("bash", { command: "ls" }, false, r.root, { sshHost: "moon" });
    await r.engine.beforeSettle();
    assert.equal(r.engine.recent.length, before, "内容没变就不运行");
    // 通过记录按远端 worktreeKey 保存
    assert.ok(r.store.readState(`ssh://moon${r.rroot}`).passed["demo/check@moon"]);
  });

  it("停下时补查远端用脚本生成的文件", async () => {
    const r = await remoteSetup(toml("demo", lintRule("tool_result")));
    await registerRemote(r);
    await settle(r.engine);
    write(r.rroot, "src/gen.py", "BAD");
    r.engine.toolResult("bash", { command: "python gen.py" }, false, r.root, { sshHost: "moon" });
    const out = await r.engine.beforeSettle();
    assert.match(out.message ?? "", /src\/gen\.py：去掉 BAD/);
  });

  it("不是 git 仓库时，远端项目是 cwd 本身", async () => {
    const r = await remoteSetup(toml("demo", lintRule("tool_result")), undefined, { git: false });
    await registerRemote(r);
    assert.deepEqual(Object.keys(r.store.readRegistry().repos), [`ssh://moon${r.rroot}`]);
    await remoteEdit(r, "src/a.py", "BAD");
    assert.match((await r.engine.turnEnd()) ?? "", /a\.py：去掉 BAD/);
  });

  it("session_start 规则在连上远端时运行一次；/check 列表列出远端项目的规则", async () => {
    const r = await remoteSetup(
      toml(
        "demo",
        rule("brief", `event = "session_start"`, `type = "script"\nrun = ["${NODE}", "-e", "console.log('远端要点 ' + process.cwd())"]`) +
          rule("audit", `event = "manual"`, `type = "agent"\nprompt = "task.md"\noutput = "review/audit.md"`),
        `[protect]\ndeny = ["review/audit.md"]`,
      ),
      {},
    );
    await registerRemote(r);
    const e2 = new Engine(r.host, r.store);
    r.host.entries.length = 0;
    await e2.start(r.root, "startup");
    await settle(e2);
    assert.match(e2.beforeAgentStart(true) ?? "", new RegExp(`远端要点 ${r.rroot}`));
    assert.ok(!r.host.entries.some((e) => /在远端不执行/.test(e.title)));
    await e2.command("");
    const body = r.host.entries.at(-1)?.body ?? "";
    assert.match(body, /【远端】远端 moon:/);
    assert.match(body, /audit：manual → agent\n/);
    assert.match(r.host.status ?? "", /⇄ moon/);
  });

  it("远端项目的独立审查：prompt 在远端运行，审查者读本机镜像，审查文件由程序生成后写回远端", async () => {
    // prompt：没有 audit.md 或指纹不对时打印任务（退出码 3）；带回复时输出加上指纹的完整文件
    const PROMPT_JS = `
const fs = require("fs"), crypto = require("crypto");
const fp = crypto.createHash("sha256").update(fs.readFileSync("src/a.py")).digest("hex").slice(0, 8);
const reply = process.env.PI_CHECK_REVIEW_REPLY;
if (reply) { process.stdout.write("<!-- fp: " + fp + " -->\\n" + fs.readFileSync(reply, "utf8")); process.exit(0); }
const cur = fs.existsSync("review/audit.md") ? fs.readFileSync("review/audit.md", "utf8") : "";
if (cur.startsWith("<!-- fp: " + fp + " -->")) { console.log("审查有效"); process.exit(0); }
console.log("审查 src/a.py（" + fp + "）"); process.exit(3);`;
    const r = await remoteSetup(
      toml(
        "demo",
        rule("audit", `event = "manual"`, `type = "agent"\nprompt = ["${NODE}", "{here}/rules/prompt.js"]\noutput = "review/audit.md"`),
        `[protect]\ndeny = ["review/audit.md"]`,
      ),
      { "rules/prompt.js": PROMPT_JS },
    );
    write(r.rroot, "src/a.py", "x = 1\n");
    writeFileSync(join(r.rroot, "big.bin"), Buffer.alloc(2 * 1024 * 1024));
    await registerRemote(r);
    const seen: { cwd: string; task: string; files: string[] }[] = [];
    r.host.reviewer = {
      describe: () => "假审查者",
      async run(req) {
        seen.push({ cwd: req.cwd, task: req.task, files: readdirSync(req.cwd, { recursive: true }).map(String).sort() });
        return { ok: true, text: "意见：无", by: "假审查者" };
      },
    };
    const started = await r.engine.agentRunReview("demo", "audit");
    assert.match(started, /^已开始/, JSON.stringify(r.host.entries.slice(-2)));
    const { until } = await import("./helpers.ts");
    await until(() => r.host.toAgent.some((m) => /独立审查 .*demo\/audit/.test(m.text)), 20000);
    const msg = r.host.toAgent.find((m) => /独立审查/.test(m.text))?.text ?? "";
    assert.match(msg, /审查完成，意见已写入 review\/audit\.md/);
    assert.match(msg, /只读副本（.*跳过 1 个大于 1 MB 的文件/);
    // 审查者读的是本机镜像，不是远端目录；镜像中有源码，没有大文件；审查结束后镜像删掉
    assert.equal(seen.length, 1);
    assert.notEqual(seen[0]?.cwd, r.rroot);
    assert.match(seen[0]?.task ?? "", /审查 src\/a\.py/);
    assert.ok(seen[0]?.files.includes(join("src", "a.py")));
    assert.ok(!seen[0]?.files.includes("big.bin"));
    assert.ok(!existsSync(seen[0]?.cwd ?? ""));
    // 文件写在远端，带程序生成的指纹；再发起时仍然有效
    const { readFileSync } = await import("node:fs");
    assert.match(readFileSync(join(r.rroot, "review/audit.md"), "utf8"), /^<!-- fp: [0-9a-f]{8} -->\n意见：无/);
    assert.match(await r.engine.agentRunReview("demo", "audit"), /^仍然有效/);
  });

  it("远端项目的定时规则：连上时在远端运行，断开时跳过", async () => {
    const r = await remoteSetup(
      toml("demo", rule("tick", `event = "timer"\nevery = "1h"`, `type = "script"\nrun = ["${NODE}", "-e", "console.log('BAD ' + process.cwd()); process.exit(3)"]`)),
      {},
    );
    await registerRemote(r);
    const e2 = new Engine(r.host, r.store);
    await e2.start(r.root, "startup");
    await settle(e2);
    const scope = [...e2.remoteScopes.values()][0];
    assert.ok(scope, "连上时建立远端作用域");
    const found = { scope, active: scope.active.get("demo"), rule: scope.active.get("demo")?.ruleSet.rules[0], key: "demo/tick@moon" } as never;
    r.host.idle = false;
    await e2.fireTimer(found);
    const { until } = await import("./helpers.ts");
    await until(() => r.host.toAgent.some((m) => /后台检查 .*tick/.test(m.text)));
    assert.match(r.host.toAgent.at(-1)?.text ?? "", new RegExp(`BAD ${r.rroot}`));
    const before = r.provider.execs.length;
    r.provider.set({ connected: false });
    await settle(e2);
    await e2.fireTimer(found);
    assert.equal(r.provider.execs.length, before, "断开时不运行");
  });

  it("/check <name> <id> 在远端运行 manual 规则", async () => {
    const r = await remoteSetup(toml("demo", rule("approve", `event = "manual"`, `type = "script"\nrun = ["${NODE}", "-e", "console.log(process.cwd() + '|' + process.argv.slice(1).join('|'))"]`)), {});
    await registerRemote(r);
    await r.engine.command("demo approve D1 批准");
    const { until } = await import("./helpers.ts");
    await until(() => r.host.entries.some((e) => /\/check demo approve/.test(e.title)));
    assert.equal(r.host.entries.find((e) => /\/check demo approve/.test(e.title))?.body, `${r.rroot}|D1|批准`);
  });

  it("check_request 在远端项目：按远端 worktreeKey 保存，用户批准后在远端运行", async () => {
    const r = await remoteSetup(toml("demo", rule("approve", `event = "manual"`, `type = "script"\nrun = ["${NODE}", "-e", "console.log(process.cwd() + '|' + process.argv.slice(1).join('|'))"]`)), {});
    await registerRemote(r);
    assert.match(await r.engine.requestRun("demo", "approve", ["D1"], "远端的决定"), /^已提交/);
    assert.equal(r.store.readRequests(`ssh://moon${r.rroot}`).length, 1);
    assert.equal(r.store.readRequests(r.engine.project?.worktreeKey ?? "").length, 0);
    r.host.showRequests = async (view) => (view.sections[0]?.when?.startsWith("远端") ? { action: "run", index: 0 } : { action: "later" });
    await r.engine.command("requests");
    const { until } = await import("./helpers.ts");
    await until(() => r.host.toAgent.some((m) => /用户批准并运行了/.test(m.text)));
    assert.match(r.host.toAgent.find((m) => /用户批准并运行了/.test(m.text))?.text ?? "", new RegExp(`${r.rroot}\\|D1`));
  });

  it("没有提供者时与原来相同：不发请求，远端字段不出现", async () => {
    const s = setup(toml("demo", lintRule("tool_result")), { "rules/lint.mjs": LINT_JS });
    const events = bus();
    let requests = 0;
    events.on(CH.ping, () => requests++);
    s.host.remote = new EventRemote(events);
    s.engine = new Engine(s.host, s.store);
    await s.engine.start(s.root, "startup");
    s.host.answers.push("确认生效");
    assert.match(await s.engine.register(s.check, s.root), /^已生效：/);
    write(s.root, "src/a.py", "BAD");
    s.engine.toolResult("write", { path: "src/a.py" }, false, s.root);
    assert.match((await s.engine.turnEnd()) ?? "", /去掉 BAD/);
    assert.equal(requests, 1, "只 ping 一次");
    writeFileSync(join(s.root, "x"), "");
  });
});

describe("远端 home 与不是项目的目录", () => {
  /** 用户级规则集（对所有项目生效），远端连在 home（不是 git）上 */
  async function atHome() {
    const r = await remoteSetup(toml("logging", lintRule("tool_result", `["**/*.py"]`)), undefined, { git: false, homeIsCwd: true });
    r.host.answers.push("确认生效");
    await r.engine.command(`global add ${r.check}`);
    for (let i = 0; i < 30; i++) write(r.rroot, `junk/f${i}.py`, "BAD");
    return r;
  }

  it("连在 home 上：停下时不列出 home 的文件，编辑过的脚本照常检查", async () => {
    const r = await atHome();
    r.engine.toolResult("bash", { command: "ls" }, false, r.root, { sshHost: "moon" });
    assert.equal((await remoteEdit(r, "tool.py", "BAD")), undefined);
    assert.match((await r.engine.turnEnd()) ?? "", /tool\.py：去掉 BAD/);
    const before = r.provider.execs.length;
    const out = await r.engine.beforeSettle();
    assert.equal(out.continue, false, out.message);
    assert.equal(r.provider.execs.length, before, "停下时没有再 exec（不列出 home 的文件）");
    assert.ok(!r.provider.execs.some((e) => /find \. /.test(e.stdin ?? "")), "从没有用 find 遍历 home");
  });

  it("在 home 上不能注册项目规则", async () => {
    const r = await atHome();
    const other = setup(toml("proj", lintRule("tool_result")), { "rules/lint.mjs": LINT_JS });
    r.host.answers.push("确认生效");
    assert.match(await r.engine.register(other.check, r.root), /^已拒绝：.*home/);
  });

  it("远端命令只把所在目录的项目标为待检查，不标整台主机", async () => {
    const r = await remoteSetup(toml("demo", rule("check", `event = "agent_settled"\nchanged = ["src/**"]`, `type = "script"\nrun = ["${NODE}", "{here}/rules/lint.mjs", "{files}"]`)));
    await registerRemote(r);
    await r.engine.beforeSettle();
    // 另一个远端项目
    const other = realpathSync(tempDir("rproj2"));
    gitInit(other);
    r.provider.set({ connected: true, host: "moon", cwd: other });
    await settle(r.engine);
    write(r.rroot, "src/a.py", "BAD");
    r.engine.toolResult("bash", { command: "ls" }, false, r.root, { sshHost: "moon" });
    const out = await r.engine.beforeSettle();
    assert.equal(out.continue, false, "命令在另一个目录执行，原项目不检查");
  });

  it("列文件超时时说清是超时，并给出处理办法", async () => {
    const { execFailure } = await import("../src/remote.ts");
    const msg = execFailure("列出远端文件", { exitCode: null, stdout: "", stderr: "", timedOut: true }, 60_000, "用 /check remove 移除");
    assert.equal(msg, "列出远端文件超时（60 秒）：用 /check remove 移除");
    assert.match(execFailure("列出远端文件", { exitCode: null, stdout: "", stderr: "", timedOut: false }, 60_000), /被终止，没有退出码/);
    assert.match(execFailure("列出远端文件", { exitCode: 2, stdout: "", stderr: "boom", timedOut: false }, 60_000), /失败（退出码 2）：boom/);
  });
});

describe("远端脚本", () => {
  it("globsToERE 与 matchesAny 的结果相同", async () => {
    const { globsToERE, matchesAny } = await import("../src/glob.ts");
    const { execFileSync } = await import("node:child_process");
    const globs = ["**/*.py", "src/**", "a/{b,c}/*.sh", "x?.txt", "docs/**/*.md"];
    const paths = ["a.py", "d/e/f.py", "src/x", "src", "a/b/z.sh", "a/c/z.sh", "a/d/z.sh", "a/b/y/z.sh", "x1.txt", "x12.txt", "docs/a.md", "docs/q/r.md", "e.pyc", "srcx/a"];
    const out = execFileSync("grep", ["-zE", globsToERE(globs)], { input: paths.join("\0") + "\0" }).toString().split("\0").filter(Boolean);
    assert.deepEqual(out, paths.filter((p) => matchesAny(p, globs)));
  });

  it("parseRules 只认带本次 nonce 的标记行；缺标记的规则没有结果", async () => {
    const { parseRules } = await import("../src/remote.ts");
    const p = parseRules("a\nb\n__PI_CHECK_EXIT_n1__=0:3\nx\n__PI_CHECK_EXIT_n1__=0:3\n__PI_CHECK_MISSING_n1__=1\n__PI_CHECK_EXIT__=2:0\n__PI_CHECK_EXIT_zz__=2:0\nrest", "_n1");
    assert.deepEqual(p.batches.get(0), [{ code: 3, out: "\na\nb" }, { code: 3, out: "\nx" }]);
    assert.ok(p.missing.has(1));
    assert.equal(p.batches.get(2), undefined);
    assert.match(p.rest, /rest/);
  });
});
