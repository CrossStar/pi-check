/** 在虚拟终端中渲染确认界面，检查高度、宽度与滚动。用法：node test/e2e/render-confirm.ts <行> <列> [按键,...] */
import { KeybindingsManager, TUI_KEYBINDINGS, stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { loadRuleSet } from "../../src/config.ts";
import { buildConfirmView } from "../../src/confirm.ts";
import { ConfirmComponent } from "../../extensions/confirm-view.ts";
// 只用到 fg/bg/bold：用一个只加标记的主题，便于看清高亮
const theme = { fg: (_c: string, t: string) => t, bg: (_c: string, t: string) => `\u001b[7m${t}\u001b[27m`, bold: (t: string) => t } as any;
const rs = loadRuleSet("/home/sydney/.pi/agent/skills/research-experiment-code/check");
const view = buildConfirmView(rs, "/home/sydney/.pi/agent/skills/research-experiment-code/check", {});
const rows = Number(process.argv[2] ?? 30), width = Number(process.argv[3] ?? 100);
let result: unknown;
const tui = { terminal: { rows, columns: width }, requestRender() {} } as any;
const c = new ConfirmComponent(view, tui, theme, new KeybindingsManager(TUI_KEYBINDINGS), (r) => (result = r));
const show = (label: string) => { const ls = c.render(width); console.log(`===== ${label} (${ls.length} 行, 最宽 ${Math.max(...ls.map(visibleWidth))})`); for (const l of ls) console.log("|" + stripTerminalSequences(l)); };
show("初始");
for (const k of (process.argv[4] ?? "").split(",").filter(Boolean)) { c.handleInput(k === "down" ? "\u001b[B" : k === "pgdn" ? "\u001b[6~" : k === "tab" ? "\t" : k === "enter" ? "\r" : k); }
if (process.argv[4]) show(`按键 ${process.argv[4]}`);
console.log("result =", result);
