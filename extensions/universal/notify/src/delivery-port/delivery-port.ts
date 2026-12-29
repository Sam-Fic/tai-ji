// src/delivery-port.ts
//
// pi 半区投递端口主体（设计 .tmp/tech-design/unified-delivery.md §3.7 组件表）：
//   ① 子代理（受理前落盘）→ deliver 入口 appendEntry（outbox，plain entry）；
//   ④ replay（重启恢复）→ session_start 差集重放（outbox − delivered − ack）。
//
//
//
// 挂起判定 = compaction 事件标记（session_before_compact → 置位；session_compact /
// session_compact_failed → 复位）：标记 true 时整缓冲挂起（落盘已完成，等待只是注入
// 时机的悬置），边沿复位 + 唤醒重放。端口不暴露 isIdle（宿主无空闲查询）——「run
// 活跃」与「compaction 进行中」两态只由本标记承载，run 活跃必须放行（sendMessage 入
// pi steer 队列不拒；挂起会让通知等到 settled 边沿甚至永不唤醒），只有 compaction 期间才须挂起
//
//
// ── collect 挂起行为（result-collect 设计 §3.1②）──────────────
// 批量收取的分流发生在提交编排层（deliver 入口）：条目照常受理前落盘（I2 耐久不
// 变），随后按「collectKey 键集 ∩ 在途等待集 ≠ ∅」分流——命中 → 挂起缓冲（纯内存，
// 持久化，投递日志即耐久层：崩溃后差集重放按未投递重投（push），收取过的条目写
// collected 终局（ack outcome 扩值）构造性退出差集。等待器三 API（collectArm 五态
//
// outbox 权威 = 成员记录（deliver 入口 appendEntry，先于受理——「耐久承诺先于投递

import {
  applyPendingDiff,
  scanPendingEntries,
  type MappedPendingStatus,
  type ResolvedSettlementReason,
} from "@zhushanwen/extension-protocol";
// 轻量层：单契约常量版本号（不拉全索引）
import { DELIVERY_PORT_ACK_VERSION, DELIVERY_PORT_OUTBOX_VERSION } from "@zhushanwen/extension-protocol/contracts";
// 全量层子出口：assertContractPayload 按词表查任意已登记 customType，真实需要
// CONTRACTS 全索引（轻量层 ./contracts 已不再携带，轻符号消费方勿从这里引）
import { assertContractPayload } from "@zhushanwen/extension-protocol/contracts-index";

import {
  ACK_CUSTOM_TYPE,
  OUTBOX_CUSTOM_TYPE,
  extractDeliveryIds,
  isPlainObject,
  scanDeliveryLog,
  type DeliveryLogRecord,
  type DeliveryLogScan,
} from "./delivery-log.ts";
import type {
  CollectedEntry,
  CollectSnapshot,
  DeliveryDeliverOptions,
  DeliveryDeliverResult,
  DeliveryEnvelope,
  DeliveryPortHandle,
  DeliveryPortHost,
  DeliveryPortMetrics,
  DeliveryTiming,
} from "./types.ts";
import type { CustomPayload } from "@zhushanwen/session-delivery";

/** genId 时间戳段进制（base36：紧凑且小写字母数字安全，dp-<ts>-<seq> 的 ts 段）。 */
const ID_TIMESTAMP_RADIX = 36;

/** 进程级槽键（C-ext-06：Symbol.for + globalThis，防 jiti 多实例槽分裂）。 */
export const DELIVERY_PORT_SLOT_KEY = Symbol.for("@zhushanwen/pi-delivery-port.deliveryPort");

interface DeliveryPortInstance {
  handle: DeliveryPortHandle;
  rewire(host: DeliveryPortHost): void;
}

type DeliveryPortSlot = {
  proxy: DeliveryPortHandle | undefined;
  instance: DeliveryPortInstance | undefined;
  sessionId: string | undefined;
  instanceDisposed: boolean;
};

function getSlot(): DeliveryPortSlot {
  // globalThis 无 symbol 索引签名，Reflect 安全读写
  let slot = Reflect.get(globalThis, DELIVERY_PORT_SLOT_KEY) as DeliveryPortSlot | undefined;
  if (!slot) {
    slot = { proxy: undefined, instance: undefined, sessionId: undefined, instanceDisposed: false };
    Reflect.set(globalThis, DELIVERY_PORT_SLOT_KEY, slot);
  }
  return slot;
}

export function bindDeliveryPort(host: DeliveryPortHost): DeliveryPortHandle {
  const slot = getSlot();
  const sessionId = host.sessionId();
  if (slot.instance && slot.sessionId === sessionId && !slot.instanceDisposed) {
    slot.instance.rewire(host);
    notifyDeliveryPortReady(slot.proxy!, host);
    return slot.proxy!;
  }
  slot.instance?.handle.dispose();
  const instance = createPortInstance(host);
  slot.instance = instance;
  slot.proxy ??= createSlotProxy(slot);
  slot.sessionId = sessionId;
  slot.instanceDisposed = false;
  notifyDeliveryPortReady(slot.proxy, host);
  return slot.proxy;
}

/** 端口就绪监听清单的进程级槽键（同 Symbol.for + globalThis，防 jiti 多实例槽分裂）。 */
const DELIVERY_PORT_READY_SLOT_KEY = Symbol.for("@zhushanwen/pi-delivery-port.readyListeners");

type DeliveryPortReadyListener = (port: DeliveryPortHandle) => void;

function getReadyListeners(): DeliveryPortReadyListener[] {
  let list = Reflect.get(globalThis, DELIVERY_PORT_READY_SLOT_KEY) as DeliveryPortReadyListener[] | undefined;
  if (!list) {
    list = [];
    Reflect.set(globalThis, DELIVERY_PORT_READY_SLOT_KEY, list);
  }
  return list;
}

/**
 * 订阅「投递端口已装配」边沿（事件驱动：零轮询、零定时）。
 *
 * 为什么存在：pi 按 `--extension` 顺序依次 await 各扩展的 session_start handler，扩展加载
 * 顺序来自 resolver 的目录扫描（readdir），`base-tool-enhance` 等消费方可能排在
 * `pi-notify`（装配归属）之前——消费方启动期维护链若在 session_start 当场取端口会拿到
 * undefined 并误告警。本订阅把「端口就绪」显式化为事件：
 * - 端口已装配 → 立刻以当前端口同步回调一次（不保留订阅，返回 noop）；
 * - 尚未装配 → 登记监听；下一次 `bindDeliveryPort` 成功后逐个回调（此后每次重新绑定
 *   都会再次回调——订户按需自行退订）。
 */
export function onDeliveryPortReady(listener: DeliveryPortReadyListener): () => void {
  const existing = getSlot().proxy;
  if (existing !== undefined) {
    listener(existing);
    return () => {};
  }
  const list = getReadyListeners();
  list.push(listener);
  return () => {
    const i = list.indexOf(listener);
    if (i >= 0) list.splice(i, 1);
  };
}

/** 广播端口就绪（绑定成功后同步调用；逐监听方围栏——单个订阅方抛错不影响绑定与其他订阅方）。 */
function notifyDeliveryPortReady(port: DeliveryPortHandle, host: DeliveryPortHost): void {
  for (const listener of [...getReadyListeners()]) {
    try {
      listener(port);
    } catch (err) {
      host.logger.warn("delivery port ready listener failed", {
        detail: { err: err instanceof Error ? err.message : String(err) },
      });
    }
  }
}

/** 消费入口：未装配（缺席窗口）→ undefined——调用方按缺席语义降级直发 + warn。 */
export function getDeliveryPort(): DeliveryPortHandle | undefined {
  return getSlot().proxy;
}

/** 测试隔离：dispose 并清进程级绑定（生产禁用——绑定生命周期与 session 一致）。 */
export function _resetDeliveryPortForTest(): void {
  const slot = getSlot();
  slot.instance?.handle.dispose();
  slot.proxy = undefined;
  slot.instance = undefined;
  slot.sessionId = undefined;
  slot.instanceDisposed = false;
}

function createSlotProxy(slot: DeliveryPortSlot): DeliveryPortHandle {
  const live = (): DeliveryPortHandle | undefined => slot.instance?.handle;
  return {
    deliver(envelope, opts) {
      const handle = live();
      return handle ? handle.deliver(envelope, opts) : { kind: "rejected", reason: "disposed" };
    },
    recover() {
      return live()?.recover() ?? 0;
    },
    metrics() {
      return live()?.metrics() ?? { settleRejected: 0, recoveryReplays: 0 };
    },
    flush() {
      live()?.flush();
    },
    dispose() {
      slot.instance?.handle.dispose();
      slot.proxy = undefined;
      slot.sessionId = undefined;
      slot.instanceDisposed = true;
    },
    collectArm(keys) {
      const handle = live();
      if (!handle) throw new Error("collectArm on disposed delivery port");
      return handle.collectArm(keys);
    },
    consume() {
      return live()?.consume() ?? [];
    },
    collectRelease() {
      live()?.collectRelease();
    },
    onCollectArrival(cb) {
      const handle = live();
      return handle ? handle.onCollectArrival(cb) : () => {};
    },
    notifyPendingUnregistered() {
      live()?.notifyPendingUnregistered();
    },
  };
}

/** 分桶计数落日志（host.logger 出口，诊断限流面归 logger）。 */
function emitBucketLog(host: DeliveryPortHost, bucket: keyof DeliveryPortMetrics, total: number): void {
  host.logger.warn(`delivery-port bucket [${bucket}]`, { detail: { total } });
}

/** collect 挂起子系统对端口闭包态的最小依赖集（result-collect 设计 §3.1②）。 */
interface CollectFaceDeps {
  host(): DeliveryPortHost;
  state: DeliveryLogState;
  isDisposed(): boolean;
  warn(msg: string, err?: unknown): void;
  routeDirect(records: readonly DeliveryLogRecord[]): void;
}

/** collect 挂起子系统对端口的路由接口（deliver 分流判定 / handle 装配 / dispose 清理）。 */
interface CollectFace {
  /** deliver 分流判定：键集 ∩ 在途等待集 ≠ ∅。 */
  hasWaiterFor(collectKeys: readonly string[]): boolean;
  /** 命中等待集的条目入挂起缓冲 + 同步唤醒等待器（到达回调在 deliver 调用栈内触发）。 */
  suspend(id: string, record: DeliveryLogRecord): void;
  collectArm(keys: string[]): CollectSnapshot;
  consume(): CollectedEntry[];
  collectRelease(): void;
  onCollectArrival(cb: () => void): () => void;
  /** 唤醒等待器复评（pending 注销已落盘但无投递边沿的场景）；不改集合态。 */
  notifyPendingUnregistered(): void;
  /** 清空挂起行为的三个集合；返回清空前的在途量（dispose 不变量 warn 的判定与数据）。 */
  dispose(): { waiting: number; suspended: number };
}

/**
 * collect 挂起行为（result-collect 设计 §3.1②，纯内存分流态，投递日志即耐久层）：
 * 登记等待集 / 挂起缓冲 / 到达唤醒 + consume 收取 + collectRelease 解散，自成
 * 子系统；对 push 管线只有两个触点——deliver 分流（hasWaiterFor / suspend）与
 * 解散直通（routeDirect 回调）。
 */
function createCollectFace(deps: CollectFaceDeps): CollectFace {
  const { state, warn } = deps;
  /** 挂起缓冲（命中等待集的条目；键 = 投递日志记录 id——收取终局按日志条目写）。 */
  const collectBuffer = new Map<string, DeliveryLogRecord>();
  /** 在途等待集（collectArm 登记等待态键 / collectRelease 解散；挂起判定匹配集）。 */
  const collectWaitingKeys = new Set<string>();
  /** 挂起到达回调（collectArm 前注册；事件驱动唤醒等待器，无轮询）。 */
  const collectArrivalCbs = new Set<() => void>();

  /** 按收取键定位日志条目（键集包含判定）。同键多条条目取最新（reopen 新世代重新
   * 申报——当前世代的条目才是等待对象；recordedAt 序防御取最新）。 */
  function findOutboxByCollectKey(key: string): DeliveryLogRecord | undefined {
    let found: DeliveryLogRecord | undefined;
    for (const rec of state.outbox.values()) {
      if (rec.collectKey?.includes(key) && (found === undefined || rec.recordedAt >= found.recordedAt)) {
        found = rec;
      }
    }
    return found;
  }

  /** 收取条目的载荷与终态字段（type/outcome 对账 pending 基线；载荷原样共享）。 */
  function collectFieldsFor(
    key: string,
    rec: DeliveryLogRecord,
    pending: PendingBaseline,
  ): Omit<CollectedEntry, "id"> {
    return {
      type: pending.registerTypes.get(key),
      outcome: unregisterOutcomeOf(pending, key),
      content: rec.payload.content,
      details: rec.payload.details,
    };
  }

  /** 注销 key 的 outcome（结清视图优先——权威通道 resolveSettlementReason；legacy status 兜底）。 */
  function unregisterOutcomeOf(pending: PendingBaseline, key: string) {
    return pending.unregisterSettlements.get(key) ?? pending.unregisterStatus.get(key);
  }

  /**
   * 登记在途等待集 + 对每个 key 按五态判据定态（同步段：JS 单线程内无交错窗口，
   * 与 deliver 分流读同一等待集——I3 等待集原子性）。
   *
   * 五态（快照单键一条；前四态 = result-collect 设计 §3.1② 判据）：
   * - ready：键 ∈ 某日志条目键集且该条目已有终局（acked ∪ delivered）→ 读侧快照
   *   收取（不写新终局——已注入条目再写 collected 会让日志宣称「未注入过」）；
   * - in-push-pipeline：键 ∈ 日志条目键集、条目无终局（已过分流点，在 push 管线
   *   排队待注入）→ 不收取不等待（等它会自锁，设计 §3.3 push 管线态决策）；
   * - unregistered-no-entry：键在注销集且不在活跃集（世代判据——复活登记后的
   *   id 落 waiting 而非本态）、不属任何日志条目键集 → outcome 按 unregister
   *   entry 的结清视图优先 + legacy status 兜底定值进 collected（无载荷快照形态；
   *   畸形 data 缺省语义见 types.ts CollectedEntry 注释）；
   * - waiting：活跃（id 在活跃集——最新登记世代未被注销覆盖）且无日志条目 →
   *   登记等待集，后续 deliver 命中被挂起；
   * - unknown（MF-1-5 第五态）：键未注册且无条目——判定源 = 活跃集 ∪ 投递日志 ∪
   *   曾注册集的补集。不登记等待集（防空等到 timeout 挂死）、不虚构终态；工具侧
   *   读本态组装 errors（不再伪装 waiting——端口是唯一未知判定点，词表诚实表达）。
   */
  function collectArm(keys: string[]): CollectSnapshot {
    if (deps.isDisposed()) throw new Error("collectArm on disposed delivery port");
    const pending = scanPendingBaseline(deps.host().readSessionEntries());
    const snapshot: CollectSnapshot = [];
    for (const key of keys) {
      const entry = findOutboxByCollectKey(key);
      if (entry) {
        const terminal = state.ackedIds.has(entry.id) || state.deliveredIds.has(entry.id);
        if (terminal) {
          snapshot.push({ id: key, state: "ready", entry: collectFieldsFor(key, entry, pending) });
        } else {
          snapshot.push({ id: key, state: "in-push-pipeline" });
        }
      } else if (pending.unregisteredIds.has(key) && !pending.activeIds.has(key)) {
        snapshot.push({
          id: key,
          state: "unregistered-no-entry",
          entry: {
            type: pending.registerTypes.get(key),
            outcome: unregisterOutcomeOf(pending, key),
            note: UNREGISTERED_NO_ENTRY_NOTE,
          },
        });
      } else if (pending.registeredIds.has(key)) {
        collectWaitingKeys.add(key);
        snapshot.push({ id: key, state: "waiting" });
      } else {
        // 未知键（未注册且无条目）：不登记等待（防挂死）、不虚构终态——显式 unknown
        // 态（工具侧读快照组装 errors，errors 判定归端口五态判据单点）。
        snapshot.push({ id: key, state: "unknown" });
      }
    }
    return snapshot;
  }

  /**
   * 取走挂起缓冲全部条目，按条目键集全量逐键展开（每键一条、载荷共享同一日志
   * 条目——managed 合批条目多键一次收齐），collected 终局按日志条目写一次且仅写
   * 从未注入的挂起条目（I1 收取唯一性）。返回条目只含 {id, content, details}——
   * type/outcome 映射归消费方终局回填的单遍扫描（MF-1-6：端口不再对每次 consume
   * 全量扫描 session entries，单次 collect 的到达处理量与全部历史条目数解耦）。
   * 终局写失败降级：先写终局后返回的正常收取路径上 appendEntry 偶发抛错 → warn
   * 留痕、载荷照常返回（条目无终局记录，差集重放可能重投为 push——偶发语义按设计
   * §3.4 处置，不向等待器传播）。
   */
  function consume(): CollectedEntry[] {
    if (deps.isDisposed()) return [];
    const results: CollectedEntry[] = [];
    const consumed = [...collectBuffer.values()];
    collectBuffer.clear();
    for (const rec of consumed) {
      try {
        // 终局写一次（一条条目一个终局，逐键展开共享）；ackedIds 增量登记使差集
        // 重放同列已完结（与 delivered 同列，读侧不区分 outcome 值）。
        deps.host().appendEntry(ACK_CUSTOM_TYPE, { v: DELIVERY_PORT_ACK_VERSION, id: rec.id, outcome: "collected" });
        state.ackedIds.add(rec.id);
      } catch (err) {
        warn(`delivery-port collect terminal write failed; entry may replay as push (id=${rec.id})`, err);
      }
      for (const key of rec.collectKey ?? []) {
        results.push({
          id: key,
          content: rec.payload.content,
          details: rec.payload.details,
        });
      }
    }
    return results;
  }

  function collectRelease(): void {
    if (deps.isDisposed()) return;
    collectWaitingKeys.clear();
    if (collectBuffer.size > 0) {
      const pending = [...collectBuffer.values()];
      collectBuffer.clear();
      deps.routeDirect(pending);
    }
  }

  /** 挂起条目到达回调订阅（退订函数返回；dispose 清空）。 */
  function onCollectArrival(cb: () => void): () => void {
    collectArrivalCbs.add(cb);
    return () => {
      collectArrivalCbs.delete(cb);
    };
  }

  function fireCollectArrival(): void {
    for (const cb of [...collectArrivalCbs]) {
      try {
        cb();
      } catch (err) {
        // 等待器回调异常不向 deliver 调用方传播（到达事实已发生，条目在缓冲可收）。
        warn("delivery-port collect arrival callback failed", err);
      }
    }
  }

  function dispose(): { waiting: number; suspended: number } {
    const inFlight = { waiting: collectWaitingKeys.size, suspended: collectBuffer.size };
    collectWaitingKeys.clear();
    collectBuffer.clear();
    collectArrivalCbs.clear();
    return inFlight;
  }

  return {
    hasWaiterFor: (collectKeys) => keysIntersect(collectKeys, collectWaitingKeys),
    suspend(id, record) {
      collectBuffer.set(id, record);
      fireCollectArrival();
    },
    collectArm,
    consume,
    collectRelease,
    onCollectArrival,
    notifyPendingUnregistered: fireCollectArrival,
    dispose,
  };
}

function createPortInstance(host: DeliveryPortHost): DeliveryPortInstance {
  const scan = scanDeliveryLog(host.readSessionEntries(), Date.now());
  const state = new DeliveryLogState(scan);
  const buckets: DeliveryPortMetrics = { settleRejected: 0, recoveryReplays: 0 };
  let disposed = false;
  let wiredHost = host;
  const directBuffer = new Map<string, DeliveryLogRecord>();
  const seenIds = new Set<string>();
  const inFlightIds = new Set<string>();
  /**
   * compaction 挂起标记（§3.8 提交侧等待的唯一判定源）：事件标记承载——
   * session_before_compact 置位 / session_compact / session_compact_failed 复位。
   * 端口不暴露 isIdle（宿主无空闲查询）：run 活跃（须放行——sendMessage 入 pi steer
   * 队列不拒）与 compaction 进行中（须挂起——triggerTurn 分支会与 compaction
   * 并发起新 run）两态分开，复合空闲语义会误挂 run 活跃期的通知（run 结束不产生
   * session_compact，挂起成员可能永不唤醒）。
   */
  let compacting = false;
  let idSeq = 0;

  function warn(msg: string, err?: unknown): void {
    wiredHost.logger.warn(msg, err === undefined ? undefined : { error: toErrorMessage(err) });
  }

  let unsubMessageEnd: (() => void) | undefined;
  let unsubSettled: (() => void) | undefined;
  let unsubBeforeCompact: (() => void) | undefined;
  let unsubCompact: (() => void) | undefined;
  let unsubCompactFailed: (() => void) | undefined;

  function unsubscribeAll(): void {
    unsubMessageEnd?.();
    unsubSettled?.();
    unsubBeforeCompact?.();
    unsubCompact?.();
    unsubCompactFailed?.();
    unsubMessageEnd = undefined;
    unsubSettled = undefined;
    unsubBeforeCompact = undefined;
    unsubCompact = undefined;
    unsubCompactFailed = undefined;
  }

  function subscribeAll(): void {
    unsubMessageEnd = wiredHost.onMessageEnd(onMessageEnd);
    unsubSettled = wiredHost.onAgentSettled(onAgentSettled);
    unsubBeforeCompact = wiredHost.onSessionBeforeCompact(onBeforeCompact);
    unsubCompact = wiredHost.onSessionCompact(onCompactionEdge);
    unsubCompactFailed = wiredHost.onSessionCompactFailed(onCompactionEdge);
  }

  function rewire(nextHost: DeliveryPortHost): void {
    if (disposed) return;
    unsubscribeAll();
    wiredHost = nextHost;
    subscribeAll();
  }

  function onBeforeCompact(): void {
    if (disposed) return;
    compacting = true;
  }

  function onCompactionEdge(): void {
    if (disposed) return;
    compacting = false;
    try {
      pumpDirect();
    } catch (err) {
      warn("delivery-port post-compaction dispatch failed", err);
    }
  }

  function onAgentSettled(): void {
    if (disposed) return;
    try {
      pumpDirect();
    } catch (err) {
      warn("delivery-port settled-edge dispatch failed", err);
    }
  }

  function onMessageEnd(raw: unknown): void {
    if (disposed) return;
    try {
      if (!isPlainObject(raw) || raw["role"] !== "custom") return;
      const customType = raw["customType"];
      if (typeof customType !== "string" || !state.channels.has(customType)) return;
      const ids = extractDeliveryIds(raw["details"]);
      if (ids.length === 0) return;
      for (const id of ids) state.deliveredIds.add(id);
      let confirmed = 0;
      for (const id of ids) {
        if (state.ackedIds.has(id)) continue;
        if (!state.outbox.has(id)) continue;
        try {
          wiredHost.appendEntry(ACK_CUSTOM_TYPE, { v: DELIVERY_PORT_ACK_VERSION, id });
        } catch (err) {
          warn(`delivery-port ack write failed; terminal not registered (id=${id})`, err);
          continue;
        }
        state.ackedIds.add(id);
        inFlightIds.delete(id);
        confirmed += 1;
      }
      if (confirmed === 0) {
        wiredHost.logger.debug("delivery-port message_end ids confirmed none in-ledger", {
          detail: { ids },
        });
      }
    } catch (err) {
      // 边沿回调异常不向 pi 事件循环传播；错过边沿的回执由 session_start 差集重放兜底
      warn("delivery-port message_end handler failed; receipt picked up by next replay", err);
    }
  }

  // ─── 提交入口 ──────────────────────────────────────────────

  function deliver(envelope: DeliveryEnvelope, opts?: DeliveryDeliverOptions): DeliveryDeliverResult {
    assertContractPayload(envelope.payload);
    if (disposed) {
      warn("deliver ignored: delivery port disposed (caller should re-acquire via getDeliveryPort)");
      return { kind: "rejected", reason: "disposed" };
    }
    const id = envelope.id ?? genId();
    if (seenIds.has(id)) {
      warn(`deliver swallowed by idempotency dedupe: id already seen (id=${id})`);
      return { kind: "swallowed", reason: "already-seen" };
    }
    const timing: DeliveryTiming = envelope.timing ?? "steer";
    const channel = envelope.payload.customType;
    // 收取关联键（result-collect 设计 §3.1①）：空集与缺省同形（无键条目不参与匹配）。
    const collectKeys = opts?.collectKey;
    // 受理前落盘（耐久承诺先于投递尝试）：appendEntry 抛错 = 承诺未落 → 拒收。
    // 条目 data 携带 collectKey 键集（快照按键定位日志条目的事实源；升级前旧条目
    // 无键照常重放）。
    const record: DeliveryLogRecord = {
      id,
      timing,
      payload: { ...envelope.payload },
      recordedAt: Date.now(),
      ...(collectKeys !== undefined && collectKeys.length > 0 ? { collectKey: [...collectKeys] } : {}),
    };
    if (!persistOutboxRecord(record)) {
      return { kind: "rejected", reason: "persist-failed" };
    }
    state.outbox.set(id, record);
    state.channels.add(channel);
    routeAcceptedDelivery(id, record, collectKeys);
    return { kind: "accepted", id };
  }

  /** 受理前落盘（耐久承诺先于投递尝试）：appendEntry 抛错 = 承诺未落 → false（拒收）。 */
  function persistOutboxRecord(record: DeliveryLogRecord): boolean {
    try {
      wiredHost.appendEntry(OUTBOX_CUSTOM_TYPE, {
        v: DELIVERY_PORT_OUTBOX_VERSION,
        id: record.id,
        timing: record.timing,
        payload: record.payload,
        recordedAt: record.recordedAt,
        ...(record.collectKey !== undefined ? { collectKey: record.collectKey } : {}),
      });
    } catch (err) {
      warn(`delivery-port persist failed before accept; entry rejected (id=${record.id})`, err);
      return false;
    }
    return true;
  }

  function routeAcceptedDelivery(
    id: string,
    record: DeliveryLogRecord,
    collectKeys: readonly string[] | undefined,
  ): void {
    // collect 挂起分流（result-collect 设计 §3.1②，先于放行）：键集 ∩ 在途
    // 9 回合迷路于此）。
    if (collectKeys !== undefined && collectKeys.length > 0 && collectFace.hasWaiterFor(collectKeys)) {
      wiredHost.logger.debug("delivery-port accepted entry suspended by collect waiter (redelivery deferred until consume/collectRelease)", {
        detail: { id, collectKey: [...collectKeys] },
      });
      collectFace.suspend(id, record);
      seenIds.add(id);
      return;
    }
    directBuffer.set(id, record);
    seenIds.add(id);
    pumpDirect();
  }

  function pumpDirect(): void {
    if (disposed || directBuffer.size === 0) return;
    if (compacting) return;
    while (directBuffer.size > 0 && !disposed) {
      if (compacting) break;
      const rec = directBuffer.values().next().value;
      if (rec === undefined) break;
      directBuffer.delete(rec.id);
      try {
        wiredHost.sendMessage(toOutboundMessage(rec), { deliverAs: rec.timing, triggerTurn: true });
      } catch (err) {
        buckets.settleRejected += 1;
        warn(`delivery-port inject failed; entry retained for next edge (id=${rec.id})`, err);
        emitBucketLog(wiredHost, "settleRejected", buckets.settleRejected);
        directBuffer.set(rec.id, rec);
        break;
      }
      inFlightIds.add(rec.id);
    }
  }

  function flush(): void {
    if (disposed) return;
    pumpDirect();
  }

  // ─── 重放（session_start 差集重放）─────────────────────────

  function recover(): number {
    if (disposed) return 0;
    let replayed = 0;
    for (const rec of state.outbox.values()) {
      if (seenIds.has(rec.id)) continue;
      if (state.ackedIds.has(rec.id) || state.deliveredIds.has(rec.id)) continue;
      seenIds.add(rec.id);
      directBuffer.set(rec.id, rec);
      replayed += 1;
    }
    if (replayed > 0) {
      buckets.recoveryReplays += replayed;
      emitBucketLog(wiredHost, "recoveryReplays", buckets.recoveryReplays);
      pumpDirect();
    }
    return replayed;
  }

  // ─── 诊断 / 生命周期 ───────────────────────────────────────

  function metrics(): DeliveryPortMetrics {
    return { ...buckets };
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    // collect 面不变量检查（result-collect 设计 §3.1 [重绑] 不可达路径登记）：
    // dispose 时在途等待器即异常态信号 → warn 留痕；不定义唤醒与返回语义（extension
    // 重载在 collect 阻塞期不可达；session 替换路径 abort 先于 dispose 归并 [abort]）。
    const inFlight = collectFace.dispose();
    if (inFlight.waiting > 0 || inFlight.suspended > 0) {
      warn(
        `delivery-port disposed with in-flight collect waiter(s) ` +
          `(waiting=${inFlight.waiting}, suspended=${inFlight.suspended})`,
      );
    }
    directBuffer.clear();
    unsubscribeAll();
  }

  function genId(): string {
    idSeq += 1;
    return `dp-${Date.now().toString(ID_TIMESTAMP_RADIX)}-${idSeq}`;
  }

  // ─── collect 挂起子系统（result-collect 设计 §3.1②；实现见 createCollectFace）───
  const collectFace = createCollectFace({
    host: () => wiredHost,
    state,
    isDisposed: () => disposed,
    warn,
    routeDirect: (records) => {
      for (const rec of records) directBuffer.set(rec.id, rec);
      pumpDirect();
    },
  });

  subscribeAll();

  const handle: DeliveryPortHandle = {
    deliver,
    recover,
    metrics,
    flush,
    dispose,
    collectArm: collectFace.collectArm,
    consume: collectFace.consume,
    collectRelease: collectFace.collectRelease,
    onCollectArrival: collectFace.onCollectArrival,
    notifyPendingUnregistered: collectFace.notifyPendingUnregistered,
  };
  return { handle, rewire };
}

export function createPort(host: DeliveryPortHost): DeliveryPortHandle {
  return createPortInstance(host).handle;
}

// ─── 模块级 helper（无闭包状态）─────────────────────────────

/**
 * collectArm / consume 的 pending 对账基线（从当前 session entries 现算——第四态
 * 判据跨 register / unregister / 投递日志三源，JS 单线程内现算无交错窗口，I3）。
 * 字段映射（register 首见 type / 注销 status）单点在 protocol scanPendingEntries
 * （MF-2-1：与 pending-notifications 工具侧终局回填共用同一映射规则，首见语义统一
 * 为首条胜出——本包原持的本地映射段已删）；本包只读对账不维护差集产品语义，自派生
 * registeredIds 分类集（不引 pending-notifications 的产品归一——type 原样透传，
 * 归一化归消费方）。
 */
interface PendingBaseline {
  /** 曾注册集（全部 register entries 的 id，含已注销）。 */
  registeredIds: Set<string>
  /**
   * 当前活跃集（register − unregister 差集，世代抵消口径单点 = protocol
   * applyPendingDiff）。第四态判据必须读它而不是裸 unregisteredIds：复活登记
   * （终态翻活续跑的子代理 / run id 不变，带 reviveEpoch 申报）之后，旧注销 entry
   * 仍在册，裸判「曾注销」会把正在跑的任务误判成「无载荷已完结」。
   */
  activeIds: Set<string>;
  /** 注册条目 id → type 原样（protocol 首见规则单点；归一化归 pending 消费方）。 */
  registerTypes: Map<string, string>;
  /** 已注销集（含任一次 unregister；对未申报 reviveEpoch 的登记全局抵消、对申报
   *  条目按世代上界判定——见 protocol applyPendingDiff）。第四态判据必须叠加
   *  activeIds（活跃集），见 collectArm 分支序。 */
  unregisteredIds: Set<string>;
  /** 注销条目 id → status（写侧经 mapReasonToStatus 已映射落盘；畸形不收）。 */
  unregisterStatus: Map<string, MappedPendingStatus>;
  /** 注销条目 id → 结清五值（§3.3.6 权威通道 resolveSettlementReason——快照收取与
   *  工具侧回填两通道同规则，结清视图优先取值；legacy status 视图承担对账副档与
   *  本视图缺位（畸形 data：reason 非 string）时的兜底）。 */
  unregisterSettlements: Map<string, ResolvedSettlementReason>;
}

function scanPendingBaseline(entries: readonly unknown[]): PendingBaseline {
  const scan = scanPendingEntries(entries);
  const registeredIds = new Set<string>();
  for (const { data } of scan.registerEntries) {
    if (typeof data.id === "string" && data.id !== "") registeredIds.add(data.id);
  }
  // 活跃集走差集本体（世代抵消规则单点，不在此重写一份抵消判定）。
  const activeIds = new Set<string>();
  for (const { data } of applyPendingDiff(scan)) {
    if (typeof data.id === "string" && data.id !== "") activeIds.add(data.id);
  }
  return {
    registeredIds,
    activeIds,
    registerTypes: scan.registerTypes,
    unregisteredIds: scan.unregisteredIds,
    unregisterStatus: scan.unregisterStatuses,
    unregisterSettlements: scan.unregisterSettlements,
  };
}

/** 键集 ∩ 等待集 ≠ ∅（deliver 挂起分流的匹配判定）。 */
function keysIntersect(keys: readonly string[], waiting: ReadonlySet<string>): boolean {
  for (const key of keys) {
    if (waiting.has(key)) return true;
  }
  return false;
}

/** 第四态返回体的固定说明（无载荷快照形态——终态事实取自注销记录在册信息）。 */
const UNREGISTERED_NO_ENTRY_NOTE = "经 managed 域注销无条目分支完结，无独立载荷快照";

function toOutboundMessage(rec: DeliveryLogRecord): {
  customType: string;
  content: string;
  display: boolean;
  details?: unknown;
} {
  const outbound = withDeliveryId(rec.payload, rec.id);
  return {
    customType: outbound.customType,
    content: outbound.content,
    display: outbound.display,
    details: outbound.details,
  };
}

/** payload 副本 + details.deliveryId 注入（details 非对象时以 {deliveryId} 兜底）。 */
function withDeliveryId(payload: CustomPayload, id: string): CustomPayload {
  const details = isPlainObject(payload.details) ? payload.details : {};
  return { ...payload, details: { ...details, deliveryId: id } };
}

function toErrorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

class DeliveryLogState {
  readonly outbox: Map<string, DeliveryLogRecord>;
  readonly ackedIds: Set<string>;
  readonly deliveredIds: Set<string>;
  readonly channels: Set<string>;

  constructor(scan: DeliveryLogScan) {
    this.outbox = scan.outbox;
    this.ackedIds = scan.ackedIds;
    this.deliveredIds = scan.deliveredIds;
    this.channels = scan.channels;
  }
}
