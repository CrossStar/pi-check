/**
 * pi.events 上的跨插件 RPC：请求 `emit(channel, { requestId, ...params })`，
 * 回复在 `${channel}:reply:${requestId}` 上收到 `{ success, data | error }`。
 * pi-subagents 与远端提供者（remote:rpc:*）都用这个形状。本文件不依赖 pi。
 */

/** pi.events 中用到的部分 */
export interface EventBus {
  on(event: string, handler: (data: unknown) => void): () => void;
  emit(event: string, data: unknown): void;
}

export type RpcReply = { success: true; data?: unknown } | { success: false; error: string };

let requestSeq = 0;

/** 发一次请求，等回复；超时返回 `{ success: false, error: "没有回应" }`。 */
export function rpc(events: EventBus, channel: string, params: Record<string, unknown>, timeoutMs: number): Promise<RpcReply> {
  const requestId = `pi-check-${process.pid}-${++requestSeq}`;
  return new Promise((resolve) => {
    let off = () => {};
    const timer = setTimeout(() => {
      off();
      resolve({ success: false, error: "没有回应" });
    }, timeoutMs);
    off = events.on(`${channel}:reply:${requestId}`, (reply) => {
      clearTimeout(timer);
      off();
      const r = reply as RpcReply | undefined;
      resolve(r && typeof r === "object" && "success" in r ? r : { success: false, error: "空回应" });
    });
    events.emit(channel, { requestId, ...params });
  });
}
