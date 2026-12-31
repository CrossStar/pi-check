/** 五段式 cron（分 时 日 月 周），支持 `*`、`a-b`、`a,b`、`/n`。按本地时间计算。 */

export interface Cron {
  minute: Set<number>;
  hour: Set<number>;
  day: Set<number>;
  month: Set<number>;
  weekday: Set<number>;
  dayAny: boolean;
  weekdayAny: boolean;
}

const RANGES: [number, number][] = [
  [0, 59],
  [0, 23],
  [1, 31],
  [1, 12],
  [0, 7],
];

function field(text: string, [lo, hi]: [number, number]): Set<number> {
  const out = new Set<number>();
  for (const part of text.split(",")) {
    const [range, stepText] = part.split("/") as [string, string | undefined];
    const step = stepText === undefined ? 1 : Number(stepText);
    if (!Number.isInteger(step) || step < 1) throw new Error(`步长写错：${part}`);
    let from = lo;
    let to = hi;
    if (range !== "*") {
      const [a, b] = range.split("-");
      from = Number(a);
      to = b === undefined ? (stepText === undefined ? from : hi) : Number(b);
    }
    if (!Number.isInteger(from) || !Number.isInteger(to) || from < lo || to > hi || from > to) {
      throw new Error(`超出范围 ${lo}-${hi}：${part}`);
    }
    for (let v = from; v <= to; v += step) out.add(v);
  }
  return out;
}

export function parseCron(text: string): Cron {
  const parts = text.trim().split(/\s+/);
  if (parts.length !== 5) throw new Error("要写 5 段：分 时 日 月 周");
  const sets = parts.map((p, i) => field(p, RANGES[i] as [number, number]));
  const weekday = sets[4] as Set<number>;
  if (weekday.has(7)) weekday.add(0);
  return {
    minute: sets[0] as Set<number>,
    hour: sets[1] as Set<number>,
    day: sets[2] as Set<number>,
    month: sets[3] as Set<number>,
    weekday,
    dayAny: parts[2] === "*",
    weekdayAny: parts[4] === "*",
  };
}

function matches(c: Cron, d: Date): boolean {
  if (!c.minute.has(d.getMinutes()) || !c.hour.has(d.getHours()) || !c.month.has(d.getMonth() + 1)) return false;
  const dayOk = c.day.has(d.getDate());
  const weekOk = c.weekday.has(d.getDay());
  if (c.dayAny && c.weekdayAny) return true;
  if (c.dayAny) return weekOk;
  if (c.weekdayAny) return dayOk;
  return dayOk || weekOk;
}

/** `after` 之后下一次触发的时间（不含 `after` 所在的这一分钟）。 */
export function nextCron(c: Cron, after: Date): Date {
  const d = new Date(after.getTime());
  d.setSeconds(0, 0);
  d.setMinutes(d.getMinutes() + 1);
  for (let i = 0; i < 366 * 24 * 60; i++) {
    if (matches(c, d)) return d;
    d.setMinutes(d.getMinutes() + 1);
  }
  throw new Error("一年内没有触发时间");
}
