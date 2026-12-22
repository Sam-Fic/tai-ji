/**
 * session.delivery state topic 装配（投递所有权内核 u3a；设计 §3.3 D5/D7/D9② + 计划 u3a 行；
 * 消息域收敛：两态派生重写帧装配）。
 *
 * 职责两面：
 * 1. **帧 DTO 装配**：内核条目 → 协议帧条目 `{messageId, preview, state, lane, intent}`。
 *    数据来源 = registry `deliveryProjection(sessionId)`（outbox pending 全量 ∪ 内核 active
 *    去重 + delivered 最近 50 条；outbox-only 记录的 attempted/lastError 取 outbox 记录）——flushOutbox
 *    在 deferredVerify 窗跳过的已受理记录仍在帧内；registry 缺席时回落 handle
 *    `projection()`。全量视图/内部结构不进帧。state 由两态 + attempted/lastError 派生
 *    wire 四态（见 frameStateOfEntry，唯一状态源 = 条目字段，不引入第二状态源）；
 *    本文件只做形态转换，**不重实现窗口/过滤**（双定义即漂移源）。
 * 2. **变更驱动发布**（D7/G3）：内核 `onChange` 订阅（条目创建/迁移/终态）→ 发布一帧全量快照。
 *    **禁止轮询**——帧是 last-value 语义，每次变更发一帧即收敛；稳态额外成本 = O(1)/变更。
 *
 * state topic 登记（TOPIC_TABLE / STATE_TYPE_KEY_MAP）在 services/message-bus/message-bus.ts：
 * last-value 快照 + 不入 ring（断连重连 / 切回 session 经 subscribe 的 stateSnapshot 回放恢复，
 * V5/G2 的「队列区自动恢复」即此语义）。本文件是运行侧装配点，登记表只认类型不认装配位置。
 *
 * 零抛错（对齐 outbound-frame-guard 哲学）：帧派生视图是展示侧辅助通路——装配失败不得拖垮
 * delivery.* RPC 的受理回执与 session.subscribe 主链（降级 = 本帧不发 + warn 留痕，
 * 下一变更/下一次装配入口自动重试）。
 *
 * 生命周期：订阅随「内核运行时已存在」的 session 建立（不创建运行时——只读装配不得引入
 * 额外订阅副作用）；运行时消失（session 销毁）→ 下一次同 sid 装配入口自动解绑，
 * 且 server 侧 onSessionDestroyed 主动 release（见 SessionMessageHandler.releaseDeliveryTopic）。
 */
import type { DeliveryFrameEntry, ServerMessage } from '@taiji/shared'
import { DELIVERY_PREVIEW_MAX_CHARS, stripDeliveryMarkers } from '@taiji/shared'
import type { DeliveryEntriesProjection, DeliveryEntry, DeliveryHandleV2, DeliveryLane } from '@zhushanwen/session-delivery'
import type { IMessageBus } from '../services/message-bus/message-bus.js'
import type { SessionDeliveryRegistry } from '../services/session/session-delivery-registry.js'

/**
 * 剥除投递标记（展示/草稿恢复侧）= @taiji/shared 唯一实现（msg-pipeline-debloat D5-2
 * 统一：shared revoke-restore 的宽松剥除——剥标记本体 + 紧邻单个前导换行，不 trimEnd，
 * 用户尾换行保留）。本模块再导出维持既有 import 路径（session-message-handler 与
 * transport 测试），本地无第二份剥除正则。宽松形态依据 = ADR-0077（判定严格 /
 * 剥除宽松——m- 收养条目标记与残缺形态同样剥净，统一实现不收严）。
 */
export { stripDeliveryMarkers }

/**
 * 内核条目 → wire 四态派生（消息域收敛版）：内核两态（pending/delivered，outbox「有记录
 * = 未送达」的内存投影）+ attempted/lastError 字段派生 wire 四态，**唯一状态源 = 内核
 * 条目/outbox 记录字段本身，不引入第二状态源**：
 * - delivered：已送达（outbox 无记录 / pi user entry marker 命中的投影）。
 * - failed：pending 且 lastError 在（首败留队上报的可见面；重投受理成功后内核清除
 *   lastError，派生自然回到 queued/delivering）。
 * - delivering：pending + 已交通道（attempted）。
 * - queued：pending + 未交通道（受理起点）。
 *
 * 全域函数（不返回 null）：两态收敛后无 cancelled 之类不进帧的条目，投影内每个条目
 * 都可派生出恰一个 wire 态。
 */
export function frameStateOfEntry(entry: DeliveryEntry): DeliveryFrameEntry['state'] {
  if (entry.state === 'delivered') return 'delivered'
  if (typeof entry.lastError === 'string' && entry.lastError !== '') return 'failed'
  return entry.attempted === true ? 'delivering' : 'queued'
}

/** 内核投递路径 → 帧投递路径（D1；同款编译期对齐表，三值全键）。 */
const FRAME_LANE_OF: Readonly<Record<DeliveryLane, DeliveryFrameEntry['lane']>> = {
  direct: 'direct',
  steer: 'steer',
  queued: 'queued',
}

/** 内核投递路径 → 帧投递路径（编译期对齐检查经 {@link FRAME_LANE_OF} 全键覆盖）。 */
export function frameLaneOf(lane: DeliveryLane): DeliveryFrameEntry['lane'] {
  return FRAME_LANE_OF[lane]
}

/** 帧条目 preview（D5：展示派生视图字段，**禁止当全文消费**——草稿恢复走 cancel/drain reply 全文）。 */
export function deliveryPreview(text: string): string {
  return stripDeliveryMarkers(text).trim().slice(0, DELIVERY_PREVIEW_MAX_CHARS)
}

/**
 * 派生视图 → 帧条目数组（保持内核序：活跃条目 FIFO → delivered 窗口，u3c 队列区按帧序渲染）。
 * 模块私有：唯一消费点是本文件 publish（帧装配封闭在 topic 装配层）。
 */
function deliveryFrameEntries(projection: DeliveryEntriesProjection): DeliveryFrameEntry[] {
  return projection.entries.map(toFrameEntry)
}

function toFrameEntry(entry: DeliveryEntry): DeliveryFrameEntry {
  return {
    // [消息域重构] wire 字段名已收口为 messageId（值 = 内核条目 id = runtime messageId）
    messageId: entry.id,
    preview: deliveryPreview(entry.payload.content),
    state: frameStateOfEntry(entry),
    lane: FRAME_LANE_OF[entry.lane],
    // B1 透传（内核已定型 msg.intent ?? config.intent）：timing 徽标数据源，lane 不冒充 timing（§10.12）
    intent: entry.intent,
  }
}

/** 装配依赖（全部按调用时刻读取：bus 可后置注入，registry 由组合根 setServices 注入）。 */
export interface SessionDeliveryTopicDeps {
  getRegistry(): SessionDeliveryRegistry | undefined
  getBus(): IMessageBus | undefined
  nextPushId(): string
}

/**
 * session.delivery 帧发布器（per-session onChange 订阅管理 + 全量快照发布）。
 *
 * 线程模型：JS 单线程——`sync()` 与 onChange 回调都在事件循环内串行执行，无并发写侧；
 * 帧发布顺序 = 内核变更顺序（last-value 语义下只有最新帧有意义）。
 */
export class SessionDeliveryTopic {
  /** sessionId → 已装配的（内核句柄身份 + 退订函数）；句柄变更（session 重建）即重装。 */
  private readonly wired = new Map<string, { handle: DeliveryHandleV2; unsub: () => void }>()
  /** 运行时创建事件订阅守卫（一次性；registry 测试替身无该事件时缺省零行为）。 */
  private runtimeCreatedWired = false

  constructor(private readonly deps: SessionDeliveryTopicDeps) {}

  /**
   * 装配入口（幂等；唯一调用点 = session.subscribe，msg-pipeline-debloat D4-4 单发收敛：
   * delivery.* RPC 入口不再 sync——后续变更只经 onChange 单发，常态零重发）：确保该 session
   * 的 onChange 订阅在位，并立即发布一帧全量快照（首配快照，[HISTORICAL] 约束 7 主动拉取
   * 机制——覆盖「订阅建立前的内核变更」缺口，帧是全量快照，后发即权威）。
   *
   * 零抛错：装配/发布异常 warn 留痕后返回（见文件头「零抛错」）。
   */
  sync(sessionId: string): void {
    try {
      const registry = this.deps.getRegistry()
      if (!registry) return
      this.ensureRuntimeCreatedWiring(registry)
      const handle = this.resolveHandle(registry, sessionId)
      if (!handle) {
        // 运行时不存在（未创建 / 已 dispose）：解绑残留订阅，不创建运行时（只读装配零副作用）
        this.release(sessionId)
        return
      }
      const existing = this.wired.get(sessionId)
      if (!existing || existing.handle !== handle) {
        existing?.unsub()
        this.wired.set(sessionId, { handle, unsub: handle.onChange(() => this.publish(sessionId, handle)) })
      }
      this.publish(sessionId, handle)
    } catch (e) {
      // best-effort 降级：帧是展示侧辅助通路，装配失败只跳过本帧（不改投递语义、不谎报 RPC 结果），
      // 下一变更 / 下一次装配入口自动重试；warn 留痕（见文件头「零抛错」）。
      console.warn('[session-delivery-topic] sync failed (frame skipped; retried on next change/entry)', sessionId, e)
    }
  }

  /**
   * 运行时创建事件接线（chat-flow-consistency D3 修复，一次性）：sync 早于运行时存在被调
   * （建会即订阅 → 首个 delivery.submit 才建运行时）时本方法先于 resolveHandle 挂好创建
   * 事件——运行时创建点尾接本 session 的 sync，消解「首订阅早于内核创建 → 整生命周期零帧」
   * 缺口。订阅在首次 sync 时完成，无组合根接线改动。
   */
  private ensureRuntimeCreatedWiring(registry: SessionDeliveryRegistry): void {
    if (this.runtimeCreatedWired) return
    this.runtimeCreatedWired = true
    registry.onRuntimeCreated?.((sessionId) => this.sync(sessionId))
  }

  /** 解绑单 session 订阅（session 销毁 / 运行时消失）。幂等。 */
  release(sessionId: string): void {
    const existing = this.wired.get(sessionId)
    if (!existing) return
    this.wired.delete(sessionId)
    try {
      existing.unsub()
    } catch (e) {
      // 退订失败无恢复动作（句柄已 dispose 形态）——留痕不抛
      console.warn('[session-delivery-topic] unsubscribe failed', sessionId, e)
    }
  }

  /** 内核运行时存在性判定（非创建性查询 getDelivery；undefined = 无运行时，不创建——只读装配零副作用）。 */
  private resolveHandle(registry: SessionDeliveryRegistry, sessionId: string): DeliveryHandleV2 | undefined {
    return registry.getDelivery(sessionId)
  }

  /** 发布一帧全量快照（派生视图 → 帧 DTO）；bus 缺省静默跳过（与既有 publish 点 null-safe 惯例一致）。 */
  private publish(sessionId: string, handle: DeliveryHandleV2): void {
    const bus = this.deps.getBus()
    if (!bus) return
    const projection = this.deps.getRegistry()?.deliveryProjection(sessionId) ?? handle.projection()
    const entries = deliveryFrameEntries(projection)
    const frame: ServerMessage<'session.delivery'> = {
      type: 'session.delivery',
      id: this.deps.nextPushId(),
      payload: { sessionId, entries },
    }
    bus.publish(sessionId, frame)
  }
}
