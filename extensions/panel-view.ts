/**
 * 面板的绘制工具（纯函数，便于测试）。三个界面——/check 面板、确认规则集、待你决定的请求——共用同一个框架：
 *
 *   check · 标题                                   右侧摘要
 *   ─────────────────────────────────────────────────────────
 *   列表（带表头；状态用图标 + 中文 + 颜色）
 *   ─────────────────────────────────────────────────────────
 *   选中项的说明（可滚动）
 *   ─────────────────────────────────────────────────────────
 *   ↑↓ 选择  PgUp/PgDn 滚动  │  这一项能做的事  │  Esc 关闭
 *
 * 设计要点：一眼看清在哪个界面、有没有要处理的事；底部只列出当前可用的按键，按用途分组，键名高亮、说明淡色。
 */

import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

export interface PanelTheme {
  fg(color: string, text: string): string;
  bold(text: string): string;
  bg?(color: string, text: string): string;
}

export type KeyHint = readonly [key: string, label: string];

/** 按显示宽度（中文占 2 列）补齐或截断。 */
export function cell(text: string, width: number): string {
  if (width <= 0) return "";
  if (visibleWidth(text) <= width) return text + " ".repeat(width - visibleWidth(text));
  const t = truncateToWidth(text, width, "…");
  return t + " ".repeat(Math.max(0, width - visibleWidth(t)));
}

/** 标题栏：左侧「check · 标题」，右侧摘要，撑满宽度。 */
export function titleBar(theme: PanelTheme, title: string, right: string, width: number): string {
  const left = `${theme.bold(theme.fg("accent", "check"))} ${theme.fg("dim", "·")} ${theme.bold(title)}`;
  const gap = width - visibleWidth(left) - visibleWidth(right);
  return gap >= 2 ? `${left}${" ".repeat(gap)}${right}` : truncateToWidth(`${left}  ${right}`, width);
}

export function rule(theme: PanelTheme, width: number): string {
  return theme.fg("dim", "─".repeat(Math.max(0, width)));
}

/** 底部按键提示：分组之间用 │ 分隔。 */
export function footer(theme: PanelTheme, groups: readonly (readonly KeyHint[])[]): string {
  return groups
    .filter((g) => g.length > 0)
    .map((g) => g.map(([k, l]) => `${theme.fg("accent", k)} ${theme.fg("muted", l)}`).join("  "))
    .join(theme.fg("dim", "  │  "));
}

/** 面板总高度：约六成屏幕，至少 16 行，给终端留 4 行。 */
export function panelHeight(terminalRows: number): number {
  const rows = Math.max(10, terminalRows);
  return Math.max(Math.min(16, rows - 4), Math.min(rows - 4, Math.round(rows * 0.6)));
}

/** 紧凑的时长：45s、3m07s、2h13m、1d04h */
export function duration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m${String(s % 60).padStart(2, "0")}s`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h${String(m % 60).padStart(2, "0")}m`;
  return `${Math.floor(h / 24)}d${String(h % 24).padStart(2, "0")}h`;
}

/** 把一行补到整行宽，选中时整行加底色 */
export function fullRow(theme: PanelTheme, line: string, width: number, selected: boolean): string {
  const l = truncateToWidth(line, width);
  if (!selected || !theme.bg) return l;
  return theme.bg("selectedBg", l + " ".repeat(Math.max(0, width - visibleWidth(l))));
}
