/**
 * SessionDeliveryRegistry — runtime 侧统一投递内核适配（文本投递路径；统一消息投递重构设计
 * §3.6：v2「本地队列持有 + 忙闲门禁」切换为 **v3 受理即出站**）。
 *
 * 职责四面（unified-delivery §3.6 逐行）：
 * 1. **受理即出站**（§3.6 退役行）：文本受理即 `prompt(streamingBehavior=timing)` 出站
 *    ——pi 唯一队列忙时带 streamingBehavior 的 prompt 直接入队不拒（源码核实
 *    agent-session.js:1515-1524），无本地排队语义。内核装配即受理即出站（忙闲门禁与
 *    合批窗口不存在的唯一形态）；v2 bash / settling 持有判定随队列退役；**compaction
 *    持有保留**——pi 硬拒绝一切 prompt（agent-session.js:1498-1500）是唯一提交侧等待
 *    状态，等 compaction_end 边沿重提。
 * 2. **port 适配**（内核对外的唯一接口 DeliveryPort）：send = 真正的 pi 交接点——ensureActive
 *    → skill 注入 → occupancy 'dispatching' 前置换位（prompt 发起前，仅空闲时）→
 *    prompt(streamingBehavior) → 记账置位（lastActiveAt + workspace.record best-effort）。
 *    **pi 词汇（streamingBehavior / clear_queue / queue_update）封闭在本文件**，内核包保持零依赖。
 * 3. **在途登记 + 两阶段回执**（§3.6 升级行 / D2）：受理登记（prompt 受理即 confirmAccepted
 *    转 in-flight）→ 送达 = pi `message_end(user)` 文本命中裸标记 → `confirmDelivered(id)`
 *    关闭；终局判重三级（在途 → 终局索引 → 持久记录，v3 内核）。在途登记表是 GUI
 *    session.delivery 状态帧的状态源（功能等价替换 v2 队列状态，帧装配在 transport 层保持）。
 * 4. **对账器 Reconciler**（D3，文本投递路径保留）：四触发点（agent_settled / compaction_end /
 *    abort 完成 / pi restored，全事件驱动）→ 条件「空闲 + pi 槽位非空」→ `clear_queue` 全收
 *    → 三分处置（自有条目回队首重投 / 带标记无记录条目按 transcript 扫描重建 / 无标记
 *    外来文本收养）。撤销两段式编排（clear_queue 全收 + 三分处置 + transcript 校验）、
 *    resync、notify-once 债权桥、disposition 受理终局全部保持行为不变（§3.6 保持行）。
 * 5. **磁盘投递记录**（§3.8 文本行，波 4；v13.1 B 档目录改名 delivery-records）：
 *    受理前 persist（内核经 config.store 驱动，本层经 deps.createDeliveryStore 装配磁盘
 *    实现）→ 终局 delivered/cancelled 后 ack（写 settled 行，单调累积；读侧旧 ack 行兼容）
 *    → reattach / pi 重生后 `'pi-restored'` 对账尾部重放（replayDeliveries，v13.1）：
 *    `loadAll` 读磁盘全量记录 → 会话记录裁决（id 精确匹配，终局行不蒙住裁决 T9）→
 *    命中 markOk 销账 / 未命中补投（每承诺每进程至多一次，直投通道入队不 abort）。
 *    segments 快照经磁盘 meta 行补记跨重启存活（撤销编排的全文 segments 返回在重启后成立）。
 *
 * 单例约束（§3.4）：同 sessionId 必须复用同一 handle——多 handle 并发投递竞态无保护。
 * [HISTORICAL] sd-u6 完成回流曾复用本注册表；notify-once 废弃 CompletionBackflow 后回流路径
 * 消失，禁止自行 createDelivery 的单例约束仍由现行消费方（session_manager send 排队 /
 * create 直投 / landing 首发）共守。
 *
 * 装配纪律（MF-1-7 收编后终态）：本注册表由组合根（index.ts）创建后经
 * SessionService.setDeliveryRegistry 后置注入消费方（MessageDispatcher / RevokeOrchestrator）
 * ——依赖在构造签名/setter 上可见，无进程内活动槽（装配槽范式已退役）。
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { countUnsettledRecords, createDelivery, createDiskDeliveryStore, corruptQuarantineInfoOf, corruptQuarantineTargetOf, DELIVERY_RECORDS_DIRNAME, DeliveryAckPersistError, DeliveryReclaimError, deliveryRecordsFileName, DiskStoreReadError, assessCorruptLines, withCorruptLineQuarantine } from '@zhushanwen/session-delivery'
import { isRegularFileSync, specialFileKindOf } from '@zhushanwen/extension-protocol/fs-guard'
import type { DiskStoreLoadAllResult, SendReceipt } from '@zhushanwen/session-delivery'
import type {
  CustomPayload,
  DeliveryCancelResult,
  DeliveryEntriesFull,
  DeliveryEntry,
  DeliveryEntryState,
  DeliveryHandleV2,
  DeliveryIntent,
  DeliveryLane,
  DeliveryMessage,
  DeliveryOverwriteOutcome,
  DeliveryMeta,
  DeliveryPayload,
  DeliveryReceiptAnchor,
  DeliveryStore,
  DeliveryStoreRecord,
  TextPayload,
} from '@zhushanwen/session-delivery'
import type { Segment } from '@taiji/shared'
import { markerLiteral, MSG_ID_TAG_RE, SKILL_MARKER_TAG, isMessageClientUuid } from '@taiji/shared'
import { userKeyRegistry } from './user-key-registry.js'
import { SESSION_MANAGER_CROSS_SEND_CUSTOM_TYPE } from '@zhushanwen/extension-protocol'
// [chat-flow-consistency D1 采用 2] 「回合进行中」判定集合唯一函数读口（settling 纳入 steer）
import { isActiveTurnPhase } from '@taiji/shared'
import { getDataDir } from '@taiji/shared/paths'
import type { IPiEngine } from '../ports/pi-engine.js'
import type { IManagedSessionView } from './types.js'
import { isGeneratingTurn } from './types.js'
import { LateBoundSkillSource, SkillInjector } from './skill-injector.js'
import { publishSkillNotices } from './skill-notice-publisher.js'
import type { IMessageBus } from '../message-bus/message-bus.js'
import {
  applySessionOccupancyTransition,
  userStoppedGate,
} from './event-interpreter.js'
import { extractExtensionCommandNames, extractSkillTemplateCommandNames, matchCommandName } from '../../infra/pi/pi-protocol.js'
import type { InputDisposition } from '../../infra/pi/pi-protocol.js'
import { classifyPromptRejection, type PromptRejectionReason } from '../../infra/pi/pi-rejection.js'

/** 组合根注入的装配材料（全部窄签名，测试可 mock） */
export interface SessionDeliveryDeps {
  /** 读 session 运行时状态标志（lane 判定 + 持有判定 + 置位副作用） */
  getSession(sessionId: string): IManagedSessionView | undefined
  /** pi 死则 restore 拉起（D7 保留：投递可达性前提） */
  ensureActive(sessionId: string): Promise<IPiEngine>
  /** agent_settled 多播订阅（组合根 agentSettledListeners；返回退订函数） */
  subscribeAgentSettled(cb: (sessionId: string) => void): () => void
  /** 最近工作区记账（D7 保留：best-effort，调用方不感知失败） */
  recordWorkspace(cwd: string): void
  /** MessageBus 当前值（skillNotice 广播 + 投递失败 message.error 用） */
  getMessageBus(): IMessageBus | null
  /** 当前文件水位（skill notice 的 afterOrdinal 锚点）。 */
  getWatermark?(sessionId: string): number | undefined
  /**
   * 整表会话列表广播（remote-use-mobile-v2 §6.3 fallback）：prompt 受理（deliverOne 尾部
   * markSessionActive 后）补发既有 config.sessions 帧——未读信号的「新投递」触发源
   * （客户端 lastActiveAt diff 消费）。缺席（未注入）= no-op，既有测试装配零变化。
   * 生产 = 组合根传 server.broadcastSessionList。
   */
  broadcastSessionList?(): void
  /**
   * 磁盘投递记录 store 装配（§3.8 波 4，每 session 一个实例）：返回 undefined = 无持久化存储的一侧
   * （v2 行为，既有测试装配缺省零变化）。生产 = 组合根传 createDiskDeliveryStoreForSession；
   * 测试可注入内存替身或 undefined。
   */
  createDeliveryStore?(sessionId: string): DeliveryStore | undefined
  /**
   * 终态上报馈送（per-message、meta 原样透传）；缺席（未注入）= 字段缺省，内核行为零变化。
   * v13.1 D3/D9 语义更新：本回调**只承载上报面**——'delivered'/'rejected' 不再驱动债权
   * 状态迁移（markInjected 锚移执行派发 = onDispatchAccepted；首败留队后 rejected 不再
   * disarm）。债权裁决体 settleDeliveryReceipt 已退役。
   */
  onSettledMessage?: (sessionId: string, msg: DeliveryMessage, outcome: 'delivered' | 'rejected') => void
  /**
   * 执行派发成功回调（v13.1 D3 注入锚）：消息实际进入目标执行通道（prompt /
   * sendCustomMessage 被 pi 受理）后触发，每条派发恰一次。组合根桥接
   * claimLedger.markInjected（meta.notifyId/parentSid）——受理（内核 accept）不再注入。
   * 缺席（未注入）= 零行为（债权锚定退化由装配方负责）。
   */
  onDispatchAccepted?: (sessionId: string, msg: DeliveryMessage) => void
  /**
   * 目标会话归档判定（v13.1 重放开关表「目标已归档」行）：true = 重放跳过该 target 并
   * 上报未结清数。缺席（未注入）= 视为未归档（跳过判定退化为「未挂载 return」）。
   */
  isSessionArchived?: (sessionId: string) => boolean
  /**
   * [v13.1 D1a] 归档执行体（close 的归档动作）：组合根注入 ArchiveService.archive——
   * 与 GUI `session.archive` / agent 工具同链（搬移 + 簿记 + 进程收尾）。
   * 缺席（测试装配）= closeTarget 只做分流与承诺计数，不执行归档（调用方自持）。
   */
  archiveTarget?: (sessionId: string) => Promise<void>
}

// ── 磁盘投递记录生产装配（组合根唯一调用点；波 4 §3.8 文本行） ──────────────

// 磁盘投递记录目录段 / 文件名实现在 session-delivery 单源（DELIVERY_RECORDS_DIRNAME /
// deliveryRecordsFileName，见上方 import）：`<getDataDir()>/delivery-records/` 是跨进程磁盘
// 契约——扩展宿主 close 计数端口读同一目录，字面量镜像会在对拍外漂移（[DR-9] 装配方
// 同步采用文件名单源，转义公式不再本文件手拼）。旧目录名
//（v13.1 B 档改名前的历史形态；启动 rename 的一次性迁移源）仍是本装配层私有的迁移细节。
const LEGACY_DELIVERY_OUTBOX_DIRNAME = 'delivery-outbox'

/**
 * 生产磁盘投递记录 store（组合根 createDeliveryStore 装配值）：每 session 一个 JSONL 文件，
 * 路径经 getDataDir() 动态推导（禁硬编码绝对路径）。fs 适配 = node:fs 四操作。
 *
 * B 档启动迁移（幂等）：若见旧 delivery-outbox/ 且新目录不存在，整目录 rename 为
 * delivery-records/（纯进程内一次性逻辑——目录名历史不涉行型变化，行内旧 ack 行由内核
 * 读侧兼容承接）。rename 无法执行（跨设备 / 权限）或新目录已存在使 rename 跳过时，旧文件
 * 作为**只读前置层**传入内核（legacyFile）——旧目录仍可读一版，新写入只落 delivery-records/。
 */
// [C05-3] 非常规文件（FIFO/socket/device）不打开不挂起：读路径 lstat 前置检查（含
// legacyFile 前置层），命中即改用 fail-visible 非阻塞替身 store（读 = 全量读显式分型上抛
// [DR-7]、写 = 显式失败携带文件形态与恢复动作），投递流程对该 target 可见降级，不阻塞
// 全局（readFileSync 打开 FIFO 会永久挂起且无墙钟可依，ADR-0190——唯一防线 = 打开前
// lstat）。判别与形态名词词表 = extension-protocol fs-guard 单源（[DR-9] 三份同构 helper
// 收敛，本文件不再自持）。

/**
 * [C05-3] 非常规文件替身 store：读 = fail-visible 显式分型上抛（[DR-7] 同族「不可读」
 * 与 chmod 000 同形态：close 计数省略 pending 不虚构 0、重放上报不补投——不建模「合法
 * 空态」断言无记录）；写 = 显式失败（D8 拒收面——承诺不可落入无法读取的存储，回执携带
 * 文件形态与恢复动作）；故障本体在装配时 warn 一次（含形态与恢复动作）。
 */
function createNonBlockingDeliveryStoreStub(path: string, kind: string): DeliveryStore {
  const detail = `delivery records path is not a regular file (${kind}): ${path}; 恢复动作：移除或替换该 ${kind} 后重启会话进程`
  console.warn(`[session-delivery] ${detail}`)
  const refuse = (op: string): Error => new Error(`${op} refused: ${detail}`)
  // attachSegments 为 DiskDeliveryStore 实现侧扩展（非端口成员）：替身按同形携带
  //（segmentsWriterOf 结构化收窄探测到即写失败 fail-visible，与真实 store 形态对齐）。
  const stub: DeliveryStore & { attachSegments(id: string, segments: readonly unknown[]): void } = {
    persist() {
      throw refuse('persist')
    },
    ack() {
      throw refuse('ack')
    },
    discard() {
      throw refuse('discard')
    },
    loadUndelivered: () => [],
    loadTerminalIds: () => [],
    hasTerminal: () => false,
    // [DR-7] 全量读不再建模「合法空态」：非常规文件 = 记录不可读（未知），显式分型上抛
    //——消费方 countUnsettledOf catch → undefined（close 回执省略 pending，不虚构 0）、
    // replayDeliveries catch → 上报不补投，与 chmod 不可读同形态。
    loadAll(): DiskStoreLoadAllResult {
      throw new DiskStoreReadError(path, new Error(`non-regular file (${kind})`))
    },
    markOk() {
      // ok = 可丢加速索引（disk-store 同口径）：写失败不上抛
    },
    attachSegments() {
      throw refuse('attachSegments')
    },
  }
  return stub
}

export function createDiskDeliveryStoreForSession(sessionId: string): DeliveryStore {
  const dataDir = getDataDir()
  const dir = join(dataDir, DELIVERY_RECORDS_DIRNAME)
  const legacyDir = join(dataDir, LEGACY_DELIVERY_OUTBOX_DIRNAME)
  if (existsSync(legacyDir) && !existsSync(dir)) {
    try {
      renameSync(legacyDir, dir)
      console.warn('[session-delivery] legacy delivery-outbox/ renamed to delivery-records/, sid=', sessionId)
    } catch (e) {
      // rename 失败（跨设备等）不阻断装配：旧目录原样保留，记录经下面 legacyFile 只读兼容层
      // 继续可读（不静默丢历史记录，避免已送达承诺重投）。
      console.warn('[session-delivery] legacy delivery-outbox/ rename failed (kept as read-only legacy), sid=', sessionId, e)
    }
  }
  const fileName = deliveryRecordsFileName(sessionId) // [DR-9] 文件名单源（跨进程磁盘契约，不再手拼转义公式）
  // 兼容读（B 档一版）：旧目录仍在（rename 失败，或新目录已存在使 rename 跳过）时，
  // 旧文件作为只读前置层参与加载；写入恒落新目录（legacyFile 零改写）。
  const mainFile = join(dir, fileName)
  const legacyRaw = existsSync(legacyDir) ? join(legacyDir, fileName) : undefined
  // [C05-3] 读路径 lstat 前置检查（主文件与 legacyFile 前置层同防）：非常规文件不打开。
  if (existsSync(mainFile) && !isRegularFileSync(mainFile)) return createNonBlockingDeliveryStoreStub(mainFile, specialFileKindOf(mainFile)) // [C05-3] FIFO lstat 前置门（删则 readFileSync 挂死无墙钟）
  const legacyNonRegular =
    legacyRaw !== undefined && existsSync(legacyRaw) && !isRegularFileSync(legacyRaw)
  if (legacyNonRegular) {
    console.warn(
      `[session-delivery] legacy delivery records path is not a regular file (${specialFileKindOf(legacyRaw as string)}): ${legacyRaw as string} — legacy layer skipped（恢复动作：移除该非常规文件后重启会话进程）`,
    )
  }
  const legacyFile = legacyNonRegular ? undefined : legacyRaw
  return createDiskDeliveryStore({
    fs: { existsSync, mkdirSync, readFileSync, appendFileSync },
    dir,
    file: join(dir, fileName),
    ...(legacyFile === undefined ? {} : { legacyFile }),
    log: (message, err) => console.warn(message, 'sid=', sessionId, err ?? ''),
  })
}

/** 提交入参（delivery.submit / message.send 适配器共用） */
export interface DeliverySubmitInput {
  /** 用户原文（出站裸标记由本层附加，调用方不拼投递标记） */
  content: string
  /** shared 形状图片附件（{data;mimeType}；undefined 时不带键） */
  images?: Array<{ data: string; mimeType: string }>
  /** 客户端幂等 id（renderer 乐观气泡 id `u-<uuid>`；缺省由本层生成——老协议无 uuid 调用方） */
  clientUuid?: string
  /** 投递意图（缺省 interrupt-at-turn-boundary；'after-run' = followUp 投递路径） */
  intent?: DeliveryIntent
}

/** 提交回执（delivery.submit reply 的 runtime 侧形状；state/lane 由 u3a 映射为帧条目字段） */
export interface DeliverySubmitResult {
  clientUuid: string
  state: DeliveryEntryState
  lane: DeliveryLane
  /**
   * 无标记条目标志（协议字段名沿用 isCommand：前端契约 = 对该条目不挂 30s 空窗计时器，
   * G3③/U2⑤；技能/芯片通路并入后值为「无标记出站条目（命令/技能）」——向后兼容可选
   * 字段）。true = 前端 pendingSend 30s 空窗计时器不挂表；收尾凭据 = session.
   * deliveryHandled 终局通知（disposition 受理终局）或错误回执（message.error）。
   */
  isCommand?: boolean
}

/** 单条撤销结果（delivery.cancel reply 的 runtime 侧形状） */
export interface DeliveryCancelOutcome {
  cancelled: boolean
  /** 撤销成功时返回全文（草稿恢复；segments 切分归上层，ADR-0043） */
  content?: string
  /**
   * 撤销成功时返回提交时持有的原始 segments 快照（ADR-0043；delivery.submit 提交侧经
   * attachSegments 登记的快照）。无快照（纯文本提交 / rebuild / adopt 条目）不带键。
   */
  segments?: Segment[]
  reason?: string
  /**
   * [C05-4] 撤销终局写盘失败标记（reason 文案「终态未持久化，请稍后重试」的机器可判定
   * 形态）：true = 撤销意图未兑现且真因是耐久写失败（非 no-target/已投递竞态）——
   * message_manage 据此回 persist-failed 错误码，不再折叠成 no-target。
   */
  persistFailed?: true
}

/** 条目取回结果（delivery.peek reply 的 runtime 侧形状，chat-flow-consistency D6） */
export interface DeliveryPeekOutcome {
  /** false = 条目已不在内核活跃集（已投递 / 已撤销 / runtime 重启），前端放弃本次编辑 */
  found: boolean
  /** 条目全文（found=true 恒携带；含出站标记，WS 出站层剥除——cancel reply 同口径） */
  content?: string
  /** 提交时持有的原始 segments 快照（无快照条目不带） */
  segments?: Segment[]
}

/**
 * 原位编辑结果（delivery.edit reply 的 runtime 侧形状，chat-flow-consistency D6 +
 * design-queue-delivery Q3 回执四值词表）：edited=false 五值 reason 见 shared
 * DeliveryEditReply 注释（delivered / unconfirmed / cancelled / not-found / busy /
 * persist-failed——[C01-3/C07-11] 耐久覆盖写失败不替换内核条目且回执显式失败）。
 */
export type DeliveryEditOutcome = { edited: true } | { edited: false; reason: 'delivered' | 'unconfirmed' | 'cancelled' | 'not-found' | 'busy' | 'persist-failed' }

/** 编辑入参（delivery.edit request 的 runtime 侧形状） */
export interface DeliveryEditInput {
  /** 替换后的全文（出站裸标记由本层按原条目身份重新附加，调用方不拼投递标记） */
  content: string
  /** 替换后的 segments 快照（undefined 时不更新既有快照——纯文本编辑不清 chips 快照） */
  segments?: Segment[]
}

/** [v13.1 D1] close 忙时拒绝提示（与 subagent-core CLOSE_BUSY_HINT 同字面——api §2）。 */
const CLOSE_BUSY_HINT = 'wait for execution to settle, or force:true'

/**
 * [v13.1 E档] message_manage 定位键（api §4 locateEntry）：三个 id 空间的入口键，解析
 * 顺序 entryId → deliveryId → content（design §6 E 档「解析顺序」表；由哪个 id 命中
 * 决定 layer）。content 只作 pending 层判定键（fact-check UR1 已关闭：内容匹配不复存
 * 在于送达裁决，此处仅限排队承诺的模糊定位）。
 */
export interface DeliveryLocateKey {
  /** 会话记录条目 id（pi jsonl entry.id，直接定位 landed 层）。 */
  entryId?: string
  /** 投递承诺 id（deliveryId；landed 判据 = transcript details.deliveryId / 裸标记精确匹配，F41）。 */
  deliveryId?: string
  /** 正文模糊键（仅 pending：投递记录 payload.content 子串匹配）。 */
  content?: string
}

/**
 * [v13.1 E档] locateEntry 结果。landed = 会话记录命中（entryId = transcript 条目 id，
 * content = 条目原文 raw，role = message 条目的角色——custom_message 条目无 role）；
 * pending = 投递记录命中且无终局行（deliveryId = 承诺 id，content = 承诺全文，含
 * 出站裸标记——与磁盘记录同源）。null = 三键均未命中（或无运行时会话记录不可达——
 * 判层不可达时拒绝猜测，调用方按 no-target 处理）。
 */
export type DeliveryLocateOutcome =
  | { layer: 'landed'; entryId: string; content: string; role?: string }
  | { layer: 'pending'; deliveryId: string; content: string }

/**
 * [v13.1 E档] 会话记录读取失败（locateEntry 的 fail-visible 分型）：判层依赖「会话记录
 * 里有没有」，读失败时落 pending 会误撤已落定消息、落 null 会谎报 no-target——显式抛出
 * 由调用方映射 nav-failed（可重试）。
 */
export class DeliveryTranscriptReadError extends Error {
  constructor(
    public readonly sessionId: string,
    cause: unknown,
  ) {
    super(`transcript read failed for locate (sid=${sessionId}): ${cause instanceof Error ? cause.message : String(cause)}`)
    this.name = 'DeliveryTranscriptReadError'
  }
}

/**
 * [C09-1] content 模糊键多条命中（locateEntry 的唯一性裁决）：歧义时拒绝裁决不默选
 * （不取最早记录——默选 = 把破坏性动作应用到调用方未指明的承诺上，且 pending 回执
 * content 字段会回吐命中记录全文，构成跨会话探测通道）。携带全部命中 deliveryId 供
 * 调用方收窄键后重试。
 */
export class DeliveryLocateAmbiguousError extends Error {
  constructor(
    public readonly sessionId: string,
    public readonly matchedIds: string[],
  ) {
    super(`content locate matched ${matchedIds.length} pending promises (sid=${sessionId}): ${matchedIds.join(',')}`)
    this.name = 'DeliveryLocateAmbiguousError'
  }
}

/**
 * [v13.1 E档] pending 层撤销结果（revokeQueued；content = 剥出站裸标记的承诺原文）。
 * reason='persist-failed'（[C05-4]）：撤销终局/discard 行写盘失败——目标在且意图未兑现，
 * 与「已投递竞态」「忙拒」三分（消费方不再折叠成 no-target）。
 */
export interface QueuedRevokeOutcome {
  revoked: boolean
  content?: string
  /** 'busy' = 出站交接窗忙拒（C01-2）；'persist-failed' = 耐久写失败（C05-4）。 */
  reason?: 'busy' | 'persist-failed'
}

/**
 * [v13.1 E档] pending 层编辑结果（editQueued）：rev = 编辑后承诺代数（磁盘记录 meta.rev，
 * 缺省 0 起算，每次编辑 +1——api §2 回执 `rev` 字段源）。reason='persist-failed'
 * （[C01-3/C07-11/C07-13]）：耐久覆盖写失败——内核条目未被替换（D8 先持久后受理）/
 * 磁盘记录未被覆盖，回执显式失败，不折叠成 not-found。
 */
export interface QueuedEditOutcome {
  edited: boolean
  rev?: number
  reason?: string
}

/** [v13.1 D1] 目标关闭回执（closeTarget；语义见接口注释）。 */
export interface CloseTargetResult {
  closed: boolean
  running?: true
  hint?: string
  /** 未结清投递承诺数（无持久 store 时省略——未知不虚构 0）。 */
  pending?: number
}

/** 对账触发点（设计 D3；全事件驱动——对账只由事件边沿触发，无定时触发点） */
export type ReconcileTrigger =
  | 'agent-settled'
  | 'compaction-end'
  | 'abort-idle'
  | 'pi-restored'

/** 注册表对外接口（SessionManagerHandler / MessageDispatcher / transport u3a 经此消费投递能力） */
export interface SessionDeliveryRegistry {
  /** 同 sessionId 复用同一 handle（单例约束） */
  getOrCreateDelivery(sessionId: string): DeliveryHandleV2
  /**
   * 非创建性 handle 查询（MF-1-12）：undefined = 该 session 的投递运行时不存在。
   * 只读装配（session.delivery 帧订阅等）用本入口，禁止「entries 探测 + getOrCreateDelivery」
   * 双调用绕行——创建性语义只保留给真创建方（getOrCreateDelivery）。
   */
  getDelivery(sessionId: string): DeliveryHandleV2 | undefined
  /** 投递入口（D1）：lane 判定 + 裸标记 + 内核提交（受理即回执，不阻塞等待送达） */
  submit(sessionId: string, input: DeliverySubmitInput): DeliverySubmitResult
  /**
   * 登记 clientUuid 的原始 segments 快照（MF-1-2 / ADR-0043）：delivery.submit 提交侧
   * 受理回执后调用（富消息才有快照）。仅当条目仍在册（active）时持有——条目已终态则
   * 丢弃（防泄漏），cancel/drain 回草稿时随全文返回并出册。rebuild/adopt 条目无快照。
   */
  attachSegments(sessionId: string, clientUuid: string, segments: readonly Segment[]): void
  /** 单条撤销（delivery.cancel）：queued 本地移除；投递中走 clear_queue 收回-重投路径。
   * 终局写盘失败（DeliveryAckPersistError）收敛为显式应答（cancelled:false + reason
   * 「终态未持久化，请稍后重试」）——本入口不向调用方抛该分型错误，条目由内核 failed
   * 留守，重试即补落终局（dmg-r1-4）。 */
  cancel(sessionId: string, clientUuid: string): Promise<DeliveryCancelOutcome>
  /**
   * 条目全文取回（delivery.peek，chat-flow-consistency D6）：✎ 编辑预填的只读通道——
   * 返回活跃条目全文 + segments 快照，条目本身不动。undefined = 条目不在活跃集
   * （已投递 / 已撤销 / runtime 重启 / session 无投递运行时）。
   */
  peek(sessionId: string, clientUuid: string): DeliveryPeekOutcome | undefined
  /**
   * 原位编辑（delivery.edit，chat-flow-consistency D6）：替换指定条目内容且排队位置保持
   * 不变（条目 id 不变）。收回-全部-保序重投是本编排内部细节（复用对账器 disposeCleared
   * 路径），上层不可依赖。回执四值见 DeliveryEditOutcome（Q3 分支表 + unconfirmed 第四值）。
   */
  edit(sessionId: string, clientUuid: string, input: DeliveryEditInput): Promise<DeliveryEditOutcome>
  /** 全量回收（delivery.drain，forceQuit 专用）：返回全部条目全文（含 segments 快照）供草稿恢复 + 尽力清空 pi 槽位 */
  drain(sessionId: string): Array<{ clientUuid: string; content: string; segments?: Segment[] }>
  /** 断连重报判重（delivery.resync）：返回命中终态判重记录（含 transcript 回执证据）的 uuid */
  resync(sessionId: string, clientUuids: readonly string[]): Promise<string[]>
  /** 内核条目双视图（D9②；帧装配由 u3a 经 handle 派生视图消费） */
  entries(sessionId: string): DeliveryEntriesFull | undefined
  /**
   * 运行时创建多播（chat-flow-consistency D3 修复）：ensureRuntime 新建运行时后逐个通知，
   * 订阅返回退订函数。消费方 = session.delivery 帧发布器（sync 先于运行时存在被调用时，
   * 靠本事件补接线——否则建会即订阅的会话整生命周期零帧）。可选：测试替身缺省零行为。
   */
  onRuntimeCreated?(cb: (sessionId: string) => void): () => void
  /**
   * pi 文本队列镜像计数（queue_update 全量快照；§3.6 新增消费）：快照口径 = 文本镜像
   * 两数组（pi `_steeringMessages` / `_followUpMessages`），通知不在其内——GUI 队列区
   * 「pi 队列中等待」文本条目计数的数据源（通知不计入，§3.11 custom 条目不进帧）。
   * 未收到快照（pi 未附着 / 无队列变更）= 0。
   */
  piQueueDepth(sessionId: string): number
  /** port 同款直投（handleCreate 初始 prompt：新 session 必 idle 无竞态，不走内核队列，失败照旧 throw）。meta = 债权锚定载体（v13.1 D3：派发成功经 onDispatchAccepted 锚定 injected）。 */
  sendDirect(sessionId: string, content: string, meta?: DeliveryMeta): Promise<void>
  /**
   * 该 sid 的 delivery 内核是否有未终态投递。**口径 = depth()：只计尚未被底层通道受理的
   * 排队条目**；in-flight（已受理未确认）与 failed 刻意不计——in-flight 的终局由确定性
   * 事件驱动（disposition 回执 / message_end / 断连上报），failed 等用户处置（resync
   * 重试 / cancel 移除），计入会让 idle pi 回收饿死。只读查询（回收豁免信号 #5 的数据源）。
   */
  hasDeliveryActivity(sessionId: string): boolean
  /** 对账器入口（五触发点共用；内部自行节流与幂等） */
  reconcile(sessionId: string, trigger: ReconcileTrigger): Promise<void>
  /**
   * 重放入口（v13.1 §1.4，api §4 `replayDeliveries(target)`）：按 target 单飞；数据源 =
   * store.loadAll() 全量记录（终局行不蒙住裁决，T9）；裁决只认会话记录（id 精确匹配
   * = transcriptHasCustomDetailsId / 裸标记 / 全文包含三分，与既有重放同键）；命中 →
   * markOk 销账；未命中 → 补投（每承诺每进程至多一次，重启 = 新生命周期）；会话记录
   * 读取失败 → 锁箱上报（T6）；corruptLines > 0 → 上报不重投（D4）。
   */
  replayDeliveries(sessionId: string): Promise<void>
  /**
   * [v13.1 D1a] 目标未结清投递承诺数（close 回执 `pending:N` 的数据源）：口径 =
   * `store.loadAll()` 的 records 减去 okIds（discard 行按 store 折叠语义已不在 records
   * 内）。undefined = 无持久 store（未知，不虚构 0）。
   */
  countUnsettled(sessionId: string): number | undefined
  /**
   * [v13.1 D1] 目标关闭（归档动作）四行分流——与 subagent-core `closeSubagent` 同一
   * 决策表（runtime 侧的执行体 = ArchiveService）：
   *
   *   - 有在途执行 + !force → **忙时拒绝** `{closed:false, running:true, hint}`（零副作用：
   *     不 abort、不归档、不动投递记录）；
   *   - 有在途执行 + force → abort 当前执行（事件驱动等 settle 边沿）→ 归档 →
   *     `{closed:true, pending:N}`；
   *   - 无在途执行（idle / running 轮间）→ 归档 → `{closed:true, pending:N}`。
   *
   * **不自动取消**未结清投递：承诺保持原状（磁盘记录零改动），回执只是计数上报；
   * 归档后重放按 `isSessionArchived` 跳过该 target 并上报未结清数。
   */
  closeTarget(sessionId: string, opts?: { force?: boolean }): Promise<CloseTargetResult>
  /**
   * [v13.1 E档] message_manage 定位（api §4 locateEntry）：解析顺序 entryId →
   * deliveryId → content；landed 判据 = 会话记录（entryId 直查 / deliveryId 按
   * details.deliveryId + 裸标记双形精确匹配——F41 两通道裁决键，同重放口径）；pending
   * 判据 = 投递记录命中且无终局行。会话记录读取失败抛 DeliveryTranscriptReadError
   * （判层依赖会话记录，读失败不猜测）；无运行时（client 缺席）= 会话记录不可达，
   * 返回 null 不判层。
   */
  locateEntry(sessionId: string, key: DeliveryLocateKey): Promise<DeliveryLocateOutcome | null>
  /**
   * [v13.1 E档] pending 层撤销（排队中投递承诺收回）：内核 cancel（含 delivering 两段
   * 式收回）成功后补写磁盘 discard 行（耐久撤销意图——重启后重放不再复活该承诺，消除
   * 「取消终局行与新承诺行磁盘同形」的重启复活窗）；内核条目缺席（重启形态：记录在盘、
   * 内核未重建）退磁盘层 discard。content 返回剥出站裸标记的承诺原文。
   */
  revokeQueued(sessionId: string, deliveryId: string): Promise<QueuedRevokeOutcome>
  /**
   * [v13.1 E档] pending 层编辑（design §6 E 档硬约束 2）：保留原 deliveryId、同 id
   * 重新受理耐久（磁盘记录同 id 后者覆盖 + meta.rev 递增）——重启回放出新 payload
   * 而非旧文本（既有 delivery.edit 只改内核条目不动磁盘记录的缺陷在本入口与 edit 编排
   * 内一并修复）。内核条目缺席时退磁盘层同 id 覆盖。
   */
  editQueued(sessionId: string, deliveryId: string, content: string): Promise<QueuedEditOutcome>
  /**
   * pi 断连事件输入（v13.1 D10：断连未知 → 回排队 + 上报「未知」，不标失败）：
   * pi 进程退出/断连时由 onSessionExit 链调用（removeSessionEntry 与 MessageBus 清理之前，
   * 通知必须仍可达订阅者）。撤销待收回条目按撤销意图兑现（文本随进程死亡离场）；其余
   * in-flight 条目回排队（requeue → queued，不终态化）+ message.error 逐条上报「结果
   * 未知」（事实驱动⑨：未知显式标注）——重投裁决归重放（replayDeliveries 以会话记录
   * 对账，已进 transcript 的条目销账不双投）。queued 条目不触碰（未触达底层通道）。
   */
  onPiDisconnected(sessionId: string): void
  /**
   * 置位撤回编排的 revoking hold（消息撤回 D2①：入口同步临界区内调用，无 await 间隔）。
   * 返回 false = 该 session 已有撤回进行中（互斥自检——并发第二撤回回 busy）。
   * 置位与自检在同一同步段完成（无 check-then-act 缝隙）。
   */
  beginRevokeHold(sessionId: string): boolean
  /**
   * 释放撤回编排的 revoking hold（D2 硬契约：编排 try/finally 全路径必达——含 busy /
   * workflow-running / no-mapping / pi-reclaimed 等全部提前 return；泄漏 = 该 session
   * 后续提交永久 queued 挂起）。幂等（无运行时条目时 no-op——dispose 已清场形态）。
   */
  endRevokeHold(sessionId: string): void
  /**
   * hold 解除边沿输入端口（MF-1-9 事件化）：持有判定读的外部维度（occupancy.bash /
   * occupancy.compacting）复位后，由**转移执行方**调用本方法唤醒挂起的出站交接等待者
   * （waitDeliverable 订阅边沿而非 500ms 轮询）。调用点 = bash dispatcher 的 bash-end
   * 转移后（dispatcher 的 compacting-end 编排已随 C2 /compact 后台化退役）；view 的
   * compaction 维复位不经本端口（本注册表 compaction_end 监听同事件唤醒 + agent_settled
   * 多播兜底）；handoff 维释放边沿经 agent_settled 多播自达（handoff turn 终局必经
   * agent_settled——handoff-service cleanupInflight 的 handingOff-end 复位先于 settled
   * 事件处理，时序构造性成立）、revoking / piCompactingBlocked 为注册表内部标志自达，
   * 无需经本端口。无等待者时幂等 no-op。
   */
  notifyHoldRelease(sessionId: string): void
  /** 丢弃单 session 队列（session 删除等场景） */
  dispose(sessionId: string): void
  disposeAll(): void
}

// ── 常量与纯工具 ─────────────────────────────────────────────

/**
 * 裸标记提取正则（D2 身份判据，MF-1-1 判据收敛）：双来源合成，除下述两形态外任意标记
 * 文本（用户粘贴的字面 `<!--taiji:msg:...-->` 等）不构成投递身份（B2：不进 rebuild/
 * 回执/收养分派——原 BARE_MARKER_RE 手写体 `[^>]*` 宽松放行任意内容，假标记可经
 * rebuild 路径重复投递）：
 * shared SSOT `MSG_ID_TAG_RE`（source 派生，身份段禁手写）：协议层 clientUuid 形态
 * （`u-<uuid>` 原文 / 裸 `<uuid>`）与本地收养条目 id 形态（`m-<base36 时间戳>-<序号>`，
 * 格式唯一定义点 = 本文件 genLocalId）——收养形态 2026-10-04 起由 shared 身份段
 * （MSG_ID_ADOPTED_SEGMENT）收编，此前双侧各写一半（runtime 认 m- / shared 不认）曾致
 * 消费端回执 miss（D3 验收 A8 归因）。捕获组 2 = 恒为裸身份段（uuid 或收养 id）。
 */
const DELIVERY_MARKER_ID_RE = new RegExp(MSG_ID_TAG_RE.source, `${MSG_ID_TAG_RE.flags}g`)
/** 协议层 clientUuid 前缀（renderer 乐观气泡 id 形态 `u-<uuid>`；裸标记取其后段）。 */
const CLIENT_UUID_PREFIX = 'u-'
/** 内核合批拼接分隔符（@zhushanwen/session-delivery buildBatchPayload "\n\n---\n\n"）。 */
const BATCH_SEP = '\n\n---\n\n'
/** 同一 session 两次对账的最小间隔（多触发点同帧到达时合并，防 clear_queue 风暴）。 */
const RECONCILE_MIN_INTERVAL_MS = 200
/** 本地生成条目 id 的时间戳进制（`m-<base36 时间戳>-<序号>`；短且同毫秒内靠序号单调）。 */
const LOCAL_ID_TIME_RADIX = 36
/** 日志中 payload 预览的截断长度（整段消息不进日志）。 */
/** UI 用户可见文案的预览截断（onPiDisconnected 未确认提示等；非日志通道）。 */
const LOG_PAYLOAD_PREVIEW_CHARS = 60
/**
 * 失败日志脱敏口径（v13.1 D6）：日志只输出 id + 正文长度 + 前 32 字——**不输出全文**
 * （正文可含敏感内容，日志继承 dataDir 权限但落盘日志另有轮转面）。与 UI 预览 60 字
 * 分档：LOG_PAYLOAD_PREVIEW_CHARS 保留 UI 面。
 */
const FAILURE_LOG_PREVIEW_CHARS = 32

/** D6 脱敏日志片段构造：`len=<n> head="<前32字>"`（id 由调用方随行携带）。 */
function failureLogPreview(payload: DeliveryPayload): string {
  const text = payloadText(payload)
  return `len=${text.length} head="${text.slice(0, FAILURE_LOG_PREVIEW_CHARS)}"`
}

/**
 * 芯片通路注入标记开顶点（`<taiji-skill` 后跟空白/`/`/`>`）：isUnmarkedEntry 的 ③ 判定。
 * `<taiji-skill-data>` 包裹块 / `<taiji-skills>` 存量降级块的开标签后跟 `-`/字母，不命中
 * （与 skill-injector MARKER_OPEN_RE 同口径）。
 */
const SKILL_MARKER_OPEN_RE = new RegExp(`<${SKILL_MARKER_TAG}[\\s/>]`)

// pi 拒绝文案常量与分型函数已下沉 infra/pi（pi1-disposition-chat-flow U3①，D5③ infra/pi
// 单点驻留——文案项机器检查按此口径）。本模块仅消费分型结果，不再持有文案常量；
// PS-22/23 探针的锚定对象与报错指引同步迁至 infra/pi/pi-rejection.ts。

/** 出站裸标记 id 形态：条目 id（协议层 clientUuid `u-<uuid>`）取裸 uuid（u3b 回执契约）。 */
export function bareMarkerId(id: string): string {
  return id.startsWith(CLIENT_UUID_PREFIX) ? id.slice(CLIENT_UUID_PREFIX.length) : id
}

/** 出站文本尾附裸标记（D2；扩展 input hook 不剥离，随文本进 transcript 成为逐消息身份）。 */
export function withDeliveryMarker(text: string, id: string): string {
  return `${text}\n${markerLiteral(bareMarkerId(id))}`
}

/**
 * 提取文本中的全部投递标记 id（裸 id 形态，MF-1-1 判据收敛）：捕获组 2 恒为裸身份段
 * （uuid 或内核收养 `m-` 形态，shared MSG_ID_TAG_RE 单源）；其余形态不返回（B2）。
 */
export function extractMarkerIds(text: string): string[] {
  const out: string[] = []
  for (const m of text.matchAll(DELIVERY_MARKER_ID_RE)) {
    if (m[2]) out.push(m[2])
  }
  return out
}

/** 文本集合中是否含指定条目 id 的裸标记（撤销/收回判定用）。 */
function hasMarkerFor(texts: readonly string[], id: string): boolean {
  const bare = bareMarkerId(id)
  return texts.some((t) => extractMarkerIds(t).includes(bare))
}

/** payload 文本（两 kind 同形；custom 通路的 content 即正文）。 */
function payloadText(payload: DeliveryPayload): string {
  return payload.content
}

/**
 * custom_message details 中的送达凭据（card-09-2 §3.2：deliveryId 是裸标记的替代品，
 * 只进 details，不进 content/LLM）。非登记 customType / 畸形 details 一律返回 undefined，
 * 防其他通知通道的同名字段串台。
 */
function customDeliveryIdOf(details: unknown): string | undefined {
  if (typeof details !== 'object' || details === null) return undefined
  const d = details as { kind?: unknown; deliveryId?: unknown }
  if (d.kind !== 'agent-cross-session-send') return undefined
  return typeof d.deliveryId === 'string' && d.deliveryId !== '' ? d.deliveryId : undefined
}

/** pi message content（parts 数组 / string）→ 纯文本（非 text part 忽略）。
 *  导出供 revoke-orchestrator 复用（transcript entry 原文查取——裸标记扫描与 reply
 *  content 构造共用同一 content 文本化口径，禁双侧手写漂移）。 */
export function piContentText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  let text = ''
  for (const part of content) {
    const p = part as { type?: unknown; text?: unknown }
    if (p && p.type === 'text' && typeof p.text === 'string') text += p.text
  }
  return text
}

/** 边沿唤醒后的复核延迟（一个 macrotask）：边沿源（pi 事件流）的各监听路径（interpreter 的
 * occupancy 派生视图置位/复位与注册表内部标志）在同一次事件分发内同步执行完毕后，等待者的
 * 复核才能看到持有终态——消除「边沿先到、派生视图后翻」的监听序竞态。 */
function holdEdgeTick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

// ── 持有判定（D1 唯一判定源） ─────────────────────────────────

/**
 * 不可投原因（提交侧等待状态；v3 受理即出站后收缩）：null = 可投。
 * 'compacting' = pi 手动 compaction 窗口硬拒绝一切 prompt（agent-session.js:1498-1500，
 * steer 型也不例外）——唯一保留的提交侧等待状态（§3.6），等 compaction_end 边沿重提。
 * [u5a 退役] v2 的 'bash'（bash 与 prompt 互斥）与 'settling'（pi post-run 窗口保守档）
 * 随本地队列语义退役——pi 唯一队列忙时入队不拒（agent-session.js:1515-1524），无排队
 * 可管（§3.7「为什么不需要 hold / busy 机制」）。
 * 'revoking'（消息撤回 D2①）= 撤回编排进行中——撤回的树回退语义要求窗口内无新消息
 * 投出（新分支上「凭空出现」破坏 G2），与 piCompactingBlocked 同型：registry 私有
 * 标志（不在 occupancy 派生视图通道），经 currentHold 判定生效。**保留不退役**（u5a 裁决：
 * 任务书退役清单只列 bash 持有；目标 5「撤销编排行为不变」以本标志为承重——revoke
 * 编排窗口内新提交仍走排队等待；设计 §3.6 已在 v7 将 revoking 移出退役清单，与本保留裁决一致）。
 */
type HoldReason = 'compacting' | 'revoking' | 'handoff'

/**
 * 持有判定（唯一判定源，读 runtime 权威 occupancy 派生视图）：compaction 持有
 * （occupancy.compacting = 手动压缩窗口，生产 = session.compaction_start 置位）+
 * handoff 持有（chat-flow-consistency §6 R1 裁决：occupancy.handingOff = 交接编排
 * 在途——交接期新消息不 steer 注入交接 turn（上下文污染防护，special-flows 缺陷 3），
 * 交接完成后自动投出；挂点生产 = handoff-service 的 handingOff-start/end 转移）。
 */
function holdReasonOf(view: IManagedSessionView | undefined): HoldReason | null {
  if (!view) return null // 无视图（测试/异常装配）按可投，投递阶段 ensureActive 失败可见
  // [chat-flow-consistency D1] 派生布尔读口迁移：isCompacting ≡ occupancy?.compacting。
  if (view.occupancy?.compacting === true) return 'compacting'
  if (view.occupancy?.handingOff === true) return 'handoff'
  return null
}

/**
 * lane 判定（D1）：不可投 → 'queued'；活跃 run → 'steer'；其余 → 'direct'。
 * [chat-flow-consistency D1 采用 2] 「回合进行中」判定集合 = shared ACTIVE_TURN_PHASES
 * 单点（dispatching/generating/settling）——settling 纳入 steer 排队由该集合单点生效
 * （探针 P1 已实测 settling 窗口 pi steer 受理正确——探针产物在工作流产物目录，不入
 * 仓库，结论如前内联）。
 */
function laneOf(view: IManagedSessionView | undefined): DeliveryLane {
  if (holdReasonOf(view) !== null) return 'queued'
  return isActiveTurnPhase(view?.occupancy?.turn ?? 'idle') ? 'steer' : 'direct'
}

/** intent → pi streamingBehavior（pi 词汇封闭在本层）：非流式时 pi 忽略该参数（PS-66 旁证）。 */
function toStreamingBehavior(intent: DeliveryIntent): 'steer' | 'followUp' {
  return intent === 'interrupt-at-turn-boundary' ? 'steer' : 'followUp'
}

/** 持有结束边沿 → 对账触发点命名（D3 触发点②③；settling 维度已随队列退役）。 */
function triggerOfHold(reason: HoldReason | 'compacting-pi'): ReconcileTrigger {
  if (reason === 'compacting' || reason === 'compacting-pi') return 'compaction-end'
  // 'revoking' 归 'abort-idle'（重投触发点族）：revoking 释放后的投递恢复主路径 =
  // deliverOne 内 waitDeliverable 于 hold 释放边沿自行续走（waitDeliverable 挂起于
  // holdWaiters，释放边沿到达即续），此处 reconcile 只是顺带对账（幂等无害）——撤回
  // 期间内核条目已被编排全量 cancel，通常无事可做。
  return 'abort-idle'
}

// ── 每 session 运行时（注册表私有） ──────────────────────────

/** 已提交出站文本记录（合批拆分校验源 + 标记 id → 条目 id 反查）。 */
interface SubmittedRecord {
  /** 内核条目 id（协议层 clientUuid）。 */
  id: string
  /** 出站全文（含裸标记；custom 记录为正文原文，不带标记）。 */
  text: string
  /**
   * 记录所属 payload 通道（[DR-4] 拆分定位消费面）：text = 出站全文含裸标记、随内核
   * 合批出站可参与 splitComposed 逐段定位；custom = sendCustomMessage 平行分支直投
   *（不进合批、正文无裸标记）——在途/留队期间正文常驻 submitted，若参与拆分定位，
   * 正文是本批某条文本子串时 indexOf 误命中 → gap 分类判结构不符 → 整批降级一条出站
   *（逐条撤销粒度丢失）。
   */
  kind: 'text' | 'custom'
}

/** 运行时可变态（与 handle 分离：port 闭包需要它，而 handle 由 createDelivery 后置产出）。 */
interface RuntimeState {
  sessionId: string
  /** 条目 id（裸标记形态为 key）→ 出站全文。 */
  submitted: Map<string, SubmittedRecord>
  /**
   * 条目 id → 原始 segments 快照（MF-1-2 / ADR-0043）：delivery.submit 提交侧经
   * attachSegments 登记（仅 active 条目在册），cancel/drain 回草稿时随全文返回并出册；
   * 条目离场（终态/清场）时经 onChange 剪除（防泄漏）。rebuild/adopt 条目无快照。
   */
  segmentsByEntry: Map<string, Segment[]>
  /** rebuild 判定「已送达」的条目 id：重建条目抑制真实投递，只做记账（tombstone 判重锚）。 */
  suppressed: Set<string>
  /**
   * [DR-6] C05-4 撤销意图抑制（与 suppressed 分集，语义不可复用）：撤销遇 ack 写失败 →
   * 条目 parked failed + 本集登记——持有释放边沿不得照投用户刚尝试撤销的正文。
   * 与 suppressed（rebuild 已判送达 → 出站顶部 skipSuppressedOrRevoked 只记账不碰 pi）
   * 的消费点刻意不同：本集只在两处消费——① 释放边沿复查（有挂起出站协程的条目，
   * deliverOne/deliverCustomOne 的 waitDeliverable 返回后）；② 撤销意图兑现/覆盖时的
   * 配对清除。不进出站顶部检查：无协程的 parked 条目（在途防重排队 / retain 留守）经
   * 用户 resync 重试 = 用户显式覆盖撤销意图，出站照投——复用 suppressed 会让顶部检查
   * 把它当「已送达」吞掉（text 永挂 delivering / custom 假 delivered 写 settled 行）。
   */
  revokeHoldSuppressed: Set<string>
  /**
   * D10 断连回排队条目的「等待会话记录裁决」集合：抑制直投直到裁决落定（命中 =
   * 送达销账 / miss = 放行重投）。与 suppressed 分集：suppressed 是「已判送达」的
   * 一次性跳过（skip 即消），本集是「结果未知」的持续持有（skip 不消，只有裁决
   * 事实能解除）——混用会让 requeue 的同步 flush 把抑制一口气吞掉，断连即重发。
   */
  heldForVerdict: Set<string>
  /**
   * 持有期出站交接等待者集合（MF-1-9 事件化）：waitDeliverable 挂起的 resolver。
   * 边沿到达（notifyWaiters）→ 全部唤醒复核持有终态；dispose/endRevokeHold 等内部
   * 标志位变更点同步唤醒（B3：disposed 后等待者不悬挂）。
   */
  holdWaiters: Set<() => void>
  /** 最近一次 ensureActive 拿到的 pi 句柄（实例身份 → pi restored 判定）。 */
  client?: IPiEngine
  /**
   * pi 侧压缩事实持有标记（D6 'compacting' 拒绝的释放条件）：pi 报压缩中但 runtime
   * occupancy 尚未置位（TOCTOU/事件丢失）时置位，由 compaction_end 事件清除——
   * 事件驱动的持有释放，避免按挂钟空转重试（规则 19）。
   */
  piCompactingBlocked: boolean
  /**
   * 撤回编排进行中（消息撤回 D2①硬契约）：置位 = 编排最前（入口同步临界区内）、
   * 释放 = 编排 try/finally 全路径（含 busy / no-mapping 等提前 return）。泄漏形态 =
   * 该 session 后续提交永久 queued 挂起（恢复通道仅重启 app），故释放契约不可缺。
   * 经 currentHold 第四判定输入生效（piCompactingBlocked 同型，勿复用 compacting
   * 派生视图通道）；置位/释放入口 = beginRevokeHold / endRevokeHold（互斥自检在置位内）。
   */
  revoking: boolean
  /**
   * 撤销待收回条目 id 集（dmg-r1-2，撤销意图归宿单一化）：cancel 对 in-flight 条目受理
   * 待收回（kernel reclaim-requested）时登记；意图兑现（cancelled 终态 / delivered 事实
   * 优先）时清除。消费点：cancel 再入（重复完整「clear_queue 收回 + transcript 校验」
   * 流程，不透传内核 cancelRequested 短路终结）、onPiDisconnected（不重投留守；进程死亡
   * = 文本已离场，撤销意图就地兑现）、rebuildEntry（不重建重投）、disposeCleared
   * （收回文本 = 兑现终结）。随 runtime state 存活，dispose 即弃。
   */
  pendingRevoke: Set<string>
  /**
   * 兑现移交表（chat-flow-consistency Q1，读即消费/一次性取出）：撤销意图被他径
   * 兑现（settleRevokedEntry / onPiDisconnected）时，兑现点把全文 + segments 快照
   * 写入本表；发起方的 cancel 应答链（revokeInFlight 各分支 / cancel 入口
   * already-final）查表命中即消费并返回 cancelled:true 携带全文——并发撤销（双行
   * 连点 / 与对账器同帧）不再因「目标被另一路径收回」丢文本。零新增 wire
   * （DeliveryCancelOutcome 既有 content/segments 字段承载）。残留上界 = 该 session
   * 的并发撤销数（个位数），dispose 随 runtime 整体丢弃，磁盘零持久化，不设清理
   * 通道（发起方应答通道死亡 = 事件通道同样死亡，净残留无消费方亦无害）。
   */
  redeemedRevokes: Map<string, { content: string; segments?: Segment[] }>
  /**
   * 扩展命令 name 清单快照（pi1-disposition-chat-flow D2①，pi 句柄附着时经 get_commands
   * 拉取，pi respawn 后随 watchClient 重新拉取）。undefined = 未就绪或拉取失败。
   * 消费点 = isUnmarkedEntry（无标记出站判定）：清单缺失时全量按普通消息出站
   * （D2 分支 c 兜底；实际被接管时 handled 响应仍驱动终局，D2③）。
   */
  commandNames?: Set<string>
  /**
   * skill 与 prompt 模板 name 清单快照（skill-input-marker-pollution 恢复通道：手打
   * 形态切 started 基终局；与 commandNames 同点拉取同点失效）。undefined = 未就绪。
   */
  skillNames?: Set<string>
  /**
   * 无标记条目 id 集（出站不注标条目的身份匹配判定源）：submit/收养时判定为无标记
   * 条目（命令 / 手打 skill 与 prompt 模板 / `<taiji-skill>` 芯片注入文本）的条目 id。
   * 消费点：splitComposed 全文匹配回条目身份（无标记段无 marker 可查）、deliverOne
   * disposition 受理终局判定、buildPort 命令档下发（内核 unmarked 标志）。成员随条目
   * 离场经 onChange 剪枝。
   */
  unmarkedEntryIds: Set<string>
  /**
   * pi 文本队列镜像快照（queue_update 全量快照的最新值；§3.6 新增消费）：pi 每次队列
   * 变更（入队 / 出队 / 清空）广播 `queue_update` 全量快照，口径 = 文本镜像两数组
   * （`_steeringMessages` / `_followUpMessages`），通知不在其内（§3.2 支撑事实②）。
   * 消费点：piQueueDepth（GUI 队列区「pi 队列中等待」文本条目计数的数据源）；撤销
   * 编排的收回确认源保持 clearQueue() 返回值（操作时刻权威，与快照同口径只含文本
   * ——三分处置裸标记判据只覆盖文本，被清通知 runtime 侧不可见，§8 风险 h）。
   * undefined = 尚未收到快照（pi 未附着 / 无队列变更）；dispose 随 runtime 弃。
   */
  piQueueTexts?: string[]
  /**
   * 磁盘投递记录 store（§3.8 波 4；undefined = 无持久化存储的一侧，v2 行为）：内核 config.store 与
   * 重放/补记共用同一实例（registry 是构造方，持引用合法——内核不暴露 store 读取口）。
   */
  store?: DeliveryStore
  /**
   * segments 磁盘补记通道（store 的实现侧扩展方法收窄；undefined = store 无该扩展）：
   * attachSegments 登记内存快照的同时补写 meta 行，重启重放后撤销编排仍返回原始 segments。
   */
  storeSegments?: (id: string, segments: readonly unknown[]) => void
  /**
   * 重放单飞标志（v13.1 §1.4 D-06）：同一 target 至多一次重放在跑。进程级一次性闸
   * （旧的一进程一次重放标记）退役——重放幂等性由 per-record 补投标记（redeliveredIds，
   * D-09/V-08：每承诺每进程至多补投一次，重启 = 新生命周期）与 ok 销账索引承载。
   */
  replaying: boolean
  /**
   * 本进程已补投承诺 id 集（v13.1 终止条件 D-09/V-08）：每条记录在一个进程生命周期内
   * 最多补投一次——重放可重复触发，不会因 append 持续失败而无限重投；重启 = 新生命
   * 周期可再补一次（at-least-once 的准确定义）。dispose 随 runtime 释放。
   */
  redeliveredIds: Set<string>
  unsubClient?: () => void
  unsubSettled?: () => void
  reconciling: boolean
  lastReconcileAt: number
  disposed: boolean
}

interface SessionRuntime extends RuntimeState {
  handle: DeliveryHandleV2
}

let localIdSeq = 0
/** 本地生成条目 id（老协议调用方无 clientUuid：plugin-service / 内部调用）。 */
function genLocalId(): string {
  localIdSeq += 1
  return `m-${Date.now().toString(LOCAL_ID_TIME_RADIX)}-${localIdSeq}`
}

interface DeliverOptions {
  /** pi streamingBehavior（intent 映射；undefined = 直投，create 首发）。 */
  behavior?: 'steer' | 'followUp'
  /** 图片附件（合批分裂后只随首段）。 */
  images?: Array<{ data: string; mimeType: string }>
  /**
   * 原始消息 envelope（v13.1 D3 注入锚的 meta 载体）：prompt 受理成功后随
   * onDispatchAccepted 上抛——债权锚定（notifyId/parentSid）与上报面消费。
   * undefined = 无债权 meta 的投递（create 直投未传 meta / 重放直投）。
   */
  envelope?: DeliveryMessage
}

export function createSessionDeliveryRegistry(
  deps: SessionDeliveryDeps,
  // [A2 D-A2-1] skill 注入器：deliverText 出站前统一处理（与 MessageDispatcher 同款
  // 「默认实例化 + 可替换」形态，测试注入 spy）。[A1 接线] 默认源 = 晚绑定占位
  //（组合根构造 delivery registry 时 registry 已可直传；本默认服务测试装配与
  // server.ts 的退化兜底装配——无标记文本不触达映射）。
  injector: SkillInjector = new SkillInjector(new LateBoundSkillSource()),
): SessionDeliveryRegistry {
  // @data-owner #15（docs/architecture/data-source-registry.md）：sessionId → 投递运行态
  // 注册表（内核 handle 的投递队列 = 投递记录 + 适配层 pendingRevoke 等运行态；
  // 内存、非持久，session 删除时 dispose 清空）
  const runtimes = new Map<string, SessionRuntime>()
  const runtimeCreatedListeners = new Set<(sessionId: string) => void>()
  /**
   * 会话记录锁箱（v13.1 §1.5 / T6，F39 降级形态）：目标会话记录读取失败（IO/权限——
   * 内容乱码构造上不可检测，不做逐行损坏判断）时该 target 锁箱：后续投递拒绝 + 重放
   * 不补投，错误文案携带原因与恢复动作。事实驱动状态（读成功 = 解锁），非时间窗。
   */
  const lockedTargets = new Map<string, string>()

  /** 锁箱置位（重放链发现读取失败时调用；幂等——已锁时刷新原因）。 */
  function lockTarget(sessionId: string, reason: string): void {
    lockedTargets.set(sessionId, reason)
    warn('target locked (transcript unreadable): deliveries rejected until read succeeds, sid=', sessionId, reason)
    deps.getMessageBus()?.publish(sessionId, {
      type: 'message.error',
      payload: {
        sessionId,
        message: `会话记录读取失败，投递已锁定（${reason}）。恢复动作：修复文件权限或重启会话进程后重发。`,
      },
    })
  }

  /** 锁箱解除（事实驱动：任一 transcript 读取成功即解锁）。 */
  function unlockTargetIfLocked(sessionId: string): void {
    if (lockedTargets.delete(sessionId)) {
      warn('target unlocked (transcript read succeeded), sid=', sessionId)
    }
  }

  function warn(...args: unknown[]): void {
    console.warn('[session-delivery]', ...args)
  }

  function viewOf(sessionId: string): IManagedSessionView | undefined {
    return deps.getSession(sessionId)
  }

  /** pi 队列级原语（PS-65；IPiEngine 端口未收编 —— 见交付说明 deviations，按结构化窄接口 + guard 承接）。 */
  function queuePrimitive(client: IPiEngine): { clearQueue(): Promise<{ steering: string[]; followUp: string[] }> } | null {
    const candidate = client as Partial<{ clearQueue(): Promise<{ steering: string[]; followUp: string[] }> }>
    return typeof candidate.clearQueue === 'function'
      ? (candidate as { clearQueue(): Promise<{ steering: string[]; followUp: string[] }> })
      : null
  }

  // ── 命令识别（pi1-disposition-chat-flow D2①） ────────────────────────────

  /**
   * 命令清单刷新（D2①）：经 get_commands RPC 拉取扩展命令 name 快照。调用点 = pi 句柄
   * 附着 / 重生（watchClient）；**只经已附着句柄读取，不主动拉起 pi**（对齐
   * readTranscriptUserTexts 的只读口径——识别是优化不是正确性前提，清单缺失走分支 c
   * 兜底：全量按普通消息出站）。失败 → 快照保持 undefined（同兜底）。
   */
  async function refreshCommandList(sessionId: string, state: RuntimeState): Promise<void> {
    const client = state.client
    if (!client) return
    try {
      const commands = await client.getCommands()
      // source 过滤单点 = extractExtensionCommandNames / extractSkillTemplateCommandNames
      // （infra/pi，识别集两侧同口径）
      state.commandNames = extractExtensionCommandNames({ data: { commands } })
      state.skillNames = extractSkillTemplateCommandNames({ data: { commands } })
    } catch (e) {
      state.commandNames = undefined
      state.skillNames = undefined
      warn('command list refresh failed (plain-message outbound fallback), sid=', sessionId, e)
    }
  }

  /**
   * 无标记条目判定（D2① + skill-input-marker-pollution 恢复通道）：三类输入出站不注标、
   * 终局走 disposition 受理事实——
   * ① 扩展命令（source=extension 清单命中，handled 接管）；
   * ② 手打 skill / prompt 模板（source=skill/prompt 清单命中，展开为正常回合）；
   * ③ 芯片通路注入文本（正文含 `<taiji-skill` 标记，composer 多 skill 注入）。
   * 命令清单缺失/未就绪 → 仅 ③ 判定（②随清单缺失退化为普通消息带标记出站——清单
   * 未就绪窗口内的 skill 输入走标记回执通路，行为与恢复通道实施前一致）。
   */
  function isUnmarkedEntry(state: RuntimeState, content: string): boolean {
    const names = state.commandNames
    if (names !== undefined && names.size > 0 && matchCommandName(content, names) !== undefined) return true
    const skills = state.skillNames
    if (skills !== undefined && skills.size > 0 && matchCommandName(content, skills) !== undefined) return true
    return SKILL_MARKER_OPEN_RE.test(content)
  }

  // ── 出站交接（port.send 的实现侧） ────────────────────────────────────────

  /** 合批拆分产物单段：段全文（含裸标记，若有）+ 命中的内核条目 id（agent 通路段无 id）。 */
  interface ComposedPart {
    text: string
    id?: string
  }

  /**
   * 无标记文本 → 活跃无标记条目身份回查（D2②）：无标记文本两族——agent 通路整条（合批
   * 语义，非降级）或无标记条目（命令/技能，出站不注标）。无标记条目经内核活跃集全文精确
   * 匹配回条目身份——disposition 受理终局接线（deliverOne 的 confirmDelivered / 撤销检查）
   * 依赖段身份。匹配域限于 unmarkedEntryIds 在册条目：无标记普通文本（'acceptance' 锚 /
   * agent 通路）不劫持身份（受理登记提前会断 onSendOk 的 acceptance 落地链）；串行投递
   * （内核 in-flight 防重）下同文本条目按队列序逐个消费，不会跨条目错配。误配形态 = 外来
   * 无标记文本恰与某活跃无标记条目全文相等（极窄，后果 = 终局通知错位、原条目由断连事件
   * 收尾），普通消息出站恒带标记。
   */
  function matchUnmarkedEntryId(text: string, state: RuntimeState, handle: DeliveryHandleV2): string | undefined {
    for (const e of handle.entriesFull().active) {
      if (e.payload.kind === 'text' && e.payload.content === text && state.unmarkedEntryIds.has(e.id)) {
        return e.id
      }
    }
    return undefined
  }

  /**
   * [C04-2/C04-3] gap / 批尾分类（成员段之间的跨度）：跨度只允许 BATCH_SEP 分隔符与
   * 「已出册段」——尾附不在册标记的整段（撤销 / 已确认，dmg-r1-1：撤销文本不随批次
   * 重发）。其余形态（无尾锚的正文碎片 / 尾锚在册的错位段）= 结构不符——放弃拆分整条
   * 投递（不猜测切分——宁合不裂），返回 false 由调用方整条收尾。内核组批恒为同 kind
   * 标记条目（无标记条目组批隔离单条成批），非撤销段的匿名正文碎片在构造上不可达。
   */
  function consumeGap(gap: string, state: RuntimeState): boolean {
    for (const piece of gap.split(BATCH_SEP)) {
      if (piece === '') continue
      const pieceMarkers = extractMarkerIds(piece)
      const tail = pieceMarkers[pieceMarkers.length - 1]
      if (tail !== undefined && piece.endsWith(markerLiteral(tail)) && findSubmittedByMarker(state, tail) === undefined) continue
      warn('splitComposed: unexpected gap piece between batch segments — delivering as one batch (undo granularity lost), sid=', state.sessionId)
      return false
    }
    return true
  }

  /**
   * 合批拆分（u2 适配层；V1/V6/V9/V10 的结构性前提）：内核 doSend/pump 会把同时处于 queued
   * 的多条条目合批为一条 composed 消息（buildBatchPayload 以 BATCH_SEP 连接）——agent 通路的
   * 合批语义保留，但用户消息必须逐条进 transcript（每条一个 user entry + 可单条撤销）。
   * 拆法：按在途条目集（submitted 表，登记序 = 内核组批 FIFO 序）对各条目**出站全文**（正文
   * + 尾标记）做精确子串定位并逐段切出，段携带自身条目 id（deliverOne 的撤销/抑制判定锚 =
   * marker 身份，不再按文本反查）。[C04-2/C04-3] 标记归属校验：拆分不由标记出现序驱动（正文
   * 里的标记可能错位——不属于任何在途条目的外来标记随外层条目全文作为正文内容带走，不产生
   * 幽灵拆分；pending edit 写入的兄弟承诺标记同理，条目定位靠自身全文不靠标记序）。已出册
   * 条目（撤销 cancel 即出册 R2-A2 / 已送达确认 confirmByMessageEnd 删账）的段落在 gap 分类
   * 中整段跳过不投（dmg-r1-1：撤销/已送达文本不随批次重发，撤销粒度不再放大为整批）；定位
   * 失败（结构不符）才放弃拆分整条投递（不猜测切分——宁合不裂），放弃即 warn 显形。
   */
  /** [D2②] 无标记文本身份回查（匹配域/误配形态见 matchUnmarkedEntryId）。 */
  function splitUnmarkedText(text: string, state: RuntimeState, handle: DeliveryHandleV2): ComposedPart[] {
    const id = matchUnmarkedEntryId(text, state, handle)
    return id !== undefined ? [{ text, id }] : [{ text }]
  }

  /** 尾 gap 校验：cursor 后仍有剩余文本时按 gap 分类裁决（已出册整段合法；结构不符
   * 放弃拆分宁合不裂，返回整条降级段）。 */
  function consumeTrailingGap(text: string, cursor: number, state: RuntimeState): ComposedPart[] | null {
    if (cursor >= text.length) return null
    return consumeGap(text.slice(cursor), state) ? null : [{ text }]
  }

  function splitComposed(text: string, state: RuntimeState, handle: DeliveryHandleV2): ComposedPart[] {
    const markers = extractMarkerIds(text)
    if (markers.length === 0) return splitUnmarkedText(text, state, handle)
    const parts: ComposedPart[] = []
    let cursor = 0
    for (const record of state.submitted.values()) {
      // [DR-4] 拆分定位只消费 text 记录：custom 记录（正文无裸标记、不经合批出站）的
      // 正文若与本批某条文本正文构成子串关系，参与定位会在前缀/中段落产生伪 gap →
      // 整批降级一条出站（C04-2 原实害换触发源）；定位语义 = 「本批成员的出站全文」，
      // 本批恒为同 kind text（无标记条目组批隔离单条成批，custom 不进 buildBatchPayload）。
      if (record.kind !== 'text') continue
      const idx = text.indexOf(record.text, cursor)
      if (idx < 0) continue // 不在本批（前批在途回执未到 / 已出册）→ 不驱动拆分
      if (idx > cursor && !consumeGap(text.slice(cursor, idx), state)) return [{ text }]
      parts.push({ text: record.text, id: record.id })
      cursor = idx + record.text.length
    }
    const trailing = consumeTrailingGap(text, cursor, state)
    return trailing ?? parts
  }

  /**
   * 标记 id → 已提交记录。submitted 表键恒 = bareMarkerId(record.id)（两处写入点同构：
   * `submitted.set(bareMarkerId(id), { id, text })`），直查即完备——原「逐条比对 record.id」
   * 兜底循环不可达（record.id 为裸形态时键即其自身、直查必中；u- 形态时与裸 markerId
   * 永不相等），随审计候选 15 删除。
   */
  function findSubmittedByMarker(state: RuntimeState, markerId: string): SubmittedRecord | undefined {
    return state.submitted.get(markerId)
  }

  /** 出站全文 → 已提交条目 id（D6 日志 id 回查；出站文案含裸标记，逐条唯一）。 */
  function findSubmittedIdByText(state: RuntimeState, text: string): string | undefined {
    for (const record of state.submitted.values()) {
      if (record.text === text) return record.id
    }
    return undefined
  }

  /** 条目是否仍在册（未终态）：持有期被撤销/终结 → 放弃投递（撤销只终结未受理条目）。 */
  function stillActive(handle: DeliveryHandleV2, id: string): boolean {
    return handle.entriesFull().active.some((e) => e.id === id)
  }

  /**
   * 记账置位（prompt 受理成功后，D-18 契约）：lastActiveAt + workspace.record best-effort。
   *
   * [occupancy 置位退役（error-turn-dispatch-stall 根因修复）] 原第二参数 occupancy=true 时
   * 的「空闲即置 dispatching」分支已删除——该写点在 prompt **响应后**执行，与 pi 事件链
   * （turn-end → settling → agent_settled → idle）无顺序契约：faux error turn 秒败形态下
   * 响应帧晚于终局事件帧时，空闲判定会把**已被事件链收尾的回合**打回 dispatching，且该回合
   * 已死、无任何后续事件复位（发送位滞留，A4 探针双跑一 <5s 一 >60s 的间歇根源）。
   * dispatching 置位收敛为唯一形态 = **prompt 发起前**（受理前脉冲）：主路径 deliverOne 的
   * markDispatchingIfIdle 前置换位（RT-4#10 RPC 往返窗不呈 idle 语义由此承担）+ compaction
   * 拒绝重试循环 waitDeliverable 后的同款补置位。响应后的置位无合法语义——受理成功的事实
   * 已由前置置位表达，turn 之后的占用演进归事件链权威（interpreter 挂点）。
   */
  function markSessionActive(sessionId: string): void {
    const view = viewOf(sessionId)
    if (!view) return
    view.lastActiveAt = Date.now()
    try {
      deps.recordWorkspace(view.cwd)
    } catch (e) {
      // best-effort：record 失败仅 warn 不传播
      warn('workspace.record failed (non-blocking), sid=', sessionId, e)
    }
  }

  /**
   * [D3③] CP6 回落窗已退役（pi1-disposition-chat-flow）：空闲发命令后 occupancy 的
   * 回落改由 pi 权威事实驱动——handled 响应即回落（deliverOne D3②）；started/queued
   * 形态下回合事件按 pi 正常事件流到达（事件异常不可达 = 进程死亡，由 onSessionExit
   * 链的 occupancy full-reset 与断连失败上报收尾，ADR-0122——原 sweepInFlight
   * transcript 比对收尾属时间窗扫描，已随命令终局事件化退役）。
   */

  /**
   * 唤醒该 session 全部持有期等待者（边沿到达；幂等——无等待者 no-op）。
   * [A-02-03 wave-2.5] 唤醒后清空集合（快照 → clear → 逐个唤醒）：resolver 已 resolve 即
   * 不可重挂（waitDeliverable 重新等边沿时 add 新 resolver），持有已 resolve 的引用只会让
   * Set 随运行时寿命单调增长；clear 后同批唤醒语义不变（唤醒是幂等边沿）。
   */
  function notifyWaiters(state: RuntimeState): void {
    const waiters = [...state.holdWaiters]
    state.holdWaiters.clear()
    for (const wake of waiters) wake()
  }

  /**
   * 等待下一个 hold 解除边沿（MF-1-9 事件化，取代 500ms 轮询）：挂起 resolver 入
   * state.holdWaiters，由边沿源唤醒——
   * - compacting-pi / compacting（pi 侧事实）：watchClient 的 compaction_end 监听 + 句柄
   *   变更自愈点（piCompactingBlocked 复位处）；
   * - revoking：endRevokeHold（编排 try/finally 必达）；
   * - view 维度（compacting 派生视图）：本注册表 compaction_end 监听同事件唤醒
   *   （interpreter 同事件内复位派生视图）+ agent_settled 多播兜底；notifyHoldRelease
   *   端口仅剩 bash dispatcher 的 bash-end 调用点（dispatcher 的 compacting-end 编排
   *   已随 C2 /compact 后台化退役，GUI 手动压缩改走后台管理器不经 dispatcher）。
   * - agent_settled 多播（ensureSettledSub 常挂）仍作为多源唤醒路径保留（对 v3 剩余持有
   *   形态幂等无害；对账触发点①同点驱动）。
   * [u5a 退役登记] v2 的 settling / bash 维度随本地队列退役（唤醒路径保留，无对应等待者
   * 时幂等）。
   * （等待者唤醒全部归事件边沿，无定时兜底唤醒。）
   */
  function waitForHoldEdge(state: RuntimeState): Promise<void> {
    return new Promise<void>((resolve) => {
      state.holdWaiters.add(resolve)
    })
  }

  /**
   * 等待可投（持有期边沿驱动）：持有释放边沿到达 → 一拍复核（等边沿源各监听路径同步执行
   * 完毕）→ 仍持有则继续等下一边沿；释放即以**前一个持有原因**触发对账（触发点①②③，
   * 原轮询语义保持）。disposed 后等待者不悬挂（B3——边沿唤醒后循环首查 disposed 即返回）。
   */
  async function waitDeliverable(sessionId: string, state: RuntimeState): Promise<void> {
    let reason = currentHold(sessionId, state)
    while (reason !== null) {
      if (state.disposed) return
      await waitForHoldEdge(state)
      if (state.disposed) return
      await holdEdgeTick()
      const next = currentHold(sessionId, state)
      if (next === null) void reconcile(sessionId, triggerOfHold(reason))
      reason = next
    }
  }

  /** 当前持有原因（view 判定（仅 compaction）⊕ 撤回标志 ⊕ pi 侧压缩事实；piCompactingBlocked 由 compaction_end 事件释放）。 */
  function currentHold(sessionId: string, state: RuntimeState): HoldReason | 'compacting-pi' | null {
    const fromView = holdReasonOf(viewOf(sessionId))
    if (fromView !== null) return fromView
    // revoking 判定（消息撤回 D2）：registry 私有标志，不进 occupancy 派生视图通道——
    // view 优先保持「叠加时按 view 原因报告」的最小改动语义（叠加 hold 任一非 null 即持有）。
    if (state.revoking) return 'revoking'
    return state.piCompactingBlocked ? 'compacting-pi' : null
  }

  /**
   * prompt + compaction 拒绝等待重提（v3 受理即出站的唯一重试场景）：
   * - 'compacting'（TOCTOU：手动压缩已开始但 view 派生视图未落，holdReasonOf 读不到）→
   *   'reject-other' 复位 turn + 置 `piCompactingBlocked`（pi 侧权威事实），**按
   *   compaction_end 事件释放**（事件驱动，不按挂钟轮询——规则 19：等边沿，不烧预算；
   *   也防事件丢失时死循环）后循环重提（§3.6 compaction 持有保留）。
   * - 其余错误原样抛（内核按受理失败首败即停收尾，ADR-0122）。**[u5a 退役] v2 的
   *   'processing' 分型重试随忙闲门禁退役**：受理即出站下全部文本投递恒带
   *   streamingBehavior（intent 映射），pi 忙时入队不拒（agent-session.js:1515-1524）
   *   ——processing 拒绝仅剩「无 behavior 直投（sendDirect，新 session 必 idle 无竞态）
   *   撞 runtime 不知情幽灵 turn」的异常形态，按真失败首败即停显式上报，不再反转
   *   occupancy（转移行随之零消费，词表派发点审计覆盖）。
   *
   * 返回值（pi1-disposition-chat-flow D1①）：响应 `data.disposition`（pi 1.0 权威去向
   * 判定：handled=被扩展命令接管 / queued=排队 / started=即将开跑；pi < 1.0 或 mock 无
   * 字段 → undefined，调用方行为与升级前一致）。无标记条目的终局消费在 deliverOne
   *（handled/queued/started 三值同为「pi 已受理输入」的确定性事实）；带标记条目仅
   * handled 即终局（D2③ 兜底），queued/started 等待 message_end 标记回执。
   * （命令档 prompt 不限时豁免已随 ADR-0122 防御机制清查退役——RPC 墙钟整体删除，
   * 命令与普通消息同参调用。）
   */
  async function promptAwaitingCompaction(
    sessionId: string,
    state: RuntimeState,
    client: IPiEngine,
    text: string,
    opts: DeliverOptions,
  ): Promise<InputDisposition | undefined> {
    for (;;) {
      try {
        // PiMessage = unknown（端口层宽类型，pi-engine.ts 头注「类型系统对 pi 动态响应
        // 认输」）：disposition 已在 rpc-client 出口经 parseInputDisposition 归一（值域
        // 校验 + 非法值 undefined + warn），此处窄形状断言只读已归一字段。
        // 命令档墙钟豁免（D14③① timeoutMs=0 不限时档）已随 ADR-0122 防御机制清查退役
        //（RPC 墙钟整体删除），命令与普通消息同参调用。
        const res = (await client.prompt(text, opts.images, opts.behavior)) as { disposition?: InputDisposition } | undefined
        return res?.disposition
      } catch (e) {
        if (classifyBusyRejection(e) !== 'compacting') throw e
        warn('prompt rejected (compaction in progress) — holding until compaction ends, sid=', sessionId)
        const view = viewOf(sessionId)
        if (view) applySessionOccupancyTransition(view, deps.getMessageBus(), 'reject-other')
        state.piCompactingBlocked = true
        await waitDeliverable(sessionId, state)
        if (state.disposed) throw e
        // [受理前脉冲统一] 重试 prompt 前补 dispatching 前置换位（与 deliverOne 主路径的
        // markDispatchingIfIdle 同语义）：reject-other 已把 occupancy 收回 idle，等待边沿的
        // 挂起期不呈 dispatching；重试受理成功即将开跑，RPC 往返窗内不呈 idle（RT-4#10）。
        // dispatching 置位唯一形态 = prompt 发起前——响应后写点已退役（error-turn-dispatch-stall）。
        markDispatchingIfIdle(sessionId)
      }
    }
  }

  function classifyBusyRejection(e: unknown): PromptRejectionReason | null {
    return classifyPromptRejection(e instanceof Error ? e.message : String(e))
  }

  /**
   * 投递前置检查（抑制/撤销）：entryId 缺席（agent 通路段）恒放行；抑制 = rebuild 判定
   * 已送达（只记账不碰 pi）；撤销 = 持有期条目离册（撤销只终结未受理条目）。
   */
  function skipSuppressedOrRevoked(state: RuntimeState, handle: DeliveryHandleV2, entryId?: string): boolean {
    if (entryId === undefined) return false
    if (state.suppressed.has(entryId)) {
      state.suppressed.delete(entryId) // rebuild 判定已送达：只记账，不碰 pi
      return true
    }
    return !stillActive(handle, entryId)
  }

  /**
   * dispatching 置位（idle 门，D3①）：view 缺席或生成中 no-op——生成中出站保持 generating
   * 不覆盖（原回合脉冲全程不错乱，★3）。occupancy 置位先于 prompt（RT-4#10，RPC 往返窗
   * 内对预检/回收豁免不再呈 idle）。
   *
   * [pi-stall-detection D4/RL7] 置位边沿同时前置启动探测（幂等）：dispatching 窗口
   * （prompt 已受理、turn-start 未到）纳入第 1 层探测覆盖——窗口内 pi 挂死时 prompt RPC
   * 悬挂、turn-start 永不到达，探测不能等 turn-start 启动（PR4 形态）。turn-start 既有
   * start() 重置语义保留（受理期累计清零、回合期从零独立累计）。收回 idle 边沿的停止接线
   * 不在本文件逐点挂：接在转移原语单点（applySessionOccupancyTransition 对 idle /
   * reject-other / full-reset 统一停止），本文件三处收回写方（:895 busy 拒收、:1022 真失败
   * settleDispatching、:1026 handled 回落）与其余文件写方构造性覆盖。
   */
  /** [M4] 会话占用态空闲判定（markDispatchingIfIdle 与顺序捕获队头置位的同源判定）。 */
  function occupancyIdle(sessionId: string): boolean {
    const view = viewOf(sessionId)
    return (view?.occupancy?.turn ?? 'idle') === 'idle'
  }

  function markDispatchingIfIdle(sessionId: string): void {
    const view = viewOf(sessionId)
    if (view && (view.occupancy?.turn ?? 'idle') === 'idle') {
      applySessionOccupancyTransition(view, deps.getMessageBus(), 'dispatching')
    }
  }

  /**
   * dispatching 收尾（幂等门 = 仅恰在 dispatching 时执行）：
   * - 'reject-other'：[RT-4#10] prompt 真失败收尾（不卡 dispatching）。全部真失败均经
   *   本路径收尾（含 processing 拒绝——u5a 退役分型重试后按真失败抛出、不再反转
   *   occupancy；compacting 拒绝在 promptAwaitingCompaction 内等待重提不抛、不经本路径）
   *   ——幂等门只收尾仍停留 dispatching 的形态。
   * - 'idle'：[D3②] handled 终局主动回落（命令接管后输入已消费、无回合要跑；回落后的 idle
   *   是终态事实）。
   */
  function settleDispatching(sessionId: string, to: 'reject-other' | 'idle'): void {
    const view = viewOf(sessionId)
    if (view && (view.occupancy?.turn ?? 'idle') === 'dispatching') {
      applySessionOccupancyTransition(view, deps.getMessageBus(), to)
    }
  }

  /**
   * 受理终局（D1②③ + D3② + 命令终局事件化）：prompt 响应 disposition 即受理回执，
   * handled/queued/started 三值同为「pi 已受理输入」的确定性事实（零时间窗、零扫描、零
   * 持久化）——
   * - handled = 被扩展命令接管（输入已消费，不跟回合事件）；
   * - started = 已开跑（手打 skill / prompt 模板展开为正常回合——started 基终局，
   *   skill-input-marker-pollution；或命令清单假阳性当普通文本接住）；
   * - queued = 已入 pi steering/followUp 队列（技能展开后入队；「受理即完成意图传递」，
   *   后续消费由 pi 自主——若文本滞留被对账收回，经 adopt 通道重投，无双投）。
   * 终局动作统一：条目复用送达确认原语写 delivered tombstone（对账器见 tombstone 不重投，
   * 断线重连 resync 判重防线继承）+ session.deliveryHandled 一对一通知前端（静默收气泡，
   * 回合输出照常流入）。带标记条目维持原样：仅 handled 即终局（D2③：清单缺失时实际被
   * 接管的兜底），queued/started 等待 message_end 标记回执（D4）。资格判定先行
   *（confirmDelivered 有终局副作用，不得对不合格条目调用）。
   */
  function settleAcceptedEntry(
    sessionId: string,
    state: RuntimeState,
    handle: DeliveryHandleV2,
    entryId: string | undefined,
    disposition: InputDisposition | undefined,
  ): void {
    const unmarkedTracked = entryId !== undefined && state.unmarkedEntryIds.has(entryId)
    if (entryId !== undefined && disposition !== undefined &&
        (unmarkedTracked || disposition === 'handled') &&
        handle.confirmDelivered(entryId)) {
      state.submitted.delete(bareMarkerId(entryId))
      state.pendingRevoke.delete(entryId) // 离场事实 > cancel 意图（delivered 同优先级口径）
      notifyDeliveryHandled(sessionId, entryId)
    }
  }

  /** [M4] 队头回收：登记删除 + 顺序捕获队头解除 + occupancy 终局落位。抛错臂与 handled
   *  终局臂共用同一回收序列（抛错臂 remove 为既有先例）——两臂各写一份会漂移。 */
  function releasePromptHead(
    sessionId: string,
    entryId: string | undefined,
    settle: 'reject-other' | 'idle',
  ): void {
    if (entryId !== undefined) userKeyRegistry.remove(sessionId, entryId)
    if (entryId !== undefined) userKeyRegistry.endPrompt(sessionId, entryId)
    settleDispatching(sessionId, settle)
  }

  /**
   * deliverOne 出站资格前置检查（锁箱 → 抑制/撤销 → 持有等待 → 旧轮失效/撤销抑制/
   * 持有期撤销复查 → 活体 payload 同步 → 归档门）。返回 undefined = 本协程静默退出
   *（不变量：被撤销/旧轮/归档条目不得出站）；返回 { text } = 放行（text 可能已被
   * [C04-5] 活体 payload 原位替换）。
   */
  /** 会话记录锁箱（T6）：读取失败未解锁前拒绝一切投递（补投裁决不可用，宁拒不盲投）。 */
  function assertTranscriptUnlocked(sessionId: string): void {
    const lockedReason = lockedTargets.get(sessionId)
    if (lockedReason !== undefined) throw new Error(`session transcript locked: ${lockedReason}`)
  }

  /** [C05-4] 持有窗内登记的撤销意图抑制消费（consume-once，persist-failed parked 留守形态）：
   * 释放边沿出站前拦截——用户刚尝试撤销的正文不得在「结果未定」形态下照投。意图由用户重试
   * cancel（写盘恢复后补落终局）或重启重放兑现。
   * [DR-6] 消费独立集 revokeHoldSuppressed（撤销意图语义；suppressed 是 rebuild 已判
   * 送达，两语义消费点不同——顶部检查不读本集，resync 重试不被当已送达吞掉）。 */
  function consumeRevokeHoldSuppressed(state: RuntimeState, sessionId: string, entryId: string | undefined): boolean {
    if (entryId !== undefined && state.revokeHoldSuppressed.has(entryId)) {
      state.revokeHoldSuppressed.delete(entryId)
      warn('hold released: entry suppressed by in-window revoke intent (persist-failed parked form) — dispatch skipped, sid=', sessionId, 'id=', entryId)
      return true
    }
    return false
  }

  /** [C04-5] 出站交接前以条目当前 payload 为准：持有窗内 pending edit 已原位替换内核条目
   *（内核 edit 对未交接的批内条目放行），attemptSend 时的批载荷快照已陈旧——替换后出站
   * 必须是新文本（改口丢失 = 撤回粒度之外的第二个不变量违例）。 */
  function refreshStaleText(handle: DeliveryHandleV2, entryId: string | undefined, text: string): string {
    if (entryId === undefined) return text
    const live = handle.entriesFull().active.find((e) => e.id === entryId)
    if (live && live.payload.kind === 'text') text = live.payload.content
    return text
  }

  /** [C01-1] 出站归档门（文本通路）：归档事实 = deps.isSessionArchived（ArchiveService 权威）。
   * 归档后任何出站（重放补投 / 持有释放续投 / 新投递）一律中止 + 显式上报，不照投（开关表
   * 「目标已归档 → 跳过 + 上报」行；此前仅重放入口查一次，持有释放续投与直投靠
   * ensureActive 对归档会话 restore 失败兜底成错误气泡）。抛错走 port.send 首败收尾
   *（条目留守 failed + 失败上报），重试归用户恢复会话后 resync。 */
  function assertNotArchived(sessionId: string): void {
    if (deps.isSessionArchived?.(sessionId) === true) {
      deps.getMessageBus()?.publish(sessionId, {
        type: 'message.error',
        payload: { sessionId, message: '目标会话已归档，已中止投递；消息保留在投递记录，恢复会话后由用户重发。' },
      })
      throw new Error('target archived: delivery aborted (C01-1 outbound archive gate)')
    }
  }

  async function deliverOnePreflight(
    sessionId: string,
    state: RuntimeState,
    handle: DeliveryHandleV2,
    entryId: string | undefined,
    text: string,
  ): Promise<{ text: string } | undefined> {
    assertTranscriptUnlocked(sessionId)
    if (skipSuppressedOrRevoked(state, handle, entryId)) return
    await waitDeliverable(sessionId, state)
    // [DR2-2] 旧轮协程失效（requeue = 新出站轮契约）：持有窗挂起期间条目被摘出原批
    //（persist-failed 撤销留守 parkAsFailed 同步摘批）又被 resync / failed 编辑 requeue
    // 时，本协程所属旧出站轮对该条目已无出站权——释放边沿直接跳过（抑制消费与派发
    // 都不属于旧轮；confirmAccepted 对非批成员结构性落空）。不跳过则旧轮照投 + 新轮
    //（requeue 后 onSendOk → pump 组批）再投 = 同一承诺出站两次。直投 / 重放通路不传
    // entryId，不受本裁决。
    if (entryId !== undefined && !handle.isInflightBatchMember(entryId)) return // [DR2-2] 旧轮失效·文本通路
    if (consumeRevokeHoldSuppressed(state, sessionId, entryId)) return
    if (entryId !== undefined && !stillActive(handle, entryId)) return // 持有期被撤销：撤销生效
    const liveText = refreshStaleText(handle, entryId, text)
    assertNotArchived(sessionId)
    return { text: liveText }
  }

  /**
   * 单条出站交接（port.send 的逐条实现 + sendDirect 共用）：
   * 抑制/撤销检查 → 持有等待（v3 仅 compaction/revoking——受理即出站无忙闲等待）→
   * 显式投递放行 → ensureActive → skill 注入 → prompt（compaction 拒绝等待重提）→
   * 受理终局 → skillNotice → 记账置位。occupancy 'dispatching' 置位 = prompt 发起前的
   * markDispatchingIfIdle 前置换位（仅空闲时；RT-4#10 RPC 往返窗不呈 idle）——prompt
   * 响应后的写点已退役（error-turn-dispatch-stall：响应帧晚于终局事件帧时会把已收尾
   * 回合打回 dispatching 且无事件复位，根因见 markSessionActive 注释）；
   * lastActiveAt/workspace 记账晚于 prompt 受理（markSessionActive）。终局分派细则见
   * settleAcceptedEntry / settleDispatching 的 JSDoc。
   * entryId = 本段对应的内核条目 id（resolveOutboundEntryId 按 marker 定位直传；无标记
   * 命令段经活跃集全文匹配回身份）——撤销/抑制判定的唯一锚是条目身份，同文本多条互不
   * 误伤（V 裁决 R2-A2）。
   */
  /** 执行派发事实（v13.1 D3 注入锚）：prompt / sendCustomMessage 被 pi 受理 = 消息已进入
   * 目标执行通道——envelope 携带的债权 meta 在此锚定 injected（受理/内核 accept 不再注入）。
   * 回调失败非阻塞（warn 显形）。文本通路（deliverOne）与 custom 通路（settleCustomAccepted）
   * 同一注入锚，单一实现。 */
  function anchorDispatchAccepted(sessionId: string, envelope: DeliveryMessage | undefined): void {
    if (envelope === undefined) return
    try {
      deps.onDispatchAccepted?.(sessionId, envelope)
    } catch (e) {
      warn('onDispatchAccepted callback failed (non-blocking), sid=', sessionId, e)
    }
  }

  /** [remote-use-mobile-v2 §6.3 fallback] prompt 受理即整表广播（既有 config.sessions
   * 通道补发，不加新事件类型）：未读信号的「新投递」触发源——客户端以 lastActiveAt
   * 推进 diff 点亮非活跃会话未读。频度契约 = 每次投递受理恰好一帧（事件边界去重，
   * 禁定时器合帧；护栏单测 broadcast-session-list-fanout.test.ts 钉住）。广播失败不
   * 影响投递受理回执（推补充通道 best-effort，ADR-0097——丢失由重连快照/整表拉取收敛）。 */
  function broadcastSessionListSafe(sessionId: string): void {
    try {
      deps.broadcastSessionList?.()
    } catch (e) {
      warn('broadcastSessionList failed (non-blocking), sid=', sessionId, e)
    }
  }

  /** prompt 执行 + compaction 拒绝等待重提的包装：拒绝即 dispatching 位收尾（reject-other）
   * 后原样上抛（投递失败收尾归调用方）。 */
  async function promptOrReject(
    sessionId: string,
    state: RuntimeState,
    client: IPiEngine,
    injectionText: string,
    opts: DeliverOptions,
  ): Promise<InputDisposition | undefined> {
    try {
      return await promptAwaitingCompaction(sessionId, state, client, injectionText, opts)
    } catch (e) {
      settleDispatching(sessionId, 'reject-other')
      throw e
    }
  }

  async function deliverOne(
    sessionId: string,
    state: RuntimeState,
    handle: DeliveryHandleV2,
    text: string,
    opts: DeliverOptions = {},
    entryId?: string,
  ): Promise<void> {
    const preflight = await deliverOnePreflight(sessionId, state, handle, entryId, text)
    if (preflight === undefined) return
    text = preflight.text
    // [D4] 显式投递清标记（新意图）：先于 ensureActive/restore（restore-abort 读不到标记即不掐）
    userStoppedGate.consumeForExplicitDelivery(sessionId)
    const client = await deps.ensureActive(sessionId)
    watchClient(sessionId, state, handle, client)
    // [A1 切源] session cwd 作 project skill 扫描基准——视图缺失时 undefined = global-only
    //（宁缺毋错，不猜 cwd）
    const injection = await injector.inject(client, text, deps.getSession(sessionId)?.cwd)
    // [M4] 顺序捕获队头（判定与 markDispatchingIfIdle 同源；transition 前读 idle——置位后
    // occupancy 进 dispatching，idle 判定须先于它）。busy/steer 不置位 = 退回摘要匹配现状。
    const idleAtPrompt = occupancyIdle(sessionId)
    // [C01-2] ensureActive/inject 往返窗撤销复查（与持有窗复查同型）：窗内被撤销的条目已
    // 本地终结（撤销回执属实），文本不得继续出站落会话记录（R1）；先于 user-key 登记执行
    // ——撤销过的条目不得复活登记（「撤销即出册」纪律）。
    if (entryId !== undefined && !stillActive(handle, entryId)) return
    // [C01-2] 出站交接申报：文本即将进底层通道（prompt RPC）——此后该条目的 pending
    // revoke/edit 由编排层显式忙拒（文本已出本地之手，撤销/替换不再可能拦截），出站完成
    // 后下一边沿重试（受理转 delivering 后走既有收回路径）。
    if (entryId !== undefined) handle.markHandoffStarted(entryId)
    if (entryId !== undefined) userKeyRegistry.update(sessionId, entryId, injection.text)
    markDispatchingIfIdle(sessionId)
    if (entryId !== undefined && idleAtPrompt) userKeyRegistry.beginPrompt(sessionId, entryId)
    let disposition: InputDisposition | undefined
    try {
      disposition = await promptOrReject(sessionId, state, client, injection.text, opts)
      // 执行派发事实（v13.1 D3 注入锚）：prompt 被 pi 受理 = 消息已进入目标执行通道。
      anchorDispatchAccepted(sessionId, opts.envelope)
    } catch (e) {
      releasePromptHead(sessionId, entryId, 'reject-other')
      throw e
    }
    settleAcceptedEntry(sessionId, state, handle, entryId, disposition)
    if (disposition === 'handled') {
      // [M4] handled 终局（命令接管，永无 message_end 回执）：登记与顺序捕获队头一并回收
      // ——防幽灵队头在后续 message_end 上误捕获。
      releasePromptHead(sessionId, entryId, 'idle')
    }
    publishSkillNotices(deps.getMessageBus(), sessionId, text, injection.notices, deps.getWatermark?.(sessionId), entryId)
    // [occupancy 置位退役] 记账-only（dispatching 置位归 prompt 发起前的 markDispatchingIfIdle，
    // 竞态根因见 markSessionActive 注释——handled 终局回落语义由上方 settleDispatching 承担）
    markSessionActive(sessionId)
    broadcastSessionListSafe(sessionId)
  }

  /**
   * custom 出站 + compaction 拒绝等待重提（card-09-2 §3.5/§6）：
   * 内部命令经 prompt 执行，先于 pi 自身压缩检查（dist/core/agent-session.js:1718-1734），
   * 所以提交侧门禁必须完全由本层承担——每次出站前复核 currentHold（含 piCompactingBlocked），
   * 持有未解除则等 compaction_end / hold 释放边沿；pi 仍报 compacting 拒绝时按与 text 同款
   * 事件驱动路径等待（applySessionOccupancyTransition('reject-other') + 置位 + 边沿重提），
   * 不做时间轮询。deliverAs 由 intent 映射（idle 显式 steer 亦合法，见设计 §3.4）。
   */
  /** 持有期等待段：hold 在册则等释放边沿（事件驱动）；等待窗内 disposed 即显式失败。 */
  async function waitCustomHoldReleased(sessionId: string, state: RuntimeState): Promise<void> {
    if (currentHold(sessionId, state) === null) return
    await waitDeliverable(sessionId, state)
    if (state.disposed) throw new Error('[session-delivery] disposed while waiting for custom delivery hold')
  }

  /** compaction 拒绝分支（事件驱动路径，无时间轮询）：占用位 reject-other + 置位 + 等边沿
   * 重提；等待窗内 disposed 把原拒绝上抛（受理未发生）。 */
  async function retryAfterCompactionRejection(sessionId: string, state: RuntimeState, rejection: unknown): Promise<void> {
    warn('custom send rejected (compaction in progress) — holding until compaction ends, sid=', sessionId)
    const view = viewOf(sessionId)
    if (view) applySessionOccupancyTransition(view, deps.getMessageBus(), 'reject-other')
    state.piCompactingBlocked = true
    await waitDeliverable(sessionId, state)
    if (state.disposed) throw rejection
  }

  async function sendCustomAwaitingCompaction(
    sessionId: string,
    state: RuntimeState,
    client: IPiEngine,
    payload: CustomPayload,
    behavior: 'steer' | 'followUp',
  ): Promise<void> {
    for (;;) {
      await waitCustomHoldReleased(sessionId, state)
      try {
        await client.sendCustomMessage({
          content: payload.content,
          details: payload.details,
          deliverAs: behavior === 'followUp' ? 'followUp' : 'steer',
        })
        return
      } catch (e) {
        if (classifyBusyRejection(e) !== 'compacting') throw e
        await retryAfterCompactionRejection(sessionId, state, e)
        markDispatchingIfIdle(sessionId)
      }
    }
  }

  /**
   * deliverCustomOne 出站资格前置检查（与 deliverOnePreflight 同型，custom 平行分支）：
   * 锁箱 → 抑制/撤销 → 持有等待 → 旧轮失效/撤销抑制/持有期撤销复查 → 归档门。
   * 返回 'skip' = 本协程静默退出。
   */
  async function deliverCustomOnePreflight(
    sessionId: string,
    state: RuntimeState,
    handle: DeliveryHandleV2,
    entryId: string | undefined,
  ): Promise<'skip' | undefined> {
    assertTranscriptUnlocked(sessionId)
    if (skipSuppressedOrRevoked(state, handle, entryId)) return 'skip'
    await waitDeliverable(sessionId, state)
    // [DR2-2] 旧轮协程失效（与 deliverOne 同语义，custom 平行分支同裁决）：不在批 = 旧轮
    // 无出站权，重排条目由新轮唯一出站。
    if (entryId !== undefined && !handle.isInflightBatchMember(entryId)) return 'skip' // [DR2-2] 旧轮失效·custom 通路
    // [C05-4] 持有窗内登记的撤销意图抑制（与 deliverOne 同语义，consume-once；
    // [DR-6] 独立集 revokeHoldSuppressed，消费点与顶部 suppressed 检查分离）。
    if (consumeRevokeHoldSuppressed(state, sessionId, entryId)) return 'skip'
    if (entryId !== undefined && !stillActive(handle, entryId)) return 'skip'
    // [C01-1] 出站归档门（deliverCustomOne 与 deliverOne 同语义，见其注释）。
    if (deps.isSessionArchived?.(sessionId) === true) {
      deps.getMessageBus()?.publish(sessionId, {
        type: 'message.error',
        payload: { sessionId, message: '目标会话已归档，已中止投递；消息保留在投递记录，恢复会话后由用户重发。' },
      })
      throw new Error('target archived: delivery aborted (C01-1 outbound archive gate, custom)')
    }
    return undefined
  }

  /** custom 出站尾段记账（受理事实锚定 + 活跃记账 + 未读广播；共享子函数见
   * anchorDispatchAccepted / broadcastSessionListSafe）。 */
  function settleCustomAccepted(sessionId: string, envelope?: DeliveryMessage): void {
    anchorDispatchAccepted(sessionId, envelope)
    markSessionActive(sessionId)
    broadcastSessionListSafe(sessionId)
  }

  /**
   * custom_message 单条出站交接（agent 跨会话投递专用平行分支）：保留 waitDeliverable /
   * ensureActive / markDispatchingIfIdle / 记账，刻意**不经** splitComposed（裸标记拆段）、
   * skill 注入（来源标注与内容都不得被注入改写）与 withDeliveryMarker。送达事实不在
   * prompt 受理处宣称：由 message_end / get_entries 的 details.deliveryId 复核（见
   * confirmByMessageEnd / transcriptHasCustomDetailsId）。
   */
  async function deliverCustomOne(
    sessionId: string,
    state: RuntimeState,
    handle: DeliveryHandleV2,
    payload: CustomPayload,
    behavior: 'steer' | 'followUp',
    entryId?: string,
    envelope?: DeliveryMessage,
  ): Promise<void> {
    const preflight = await deliverCustomOnePreflight(sessionId, state, handle, entryId)
    if (preflight === 'skip') return
    userStoppedGate.consumeForExplicitDelivery(sessionId)
    const client = await deps.ensureActive(sessionId)
    watchClient(sessionId, state, handle, client)
    // fail-closed：桥未注册时绝不降级成 client.prompt(payload.content)——那会把 agent
    // 文本伪装成用户消息，来源标注与回执凭据同时丢失。
    if (typeof client.sendCustomMessage !== 'function') {
      throw new Error('[session-delivery] pi client has no sendCustomMessage bridge — refusing text fallback (fail-closed)')
    }
    // [C01-2] ensureActive 往返窗撤销复查 + 出站交接申报（与 deliverOne 同语义）。
    if (entryId !== undefined && !stillActive(handle, entryId)) return
    if (entryId !== undefined) handle.markHandoffStarted(entryId)
    markDispatchingIfIdle(sessionId)
    try {
      await sendCustomAwaitingCompaction(sessionId, state, client, payload, behavior)
    } catch (e) {
      settleDispatching(sessionId, 'reject-other')
      throw e
    }
    settleCustomAccepted(sessionId, envelope)
  }

  /**
   * handled 终局通知（D1③）：一次性事件消息（非 last-value 快照），一对一告知前端该
   * clientUuid 已离开投递系统——前端消费（U2）= 复用回滚三件套静默清除乐观气泡，无错误
   * 提示。通知缺席（断连窗口丢失）由 D1⑤ 孤儿对账兜底（派生视图判据双分支）。
   */
  function notifyDeliveryHandled(sessionId: string, clientUuid: string): void {
    deps.getMessageBus()?.publish(sessionId, {
      type: 'session.deliveryHandled',
      payload: { sessionId, clientUuid },
    })
  }

  // ── pi 事件订阅：送达回执 + compaction_end 触发点 ────────────────────────

  /** 订阅当前 pi 句柄的事件流（幂等；句柄变更 = pi 被回收/崩溃后 respawn → 触发点④）。 */
  function watchClient(
    sessionId: string,
    state: RuntimeState,
    handle: DeliveryHandleV2,
    client: IPiEngine,
  ): void {
    if (state.client === client && state.unsubClient) return
    state.unsubClient?.()
    state.unsubClient = undefined
    const wasUnattached = state.client === undefined
    const changed = state.client !== undefined && state.client !== client
    state.client = client
    if (changed) {
      // pi 重生（崩溃/回收后 respawn）：旧进程的事件流已断，compaction_end 永不再来——
      // pi 侧压缩事实随旧进程作废，标记必须随之重置，否则 waitDeliverable 以
      // 'compacting-pi' 永久持有（自愈入口，R2-A1；无标记时重置为幂等无害）。
      state.piCompactingBlocked = false
      notifyWaiters(state) // 自愈即边沿：唤醒持有期等待者复核（MF-1-9）
    }
    if (changed || wasUnattached) {
      // [D2 清单新鲜度] 附着 / 重生后命令清单快照重新拉取（异步，不阻塞投递路径；只经已附着
      // 句柄读取不拉起 pi——就绪前按旧快照 / 缺失兜底判定，分支 c 覆盖行为正确性）。
      void refreshCommandList(sessionId, state)
    }
    if (typeof client.onEvent !== 'function') {
      // 装配侧缺失（部分测试替身）：无事件流 → 送达回执退化为对账器 transcript 扫描，
      // 投递本身照常（不因此失败）
      warn('client event stream unavailable — receipts degrade to reconcile-only, sid=', sessionId)
      return
    }
    state.unsubClient = client.onEvent((event) => {
      const e = event as {
        type?: unknown
        message?: { role?: unknown; content?: unknown; customType?: unknown; details?: unknown }
        steering?: unknown
        followUp?: unknown
      }
      if (e.type === 'message_end') confirmByMessageEnd(state, handle, e.message)
      else if (e.type === 'compaction_end') {
        state.piCompactingBlocked = false // pi 侧压缩结束 = 持有释放条件（D6）
        notifyWaiters(state) // 压缩结束边沿：唤醒持有期等待者（MF-1-9；interpreter 同事件内复位派生视图）
        void reconcile(sessionId, 'compaction-end')
      } else if (e.type === 'queue_update') {
        // queue_update 全量快照（pi 每次队列变更广播；§3.6 新增消费）：文本镜像口径
        // （pi `_steeringMessages` / `_followUpMessages` 两数组，通知不在其内——通知经
        // sendCustomMessage 直入真实队列不进镜像，agent-session.js:1746-1770）。登记为
        // 最新快照供 piQueueDepth 消费；快照缺字段按空数组保守收敛（宽类型事件，形状
        // 漂移不炸投递链路）。
        state.piQueueTexts = [
          ...(Array.isArray(e.steering) ? (e.steering as string[]) : []),
          ...(Array.isArray(e.followUp) ? (e.followUp as string[]) : []),
        ]
      }
    })
    if (changed) {
      warn('pi handle changed (respawned) — reconciling transcript, sid=', sessionId)
      void reconcile(sessionId, 'pi-restored')
    }
  }

  /**
   * 送达终局的写盘失败可见化（[C05-4/C05-5] 可见性边）：confirmDelivered false 且条目
   * 仍以非终态留守活跃集 = ack 持久化失败形态（未知 id / 已终态同归 false，但条目已
   * 离场）——消息已进 pi 而本地终局未落盘，用户必须知道（否则气泡永不收、重启可能重投）。
   * 显式上报一次（事实驱动：每回执边沿重入均重报，与幂等重试语义一致）；恢复 = 写盘
   * 恢复后任一回执边沿 / 对账 / resync 重驱动 confirmDelivered 补落终局。
   */
  function confirmDeliveredVisible(sessionId: string, rt: SessionRuntime, id: string): boolean {
    const ok = rt.handle.confirmDelivered(id)
    if (ok) return true
    const entry = rt.handle.entriesFull().active.find((e) => e.id === id)
    if (entry === undefined || (entry.state !== 'queued' && entry.state !== 'delivering' && entry.state !== 'failed')) {
      return false
    }
    warn('delivery confirmation ack persist failed; entry stays non-terminal, delivery fact kept (visible report), sid=', sessionId, 'id=', id)
    deps.getMessageBus()?.publish(sessionId, {
      type: 'message.error',
      payload: {
        sessionId,
        message: `消息已送达但本地终局写入失败（${id}）：磁盘恢复后对账将自动补记；期间该消息可能随会话重开重投一次。`,
      },
    })
    return false
  }

  /**
   * custom 通路的送达回执（confirmByMessageEnd 分支一）：回执凭据 = details.deliveryId
   *（裸标记不进 content/LLM）：submitted 表用同一 id 登记，active 兜底覆盖回执先于
   * port.send 受理的竞态。
   */
  function confirmCustomByDetailsId(
    state: RuntimeState,
    handle: DeliveryHandleV2,
    rt: SessionRuntime,
    message: { role?: unknown; content?: unknown; customType?: unknown; details?: unknown },
  ): void {
    const sessionId = state.sessionId
    const detailsId = customDeliveryIdOf(message.details)
    if (detailsId === undefined) return
    const bare = bareMarkerId(detailsId)
    const record = findSubmittedByMarker(state, bare)
      ?? (stillActive(handle, detailsId) ? { id: detailsId, text: '' } : undefined)
    if (record && confirmDeliveredVisible(sessionId, rt, record.id)) {
      state.pendingRevoke.delete(record.id)
      state.submitted.delete(bare)
    }
  }

  /**
   * 文本通路的送达回执（confirmByMessageEnd 分支二，本通道唯一送达判据）：
   * message_end(user) 文本命中裸标记 → 条目 delivered。标记 id 精确匹配（身份）
   * 取代计数 FIFO / 文本匹配（D2 不采用项①②）。
   */
  function confirmTextByMarkers(state: RuntimeState, rt: SessionRuntime, text: string): void {
    const sessionId = state.sessionId
    for (const bare of extractMarkerIds(text)) {
      const record = findSubmittedByMarker(state, bare)
      // [C04-1] 归属校验（出站回显位判据）：裸标记命中必须伴随完整出站文本（record.text =
      // 正文 + 尾标记）。标记字面量只是身份凭据——任意进入会话记录的 user 文本（用户粘贴 /
      // 他方注入）含排队承诺的裸标记不构成送达事实；「正文 + 标记」整体在场才是「裁决只认
      // 会话记录」的送达事实（合批降级整批出站形态下 record.text 为消息子串，includes 同覆
      // 盖）。custom 通道的主判据 = details.deliveryId（上方分支），本分支是文本通道唯一
      // 送达判据，两通道判据键不通用（F41 对账口径）。
      if (record === undefined || record.text === '' || !text.includes(record.text)) continue
      if (confirmDeliveredVisible(sessionId, rt, record.id)) {
        state.pendingRevoke.delete(record.id) // delivered 事实 > cancel 意图 → 意图了结（dmg-r1-2）
        state.submitted.delete(bare)
      }
    }
  }

  /**
   * 送达回执（D2 第二阶段）分流：custom 通路凭 details.deliveryId，文本通路凭裸标记。
   */
  function confirmByMessageEnd(
    state: RuntimeState,
    handle: DeliveryHandleV2,
    message: { role?: unknown; content?: unknown; customType?: unknown; details?: unknown } | undefined,
  ): void {
    if (!message) return
    const rt = runtimes.get(state.sessionId)
    if (rt === undefined) return
    if (message.role === 'custom' && message.customType === SESSION_MANAGER_CROSS_SEND_CUSTOM_TYPE) {
      confirmCustomByDetailsId(state, handle, rt, message)
      return
    }
    if (message.role !== 'user') return
    const text = piContentText(message.content)
    if (text === '') return
    confirmTextByMarkers(state, rt, text)
  }

  // ── 对账器（D3） ────────────────────────────────────────────────────────

  /** 对账入口（五触发点共用）：空闲 + pi 槽位非空 → clear_queue → 三分处置。 */
  async function reconcile(sessionId: string, trigger: ReconcileTrigger): Promise<void> {
    const rt = runtimes.get(sessionId)
    if (!rt || rt.disposed || rt.reconciling) return
    const view = viewOf(sessionId)
    if (!view) return
    // 触发条件①：非持有（gate = holdReasonOf：compacting / handoff）。settling 持有已随
    // u5a 本地队列退役（:389-396 登记与 :431 triggerOfHold 注释互证）——对账在 settling
    // 期照常运行：pi 唯一队列忙时入队不拒，无 post-run 保守档。
    if (holdReasonOf(view) !== null) return
    const now = Date.now()
    if (now - rt.lastReconcileAt < RECONCILE_MIN_INTERVAL_MS) return
    rt.reconciling = true
    rt.lastReconcileAt = now
    try {
      // 事件型触发统一经 clientForAttachedTrigger（ensureActive 幂等读取 + watchClient 重挂）：
      // 不能拿 rt.client 旧引用短路——pi 重生后旧句柄是尸体，changed 分支（压缩标记自愈入口）
      // 永远不会被触发。事件来自活进程时 ensureActive 返回同一实例（幂等，零成本）。
      const client = await clientForAttachedTrigger(sessionId, rt)
      const primitive = client ? queuePrimitive(client) : null
      if (primitive) {
        // 触发条件②：pi 槽位非空——槽位真值取 clear_queue 返回值（pi 权威、操作时刻；PS-65）
        const cleared = await primitive.clearQueue()
        const texts = [...cleared.steering, ...cleared.followUp]
        if (texts.length > 0) {
          warn(`reconcile(${trigger}): reclaimed ${texts.length} parked message(s), sid=`, sessionId)
          await disposeCleared(sessionId, rt, texts)
        }
      }
      // [ADR-0122 退役登记] 原第二段「在途未确认扫描（sweepInFlight：10s 宽限 + transcript
      // 比对 + 命令条目静默终局）」已随命令终局事件化整体退役——在途条目的终局只由确定
      // 性事件驱动：prompt 响应 disposition（deliverOne 受理终局）、message_end 标记回执、
      // pi 断连事件（onPiDisconnected 批量显式失败）。「没收到回执」在连接正常时无现实
      // 成因（本机链路消息不丢），时间窗扫描是补偿性猜测。
      // 磁盘投递记录重放（§3.8 波 4，'pi-restored' 触发点尾接，一次性）：reattach / pi 重生
      // 的对账（clear_queue 收回 → rebuild transcript 判重）先行——rebuild 以原 id 重建的
      // 条目被重放的在册 skip 吸收，两段共享幂等闸；重放自身判重细则见 replayDeliveries。
      // 放 client 解析成功之后：clientForAttachedTrigger 失败（pi 拉不起）时跳过本轮（含
      // 重放），defer 到下一触发点（磁盘记录持久）。
      if (trigger === 'pi-restored' && client !== undefined) {
        await replayDeliveries(sessionId, rt)
      }
    } catch (e) {
      // §3.4 clear_queue 自身失败（pi 卡死）：本轮放弃，下轮触发点重试
      warn(`reconcile(${trigger}) failed (retry at next trigger), sid=`, sessionId, e)
    } finally {
      rt.reconciling = false
    }
  }

  /**
   * 事件型触发下的 client 解析（reconcile 唯一取 client 通道）：settled / compaction_end /
   * abort / pi restored 四类事件成立 = pi 必已附着（事件只能来自活进程），此时 ensureActive
   * 是幂等读取（不新建进程）且顺带 watchClient 重挂（句柄变更即压缩标记自愈 + pi-restored
   * 对账）；pi 已死（崩溃后的人为触发，如 abort）则 restore respawn——句柄刷新的唯一机会。
   */
  async function clientForAttachedTrigger(
    sessionId: string,
    rt: SessionRuntime,
  ): Promise<IPiEngine | undefined> {
    try {
      const client = await deps.ensureActive(sessionId)
      watchClient(sessionId, rt, rt.handle, client)
      return client
    } catch (e) {
      warn('reconcile: ensureActive failed (session not attached), sid=', sessionId, e)
      return undefined
    }
  }

  /**
   * 三分处置（D3；判别逻辑在本层——内核保持零 pi 依赖）：
   * - ① own：标记命中内核在册条目 → 重置 queued 至队首（保持原相对序）重投；
   * - ② rebuild：带标记但内核无记录（runtime 重启 reattach，判重表已清空）→ 先按标记对
   *   transcript 全量扫描判 delivered（已进 transcript 不重建投递），未进才重建条目重投。
   *   rebuild 身份判据 = 出站尾附锚（MF-2-1）：出站标记恒尾附（withDeliveryMarker 写侧
   *   同形），仅处于原文文末的提取 id 构成 rebuild 身份（D5-3/P5 口径：不 trimEnd）——
   *   文本中部/前部的合法形态标记字面量（用户从 transcript 复制的文本等）不重建投递，
   *   堵在途回收窗口「真 id own 重投 + 假 id rebuild 重投」的双重投递；
   * - ③ adopt：无身份承接的外来文本（无标记的 subagent notifyDone / scheduler 提醒等存量
   *   注入，或标记字面量全部非尾附锚）→ 收养：以新 id 入内核 FIFO 正常投递，不丢弃、不
   *   原样回塞。
   * exclude = delivery.cancel 的目标条目（目标回草稿、其余保持相对序自动重投，§3.1 场景 D）。
   */
  async function disposeCleared(
    sessionId: string,
    rt: SessionRuntime,
    texts: readonly string[],
    exclude?: ReadonlySet<string>,
  ): Promise<void> {
    const own: string[] = []
    const rebuild: Array<{ id: string; text: string }> = []
    const adopt: string[] = []
    const settledRevokes: string[] = []
    for (const text of texts) {
      classifyClearedText(text, rt, exclude, { own, rebuild, adopt, settledRevokes })
    }
    if (own.length > 0) {
      rt.handle.requeue(own)
      rt.handle.flush() // 重投立即出站（on-accept 受理即出站——flush 旁路忙闲门禁；compaction 持有仍由 waitDeliverable 拦截）
    }
    for (const id of settledRevokes) settleRevokedEntry(rt, id)
    for (const item of rebuild) await rebuildEntry(sessionId, rt, item.id, item.text)
    for (const text of adopt) adoptText(sessionId, rt, text)
  }

  /**
   * disposeCleared 单条文本的三分归类（D3①②③，判据见 disposeCleared 头注释）：把该文本
   * 应得的处置追加进 buckets——own 命中 id 列表 / rebuild 身份项 / adopt 原文。文本既有
   * 标记但全部不构成投递身份（无 record 承接且非尾附锚）时按③收养，不丢弃。
   */
  function classifyClearedText(
    text: string,
    rt: SessionRuntime,
    exclude: ReadonlySet<string> | undefined,
    buckets: { own: string[]; rebuild: Array<{ id: string; text: string }>; adopt: string[]; settledRevokes: string[] },
  ): void {
    const markers = extractMarkerIds(text)
    if (markers.length === 0) {
      buckets.adopt.push(text)
      return
    }
    // 尾附锚（MF-2-1；口径 msg-pipeline-debloat D5-3/P5 统一 =「剥除标记、不动其他
    // 字符」——文末判定在原文上精确 endsWith，不 trimEnd 吃尾随空白）：出站标记恒尾附
    // （withDeliveryMarker 读写同形），与 shared 撤回切条的严格文末口径一致；其余提取
    // id 处中部/前部，不构成 rebuild 身份
    const tailMarker = markers[markers.length - 1]!
    const tailAnchored = text.endsWith(markerLiteral(tailMarker))
    let dispatched = false
    let reclaimTarget = false
    for (const bare of markers) {
      const record = findSubmittedByMarker(rt, bare)
      const id = record?.id ?? bare
      if (exclude?.has(id)) {
        reclaimTarget = true // cancel 目标所在文本整体沉默（回草稿语义，不收养不重投）
        continue
      }
      if (record && rt.pendingRevoke.has(record.id)) {
        // 撤销待收回条目的文本被本轮 clear_queue 收回 = 收回兑现（dmg-r1-2）：终结
        // cancelled（回草稿由已发起的 cancel 调用闭环）并出意图集——该文本不再 own
        // 重投（重投会清撤销标记复活消息），所在文本整体沉默
        buckets.settledRevokes.push(record.id)
        reclaimTarget = true
        continue
      }
      if (record && stillActive(rt.handle, record.id)) {
        buckets.own.push(record.id)
        dispatched = true
        continue
      }
      if (bare === tailMarker && tailAnchored) {
        buckets.rebuild.push({ id, text })
        dispatched = true
      }
    }
    if (!dispatched && !reclaimTarget) {
      // 全部提取 id 均非尾附锚且无 record 承接：标记字面量不构成投递身份 → 按外来
      // 文本收养（新 id 正常投递），不丢弃
      buckets.adopt.push(text)
    }
  }

  /**
   * rebuild 处置：transcript 全量标记扫描（D5② 判重锚，仅 reattach/pi 重生低频事件）判 delivered
   * ——已送达 → 抑制真实投递只重建记账（tombstone 供 resync 判重）；未送达 → 正常重投。
   */
  async function rebuildEntry(sessionId: string, rt: SessionRuntime, id: string, text: string): Promise<void> {
    if (rt.pendingRevoke.has(id)) {
      // 撤销待收回条目不重建重投（dmg-r1-2 防御：正常不可达——待收回条目 submitted
      // 在册必走 own/settledRevokes 分支；意图留守由收回兑现或断连事件兑现收尾）
      warn('rebuild: skipped pending-revoke entry (revoke intent held), sid=', sessionId, id)
      return
    }
    // [C04-1] 归属判据：text = 出站全文（正文 + 尾标记），全文包含命中才算送达——
    // 伪造标记字面量（无正文在场）不构成送达事实，与 confirmByMessageEnd 同判据。
    const delivered = await transcriptHasExactText(sessionId, rt, text)
    if (delivered) rt.suppressed.add(id)
    await submitToKernel(sessionId, rt, { id, text, lane: 'direct' })
    if (delivered) {
      // 已进 transcript：只落终态记账（tombstone 供 resync 判重 / reattach 收养去重），不重投
      rt.handle.confirmDelivered(id)
      rt.submitted.delete(bareMarkerId(id))
    }
    warn(`rebuild: marker-only entry ${delivered ? 'delivered' : 'requeued'}, sid=`, sessionId, id)
  }

  /**
   * transcript 裸标记扫描（get_entries 全量按 uuid 查找；失败保守判未送达=重投，必达优先）。
   * [C04-1] 本函数降格为「无出站全文可考」时的回退判定（出册竞态，正常不可达）；主判据 =
   * transcriptHasExactText（出站全文包含，归属校验——标记字面量单独在场不构成送达事实）。
   */
  async function transcriptHasMarker(sessionId: string, rt: SessionRuntime, id: string): Promise<boolean> {
    const texts = await readTranscriptUserTexts(sessionId, rt)
    if (texts === null) return false
    const needle = markerLiteral(bareMarkerId(id))
    return texts.some((t) => t.includes(needle))
  }

  /**
   * custom_message 判重扫描（card-09-2 §6 / §4）：JSONL 中以 type:'custom_message' 落盘的
   * 跨会话条目，凭据是 details.deliveryId（不是 content 里的裸标记）。命中即已送达 ——
   * 投递记录重放只落终态记账、不重投；读取失败保守判未送达（必达优先，同 text 口径）。
   * [BL-F1] 重放裁决通路用三态版（transcriptCustomDetailsVerdict）：读失败 ≠ miss。
   */
  async function transcriptHasCustomDetailsId(sessionId: string, rt: SessionRuntime, id: string): Promise<boolean> {
    const client = rt.client
    if (!client) return false
    try {
      const msg = (await client.getEntries()) as { data?: { entries?: unknown } }
      const entries = msg.data?.entries
      if (!Array.isArray(entries)) return false
      return entries.some((entry) => {
        const e = entry as { type?: unknown; customType?: unknown; details?: unknown }
        return (
          e.type === 'custom_message' &&
          e.customType === SESSION_MANAGER_CROSS_SEND_CUSTOM_TYPE &&
          customDeliveryIdOf(e.details) === id
        )
      })
    } catch (e) {
      warn('custom transcript read failed (treated as not delivered), sid=', sessionId, e)
      return false
    }
  }

  /**
   * [BL-F1] transcript 全文包含判定三态版（重放裁决专用）：'delivered' = 已送达；
   * 'miss' = 可读且未命中；'read-failed' = transcript 不可读（无附着 client / entries
   * 形状异常 / 读取抛错）——不可读时「未命中」不可知，调用方不得当 miss 补投
   *（读失败窗内同文双投正是 T6 锁箱要防的形态）。其余调用点（resync/rebuild/撤销
   * 检查）维持布尔保守口径不变。
   */
  async function transcriptTextVerdict(sessionId: string, rt: SessionRuntime, text: string): Promise<TranscriptVerdict> {
    const texts = await readTranscriptUserTexts(sessionId, rt)
    if (texts === null) return 'read-failed'
    return texts.some((t) => t.includes(text)) ? 'delivered' : 'miss'
  }

  /**
   * [BL-F1] custom_message 判重三态版（重放裁决专用，transcriptTextVerdict 同族）：
   * 读取抛错 / entries 形状异常 / 无附着 client = 'read-failed'（不可知，不当 miss）。
   */
  async function transcriptCustomDetailsVerdict(sessionId: string, rt: SessionRuntime, id: string): Promise<TranscriptVerdict> {
    const client = rt.client
    if (!client) return 'read-failed'
    try {
      const msg = (await client.getEntries()) as { data?: { entries?: unknown } }
      const entries = msg.data?.entries
      if (!Array.isArray(entries)) return 'read-failed'
      const hit = entries.some((entry) => {
        const e = entry as { type?: unknown; customType?: unknown; details?: unknown }
        return (
          e.type === 'custom_message' &&
          e.customType === SESSION_MANAGER_CROSS_SEND_CUSTOM_TYPE &&
          customDeliveryIdOf(e.details) === id
        )
      })
      return hit ? 'delivered' : 'miss'
    } catch (e) {
      warn('custom transcript read failed (replay verdict unknown), sid=', sessionId, e)
      return 'read-failed'
    }
  }

  /**
   * transcript 全文包含判定（磁盘投递记录重放的无标记条目判重 + [C04-1] 带标记条目主判据）：
   * 已执行/已送达文本以 user entry 原文形态在 transcript——全文包含即高置信已受理。
   * 口径 = includes 子串：误判已送达的方向 = 不重投
   * （命令重复执行的副作用比漏投重），必达语义对无凭据条目让位于不重复执行。
   */
  async function transcriptHasExactText(sessionId: string, rt: SessionRuntime, text: string): Promise<boolean> {
    const texts = await readTranscriptUserTexts(sessionId, rt)
    if (texts === null) return false
    return texts.some((t) => t.includes(text))
  }

  /**
   * [C04-1] transcript 送达事实判定（撤销/编辑的 delivered 事实检查，同一归属判据）：在册
   * 出站全文命中（正文 + 尾标记）优先；无在册记录（出册竞态）回退裸标记字面量（宽度 = 旧
   * 判据，伪造面登记同 confirmByMessageEnd）。
   */
  async function transcriptDeliveredOf(sessionId: string, rt: SessionRuntime, id: string): Promise<boolean> {
    const submitted = rt.submitted.get(bareMarkerId(id))
    if (submitted !== undefined && submitted.text !== '') return await transcriptHasExactText(sessionId, rt, submitted.text)
    return await transcriptHasMarker(sessionId, rt, id)
  }

  /** 磁盘记录 meta.segments 的形状收窄（磁盘数据不可信：手改/版本漂移按无快照处理）。 */
  function recordSegmentsOf(record: { meta?: DeliveryMeta }): Segment[] | undefined {
    const raw = record.meta?.segments
    if (!Array.isArray(raw) || raw.length === 0) return undefined
    return raw.filter((s): s is Segment => typeof s === 'object' && s !== null)
  }

  /**
   * 重放（v13.1 design §1.4 / api §4 `replayDeliveries(target)`；T4/T9/T10/T11/D4 落点）：
   * `loadAll()` 读磁盘全量记录，逐条以会话记录裁决——
   * - **裁决只认会话记录**（不变量 5）：终局行（settled/ack）不蒙住裁决——「有终局、
   *   会话记录无该 deliveryId」的记录（受理回执先行、append 丢失的早 ack 窗口，失败点
   *   #10 / T9）照常补投；已 ok（markOk 销账索引）跳过（可丢索引，重扫无害）；
   * - ① 在册 skip：同 id 条目已在内核（对账 clear_queue 收回的 rebuild 重建 / 本轮已重放）
   *   ——rebuild 与重放共享原 id（裸标记身份），在册判定即幂等闸；
   * - ①' 收养双胞胎 skip：无标记条目已由对账收养（新 id 同文本）——不 skip 会与收养条目
   *   双投（命令重复执行）；
   * - ①'' 撤销意图 skip：pendingRevoke / redeemedRevokes 在册 = 用户撤销意图未消——
   *   重放不复活已撤销消息（取消终局行与新承诺行在磁盘同形，内存意图集是唯一区分锚）；
   * - ①''' per-record 补投标记 skip（D-09/V-08）：本进程已补投过的承诺不再补——重放
   *   可重复触发不无限重投；重启 = 新生命周期可再补一次（at-least-once 准确定义）；
   * - ② transcript 判重（id 精确匹配，v13.1 F41 裁决键）：custom = JSONL custom_message
   *   的 details.deliveryId（transcriptHasCustomDetailsId 零改造复用）；带标记 text =
   *   出站全文包含（transcriptHasExactText，[C04-1] 归属判据）；无标记 text 同函数同口径。
   *   命中 = 已送达：markOk 销账（ok 行）+ 既有终态记账链（submitToKernel + confirmDelivered，
   *   磁盘终局行单调累积闭环；内核判重吞掉的终局重报只补 ok，无副作用）；
   * - ③ 未命中 → 补投（deliverChatMessage 语义：入队不 abort——目标在跑时并入下一批，
   *   禁止中止在途执行）。非终局记录走既有保真重报入队（submitToKernel，幂等键不丢）；
   *   终局记录（settled 行在盘）经内核判重会被吞——走重放直投通道 redeliverRecordDirect
   *   （deliverCustomOne/deliverOne 同链路，envelope 不带债权 meta）。
   *
   * 单飞（D-06）：rt.replaying 同 target 至多一次重放在跑。目标未挂载（client 缺席）→
   * return 不报错（defer 到下一触发点，磁盘记录持久）。transcript 读取失败（IO/权限，
   * F39：内容乱码不可检测）→ 锁箱 + 上报 + 不补投（T6）。投递记录读取失败（同族 IO/
   * 权限，DiskStoreReadError）→ 上报 + 不补投（不锁箱：本文件的读失败不影响新消息
   * 受理——受理侧 persist 自己会 fail-visible 拒收）。corruptLines > 0（投递记录文件
   * 自身损坏，D4）→ 上报不重投。
   */
  /** 重放读失败上报（两型「读不到」分型文案，不静默；本轮不补投）。 */
  function reportReplayReadFailure(sessionId: string, e: unknown): void {
    // 两种「读不到」各有处置、都不静默：投递记录读失败（显式分型 DiskStoreReadError
    // 或其它 fs 故障）→ 本轮不补投 + 用户可见上报；恢复 = 下一触发点重读（事实驱动）。
    const detail =
      e instanceof DiskStoreReadError
        ? `delivery records unreadable: ${e.file}`
        : e instanceof Error
          ? e.message
          : String(e)
    warn('replay: delivery records read failed — no redelivery, sid=', sessionId, detail)
    deps.getMessageBus()?.publish(sessionId, {
      type: 'message.error',
      payload: {
        sessionId,
        message: `投递记录读取失败（${detail}），本轮跳过补投。恢复动作：检查文件权限/磁盘后重试对账。`,
      },
    })
  }

  /**
   * D4 v2 损坏行门（[C02-1/C05-1]）：损坏行已由装配点隔离（归档 <file>.corrupt + 完好
   * 部分可重放）→ 不再永久停摆该 target；隔离不可用（无文件元数据的替身 / 隔离执行
   * 失败）→ 维持保守上报不重投（损坏行的承诺不可信，补投可能双投）。返回 false = 本轮
   * 不补投（隔离不可用）。
   */
  function corruptLineGateOrWarn(sessionId: string, store: DeliveryStore, corruptLines: number): boolean {
    if (corruptLines === 0) return true
    const quarantine = corruptQuarantineInfoOf(store)
    const quarantined = quarantine?.().quarantined ?? 0
    if (quarantined === 0) {
      warn(`replay: ${corruptLines} corrupted line(s) in delivery records, quarantine unavailable — report only, no redelivery, sid=`, sessionId)
      deps.getMessageBus()?.publish(sessionId, {
        type: 'message.error',
        payload: {
          sessionId,
          message: `投递记录文件损坏（${corruptLines} 行无法解析），本轮跳过补投。恢复动作：排查磁盘故障后重启会话进程。`,
        },
      })
      return false
    }
    // [C02-1] 隔离已发生：上报恢复动作改为「已隔离 N 行，完好部分已重放」（fail-visible
    // 经运行日志；不投错误气泡——隔离不改变承诺集，完好部分照常补投）。
    warn(
      `replay: ${corruptLines} corrupt line(s) quarantined to <records>.corrupt — intact part replayed, sid=`,
      sessionId,
    )
    return true
  }

  /** 归档未结清上报（未结清数口径 = records − 终局 − ok，C07-4 同口径；>0 才投错误气泡）。 */
  function reportArchivedUnsettled(sessionId: string, store: DeliveryStore, all: ReturnType<DeliveryStore['loadAll']>): void {
    const terminalIds = new Set(store.loadTerminalIds())
    const unsettled = all.records.filter((r) => !all.okIds.includes(r.id) && !terminalIds.has(r.id)).length
    if (unsettled > 0) {
      deps.getMessageBus()?.publish(sessionId, {
        type: 'message.error',
        payload: { sessionId, message: `目标会话已归档，${unsettled} 条投递未结清（未自动取消，恢复会话后由用户重发）。` },
      })
    }
  }

  /** 重放读失败上报（loadAll 抛错 = 磁盘读失败，本轮不补投——承诺仍在盘，下一触发点重扫）。 */
  function loadReplayAll(sessionId: string, store: DeliveryStore): ReturnType<DeliveryStore['loadAll']> | null {
    try {
      return store.loadAll()
    } catch (e) {
      reportReplayReadFailure(sessionId, e)
      return null
    }
  }

  /** 重放首门（除 store 缺席外的可重放状态门）：已销毁 / 重放中（重入保护）。 */
  function replayBlockedState(rt: SessionRuntime): boolean {
    return rt.disposed || rt.replaying
  }

  /** 目标已归档（开关表「目标已归档」行）：跳过 + 上报未结清数，不往已结案会话投。 */
  function replayArchivedSkip(sessionId: string, store: DeliveryStore, all: ReturnType<DeliveryStore['loadAll']>): boolean {
    if (deps.isSessionArchived?.(sessionId) !== true) return false
    const terminalIds = new Set(store.loadTerminalIds())
    const unsettled = all.records.filter((r) => !all.okIds.includes(r.id) && !terminalIds.has(r.id)).length
    warn(`replay: target archived — skipped with ${unsettled} unsettled delivery promise(s), sid=`, sessionId)
    reportArchivedUnsettled(sessionId, store, all)
    return true
  }

  /** 待裁决记录排空：逐条 replayOneRecord；中段归档 / 裁决读失败即中止后续记录（各自显式上报）。 */
  async function drainPendingRecords(
    sessionId: string,
    rt: SessionRuntime,
    store: DeliveryStore,
    all: ReturnType<DeliveryStore['loadAll']>,
  ): Promise<void> {
    const okSet = new Set(all.okIds)
    const pending = all.records.filter((r) => !okSet.has(r.id))
    if (pending.length > 0) {
      warn(`replay: ${pending.length} delivery record(s) pending verdict, sid=`, sessionId)
    }
    for (const record of pending) {
      const blocked = await replayOneRecord(sessionId, rt, record)
      if (blocked === 'archived-blocked') {
        // [C01-1] 重放中段 close：后续记录不再照投——逐条受理前查归档态，归档即中止 +
        // 显式上报一次。
        warn(`replay: target archived mid-loop — remaining records blocked, sid=`, sessionId)
        reportArchivedUnsettled(sessionId, store, all)
        break
      }
      if (blocked === 'transcript-blocked') {
        // [BL-F1] 裁决读失败中段：后续记录不再照投（T6 锁箱已置位）——读失败 ≠ miss，
        // 补投判据不可知即不补投；解锁 = 事实驱动（下一触发点重放读取成功即解锁）。
        warn(`replay: transcript read failed mid-loop — remaining records blocked (locked), sid=`, sessionId)
        break
      }
    }
  }

  async function replayDeliveries(sessionId: string, rt: SessionRuntime): Promise<void> {
    const store = rt.store
    if (store === undefined || replayBlockedState(rt)) return
    rt.replaying = true
    try {
      const all = loadReplayAll(sessionId, store)
      if (all === null) return
      if (!rt.client) {
        // 目标未挂载（T5）：return 不报错不改状态——defer 到下一触发点（磁盘记录持久）
        return
      }
      // transcript 可读性前置（T6 锁箱）：读取失败（IO/权限）→ 锁箱 + 上报 + 本轮不补投。
      // 解锁 = 事实驱动（任一后续重放读取成功即解锁）；内容乱码构造上不可检测（F39），
      // 不做逐行损坏判断。
      const texts = await readTranscriptUserTexts(sessionId, rt)
      if (texts === null) {
        lockTarget(sessionId, 'session transcript read failed (IO/permission)')
        return
      }
      unlockTargetIfLocked(sessionId)
      if (!corruptLineGateOrWarn(sessionId, store, all.corruptLines)) return
      if (replayArchivedSkip(sessionId, store, all)) return
      await drainPendingRecords(sessionId, rt, store, all)
    } finally {
      rt.replaying = false
    }
  }

  /**
   * ① 族 skip 门（在册非 D10 / 收养双胞胎 / 撤销意图 / per-record 补投标记）。
   * 返回 skip 理由（undefined = 不 skip）；inRegistryEntry 随返回带出（②/②' 段共用）。
   */
  function replaySkipReasonOf(
    sessionId: string,
    rt: SessionRuntime,
    full: ReturnType<DeliveryHandleV2['entriesFull']>,
    id: string,
    text: string,
    unmarked: boolean,
  ): { skipped: true } | { skipped: false; inRegistryEntry: DeliveryEntry | undefined } {
    const inRegistryEntry = full.active.find((e) => e.id === id)
    // ① 在册 skip（对账 rebuild / 本轮已重放共享幂等闸）。例外：D10 断连回排队条目
    // （queued + heldForVerdict 抑制直投）不 skip——它们的重投裁决正等待 transcript 判定，
    // 命中 → 终态销账；miss → 解除抑制放行出站。
    if (inRegistryEntry !== undefined && !rt.heldForVerdict.has(id)) return { skipped: true }
    // ①' 收养双胞胎 skip（不 skip 会与收养条目双投——命令重复执行）
    if (
      unmarked === true &&
      full.active.some(
        (e) => e.payload.kind === 'text' && e.payload.content === text && rt.unmarkedEntryIds.has(e.id),
      )
    ) {
      warn('replay: adopted twin exists for unmarked record — skipped, sid=', sessionId, 'id=', id)
      return { skipped: true }
    }
    // ①'' 撤销意图防复活（取消终局行与新承诺行磁盘同形，内存意图集是唯一区分锚）
    if (rt.pendingRevoke.has(id) || rt.redeemedRevokes.has(id)) {
      warn('replay: revoke intent held for record — skipped (no resurrection), sid=', sessionId, 'id=', id)
      return { skipped: true }
    }
    // ①''' per-record 补投标记（D-09/V-08）：本进程已补投过 → skip；重启 = 新生命周期
    if (rt.redeliveredIds.has(id)) return { skipped: true }
    return { skipped: false, inRegistryEntry }
  }

  /** ② 已送达分支：markOk 销账（ok 行 = 可丢加速索引）+ 既有终态记账链。 */
  async function settleReplayedDelivered(
    sessionId: string,
    rt: SessionRuntime,
    id: string,
    record: DeliveryStoreRecord,
    text: string,
    inRegistryEntry: DeliveryEntry | undefined,
  ): Promise<void> {
    // 已进 transcript = 已送达：markOk 销账（ok 行 = 可丢加速索引）+ 既有终态记账链。
    // 在册条目（D10 回排队）不经 submitToKernel（已在内核）——直接终态销账。
    rt.heldForVerdict.delete(id)
    rt.suppressed.delete(id)
    if (inRegistryEntry === undefined) {
      rt.suppressed.add(id) // 出站检查读 suppressed，必须先于 submitToKernel 置位
      await submitToKernel(sessionId, rt, replaySubmitArgsOf(record, id, text))
      rt.suppressed.delete(id)
    }
    rt.handle.confirmDelivered(id)
    rt.submitted.delete(bareMarkerId(id))
    try {
      rt.store?.markOk(id)
    } catch (e) {
      // ok 行写失败非致命（可丢索引——下一轮重放重扫，裁决权威在会话记录）
      warn('replay: markOk failed (non-fatal, rescannable), sid=', sessionId, 'id=', id, e)
    }
    warn('replay: record already delivered — markOk + accounting only, sid=', sessionId, 'id=', id)
  }

  /** ③ 补投分支：终局记录走重放直投通道，非终局记录保真重报入队 + segments 回填。 */
  async function redeliverOrResubmit(
    sessionId: string,
    rt: SessionRuntime,
    id: string,
    record: DeliveryStoreRecord,
    text: string,
  ): Promise<void> {
    // ③ 未命中 → 补投。终局记录（settled 行在盘）经内核 submitToKernel 会被三级判重
    // 吞（terminalIndex 播种 / store.hasTerminal）——走重放直投通道（deliverCustomOne /
    // deliverOne 同链路：入队不 abort，目标在跑时并入下一批）。非终局记录保真重报入队
    //（submitToKernel，幂等键不丢，persist 由内核受理前重写、行序归并同内容幂等）。
    const terminalOnDisk = rt.store?.hasTerminal(id) === true
    if (terminalOnDisk) {
      await redeliverRecordDirect(sessionId, rt, record)
      return
    }
    await submitToKernel(sessionId, rt, replaySubmitArgsOf(record, id, text))
    // segments 回填（磁盘 meta.segments → 撤销编排全文 segments 返回跨重启成立）。回填
    // 必须在条目入册后：buildRuntime 的 onChange 剪枝以 active 集为界，先回填会被剪掉。
    const segments = recordSegmentsOf(record)
    if (segments !== undefined) rt.segmentsByEntry.set(id, segments)
    warn('replay: record requeued, sid=', sessionId, 'id=', id)
  }

  /** [BL-F1] 重放裁决三态词表：hit / miss / 读失败（不可知）。 */
  type TranscriptVerdict = 'delivered' | 'miss' | 'read-failed'

  /**
   * 单条磁盘记录的重放判定（replayDeliveries 循环体，注释见其头注 ①–③）。
   * 终局行不 skip（T9）：裁决权归会话记录——in-memory tombstone（本 handle 生命周期内
   * 终局）与磁盘 settled 行都只作 legacy 参照，命中与否由 transcript 判定。
   * 返回 'archived-blocked' = 受理前归档门拦截（调用方上报一次并中止后续记录，C01-1）。
   * 返回 'transcript-blocked' = [BL-F1] 裁决读失败（调用方中止后续记录，不补投——与
   * 循环前 T6 分支同一处置：锁箱 + 中止本轮，事实驱动解锁）。
   */
  /** ② 会话记录裁决通道分流（id 精确匹配键，与既有重放同键三分；[C04-1] 带标记 text =
   * 出站全文归属判据——同 transcriptHasExactText：标记字面量单独在场不构成送达事实）。 */
  async function transcriptVerdictOf(
    sessionId: string,
    rt: SessionRuntime,
    id: string,
    record: DeliveryStoreRecord,
    text: string,
  ): Promise<TranscriptVerdict> {
    return record.payload.kind === 'custom'
      ? await transcriptCustomDetailsVerdict(sessionId, rt, customDeliveryIdOf(record.payload.details) ?? id)
      : await transcriptTextVerdict(sessionId, rt, text)
  }

  async function replayOneRecord(
    sessionId: string,
    rt: SessionRuntime,
    record: DeliveryStoreRecord,
  ): Promise<'archived-blocked' | 'transcript-blocked' | undefined> {
    const id = record.id
    let text = payloadText(record.payload)
    const full = rt.handle.entriesFull()
    const skip = replaySkipReasonOf(sessionId, rt, full, id, text, record.unmarked === true)
    if (skip.skipped) return
    const { inRegistryEntry } = skip
    // ② 会话记录裁决（见 transcriptVerdictOf 注释）。[BL-F1] 裁决读三态：读失败 ≠ miss——
    // 锁箱 + 中止本轮循环（与循环前 T6 分支同一处置），不补投（读失败窗内按 miss 补投 =
    // 同文双投；解锁 = 事实驱动，任一后续重放读取成功即解锁，T6 同款）。
    const verdict = await transcriptVerdictOf(sessionId, rt, id, record, text)
    if (verdict === 'read-failed') {
      lockTarget(sessionId, 'session transcript read failed (IO/permission)')
      return 'transcript-blocked'
    }
    if (verdict === 'delivered') {
      await settleReplayedDelivered(sessionId, rt, id, record, text, inRegistryEntry)
      return
    }
    // [C01-1] 裁决后受理前归档门：裁决 RPC 往返窗内目标可能已被 close 归档——归档后不再
    // 照投（含本条），调用方上报一次并中止后续记录（返回值协议）。
    if (deps.isSessionArchived?.(sessionId) === true) return 'archived-blocked'
    // [C03-1/C03-2] 裁决 RPC 往返窗并发防护：窗内 pending edit（同 id 覆盖行）/ pending
    // revoke（discard 折叠移除）可能已落盘——受理前重读磁盘最新状态，不得用循环前旧快照。
    const latest = latestRecordSnapshotOf(rt, id)
    if (latest === null) return // [C03-2] 窗内 revoke：discard 行折叠已移除记录——跳过，不复活已撤销承诺（重放判重三级均不含 discardedIds）
    if (latest !== null) {
      record = latest
      text = payloadText(latest.payload) // [C03-1] 窗内 edit 覆盖行落盘：以磁盘最新 payload 受理（旧快照重报会把折叠行序覆盖回旧文）
    }
    // ②' 在册且被抑制（D10 回排队）：命中 → 终态销账 + 解除抑制；miss → 解除抑制放行
    // 出站（flush 驱动；waitDeliverable/锁箱守卫在 port 级照常生效）
    if (inRegistryEntry !== undefined) {
      rt.heldForVerdict.delete(id)
      rt.handle.flush()
      warn('replay: requeued (D10) entry verdict missing — suppression released for dispatch, sid=', sessionId, 'id=', id)
      return
    }
    await redeliverOrResubmit(sessionId, rt, id, record, text)
  }

  /**
   * [C03-1/C03-2] 重放受理前的磁盘最新记录重读（裁决 RPC 往返窗内并发的 pending
   * edit/revoke 以事实源为准）：null = 记录已被折叠移除（revoke discard）或读失败
   * （保守跳过本轮——承诺仍在盘，下一触发点重放重扫；用旧快照受理会在折叠层覆盖回
   * 旧文/复活已撤销承诺，两害取其轻）。
   */
  function latestRecordSnapshotOf(rt: SessionRuntime, id: string): DeliveryStoreRecord | null {
    const store = rt.store
    if (!store) return null
    try {
      return store.loadAll().records.find((r) => r.id === id) ?? null
    } catch (e) {
      warn('replay: fresh record re-read failed — record skipped this round, sid=', sessionIdOfRuntime(rt), 'id=', id, e)
      return null
    }
  }

  /**
   * 终局记录的重放直投通道（v13.1 T9 早 ack 窗口补投）：settled 行在盘的承诺经内核
   * 提交会被判重吞（终局 = 已完结语义）——本通道绕开内核直接走 port 级派发链
   *（deliverCustomOne / deliverOne：waitDeliverable → ensureActive → pi 受理），语义 =
   * deliverChatMessage 的「入队不 abort」：目标在跑时 steer/followUp 并入当前批次，
   * 不中止在途执行（T7）。补投登记 per-record 内存标记（D-09），失败显式上报且承诺
   * 保持原状（下一触发点重放再补——at-least-once）。
   */
  async function redeliverRecordDirect(
    sessionId: string,
    rt: SessionRuntime,
    record: DeliveryStoreRecord,
  ): Promise<void> {
    rt.redeliveredIds.add(record.id) // 补投标记先登记（失败也不在同进程内重复补投）
    const behavior = toStreamingBehavior(record.intent)
    try {
      if (record.payload.kind === 'custom') {
        // entryId 不传：直投条目不在内核活跃集，stillActive 守卫会误跳过；撤销检查已由
        // 循环体 ①''（pendingRevoke/redeemedRevokes）承载
        await deliverCustomOne(sessionId, rt, rt.handle, record.payload, behavior)
      } else {
        await deliverOne(sessionId, rt, rt.handle, payloadText(record.payload), { behavior })
      }
      warn('replay: terminal-settled record redelivered directly (early-ack window), sid=', sessionId, 'id=', record.id)
    } catch (e) {
      warn('replay: direct redeliver failed — promise kept for next replay, sid=', sessionId, 'id=', record.id, e)
      // [C02-2] 文案事实驱动：D-09 补投标记在尝试前已登记（同进程不再补），补投只由重放
      // 接管（进程重启 / session_start 差集触发）——禁「下次对账自动重试」失真承诺。
      deps.getMessageBus()?.publish(sessionId, {
        type: 'message.error',
        payload: { sessionId, message: '补投失败（出站未送达），承诺保留；补投由重放对账接管（进程重启 / session_start 差集触发）。' },
      })
    }
  }

  /**
   * 内核提交载荷形状（submitToKernel 的 args 入参；重放通路 replaySubmitArgsOf 的
   * 返回值即本形状——两处共用同一类型保证幂等键不丢：id/lane/intent/凭据申报/images/meta）。
   */
  interface KernelSubmitArgs {
    id: string
    text: string
    lane: DeliveryLane
    intent?: DeliveryIntent
    unmarked?: boolean
    receiptAnchor?: DeliveryReceiptAnchor
    images?: Array<{ data: string; mimeType: string }>
    meta?: DeliveryMeta
    /** custom 磁盘记录重放时保真透传原 payload（含 customType/display/details）；text 缺席。 */
    payloadOverride?: DeliveryPayload
  }

  /** 重放提交载荷（磁盘记录 → submitToKernel args：幂等键不丢——id/lane/intent/凭据申报/images/meta）。 */
  function replaySubmitArgsOf(record: DeliveryStoreRecord, id: string, text: string): KernelSubmitArgs {
    return {
      id,
      text,
      lane: record.lane,
      ...(record.intent !== undefined ? { intent: record.intent } : {}),
      ...(record.unmarked === true ? { unmarked: true } : {}),
      ...(record.receiptAnchor !== undefined ? { receiptAnchor: record.receiptAnchor } : {}),
      ...(record.payload.kind === 'text' && record.payload.images !== undefined
        ? { images: record.payload.images }
        : {}),
      ...(record.payload.kind === 'custom' ? { payloadOverride: record.payload } : {}),
      ...(record.meta !== undefined ? { meta: record.meta } : {}),
    }
  }

  /**
   * transcript 的 user 文本集合（get_entries 全量；resync/rebuild/在途扫描的共用读取点）。
   * null = 无附着 client 或读取失败（保守判「未送达」=重投，必达优先于去重）。
   * 刻意不用 ensureActive 拉起 pi：对账/resync 是只读查询，拉起会复活被 idle 回收的 session。
   */
  async function readTranscriptUserTexts(sessionId: string, rt: SessionRuntime): Promise<string[] | null> {
    const client = rt.client
    if (!client) return null
    try {
      const msg = (await client.getEntries()) as { data?: { entries?: unknown } }
      const entries = msg.data?.entries
      if (!Array.isArray(entries)) return null
      const texts: string[] = []
      for (const entry of entries) {
        const e = entry as { type?: unknown; message?: { role?: unknown; content?: unknown } }
        if (e.type === 'message' && e.message?.role === 'user') texts.push(piContentText(e.message.content))
      }
      return texts
    } catch (e) {
      warn('transcript read failed (treated as not delivered), sid=', sessionId, e)
      return null
    }
  }

  /**
   * 收养（D3③）：外来无标记文本以新 id 入内核 FIFO 正常投递（不丢弃、不原样回塞）。
   * [D14⑥ + skill-input-marker-pollution] 收养文本命中无标记条目判定（命令清单 /
   * skill·prompt 模板清单 / 芯片标记）时按无标记条目收养（不注标 + unmarked 下发——
   * 首败即停与 disposition 受理终局对全部条目统一，无例外豁免）。
   */
  function adoptText(sessionId: string, rt: SessionRuntime, text: string): void {
    const id = genLocalId()
    const unmarked = isUnmarkedEntry(rt, text)
    warn('adopted foreign parked message, sid=', sessionId, 'newId=', id, unmarked ? '(unmarked)' : '')
    void submitToKernel(sessionId, rt, {
      id,
      text: unmarked ? text : withDeliveryMarker(text, id),
      lane: 'direct',
      ...(unmarked ? { unmarked: true } : {}),
    })
  }

  /**
   * 内核提交（submit/收养/重建/重放共用）：出站文本已含标记（无标记条目除外），条目 id 显式
   * 传入（判重锚 D5②）。回执锚申报制（D1）：缺省恒 'marker'（出站文本尾附裸标记，送达以
   * message_end 回执命中为准——两阶段回执正规路径）；重放通路按磁盘记录原申报保真重报。
   * 无标记条目（命令/技能）无标记，终局 = deliverOne 的 disposition 受理终局或断连事件。
   * args.unmarked：调用方对无标记文本的判定结果（adopt/重放通路）随条目下发——内核组批
   * 隔离与首败即停在内核生效；rebuild 通路（text 恒带标记）不判不传。
   * args.images / args.meta / args.payloadOverride：重放通路的保真重报通道（payload
   * 附件、custom 判别与 additive meta 原样回填——persist 记录的完整还原）；其余调用点
   * 不传，行为零变化。
   */
  /** 内核出站 message 构造（payloadOverride 保真优先；text 缺省形态 images additive 展开）。 */
  function buildKernelMessage(args: KernelSubmitArgs): DeliveryMessage {
    return {
      payload: args.payloadOverride ?? {
        kind: 'text',
        content: args.text,
        ...(args.images !== undefined && args.images.length > 0 ? { images: args.images } : {}),
      },
      ...(args.intent !== undefined && { intent: args.intent }),
      ...(args.meta !== undefined ? { meta: args.meta } : {}),
    }
  }

  /** handle.sendChecked 交接 + 受理失败上报（首败转 failed 留守由 onFailure: 'failed' 申报）。 */
  async function sendCheckedToHandle(sessionId: string, rt: SessionRuntime, args: KernelSubmitArgs, message: DeliveryMessage): Promise<void> {
    try {
      await rt.handle.sendChecked(message, {
        id: args.id,
        lane: args.lane,
        receiptAnchor: args.receiptAnchor ?? 'marker',
        // 受理失败留守（第 11 条）：文本投递首败转 failed 留守（队列区一行 + 重试
        // 入口，与断连未确认双呈现同构），不再静默移除；checked 通路显式放行 failed
        //（waiter reject 照常 = 调用方已收失败回执，条目同时留守供 UI 处置）。
        onFailure: 'failed',
        ...(args.unmarked === true ? { unmarked: true } : {}),
      })
    } catch (e) {
      onDeliveryFailure(sessionId, rt, args.id, e)
    }
  }

  async function submitToKernel(
    sessionId: string,
    rt: SessionRuntime,
    args: KernelSubmitArgs,
  ): Promise<void> {
    // [DR-4] kind 随 payload 通道定型（payloadOverride = custom 磁盘记录保真重放）。
    rt.submitted.set(bareMarkerId(args.id), { id: args.id, text: args.text, kind: args.payloadOverride?.kind === 'custom' ? 'custom' : 'text' })
    const message = buildKernelMessage(args)
    if (args.unmarked === true) rt.unmarkedEntryIds.add(args.id)
    await sendCheckedToHandle(sessionId, rt, args, message)
  }

  /**
   * 判定 reject 是否源于**用户主动回收**（cancel / drain）——双信号一致判据：
   * ① reject 是内核回收错误类（DeliveryReclaimError，delivery.ts cancel/drain 的 waiter
   *    reject 专用类型；[HISTORICAL] 文案前缀匹配形态曾被文案调整击穿致 dispose 错分，
   *    禁止回退到字符串判别）；
   * ② 条目已不在 active 且 tombstone 终态 = cancelled（cancel/drain 已终结该条目），
   *    或 [C05-4] 条目以 failed 留守且撤销意图抑制在册（persist-failed parked 形态——
   *    本地未终结但撤销意图已登记，失败上报归撤销回执（persist-failed）承载，不再另发
   *    「消息投递失败」错误气泡与撤销回执自相矛盾）。
   * 刻意取「双信号」而非单信号：终态被后续操作改写时，判据退回「按真实失败处理」——
   * 宁可多播一个错误，不可吞掉真失败（受理失败 / 断连未确认必须仍可见）。
   */
  function isUserReclaimRejection(rt: SessionRuntime, id: string, e: unknown): boolean {
    if (!(e instanceof DeliveryReclaimError)) return false
    const full = rt.handle.entriesFull()
    if (full.active.some((entry) => entry.id === id)) {
      const parked = full.active.find((entry) => entry.id === id)
      return parked?.state === 'failed' && rt.revokeHoldSuppressed.has(id) // [DR-6] 撤销意图形态判定随分集（suppressed 是 rebuild 已判送达，不再承载 C05-4）
    }
    return full.tombstones.some((t) => t.id === id && t.state === 'cancelled')
  }

  /** 投递失败上报（两成因：受理失败 send 首败 / 断连未确认）：日志 + 用户可见错误气泡。 */
  function onDeliveryFailure(sessionId: string, rt: SessionRuntime, id: string, e: unknown): void {
    const message = e instanceof Error ? e.message : String(e)
    if (isUserReclaimRejection(rt, id, e)) {
      // 用户撤销 / forceQuit 回收：语义是「文本回草稿」（V9/V11），条目已被内核终结，
      // 此处的 waiter reject 只是挂起 promise 的收尾——弹错误气泡与语义矛盾，只记日志。
      warn('delivery reclaimed by user (cancel/drain), no error surfaced, sid=', sessionId, 'id=', id, message)
      return
    }
    // D6 脱敏：失败日志只含 id + 正文长度 + 前 32 字（payload 在场时）——**不输出全文**；
    // 错误原因单独一段（恢复动作面，不含正文）。payload 缺席（条目已终态）降级为 id + 原因。
    const payload = rt.handle.entriesFull().active.find((entry) => entry.id === id)?.payload
    warn(
      'delivery failed (terminal), sid=',
      sessionId,
      'id=',
      id,
      payload !== undefined ? failureLogPreview(payload) : '(payload absent)',
      message,
    )
    deps.getMessageBus()?.publish(sessionId, {
      type: 'message.error',
      payload: { sessionId, message: `消息投递失败：${message}` },
    })
  }

  // ── 触发点装配（settled 边沿） ───────────────────────────────

  /** settled 边沿订阅（触发点① + 持有期等待者多源唤醒路径）：settled → 唤醒持有期等待者（幂等路径）+ 对账（槽位滞留自愈 V2）。 */
  function ensureSettledSub(sessionId: string, state: RuntimeState): void {
    if (state.unsubSettled || state.disposed) return
    state.unsubSettled = deps.subscribeAgentSettled((sid) => {
      if (sid !== sessionId) return
      notifyWaiters(state)
      void reconcile(sessionId, 'agent-settled')
    })
  }

  // ── 运行时装配 ──────────────────────────────────────────────────────────

  /**
   * store 的 segments 补记扩展收窄（结构化窄接口 + guard，同 queuePrimitive 形态）：
   * DiskDeliveryStore.attachSegments 是实现侧扩展（非 DeliveryStore 端口成员），内核不
   * 感知；registry 经本收窄探测，无扩展的 store（内存替身）返回 undefined = 零补记。
   */
  function segmentsWriterOf(
    store: DeliveryStore | undefined,
  ): ((id: string, segments: readonly unknown[]) => void) | undefined {
    if (!store) return undefined
    const candidate = store as Partial<{ attachSegments(id: string, segments: readonly unknown[]): void }>
    return typeof candidate.attachSegments === 'function' ? candidate.attachSegments.bind(store) : undefined
  }

  /** port 实现（send 的四族成员；handle 后置产出 → 经 handleRef 读取）。 */
  function buildPort(
    sessionId: string,
    state: RuntimeState,
    handleRef: { handle?: DeliveryHandleV2 },
  ): Parameters<typeof createDelivery>[0] {
    /**
     * port.send custom 分支（card-09-2 平行通路）：无 splitComposed / skill 注入 /
     * 裸标记，回执凭据 details.deliveryId 必须是本条内核条目 id（显式 opts.id 的契约）。
     */
    async function sendCustomPayload(
      msg: DeliveryMessage,
      payload: CustomPayload,
      intent: DeliveryIntent,
      handle: DeliveryHandleV2,
    ): Promise<SendReceipt> {
      const detailsId = customDeliveryIdOf(payload.details)
      if (detailsId === undefined) {
        throw new Error('[session-delivery] custom payload missing details.deliveryId (fail-closed)')
      }
      const active = handle.entriesFull().active
      const entryId = active.some((e) => e.id === detailsId)
        ? detailsId
        : active.find(
          (e) => e.payload.kind === 'custom' && customDeliveryIdOf(e.payload.details) === detailsId,
        )?.id
      // D10 等待裁决：结果未知的回排队条目不出站——报设计内等待（内核留守 queued，
      // 不立失败也不标记受理），裁决落定后由投递端 flush 重提。
      if (entryId !== undefined && state.heldForVerdict.has(entryId)) {
        return { accepted: false, deferred: 'verdict-pending' }
      }
      if (entryId !== undefined) {
        state.submitted.set(bareMarkerId(entryId), { id: entryId, text: payload.content, kind: 'custom' }) // [DR-4] custom 记录（正文无裸标记，不参与 splitComposed 定位）
      }
      await deliverCustomOne(sessionId, state, handle, payload, toStreamingBehavior(intent), entryId, msg)
      // 刻意不调 confirmAccepted：它把条目从内核 inflightBatch 摘除，会让
      // acceptance 档在 onSendOk 的 confirmDelivered 落空（P9 债权 injected 锚丢失）。
      // 受理终局仍由内核 onSendOk 统一驱动，与无标记 text 通路同构。
      return { accepted: true }
    }

    /**
     * port.send text 分支：splitComposed 拆段逐段 deliverOne（v2 拆分契约，触发点
     * 收窄为在途往返窗拼批的防御场景，注释见调用点）。
     */
    async function sendTextParts(
      msg: DeliveryMessage,
      payload: TextPayload,
      intent: DeliveryIntent,
      handle: DeliveryHandleV2,
    ): Promise<SendReceipt> {
      const images = payload.images
      // v3 受理即出站：生产提交全走 sendChecked（单条登记直投）、内核无合批窗口
      // ——本口常态收单条。splitComposed 保留作防御：handle.send 公开通路的普通
      // 队列在 in-flight 往返窗内积压多条时（在途防重 / deferred / retain 留守），
      // 内核 doSend 仍会以 BATCH_SEP 拼批出站——拆段保证用户消息逐条进 transcript、
      // 可单条撤销（v2 拆分契约原样保留，触发点收窄为该防御场景）。
      const parts = splitComposed(payload.content, state, handle)
      // D10 等待裁决（批次原子判定）：批内任一段对应未裁决条目 → 整批报设计内等待，
      // 一段都不出站（部分出站后整批重投会双投）；内核留守 queued，裁决落定后 flush。
      if (parts.some((p) => p.id !== undefined && state.heldForVerdict.has(p.id))) {
        return { accepted: false, deferred: 'verdict-pending' }
      }
      for (let i = 0; i < parts.length; i += 1) {
        // images 只随首段投递（合批拼接的 images 归属首条；一期 renderer 走路径模式不传
        // images——已知窄边界，见交付说明）。envelope（D3 债权 meta 载体）只随首段
        // 上抛——per-message 契约：合批成员各自 meta 原样到达（首段 = 首条）。
        const part = parts[i] as ComposedPart
        await deliverOne(sessionId, state, handle, part.text, {
          behavior: toStreamingBehavior(intent),
          ...(i === 0 ? { envelope: msg } : {}),
          ...(i === 0 && images !== undefined && images.length > 0 ? { images } : {}),
        }, part.id)
        // 受理登记（dmg-r1-4）：prompt 受理成功即申报——已受理段转 in-flight 出批留守
        //（等回执/对账）；后续段失败收尾时仅未受理段走失败情形，已进 pi 的段不再误报
        //「消息投递失败」（无 id 段无条目，跳过）。条目已被撤销/已随 handled 终局时
        // 登记幂等 false。
        if (part.id !== undefined) handle.confirmAccepted(part.id)
      }
      return { accepted: true }
    }

    return {
      supportedPayloads: ['text', 'custom'],
      // port.isIdle：内核受理即出站不读忙闲探测，保留读 view 供内核接口契约与诊断
      // 范围；投递决策的唯一判定源 = holdReasonOf（compaction/revoking/handoff）。
      // [chat-flow-consistency D1] 派生三布尔已删：读口 = occupancy 派生（语义逐字等价
      // ——原 !isGenerating 即 turn ∉ {dispatching, generating}）。
      isIdle: () => {
        const s = viewOf(sessionId)
        const occ = s?.occupancy
        return !!s && !isGeneratingTurn(occ?.turn) && occ?.compacting !== true && occ?.bash !== true
      },
      // 在途判定内核自持（active 表），port 不承担 hasPendingMessages 同步数据源。
      subscribeSettled: (cb) =>
        deps.subscribeAgentSettled((sid) => {
          if (sid === sessionId) cb()
        }),
      send: async (msg, intent) => {
        const handle = handleRef.handle
        if (!handle) return { accepted: false, reason: 'runtime not ready' }
        if (msg.payload.kind === 'custom') {
          return await sendCustomPayload(msg, msg.payload, intent, handle)
        }
        if (msg.payload.kind !== 'text') {
          // 内核已按 supportedPayloads fail-fast，此为防御性双保险（不静默忽略）
          throw new Error('[session-delivery] unsupported payload kind (expected text or custom)')
        }
        return await sendTextParts(msg, msg.payload, intent, handle)
      },
    }
  }

  function buildRuntime(sessionId: string): SessionRuntime {
    // 磁盘投递记录 store（§3.8 波 4）：deps 缺席 = undefined = 无持久化存储的一侧（v2 行为，既有测试
    // 装配零变化）；生产 = 组合根传 createDiskDeliveryStoreForSession。内核构造期经
    // store.loadTerminalIds 播种判重索引（磁盘终局行跨重启判重）。
    // [C02-1/C05-1/C05-2] 隔离包装（读侧消费方装配点，逻辑单源在内核包
    // corrupt-quarantine.ts）：首个 store 方法消费前把损坏行归档 <file>.corrupt +
    // 尾部半行终结，隔离信息供重放 D4 分支消费；无文件元数据的 store（内存替身）零行为变化。
    const store = withCorruptLineQuarantine(deps.createDeliveryStore?.(sessionId), warn) // [C02-1] 隔离装配点（删行 = 无持久层 v2 形态，重放零补投回退永久停摆门）
    const state: RuntimeState = {
      sessionId,
      submitted: new Map(),
      segmentsByEntry: new Map(),
      suppressed: new Set(),
      revokeHoldSuppressed: new Set(), // [DR-6] C05-4 撤销意图抑制独立集（删行则运行期 undefined 解引用崩）
      heldForVerdict: new Set(),
      holdWaiters: new Set(),
      piCompactingBlocked: false,
      revoking: false,
      pendingRevoke: new Set(),
      redeemedRevokes: new Map(),
      unmarkedEntryIds: new Set(),
      reconciling: false,
      lastReconcileAt: 0,
      disposed: false,
      replaying: false,
      redeliveredIds: new Set(),
      ...(store !== undefined ? { store, storeSegments: segmentsWriterOf(store) } : {}),
    }
    // handle 后置产出（port 构造先于 createDelivery 返回）——经 handleRef 让 port 读到最终句柄
    const handleRef: { handle?: DeliveryHandleV2 } = {}
    const handle = createDelivery(buildPort(sessionId, state, handleRef), {
      // 默认意图：turn 边界抢占（D3）；pi 词汇映射在 toStreamingBehavior
      intent: 'interrupt-at-turn-boundary',
      // 磁盘投递记录（§3.8 波 4）：内核行为契约 = 受理前 persist / 终局 ack / forget 失败
      // discard；store 缺席时字段不带（v2 逐字节等价）。
      ...(store !== undefined ? { store } : {}),
      // D9⑤ 记账口径：'delivered' 由确认路径驱动；'rejected' 为失败终局通知（受理失败
      // / 断连未确认，仅记账）。
      // notify-once D2 桥接（P9 帧序：内核同栈触发，先于 settled 帧）：meta 原样透传给
      // 债权侧（ClaimLedger），缺席（未注入）零行为变化。
      onSettled: (msg, outcome) => {
        // 终态上报馈送（Deps.onSettledMessage；v13.1 D3/D9 后只承载上报面——债权锚定
        // 移 onDispatchAccepted，rejected 不再 disarm）。
        deps.onSettledMessage?.(sessionId, msg, outcome)
        if (outcome === 'rejected') {
          // D6 脱敏：失败日志只含 id + 正文长度 + 前 32 字，不含全文。text 条目的 id 不在
          // payload 里（内核 onSettled 的回执参 = 原始消息）：按出站全文回查 submitted 表
          // （键 = 裸标记，值含含标记全文——逐条唯一）；查无（非本层提交的直投）标 (no-id)。
          const id =
            msg.payload.kind === 'custom'
              ? (customDeliveryIdOf(msg.payload.details) ?? '(no-id)')
              : (findSubmittedIdByText(state, msg.payload.content) ?? '(no-id)')
          warn(`kernel onSettled(rejected), sid=`, sessionId, 'id=', id, failureLogPreview(msg.payload))
        }
      },
    })
    handleRef.handle = handle
    // 同一对象上补 handle 字段（Object.assign 返回 target 本身——state 与 rt 必须同源，
    // port 闭包持有 state，任何拷贝都会让后续写入不可见）
    const rt: SessionRuntime = Object.assign(state, { handle })
    // segments 快照剪枝（MF-1-2 防泄漏：条目离场 = 终态 delivered/cancelled 或重建清场，
    // requeue 不离场故快照跨回收轮保留）。在途镜像半边不设（在途判定内核自持 active 表）。
    handle.onChange(() => {
      const active = handle.entriesFull().active
      if (state.segmentsByEntry.size > 0) {
        const activeIds = new Set(active.map((e) => e.id))
        for (const id of state.segmentsByEntry.keys()) {
          if (!activeIds.has(id)) state.segmentsByEntry.delete(id)
        }
      }
      if (state.unmarkedEntryIds.size > 0) {
        const activeIds = new Set(active.map((e) => e.id))
        for (const id of state.unmarkedEntryIds) {
          if (!activeIds.has(id)) state.unmarkedEntryIds.delete(id)
        }
      }
    })
    ensureSettledSub(sessionId, state)
    return rt
  }

  function ensureRuntime(sessionId: string): SessionRuntime {
    const existing = runtimes.get(sessionId)
    if (existing) return existing
    const rt = buildRuntime(sessionId)
    runtimes.set(sessionId, rt)
    notifyRuntimeCreated(sessionId)
    return rt
  }

  /** 运行时创建多播（唯一创建点 ensureRuntime 触发；监听失败只 warn，不阻断投递主流程）。 */
  function notifyRuntimeCreated(sessionId: string): void {
    for (const cb of runtimeCreatedListeners) {
      try {
        cb(sessionId)
      } catch (e) {
        warn('onRuntimeCreated listener failed', sessionId, e)
      }
    }
  }

  /** 条目态查询（submit 回执用；活跃集 → tombstone）。 */
  function entryStateOf(rt: SessionRuntime, id: string): DeliveryEntryState | undefined {
    const full = rt.handle.entriesFull()
    const active = full.active.find((e) => e.id === id)
    if (active) return active.state
    return full.tombstones.find((t) => t.id === id)?.state
  }

  /**
   * 读取条目的 segments 快照引用（MF-1-2 消费前置）：handle.cancel/drain 会在返回前同步
   * 触发 onChange 剪枝（终态条目离场 → 快照出表），消费方必须**先 peek 持引用、后确认
   * 成功、再显式出册（segmentsByEntry.delete / 整表 clear）**——cancel 成功即出册，
   * 失败路径保留快照（条目留守原态，快照随条目存活，可再次撤销取回）。
   */
  function peekSegments(rt: SessionRuntime, id: string): Segment[] | undefined {
    return rt.segmentsByEntry.get(id)
  }

  /**
   * [resync 拆分] 崩溃断连后的 manual retry 恢复支线（§6.22 failed 重试语义 / A5 缺陷修复）：
   * pi 意外死亡的销毁收敛链（onSessionExit → removeSessionEntry → delivery.dispose）把
   * failed 留守条目连同运行时态一并丢弃，UI 仍持 failed 行快照可点重试——原样返回空 =
   * 静默 no-op，「发送未确认」无限滞留。条目的持久形态 = 磁盘投递记录未终局记录（受理前
   * persist 的耐久承诺，§3.8）：命中 = 未送达事实在案。用户重试是显式投递意图
   * （pi-respawn「recovery waits for user action (manual retry / lazy restore)」的 manual
   * retry 支线）——与 readTranscriptUserTexts 的「resync 不拉起 pi」裁决不冲突：该裁决针对
   * idle 回收场景的只读判重，本函数只在磁盘记录证实确有未送达条目待处置时才恢复。恢复
   * 通道 = deps.ensureActive（respawn.ensureRestored 单源 join）→ ensureRuntime 重建 →
   * 'pi-restored' 对账尾部 replayDeliveries 以原 id 重投（transcript 判重防双发，已送达只
   * 补记账）。恢复失败保持现状（条目留 renderer 侧 failed 行，可再试或经发消息惰性恢复）。
   * 返回 undefined = 无待恢复条目或恢复失败（resync 直接返回空）；成功 = 重建后的运行时。
   */
  async function restoreRuntimeForRetry(
    sessionId: string,
    clientUuids: readonly string[],
  ): Promise<SessionRuntime | undefined> {
    const store = deps.createDeliveryStore?.(sessionId)
    const undelivered = store ? store.loadUndelivered() : []
    const pendingRetry = clientUuids.filter((id) => undelivered.some((r) => r.id === id))
    if (pendingRetry.length === 0) return undefined
    warn(`resync: ${pendingRetry.length} undelivered entry(ies) survive on delivery records after teardown — lazy-restoring for manual retry, sid=`, sessionId, pendingRetry)
    try {
      await deps.ensureActive(sessionId)
    } catch (e) {
      warn('resync: lazy restore failed (kept on renderer), sid=', sessionId, e)
      return undefined
    }
    const rt = ensureRuntime(sessionId)
    // 同步等重放对账落地再回落既有判定：'pi-restored' 常规触发点（watchClient changed
    // 边沿）是 fire-and-forget，直调同一触发点让回执语义对齐「重投后的条目状态」。
    // reconcile 内部自兜异常（失败只 warn），此 await 不上抛。
    await reconcile(sessionId, 'pi-restored')
    return rt
  }

  /**
   * [resync 拆分] failed 条目重试前 transcript 预检（第 11 条穷举 1）：受理失败的歧义性——
   * 首败时文本可能已进 transcript 未及回执。预检命中 = 确定性送达事实（getEntries 回执，
   * 非时间逻辑）：confirmDelivered 记账（failed → delivered，事实终结失败猜测）+ 计入
   * deduped 应答（renderer 据此隐去该行）而非重投——顺带覆盖断连 failed 重试的同类残余
   * 双发风险。读取失败（texts null）保守判未送达 = 全部重投（必达优先于去重，与 rebuild
   * 同口径）。未命中条目经内核 requeue 重投入队首并 flush 出站（on-accept 受理即出站；
   * compaction 持有由 waitDeliverable 拦截）。返回 preConfirmed（已确认送达的 id）。
   */
  /** resync 主循环分类：transcript 标记命中 = 送达事实确认（confirmDelivered 销账）；miss 分流
   * D10 回排队条目（解除抑制放行重投）与 failed 条目（走 requeue 状态机迁移）。 */
  function classifyRetryIds(
    rt: SessionRuntime,
    retryIds: string[],
    texts: string[] | null,
  ): { preConfirmed: string[]; toRequeue: string[] } {
    const preConfirmed: string[] = []
    const toRequeue: string[] = []
    for (const id of retryIds) {
      const needle = markerLiteral(bareMarkerId(id))
      if (texts !== null && texts.some((t) => t.includes(needle))) {
        rt.handle.confirmDelivered(id)
        rt.submitted.delete(bareMarkerId(id))
        rt.heldForVerdict.delete(id) // D10 回排队条目的抑制随送达事实解除（终态离场双保险）
        preConfirmed.push(id)
      } else {
        // D10 回排队条目（queued + heldForVerdict）：miss = 解除抑制（放行重投）；failed 条目
        // 走 requeue（状态机迁移）
        if (rt.handle.entriesFull().active.find((e) => e.id === id)?.state === 'queued') {
          rt.heldForVerdict.delete(id)
        } else {
          toRequeue.push(id)
        }
      }
    }
    return { preConfirmed, toRequeue }
  }

  /** failed 条目重排（[DR-6] 注释见 requeueSuppressedFailures JSDoc 内联段）。 */
  async function requeueSuppressedFailures(sessionId: string, rt: SessionRuntime, toRequeue: string[]): Promise<void> {
    // [DR-6] 用户显式重试覆盖在册撤销意图：resync 是用户对 failed 条目的主动重投动作，
    // 撤销意图抑制（C05-4 persist-failed parked 形态）随之清除——否则持有释放边沿复查
    // 会把重试出站当「撤销未兑现」拦下（独立集后顶部检查已不吞，但边沿复查仍消费本集；
    // 意图冲突以用户后行动为准，撤销本体仍可通过再次 cancel 兑现）。
    // [DR2-2 撤销语义改写] persist-failed parked 形态的磁盘承诺已被 discard 折叠——重试
    // 受理前先写同 id 复活行恢复磁盘承诺（送达回执前退出 → 重启重放补投），写失败该条
    // 不重排（留守 failed，可再试或经 GUI cancel 兑现撤销），抑制保留。
    const requeueAccepted: string[] = []
    for (const id of toRequeue) {
      if (reviveSuppressedRecord(rt, id)) requeueAccepted.push(id)
    }
    const requeued = requeueAccepted.length > 0 ? rt.handle.requeue(requeueAccepted) : 0
    if (requeued > 0) {
      rt.handle.flush()
      warn(`resync: retry ${requeued} failed entry(ies) as user-requested, sid=`, sessionId, toRequeue)
    }
  }

  /** 释放/已确认两路显式上报（resync 是用户动作，成果可见——静默 = 用户重试无回音）。 */
  function reportPrecheckOutcome(rt: SessionRuntime, sessionId: string, retryIds: string[], toRequeue: string[], preConfirmed: string[]): void {
    const released = retryIds.filter((id) => toRequeue.includes(id) === false && !preConfirmed.includes(id))
    if (released.length > 0) {
      rt.handle.flush()
      warn(`resync: ${released.length} requeued (D10) entry(ies) released for delivery as user-requested, sid=`, sessionId, released)
    }
    if (preConfirmed.length > 0) {
      warn(`resync: ${preConfirmed.length} entry(ies) already in transcript — delivered, not requeued, sid=`, sessionId, preConfirmed)
    }
  }

  async function precheckFailedBeforeRequeue(
    sessionId: string,
    rt: SessionRuntime,
    retryIds: string[],
  ): Promise<string[]> {
    const texts = await readTranscriptUserTexts(sessionId, rt)
    const { preConfirmed, toRequeue } = classifyRetryIds(rt, retryIds, texts)
    await requeueSuppressedFailures(sessionId, rt, toRequeue)
    reportPrecheckOutcome(rt, sessionId, retryIds, toRequeue, preConfirmed)
    return preConfirmed
  }

  /**
   * [resync 拆分] 判重表已清空（runtime 重启 reattach）+ 未知条目的判重锚回落：transcript
   * 标记扫描（D5②），全量读取一次供全部重报 id 复用。终局 id 与已确认送达 id 计入
   * deduped 应答；未知且 transcript 无标记的条目出声留 renderer 侧（不静默吞）。
   */
  async function dedupeUnknownViaTranscript(
    sessionId: string,
    rt: SessionRuntime,
    clientUuids: readonly string[],
    finalIds: Set<string>,
    activeStateById: Map<string, string>,
    preConfirmed: string[],
  ): Promise<string[]> {
    const texts = await readTranscriptUserTexts(sessionId, rt)
    const deduped: string[] = [...preConfirmed]
    for (const id of clientUuids) {
      if (finalIds.has(id)) {
        deduped.push(id)
        continue
      }
      if (activeStateById.has(id)) continue
      const needle = markerLiteral(bareMarkerId(id))
      if (texts !== null && texts.some((t) => t.includes(needle))) deduped.push(id)
      else warn('resync: unknown uuid not in kernel nor transcript (kept on renderer), sid=', sessionId, id)
    }
    return [...new Set(deduped)]
  }

  /**
   * [v13.1 D1a] 目标未结清投递承诺数。[C07-4 口径修正] records −（耐久终局 ∪ ok）：
   * 送达/撤销终局由内核 ack 在终局化时写 settled 行（finalizeEntry / drain），ok 行由
   * 重放裁决命中销账写（正常送达路径不写 ok）——只减 ok 会把已送达承诺恒计入未结清
   * （close 回执 pending:N 与归档上报对任何有历史的会话恒误报）。settled-but-未落地
   * （早 ack 窗，T9）不计入：恢复会话后由重放自动补投（at-least-once），无需用户重发。
   * undefined = 本装配无持久 store（未知，不虚构 0）。
   */
  function countUnsettledOf(sessionId: string): number | undefined {
    const store = runtimes.get(sessionId)?.store
      ?? deps.createDeliveryStore?.(sessionId)
    if (!store) return undefined
    try {
      // [DG-3] 损坏行只读评估（assess 与 archive 分离，零写副作用）：存在未被提取覆盖
      // 的损坏行 = 折叠视图可能永久漏计 record 行——计数未知，回执省略 pending（不谎报
      // 0，与读失败同族 fail-visible）；已隔离文件（焊接行已在册）按覆盖放行。
      const target = corruptQuarantineTargetOf(store)
      if (target !== undefined) {
        const assess = assessCorruptLines(target.fs, target.file)
        if (assess !== undefined && assess.uncoveredLines > 0) {
          warn(
            `countUnsettled: ${assess.uncoveredLines}/${assess.corruptLines} corrupt delivery record line(s) not covered by salvage extraction — pending count unknown（恢复动作：排查磁盘故障后重启会话进程，由重放隔离装配焊接可提取行）, sid=`,
            sessionId,
          )
          return undefined
        }
      }
      const all = store.loadAll()
      // 口径单源 = session-delivery countUnsettledRecords（[C07-4] records −（耐久终局 ∪ ok）；
      // 本地只保留 store 解析与读失败分型）
      return countUnsettledRecords(all, store.loadTerminalIds())
    } catch (e) {
      // 读失败 = 计数不可知（与重放同族 fail-visible 口径：不谎报 0）
      warn('countUnsettled: delivery records read failed, sid=', sessionId, e)
      return undefined
    }
  }

  /** close 的 abort 等待者（进程死亡边沿收敛；事件驱动，无定时器）。 */
  const closeDisconnectHandlers = new Set<(sessionId: string) => void>()

  /** 在途执行判定（runtime 权威 occupancy 派生，C-data-19）：turn ∈ {dispatching, generating}。 */
  function hasInFlightExecution(sessionId: string): boolean {
    return isGeneratingTurn(viewOf(sessionId)?.occupancy?.turn)
  }

  // ── [v13.1 E档] message_manage 定位与 pending 层操作（api §4 / design §6 E 档）───────

  /** transcript 全量条目读取（locateEntry 专用；读失败返回 null 由调用方分型抛错）。 */
  async function readTranscriptEntries(sessionId: string, rt: SessionRuntime): Promise<unknown[] | null> {
    const client = rt.client
    if (!client) return null
    try {
      const msg = (await client.getEntries()) as { data?: { entries?: unknown } }
      const entries = msg.data?.entries
      return Array.isArray(entries) ? entries : null
    } catch (e) {
      warn('transcript entries read failed (locate), sid=', sessionId, e)
      return null
    }
  }

  /** transcript 条目的消息形态收窄（entryId 直查 / role 判定共用；非 message 条目只出 id）。 */
  function entryMessageOf(entry: unknown): { id: string; role?: string; text: string } | undefined {
    const e = entry as { id?: unknown; type?: unknown; message?: { role?: unknown; content?: unknown } }
    if (typeof e?.id !== 'string' || e.id === '') return undefined
    if (e.type !== 'message' || typeof e.message !== 'object' || e.message === null) {
      return { id: e.id, text: '' }
    }
    return {
      id: e.id,
      role: typeof e.message.role === 'string' ? e.message.role : undefined,
      text: piContentText(e.message.content),
    }
  }

  /**
   * transcript 条目扫描形态（landed 命中扫描用）：message 条目带 role + 文本；
   * custom_message 条目带 customType + details + content（跨会话通道 landed 命中源）。
   */
  function entryScanForm(entry: unknown): {
    id: string
    role?: string
    text: string
    customType?: unknown
    details?: unknown
  } | undefined {
    const e = entry as {
      id?: unknown
      type?: unknown
      customType?: unknown
      details?: unknown
      content?: unknown
      message?: { role?: unknown; content?: unknown }
    }
    if (typeof e?.id !== 'string' || e.id === '') return undefined
    if (e.type === 'custom_message') {
      return {
        id: e.id,
        text: typeof e.content === 'string' ? e.content : '',
        customType: e.customType,
        details: e.details,
      }
    }
    const msg = entryMessageOf(entry)
    return msg === undefined ? undefined : { id: msg.id, role: msg.role, text: msg.text }
  }

  /**
   * pending 层判定：投递记录命中且无终局行（settled/ack/ok 都不算 pending——早 ack 与
   * 已证实形态不可再当排队承诺操作）；discard 行已由 store 折叠移出 records。
   */
  function queuedRecordOf(
    store: DeliveryStore,
    all: ReturnType<DeliveryStore['loadAll']>,
    id: string,
  ): DeliveryStoreRecord | undefined {
    const record = all.records.find((r) => r.id === id)
    if (!record) return undefined
    if (store.hasTerminal(id) || all.okIds.includes(id)) return undefined
    return record
  }

  /** runtime 对应 sessionId（warn 留痕用；SessionRuntime 无 id 字段，倒查注册表）。 */
  function sessionIdOfRuntime(rt: SessionRuntime): string {
    for (const [sid, candidate] of runtimes) if (candidate === rt) return sid
    return '(detached)'
  }

  /** 磁盘层 pending 撤销（重启形态：内核条目缺席、记录在盘）：写 discard 行（耐久撤
   * 销意图），返回剥标记原文。discarded=false + persistFailed=true = discard 行写盘失败
   * ([C05-4]，与「记录不在册/已有终局」三分——消费方不再折叠成同一形态）。 */
  function discardQueuedRecord(
    rt: SessionRuntime,
    id: string,
  ): { discarded: boolean; content?: string; persistFailed?: true } {
    const store = rt.store
    if (!store) return { discarded: false }
    try {
      const all = store.loadAll()
      const record = queuedRecordOf(store, all, id)
      if (!record) return { discarded: false }
      store.discard(id)
      return { discarded: true, content: stripDeliveryMarkerTail(payloadText(record.payload), id) }
    } catch (e) {
      // [C05-4] 写失败不再与「记录不在册」同折叠：目标在盘且 pending，撤销意图未兑现，
      // 真因 = 耐久写失败——回执显式 persist-failed（fail-visible）。
      warn('revokeQueued: disk-level discard failed, sid=', sessionIdOfRuntime(rt), id, e)
      return { discarded: false, persistFailed: true }
    }
  }

  /** 编辑后的磁盘记录 payload 重建（出站标记形态与原记录保持一致——unmarked 记录不注
   * 标，普通记录按原身份重新尾附；非 text 载荷只换 content 保形）。 */
  function editedRecordPayload(record: DeliveryStoreRecord, id: string, content: string): DeliveryPayload {
    if (record.payload.kind !== 'text') return { ...record.payload, content }
    return { kind: 'text', content: record.unmarked === true ? content : withDeliveryMarker(content, id) }
  }

  /** 磁盘记录当前承诺代数（meta.rev；缺省 0——editQueued/回执 rev 的读回源）。 */
  function queuedRecordRevOf(rt: SessionRuntime, id: string): number | undefined {
    const store = rt.store
    if (!store) return undefined
    try {
      const record = store.loadAll().records.find((r) => r.id === id)
      return record && typeof record.meta?.rev === 'number' ? record.meta.rev : undefined
    } catch {
      return undefined
    }
  }

  /**
   * 磁盘层同 id 覆盖（E 档硬约束 2 的耐久化写点）：同 id 新 record 行后者覆盖（store
   * 折叠语义）+ meta.rev 递增。已终局 / 已证实记录拒绝覆盖（非 pending，防已送达承诺
   * 被改写后重放复活）。结果三分：{ok:true, rev} = 覆盖落盘；{ok:false, why:'not-pending'}
   * = 记录缺席/非排队形态；{ok:false, why:'persist-failed'} = 写盘失败（[C07-13]——
   * 目标在盘且 pending，回执显式失败而非 not-found 折叠）。
   */
  function overwriteQueuedRecord(
    rt: SessionRuntime,
    id: string,
    content: string,
  ): { ok: true; rev: number } | { ok: false; why: 'not-pending' | 'persist-failed' } {
    const store = rt.store
    if (!store) return { ok: false, why: 'not-pending' }
    try {
      const all = store.loadAll()
      const record = queuedRecordOf(store, all, id)
      if (!record) return { ok: false, why: 'not-pending' }
      const prevRev = typeof record.meta?.rev === 'number' ? record.meta.rev : 0
      store.persist({
        ...record,
        payload: editedRecordPayload(record, id, content),
        recordedAt: Date.now(),
        meta: { ...record.meta, rev: prevRev + 1 },
      })
      return { ok: true, rev: prevRev + 1 }
    } catch (e) {
      warn('editQueued: disk-level overwrite failed, sid=', sessionIdOfRuntime(rt), id, e)
      return { ok: false, why: 'persist-failed' }
    }
  }

  /**
   * 编辑耐久化 + 内核替换（E 档硬约束 2 + [C01-3/C07-11] D8 顺序契约 + [DG-2] 写主权
   * 单一化）：payload 唯一写方 = 内核 overwriteDurableRecord（persist + 内存替换同一
   * 调用）——persist 失败整体拒绝（内存不动）回执显式失败（禁止「内核已换新文但回执
   * 成功」/「磁盘仍旧文重启回放旧文」）；替换前置门在落盘前裁决，门不过 = 磁盘内存
   * 双双不动（旧文一致 standing）。「落盘成功 + 替换失败」的分歧窗口结构上不可达
   * （适配层零 store.persist 直写，base 版本口径恢复）。
   */
  function editEntryOverwriteOf(
    rt: SessionRuntime,
    id: string,
    payload: DeliveryPayload,
  ): DeliveryOverwriteOutcome {
    return rt.handle.overwriteDurableRecord(id, payload)
  }

  /**
   * [DR2-2] 撤销意图抑制条目的磁盘承诺复活（**resync 重试腿**——重试不换 payload，与
   * edit 腿的 overwriteDurableRecord 分工）：被抑制条目的磁盘形态 = record + discard
   * （[DR-5] 写序下 discard 先于失败的 ack 落盘，折叠层已把记录移除）——重试受理前经
   * 内核复活写点重写同 id record 行，保证「送达回执前退出 → 重启重放补投」。复活写
   * 失败返回 false，抑制保留（意图未兑现），该条不重排；成功 = 清抑制（撤销语义已被
   * 重投意图覆盖）。
   */
  function reviveSuppressedRecord(rt: SessionRuntime, id: string, payload?: DeliveryPayload): boolean {
    if (!rt.revokeHoldSuppressed.has(id)) return true
    if (!rt.handle.reviveDurableRecord(id, payload)) return false
    rt.revokeHoldSuppressed.delete(id)
    return true
  }

  /** [DR2-2] 改口复活行的 payload 重建（形态以内核活条目为准——记录已折叠无盘形态可循；非 text 保形换 content）。 */
  function editedLiveRecordPayload(rt: SessionRuntime, id: string, content: string): DeliveryPayload | undefined {
    const live = rt.handle.entriesFull().active.find((e) => e.id === id)
    if (!live) return undefined
    if (live.payload.kind !== 'text') return { ...live.payload, content }
    return { kind: 'text', content: rt.unmarkedEntryIds.has(id) ? content : withDeliveryMarker(content, id) }
  }

  /** 出站裸标记尾附剥离（pending 撤销回执原文；标记不存在时原文返回）。 */
  function stripDeliveryMarkerTail(text: string, id: string): string {
    const lit = markerLiteral(bareMarkerId(id))
    if (!text.endsWith(lit)) return text
    return text.slice(0, text.length - lit.length).trimEnd()
  }

  /** 解析顺序 ①：entryId 直查（全形态条目；命中即 landed——已被前序撤回带走的条目仍在
   * 文件中，幂等/复活性裁决归 landed 编排的 ④ 判定，不在定位层预判）。 */
  function locateEntryByEntryId(entries: readonly unknown[], entryId: string): DeliveryLocateOutcome | undefined {
    for (const entry of entries) {
      const msg = entryMessageOf(entry)
      if (msg !== undefined && msg.id === entryId) {
        return {
          layer: 'landed',
          entryId: msg.id,
          content: msg.text,
          ...(msg.role !== undefined ? { role: msg.role } : {}),
        }
      }
    }
    return undefined
  }

  /** 解析顺序 ② transcript 段：landed 判据 = transcript 精确匹配（custom_message 的
   * details.deliveryId + user entry 裸标记尾锚，与重放裁决同键，F41 两通道）。 */
  function locateEntryByDeliveryIdInTranscript(
    entries: readonly unknown[],
    deliveryId: string,
  ): DeliveryLocateOutcome | undefined {
    const needle = markerLiteral(bareMarkerId(deliveryId))
    for (const entry of entries) {
      const form = entryScanForm(entry)
      if (form === undefined) continue
      if (form.customType !== undefined) {
        if (form.customType === SESSION_MANAGER_CROSS_SEND_CUSTOM_TYPE && customDeliveryIdOf(form.details) === deliveryId) {
          return { layer: 'landed', entryId: form.id, content: form.text }
        }
        continue
      }
      if (form.role === 'user' && form.text !== '' && form.text.endsWith(needle)) {
        return { layer: 'landed', entryId: form.id, content: form.text, role: form.role }
      }
    }
    return undefined
  }

  /** 解析顺序 ② 整体：transcript landed 判定 miss 后落 pending 判定（[DR2-1] 活态优先：
   * 内核 = 活态事实源，磁盘 = 持久事实源——persist-failed parked 形态磁盘已被 discard 行
   * 折叠，承诺仍在内核活跃集留守；只查磁盘会让 message_manage revoke/edit{deliveryId}
   * 对该活承诺回 no-target（GUI cancel/edit 入口可达，工具入口断裂））。 */
  function locateEntryByDeliveryId(
    rt: SessionRuntime,
    entries: readonly unknown[],
    deliveryId: string,
  ): DeliveryLocateOutcome | undefined {
    const landed = locateEntryByDeliveryIdInTranscript(entries, deliveryId)
    if (landed !== undefined) return landed
    const store = rt.store
    // [DR2-1] 活态优先（顺序契约：内核 = 活态事实源，磁盘 = 持久事实源）：先查内核在册非终局条目
    //（命中即 pending，正文取内核 payload），再落磁盘（重启形态）。
    const liveEntry = rt.handle.entriesFull().active.find((e) => e.id === deliveryId)
    if (liveEntry) return { layer: 'pending', deliveryId: liveEntry.id, content: payloadText(liveEntry.payload) }
    if (store) {
      const record = queuedRecordOf(store, store.loadAll(), deliveryId)
      if (record) return { layer: 'pending', deliveryId: record.id, content: payloadText(record.payload) }
    }
    return undefined
  }

  /** 解析顺序 ③：content 模糊键（仅 pending——UR1 已关闭：内容匹配不进送达/落定判定）；
   * 匹配域 = 该 target 自身的 pending 集合（rt.store 即 per-target 投递记录）；多条命中
   * = 歧义拒绝（[C09-1] 不默选最早——默选把破坏性动作应用到调用方未指明的承诺上，且
   * 回执 content 回吐全文构成跨会话探测通道），由调用方收窄键后重试。 */
  function locateEntryByContent(rt: SessionRuntime, content: string): DeliveryLocateOutcome | undefined {
    const store = rt.store
    // [DR2-1] content 模糊键同契约活态优先：先在内核活跃集内模糊命中（排队承诺的活态
    // 形态，含 parked failed），未命中再落磁盘；两域不合并计数（同 id 两域同形，合并
    // 会双计制造伪歧义）。
    const liveHits = rt.handle.entriesFull().active
      .filter((e) => payloadText(e.payload).includes(content))
      .sort((a, b) => a.createdAt - b.createdAt)
    if (liveHits.length > 1) throw new DeliveryLocateAmbiguousError(rt.sessionId, liveHits.map((e) => e.id))
    if (liveHits.length === 1) return { layer: 'pending', deliveryId: liveHits[0]!.id, content: payloadText(liveHits[0]!.payload) }
    if (store) {
      const all = store.loadAll()
      const hits = all.records
        .filter((r) => payloadText(r.payload).includes(content) && queuedRecordOf(store, all, r.id) !== undefined)
        .sort((a, b) => a.recordedAt - b.recordedAt)
      if (hits.length > 1) throw new DeliveryLocateAmbiguousError(rt.sessionId, hits.map((r) => r.id))
      if (hits.length === 1) return { layer: 'pending', deliveryId: hits[0]!.id, content: payloadText(hits[0]!.payload) }
    }
    return undefined
  }

  /** 三定位键按解析顺序逐键尝试（entryId → deliveryId → content），命中即返回。 */
  function locateByKeysInOrder(
    rt: SessionRuntime,
    entries: unknown[],
    key: DeliveryLocateKey,
  ): DeliveryLocateOutcome | undefined {
    if (key.entryId !== undefined) {
      const byEntry = locateEntryByEntryId(entries, key.entryId)
      if (byEntry !== undefined) return byEntry
    }
    // 解析顺序 ②：deliveryId——miss 落投递记录 pending 判定（locateEntryByDeliveryId）。
    if (key.deliveryId !== undefined) {
      const byDelivery = locateEntryByDeliveryId(rt, entries, key.deliveryId)
      if (byDelivery !== undefined) return byDelivery
    }
    if (key.content !== undefined && key.content !== '') {
      const byContent = locateEntryByContent(rt, key.content)
      if (byContent !== undefined) return byContent
    }
    return undefined
  }

  async function locateEntryOf(sessionId: string, key: DeliveryLocateKey): Promise<DeliveryLocateOutcome | null> {
    const rt = runtimes.get(sessionId)
    // 无运行时 = 会话记录不可达（client 缺席）：判层依赖「会话记录里有没有」，不可达
    // 时拒绝猜测（返回 null，调用方按 no-target 处理），防把已落定消息误判为 pending。
    if (!rt) return null
    const entries = await readTranscriptEntries(sessionId, rt)
    if (entries === null) throw new DeliveryTranscriptReadError(sessionId, 'get_entries unavailable')
    return locateByKeysInOrder(rt, entries, key) ?? null
  }

  /**
   * 单条撤销内核主体（原 registry.cancel 内联体提函数——revokeQueued 与 delivery.cancel
   * RPC 共用同一管道，行为逐字节不变）。
   */
  /** cancelled 终态收尾：终态兜底清三集 + 撤销即出册（R2-A2）+ 成功回执组装（segments 快照随行）。 */
  function cancelledOutcomeOf(
    rt: SessionRuntime,
    clientUuid: string,
    first: Extract<ReturnType<typeof cancelKernelEntry>, { kind: 'cancelled' }>,
    segmentsSnapshot: ReturnType<typeof peekSegments>,
  ): DeliveryCancelOutcome {
    rt.pendingRevoke.delete(clientUuid) // 终态兜底清集（正常路径已由流程点清除）
    rt.revokeHoldSuppressed.delete(clientUuid) // 撤销意图兑现即清抑制（C05-4/DR-6 配对）
    rt.suppressed.delete(clientUuid) // rebuild 已判送达残留清集（终态兜底同口径）
    // 撤销即出册（R2-A2）：判定锚随条目终结清除，防同文本后续条目被反查到死记录
    rt.submitted.delete(bareMarkerId(clientUuid))
    return { cancelled: true, content: payloadText(first.entry.payload), ...(segmentsSnapshot !== undefined ? { segments: segmentsSnapshot } : {}) }
  }

  /** already-final 处置：tombstone=cancelled 的 Q1 窄缝查移交表按撤销成功应答；其余回执 already <state>。 */
  function alreadyFinalOutcome(
    rt: SessionRuntime,
    clientUuid: string,
    first: Extract<ReturnType<typeof cancelKernelEntry>, { kind: 'already-final' }>,
    segmentsSnapshot: ReturnType<typeof peekSegments>,
  ): DeliveryCancelOutcome {
    if (first.tombstone.state === 'cancelled') {
      // 他径已兑现为 cancelled（Q1 窄缝：RPC 到达与首次 handle.cancel 之间被对账
      // 器/断连兑现）：查移交表命中即按撤销成功应答（消费移交全文）
      const redeemed = redeemRevokeOutcome(rt, clientUuid, segmentsSnapshot)
      if (redeemed) return redeemed
    }
    return { cancelled: false, reason: `already ${first.tombstone.state}` }
  }

  async function cancelEntryOf(sessionId: string, clientUuid: string): Promise<DeliveryCancelOutcome> {
    const rt = runtimes.get(sessionId)
    if (!rt) return { cancelled: false, reason: 'session delivery unknown' }
    // [C01-2] 出站交接窗忙拒：条目仍 queued 但文本已交接底层通道（prompt RPC 往返窗）——
    // 本地终结会回执撤销成功而文本照常落会话记录（R1 违例）。显式忙拒（E 档 busy 同族）：
    // 出站完成后条目转 delivering，重试走既有收回路径（clear_queue + transcript 校验）。
    if (entryStateOf(rt, clientUuid) === 'queued' && rt.handle.hasHandoffStarted(clientUuid)) return { cancelled: false, reason: 'busy' } // [C01-2] 出站交接窗忙拒（GUI cancel 与 pending 撤回两入口同管道同裁决）
    // 先 peek 快照（handle.cancel 的 onChange 剪枝会在终态时出表——引用先持）
    const segmentsSnapshot = peekSegments(rt, clientUuid)
    if (rt.pendingRevoke.has(clientUuid)) {
      // 撤销待收回条目的再次撤销（dmg-r1-2）：不透传 kernel.cancel——内核对
      // cancelRequested 条目的再次调用是短路终态（无收回无 transcript 校验，pi 槽位
      // 文本随后被消费即成「假撤销成功」）。归宿单一化：重复完整「clear_queue 收回 +
      // transcript 校验」流程，撤销意图由 pendingRevoke 持有直至兑现。
      return await revokeInFlight(sessionId, rt, clientUuid, segmentsSnapshot)
    }
    const first = cancelKernelEntry(rt, clientUuid)
    if (first.kind === 'persist-failed') {
      // [C05-4] 撤销意图登记出站抑制：被 parked failed（「结果未定、不自动重投」）的撤销
      // 目标，其首次提交挂起的出站协程在持有释放边沿不得照投（用户刚尝试撤销的正文）。
      // consume-once；意图未兑现（不进 pendingRevoke）——写盘恢复后重试 cancel 接受 failed
      // 态补落终局，或重启重放按 at-least-once 兑现。
      rt.revokeHoldSuppressed.add(clientUuid) // [C05-4/DR-6] 出站抑制入独立集（suppressed 是 rebuild 已判送达；复用会让 resync 重试被顶部检查当已送达吞掉）
      return cancelPersistFailedOutcome()
    }
    if (first.kind === 'cancelled') return cancelledOutcomeOf(rt, clientUuid, first, segmentsSnapshot)
    if (first.kind === 'not-found') return { cancelled: false, reason: 'not found' }
    if (first.kind === 'already-final') return alreadyFinalOutcome(rt, clientUuid, first, segmentsSnapshot)
    // 投递中（在 pi 槽位）：登记撤销待收回（意图 SSOT）后复用对账回收-重投路径——
    // clear_queue 全收 → 目标条目回草稿，其余条目保持相对序自动重投（D3 / §3.1 场景 D）
    rt.pendingRevoke.add(clientUuid)
    return await revokeInFlight(sessionId, rt, clientUuid, segmentsSnapshot)
  }

  async function revokeQueuedOf(sessionId: string, deliveryId: string): Promise<QueuedRevokeOutcome> {
    const rt = runtimes.get(sessionId)
    if (!rt) return { revoked: false }
    // [C01-2] 出站交接窗忙拒裁决单点在 cancelEntryOf（GUI delivery.cancel 与 pending 撤回
    // 两入口同管道）：此处只做回执映射。
    const outcome = await cancelEntryOf(sessionId, deliveryId)
    if (outcome.cancelled) {
      // 耐久撤销意图：内核终局已同步补写 discard 行（finalizeEntry cancelled 终局，
      // C04-4/C07-3），重启重放不再复活已撤销消息。
      return { revoked: true, content: stripDeliveryMarkerTail(outcome.content ?? '', deliveryId) }
    }
    if (outcome.reason === 'busy') return { revoked: false, reason: 'busy' }
    // [C05-4] 撤销终局/discard 写盘失败：目标在且意图未兑现，回执显式 persist-failed
    //（不再与「已投递竞态」同折叠成 no-target）；写盘恢复后重试即补落终局。
    if (outcome.persistFailed === true) return { revoked: false, reason: 'persist-failed' } // [C05-4] 写失败回执显式失败（删则重定位折叠回 no-target）
    if (outcome.reason === 'not found') {
      // 重启形态：磁盘记录在场、内核条目缺席 → 磁盘层撤销
      const disk = discardQueuedRecord(rt, deliveryId)
      if (disk.discarded) return { revoked: true, content: disk.content }
      if (disk.persistFailed === true) return { revoked: false, reason: 'persist-failed' } // [C05-4] 写失败显式失败
    }
    // already delivered 等其余原因：不谎报撤销（调用方重定位落 landed 层）
    return { revoked: false }
  }

  async function editQueuedOf(sessionId: string, deliveryId: string, content: string): Promise<QueuedEditOutcome> {
    const rt = runtimes.get(sessionId)
    if (!rt) return { edited: false, reason: 'no-runtime' }
    const outcome = await editEntry(sessionId, rt, deliveryId, { content })
    if (outcome.edited) {
      // 耐久覆盖已随替换同一原语（overwriteDurableRecord，[DG-2]）落盘（D8 先持久后受理，
      // [C01-3]）；此处读回代数
      const rev = queuedRecordRevOf(rt, deliveryId)
      return { edited: true, ...(rev !== undefined ? { rev } : {}) }
    }
    if (outcome.reason === 'not-found') {
      // 重启形态：磁盘记录在场、内核条目缺席 → 磁盘层同 id 覆盖
      const overwrite = overwriteQueuedRecord(rt, deliveryId, content)
      if (overwrite.ok) return { edited: true, rev: overwrite.rev }
      // [C07-13] 耐久覆盖写失败：目标在盘且 pending，真因 = 写盘失败——回执显式失败
      //（不再折叠成 not-found/no-target；persist 抛错 → 回执 rejected 全称句成立）。
      if (overwrite.why === 'persist-failed') return { edited: false, reason: 'persist-failed' } // [C07-13] 写失败回执显式失败（删则折叠 not-found/no-target）
    }
    return { edited: false, reason: outcome.reason }
  }

  /**
   * 一次执行收敛边沿等待（事件驱动，无定时器）：settled（正常停轮）或 pi 断连（进程
   * 死亡 - 不可能再有 settled）任一到达即收敛。订阅先于 abort 建立，防漏边沿。
   */
  function waitForSettleEdge(sessionId: string): { promise: Promise<void>; cancel: () => void } {
    let unsub: (() => void) | undefined
    let done = false
    const finish = (): void => {
      if (done) return
      done = true
      unsub?.()
      closeDisconnectHandlers.delete(onDisconnect)
      resolveOnce()
    }
    let resolveOnce: () => void = () => {}
    const promise = new Promise<void>((resolve) => {
      resolveOnce = resolve
      unsub = deps.subscribeAgentSettled((sid) => {
        if (sid === sessionId) finish()
      })
    })
    const onDisconnect = (sid: string): void => {
      if (sid === sessionId) finish()
    }
    closeDisconnectHandlers.add(onDisconnect)
    return {
      promise,
      cancel: () => {
        done = true
        unsub?.()
        closeDisconnectHandlers.delete(onDisconnect)
      },
    }
  }

  /**
   * [v13.1 D1] 目标关闭（归档动作）四行分流——执行体 = deps.archiveTarget（组合根注入
   * ArchiveService，与 GUI/agent 两入口同链）。忙时拒绝零副作用；force 先 abort 当前
   * 执行并等 settled 边沿（事件驱动），再归档。未结清投递记录零改动（不自动取消）。
   */
  async function closeTargetOf(
    sessionId: string,
    opts?: { force?: boolean },
  ): Promise<CloseTargetResult> {
    const force = opts?.force === true
    const inFlight = hasInFlightExecution(sessionId)
    if (inFlight && !force) {
      return { closed: false, running: true, hint: CLOSE_BUSY_HINT }
    }
    if (inFlight) {
      // abort 当前执行 → 等 settle 边沿（归档门 isGenerating 才放行；abort 的收敛由
      // 引擎事件驱动，不设墙钟）。abort/ensureActive 失败不吞：进程可能已死，
      // 归档门按真实事实（isGenerating=false）自会放行，错误留痕即可。
      const edge = waitForSettleEdge(sessionId)
      try {
        const client = await deps.ensureActive(sessionId)
        await client.abort()
        await edge.promise
      } catch (e) {
        edge.cancel()
        warn('closeTarget: abort in-flight execution failed; archiving on current facts, sid=', sessionId, e)
      }
    }
    if (deps.archiveTarget) {
      await deps.archiveTarget(sessionId)
    }
    const pending = countUnsettledOf(sessionId)
    return pending === undefined ? { closed: true } : { closed: true, pending }
  }

  const registry: SessionDeliveryRegistry = {
    getOrCreateDelivery(sessionId) {
      return ensureRuntime(sessionId).handle
    },
    getDelivery(sessionId) {
      // 非创建性查询（MF-1-12）：无运行时返回 undefined，不引入 settled 订阅副作用
      return runtimes.get(sessionId)?.handle
    },
    onRuntimeCreated(cb) {
      runtimeCreatedListeners.add(cb)
      return () => runtimeCreatedListeners.delete(cb)
    },
    attachSegments(sessionId, clientUuid, segments) {
      const rt = runtimes.get(sessionId)
      if (!rt || segments.length === 0) return
      // 仅持有仍在册条目的快照：受理回执与登记之间条目已终态（直投极速完成等竞态）时
      // 丢弃——终态条目不可 cancel，快照无消费点，持留即泄漏
      if (!rt.handle.entriesFull().active.some((e) => e.id === clientUuid)) return
      rt.segmentsByEntry.set(clientUuid, [...segments])
      // 磁盘补记（§3.8 波 4 segments 回填）：快照随投递记录落盘（meta 行），重启重放
      // 后撤销编排仍返回原始 segments；无 store / 无扩展实现时零行为变化。
      // [C05-4] meta 行写失败不再穿出注册表（EACCES 直接上抛打断登记方）：segments
      // 快照是撤销回执的增强面（可丢——撤销仍返回全文，仅无 segments 切分），写失败
      // fail-visible warn 留痕，不反噬登记主链。
      try {
        rt.storeSegments?.(clientUuid, segments)
      } catch (e) {
        warn('attachSegments: meta row persist failed (segments snapshot dispensable, revoke returns full text), sid=', sessionId, 'id=', clientUuid, e)
      }
    },
    submit(sessionId, input) {
      // [UDS-R1-resurrect] clientUuid 契约 fail-closed（内核受理门）：标记身份判定 = shared
      // isMessageClientUuid 单点（`u-<hex uuid>`，与 wire 层 delivery.submit 签发入口同谓词）。
      // 契约外串的尾附标记不被 DELIVERY_MARKER_ID_RE 解析 → splitComposed 定位退化为无 id
      // 段 → deliverOnePreflight 全部条目锚撤销守卫（skipSuppressedOrRevoked / DR2-2 /
      // stillActive）结构性旁路——持有窗内撤销终局后 payload 照常出站（R1 违例；第二条复活
      // 路径根因），message_end 回执与 transcript 裁决同样失锚。缺省路径不受影响：genLocalId
      // 收养形态 `m-<token>-<seq>` 构造性可解析。
      if (input.clientUuid !== undefined && !isMessageClientUuid(input.clientUuid)) {
        throw new Error(
          `[session-delivery] submit rejected: clientUuid must be u-<8-4-4-4-12 hex> (isMessageClientUuid) — a malformed id makes the outbound delivery marker unparseable, which bypasses all entry-anchored revocation guards (UDS-R1 resurrection); got: "${input.clientUuid}"`,
        )
      }
      const rt = ensureRuntime(sessionId)
      const lane = laneOf(viewOf(sessionId))
      const id = input.clientUuid ?? genLocalId()
      // [D2① + skill-input-marker-pollution] 无标记条目判定（清单快照 + 芯片标记）：
      // 命令/技能条目出站不尾附投递标记（裸文本，pi 命令解析精确命中——★2 根因消除；
      // 纯单词 skill 输入不再被尾附标记污染 skillName 解析）；其终局凭据 = prompt 响应
      // disposition 本身（deliverOne 受理终局）。普通消息出站形态与送达回执链路零变化
      //（标记 + message_end 命中）。
      const unmarked = isUnmarkedEntry(rt, input.content)
      const text = unmarked ? input.content : withDeliveryMarker(input.content, id)
      const message: DeliveryMessage = {
        payload: {
          kind: 'text',
          content: text,
          ...(input.images && input.images.length > 0 ? { images: input.images } : {}),
        },
        intent: input.intent ?? 'interrupt-at-turn-boundary',
      }
      if (unmarked) rt.unmarkedEntryIds.add(id)
      rt.submitted.set(bareMarkerId(id), { id, text, kind: 'text' })
      // 受理口径（D9⑤ 锁定）：submit 同步返回受理回执（lane + 条目态），不等底层受理——
      // 内核 sendChecked 的 settle 时点与送达正交（受理 ≠ 送达，调用方不被投递阻塞）。
      // 失败（受理失败）按 failed 留守策略收尾（第 11 条）：条目转 failed 留守（队列区
      // 一行 + 重试入口），本出口的 waiter reject 广播 message.error（与断连 E4 双呈现
      // 同构）。回执锚恒申报 'marker'（D1 申报制）：普通消息出站文本尾附裸标记，送达以
      // message_end 回执命中为准；无标记条目（message_end 永不命中），终局 = deliverOne
      // 的 disposition 受理终局或断连事件——不申报 'acceptance'（受理 ≠ 终局，命令可能
      // 尚未执行）。
      void rt.handle
        .sendChecked(message, {
          id,
          lane,
          receiptAnchor: 'marker',
          onFailure: 'failed',
          ...(unmarked ? { unmarked: true } : {}),
        })
        .catch((e: unknown) => onDeliveryFailure(sessionId, rt, id, e))
      // [G3③] 受理回执携带命令标志（内核 D2 识别结果随受理回执返回，向后兼容可选字段）：
      // 前端据此对命令条目不挂 30s 空窗计时器（U2⑤）。
      return { clientUuid: id, state: entryStateOf(rt, id) ?? 'queued', lane, ...(unmarked ? { isCommand: true } : {}) }
    },
    async cancel(sessionId, clientUuid) {
      userKeyRegistry.remove(sessionId, clientUuid)
      return cancelEntryOf(sessionId, clientUuid)
    },
    peek(sessionId, clientUuid) {
      // 只读取回（chat-flow-consistency D6）：活跃条目全文 + segments 快照，条目本身不动。
      // 无运行时 / 条目不在活跃集 = undefined（前端提示后放弃本次编辑）。
      const rt = runtimes.get(sessionId)
      if (!rt) return undefined
      const entry = rt.handle.entriesFull().active.find((e) => e.id === clientUuid)
      if (!entry) return undefined
      const segments = peekSegments(rt, clientUuid)
      return {
        found: true,
        content: payloadText(entry.payload),
        ...(segments !== undefined ? { segments } : {}),
      }
    },
    async edit(sessionId, clientUuid, input) {
      const rt = runtimes.get(sessionId)
      if (!rt) return { edited: false, reason: 'not-found' }
      const outcome = await editEntry(sessionId, rt, clientUuid, input)
      if (outcome.edited) userKeyRegistry.update(sessionId, clientUuid, input.content)
      return outcome
    },
    drain(sessionId) {
      const rt = runtimes.get(sessionId)
      if (!rt) return []
      // 快照整表引用先持（handle.drain 的 onChange 剪枝会清表——引用先持后再映射）
      const segmentsSnapshot = new Map(rt.segmentsByEntry)
      const drained = rt.handle.drain()
      rt.submitted.clear()
      // 尽力清空 pi 槽位（D10：forceQuit 才回收；session 即将销毁 → 滞留文本不再收养投递）
      const client = rt.client
      const primitive = client ? queuePrimitive(client) : null
      if (primitive) {
        void primitive.clearQueue().catch((e: unknown) => warn('drain: clear_queue failed, sid=', sessionId, e))
      }
      // 条目已全量终结：segments 快照随条目取回后整表清空（MF-1-2 出册纪律）
      const withSegments = drained.map((d) => {
        const segments = segmentsSnapshot.get(d.id)
        return { clientUuid: d.id, content: payloadText(d.payload), ...(segments !== undefined ? { segments } : {}) }
      })
      rt.segmentsByEntry.clear()
      return withSegments
    },
    async resync(sessionId, clientUuids) {
      let rt = runtimes.get(sessionId)
      if (!rt) {
        // teardown 后的 manual retry 恢复支线（全语义见 restoreRuntimeForRetry 头注释）
        const restored = await restoreRuntimeForRetry(sessionId, clientUuids)
        if (!restored) return []
        rt = restored
      }
      const full = rt.handle.entriesFull()
      const finalIds = new Set(full.tombstones.map((t) => t.id))
      const activeStateById = new Map(full.active.map((e) => [e.id, e.state] as const))
      // 用户重试（§3.4 错误规格表：队列区 failed 行的重试钮 = delivery.resync 单条重报）：
      // failed → queued 的唯一入口是内核 requeue（types.ts 状态机迁移表）。v13.1 D10：
      // 断连回排队条目（queued + heldForVerdict 抑制直投）同样进重试预检——transcript 命中
      // = delivered 记账（不重投），miss = 解除抑制放行出站。其余活跃条目（queued 无
      // 抑制 / delivering）行为不变（它们在队列里，重报不改变状态）。
      const retryIds = clientUuids.filter(
        (id) => activeStateById.get(id) === 'failed' || (activeStateById.get(id) === 'queued' && rt.heldForVerdict.has(id)),
      )
      const preConfirmed = retryIds.length > 0
        ? await precheckFailedBeforeRequeue(sessionId, rt, retryIds)
        : []
      const unknown = clientUuids.filter((id) => !finalIds.has(id) && !activeStateById.has(id))
      if (unknown.length === 0) {
        const deduped = clientUuids.filter((id) => finalIds.has(id))
        return [...new Set([...deduped, ...preConfirmed])]
      }
      // 未知条目判重锚回落 transcript 标记扫描（全语义见 dedupeUnknownViaTranscript 头注释）
      return dedupeUnknownViaTranscript(sessionId, rt, clientUuids, finalIds, activeStateById, preConfirmed)
    },
    entries(sessionId) {
      return runtimes.get(sessionId)?.handle.entriesFull()
    },
    piQueueDepth(sessionId) {
      // queue_update 快照的文本镜像计数（§3.6 新增消费）；无快照（未附着/无变更）= 0
      return runtimes.get(sessionId)?.piQueueTexts?.length ?? 0
    },
    sendDirect(sessionId, content, meta) {
      // create 初始 prompt：新 session 必 idle，不传 streamingBehavior（无竞态窗口）、无标记。
      // meta 非空时构造无 payload 语义影响的 envelope（v13.1 D3：sendDirect → deliverOne
      // → prompt 受理成功 = 执行派发事实，经 onDispatchAccepted 统一锚定 injected——
      // create/send 两路径锚合一）。
      const rt = ensureRuntime(sessionId)
      return deliverOne(
        sessionId,
        rt,
        rt.handle,
        content,
        meta !== undefined ? { envelope: { payload: { kind: 'text', content }, meta } } : {},
      )
    },
    hasDeliveryActivity(sessionId) {
      // 口径沿用 = handle.depth()（尚未被底层通道受理的排队条目数；reclaim 豁免 #5 与
      // 查询范围契约锁定）。v3 受理即出站后本地无排队——depth()>0 仅剩 compaction 持有
      // 窗口（唯一提交侧等待状态，压缩中不回收 pi 的豁免窗口随之收缩为该形态）。
      // 在途未确认不计入（与 v1 同）——pi 被回收后由 pi-restored 对账的 transcript 标记
      // 扫描恢复（D5②/G2），不靠豁免拦回收。
      const rt = runtimes.get(sessionId)
      return rt !== undefined && rt.handle.depth() > 0
    },
    reconcile(sessionId, trigger) {
      return reconcile(sessionId, trigger)
    },
    replayDeliveries(sessionId) {
      const rt = runtimes.get(sessionId)
      // 非创建性入口：无运行时（从未装配投递）= 无磁盘记录可重放，直接返回
      if (!rt) return Promise.resolve()
      return replayDeliveries(sessionId, rt)
    },
    countUnsettled(sessionId) {
      return countUnsettledOf(sessionId)
    },
    closeTarget(sessionId, opts) {
      return closeTargetOf(sessionId, opts)
    },
    locateEntry(sessionId, key) {
      return locateEntryOf(sessionId, key)
    },
    revokeQueued(sessionId, deliveryId) {
      return revokeQueuedOf(sessionId, deliveryId)
    },
    editQueued(sessionId, deliveryId, content) {
      return editQueuedOf(sessionId, deliveryId, content)
    },
    onPiDisconnected(sessionId) {
      // [v13.1 D1] close 的 abort 等待在进程死亡边沿收敛（无 settled 可等）。
      for (const handler of [...closeDisconnectHandlers]) handler(sessionId)
      const rt = runtimes.get(sessionId)
      if (!rt || rt.disposed) return
      const inFlightEntries = rt.handle.entriesFull().active.filter((e) => e.state === 'delivering')
      if (inFlightEntries.length === 0) return
      // 撤销待收回条目：进程死亡 = pi 队列（进程内存）随亡、文本已离场——撤销意图就地
      // 兑现（cancelled 终态 + 出意图集 + 出册；对账不重投不复活）。
      const unconfirmed: string[] = []
      for (const e of inFlightEntries) {
        if (rt.pendingRevoke.has(e.id)) {
          settleRevokedEntry(rt, e.id)
        } else {
          unconfirmed.push(e.id)
        }
      }
      // 其余在途条目：结果未知（文本可能已进 transcript 未及回执、也可能随进程蒸发）
      // ——v13.1 D10（事实驱动⑨：未知显式标注，不标失败）：回排队（requeue → queued，
      // 不终态化）+ 逐条用户可见上报「未知」，不静默悬挂。重投裁决 = 重放以会话记录
      // 对账（replayDeliveries：已进 transcript 的条目销账 markOk 不双投）。
      if (unconfirmed.length > 0) {
        // 抑制先于 requeue 置位：requeue 内部同步 scheduleFlush → doSend → port.send
        // 会立刻发起出站（受理即出站无忙闲门禁）——用等待裁决集（heldForVerdict）而
        // 非 suppressed：后者的 skip 语义会消耗抑制，断连瞬间就把「未知」条目再发一遍。
        for (const id of unconfirmed) rt.heldForVerdict.add(id)
        const requeued = rt.handle.requeue(unconfirmed)
        for (const id of unconfirmed) {
          const entry = inFlightEntries.find((e) => e.id === id)
          const preview = entry ? payloadText(entry.payload).slice(0, LOG_PAYLOAD_PREVIEW_CHARS) : ''
          // 抑制直投（防双发）：回排队条目的重投裁决 = transcript（文本可能已进记录）——
          // requeue 的自动 pump 与用户 resync 重报被 heldForVerdict 拦在 port 级；
          // 解除锚 = 重放裁决（replayDeliveries 命中/miss）或 resync transcript 预检。
          warn('pi disconnected: delivery result unknown — requeued for replay verdict, sid=', sessionId, 'id=', id, 'requeued=', requeued)
          deps.getMessageBus()?.publish(sessionId, {
            type: 'message.error',
            payload: {
              sessionId,
              message: `投递结果未知（pi 连接已断开）——已回排队等待对账补投，不会重复投递已送达的消息${preview !== '' ? `：${preview}` : ''}`,
            },
          })
        }
      }
    },
    beginRevokeHold(sessionId) {
      const rt = ensureRuntime(sessionId)
      if (rt.revoking) return false
      rt.revoking = true
      return true
    },
    endRevokeHold(sessionId) {
      const rt = runtimes.get(sessionId)
      if (!rt) return
      rt.revoking = false
      notifyWaiters(rt) // revoking 复位即边沿：唤醒 revoking 持有期的出站交接等待者（MF-1-9）
    },
    notifyHoldRelease(sessionId) {
      // hold 解除边沿输入端口（MF-1-9）：compacting-end 等外部 view 维度复位后由转移
      // 执行方调用；无运行时（未创建/已 dispose）幂等 no-op。[u5a 退役登记] v2 的
      // bash-end 唤醒路径随 bash 持有退役（bash-dispatcher 调用点保留，本端口对无等待者
      // 场景幂等无害）——v3 的等待者只剩 compaction / revoking 持有形态。
      const rt = runtimes.get(sessionId)
      if (!rt) return
      notifyWaiters(rt)
    },
    dispose(sessionId) {
      userKeyRegistry.clear(sessionId)
      const rt = runtimes.get(sessionId)
      if (!rt) return
      rt.disposed = true
      // dispose 同清（A-02-03 wave-2.5；R1-14 wave-3 核实收编）：清空由上方 notifyWaiters
      // 内的快照→clear→唤醒承载——dispose 同步执行、两步之间无可插入等待者的同步点
      //（resolver 续体走微任务），独立二次 clear 是空操作重复保险，不保留。
      notifyWaiters(rt) // disposed 后等待者不悬挂（B3：唤醒后循环首查 disposed 即返回）
      rt.unsubClient?.()
      rt.unsubSettled?.()
      rt.handle.dispose()
      // 磁盘投递记录文件不随 dispose 删除（§3.8 单调累积登记代价）：磁盘态独立于内存态，
      // 已终局条目由持久终局行挡住复活（loadUndelivered 不含）；孤儿文件（session 已删）
      // 无消费方，不实现清理通道。
      runtimes.delete(sessionId)
    },
    disposeAll() {
      for (const sid of [...runtimes.keys()]) registry.dispose(sid)
    },
  }

  /**
   * 移交表（Q1）命中 → 撤销成功应答：消费移交全文并清两表（移交表 + 意图集）。
   * segments 优先用发起方入口快照（时序上更早、与本次点击同源），缺失时用兑现点移交的
   * 快照。revokeInFlight 主链与 already-final 兑现分支两处共用（返回 null = 未命中，
   * 调用方继续各自失败口径）。
   */
  function redeemRevokeOutcome(
    rt: SessionRuntime,
    clientUuid: string,
    segmentsSnapshot: Segment[] | undefined,
  ): DeliveryCancelOutcome | null {
    const redeemed = rt.redeemedRevokes.get(clientUuid)
    if (!redeemed) return null
    rt.redeemedRevokes.delete(clientUuid)
    rt.pendingRevoke.delete(clientUuid)
    return {
      cancelled: true,
      content: redeemed.content,
      ...((segmentsSnapshot ?? redeemed.segments) !== undefined
        ? { segments: (segmentsSnapshot ?? redeemed.segments) as Segment[] }
        : {}),
    }
  }

  /**
   * 内核查 cancel 的安全包装（dmg-r1-4）：cancel 的终局化（内核 cancelFinalize）在
   * 持久终局写盘失败时抛 DeliveryAckPersistError——条目已由内核 parkAsFailed 转
   * failed 留守（磁盘上仍是未投递记录、恢复重放可能重投；本地「结果未定、不自动
   * 重投」）。本包装把该分型错误收敛为 'persist-failed' 哨兵结果，四个 cancel 调用
   * 点（cancel 主路径 / revokeInFlight / settleRevokedEntry /
   * settleCancelWithoutReclaim）据此统一转显式应答：撤销未兑现但失败形态对调用方
   * 可见，错误不再穿出 registry 边界（RPC 入口 / 撤销编排 / 对账兑现路径只消费显式
   * 应答，错误气泡归 server.ts 中央 catch）。非本类错误原样上抛（编程错误不遮掩）。
   * 重试语义：cancel 接受 failed 态，写盘恢复后重试即补落终局。
   */
  function cancelKernelEntry(rt: SessionRuntime, id: string): DeliveryCancelResult | { kind: 'persist-failed' } {
    try {
      return rt.handle.cancel(id)
    } catch (err) {
      if (!(err instanceof DeliveryAckPersistError)) throw err
      warn(`cancel: terminal record not persisted; entry parked failed, retry to finalize, sid=${rt.sessionId}, id=${id}`, err)
      return { kind: 'persist-failed' }
    }
  }

  /** 终局未持久化的显式撤销应答（dmg-r1-4 + [C05-4] 机器可判定标记）：条目 failed 留守、
   * 重试即补落终局；persistFailed 标记供 message_manage 回执映射（不折叠成 no-target）。 */
  function cancelPersistFailedOutcome(): DeliveryCancelOutcome {
    return { cancelled: false, reason: '终态未持久化，请稍后重试', persistFailed: true }
  }

  /**
   * in-flight 撤销的收回兑现流程（cancel 首次与 pendingRevoke 再入共用，dmg-r1-2）：
   * clear_queue 全收 → 三分处置（目标 exclude 沉默回草稿；其余撤销待收回条目一并兑现）
   * → transcript 校验（delivered 事实优先）→ 收回命中即终态撤销。pendingRevoke 登记
   * 在 cancel 入口维护，本函数各出口负责对应清集。
   *
   * 应答链三处查兑现移交表（Q1）：目标被他径（另一 revokeInFlight / 对账器 /
   * onPiDisconnected）兑现时，移交表已含全文——命中即消费并返回 cancelled:true，
   * 并发撤销不丢文本。transcript 命中分支例外：delivered 事实优先于撤销意图（既有
   * 定稿口径），命中时同步清掉移交表残留（防后续 cancel 应答误报撤销成功）。
   */
  async function revokeInFlight(
    sessionId: string,
    rt: SessionRuntime,
    clientUuid: string,
    segmentsSnapshot: Segment[] | undefined,
  ): Promise<DeliveryCancelOutcome> {
    const exclude = new Set([clientUuid])
    const client = rt.client
    const primitive = client ? queuePrimitive(client) : null
    if (!primitive) return await settleCancelWithoutReclaim(sessionId, rt, clientUuid)
    const cleared = await primitive.clearQueue().catch((e: unknown) => {
      warn('cancel: clear_queue failed, sid=', sessionId, e)
      return null
    })
    if (cleared === null) {
      // §3.4 收回失败（pi 卡死无响应）：本轮放弃，目标条目留守原态 + 意图留守
      //（pendingRevoke 不清——再次 cancel 重走本流程，对账不重投不丢意图；进程死亡由
      // onPiDisconnected 就地兑现撤销意图）
      return { cancelled: false, reason: '已投递不可撤（收回失败，稍后可再试）' }
    }
    await disposeCleared(sessionId, rt, [...cleared.steering, ...cleared.followUp], exclude)
    if (await transcriptDeliveredOf(sessionId, rt, clientUuid)) {
      rt.pendingRevoke.delete(clientUuid) // delivered 事实 > cancel 意图（D-3 口径）→ 意图了结
      rt.redeemedRevokes.delete(clientUuid) // delivered 事实优先：清移交表残留（Q1）
      rt.handle.confirmDelivered(clientUuid)
      return { cancelled: false, reason: '已投递不可撤' }
    }
    const redeemed = redeemRevokeOutcome(rt, clientUuid, segmentsSnapshot)
    if (redeemed) {
      // 他径已兑现（Q1 移交表命中）：消费移交全文，按撤销成功应答（cancelled=true 携带全文）
      return redeemed
    }
    if (!hasMarkerFor([...cleared.steering, ...cleared.followUp], clientUuid)) {
      // 目标文本不在收回集（既不在槽位、也不在 transcript）：留守原态 + 意图留守，
      // 不谎报撤销（对账器下轮兜底兑现——disposeCleared 消费点；进程死亡由
      // onPiDisconnected 兑现）
      warn('cancel: target not in reclaimed set nor transcript, sid=', sessionId, clientUuid)
      return { cancelled: false, reason: '已投递不可撤（未找到在途文本）' }
    }
    const second = cancelKernelEntry(rt, clientUuid)
    if (second.kind === 'persist-failed') return cancelPersistFailedOutcome()
    if (second.kind === 'cancelled') {
      rt.pendingRevoke.delete(clientUuid) // 撤销兑现 → 意图了结
      rt.submitted.delete(bareMarkerId(clientUuid)) // 撤销即出册（R2-A2，同 cancel 主路径）
      return { cancelled: true, content: payloadText(second.entry.payload), ...(segmentsSnapshot !== undefined ? { segments: segmentsSnapshot } : {}) }
    }
    if (second.kind === 'already-final' && second.tombstone.state === 'cancelled') {
      // 他径已兑现为 cancelled 终态（对账器/断连同帧兑现）：查移交表，命中即按撤销
      // 成功应答（Q1）；未命中维持失败口径（条目已终结、全文已不可考——该形态只在
      // 移交表写入前发生，见顺序可达性论证）
      const redeemedFinal = redeemRevokeOutcome(rt, clientUuid, segmentsSnapshot)
      if (redeemedFinal) return redeemedFinal
    }
    return { cancelled: false, reason: '已投递不可撤' }
  }

  /**
   * 撤销兑现终结（dmg-r1-2）：文本已确认离场（收回/蒸发）→ 本地终态 + 出意图集 + 出册。
   * 兑现时把全文 + segments 快照写入移交表（Q1）：发起方的 cancel 应答查表命中即
   * 返回 cancelled:true 携带全文——他径兑现不再让并发撤销方拿到「已投递不可撤」。
   * peek 必须先于 handle.cancel：onChange 剪枝在 cancel 内同步发生（终态条目离场 →
   * 快照出表），先持引用后取消之即丢。
   *
   * 持久终局写盘失败（DeliveryAckPersistError，dmg-r1-4）：内核已把条目 parkAsFailed
   * 转 failed 留守（撤销意图未兑现），本函数不出意图集、不写移交表、不上抛——交由
   * 用户重试（cancel 接受 failed 态，写盘恢复后重试即补落终局）。waiter reject 走回收
   * 语义（无错误气泡），内核 warn 已留痕。
   */
  function settleRevokedEntry(rt: SessionRuntime, id: string): void {
    const segments = peekSegments(rt, id)
    const result = cancelKernelEntry(rt, id)
    if (result.kind === 'persist-failed') return
    rt.pendingRevoke.delete(id)
    if (result.kind === 'cancelled') {
      rt.submitted.delete(bareMarkerId(id))
      rt.redeemedRevokes.set(id, {
        content: payloadText(result.entry.payload),
        ...(segments !== undefined ? { segments } : {}),
      })
    }
  }

  /** 无 client（pi 未附着）时的撤销收尾：transcript 不可读 → 本地终结（未投递即撤销）。 */
  async function settleCancelWithoutReclaim(
    sessionId: string,
    rt: SessionRuntime,
    clientUuid: string,
  ): Promise<DeliveryCancelOutcome> {
    const segmentsSnapshot = peekSegments(rt, clientUuid) // 引用先持（同 cancel 主路径）
    const second = cancelKernelEntry(rt, clientUuid)
    if (second.kind === 'persist-failed') return cancelPersistFailedOutcome()
    if (second.kind === 'cancelled') {
      rt.pendingRevoke.delete(clientUuid) // 撤销兑现（无 pi 附着的本地终结）→ 意图了结
      rt.submitted.delete(bareMarkerId(clientUuid)) // 撤销即出册（R2-A2，同 cancel 主路径）
      return { cancelled: true, content: payloadText(second.entry.payload), ...(segmentsSnapshot !== undefined ? { segments: segmentsSnapshot } : {}) }
    }
    if (second.kind === 'already-final' && second.tombstone.state === 'cancelled') {
      // 他径已兑现为 cancelled（Q1：断连 onPiDisconnected 兑现在先，cancel 应答后到）
      // ——查移交表命中即按撤销成功应答（消费移交全文，与 cancel 主链同一 helper）
      const redeemed = redeemRevokeOutcome(rt, clientUuid, segmentsSnapshot)
      if (redeemed) return redeemed
    }
    // 非撤销终结（delivered 等）或条目已消失：意图一并了结防残留（无条目可留守）
    rt.pendingRevoke.delete(clientUuid)
    warn('cancel: pi not attached and entry not cancellable, sid=', sessionId, clientUuid)
    return { cancelled: false, reason: '已投递不可撤' }
  }

  // ── 原位编辑编排（chat-flow-consistency D6 + design-queue-delivery Q3 分支表）──────

  /**
   * 编辑后的 payload 构造：出站标记形态与原条目保持一致——edit 不重判 isUnmarkedEntry
   *（条目身份锚随 id，改写文本不得翻转回执锚形态）：unmarked 在册条目（命令/技能，submit
   * 与重放两写点登记）替换后仍不尾附标记；普通条目按原身份重新附加（withDeliveryMarker
   * 读写同形，收回-重投的 classifyClearedText/rebuild 判据继续命中）。[BL-04 同形] kind
   * 跟随活条目（非 text 保形换 content——与磁盘记录写形（editedRecordPayload）单源，
   * 避免「内存 text 通路 / 磁盘 custom 通路」分叉；pending custom edit 现不可达
   *（BL-03），接线时本构造已保形）。活条目缺席（收回窗竞态终态化，替换前置门必拒）
   * 退回 text+marker 旧形（该形态 payload 不再被消费）。
   */
  function editPayloadFor(rt: SessionRuntime, id: string, content: string): DeliveryPayload {
    const live = rt.handle.entriesFull().active.find((e) => e.id === id)
    const unmarked = rt.unmarkedEntryIds.has(id)
    if (live !== undefined && live.payload.kind !== 'text') return { ...live.payload, content }
    return { kind: 'text', content: unmarked ? content : withDeliveryMarker(content, id) }
  }

  /** 编辑后 segments 快照更新（undefined = 纯文本编辑不触碰既有 chips 快照；有值时磁盘补记同 attachSegments）。 */
  function updateEditSegments(rt: SessionRuntime, id: string, segments: Segment[] | undefined): void {
    if (!segments || segments.length === 0) return
    rt.segmentsByEntry.set(id, [...segments])
    // [C05-4] meta 行写失败不反噬编辑主链（快照可丢，同 registry.attachSegments 口径）。
    try {
      rt.storeSegments?.(id, segments)
    } catch (e) {
      warn('edit: segments meta row persist failed (snapshot dispensable), sid=', sessionIdOfRuntime(rt), 'id=', id, e)
    }
  }

  /**
   * 替换后同步 submitted 出站记录（submit 写侧同形：`submitted.set(bareMarkerId(id), { id,
   * text })`）。payload 换新后旧记录的 text 会让 splitComposed 段定位（record.text 精确
   * 子串匹配）在重投批上 miss → 降级整条投递（撤销粒度丢失）；身份承接（classifyClearedText
   * 的 marker→record.id）不受文本影响，但两消费同表，记录必须与 payload 同源。
   */
  function recordEditSubmission(rt: SessionRuntime, id: string, payload: DeliveryPayload): void {
    rt.submitted.set(bareMarkerId(id), { id, text: payloadText(payload), kind: payload.kind === 'custom' ? 'custom' : 'text' }) // [DR-4] kind 随替换后 payload 通道定型
  }

  /** 终态基线（Q3 分支表分支 1）：无条目 / cancelled / delivered 均不可编辑，短路先于收回。 */
  function terminalEditOutcome(stateBefore: DeliveryEntryState | undefined): DeliveryEditOutcome | null {
    if (stateBefore === undefined) return { edited: false, reason: 'not-found' }
    if (stateBefore === 'cancelled') return { edited: false, reason: 'cancelled' }
    if (stateBefore === 'delivered') return { edited: false, reason: 'delivered' }
    return null
  }

  /**
   * failed 编辑拒绝 = 他径同帧终态（failed 必不在出站批）：按处置后实际状态应答；
   * 状态未变（仍 failed）= 替换未发生且原因不明 → unconfirmed。
   */
  function failedEditRejectionOutcome(rt: SessionRuntime, clientUuid: string): DeliveryEditOutcome {
    const after = entryStateOf(rt, clientUuid)
    if (after === 'cancelled') return { edited: false, reason: 'cancelled' }
    if (after === 'delivered') return { edited: false, reason: 'delivered' }
    if (after === undefined) return { edited: false, reason: 'not-found' }
    return { edited: false, reason: 'unconfirmed' }
  }

  /**
   * 分支 2：queued（非出站批留守）/ failed（留守行）直接内核替换，无收回。
   * 返回 null = 跌落收回路径（queued 被内核拒绝 = 出站批内挂起；failed 有独立应答不跌落）。
   */
  function directEditOutcome(
    rt: SessionRuntime,
    clientUuid: string,
    input: DeliveryEditInput,
    stateBefore: DeliveryEntryState,
  ): DeliveryEditOutcome | null {
    // [C01-3/C07-11 D8 顺序契约 + DG-2 写主权单一化] 耐久覆盖与内核替换同一原语
    //（overwriteDurableRecord：persist + 内存替换同一调用，persist 失败整体拒绝）。
    const payload = editPayloadFor(rt, clientUuid, input.content)
    const overwrite = editEntryOverwriteOf(rt, clientUuid, payload)
    if (overwrite === 'persist-failed') return { edited: false, reason: 'persist-failed' } // [C01-3/C07-11] D8 先持久后受理（删则内核照换旧盘照旧文回执假成功）
    if (overwrite === 'blocked') {
      // 替换前置门拒绝（条目缺席/已终态化/出站批内已交接——磁盘内存双双不动，无分歧）：
      // failed 形态按处置后实际状态应答（原独立应答分支）；queued 拒绝 = 出站批内挂起
      // → 跌落收回路径（原 edit() false 分支同路）。
      if (stateBefore === 'failed') return failedEditRejectionOutcome(rt, clientUuid)
      return null
    }
    // 'replaced'：内存已换新文，登记出站记录/segments/抑制清理（原 edit 成功分支照搬）。
    recordEditSubmission(rt, clientUuid, payload)
    updateEditSegments(rt, clientUuid, input.segments)
    // [v13.1 E档硬约束2] 编辑耐久化已随替换同一原语完成（[C01-3] D8 先持久后受理）
    // D10 交叠：断连回排队的条目（queued + heldForVerdict）等的 transcript 裁决针对**旧正文**；
    // 用户改口后旧正文的送达事实与新正文无关——不解除持有会让编辑后的出站被
    // skipSuppressedOrRevoked 静默吞掉（用户改了内容却永远送不出去）。
    rt.heldForVerdict.delete(clientUuid)
    rt.suppressed.delete(clientUuid)
    rt.revokeHoldSuppressed.delete(clientUuid) // [DR-6/DR2-2] 用户改口 = 撤销意图被编辑覆盖，抑制随替换清除
    if (stateBefore === 'failed') {
      // failed 行编辑即重发（E7）：requeue 进队首立即出站（compaction 持有由
      // waitDeliverable 拦截，与 resync 重试同路径）
      if (rt.handle.requeue([clientUuid]) > 0) rt.handle.flush()
    } else {
      // queued 留守编辑即驱动（含 D10 断连回排队形态）：替换成功 = 用户显式要求新
      // 内容出站，触发义务在替换点就地兑现，不留等下一个 settled 边沿 / 外部 flush /
      // 新 send（内核 retain 轮「不主动 pump」只豁免失败边沿自身）。flush 幂等。
      rt.handle.flush()
    }
    // [C07-6] 未交接批内挂起 edit 即时生效（内核拒绝面已收窄到已交接）：原位替换成功
    // 即回执 edited——不再跌落收回路径误报 unconfirmed/no-target。
    return { edited: true }
  }

  /**
   * 收回集目标替换（[C01-3 D8 顺序契约 + DG-2 写主权单一化]）：耐久覆盖 + 内核替换
   * 同一原语（overwriteDurableRecord）——persist 失败 → 旧文仍是 standing 承诺随收回
   * 处置原样重投，返回 persist-failed 回执（调用方先处置收回文本再收场）；替换前置门
   * 拒绝（blocked）→ 磁盘内存双双不动（旧文一致），按处置后实际状态应答（终态如实；
   * 出站批内已交接 = busy 同族显式回执），禁止按条目态谎报 edited；成功 → 返回
   * 'replaced'（抑制随替换清除）。
   */
  async function reclaimTargetAndReplace(
    sessionId: string,
    rt: SessionRuntime,
    clientUuid: string,
    input: DeliveryEditInput,
    clearedTexts: readonly string[],
  ): Promise<DeliveryEditOutcome | 'replaced'> {
    const payload = editPayloadFor(rt, clientUuid, input.content)
    const overwrite = editEntryOverwriteOf(rt, clientUuid, payload)
    if (overwrite === 'persist-failed') {
      // [C01-3 D8 顺序契约] 耐久覆盖失败 → 不替换内核条目（旧文仍是 standing 承诺，
      // 随收回处置原样重投），回执显式失败（不再「内核已换新且回执成功」）。
      if (clearedTexts.length > 0) await disposeCleared(sessionId, rt, clearedTexts)
      return { edited: false, reason: 'persist-failed' }
    }
    if (overwrite === 'blocked') {
      // [DG-2] 门拒 = 替换未发生且磁盘未写（无分歧窗）：原「先 persist 后 edit 失败只
      // warn」形态已随原语消除。出站批内已交接 = busy 同族显式忙拒（与 editEntry 的
      // C07-6 直拒同口径）；其余（终态化/缺席竞态）按处置后实际状态应答。
      if (entryStateOf(rt, clientUuid) === 'queued' && rt.handle.hasHandoffStarted(clientUuid)) {
        return { edited: false, reason: 'busy' }
      }
      return postReclaimReplyOf(rt, clientUuid)
    }
    recordEditSubmission(rt, clientUuid, payload)
    updateEditSegments(rt, clientUuid, input.segments)
    rt.revokeHoldSuppressed.delete(clientUuid) // [DR2-2] 替换成功 = 撤销意图被编辑覆盖（原 reviveSuppressedRecord 清抑制同语义）
    return 'replaced'
  }

  /** 收回后按处置实际状态应答（queued/in-flight/failed = 替换后条目存活）。 */
  function postReclaimReplyOf(rt: SessionRuntime, clientUuid: string): DeliveryEditOutcome {
    const after = entryStateOf(rt, clientUuid)
    if (after === 'queued' || after === 'delivering' || after === 'failed') return { edited: true }
    if (after === 'delivered') return { edited: false, reason: 'delivered' }
    if (after === 'cancelled') return { edited: false, reason: 'cancelled' }
    return { edited: false, reason: 'not-found' }
  }

  /**
   * 分支 3：收回路径（in-flight 在槽位文本 / queued 出站批内挂起的跌落判定）。
   * unmarked 条目无投递身份锚（收回文本无法与条目对账，收养重投会换 id 双出场）→
   * unconfirmed；clear_queue 全收后目标在收回集 → 先替换再处置（own 重投出站文本 =
   * 新内容）；不在收回集 → transcript 权威判定（命中 = delivered，miss = unconfirmed）。
   * 收回失败（pi 卡死）/ pi 未附着：无法确认原文本状态 → unconfirmed（不留守重试——
   * edit 的用户意图由降级新消息承载，原条目由对账器兜底，与 cancel 的留守重试语义分界）。
   */
  /** clear_queue 全收文本（原语缺席 / 清队失败 = null，调用方按 unconfirmed 收场）。 */
  async function clearedQueueTexts(sessionId: string, client: IPiEngine): Promise<string[] | null> {
    const primitive = queuePrimitive(client)
    if (!primitive) return null
    const cleared = await primitive.clearQueue().catch((e: unknown) => {
      warn('edit: clear_queue failed, sid=', sessionId, e)
      return null
    })
    return cleared === null ? null : [...cleared.steering, ...cleared.followUp]
  }

  /** 目标在收回集时的原位替换尝试：'kept' = 未拦截（继续主流程收尾）；其余为收场应答。 */
  async function reclaimTargetIfCleared(
    sessionId: string,
    rt: SessionRuntime,
    clientUuid: string,
    input: DeliveryEditInput,
    clearedTexts: string[],
    targetInCleared: boolean,
  ): Promise<DeliveryEditOutcome | 'kept'> {
    if (!targetInCleared) return 'kept'
    const replaced = await reclaimTargetAndReplace(sessionId, rt, clientUuid, input, clearedTexts)
    return replaced !== 'replaced' ? replaced : 'kept'
  }

  /** 目标不在收回集：transcript 权威判定（已注入 = delivered；miss = 悬空窗口）。 */
  async function transcriptMissOutcome(sessionId: string, rt: SessionRuntime, clientUuid: string): Promise<DeliveryEditOutcome> {
    if (await transcriptDeliveredOf(sessionId, rt, clientUuid)) {
      return { edited: false, reason: 'delivered' }
    }
    return { edited: false, reason: 'unconfirmed' }
  }

  async function reclaimEditOutcome(
    sessionId: string,
    rt: SessionRuntime,
    clientUuid: string,
    input: DeliveryEditInput,
  ): Promise<DeliveryEditOutcome> {
    if (rt.unmarkedEntryIds.has(clientUuid)) {
      return { edited: false, reason: 'unconfirmed' }
    }
    const client = rt.client
    if (!client) return { edited: false, reason: 'unconfirmed' }
    const clearedTexts = await clearedQueueTexts(sessionId, client)
    if (clearedTexts === null) return { edited: false, reason: 'unconfirmed' }
    const targetInCleared = hasMarkerFor(clearedTexts, clientUuid)
    const reclaimOutcome = await reclaimTargetIfCleared(sessionId, rt, clientUuid, input, clearedTexts, targetInCleared)
    if (reclaimOutcome !== 'kept') return reclaimOutcome
    // 收回文本全量三分处置（exclude 空：目标在收回集时随 own 通路重投；E2 竞态时目标由
    // settledRevokes 通路兑现撤销——两个用户操作的终局都准确）
    if (clearedTexts.length > 0) {
      await disposeCleared(sessionId, rt, clearedTexts)
    }
    if (!targetInCleared) {
      return await transcriptMissOutcome(sessionId, rt, clientUuid)
    }
    // 目标在收回集：按处置后的实际状态应答
    return postReclaimReplyOf(rt, clientUuid)
  }

  /**
   * 原位编辑（Q3 分支表，判定链与 cancel 收回链同构、按序短路）：
   * 1. 终态基线：无条目 → not-found；cancelled → cancelled；delivered → delivered
   *   （终态短路先于收回——不向已终局条目发 clear_queue）。
   * 2. queued（非出站批留守）/ failed（留守行）：直接内核替换，无收回——queued 位置不动
   *   （保位），failed 追加 requeue（编辑即重发的心理模型，E7）。queued 且在出站批内挂起
   *   （受理即出站下持有期的常态）内核拒绝 → 跌落分支 3（unconfirmed 收场）。
   * 3. 收回路径（in-flight 在槽位 / queued 挂起跌落）：见 reclaimEditOutcome。
   * 保序口径承继 D3①：重投相对序 = 收回文本序（disposeCleared own 通路既有语义），跨投递路径
   * 交错时与内核 active 序可能短暂错位——E1 已登记的收回-重投窗口瞬态，不新增机制。
   */
  async function editEntry(
    sessionId: string,
    rt: SessionRuntime,
    clientUuid: string,
    input: DeliveryEditInput,
  ): Promise<DeliveryEditOutcome> {
    const stateBefore = entryStateOf(rt, clientUuid)
    // 分支 1：终态基线（queued 的可达形态 = 非出站批留守（deferred 设计内等待窗）；
    // **出站批内挂起（受理即出站下持有期的常态——port.send 在 waitDeliverable 挂起、
    // 出站文本已在 attemptSend 同步段定格）内核拒绝**，跌落下方收回路径判定收场
    //（pi 槽位无该文本 + transcript miss → unconfirmed：修改内容按普通新消息发出不丢，
    // 原条目按定格文本照常投递——挂起窗口内替换在结构上不可达，与设计分支表
    // 「queued 直接替换」的偏差随 deviations 登记）。
    const terminal = terminalEditOutcome(stateBefore)
    if (terminal) return terminal
    // [C07-6] 出站交接窗忙拒：条目仍 queued 但文本已交接底层通道（prompt RPC 往返窗）——
    // 内核替换会与在途文本双投（内核 edit 对已交接批内条目拒绝），跌落收回路径会误报
    // unconfirmed/no-target。显式忙拒（E 档 busy 同族）：出站完成后下一边沿重试
    //（受理转 delivering 后走既有收回路径）。
    if (stateBefore === 'queued' && rt.handle.hasHandoffStarted(clientUuid)) {
      return { edited: false, reason: 'busy' } // [C07-6] 出站批内已交接 edit 忙拒（删除则跌落收回路径误报 no-target）
    }
    if (stateBefore === 'queued' || stateBefore === 'failed') {
      const direct = directEditOutcome(rt, clientUuid, input, stateBefore)
      if (direct) return direct
    }
    return await reclaimEditOutcome(sessionId, rt, clientUuid, input)
  }

  return registry
}
