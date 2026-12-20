// src/delivery-port.ts
//
// pi 半区投递端口主体（设计 .tmp/tech-design/unified-delivery.md §3.7 组件表）：
// custom 投递路径唯一执行者。以 session entry 投递日志为单一状态机（通知域去通用
// 内核适配——内存态只是磁盘日志的增量投影，不建第二状态机），与记录集（notify-ledger）
// 的四步生命周期逐条对位：
//   ① 子代理（受理前落盘）→ deliver 入口 appendEntry（outbox，plain entry）；
//   ② deliver（投递）→ 受理即出站 → pi.sendMessage 直达唯一队列（两档出队由 pi
//     原生 steer/followUp 队列承载，本端口零注入时机代码——提交缓冲只决定「何时
//     出站」，不持注入队列、零自建出队机制）；
//   ③ ack（处理完毕）→ message_end 事件命中 details.deliveryId → appendEntry(ack)
//     → 终局列登记；
//   ④ replay（重启恢复）→ session_start 差集重放（outbox − delivered − ack）。
//
// 装配形态（§3.7）：每 session 一份实例。bindDeliveryPort 幂等复用：同 sessionId
// 重复 bind（session_start 10ms 级连发 / 同会话 resume，A4 真机实证）不 dispose
// 不重建——实例状态零重建、已受理条目留在原实例，重绑双投窗口结构性消除；仅
// session 真正替换（fork / new / resume 换会话）才 dispose 旧实例 + 新实例构造。
// 对外稳定代理句柄：进程级槽持恒定代理对象，bind 只替换内部 delegate（换会话）
// 或换接宿主（同会话，旧 pi/ctx 在 session 替换后 stale——pi 契约 invalidate），
// 调用方持有的引用永不 stale。
//
// ── 提交缓冲与逐条出站（§3.7；攒批窗已退役 §3.3.7③）──────────────────
// 全部提交先落盘再进提交缓冲（directBuffer），泵逐条出站（消息域收敛后内核合批
// 删除，通知域出站恒逐条——一条目一次 sendMessage；历史批形态仅存于旧 session
// 的兼容读，delivery-log extractDeliveryIds 承载）。外部通道与默认通道同构逐条，
// 无分组放行面（批组隔离随合批退役消失，出站形态天然不混批）。
//
// ── compaction 防御（§3.8 提交侧等待，双检查保留）────────────────
// 挂起判定 = compaction 事件标记（session_before_compact → 置位；session_compact /
// session_compact_failed → 复位）：标记 true 时整缓冲挂起（落盘已完成，等待只是注入
// 时机的悬置），边沿复位 + 唤醒重放。标记不查 host.isIdle()——isIdle 复合了「run
// 活跃」与「compaction 进行中」两态，run 活跃必须放行（sendMessage 入 pi steer 队列
// 不拒；挂起会让通知等到 settled 边沿甚至永不唤醒），只有 compaction 期间才须挂起
// （triggerTurn 分支会与 compaction 并发起新 run）。双检查保留（audit 判留）：
// ① 泵入口缓冲挂起（常态路径）；② 逐条出站前再查一次标记（覆盖提交同步链与
// compaction 边沿交叠的残余窗口）。
//
// ── 失败语义（首败留队 + 显式上报，通知域无人值守）───────────────
// sendMessage 同步 throw（stale ctx / pi 消亡级）→ settleRejected 计数 + warn 落痕
// + 记录回队尾（retain——通知域唯一保留策略，首败不无痕消失），重投触发 = settled
// 边沿 / compaction 唤醒 / flush / 新提交。已交递 pi 的条目（inFlight）不参与任何
// 重发——pi 侧必达注入，重发构成同条通知双投；凭据最终未落地的条目由后续实例的
// 差集重放兜底（跨进程重启无前驱状态，崩溃恢复通道不变）。
//
// ── collect 挂起行为（result-collect 设计 §3.1②）──────────────
// 批量收取的分流发生在提交编排层（deliver 入口）：条目照常受理前落盘（I2 耐久不
// 变），随后按「collectKey 键集 ∩ 在途等待集 ≠ ∅」分流——命中 → 挂起缓冲（纯内存，
// 不进出站管线）+ onCollectArrival 唤醒等待器；未命中 → push 现状零变化。挂起不独立
// 持久化，投递日志即耐久层：崩溃后差集重放按未投递重投（push），收取过的条目写
// collected 终局（ack outcome 扩值）构造性退出差集。等待器三 API（collectArm 五态
// 快照 / consume 全键展开收取 / collectRelease 解散等待集 + 未回执目直通出站）。
// session 替换路径 abort 先于 dispose 归并中断语义；extension 重载在 collect 阻塞
// 期不可达（设计 §3.1 [重绑] 登记），dispose 只做在途等待器 warn 留痕不变量检查，
// 不定义唤醒与返回语义。
//
// ── 耐久职责的分工────────────────────────────────────────────
// outbox 权威 = 成员记录（deliver 入口 appendEntry，先于受理——「耐久承诺先于投递
// 尝试」由该同步时序兑现：appendEntry 抛错 = 承诺未落 → deliver 返回
// rejected("persist-failed")，不进出站管线）。无通用内核 store 适配层：通知域的
// 持久面只有 session entry 日志（本文件与 delivery-log.ts 两个读点），内存 outbox/
// 终局列全部由日志扫描播种 + 事件边沿增量维护。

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

/** 端口实例内部面（bind 专用：公开句柄 + 同 session 重绑的宿主换接缝）。 */
interface DeliveryPortInstance {
  handle: DeliveryPortHandle;
  /** 同 session 重复 bind：退订旧宿主订阅 + 经新宿主重接（状态零重建）。 */
  rewire(host: DeliveryPortHost): void;
}

type DeliveryPortSlot = {
  /** 稳定代理句柄（进程内恒定；bind 不换它，只换内部 delegate）。 */
  proxy: DeliveryPortHandle | undefined;
  /** 当前 delegate（内部实例）。 */
  instance: DeliveryPortInstance | undefined;
  /** delegate 绑定的 session（同 sessionId 重复 bind 走幂等复用）。 */
  sessionId: string | undefined;
  /** delegate 是否已显式 dispose（dispose 后同 session bind 须重建）。 */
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

/**
 * session_start 装配入口：构造端口并绑定为进程级单例（稳定代理句柄）。
 *
 * 幂等复用（bind 只换内部，不 dispose 重建——重绑双投窗口结构性消除）：
 * - 同 sessionId 重复 bind（session_start 10ms 级连发 / 同会话 resume，A4 真机
 *   实证）：复用现有实例（状态零重建），仅退订旧宿主订阅并经新宿主重接（旧 pi/ctx
 *   在 session 替换后 stale，pi invalidate 契约）。已受理条目留在原实例（inFlight
 *   不重发、差集重放幂等跳过）——前驱在两次 bind 间隙受理出站的条目不会被重放
 *   双投（旧交接/预占机制随之退役）。调用方随后应调 handle.recover()（装配点
 *   接线，幂等：差集为空零动作）。
 * - session 真正替换（fork / new / resume 换会话）：dispose 旧实例（内核态随
 *   session 重建，防跨 session 重投），构造新实例，代理句柄内部 delegate 指向新
 *   实例——代理对象本体恒定，消费方持有的引用永不 stale。
 *
 * 显式 dispose（测试重置 / 生命周期终局）后：槽清空（getDeliveryPort 缺席），
 * 再次 bind 按新装配走（同 session 也不复用已 dispose 的实例）。
 */
export function bindDeliveryPort(host: DeliveryPortHost): DeliveryPortHandle {
  const slot = getSlot();
  const sessionId = host.sessionId();
  if (slot.instance && slot.sessionId === sessionId && !slot.instanceDisposed) {
    slot.instance.rewire(host);
    return slot.proxy!;
  }
  slot.instance?.handle.dispose();
  const instance = createPortInstance(host);
  slot.instance = instance;
  slot.proxy ??= createSlotProxy(slot);
  slot.sessionId = sessionId;
  slot.instanceDisposed = false;
  return slot.proxy;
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

// ─── 稳定代理（槽出站面）───────────────────────────────────

/**
 * 槽的稳定代理句柄：方法全部转发到 slot.instance 当前 delegate。bind 换 delegate
 * （跨 session 重建）或换接宿主（同 session rewire）都不换代理对象——消费方经
 * getDeliveryPort() 取到的引用在 bind / rebind / dispose 后仍可安全调用（disposed
 * delegate 的调用按各自缺席语义收口，见各分支）。
 */
function createSlotProxy(slot: DeliveryPortSlot): DeliveryPortHandle {
  const live = (): DeliveryPortHandle | undefined => slot.instance?.handle;
  return {
    deliver(envelope, opts) {
      const handle = live();
      // 槽已拆除（显式 dispose / reset 后的迟到持有者）：按 disposed 拒收——幂等键
      // 未登记，调用方可经 getDeliveryPort 重取后重提。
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
  };
}

// ─── 子系统装配（createPortInstance 的两个内聚子系统：collect 挂起）───
//
// createPortInstance 是装配壳：持提交侧闭包态（缓冲 / 幂等索引 / in-flight），
// collect 子系统经工厂构造、以 deps 注入读端口闭包态——宿主经 getter 出站时点读取
//（同 session 重绑换宿主后 collect 面随新宿主读写），缓冲面按引用共享。

/** 分桶计数落日志（host.logger 出口，诊断限流面归 logger）。 */
function emitBucketLog(host: DeliveryPortHost, bucket: keyof DeliveryPortMetrics, total: number): void {
  host.logger.warn(`delivery-port bucket [${bucket}]`, { detail: { total } });
}

/** collect 挂起子系统对端口闭包态的最小依赖集（result-collect 设计 §3.1②）。 */
interface CollectFaceDeps {
  /** 当前宿主（getter：同 session 重绑 rewire 后指向新宿主）。 */
  host(): DeliveryPortHost;
  state: DeliveryLogState;
  isDisposed(): boolean;
  warn(msg: string, err?: unknown): void;
  /** 解散等待集后未回执目的直通放行（进提交缓冲泵——边沿即投）。 */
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

  /**
   * 解散等待集；未收挂起条目直通出站（边沿即投——攒批窗已删，恢复 push 不再有
   * 任何窗口延迟）。直通走 routeDirect（进提交缓冲由泵逐条出站）。
   */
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
    dispose,
  };
}

// ─── 端口构造 ─────────────────────────────────────────────

/**
 * 构造投递端口实例（提交侧机制 + 回执订阅 + 差集重放 + 宿主换接缝）。
 * 事件订阅在构造期建立、dispose 时退订——构造即生效，不依赖调用方再接线。
 * 同 session 重绑经 rewire 换宿主（订阅重接、宿主引用更新），状态零重建。
 */
function createPortInstance(host: DeliveryPortHost): DeliveryPortInstance {
  const scan = scanDeliveryLog(host.readSessionEntries(), Date.now());
  const state = new DeliveryLogState(scan);
  const buckets: DeliveryPortMetrics = { settleRejected: 0, recoveryReplays: 0 };
  let disposed = false;
  /**
   * 当前宿主接线：同 session 重绑（rewire）换新宿主对象——旧 pi/ctx 在 session
   * 替换后 stale（pi invalidate 契约），换接后全部宿主调用（appendEntry /
   * sendMessage / entries 读 / logger）随新宿主。
   */
  let wiredHost = host;
  /**
   * 提交缓冲（落盘已完成，等待出站；仅在缓冲期持有，出站成功即摘、首败回队尾）。
   * 窗口攒批缓冲（mergeBuffer）已随攒批窗退役删除（§3.3.7③）——全部受理条目统一
   * 进本缓冲边沿即投，逐条出站（合批已删）。
   */
  const directBuffer = new Map<string, DeliveryLogRecord>();
  /**
   * 已受理 id 索引（deliver 幂等预检的一级判重；覆盖缓冲 / inFlight / 已终局全
   * 窗口——出站确认后条目离场，判重仍由本索引兜）。仅增量添加，无淘汰——量级 =
   * 每 session 通知总量（数十~数百）。
   */
  const seenIds = new Set<string>();
  /**
   * 已交递 pi、等待送达凭据的条目（attempted 语义）。sendMessage 成功返回即登记，
   * message_end 凭据命中终局后摘除。inFlight 条目不参与任何重发（pi 必达注入，
   * 重发 = 同条通知双投）；凭据最终未落地的条目由后续实例的差集重放兜底。
   */
  const inFlightIds = new Set<string>();
  /**
   * compaction 挂起标记（§3.8 提交侧等待的唯一判定源）：事件标记承载——
   * session_before_compact 置位 / session_compact / session_compact_failed 复位。
   * 不查 host.isIdle()：isIdle 复合「run 活跃」（须放行——sendMessage 入 pi steer
   * 队列不拒）与「compaction 进行中」（须挂起——triggerTurn 分支会与 compaction
   * 并发起新 run）两态，复合语义会误挂 run 活跃期的通知（run 结束不产生
   * session_compact，挂起成员可能永不唤醒）。
   */
  let compacting = false;
  let idSeq = 0;

  function warn(msg: string, err?: unknown): void {
    wiredHost.logger.warn(msg, err === undefined ? undefined : { error: toErrorMessage(err) });
  }

  // ─── 事件订阅（构造期建立 / rewire 重接 / dispose 退订）─────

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

  /**
   * 同 session 重绑的宿主换接：退订旧宿主订阅（旧 runner 消亡后旧订阅即死）+
   * 经新宿主重接 + 宿主引用更新。状态（缓冲 / 幂等索引 / inFlight / 终局列）零
   * 重建——重绑双投窗口随「不重建」结构性消除。
   */
  function rewire(nextHost: DeliveryPortHost): void {
    if (disposed) return;
    unsubscribeAll();
    wiredHost = nextHost;
    subscribeAll();
  }

  /**
   * compaction 开始边沿：挂起标记置位（此后整缓冲挂起 + 出站前检查拒发，直至
   * 终态边沿复位）。manual /compact / threshold / overflow recovery 全 trigger 在
   * 此收尾（pi 两路发射点：manual compact 与 auto compaction）。
   */
  function onBeforeCompact(): void {
    if (disposed) return;
    compacting = true;
  }

  /**
   * compaction 终态边沿（成功/失败同一处理）：挂起标记复位 + 缓冲挂起成员重放 +
   * 首败留队条目重投尝试。失败边沿同样唤醒（失败也要尝试恢复；失败可见性归
   * 日志）。复位先于放行——挂起预检读本标记。
   */
  function onCompactionEdge(): void {
    if (disposed) return;
    compacting = false;
    try {
      pumpDirect();
    } catch (err) {
      warn("delivery-port post-compaction dispatch failed", err);
    }
  }

  /** settled 边沿：首败留队条目的重投触发（事件驱动，无定时器）。 */
  function onAgentSettled(): void {
    if (disposed) return;
    try {
      pumpDirect();
    } catch (err) {
      warn("delivery-port settled-edge dispatch failed", err);
    }
  }

  /**
   * 送达凭据边沿（'details-id'）：注入消息落 transcript 时 pi 同栈 emit message_end
   * （探针 V2：注入时点即发 message_end 并写 custom_message entry）。事件 message
   * = 注入的 custom 消息本体（role:"custom" + customType + details）。命中判定锚定
   * 磁盘事实（entry 已写），本边沿只是「证据到达」的触发点。
   *
   * 逐 id 驱动终局：单条消息 details.deliveryId / 历史批形态消息 items[].deliveryId
   * （旧 session 兼容读，delivery-log 逐项展平）终局写一次且仅写未终局的在册条目。
   * 证据先登记再写终局（deliveredIds 增量集先登记——事件与 entry 写入同栈，登记即
   * 事实）；终局 appendEntry 抛错 = 持久终局未写入 → ackedIds 不登记（条目留
   * delivered 证据列，差集重放不重投——「已送达未 ack」用例锚）。
   */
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
        // 非在册 id（v1 存量已投递条目 / 上一 port 实例的条目）终局幂等 no-op；
        // 已终局重入同样跳过（写一次且仅写一次）。
        if (state.ackedIds.has(id)) continue;
        if (!state.outbox.has(id)) continue;
        try {
          wiredHost.appendEntry(ACK_CUSTOM_TYPE, { v: DELIVERY_PORT_ACK_VERSION, id });
        } catch (err) {
          // 磁盘权威序：持久终局未写入 → 内存终态不登记（条目留守非终态列，恢复后
          // 可能重投，at-least-once 显式接受），错误不向 pi 事件循环传播。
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
    // 幂等预检（一级判重，全窗口：缓冲 / inFlight / 已终局命中即吞）。通知域送达
    // 事实 = transcript custom_message entry，跨实例排除由 recover 差集重放承载。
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

  /** 受理后路由（collect 挂起分流 → 边沿即投）：挂起条目已落盘（persistOutboxRecord
   * 成功在前）——崩溃后差集重放按未投递重投。 */
  function routeAcceptedDelivery(
    id: string,
    record: DeliveryLogRecord,
    collectKeys: readonly string[] | undefined,
  ): void {
    // collect 挂起分流（result-collect 设计 §3.1②，先于放行）：键集 ∩ 在途
    // 等待集 ≠ ∅ → 挂起缓冲（不进出站管线，push 读面零感知）+ 唤醒等待器；否则
    // push 现状零变化。分流命中 debug 留痕：挂起条目对 push 读面（对话流/事件流）
    // 完全不可见，无留痕时「受理成功但消息未出站」无从与下游断裂区分（A15 排障
    // 9 回合迷路于此）。
    if (collectKeys !== undefined && collectKeys.length > 0 && collectFace.hasWaiterFor(collectKeys)) {
      wiredHost.logger.debug("delivery-port accepted entry suspended by collect waiter (redelivery deferred until consume/collectRelease)", {
        detail: { id, collectKey: [...collectKeys] },
      });
      collectFace.suspend(id, record);
      seenIds.add(id);
      return;
    }
    // 边沿即投（唯一路由）：落盘受理的条目直接进提交缓冲，泵逐条出站。
    directBuffer.set(id, record);
    seenIds.add(id);
    pumpDirect();
  }

  // ─── 出站泵（逐条；compaction 双检查）──────────────────────

  /**
   * 提交缓冲逐条出站。首败即停：单条 sendMessage throw → 记录回队尾（retain）+
   * 本回合停止（失败成因对同批成员通常同样成立，立即重投会形成同步失败循环），
   * 重投触发 = settled 边沿 / compaction 唤醒 / flush / 新提交（事件驱动）。
   *
   * compaction 双检查保留：① 泵入口缓冲挂起（常态路径，提交前统一预检）；
   * ② 逐条出站前再查一次标记（覆盖提交同步链与 compaction 边沿交叠的残余窗口）。
   * inFlight 条目（已交递 pi）不在缓冲，结构性排除于重发之外。
   */
  function pumpDirect(): void {
    if (disposed || directBuffer.size === 0) return;
    if (compacting) return; // 双检查①：compaction 等待，整缓冲挂起（终态边沿复位 + 唤醒）
    while (directBuffer.size > 0 && !disposed) {
      if (compacting) break; // 双检查②：出站时点检查（提交同步链与边沿交叠的残余窗口）
      const rec = directBuffer.values().next().value;
      if (rec === undefined) break;
      directBuffer.delete(rec.id);
      try {
        wiredHost.sendMessage(toOutboundMessage(rec), { deliverAs: rec.timing, triggerTurn: true });
      } catch (err) {
        // 注入类失败不吞咽（§3.7 失败行）：计数 + 留痕 + 记录回队尾（retain 留队，
        // 通知域安全侧——不丢不重），本回合即停。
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

  /**
   * 差集重放：扫投递日志 −（已送达 ∪ ack）差集 → 重入提交缓冲 → 边沿即投。
   * 幂等：本实例已受理（缓冲 / inFlight / 已终局）的 id 不重建——同 session 重绑
   * （rewire 复用）后条目已在 seenIds，recover 幂等零动作；重放条目经分组缓冲逐条
   * 出站（合批已删，一条目一次注入）。
   *
   * @returns 重放条数。
   */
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
      // 立即尝试投递（重放即边沿，无窗口等待）。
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
    // 时间戳段（进程墙钟，不随实例重置）保证跨实例唯一：session 替换 / 重启重建
    // 实例后 idSeq 归零，纯序号会与同 session 历史条目（fork / resume 复制 entries）
    // 已终局的 dp-N 撞 id——同 id 再 deliver 走 seenIds 判重（新实例索引已播种历史
    // 条目）静默吞通知。序号段区分同实例同毫秒内的多条提交。
    return `dp-${Date.now().toString(ID_TIMESTAMP_RADIX)}-${idSeq}`;
  }

  // ─── collect 挂起子系统（result-collect 设计 §3.1②；实现见 createCollectFace）───
  // routeDirect = 解散等待集后未回执目的直通放行（进提交缓冲由泵逐条出站）。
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

  // 事件订阅在 collect 子系统就绪后建立（构造期生效，回调可达全部闭包态）。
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
  };
  return { handle, rewire };
}

/**
 * 公开构造：单实例投递端口（测试 / 非槽装配用；生产装配走 bindDeliveryPort）。
 * 命名避开内核构造器词形（通知域已去内核适配，entry 日志即状态机）。
 */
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

/**
 * 投递日志记录 → 出站消息：注入前统一写 details.deliveryId（§3.3 送达凭据词条：
 * 身份由注入端附加，业务字段保持原样——details 其余字段不改动）。payload.kind 是
 * 内层判别字段，不出站（pi 注入通道消息无 kind）。
 */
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

/** 运行时增量维护的投递日志状态（构造期全量基线 + 终局/送达增量；磁盘日志为权威，
 *  本对象只是增量投影）。 */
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
