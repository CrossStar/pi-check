/** check_request：agent 请求用户运行只由用户执行的规则；用户用 /check requests 处理。 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { KeybindingsManager, TUI_KEYBINDINGS, visibleWidth } from "@earendil-works/pi-tui";
import { RequestsComponent } from "../extensions/confirm-view.ts";
import { buildRequestsView } from "../src/confirm.ts";
import { Engine, type RequestChoice } from "../src/engine.ts";
import { Store } from "../src/store.ts";
import { NODE, registered, rule, setup, toml, until } from "./helpers.ts";

/** decide.mjs：打印参数；参数里有「否决」时以 3 退出 */
const DECIDE = `const a = process.argv.slice(2); console.log("决定：" + a.join("|")); process.exit(a.includes("否决") ? 3 : 0);`;

const body = toml(
  "research",
  `\n# 用途：批准或否决一项决定\n[[rule]]\nid = "approve"\n[rule.when]\nevent = "manual"\n[rule.do]\ntype = "script"\nrun = ["${NODE}", "{here}/rules/decide.mjs"]\n` +
    rule("audit", `event = "manual"`, `type = "agent"\nprompt = "task.md"\noutput = "review/audit.md"`) +
    rule("lint", `event = "tool_result"\nedit = ["src/**"]`, `type = "script"\nrun = ["${NODE}", "-e", "0"]`),
  `[protect]\ndeny = ["review/audit.md"]`,
);

async function ready() {
  const s = setup(body, { "rules/decide.mjs": DECIDE });
  await registered(s);
  return s;
}

/** 让 /check requests 的界面按顺序给出这些决定 */
function scripted(s: Awaited<ReturnType<typeof ready>>, choices: RequestChoice[]) {
  const seen: string[][] = [];
  s.host.showRequests = async (view) => {
    seen.push(view.sections.map((x) => x.body));
    return choices.shift() ?? { action: "later" };
  };
  return seen;
}

describe("check_request：校验", () => {
  it("不存在、非 manual、非只由用户运行（审查）的规则被拒绝并说明原因", async () => {
    const s = await ready();
    assert.match(await s.engine.requestRun("nope", "approve", [], "x"), /已拒绝：没有已生效的规则集 nope/);
    assert.match(await s.engine.requestRun("research", "nope", [], "x"), /已拒绝：规则集 research 中没有规则 nope/);
    assert.match(await s.engine.requestRun("research", "lint", [], "x"), /已拒绝：.*tool_result，不是 manual/);
    assert.match(await s.engine.requestRun("research", "audit", [], "x"), /已拒绝：.*独立审查.*check_run/);
    assert.match(await s.engine.requestRun("research", "approve", [], "  "), /已拒绝：reason 不能为空/);
    assert.equal(s.engine.pendingRequests().length, 0);
  });

  it("提交后立即返回，不弹出对话框；状态栏与通知", async () => {
    const s = await ready();
    const selects = s.host.selects.length;
    const out = await s.engine.requestRun("research", "approve", ["D1", "批准"], "实验组 A 已完成，建议批准");
    assert.match(out, /^已提交，等用户决定：\/check research approve D1 批准/);
    assert.equal(s.host.selects.length, selects, "没有弹出对话框");
    assert.match(s.host.status ?? "", /待你决定 1/);
    assert.ok(s.host.notes.some((n) => /实验组 A 已完成/.test(n.text) && /\/check research approve D1 批准/.test(n.text)));
  });
});

describe("check_request：去重与持久化", () => {
  it("相同的 name、id、args 不重复登记，返回已在等待并更新理由；args 不同则另登记", async () => {
    const s = await ready();
    await s.engine.requestRun("research", "approve", ["D1", "批准"], "理由一");
    assert.match(await s.engine.requestRun("research", "approve", ["D1", "批准"], "理由二"), /^已在等待/);
    let list = s.engine.pendingRequests();
    assert.equal(list.length, 1);
    assert.equal(list[0]?.req.reason, "理由二");
    await s.engine.requestRun("research", "approve", ["D2", "批准"], "另一项");
    list = s.engine.pendingRequests();
    assert.equal(list.length, 2);
    assert.match(s.host.status ?? "", /待你决定 2/);
  });

  it("按 worktreeKey 保存在存储目录中，重启后仍在；/check 列表显示数量", async () => {
    const s = await ready();
    await s.engine.requestRun("research", "approve", ["D1"], "理由");
    s.engine.shutdown();
    const e2 = new Engine(s.host, new Store(s.agentDir));
    await e2.start(s.root, "startup");
    assert.equal(e2.pendingRequests().length, 1);
    assert.equal(e2.pendingRequests()[0]?.req.worktreeKey, e2.project?.worktreeKey);
    assert.match(s.host.status ?? "", /待你决定 1/);
    await e2.command("");
    assert.match(s.host.entries.at(-1)?.body ?? "", /待你决定的请求：1 个，处理：\/check requests/);
  });
});

describe("check_request：用户处理后回告 agent", () => {
  it("运行（y）：走 /check <name> <id> 的路径，结果送给 agent；空闲时唤醒", async () => {
    const s = await ready();
    await s.engine.requestRun("research", "approve", ["D1", "批准"], "建议批准");
    const seen = scripted(s, [{ action: "run", index: 0 }]);
    s.host.idle = true;
    await s.engine.command("requests");
    assert.match(seen[0]?.[0] ?? "", /理由：建议批准[\s\S]*完整命令：\/check research approve D1 批准[\s\S]*批准或否决一项决定/);
    await until(() => s.host.toAgent.some((m) => /用户批准并运行了/.test(m.text)));
    const msg = s.host.toAgent.find((m) => /用户批准并运行了/.test(m.text));
    assert.match(msg?.text ?? "", /你请求的 \/check research approve D1 批准（理由：建议批准）/);
    assert.match(msg?.text ?? "", /合格（退出码 0）[\s\S]*决定：D1\|批准/);
    assert.equal(msg?.wake, true);
    // 用户也看到了结果（与 /check 直接运行相同）
    assert.ok(s.host.entries.some((e) => /\/check research approve：完成/.test(e.title)));
    assert.equal(s.engine.pendingRequests().length, 0);
    assert.doesNotMatch(s.host.status ?? "", /待你决定/);
  });

  it("编辑参数（e）后运行：消息写明用户改了参数；agent 工作时不唤醒", async () => {
    const s = await ready();
    await s.engine.requestRun("research", "approve", ["D1", "批准"], "建议批准");
    scripted(s, [{ action: "edit", index: 0, args: `D1 否决 "数据 不足"` }]);
    s.host.idle = false;
    await s.engine.command("requests");
    await until(() => s.host.toAgent.some((m) => /改为/.test(m.text)));
    const msg = s.host.toAgent.find((m) => /改为/.test(m.text));
    assert.match(msg?.text ?? "", /用户把参数改为 \/check research approve D1 否决 "数据 不足" 后运行/);
    assert.match(msg?.text ?? "", /不合格（退出码 3）[\s\S]*决定：D1\|否决\|数据 不足/);
    assert.equal(msg?.wake, false);
  });

  it("拒绝（n）：理由送给 agent，可以留空；Esc 留到以后", async () => {
    const s = await ready();
    await s.engine.requestRun("research", "approve", ["D1"], "一");
    await s.engine.requestRun("research", "approve", ["D2"], "二");
    await s.engine.requestRun("research", "approve", ["D3"], "三");
    const inputs = ["先补实验 B", ""];
    s.host.input = async () => inputs.shift();
    scripted(s, [{ action: "reject", index: 0 }, { action: "reject", index: 0 }, { action: "later" }]);
    await s.engine.command("requests");
    const rejects = s.host.toAgent.filter((m) => /用户拒绝了/.test(m.text));
    assert.equal(rejects.length, 2);
    assert.match(rejects[0]?.text ?? "", /D1.*用户拒绝了，没有运行。\n用户的理由：先补实验 B/s);
    assert.match(rejects[1]?.text ?? "", /D2.*用户没有写理由/s);
    assert.deepEqual(s.engine.pendingRequests().map((p) => p.req.args), [["D3"]]);
  });

  it("没有 TUI 时退回 select 与 input；没有界面时只列出", async () => {
    const s = await ready();
    await s.engine.requestRun("research", "approve", ["D1", "批准"], "建议批准");
    // RPC 等：showRequests 返回 null，用 select 选请求与动作，input 改参数（预填建议）
    s.host.showRequests = async () => null;
    const prefills: (string | undefined)[] = [];
    s.host.input = async (_t, prefill) => (prefills.push(prefill), "D1 否决");
    s.host.answers.push(undefined as never);
    s.host.answers.length = 0;
    s.host.select = async (title, options) => {
      s.host.selects.push(title);
      return title.includes("怎么处理") ? "修改参数后运行" : options[0];
    };
    await s.engine.command("requests");
    assert.deepEqual(prefills, ["D1 批准"]);
    await until(() => s.host.toAgent.some((m) => /改为 \/check research approve D1 否决/.test(m.text)));

    // print/json：只列出
    await s.engine.requestRun("research", "approve", ["D9"], "列出我");
    s.host.ui = false;
    const before = s.host.toAgent.length;
    await s.engine.command("requests");
    assert.match(s.host.entries.at(-1)?.body ?? "", /待你决定的请求（1 个）[\s\S]*\/check research approve D9[\s\S]*理由：列出我/);
    assert.equal(s.host.toAgent.length, before);
    assert.equal(s.engine.pendingRequests().length, 1);
  });

  it("agent 无论用什么方式都触发不了运行：命令被拦下，check_request 只登记", async () => {
    const s = await ready();
    const snap = s.engine.active.get("research")?.snapshot as string;
    assert.match((await s.engine.toolCall("bash", { command: `node ${snap}/rules/decide.mjs D1 批准` }, s.root))?.reason ?? "", /只能由用户运行/);
    await s.engine.requestRun("research", "approve", ["D1"], "x");
    assert.equal(s.engine.recent.filter((r) => r.key === "research/approve").length, 0);
  });
});

describe("RequestsComponent", () => {
  const items = [
    { name: "research", ruleId: "approve", args: ["D1", "批准"], reason: "建议批准", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), where: "/p", remote: false },
    { name: "research", ruleId: "approve", args: ["D2"], reason: "第二个", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), where: "moon:/p", remote: true },
  ];
  const plainTheme = { fg: (_c: string, t: string) => t, bg: (_c: string, t: string) => t, bold: (t: string) => t } as never;
  function component() {
    let result: RequestChoice | undefined;
    const tui = { terminal: { rows: 24, columns: 80 }, requestRender() {} } as never;
    const c = new RequestsComponent(buildRequestsView(items), ["D1 批准", "D2"], tui, plainTheme, new KeybindingsManager(TUI_KEYBINDINGS), (r) => (result = r));
    return { c, result: () => result };
  }

  it("上方列表、下方详情；y、n、Esc", () => {
    const { c, result } = component();
    const text = c.render(80).join("\n");
    assert.match(text, /待你决定的请求/);
    assert.match(text, /› research approve/);
    assert.match(text, /完整命令：\/check research approve D1 批准/);
    assert.ok(c.render(80).every((l) => visibleWidth(l) <= 80));
    c.handleInput("\u001b[B");
    c.handleInput("y");
    assert.deepEqual(result(), { action: "run", index: 1 });
    for (const [key, want] of [["n", { action: "reject", index: 0 }], ["\u001b", { action: "later" }]] as const) {
      const x = component();
      x.c.handleInput(key);
      assert.deepEqual(x.result(), want);
    }
  });

  it("e 打开预填建议的输入框，编辑后 Enter 运行；Esc 回到列表", () => {
    const { c, result } = component();
    c.handleInput("e");
    assert.match(c.render(80).join("\n"), /参数（\/check research approve <参数>）[\s\S]*D1 批准/);
    c.handleInput("\u001b");
    assert.equal(result(), undefined);
    assert.doesNotMatch(c.render(80).join("\n"), /<参数>/);
    c.handleInput("e");
    for (let i = 0; i < 2; i++) c.handleInput("\u007f");
    for (const ch of "否决") c.handleInput(ch);
    c.handleInput("\r");
    assert.deepEqual(result(), { action: "edit", index: 0, args: "D1 否决" });
  });
});
