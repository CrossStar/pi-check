/**
 * TUI 中确认规则集的界面：上方是规则列表（每条一行），下方是选中项的说明（可滚动），
 * 整体高度不超过终端。没有 TUI 时由 engine 改用纯文本的 select。
 */

import type { ExtensionUIContext, Theme } from "@earendil-works/pi-coding-agent";
import { type Component, Input, type TUI, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { ConfirmView } from "../src/confirm.ts";
import type { OverviewChoice, OverviewLive, RequestChoice } from "../src/engine.ts";

/** 返回 true 表示确认生效，false 表示拒绝 */
export async function showConfirm(ui: ExtensionUIContext, view: ConfirmView): Promise<boolean> {
  const result = await ui.custom<boolean>(
    (tui, theme, keybindings, done) => new ConfirmComponent(view, tui, theme, keybindings, done),
    { blocked: { kind: "permission", message: `确认规则集 ${view.name}` } },
  );
  return result === true;
}

const BUTTONS = ["确认生效", "拒绝"] as const;

/** 只用到按键匹配；pi 传入的 KeybindingsManager 与 pi-tui 的都满足 */
export interface KeyMatcher {
  matches(data: string, keybinding: "tui.select.up" | "tui.select.down" | "tui.select.pageUp" | "tui.select.pageDown" | "tui.select.confirm" | "tui.select.cancel"): boolean;
}

/**
 * 上方列表、下方可滚动的说明。确认规则集与 /check requests 共用这套布局，
 * 子类决定标题、底部按钮与按键的含义。
 */
abstract class ListDetailComponent implements Component {
  protected view: ConfirmView;
  protected readonly tui: TUI;
  protected readonly theme: Theme;
  protected readonly keys: KeyMatcher;
  protected selected = 0;
  private listTop = 0;
  private detailTop = 0;
  private cache: { width: number; rows: number; lines: string[] } | undefined;

  constructor(view: ConfirmView, tui: TUI, theme: Theme, keys: KeyMatcher) {
    this.view = view;
    this.tui = tui;
    this.theme = theme;
    this.keys = keys;
  }

  /** 列表与说明的通用按键；处理了返回 true */
  protected navigate(data: string): boolean {
    const k = this.keys;
    const n = this.view.sections.length;
    if (k.matches(data, "tui.select.up") || data === "k") {
      this.select((this.selected - 1 + n) % n);
    } else if (k.matches(data, "tui.select.down") || data === "j") {
      this.select((this.selected + 1) % n);
    } else if (k.matches(data, "tui.select.pageDown") || data === " ") {
      this.detailTop += this.detailPage();
    } else if (k.matches(data, "tui.select.pageUp")) {
      this.detailTop = Math.max(0, this.detailTop - this.detailPage());
    } else {
      return false;
    }
    return true;
  }

  protected redraw(): void {
    this.invalidate();
    this.tui.requestRender();
  }

  abstract handleInput(data: string): void;
  /** 标题行（已上色） */
  protected abstract title(): string;
  /** 来源行（未上色） */
  protected abstract subtitle(): string;
  /** 底部的行（已上色），在分隔线之下 */
  protected abstract footer(): string[];

  invalidate(): void {
    this.cache = undefined;
  }

  render(width: number): string[] {
    const rows = this.tui.terminal.rows;
    if (this.cache && this.cache.width === width && this.cache.rows === rows) return this.cache.lines;
    const lines = this.layout(width, rows).map((l) => truncateToWidth(l, width));
    this.cache = { width, rows, lines };
    return lines;
  }

  private select(i: number): void {
    this.selected = i;
    this.detailTop = 0;
  }

  /** 说明区的高度，翻页时用 */
  private detailPageSize = 8;
  private detailPage(): number {
    return Math.max(1, this.detailPageSize - 1);
  }

  private layout(width: number, rows: number): string[] {
    const t = this.theme;
    const { view } = this;
    const rule = t.fg("borderMuted", "─".repeat(width));
    const head = [this.title(), t.fg("dim", shortenPath(this.subtitle(), width - 5)), rule];
    const foot = [rule, ...this.footer()];

    // 高度：列表最多占一半，其余给说明；总高不超过终端（留 6 行给 pi 的其他部分）
    const budget = Math.max(12, rows - 6);
    const n = view.sections.length;
    const listRows = Math.min(n, Math.max(3, Math.floor((budget - head.length - foot.length - 1) / 2)));
    const detailRows = Math.max(3, budget - head.length - foot.length - listRows - 1);

    // 列表
    if (this.selected < this.listTop) this.listTop = this.selected;
    if (this.selected >= this.listTop + listRows) this.listTop = this.selected - listRows + 1;
    const labelW = Math.min(22, Math.max(...view.sections.map((s) => visibleWidth(s.label))));
    const whenW = Math.max(...view.sections.map((s) => visibleWidth(s.when ?? "")));
    const list: string[] = [];
    for (let i = this.listTop; i < Math.min(n, this.listTop + listRows); i++) {
      const s = view.sections[i];
      if (!s) continue;
      const on = i === this.selected;
      const mark = on ? t.fg("accent", "› ") : "  ";
      const label = pad(truncateToWidth(s.label, labelW), labelW);
      const when = pad(s.when ?? "", whenW);
      let line = `${mark}${s.attention ? t.fg("warning", label) : on ? t.bold(label) : label}  ${t.fg("muted", when)}  ${s.summary}`;
      line = truncateToWidth(line, width);
      list.push(on ? t.bg("selectedBg", pad(line, width)) : line);
    }
    if (n > listRows) {
      const more = `  ${this.listTop > 0 ? "↑" : " "}${this.listTop + listRows < n ? "↓" : " "} 第 ${this.selected + 1}/${n} 项`;
      list.push(t.fg("dim", more));
    } else {
      list.push("");
    }

    // 说明
    const s = view.sections[this.selected];
    const body = s ? s.body.split("\n").flatMap((l) => (l === "" ? [""] : wrapTextWithAnsi(l, Math.max(10, width - 4)))) : [];
    const overflow = body.length > detailRows;
    const visible = overflow ? detailRows - 1 : detailRows;
    this.detailPageSize = visible;
    const maxTop = Math.max(0, body.length - visible);
    this.detailTop = Math.min(this.detailTop, maxTop);
    const shown = body.slice(this.detailTop, this.detailTop + visible).map((l) => `  ${l}`);
    while (shown.length < visible) shown.push("");
    if (overflow) {
      const pct = Math.round(((this.detailTop + visible) / body.length) * 100);
      shown.push(t.fg("dim", `  ${this.detailTop > 0 ? "↑ " : ""}${this.detailTop < maxTop ? "↓ PgDn/空格 继续" : "已到末尾"} · ${pct}%`));
    }

    return [...head, ...list, ...shown, ...foot];
  }
}

export class ConfirmComponent extends ListDetailComponent {
  private readonly done: (ok: boolean) => void;
  private button = 0;

  constructor(view: ConfirmView, tui: TUI, theme: Theme, keys: KeyMatcher, done: (ok: boolean) => void) {
    super(view, tui, theme, keys);
    this.done = done;
    // 有改动或替换时先停在那一项；否则停在第一条规则上
    const first = view.sections.findIndex((s) => s.attention);
    this.selected = first >= 0 ? first : Math.max(0, view.sections.findIndex((s) => s.when !== undefined));
  }

  protected title(): string {
    const t = this.theme;
    return t.fg("accent", t.bold(`pi-check · 确认规则集 ${this.view.name}`)) + t.fg("muted", `   ${this.view.overview}`);
  }

  protected subtitle(): string {
    return `来源 ${this.view.source}`;
  }

  protected footer(): string[] {
    return [this.buttons() + this.theme.fg("dim", "   ↑↓ 选择 · PgUp/PgDn/空格 滚动说明 · Tab 切换 · y/n")];
  }

  handleInput(data: string): void {
    const k = this.keys;
    if (this.navigate(data)) {
      // 已处理
    } else if (data === "\t" || data === "\u001b[C" || data === "\u001b[D" || data === "\u001b[Z") {
      this.button = 1 - this.button;
    } else if (data === "y" || data === "Y") {
      return this.done(true);
    } else if (data === "n" || data === "N") {
      return this.done(false);
    } else if (k.matches(data, "tui.select.confirm")) {
      return this.done(this.button === 0);
    } else if (k.matches(data, "tui.select.cancel")) {
      return this.done(false);
    } else {
      return;
    }
    this.redraw();
  }

  private buttons(): string {
    const t = this.theme;
    return BUTTONS.map((b, i) => (i === this.button ? t.bg("selectedBg", t.fg("accent", t.bold(` ${b} `))) : t.fg("muted", ` ${b} `))).join(" ");
  }
}

// ── /check requests ──────────────────────────────────────────────────────────

/** TUI 中处理 check_request 的请求：y 运行、e 编辑参数后运行、n 拒绝、Esc 以后再说 */
export async function showRequests(ui: ExtensionUIContext, view: ConfirmView, args: readonly string[]): Promise<RequestChoice> {
  const result = await ui.custom<RequestChoice>(
    (tui, theme, keybindings, done) => new RequestsComponent(view, args, tui, theme, keybindings, done),
    { blocked: { kind: "permission", message: "pi-check：agent 请求你运行规则" } },
  );
  return result ?? { action: "later" };
}

export class RequestsComponent extends ListDetailComponent {
  private readonly done: (c: RequestChoice) => void;
  /** 每条请求的参数（已加引号，供编辑时预填） */
  private readonly args: readonly string[];
  /** 正在编辑参数时的输入框 */
  private editing: Input | undefined;

  constructor(view: ConfirmView, args: readonly string[], tui: TUI, theme: Theme, keys: KeyMatcher, done: (c: RequestChoice) => void) {
    super(view, tui, theme, keys);
    this.args = args;
    this.done = done;
  }

  protected title(): string {
    const t = this.theme;
    return t.fg("accent", t.bold("pi-check · 待你决定的请求")) + t.fg("muted", `   ${this.view.overview}`);
  }

  protected subtitle(): string {
    return this.view.source;
  }

  protected footer(): string[] {
    const t = this.theme;
    if (this.editing) {
      const label = this.view.sections[this.selected]?.label ?? "";
      return [
        t.fg("accent", `参数（/check ${label} <参数>）：`),
        ...this.editing.render(Math.max(20, this.tui.terminal.columns - 2)),
        t.fg("dim", "Enter 运行 · Esc 返回列表"),
      ];
    }
    return [t.fg("accent", t.bold("y 运行")) + t.fg("muted", " · e 改参数后运行 · n 拒绝 · Esc 以后再说") + t.fg("dim", "   ↑↓ 选择 · PgUp/PgDn/空格 滚动")];
  }

  handleInput(data: string): void {
    const k = this.keys;
    if (this.editing) {
      if (k.matches(data, "tui.select.confirm") || data === "\n") {
        return this.done({ action: "edit", index: this.selected, args: this.editing.getValue() });
      }
      if (k.matches(data, "tui.select.cancel")) {
        this.editing = undefined;
      } else {
        this.editing.handleInput(data);
      }
      return this.redraw();
    }
    if (this.navigate(data)) {
      // 已处理
    } else if (data === "y" || data === "Y") {
      return this.done({ action: "run", index: this.selected });
    } else if (data === "n" || data === "N") {
      return this.done({ action: "reject", index: this.selected });
    } else if (data === "e" || data === "E") {
      this.editing = new Input();
      this.editing.focused = true;
      this.editing.setValue(this.args[this.selected] ?? "");
    } else if (k.matches(data, "tui.select.cancel")) {
      return this.done({ action: "later" });
    } else {
      return;
    }
    this.redraw();
  }
}

// ── /check 面板 ──────────────────────────────────────────────────────────────

/** TUI 中的 /check：上方是请求、规则集、后台任务与最近结果，下方是选中项的详情；底部显示这一项能做什么 */
export async function showOverview(ui: ExtensionUIContext, view: ConfirmView, live: OverviewLive): Promise<OverviewChoice> {
  let off = () => {};
  const result = await ui.custom<OverviewChoice>((tui, theme, keybindings, done) => {
    const c = new OverviewComponent(view, tui, theme, keybindings, (choice) => {
      off();
      done(choice);
    });
    off = live((v) => c.update(v));
    return c;
  });
  off();
  return result ?? { action: "close" };
}

export class OverviewComponent extends ListDetailComponent {
  private readonly done: (c: OverviewChoice) => void;

  constructor(view: ConfirmView, tui: TUI, theme: Theme, keys: KeyMatcher, done: (c: OverviewChoice) => void) {
    super(view, tui, theme, keys);
    this.done = done;
  }

  /** 内容有更新：保持选中同一项（按名字），重画 */
  update(view: ConfirmView): void {
    const label = this.view.sections[this.selected]?.label;
    this.view = view;
    const i = view.sections.findIndex((s) => s.label === label);
    this.selected = i >= 0 ? i : Math.min(this.selected, Math.max(0, view.sections.length - 1));
    this.redraw();
  }

  protected title(): string {
    const t = this.theme;
    const over = this.view.overview ? t.fg("warning", `   ${this.view.overview}`) : t.fg("success", "   ✓ 没有待处理的事");
    return t.fg("accent", t.bold("pi-check")) + over;
  }

  protected subtitle(): string {
    return this.view.source;
  }

  protected footer(): string[] {
    const t = this.theme;
    const acts = this.view.sections[this.selected]?.actions ?? [];
    const own = acts.map((a) => t.fg("accent", t.bold(a.label))).join(t.fg("muted", " · "));
    return [(own ? `${own}${t.fg("muted", " · ")}` : "") + t.fg("muted", "Esc 关闭") + t.fg("dim", "   ↑↓ 选择 · PgUp/PgDn/空格 滚动")];
  }

  handleInput(data: string): void {
    const k = this.keys;
    if (this.navigate(data)) return this.redraw();
    if (k.matches(data, "tui.select.cancel") || data === "q") return this.done({ action: "close" });
    const acts = this.view.sections[this.selected]?.actions ?? [];
    const key = k.matches(data, "tui.select.confirm") ? "enter" : data.toLowerCase();
    if (acts.some((a) => a.key === key)) this.done({ index: this.selected, key });
  }
}

function pad(s: string, w: number): string {
  return s + " ".repeat(Math.max(0, w - visibleWidth(s)));
}

function shortenPath(p: string, max: number): string {
  const home = process.env.HOME;
  const s = home && p.startsWith(home) ? `~${p.slice(home.length)}` : p;
  return visibleWidth(s) <= max ? s : `…${s.slice(s.length - max + 1)}`;
}
