/** /check 面板：TUI 中是可交互的列表，其他界面是纯文本。 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { KeybindingsManager, TUI_KEYBINDINGS } from "@earendil-works/pi-tui";
import { OverviewComponent } from "../extensions/confirm-view.ts";
import type { ConfirmView } from "../src/confirm.ts";
import type { OverviewChoice, RequestChoice } from "../src/engine.ts";
import { NODE, registered, rule, setup, toml, until } from "./helpers.ts";

const DECIDE = `console.log("决定：" + process.argv.slice(2).join("|"))`;
const body = toml(
  "research",
  `\n# 用途：批准或否决一项决定\n[[rule]]\nid = "approve"\n[rule.when]\nevent = "manual"\n[rule.do]\ntype = "script"\nrun = ["${NODE}", "{here}/rules/decide.mjs"]\n` +
    rule("slow", `event = "manual"`, `type = "script"\nrun = ["${NODE}", "-e", "setTimeout(() => {}, 30000)"]`),
  `[protect]\ndeny = ["experiments/**"]`,
);

async function ready() {
  const s = setup(body, { "rules/decide.mjs": DECIDE });
  await registered(s);
  return s;
}

describe("/check 面板", () => {
  it("列出待决定的请求、规则集与最近结果；Enter 处理请求后回到面板，Esc 关闭", async () => {
    const s = await ready();
    await s.engine.requestRun("research", "approve", ["D1", "批准"], "建议批准");
    const views: ConfirmView[] = [];
    const choices: OverviewChoice[] = [{ index: 0, key: "enter" }, { action: "close" }];
    s.host.showOverview = async (view) => {
      views.push(view);
      return choices.shift() ?? { action: "close" };
    };
    const picks: RequestChoice[] = [{ action: "run", index: 0 }];
    s.host.showRequests = async () => picks.shift() ?? { action: "later" };
    await s.engine.command("");
    assert.equal(views.length, 2, "处理完请求后回到面板");
    const first = views[0] as ConfirmView;
    assert.match(first.overview, /待你决定 1/);
    assert.equal(first.sections[0]?.label, "1 个请求");
    assert.equal(first.sections[0]?.group, "待你决定");
    assert.deepEqual(first.badges?.[0], { text: "⚠ 1 待你决定", tone: "warning" });
    assert.deepEqual(first.sections[0]?.actions?.map((a) => a.key), ["enter"]);
    const rs = first.sections.find((x) => x.label === "research");
    assert.deepEqual(rs?.status, { icon: "✓", text: "已生效", tone: "success" });
    assert.match(rs?.summary ?? "", /^2 条规则 · 1 处保护$/);
    assert.match(rs?.body ?? "", /approve　手动　批准或否决一项决定[\s\S]*不能编辑：experiments\/\*\*/);
    await until(() => s.host.toAgent.some((m) => /用户批准并运行了/.test(m.text)));
    assert.ok(!s.host.entries.some((e) => /■ research/.test(e.body)), "TUI 中不再写纯文本概览");
  });

  it("后台任务可以在面板中停止；面板打开时收到任务结束后的新内容", async () => {
    const s = await ready();
    await s.engine.command("research slow");
    const views: ConfirmView[] = [];
    let live: ConfirmView | undefined;
    s.host.showOverview = async (view, subscribe) => {
      views.push(view);
      if (views.length === 1) {
        const i = view.sections.findIndex((x) => x.group === "运行中");
        assert.deepEqual(view.sections[i]?.actions?.map((a) => a.key), ["s"]);
        return { index: i, key: "s" };
      }
      // 第二次打开：订阅更新，等任务结束的内容送到
      const off = subscribe((v) => (live = v));
      await until(() => !!live?.sections.some((x) => x.group === "最近结果" && x.label === "research/slow"));
      off();
      return { action: "close" };
    };
    await s.engine.command("");
    assert.equal(s.engine.running.length, 0);
    assert.ok(!live?.sections.some((x) => x.group === "运行中"));
  });

  it("用户级规则集只列一次，写明在哪些项目中生效；项目分组只列项目自己的规则集", async () => {
    const s = await ready();
    const { write: w } = await import("./helpers.ts");
    const { tempDir } = await import("./helpers.ts");
    const skill = tempDir("uskill");
    w(skill, "check/check.toml", toml("logging", rule("lint", `event = "tool_result"\nedit = ["**/*.py"]`, `type = "script"\nrun = ["${NODE}", "-e", "0"]`)));
    s.host.answers.push("确认生效");
    await s.engine.command(`global add ${skill}/check`);
    const views: ConfirmView[] = [];
    s.host.showOverview = async (view) => (views.push(view), { action: "close" });
    await s.engine.command("");
    const v = views[0] as ConfirmView;
    const logging = v.sections.filter((x) => x.label === "logging");
    assert.equal(logging.length, 1);
    assert.equal(logging[0]?.group, "用户级 · 所有项目");
    assert.match(logging[0]?.body ?? "", /本会话中生效于：\n  • 本机 /);
    const research = v.sections.find((x) => x.label === "research");
    assert.match(research?.group ?? "", /^本机 · /);
    assert.equal(research?.when, "项目");
  });

  it("没有 TUI 面板时退回纯文本记录", async () => {
    const s = await ready();
    await s.engine.command("");
    assert.match(s.host.entries.at(-1)?.body ?? "", /■ research：已生效/);
  });
});

describe("OverviewComponent", () => {
  const plainTheme = { fg: (_c: string, t: string) => t, bg: (_c: string, t: string) => t, bold: (t: string) => t } as never;
  const view: ConfirmView = {
    name: "check",
    source: "/p",
    overview: "待你决定 1",
    sections: [
      { label: "待你决定 1", when: "请求", summary: "x", body: "b", actions: [{ key: "enter", label: "Enter 处理" }] },
      { label: "research", when: "本机", summary: "已生效", body: "规则……" },
    ],
  };
  function component() {
    let result: OverviewChoice | undefined;
    const tui = { terminal: { rows: 24, columns: 80 }, requestRender() {} } as never;
    const c = new OverviewComponent(view, tui, plainTheme, new KeybindingsManager(TUI_KEYBINDINGS), (r) => (result = r));
    return { c, result: () => result };
  }

  it("底部只显示选中项能做的操作；没有操作的按键无效", () => {
    const { c, result } = component();
    assert.match(c.render(80).join("\n"), /Enter 处理  │  ↑↓ 选择  PgUp\/PgDn 滚动  │  Esc 关闭/);
    c.handleInput("\u001b[B");
    assert.doesNotMatch(c.render(80).join("\n"), /Enter 处理/);
    c.handleInput("\r");
    assert.equal(result(), undefined);
    c.handleInput("\u001b[A");
    c.handleInput("\r");
    assert.deepEqual(result(), { index: 0, key: "enter" });
  });

  it("内容更新后仍选中同一项；Esc 关闭", () => {
    const { c, result } = component();
    c.handleInput("\u001b[B");
    c.update({ ...view, sections: [view.sections[1] as ConfirmView["sections"][number]] });
    assert.match(c.render(80).join("\n"), /› research/);
    c.handleInput("\u001b");
    assert.deepEqual(result(), { action: "close" });
  });
});
