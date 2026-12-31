// task pi stdout → host-bridge subagent.raw_stdout RPC 直发 runtime tee（绕过 pi 消息队列与
// session JSONL 落盘）。按读块发一批：块内完整行成批送出，残行留缓冲等下一块；
// stderr tee（诊断落盘）与本通道无关。
//
// 降级语义（live 可丢，终态拉齐）：本通道承载的是 live 增量流——丢中间批 = drawer
// 看到缺口，终态一致性由列表/reload 拉齐（DOM 事实源在 tee 侧的镜像重建），不靠
// 本通道补发。因此通道内一切「批未送达」形态（桥未 ready / 队列满丢旧 / call 失败）
// 都统一为 degraded 信号（degraded() 查询 + onDegrade 首次回调）；数据批不补发，降级标记帧
// 走 sticky 位 + 单轮有界顺序重试 + 后续 send/drain 补发，保证降级事实最终送达 tee。

import {
  getHostBridgeChannel,
  type SubagentRawStdoutPayload,
} from "@zhushanwen/extension-protocol/host-bridge";
import { getLogger } from "../../../core/logger.ts";
import { GLOBAL_SLOT_KEYS } from "../../../shared/global-slots.ts";

const logger = getLogger("session-runner");

const NEWLINE_BYTE = 0x0a;

/** 单批发送结果：queued=false = 批未进发送链（降级信号，批已丢）。 */
export type RawStdoutSendOutcome = {
  queued: boolean;
};

/**
 * 实时流 sender。返回 RawStdoutSendOutcome（可返回 void = 兼容不报状态的形态）；
 * bridge sender 形态另挂 degraded() 查询（异步 call 失败的降级态在 send 返回后置位）。
 */
export type RawStdoutSender = ((lines: string[]) => RawStdoutSendOutcome | void) & {
  degraded?: () => boolean;
  /** 事件驱动排空通知：当前 pump 完成本轮（含尾批与已尝试的降级标记）后 resolve，不挂定时器。 */
  drain?: () => Promise<void>;
};

export type BridgeRawStdoutSender = RawStdoutSender & {
  drain: () => Promise<void>;
  degraded: () => boolean;
};

export type RawStdoutRelay = {
  tap(chunk: Buffer): void;
  /** 进程 close 时冲出最后未满换行符的行尾缓冲（此后到达的字节仍按 tap 语义处理）。 */
  flush?(): void;
  /** live 流是否已降级（批被丢 / sender 失败）。一旦 true 恒 true：恢复靠 reload 拉齐。 */
  degraded(): boolean;
  dispose(): void;
};

export type RawStdoutRelayOpts = {
  /** 首次降级置位时回调一次（tee 接线点：标记该轮 live 流有缺口，终态走 reload）。 */
  onDegrade?: () => void;
};

/**
 * 发送链积压上界（批数）：runtime 卡死 / call 长挂时，串行链闭包无界积压会把主 pi
 * 内存吃穿（P2-1）。上界语义 = 队列容量（结构上界），非时间窗——不违反 ADR-0190
 * （没有任何按时间判死/等待；超限即丢旧保新，事件顺序语义见下）。
 * 为什么丢旧保新：live 流的最新批承载最新状态，旧批价值随新批到来单调递减；
 * 全保旧则最新交互状态永远被旧数据顶住（tail starvation），丢旧是对 live 语义的
 * 最小失真。丢失的批由终态 reload 拉齐。
 */
const MAX_PENDING_BATCHES = 200;

/** 限频 warn：首丢即报，此后每多丢 100 批再报一次（防高频刷日志）。 */
const DROP_WARN_STRIDE = 100;

/** 单轮 pump 内降级标记帧的有界顺序重试次数（失败后立即重试不 sleep，用尽即退出泵留 sticky 位）。 */
const MAX_MARKER_ATTEMPTS_PER_PUMP = 3;

/**
 * 进程级 per-subagent 已验证生效模型 stamp 注册表（跨 run 保留，setModel switched 回读更新）。
 * 用 Symbol.for 槽防 jiti 双模块实例分裂（spawn-runner 写点与 bridge sender 读点必须同一 Map）。
 * 只存 get_state / set_model switched 回读确认的生效值，绝不写未回执的请求模型意图。
 */
const MODEL_STAMP_SLOT = Symbol.for(GLOBAL_SLOT_KEYS.effectiveModelStamps);

function modelStampMap(): Map<string, string> {
  const globalRecord = globalThis as unknown as Record<symbol, Map<string, string> | undefined>;
  let map = globalRecord[MODEL_STAMP_SLOT];
  if (map === undefined) {
    map = new Map();
    globalRecord[MODEL_STAMP_SLOT] = map;
  }
  return map;
}

export function setSubagentModelStamp(subagentId: string, model: string): void {
  if (model !== "") modelStampMap().set(subagentId, model);
}

export function getSubagentModelStamp(subagentId: string): string | undefined {
  return modelStampMap().get(subagentId);
}

/** host-bridge 实时流供数可用判据（widget 抑制与 sender 创建共用的同一事实源）。 */
export function isHostBridgeRawStdoutAvailable(): boolean {
  const channel = getHostBridgeChannel();
  return channel !== undefined && channel.state === "ready" && channel.features().includes("commands");
}

export function createBridgeRawStdoutSender(
  subagentId: string,
  opts?: { onDegrade?: () => void; mainSessionId?: string; getModel?: () => string | undefined },
): BridgeRawStdoutSender {
  const modelOf = opts?.getModel ?? (() => getSubagentModelStamp(subagentId));
  const withEnvelope = (base: SubagentRawStdoutPayload): SubagentRawStdoutPayload => {
    const model = modelOf();
    return {
      ...base,
      ...(opts?.mainSessionId !== undefined ? { mainSessionId: opts.mainSessionId } : {}),
      ...(model !== undefined ? { model } : {}),
    };
  };
  const pending: string[][] = [];
  let droppedBatches = 0;
  let lastDropWarnAt = 0;
  let degradedState = false;
  let degradeNotified = false;
  let unavailableLogged = false;
  let failureLogged = false;
  // 降级标记帧 sticky 位：一旦置位，直到标记帧送达 runtime 才清除（桥断连期间先记账，
  // 恢复后的下一次 send 补发——事实驱动，无定时器）。未送达前 tee 不知道有缺口，
  // live 流会以「看似完整」呈现，所以标记的送达优先级高于一切数据批。
  let degradedMarkerPending = false;

  const noteDegrade = (): void => {
    degradedState = true;
    degradedMarkerPending = true;
    if (!degradeNotified) {
      degradeNotified = true;
      opts?.onDegrade?.();
    }
  };

  const dropOldest = (): void => {
    while (pending.length >= MAX_PENDING_BATCHES) {
      pending.shift();
      droppedBatches += 1;
    }
    if (droppedBatches > 0 && (lastDropWarnAt === 0 || droppedBatches - lastDropWarnAt >= DROP_WARN_STRIDE)) {
      lastDropWarnAt = droppedBatches;
      logger.warn(
        `[raw-stdout] send backlog overflow subagentId=${subagentId}: dropped ${droppedBatches} oldest batch(es), ` +
          `keeping newest ${pending.length} (live stream degrades; final state converges via list/reload)`,
      );
    }
    if (droppedBatches > 0) noteDegrade();
  };

  // 单消费者串行循环（pumping 防重入）：send 入队 + 唤醒；循环逐批 shift → 检查
  // channel → call。call 挂起期间新批入队由循环下一轮取到（FIFO 保序）；循环退出后
  // 新 send 再次唤醒。chain.then 链式形态在「批完成后无人取下一批」上断裂（背压
  // 语义破坏），显式单消费者循环同时保住保序串行。
  let pumping = false;
  const drainWaiters = new Set<() => void>();
  const pump = (): void => {
    if (pumping) return;
    pumping = true;
    void (async () => {
      // 降级标记单轮内有次数上界的顺序重试（最多 MAX_MARKER_ATTEMPTS_PER_PUMP 次，失败
      // 立即下一次尝试不 sleep）：防止单次瞬断失败后泵退出、无人再唤醒导致标记搁浅；
      // 用尽次数仍失败则保留 sticky 位并随队列排空退出泵（不自旋），由后续 send/drain 再试。
      let markerAttempts = 0;
      try {
        for (;;) {
          const channel = getHostBridgeChannel();
          if (channel === undefined || channel.state !== "ready" || !channel.features().includes("commands")) {
            // 桥未 ready：逐批丢弃（不入队等待——ready 后补发旧批会与 tee 的初始拉取
            // 乱序/重复），显式降级（替代原「静默 skip 只打一次 debug」）；pending 空
            // 即退出（不空转）。降级标记 sticky 位保持，等恢复后的 send/drain 补发。
            const stale = pending.shift();
            if (stale === undefined) break;
            if (!unavailableLogged) {
              unavailableLogged = true;
              logger.debug(
                `[raw-stdout] host-bridge channel not ready or commands feature disabled; batch dropped (subagentId=${subagentId})`,
              );
            }
            noteDegrade();
            continue;
          }
          if (degradedMarkerPending && markerAttempts < MAX_MARKER_ATTEMPTS_PER_PUMP) {
            // 标记帧优先于积压数据批：tee 先得知有缺口（degraded 后忽略后续 live
            // 帧，前端回落 reload），避免「缺口的流以完整姿态先播出」。
            markerAttempts += 1;
            degradedMarkerPending = false;
            try {
              const marker: SubagentRawStdoutPayload = withEnvelope({ subagentId, lines: [], degraded: true });
              await channel.call("subagent.raw_stdout", marker);
            } catch {
              degradedMarkerPending = true;
            }
            continue;
          }
          const batch = pending.shift();
          if (batch === undefined) break;
          try {
            const payload: SubagentRawStdoutPayload = withEnvelope({ subagentId, lines: batch });
            await channel.call("subagent.raw_stdout", payload);
          } catch (err) {
            // call 失败 = 本批丢失：置降级（teach tee 侧终态 reload），后续批继续发
            //（transport 瞬断恢复后新批照常，不因单批失败停流）。
            if (!failureLogged) {
              failureLogged = true;
              logger.warn(
                `[raw-stdout] host-bridge delivery failed subagentId=${subagentId}: ` +
                  `${err instanceof Error ? err.message : String(err)}`,
              );
            }
            noteDegrade();
          }
        }
      } finally {
        pumping = false;
        for (const resolve of [...drainWaiters]) resolve();
        drainWaiters.clear();
      }
    })();
  };

  const channelReady = (): boolean => {
    const channel = getHostBridgeChannel();
    return channel !== undefined && channel.state === "ready" && channel.features().includes("commands");
  };

  const send = (lines: string[]): RawStdoutSendOutcome => {
    if (lines.length === 0) return { queued: true };
    dropOldest();
    pending.push([...lines]);
    pump();
    return { queued: true };
  };

  send.degraded = (): boolean => degradedState;
  const drainBatches = (): Promise<void> => {
    // 泵未跑且仍有 sticky 标记且桥已恢复：主动唤醒一次泵补发标记（终态无新 send 也能送达）。
    // 桥未 ready 时不挂等待（无连接恢复订阅源，等下去会悬挂），由下次 send/bridge 恢复后调用方 drain。
    if (pumping) {
      return new Promise<void>((resolve) => { drainWaiters.add(resolve); });
    }
    if (degradedMarkerPending && channelReady()) {
      pump();
      if (pumping) {
        return new Promise<void>((resolve) => { drainWaiters.add(resolve); });
      }
    }
    return Promise.resolve();
  };

  // drain 串行链：先把本 sender 全部已入队数据批（含已尝试的降级标记）按序泵完，
  // 再在同一串行序尾部发显式 end 结束帧——runtime hub 收 end 精确释放 tee 与镜像 log。
  // 桥未 ready / end 发送失败只记日志不 reject drain（桥断连清理由 hub producer 索引兜底）。
  let drainChain: Promise<void> = Promise.resolve();
  send.drain = (): Promise<void> => {
    const next = drainChain.then(async () => {
      await drainBatches();
      const channel = getHostBridgeChannel();
      if (channel === undefined || channel.state !== "ready" || !channel.features().includes("commands")) {
        return;
      }
      try {
        await channel.call("subagent.raw_stdout", withEnvelope({ subagentId, lines: [], end: true }));
      } catch (err) {
        logger.debug(
          `[raw-stdout] stream end marker delivery failed subagentId=${subagentId}: ` +
            `${err instanceof Error ? err.message : String(err)}`,
        );
      }
    });
    drainChain = next.catch(() => {});
    return next;
  };
  return send as BridgeRawStdoutSender;
}

export function createRawStdoutRelay(
  subagentId: string,
  send: RawStdoutSender,
  opts?: RawStdoutRelayOpts,
): RawStdoutRelay {
  let pending: Buffer | undefined;
  let disposed = false;
  let degradedFlag = false;
  let degradeNotified = false;

  const noteDegrade = (): void => {
    degradedFlag = true;
    if (!degradeNotified) {
      degradeNotified = true;
      opts?.onDegrade?.();
    }
  };

  const flushLines = (lines: string[]): void => {
    if (disposed || lines.length === 0) return;
    let outcome: RawStdoutSendOutcome | void;
    try {
      outcome = send(lines);
    } catch (err) {
      // bridge sender 全吞错不同步抛；同步 throw 只可能来自自定义 sender 形态。
      // 单批失败不停流（与 bridge 的 call 失败语义一致）：置降级，后续批照常 tap。
      logger.warn(
        `[raw-stdout] relay send threw subagentId=${subagentId}; batch lost ` +
          `(live stream degrades; reload unaffected): ${err instanceof Error ? err.message : String(err)}`,
      );
      noteDegrade();
      return;
    }
    if (outcome !== undefined && outcome.queued === false) noteDegrade();
  };

  return {
    tap(chunk: Buffer): void {
      if (disposed || chunk.length === 0) return;
      // sender 异步降级态（call 失败发生在 send 返回后的链内）：tap 时机顺带轮询，
      // 让 degraded()/onDegrade 对异步失败也可见（读侧零额外通道）。
      if (send.degraded?.() === true) noteDegrade();
      const buf = pending === undefined ? chunk : Buffer.concat([pending, chunk]);
      const lines: string[] = [];
      let start = 0;
      for (let i = 0; i < buf.length; i++) {
        if (buf[i] !== NEWLINE_BYTE) continue;
        lines.push(buf.subarray(start, i).toString("utf8"));
        start = i + 1;
      }
      pending = start < buf.length ? buf.subarray(start) : undefined;
      flushLines(lines);
    },

    degraded(): boolean {
      return degradedFlag || send.degraded?.() === true;
    },

    flush(): void {
      if (disposed || pending === undefined || pending.length === 0) return;
      const tail = pending.toString("utf8");
      pending = undefined;
      flushLines([tail]);
    },

    dispose(): void {
      disposed = true;
      pending = undefined;
    },
  };
}
