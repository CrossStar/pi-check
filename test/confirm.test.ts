import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { KeybindingsManager, TUI_KEYBINDINGS, visibleWidth } from "@earendil-works/pi-tui";
import { panelHeight } from "../extensions/panel-view.ts";
import { ConfirmComponent } from "../extensions/confirm-view.ts";
import { buildConfirmView, confirmText, ruleSummary } from "../src/confirm.ts";
import type { Rule, RuleSet } from "../src/types.ts";

function rule(id: string, note: string, event: Rule["when"]["event"] = "manual"): Rule {
  return { id, when: { event } as Rule["when"], do: { type: "script", run: ["x"], timeoutMs: 10_000, background: false }, note };
}

const longNote = (id: string) => `── 1 ${id}：一句话概括 ─────────────\n\n用途：${"很长的说明。".repeat(30)}\n${Array.from({ length: 40 }, (_, i) => `  - 第 ${i} 条`).join("\n")}`;

const rs: RuleSet = {
  name: "demo",
  copyToProject: true,
  requiresGit: false,
  protect: { deny: ["experiments/**"], ask: ["question.md"] },
  rules: Array.from({ length: 12 }, (_, i) => rule(`rule-${i}`, longNote(`rule-${i}`), i % 2 ? "agent_settled" : "manual")),
  here: "/x",
};

const plainTheme = { fg: (_c: string, t: string) => t, bg: (_c: string, t: string) => t, bold: (t: string) => t } as never;

function component(rows: number, view = buildConfirmView(rs, "/skill/check", {})) {
  let result: boolean | undefined;
  const tui = { terminal: { rows, columns: 80 }, requestRender() {} } as never;
  const c = new ConfirmComponent(view, tui, plainTheme, new KeybindingsManager(TUI_KEYBINDINGS), (r) => {
    result = r;
  });
  return { c, result: () => result };
}

describe("buildConfirmView", () => {
  it("每条规则一行概括；改动和替换排在最前并标出", () => {
    const view = buildConfirmView(rs, "/s", { changedFiles: ["rules/a.py"], replacing: "/old" });
    assert.deepEqual(view.sections.slice(0, 3).map((s) => s.label), ["替换", "改动", "保护"]);
    assert.ok(view.sections[0]?.attention && view.sections[1]?.attention);
    assert.equal(view.sections[3]?.summary, "一句话概括");
    assert.match(view.overview, /12 条规则 · 2 处保护 · 复制到 checks\/demo\//);
  });

  it("概括去掉装饰线、编号、id 与用途标签；没有注释时用命令", () => {
    assert.equal(ruleSummary(rule("lint", "── 2 lint：单个文件合规 ────")), "单个文件合规");
    assert.equal(ruleSummary(rule("lint", "用途：防止重复")), "防止重复");
    assert.equal(ruleSummary(rule("lint", "时机：每次")), "时机：每次");
    assert.equal(ruleSummary(rule("lint", "")), "x");
  });

  it("纯文本版本包含全部规则的全文", () => {
    const text = confirmText(buildConfirmView(rs, "/s", {}));
    for (const r of rs.rules) assert.ok(text.includes(`【${r.id}】`));
    assert.ok(text.includes("第 39 条"));
  });
});

describe("ConfirmComponent", () => {
  it("内容再长，高度也不超过终端；每行不超过宽度", () => {
    for (const rows of [10, 24, 50]) {
      const { c } = component(rows);
      const lines = c.render(80);
      assert.ok(lines.length <= panelHeight(rows) && lines.length <= Math.max(rows - 4, 16), `rows=${rows} 渲染了 ${lines.length} 行`);
      assert.ok(lines.every((l) => visibleWidth(l) <= 80));
    }
  });

  it("上下键选择规则，列表随之滚动；PgDn 滚动说明", () => {
    const { c } = component(24);
    const first = c.render(80).join("\n");
    assert.ok(first.includes("› rule-0"));
    for (let i = 0; i < 10; i++) c.handleInput("\u001b[B");
    const after = c.render(80).join("\n");
    assert.ok(after.includes("› rule-10"), after);
    assert.ok(!after.includes("  rule-0 "));
    assert.ok(!after.includes("第 30 条"));
    for (let i = 0; i < 30; i++) c.handleInput("\u001b[6~");
    const end = c.render(80).join("\n");
    assert.ok(end.includes("第 39 条"), end);
  });

  it("y、Enter 确认；n、Esc、Tab 后 Enter 拒绝", () => {
    const cases: [string[], boolean][] = [
      [["y"], true],
      [["\r"], true],
      [["n"], false],
      [["\u001b"], false],
      [["\t", "\r"], false],
    ];
    for (const [keys, want] of cases) {
      const { c, result } = component(24);
      for (const k of keys) c.handleInput(k);
      assert.equal(result(), want, JSON.stringify(keys));
    }
  });

  it("有改动时先停在改动那一项", () => {
    const { c } = component(24, buildConfirmView(rs, "/s", { changedFiles: ["rules/a.py"] }));
    assert.ok(c.render(80).join("\n").includes("› 改动"));
  });
});
