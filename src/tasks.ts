/**
 * 后台任务：同一条规则同时只运行一个，运行期间的再次触发合并成结束后的一次（设计 §6.2）。
 * 每个任务可单独停止；会话结束时全部停止。
 */

export type Initiator = "agent" | "user" | "timer" | "hook";

export interface TaskInfo {
  id: number;
  /** "<name>/<rule id>" */
  key: string;
  kind: "script" | "review";
  initiator: Initiator;
  startedAt: Date;
}

interface Running extends TaskInfo {
  controller: AbortController;
  done: Promise<void>;
}

export class Tasks {
  private nextId = 1;
  private running = new Map<number, Running>();
  /** key → 等运行中的任务结束后再跑一次 */
  private pending = new Map<string, () => void>();
  private idleWaiters: (() => void)[] = [];

  private readonly onChange: () => void;

  constructor(onChange: () => void = () => {}) {
    this.onChange = onChange;
  }

  list(): TaskInfo[] {
    return [...this.running.values()].map(({ controller: _c, done: _d, ...info }) => info);
  }

  isRunning(key: string): boolean {
    return [...this.running.values()].some((t) => t.key === key);
  }

  /**
   * 启动一个任务。同一 key 正在运行时不启动，记下一次重跑（只保留最新的一次），返回 undefined。
   */
  start(
    key: string,
    kind: TaskInfo["kind"],
    initiator: Initiator,
    fn: (signal: AbortSignal, info: TaskInfo) => Promise<void>,
  ): TaskInfo | undefined {
    if (this.isRunning(key)) {
      this.pending.set(key, () => this.start(key, kind, initiator, fn));
      return undefined;
    }
    const controller = new AbortController();
    const info: TaskInfo = { id: this.nextId++, key, kind, initiator, startedAt: new Date() };
    const done = (async () => {
      try {
        await fn(controller.signal, info);
      } catch {
        // fn 自己负责报告错误
      } finally {
        this.running.delete(info.id);
        const again = controller.signal.aborted ? undefined : this.pending.get(key);
        this.pending.delete(key);
        this.onChange();
        if (again) again();
        if (this.running.size === 0) this.flushIdle();
      }
    })();
    this.running.set(info.id, { ...info, controller, done });
    this.onChange();
    return info;
  }

  /** 停止匹配的任务。返回停止的个数。 */
  stop(match: (t: TaskInfo) => boolean): number {
    let n = 0;
    for (const t of this.running.values()) {
      if (match(t)) {
        this.pending.delete(t.key);
        t.controller.abort();
        n++;
      }
    }
    return n;
  }

  stopAll(): TaskInfo[] {
    const stopped = this.list();
    this.pending.clear();
    for (const t of this.running.values()) t.controller.abort();
    return stopped;
  }

  /** 等全部任务（包括合并后的重跑）结束。 */
  whenIdle(): Promise<void> {
    if (this.running.size === 0) return Promise.resolve();
    return new Promise((resolve) => this.idleWaiters.push(resolve));
  }

  private flushIdle(): void {
    const waiters = this.idleWaiters;
    this.idleWaiters = [];
    for (const w of waiters) w();
  }
}
