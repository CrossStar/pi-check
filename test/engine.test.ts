/** 按设计文档第 12 节的验收标准测试 Engine。 */

import assert from "node:assert/strict";
import { existsSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { Engine } from "../src/engine.ts";
import { Store } from "../src/store.ts";
import { LINT_JS, NODE, registered, rule, setup, sleep, toml, until, write } from "./helpers.ts";

const lint = (when: string, extra = "") => rule("lint", when, `type = "script"\nrun = ["${NODE}", "{here}/rules/lint.mjs", "{files}"]${extra}`);

describe("注册与确认（验收 1、4）", () => {
  it("没有注册规则时什么都不做", async () => {
    const s = setup(toml("demo", lint(`event = "tool_result"\nedit = ["src/**"]`)), { "rules/lint.mjs": LINT_JS });
    await s.engine.start(s.root, "startup");
    assert.equal(await s.engine.toolCall("write", { path: "src/bad.py" }, s.root), undefined);
    s.engine.toolResult("write", { path: "src/bad.py" }, false, s.root);
    assert.equal(await s.engine.turnEnd(), undefined);
    assert.deepEqual(await s.engine.beforeSettle(), { continue: false });
    assert.equal(s.host.status, undefined);
    assert.equal(s.host.entries.length, 0);
  });

  it("用户确认之前规则不生效；拒绝后也不生效", async () => {
    const s = setup(toml("demo", lint(`event = "tool_result"\nedit = ["src/**"]`)), { "rules/lint.mjs": LINT_JS });
    await s.engine.start(s.root, "startup");
    s.host.answers.push("拒绝");
    assert.match(await s.engine.register(s.check, s.root), /^已拒绝/);
    write(s.root, "src/a.py", "BAD");
    s.engine.toolResult("write", { path: "src/a.py" }, false, s.root);
    assert.equal(await s.engine.turnEnd(), undefined);
    assert.match(s.host.selects[0] ?? "", /确认规则集 demo/);
    assert.match(s.host.selects[0] ?? "", /用途：测试/);
  });

  it("无法询问用户时等待确认，由 /check confirm 生效", async () => {
    const s = setup(toml("demo", lint(`event = "tool_result"\nedit = ["src/**"]`)), { "rules/lint.mjs": LINT_JS });
    s.host.ui = false;
    await s.engine.start(s.root, "startup");
    assert.match(await s.engine.register(s.check, s.root), /^等待确认/);
    assert.equal(s.engine.active.size, 0);
    s.host.ui = true;
    s.host.answers.push("确认生效");
    await s.engine.command("confirm demo");
    assert.equal(s.engine.active.size, 1);
  });

  it("字段写错就拒绝，并指出是哪条规则", async () => {
    const s = setup(toml("demo", rule("audit", `event = "manual"`, `type = "agent"\nrun = ["x"]`)));
    await s.engine.start(s.root, "startup");
    const out = await s.engine.register(s.check, s.root);
    assert.match(out, /^字段有误/);
    assert.match(out, /audit：type 是 agent，不能写 run/);
  });

  it("只在 pi 已信任的项目中可用", async () => {
    const s = setup(toml("demo", lint(`event = "tool_result"\nedit = ["src/**"]`)), { "rules/lint.mjs": LINT_JS });
    s.host.trusted = false;
    await s.engine.start(s.root, "startup");
    assert.match(await s.engine.register(s.check, s.root), /已拒绝.*信任/);
  });

  it("确认之后修改规则文件夹，运行的仍是快照中的旧内容（验收 4）", async () => {
    const s = setup(toml("demo", lint(`event = "tool_result"\nedit = ["src/**"]`)), { "rules/lint.mjs": LINT_JS });
    assert.match(await registered(s), /^已生效/);
    // 改成永远合格
    writeFileSync(join(s.check, "rules", "lint.mjs"), "process.exit(0)");
    write(s.root, "src/a.py", "BAD");
    s.engine.toolResult("write", { path: "src/a.py" }, false, s.root);
    assert.match((await s.engine.turnEnd()) ?? "", /去掉 BAD/);
    // 再次注册：提示有改动；用户拒绝时旧规则继续生效
    s.host.answers.push("拒绝");
    assert.match(await s.engine.register(s.check, s.root), /旧规则继续生效/);
    assert.match(s.host.selects.at(-1) ?? "", /rules\/lint\.mjs/);
    // 新会话开始时提示一次
    const e2 = new Engine(s.host, s.store);
    s.host.entries.length = 0;
    await e2.start(s.root, "startup");
    assert.ok(s.host.entries.some((e) => /skill 有改动/.test(e.title)));
  });

  it("已注册时直接返回当前规则", async () => {
    const s = setup(toml("demo", lint(`event = "tool_result"\nedit = ["src/**"]`)), { "rules/lint.mjs": LINT_JS });
    await registered(s);
    const n = s.host.selects.length;
    assert.match(await s.engine.register(s.check, s.root), /^已生效：规则集 demo/);
    assert.equal(s.host.selects.length, n);
  });

  it("同一仓库的多个 worktree 共用注册", async () => {
    const s = setup(toml("demo", lint(`event = "tool_result"\nedit = ["src/**"]`)), { "rules/lint.mjs": LINT_JS });
    await registered(s);
    const { execFileSync } = await import("node:child_process");
    write(s.root, "README", "x");
    execFileSync("git", ["-c", "user.email=a@b", "-c", "user.name=t", "commit", "-qam", "init", "--allow-empty"], { cwd: s.root });
    execFileSync("git", ["add", "."], { cwd: s.root });
    execFileSync("git", ["-c", "user.email=a@b", "-c", "user.name=t", "commit", "-qm", "x"], { cwd: s.root });
    const wt = `${s.root}-wt`;
    execFileSync("git", ["worktree", "add", "-q", wt], { cwd: s.root });
    const e2 = new Engine(s.host, s.store);
    await e2.start(wt, "startup");
    assert.equal(e2.active.size, 1);
  });
});

describe("用户级规则集", () => {
  const rules = () => toml("logging", lint(`event = "tool_result"\nedit = ["src/**"]`));

  it("用户用 /check global add 登记并确认一次，所有项目都生效，agent 不必注册；没有信任的项目中也生效", async () => {
    const s = setup(rules(), { "rules/lint.mjs": LINT_JS });
    await s.engine.start(s.root, "startup");
    s.host.answers.push("确认生效");
    await s.engine.command(`global add ${s.check}`);
    assert.match(s.host.selects[0] ?? "", /用户级：对所有项目生效/);
    assert.ok(s.host.notes.some((n) => /已生效（用户级/.test(n.text)));

    // 另一个项目：没有注册，也没有信任
    const other = setup(toml("other", ""));
    other.host.trusted = false;
    const e2 = new Engine(other.host, s.store);
    await e2.start(other.root, "startup");
    write(other.root, "src/a.py", "BAD");
    e2.toolResult("write", { path: "src/a.py" }, false, other.root);
    assert.match((await e2.turnEnd()) ?? "", /logging\/lint 发现问题/);
    // agent 照 skill 调用 check_register：直接说明已生效，不弹确认
    assert.match(await e2.register(s.check, other.root), /^已生效（用户级，对所有项目生效，不必注册）/);
    assert.equal(other.host.selects.length, 0);
  });

  it("skill 改了：旧规则继续生效，确认一次后所有项目用新内容", async () => {
    const s = setup(rules(), { "rules/lint.mjs": LINT_JS });
    await s.engine.start(s.root, "startup");
    s.host.answers.push("确认生效");
    await s.engine.command(`global add ${s.check}`);
    write(s.check, "rules/lint.mjs", `console.log("新规则不合格"); process.exit(3);\n`);
    const e2 = new Engine(s.host, s.store);
    await e2.start(s.root, "startup");
    assert.ok(s.host.entries.some((e) => /skill 有改动，尚未确认/.test(e.title)));
    write(s.root, "src/a.py", "ok");
    e2.toolResult("write", { path: "src/a.py" }, false, s.root);
    assert.equal(await e2.turnEnd(), undefined, "确认前仍是旧规则");
    s.host.answers.push("确认生效");
    assert.match(await e2.confirmCommand("logging"), /^已生效（用户级/);
    write(s.root, "src/a.py", "ok2");
    e2.toolResult("write", { path: "src/a.py" }, false, s.root);
    assert.match((await e2.turnEnd()) ?? "", /新规则不合格/);
  });

  it("项目中已注册的同一来源改为用户级后从项目中去掉；/check global remove 后不再生效", async () => {
    const s = setup(rules(), { "rules/lint.mjs": LINT_JS });
    await registered(s);
    assert.ok(s.store.repo(s.store.readRegistry() && Object.keys(s.store.readRegistry().repos)[0] as string).logging);
    s.host.answers.push("确认生效");
    await s.engine.command(`global add ${s.check}`);
    const keys = Object.entries(s.store.readRegistry().repos).filter(([, r]) => r.logging).map(([k]) => k);
    assert.deepEqual(keys, ["@user"]);
    await s.engine.command("global remove logging");
    write(s.root, "src/a.py", "BAD");
    s.engine.toolResult("write", { path: "src/a.py" }, false, s.root);
    assert.equal(await s.engine.turnEnd(), undefined);
  });

  it("路径可以用 ~ 开头（/check 的参数不经过 shell）", async () => {
    const s = setup(rules(), { "rules/lint.mjs": LINT_JS });
    const home = process.env.HOME;
    process.env.HOME = s.skill; // os.homedir() 读 HOME
    try {
      await s.engine.start(s.root, "startup");
      s.host.answers.push("确认生效");
      await s.engine.command("global add ~/check");
      assert.ok(s.host.notes.some((n) => /已生效（用户级/.test(n.text)), JSON.stringify(s.host.notes));
    } finally {
      process.env.HOME = home;
    }
  });

  it("要写进项目的规则集（copy_to_project）不能作为用户级", async () => {
    const s = setup(`version = 1\nname = "proj"\ncopy_to_project = true\n` + lint(`event = "tool_result"\nedit = ["src/**"]`), { "rules/lint.mjs": LINT_JS });
    await s.engine.start(s.root, "startup");
    await s.engine.command(`global add ${s.check}`);
    assert.ok(s.host.notes.some((n) => /不能作为用户级/.test(n.text)));
    assert.equal(s.host.selects.length, 0);
    assert.equal(s.store.readRegistry().repos["@user"], undefined);
  });
});

describe("注册前检查目录", () => {
  it("requires_git 的规则集不能注册到不是 git 的目录", async () => {
    const s = setup(`version = 1\nname = "demo"\nrequires_git = true\n` + lint(`event = "tool_result"\nedit = ["src/**"]`), { "rules/lint.mjs": LINT_JS });
    const { rmSync } = await import("node:fs");
    rmSync(join(s.root, ".git"), { recursive: true });
    await s.engine.start(s.root, "startup");
    assert.match(await s.engine.register(s.check, s.root), /^已拒绝：规则集 demo 要求项目是 git 仓库/);
    assert.equal(s.host.selects.length, 0);
  });

  it("home 不能注册项目规则", async () => {
    const s = setup(toml("demo", lint(`event = "tool_result"\nedit = ["src/**"]`)), { "rules/lint.mjs": LINT_JS });
    const { rmSync } = await import("node:fs");
    rmSync(join(s.root, ".git"), { recursive: true });
    const home = process.env.HOME;
    process.env.HOME = s.root;
    try {
      const e = new Engine(s.host, s.store);
      await e.start(s.root, "startup");
      assert.match(await e.register(s.check, s.root), /^已拒绝：.*home 或根目录/);
    } finally {
      process.env.HOME = home;
    }
  });

  it("文件很多时确认框里提醒，结果也带上提醒", async () => {
    const s = setup(toml("demo", lint(`event = "tool_result"\nedit = ["src/**"]`)), { "rules/lint.mjs": LINT_JS });
    const { LARGE_PROJECT_FILES } = await import("../src/project.ts");
    const { mkdirSync } = await import("node:fs");
    mkdirSync(join(s.root, "many"));
    for (let i = 0; i < LARGE_PROJECT_FILES; i++) writeFileSync(join(s.root, "many", `f${i}`), "");
    await s.engine.start(s.root, "startup");
    s.host.answers.push("确认生效");
    const res = await s.engine.register(s.check, s.root);
    assert.match(s.host.selects[0] ?? "", /【注意】.*文件至少 20000 个/);
    assert.match(res, /注意：文件至少 20000 个/);
  });
});

describe("清理过期的注册", () => {
  it("会话开始时清掉已删除的项目、空记录、以及项目改成 git 仓库后留下的旧键", async () => {
    const s = setup(toml("demo", lint(`event = "tool_result"\nedit = ["src/**"]`)), { "rules/lint.mjs": LINT_JS });
    await registered(s);
    const live = Object.keys(s.store.readRegistry().repos)[0] as string;
    const record = s.store.readRegistry().repos[live] as Record<string, unknown>;
    s.store.updateRegistry((r) => {
      r.repos["/nonexistent/project/.git"] = { demo: record.demo } as never;
      r.repos[s.root] = { demo: record.demo } as never; // 旧键：项目后来成了 git 仓库
      r.repos["/tmp"] = {};
      r.repos["ssh://moon/home/u"] = {};
      r.repos["ssh://moon/home/u/proj/.git"] = { demo: record.demo } as never;
    });
    const e = new Engine(s.host, s.store);
    await e.start(s.root, "startup");
    assert.deepEqual(Object.keys(s.store.readRegistry().repos).sort(), [live, "ssh://moon/home/u/proj/.git"].sort());
    assert.ok(s.host.notes.some((n) => /清掉了 2 个过期的注册/.test(n.text)), JSON.stringify(s.host.notes));
  });
});

describe("项目副本", () => {
  const body = (extra = "") =>
    toml("research", lint(`event = "tool_result"\nedit = ["src/**"]`), `copy_to_project = true\n${extra}`);

  it("确认时复制 check/（tests/ 除外）到 checks/<name>/", async () => {
    const s = setup(body(), { "rules/lint.mjs": LINT_JS, "tests/test_x.py": "" });
    await registered(s);
    assert.ok(existsSync(join(s.root, "checks/research/check.toml")));
    assert.ok(existsSync(join(s.root, "checks/research/rules/lint.mjs")));
    assert.ok(!existsSync(join(s.root, "checks/research/tests")));
    assert.ok(s.host.toAgent.some((m) => /请提交/.test(m.text)));
  });

  it("副本与已确认的内容不同时提醒，操作不受影响（验收 5）", async () => {
    const s = setup(body(), { "rules/lint.mjs": LINT_JS });
    await registered(s);
    writeFileSync(join(s.root, "checks/research/rules/lint.mjs"), "// 旧分支的版本");
    const e2 = new Engine(s.host, s.store);
    s.host.entries.length = 0;
    await e2.start(s.root, "startup");
    assert.ok(s.host.entries.some((e) => /项目副本过期/.test(e.title)));
    assert.match(e2.beforeAgentStart(true) ?? "", /checks\/research\/ 与已确认的规则不同/);
    assert.match(await e2.register(s.check, s.root), /已生效[\s\S]*与已确认的规则不同/);
    assert.equal(await e2.toolCall("write", { path: "src/ok.py" }, s.root), undefined);
  });

  it("规则没变时 /check confirm 也重新生成缺失或过期的副本，不再弹确认框", async () => {
    const s = setup(body(), { "rules/lint.mjs": LINT_JS });
    await registered(s);
    const { rmSync } = await import("node:fs");
    rmSync(join(s.root, "checks"), { recursive: true });
    const asked = s.host.selects.length;
    assert.match(await s.engine.confirmCommand("research"), /^已生效[\s\S]*项目副本已更新/);
    assert.equal(s.host.selects.length, asked, "内容已确认过，不再询问");
    assert.ok(existsSync(join(s.root, "checks/research/rules/lint.mjs")));
    writeFileSync(join(s.root, "checks/research/rules/lint.mjs"), "// 旧分支的版本");
    assert.match(await s.engine.confirmCommand("research"), /项目副本已更新（1 个文件）/);
    assert.equal(readFileSync(join(s.root, "checks/research/rules/lint.mjs"), "utf8"), LINT_JS);
    // 副本一致时什么都不写
    assert.doesNotMatch(await s.engine.confirmCommand("research"), /项目副本/);
  });

  it("编辑项目副本先问用户", async () => {
    const s = setup(body(), { "rules/lint.mjs": LINT_JS });
    await registered(s);
    s.host.answers.push("拒绝");
    const d = await s.engine.toolCall("edit", { path: "checks/research/rules/lint.mjs" }, s.root);
    assert.match(d?.reason ?? "", /用户没有同意/);
  });
});

describe("保护（验收 2 的路径部分、14）", () => {
  const body = toml(
    "demo",
    rule("approve", `event = "manual"`, `type = "script"\nrun = ["${NODE}", "{here}/rules/decide.mjs", "approve"]`),
    `[protect]\ndeny = ["experiments/**", "review/audit.md"]\nask = ["review/question.md"]`,
  );

  it("deny 拦下，ask 先问用户，.. 与软链接不能绕过", async () => {
    const s = setup(body, { "rules/decide.mjs": "console.log('ok')" });
    await registered(s);
    assert.match((await s.engine.toolCall("write", { path: "experiments/a/r.json" }, s.root))?.reason ?? "", /protect\.deny/);
    assert.match((await s.engine.toolCall("write", { path: "src/../experiments/x" }, s.root))?.reason ?? "", /protect\.deny/);
    write(s.root, "experiments/.keep", "");
    symlinkSync(join(s.root, "experiments"), join(s.root, "link"));
    assert.match((await s.engine.toolCall("edit", { path: "link/x.json" }, s.root))?.reason ?? "", /protect\.deny/);
    assert.match((await s.engine.toolCall("write", { path: join(s.root, "review/audit.md") }, "/"))?.reason ?? "", /protect\.deny/);
    s.host.answers.push("允许");
    assert.equal(await s.engine.toolCall("edit", { path: "review/question.md" }, s.root), undefined);
    assert.match(s.host.selects.at(-1) ?? "", /review\/question\.md/);
    // 同一次用户输入内不重复询问
    assert.equal(await s.engine.toolCall("edit", { path: "review/question.md" }, s.root), undefined);
    s.engine.beforeAgentStart(true);
    s.host.answers.push("拒绝");
    assert.ok(await s.engine.toolCall("edit", { path: "review/question.md" }, s.root));
  });

  it("无法询问时 ask 拦下", async () => {
    const s = setup(body, { "rules/decide.mjs": "" });
    await registered(s);
    s.host.ui = false;
    assert.match((await s.engine.toolCall("edit", { path: "review/question.md" }, s.root))?.reason ?? "", /无法询问/);
  });

  it("skill 中的 check/ 与注册记录拦下", async () => {
    const s = setup(body, { "rules/decide.mjs": "" });
    await registered(s);
    assert.match((await s.engine.toolCall("edit", { path: join(s.check, "check.toml") }, s.root))?.reason ?? "", /规则文件夹/);
    assert.match((await s.engine.toolCall("write", { path: s.store.registryPath }, s.root))?.reason ?? "", /注册记录/);
  });

  it("agent 直接运行只由用户执行的命令时被拦下（验收 14）", async () => {
    const s = setup(body, { "rules/decide.mjs": "" });
    await registered(s);
    const snap = s.engine.active.get("demo")?.snapshot as string;
    for (const cmd of [
      `node ${join(s.check, "rules/decide.mjs")} approve D1 批准`,
      `cd x && uv run python ${snap}/rules/decide.mjs approve D1`,
      `bash -c "node '${join(s.check, "rules", "decide.mjs")}' approve D1"`,
      `cd ${s.check} && node rules/decide.mjs approve D1`,
      `cd ${join(s.check, "rules")}; node ./decide.mjs approve D1`,
    ]) {
      assert.match((await s.engine.toolCall("bash", { command: cmd }, s.root))?.reason ?? "", /只能由用户运行：\/check demo approve/, cmd);
    }
    assert.equal(await s.engine.toolCall("bash", { command: "cat rules/decide.mjs" }, s.root), undefined);
  });

  it("agent 直接运行自动规则或审查任务的程序时被拦下，并说明何时自动运行；run 中的通用工具不拦", async () => {
    const s = setup(
      toml(
        "demo",
        rule("lint", `event = "tool_result"\nedit = ["src/**"]`, `type = "script"\nrun = ["${NODE}", "{here}/rules/lint.mjs", "{files}"]`) +
          rule("check", `event = "agent_settled"`, `type = "script"\nbackground = true\nrun = ["${NODE}", "{here}/rules/check.mjs"]`) +
          rule("tests", `event = "agent_settled"`, `type = "script"\nrun = ["${NODE}", "--test"]`) +
          rule("audit", `event = "manual"`, `type = "agent"\nprompt = ["${NODE}", "{here}/rules/audit.mjs"]\noutput = "review/audit.md"`),
        `[protect]\ndeny = ["review/audit.md"]`,
      ),
      { "rules/lint.mjs": "", "rules/check.mjs": "", "rules/audit.mjs": "" },
    );
    await registered(s);
    const reason = async (cmd: string) => (await s.engine.toolCall("bash", { command: cmd }, s.root))?.reason ?? "";
    assert.match(await reason(`node ${join(s.check, "rules/lint.mjs")} src/a.py`), /规则 demo\/lint 的程序，由 pi-check 自动运行：编辑 src\/\*\* 之后.*不用手动运行/);
    assert.match(await reason(`cd ${s.check} && node rules/check.mjs`), /demo\/check 的程序，由 pi-check 自动运行（后台）：agent 停下时/);
    assert.match(await reason(`node ${join(s.check, "rules/audit.mjs")}`), /独立审查 demo\/audit 的任务程序.*check_run/);
    // run 中不在规则文件夹里的通用命令：开发时照常使用
    assert.equal(await reason(`node --test`), "");
    assert.equal(await reason(`cat ${join(s.check, "rules/lint.mjs")}`), "");
  });
});

describe("tool_call 规则", () => {
  it("command 匹配后运行规则程序；不合格时不执行", async () => {
    const s = setup(
      toml(
        "git",
        rule(
          "no-force",
          `event = "tool_call"\ncommand = '\\bgit\\b.*\\bpush\\b.*\\s(--force|-f)(\\s|$)'\nunless = '--force-with-lease'`,
          `type = "script"\nrun = ["${NODE}", "-e", "console.log('不要强制推送：{command}'); process.exit(3)"]`,
        ),
      ),
    );
    await registered(s);
    const d = await s.engine.toolCall("bash", { command: "git status && git push --force" }, s.root);
    assert.match(d?.reason ?? "", /不要强制推送：git push --force/);
    assert.equal(await s.engine.toolCall("bash", { command: "git push --force-with-lease" }, s.root), undefined);
    assert.equal(await s.engine.toolCall("bash", { command: "git push" }, s.root), undefined);
  });

  it("edit 规则按路径拦下；规则程序出错时问用户，无法询问时拦下", async () => {
    const s = setup(
      toml(
        "paths",
        rule("lint-paths", `event = "tool_call"\nedit = ["**"]`, `type = "script"\nrun = ["${NODE}", "{here}/rules/lint.mjs", "{files}"]`) +
          rule("broken", `event = "tool_call"\nedit = ["x/**"]`, `type = "script"\nrun = ["${NODE}", "-e", "process.exit(1)"]`),
      ),
      { "rules/lint.mjs": LINT_JS },
    );
    await registered(s);
    assert.match((await s.engine.toolCall("write", { path: "src/final_bad.py" }, s.root))?.reason ?? "", /src\/final_bad\.py：去掉 BAD/);
    assert.equal(await s.engine.toolCall("write", { path: "src/good.py" }, s.root), undefined);
    s.host.answers.push("放行");
    assert.equal(await s.engine.toolCall("write", { path: "x/a" }, s.root), undefined);
    assert.match(s.host.selects.at(-1) ?? "", /自己出错/);
    s.host.ui = false;
    assert.match((await s.engine.toolCall("write", { path: "x/a" }, s.root))?.reason ?? "", /无法询问用户，已拦下/);
  });
});

describe("tool_result 按轮合并（验收 7）", () => {
  it("一轮写 20 个文件，规则只运行一次；用脚本生成的文件在停下时被补查", async () => {
    const counter = `import { appendFileSync } from "node:fs"; appendFileSync(process.env.COUNT_FILE, "x");\n${LINT_JS}`;
    const s = setup(toml("demo", lint(`event = "tool_result"\nedit = ["src/**"]`)), { "rules/lint.mjs": counter });
    const countFile = join(s.root, "..", `${s.root.split("/").pop()}.count`);
    process.env.COUNT_FILE = countFile;
    writeFileSync(countFile, "");
    await registered(s);
    for (let i = 0; i < 20; i++) {
      write(s.root, `src/f${i}.py`, "ok");
      s.engine.toolResult("write", { path: `src/f${i}.py` }, false, s.root);
    }
    s.engine.toolResult("write", { path: "README.md" }, false, s.root);
    assert.equal(await s.engine.turnEnd(), undefined);
    assert.equal(readFileSync(countFile, "utf8").length, 1);
    // 脚本生成的文件
    write(s.root, "src/gen.py", "BAD");
    const out = await s.engine.beforeSettle();
    assert.equal(out.continue, true);
    assert.match(out.message ?? "", /src\/gen\.py：去掉 BAD/);
    assert.equal(readFileSync(countFile, "utf8").length, 2);
    // 已检查过的文件不再补查
    await s.engine.beforeSettle();
    assert.equal(readFileSync(countFile, "utf8").length, 2);
  });
});

describe("agent_settled（验收 8）", () => {
  const checkRule = rule("check", `event = "agent_settled"\nchanged = ["src/**"]`, `type = "script"\nrun = ["${NODE}", "{here}/rules/lint.mjs", "{files}"]`);

  it("不合格时只要求继续一次，仍不合格就告诉用户；内容没变就不运行", async () => {
    const s = setup(toml("demo", checkRule), { "rules/lint.mjs": LINT_JS });
    await registered(s);
    write(s.root, "src/a.py", "BAD");
    const first = await s.engine.beforeSettle();
    assert.equal(first.continue, true);
    const second = await s.engine.beforeSettle();
    assert.equal(second.continue, false);
    assert.ok(s.host.entries.some((e) => /仍不合格/.test(e.title)));
    // 用户再次输入后，又能要求继续一次
    s.engine.beforeAgentStart(true);
    assert.equal((await s.engine.beforeSettle()).continue, true);
    // 修好后通过；之后内容没变就不运行
    write(s.root, "src/a.py", "ok");
    assert.equal((await s.engine.beforeSettle()).continue, false);
    const before = s.engine.recent.length;
    await s.engine.beforeSettle();
    assert.equal(s.engine.recent.length, before);
    assert.ok(s.host.events.some((e) => e.event === "pi-check:settled"));
  });

  it("规则程序出错或超时，不要求 agent 改代码（验收 13）", async () => {
    const s = setup(
      toml("demo", rule("check", `event = "agent_settled"`, `type = "script"\nrun = ["${NODE}", "-e", "setTimeout(()=>{}, 9000)"]\ntimeout = 0.3`)),
    );
    await registered(s);
    const out = await s.engine.beforeSettle();
    assert.equal(out.continue, false);
    assert.equal(out.message, undefined);
    assert.ok(s.host.entries.some((e) => /自己出错/.test(e.title) && /没有要求 agent 修改/.test(e.body)));
  });

  it("后台规则：等全部后台任务结束后合成一条消息，只唤醒一次", async () => {
    const slow = (id: string, ms: number) =>
      rule(id, `event = "agent_settled"`, `type = "script"\nrun = ["${NODE}", "-e", "setTimeout(()=>{console.log('${id} 不合格');process.exit(3)}, ${ms})"]\nbackground = true`);
    const s = setup(toml("demo", slow("fast", 50) + slow("slow", 300)));
    await registered(s);
    await s.engine.beforeSettle();
    await until(() => s.host.toAgent.length > 0);
    await sleep(100);
    assert.equal(s.host.toAgent.length, 1, "两条规则的结果合成一条");
    const msg = s.host.toAgent[0];
    assert.equal(msg?.wake, true);
    assert.match(msg?.text ?? "", /唯一的一轮[\s\S]*fast 不合格[\s\S]*slow 不合格/);
    // 这一轮之后再停下：仍有问题也只告诉用户，不再唤醒
    await s.engine.beforeSettle();
    await until(() => s.host.toAgent.length > 1);
    assert.equal(s.host.toAgent.filter((m) => m.wake).length, 1);
    assert.ok(s.host.entries.some((e) => /本轮已让 agent 多做过一轮/.test(e.title)));
    // 用户再输入后，又有一轮
    s.engine.beforeAgentStart(true);
    await s.engine.beforeSettle();
    await until(() => s.host.toAgent.length > 2);
    assert.equal(s.host.toAgent.at(-1)?.wake, true);
  });

  it("停下时的前台问题与后台结果合在同一轮；后台还在运行时先停下", async () => {
    const s = setup(
      toml(
        "demo",
        checkRule +
          rule("bg", `event = "agent_settled"`, `type = "script"\nrun = ["${NODE}", "-e", "setTimeout(()=>{console.log('后台不合格');process.exit(3)}, 150)"]\nbackground = true`),
      ),
      { "rules/lint.mjs": LINT_JS },
    );
    await registered(s);
    write(s.root, "src/a.py", "BAD");
    const out = await s.engine.beforeSettle();
    assert.equal(out.continue, false, "后台任务没结束，不急着要求继续");
    await until(() => s.host.toAgent.length > 0);
    const text = s.host.toAgent[0]?.text ?? "";
    assert.equal(s.host.toAgent[0]?.wake, true);
    assert.match(text, /规则 demo\/check 不合格[\s\S]*后台不合格/);
  });

  it("pi -p 停下之前等后台任务完成（验收 12）", async () => {
    const s = setup(
      toml("demo", rule("slow", `event = "agent_settled"`, `type = "script"\nrun = ["${NODE}", "-e", "setTimeout(()=>process.exit(0), 200)"]\nbackground = true`)),
    );
    s.host.modeName = "print";
    await registered(s);
    await s.engine.beforeSettle();
    assert.equal(s.engine.running.length, 0);
  });
});

describe("session_start / session_compact", () => {
  it("输出放进上下文，不判断；每条最多 2000 字", async () => {
    const s = setup(
      toml(
        "demo",
        rule("brief", `event = "session_start"`, `type = "script"\nrun = ["${NODE}", "-e", "console.log('实验组 A、B')"]`) +
          rule("long", `event = "session_compact"`, `type = "script"\nrun = ["${NODE}", "-e", "console.log('长'.repeat(5000))"]`),
      ),
    );
    await registered(s);
    const e2 = new Engine(s.host, s.store);
    await e2.start(s.root, "startup");
    assert.match(e2.beforeAgentStart(true) ?? "", /实验组 A、B/);
    assert.equal(e2.beforeAgentStart(true), undefined);
    await e2.compacted();
    const ctx = e2.beforeAgentStart(false) ?? "";
    assert.ok(Array.from(ctx).length <= 2000);
  });
});

describe("manual 与停止", () => {
  it("/check <name> <id> [参数] 运行 manual 规则，结果只告诉用户", async () => {
    const s = setup(toml("demo", rule("approve", `event = "manual"`, `type = "script"\nrun = ["${NODE}", "-e", "console.log(process.argv.slice(1).join('|'))", "approve"]`)));
    await registered(s);
    await s.engine.command(`demo approve D1 批准 "写 明 理由"`);
    await until(() => s.host.entries.some((e) => /\/check demo approve/.test(e.title)));
    const entry = s.host.entries.find((e) => /\/check demo approve/.test(e.title));
    assert.equal(entry?.body, "approve|D1|批准|写 明 理由");
    assert.equal(s.host.toAgent.length, 0);
  });

  it("/check stop 停止后台任务；退出 pi 后没有残留进程，下次开始时说明（验收 12）", async () => {
    const s = setup(toml("demo", rule("long", `event = "manual"`, `type = "script"\nrun = ["${NODE}", "-e", "setInterval(()=>{}, 1000)"]\ntimeout = 60`)));
    await registered(s);
    await s.engine.command("demo long");
    await until(() => s.engine.running.length === 1);
    await s.engine.command("stop demo long");
    await until(() => s.engine.running.length === 0);
    await s.engine.command("demo long");
    await until(() => s.engine.running.length === 1);
    s.engine.shutdown();
    await until(() => s.engine.running.length === 0);
    const e2 = new Engine(s.host, s.store);
    s.host.entries.length = 0;
    await e2.start(s.root, "startup");
    assert.ok(s.host.entries.some((e) => /没有完成/.test(e.title) && /demo\/long/.test(e.body)));
  });

  it("保留字不能用作规则集名字", async () => {
    const s = setup(toml("confirm", rule("a", `event = "manual"`, `type = "script"\nrun = ["x"]`)));
    await s.engine.start(s.root, "startup");
    assert.match(await s.engine.register(s.check, s.root), /字段有误/);
  });
});

describe("子 agent", () => {
  it("只执行保护、tool_call 与 tool_result", async () => {
    const s = setup(
      toml(
        "demo",
        lint(`event = "tool_result"\nedit = ["src/**"]`) +
          rule("check", `event = "agent_settled"`, `type = "script"\nrun = ["${NODE}", "-e", "process.exit(3)"]`),
        `[protect]\ndeny = ["out/**"]`,
      ),
      { "rules/lint.mjs": LINT_JS },
    );
    await registered(s);
    const child = new Engine(s.host, new Store(s.agentDir), true);
    await child.start(s.root, "startup");
    assert.ok(await child.toolCall("write", { path: "out/x" }, s.root));
    write(s.root, "src/bad.py", "x");
    child.toolResult("write", { path: "src/bad.py" }, false, s.root);
    assert.match((await child.turnEnd()) ?? "", /去掉 BAD/);
    assert.deepEqual(await child.beforeSettle(), { continue: false });
    assert.match(await child.agentRunReview("demo", "x"), /子 agent/);
  });
});
