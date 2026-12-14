/**
 * W3 H3：chat store LRU 驱逐模块。
 *
 * 对应 FR-1 + D2/D6/D13 + AC-1/2/8/9。
 *
 * 核心策略：
 * - 切走 session 时触发 evictIfNeeded
 * - 保留最近 K=LRU_MAX_SESSIONS(8) 个 + streaming/pending/compacting 豁免的
 * - panel 绑定 session 由 composable 层（useSidebar.selectSession）在 evictIfNeeded 前
 *   刷新 recency 保护（lru-panel-exempt-fix），不在本模块的 isExempt 内判定——
 *   evictSessionWithVirtual 与 evictIfNeeded 共用 isExempt，若加 panel 检查会让
 *   deleteSession 流程中被删 session（必然还绑定 panel）被 exempt 拦截 → 内存泄漏
 * - [btw-question D5/AU1] 查看中的 btw 线同款机制（lru-panel-exempt-fix 形态）：
 *   evictIfNeeded 入口经 deps.viewedVids（= drawer control getViewedVids：panel 枚举 →
 *   分区 isOpen/activeTab/选中 id 三分量）对**非虚拟**成员刷新 recency → 恒排保留区
 *   不落阈值驱逐（「查看中不驱逐」）。同样不进 isExempt：btw 线正被查看时 deleteSession
 *   级联 / 显式关线的 evictSessionWithVirtual 仍须能逐（删除唯一触发点，查看态拦截会
 *   泄漏，理由与 panel 同款）；切走（viewed 清空）的线不刷新，照常参与阈值驱逐
 * - 驱逐用 delete key（与 disposeSession 一致，D13）
 * - subagent:xxx 三段式虚拟 key 按 owner 段前缀同步驱逐（M7 修复，AC-2；owner 段 = 主 sid
 *   或 btw 线 session id，见 evictDerivedPartitions）
 * - [btw-question D5/M2-c] btw 线分区键（W4a 键统一后 = 线 pi 真实会话 id，普通 key）
 *   保持**普通驱逐候选**——不加 isVirtualKey 特例豁免（线会话文件持久可回填，内存分区该逐就逐；
 *   豁免会把它变成不可回收的常驻分区）；主会话驱逐**不**联动清 btw 分区（删除挂 deleteSession /
 *   显式关线，不挂内存回收——btw 键非 `subagent:<mainSid>:` 前缀、不进 main 的 workflow 映射，
 *   构造性成立）；btw 分区被驱逐时其派生键**同驱**（D9③ 两半边：subagent 段以线 session id
 *   前缀匹配 + agentcall 段走 B9 同构回调 agentCallEvictionsOf（线 session id 形态透传，
 *   workflow 映射按线 session id 挂名 ∖ viewedVids）——当前无生产方按线 id 挂名（D9③ no-opener），
 *   该半边为防御性预留，统一入口 evictDerivedPartitions，两驱逐路径共用）
 * - agentcall:xxx 两段式虚拟 key 经注入回调联动驱逐（B9，memory-leak-remediation §3.3-B9）：
 *   主 session 被驱逐时由装配侧回调（agentCallEvictionsOf，workflow store 映射 ∖ viewedVids
 *   豁免）返回待释放的 agentcall virtualId，本模块执行删除——豁免源固定为 panel 枚举
 *   （core/domain/drawer/control.ts getViewedVids），禁止 drawer 分区全枚举（曾开过 drawer
 *   的 session 焦点切走后分区保留，全枚举会永久过度豁免，R2 S1）。deleteSession 路径的
 *   agentcall 清理仍走 hooks.evictVirtualKeys（workflow 映射全量，无豁免——session 已删）
 * - 驱逐时同步清 hydrated 标记（AC-8：切回重新 hydrate）
 * - [prune-adversarial P-01-3] 虚拟分区驱逐时经注入回调清理 streaming 状态机的 chunk
 *   分区（evictVirtualPartitionsIfNeeded 独立上限路径逐 vid 调 deps.clearSubagentChunkState；
 *   主会话驱逐联动路径的 chunk 清理由 registerSessionEviction 注册的
 *   clearSubagentChunkStateForSession 承接，本模块只做驱逐登记）——缺该清理时被驱逐的
 *   subagent 记录把 buffer/pendingTextChunks 留在内存，E6「≈30-40MB」目标不闭合
 * - [prune-adversarial P-02-2] 虚拟分区驱逐同步登记 evictedVirtualVids（三条驱逐路径：
 *   独立上限 / 主会话 subagent 前缀联动 / agentcall 回调联动），供 chunk 写入路径
 *   （streaming-state-machine 分区创建入口经 isEvictedVirtualKey）拦截「已驱逐分区被
 *   下一条 chunk 以空数组静默重建」的复活循环；重开灌流（store applySubagentEntries /
 *   setMessages）经 clearEvictedVirtualKey 解除登记，恢复正常写入。标记只覆盖 LRU
 *   驱逐族路径（evictVirtualKey 显式删除 = deleteSession 编排，面板随会话销毁，chunk 源
 *   已断，不登记）
 *
 * LRU 时序：用模块级 Map<sessionId, timestamp> 记录访问顺序。
 * touchLru 更新时间戳，evictIfNeeded 按时间戳排序驱逐最久未访问的。
 *
 * streaming 豁免（AC-9/SR5）：复用 store 的 isGenerating/isActive/isCompacting 判定。
 * 驱逐前 double-check streaming 状态（SR8 竞态防护）。
 */

// 相对路径直达定义处（mutations.ts）：经 '@taiji/core' barrel 回引会成环
// （index re-export 本模块，本模块又 import index），ESM 序隐患
import { deleteMessages } from './mutations'
// 相对路径直达定义处（foundation/use-session-scoped-state.ts）：W1 已落地的 LRU 驱逐
// 注册表（缺陷 D 收口——驱逐后可重建缓存释放；与本模块无环：该模块不回引 chat）
import { triggerSessionEvictions } from '../../foundation/use-session-scoped-state'

/**
 * LRU 保留阈值：最近 8 个 session（D6）。
 * 不含 streaming/pending/compacting 豁免的（isExempt 判定）。
 * panel 绑定 session 不在本阈值/豁免集内判定，由 composable 层刷新 recency 保护（见文件头注释）。
 */
export const LRU_MAX_SESSIONS = 8

/**
 * [缺陷 B/E6 frontend-incremental] 虚拟分区（subagent:* / agentcall:* 前缀键）独立 LRU 驻留上限。
 * 虚拟分区单个均值约 2.5–3.3 MB，无上限时随主会话活动无界堆积（12-10 事故实测 p=159）；
 * 12 个上限约 30–40 MB，覆盖「一次浏览往返」的子代理点开量级。与主会话上限正交：
 * 驱逐由 evictVirtualPartitionsIfNeeded 在虚拟分区写入点触发（store.touchVirtualPartitionForLru），
 * 豁免 deps.viewedVids()（正在查看）与 deps.isExempt()（流式/交接态）。
 */
export const LRU_MAX_VIRTUAL_PARTITIONS = 12

/**
 * 运行时可变上限覆盖（memory-relief 压窗，crash-forensics §3.3 D4 / 偏差 #28②）。
 * null = 未压窗，按默认 LRU_MAX_SESSIONS；number = 压窗值（ relief 期间生效）。
 *
 * 并发/边界（单线程 JS 无真并发，本注记登记交错语义）：
 * - setter 幂等，重复设置同值无副作用；null 恢复默认（读侧 getLruMaxSessions 单点消费，
 *   evictIfNeeded 每次调用现读——压窗后已被驱逐的 session 不回补，恢复默认只影响后续判定）；
 * - 下限钳制 ≥1：压到 0 = 全量驱逐会让「切回重进」从兜底变常态路径（违反「兜底不进正常路径」）；
 * - 非整数向下取整（防御性；调用方传整数时不产生差异）。
 */
let lruMaxOverride: number | null = null

/** 设置 LRU 运行时上限（null = 恢复默认 LRU_MAX_SESSIONS）。memory-relief 消费点用。 */
export function setLruMaxSessions(max: number | null): void {
  if (max === null) {
    lruMaxOverride = null
    return
  }
  lruMaxOverride = Math.max(1, Math.floor(max))
}

/** 读当前生效上限（默认 LRU_MAX_SESSIONS 或压窗覆盖值）。 */
export function getLruMaxSessions(): number {
  return lruMaxOverride ?? LRU_MAX_SESSIONS
}

/**
 * session 访问时序记录（模块级，跨 store 实例共享）。
 * key = sessionId，value = 最后访问时间戳。
 * Map 的插入顺序天然反映首次访问顺序，但 LRU 需要按最后访问排序，
 * 所以用 touchLru 维护时间戳，evictIfNeeded 按时间戳排序。
 *
 * [ADR-0049 例外] 本模块级 Map 不套 useSessionScopedState。判据：lru.ts 是纯函数模块
 * （touchLru/evictIfNeeded/evictSessionWithVirtual/disposeLruEntry 均为独立导出函数，非
 * composable，无 Vue setup 上下文、无 sidRef: Ref<string|null>）；Map 存的是时序戳
 * （number，非 reactive 业务状态）。useSessionScopedState 是 setup-scoped 工厂（要求 sidRef
 * + reactive 容器契约），本模块无法满足——强套需把纯函数改造成 composable + 破坏所有调用方
 * 签名 + reactive 容器语义错位（时序戳不是响应式状态）。与 useChat/subscription-state
 * 同属 ADR-0049「全局 sid 协调器例外类（模块级 Map 合理）」。session 销毁清理：disposeLruEntry(sid)
 * 由 disposeSession 编排调用（R5 内存泄漏修复）；测试隔离：_resetLruForTest()。
 */
// taste:allow-no-data-owner W24-EX-C（非 GUI 数据技术结构，登记草稿）：session LRU 访问序元数据（驱逐算法内部结构，非 GUI 数据）
const sessionLastAccessed = new Map<string, number>()

/**
 * [prune-adversarial P-02-2] 已被 LRU 驱逐的虚拟分区登记（模块级，驱逐登记 / 重开解除的
 * 单一事实源）。消费方 = streaming-state-machine 的 chunk 分区创建入口（分区不复活）与
 * store 的分区重建写入口（applySubagentEntries / setMessages 灌流即解除）。
 * 集合增长边界：成员只随驱逐 add（上限滚动集 ≤ 主 8 + 虚拟 12 量级）与重开灌流 delete /
 * 会话删除（disposeSession）delete，无独立生命周期泄漏面。**模块级是刻意设计**：驱逐登记
 * 是进程级事实（与 triggerSessionEvictions 注册表同范式），跨 store 实例共享——测试隔离
 * 经 _resetLruForTest 整体重置，不在生产路径按实例分区。
 */
// taste:allow-no-data-owner W24-EX-C（非 GUI 数据技术结构，登记草稿）：虚拟分区驱逐登记表（驱逐算法内部结构，非 GUI 数据）
const evictedVirtualVids = new Set<string>()

/**
 * [prune-adversarial P-02-2] 该虚拟分区是否已被 LRU 驱逐且尚未重开灌流。
 * chunk 写入路径分区创建入口据此拦截复活（详见 streaming-state-machine 守卫注释）。
 */
export function isEvictedVirtualKey(virtualId: string): boolean {
  return evictedVirtualVids.has(virtualId)
}

/**
 * [prune-adversarial P-02-2] 解除驱逐登记（重开灌流：分区重新驻留的事实点调用，
 * 挂点 = store 的 applySubagentEntries / setMessages）。非虚拟键 / 未登记键 delete 幂等 no-op。
 */
export function clearEvictedVirtualKey(virtualId: string): void {
  evictedVirtualVids.delete(virtualId)
}

/**
 * [prune-review R6] 清除某主会话名下全部虚拟键的驱逐登记（会话删除 disposeSession 调用）。
 * 登记是模块级跨 store 实例，不清则同 id 重建会话的首条 chunk 被「已驱逐」守卫吞掉。
 * 判据复用 isVirtualKeyOf（subagent:<mainSid>: 前缀）；非虚拟键入参 no-op。
 */
export function clearEvictedVirtualKeysOf(mainSid: string): void {
  for (const vid of [...evictedVirtualVids]) {
    if (isVirtualKeyOf(vid, mainSid)) evictedVirtualVids.delete(vid)
  }
}

/**
 * 更新 session 的访问时间戳（LRU recency）。
 * 在 getMessages/hydrate/selectSession 时调用。
 */
export function touchLru(sessionId: string): void {
  sessionLastAccessed.set(sessionId, Date.now())
}

/**
 * 判断 sessionId 是否为虚拟 key（subagent/agentcall 派生）。
 *
 * [btw-question D5] btw 线分区键**刻意不进**本判定——btw 分区是普通驱逐候选
 * （阈值照常参与、无虚拟 key 特例豁免）：线会话文件是唯一持久载体，分区被阈值驱逐后
 * 重开经重载链回填（D5）。豁免只会让 btw 分区在内存里只增不减。
 */
export function isVirtualKey(sessionId: string): boolean {
  return sessionId.startsWith('subagent:') || sessionId.startsWith('agentcall:')
}

/**
 * 判断 sessionId 是否为某主 session 的虚拟 key（前缀匹配）。
 *
 * [M7] 仅 subagent 用三段式（含 mainSid 命名空间）可按前缀匹配。
 * agentcall 保持两段式（参数是 agent call 自己 session id，无独立子 id），
 * 无法按主 session 前缀定位：deleteSession 走 workflow store 的 mainSessionId 映射
 * （D6，hooks.evictVirtualKeys），LRU 驱逐走注入回调 agentCallEvictionsOf（B9）。
 */
export function isVirtualKeyOf(virtualId: string, mainSid: string): boolean {
  return virtualId.startsWith(`subagent:${mainSid}:`)
}

/**
 * evictIfNeeded 的依赖参数（由 chat store 传入）。
 * 用函数类型而非直接引用 store，避免循环依赖 + 便于测试。
 */
export interface LruEvictDeps {
  /**
   * messages Map 的 value getter（shallowRef<Map>）。
   * [W7] 改 getter 而非快照引用——deleteMessageKey 会 messages.value = next（替换 Map），
   * 若 deps 在构造时快照引用，后续 evict 迭代用的是旧 Map，漏判新写入。
   * getter 每次调用读当前值，消除快照陈旧问题。
   */
  messagesValue: () => Map<string, unknown>
  /** hydrated Set 的 value getter（同 messagesValue 理由） */
  hydratedValue: () => Set<string>
  /** 判断 session 是否在豁免集（streaming/pending/compacting 中）。不含 panel 绑定判定——见文件头注释 */
  isExempt: (sessionId: string) => boolean
  /** 删除 messages key（不可变写，返回新 Map）。makeLruEvictDeps 构造时内联同步清 streaming flag 派生缓存（D-3）+ changeSetStatuses 前缀条目（W19 review Fix-2，同 D-3 模式） */
  deleteMessageKey: (sessionId: string) => void
  /** 删除 hydrated 标记 */
  deleteHydrated: (sessionId: string) => void
  /**
   * [B9 agentcall LRU 联动] 查询主 session 名下应联动释放的 agentcall 虚拟分区 id。
   *
   * 纯查询契约（返回待驱逐列表，豁免已由实现侧应用——renderer 装配为 workflow store 映射
   * ∖ viewedVids panel 枚举豁免集）；驱逐执行侧留本模块（deleteMessageKey + 时序记录清理），
   * 与 subagent 前缀联动同构，且免装配侧自引用 chat store（stores 间 import 禁令 +
   * defineStore 装配环）。未装配时（core 单测 / 无 renderer 装配环境）默认空数组 = 不联动。
   *
   * 两驱逐路径共用（evictIfNeeded 阈值路径 + evictSessionWithVirtual 显式路径）——
   * 显式路径消费方 deleteSession 会在 hooks.evictVirtualKeys 再全量清一次（含豁免 id），
   * 双重调用幂等（deleteMessageKey 有 has 检查）。
   *
   * [btw-question D9③/M2-c] 形参按**被驱逐 sid 原形态**透传：主会话 = mainSid；btw 分区
   * 被驱逐时 = 线 session id（W4a 后即 pi 真实 id）——workflow 映射按线 id 挂名（D9「btw
   * 线名下挂线 id」），装配侧同一回调零改动即可服务两形态（即设计「B9 同构回调：线派生枚举
   * ∖ viewedVids」的执行侧）。当前无生产方按线 id 挂名（D9③ no-opener），该形态为
   * 防御性预留。
   */
  agentCallEvictionsOf: (mainSid: string) => string[]
  /**
   * [btw-question D5/AU1] 查询当前正在查看的 key 集（= core drawer control getViewedVids：
   * panel 枚举 → 各分区 isOpen + activeTab + 选中 id 三分量组合；成员 = subagent/agentcall
   * 虚拟 id + btw 线 session id 的并集）。
   *
   * evictIfNeeded 入口对其中**非虚拟**成员刷新 recency（lru-panel-exempt-fix 同款 recency
   * 保护形态，非 isExempt 豁免判据——值域三族中 subagent/agentcall 虚拟键本不进候选，
   * 无需刷新；非虚拟成员 = 正在查看的 btw 线）→ 升序驱逐恒排保留区，「查看中不驱逐」。
   * 显式路径 evictSessionWithVirtual 不读本字段（删除/关线不被查看态拦截，见文件头注释）。
   *
   * 装配：store.ts makeLruEvictDeps 生产构造点经 '@taiji/core/domain/drawer' 公开 barrel
   * 直注真实源；未装配 / core 单测缺省空集 = 无查看保护（旧行为）。
   */
  viewedVids: () => Set<string>
  /**
   * [prune-adversarial P-01-3] 虚拟分区驱逐时清理该 vid 名下的 subagent chunk 分区状态机
   * （streaming-state-machine clearSubagentChunkState 闭包方法，store 装配点注入——与
   * agentCallEvictionsOf 同款 B9 注入模式）。缺省（core 单测 / 未装配）no-op。
   * 仅独立上限路径 evictVirtualPartitionsIfNeeded 逐 vid 消费：主会话驱逐联动的 chunk
   * 清理由 registerSessionEviction 注册的 clearSubagentChunkStateForSession 全量承接
   * （两路径已并行覆盖），联动循环只做 evictedVirtualVids 登记。
   */
  clearSubagentChunkState?: (vid: string) => void
}

/**
 * 检查并执行 LRU 驱逐。
 *
 * 统计可驱逐的 session（非虚拟 key + 非豁免），如果超过 LRU_MAX_SESSIONS，
 * 按最久未访问顺序驱逐超出的部分。步骤：
 * 0. [D5/AU1] 查看态 recency 刷新（lru-panel-exempt-fix 同款）：viewed 集非虚拟成员
 *    刷到最新 → 下方升序取最旧时恒在保留区（查看中的 btw 线不落阈值驱逐）
 * 1. deleteMessageKey（清 messages）
 * 2. deleteHydrated（清 hydrated，AC-8 切回重 hydrate）
 * 3. 同步驱逐关联派生键（evictDerivedPartitions：subagent 三段式按 owner 段前缀（AC-2，
 *    btw 线 owner = 线 piSessionId）+ agentcall 经 B9 回调（sid 形态透传））
 *
 * SR8 竞态防护：驱逐前对每个候选 double-check isExempt（防止驱逐决策后
 * session 变为 streaming 状态）。
 */
export function evictIfNeeded(deps: LruEvictDeps): void {
  // [btw-question D5/AU1] 查看态 recency 刷新（lru-panel-exempt-fix 同款机制）：viewed 集
  // 非虚拟成员（正在查看的 btw 线）刷到最新 → 排序后恒在保留区，构造性「查看中不驱逐」。
  // 只刷非虚拟：subagent/agentcall 虚拟键被下方 isVirtualKey skip，本就不进候选。
  // 切走（viewed 清空 = 关 drawer / 切 tab / panel 焦点离开）不刷新，旧 recency 照常逐。
  // 成员 = subagent/agentcall 虚拟 id + btw 线 session id（W4a 后混合集，故用 key 通称）
  for (const key of deps.viewedVids()) {
    if (!isVirtualKey(key)) touchLru(key)
  }
  // 每次调用现读生效上限（默认 8 或 relief 压窗覆盖值，#28②）。
  const maxSessions = getLruMaxSessions()
  // [W7] 经 getter 读当前 messages Map（非构造时快照），防 deleteMessageKey 替换 Map 后迭代旧引用。
  const candidates: Array<{ sid: string; lastAccessed: number }> = []
  for (const sid of deps.messagesValue().keys()) {
    if (isVirtualKey(sid)) continue
    if (deps.isExempt(sid)) continue
    // [缺陷 A frontend-incremental] 未 touch 分区不再跳过——视为 lastAccessed=0 最旧
    // 候选纳入淘汰。旧形态 `lastAccessed === undefined → continue` 让「经确认帧写入但
    // 从未经 getMessages/hydrate/select 路径 touch」的分区永久逃逸阈值（首订路径不
    // lruTouch 的历史缺口），驻留随会话历史线性增长。undefined = 无记录 = 从未被访问，
    // 是合法的最旧候选；升序排序后恒排淘汰区首位（0 最早）。
    candidates.push({ sid, lastAccessed: sessionLastAccessed.get(sid) ?? 0 })
  }

  if (candidates.length <= maxSessions) return

  // 按访问时间升序（最久未访问在前），驱逐超出的
  candidates.sort((a, b) => a.lastAccessed - b.lastAccessed)
  const toEvict = candidates.slice(0, candidates.length - maxSessions)

  for (const { sid } of toEvict) {
    // SR8 竞态防护：驱逐前 double-check 豁免状态
    if (deps.isExempt(sid)) continue

    // 驱逐主 session
    deps.deleteMessageKey(sid)
    deps.deleteHydrated(sid)
    sessionLastAccessed.delete(sid)
    // [缺陷 D frontend-incremental] 可重建缓存驱逐回调（TurnRenderCache / fileTree tree /
    // chunk 分区等，注册方保证不触碰 inflightCounts/submitSeqs 等不可重建簿记）——
    // 单回调异常由 triggerSessionEvictions 内部 catch+warn，不阻断其余清理与其余候选驱逐。
    triggerSessionEvictions(sid)

    // 派生键同驱（AC-2 subagent 前缀 + B9 agentcall 回调；btw 线派生同入口，见 helper 头注释）
    evictDerivedPartitions(sid, deps)
  }
}

/**
 * 显式驱逐单个 session 及其虚拟 key（用户返回主会话 / 手动驱逐）。
 *
 * 与 evictIfNeeded 的区别：evictIfNeeded 是阈值触发，evictSessionWithVirtual
 * 是显式驱逐指定 session（不论是否超阈值）。
 */
export function evictSessionWithVirtual(sessionId: string, deps: LruEvictDeps): void {
  // SR8 竜态防护：streaming 中的不驱逐
  if (deps.isExempt(sessionId)) return

  deps.deleteMessageKey(sessionId)
  deps.deleteHydrated(sessionId)
  sessionLastAccessed.delete(sessionId)
  // [缺陷 D] 显式驱逐同样触发可重建缓存清理（与阈值路径同语义，两路径共用回调注册表）
  triggerSessionEvictions(sessionId)

  // 派生键同驱（两路径共用同一入口，与 evictIfNeeded 同构）
  evictDerivedPartitions(sessionId, deps)
}

/**
 * [缺陷 B/E6 frontend-incremental] 虚拟分区独立上限驱逐：统计 messages 中全部
 * isVirtualKey 分区，豁免 deps.viewedVids()（正在查看——面板不白屏）与 deps.isExempt()
 * （流式/交接态），超过 LRU_MAX_VIRTUAL_PARTITIONS 按 sessionLastAccessed 升序
 * （未记录按 0 = 最旧候选）驱逐最旧：清 messages 分区（deleteMessageKey 内联清
 * turnInFlight / changeSetStatuses 前缀 / entryStates / foldStates 等派生簿记）+
 * hydrated 标记 + 时序记录。由 store 的虚拟分区写入点（applySubagentEntries /
 * stream chunk 通道）经 touchVirtualPartitionForLru 触发。
 */
export function evictVirtualPartitionsIfNeeded(deps: LruEvictDeps): void {
  const viewed = deps.viewedVids()
  const candidates: Array<{ vid: string; lastAccessed: number }> = []
  for (const vid of deps.messagesValue().keys()) {
    if (!isVirtualKey(vid)) continue
    if (viewed.has(vid)) continue
    if (deps.isExempt(vid)) continue
    candidates.push({ vid, lastAccessed: sessionLastAccessed.get(vid) ?? 0 })
  }
  if (candidates.length <= LRU_MAX_VIRTUAL_PARTITIONS) return
  candidates.sort((a, b) => a.lastAccessed - b.lastAccessed)
  const toEvict = candidates.slice(0, candidates.length - LRU_MAX_VIRTUAL_PARTITIONS)
  for (const { vid } of toEvict) {
    deps.deleteMessageKey(vid)
    deps.deleteHydrated(vid)
    sessionLastAccessed.delete(vid)
    // [prune-adversarial P-01-3] 该 vid 名下 chunk 分区状态机（buffer 数组 +
    // pendingTextChunks 链表）随分区一并清除——缺该清理时被驱逐的 subagent 记录把
    // 流式簿记留在内存，E6 上限不闭合。
    // [prune-adversarial P-02-2] 同步登记驱逐：下一条 chunk 到达时写入路径拦截静默重建
    // （否则分区以空数组复活且文本头段丢失，驱逐-复活可无限循环）。
    evictedVirtualVids.add(vid)
    deps.clearSubagentChunkState?.(vid)
  }
}

/**
 * [frontend-incremental F11 诊断计数口] LRU 时序表条目数（内存诊断导出消费；只读）。
 */
export function getLruTrackedCount(): number {
  return sessionLastAccessed.size
}

/**
 * [AC-2 + D9③/M2-c] 派生键联动驱逐——主会话与 btw 线两形态共用，两驱逐路径
 * （evictIfNeeded 阈值 / evictSessionWithVirtual 显式）统一走本入口。
 *
 * owner 段（btw-question D9③ 键中段位约定）：主会话 = sid 本身；btw 线 = 线 session id
 * （W4a 键统一后即 sid 本身——旧「vid 去 `btw:` 前缀」翻译层删除，设计 §3.3.6 迁移表
 * 2 处直接传参之一）——`subagent:<owner>:*` 三段式前缀匹配与 AC-2 同构（btw 分区键不进
 * isVirtualKey，但其派生键仍按 owner 段联动，防孤儿泄漏）。
 * agentcall 半边走 B9 回调 agentCallEvictionsOf（sid 原形态透传）：主会话按 mainSid、
 * btw 线按线 session id 查 workflow 映射（D9「btw 线名下挂线 id」），豁免 ∖ viewedVids
 * 已在装配侧应用——即设计「B9 同构回调：线派生枚举 ∖ viewedVids」的执行侧。当前无生产方
 * 按线 id 挂名（D9③ no-opener），该半边为防御性预留。
 *
 * 反向不变量（D5「主驱逐不联动清 btw 分区」）：主会话驱逐时 btw 分区键不命中
 * `subagent:<mainSid>:` 前缀、线名下 agentcall 不落 main 的 workflow 映射，构造性不动；
 * btw 分区的删除唯一触发点 = deleteSession 级联 / 显式关线，不挂内存回收。
 *
 * [Q1-9] 直接迭代 Map keys（免 [...keys()] 二次拷贝）：deleteMessageKey 是不可变替换
 * （new Map + 赋 .value，旧 Map 不被 mutate），for...of 迭代器绑定取值时的 Map 对象，
 * 循环内替换 .value 不影响迭代安全，行为与快照拷贝版一致。
 */
function evictDerivedPartitions(sid: string, deps: LruEvictDeps): void {
  // W4a 键统一：owner 即 sid 本身（btw 线 session id 即 pi 真实 id，无前缀翻译层）。
  for (const virtualKey of deps.messagesValue().keys()) {
    if (isVirtualKeyOf(virtualKey, sid)) {
      deps.deleteMessageKey(virtualKey)
      sessionLastAccessed.delete(virtualKey)
      // [prune-adversarial P-02-2] 联动驱逐同样登记（chunk 清理由
      // clearSubagentChunkStateForSession 注册回调承接，此处只登记防 chunk 复活）
      evictedVirtualVids.add(virtualKey)
    }
  }
  evictAgentCallPartitions(deps.agentCallEvictionsOf(sid), deps)
}

/**
 * [B9] 执行 agentcall 虚拟分区联动驱逐（两驱逐路径共用内联段）。
 *
 * vid 列表来自注入回调（装配侧已应用 viewedVids 豁免），本函数只做机械删除：
 * deleteMessageKey（清 messages 分区 + streaming flag / changeSetStatuses 派生缓存）+
 * sessionLastAccessed 时序记录清理（与 subagent 前缀联动同构——虚拟 key 可能经
 * hydrate/touchLru 写入时序记录，驱逐后残留会让 Map 慢增长）。
 */
function evictAgentCallPartitions(vids: string[], deps: LruEvictDeps): void {
  for (const vid of vids) {
    deps.deleteMessageKey(vid)
    sessionLastAccessed.delete(vid)
    // [prune-adversarial P-02-2] agentcall 键名下无 chunk 分区（chunk 状态机仅服务
    // subagent 流），登记为防御性一致（未来通道接入时拦截复活不依赖路径枚举完整）
    evictedVirtualVids.add(vid)
  }
}

/**
 * 测试辅助：重置 LRU 时序记录 + 可变上限覆盖（压窗值跨用例残留会让阈值类用例互相污染）。
 */
export function _resetLruForTest(): void {
  sessionLastAccessed.clear()
  evictedVirtualVids.clear()
  setLruMaxSessions(null)
}

/** 测试辅助：读时序记录条数（断言驱逐路径不残留虚拟 key 时序记录用）。生产代码禁止调用。 */
export function _lruSizeForTest(): number {
  return sessionLastAccessed.size
}

/**
 * 清理指定 session 的 LRU 时序记录（disposeSession 调用，R5 内存泄漏修复）。
 */
export function disposeLruEntry(sessionId: string): void {
  sessionLastAccessed.delete(sessionId)
}

/**
 * 构造 LRU 驱逐依赖（W3 H3）。
 * evictIfNeeded / evictSessionWithVirtual 共用此 deps 构造器。
 * 从 chat.ts 移入以控制文件行数。
 *
 * [B9] agentCallEvictionsOf 可选注入（默认空数组 = 不联动）：renderer 装配点
 * （stores/chat.ts → composables/features/chat/agentcall-lru-linkage.ts）注入
 * workflow store 映射 ∖ viewedVids 的组合查询；core 单测 / 无装配环境保持旧行为。
 *
 * [D5/AU1] viewedVids 可选注入（默认空集 = 无查看保护，旧行为）：生产装配点 store.ts
 * 直注 drawer control getViewedVids（包名公开 barrel，AC10 放行）；单测可注入假源或
 * bind 真实 drawer 链（bindViewedVidPanels + setBtwView）。
 */
export function makeLruEvictDeps(
  messages: { value: Map<string, unknown> },
  hydrated: { value: Set<string> },
  isExempt: (sid: string) => boolean,
  deleteStreamingFlag: (sid: string) => void,
  deleteChangeSetStatuses: (sid: string) => void,
  agentCallEvictionsOf: (mainSid: string) => string[] = () => [],
  viewedVids: () => Set<string> = () => new Set(),
  // [prune-adversarial P-01-3] 可选注入（缺省 no-op = 未装配环境行为不变）：虚拟分区独立
  // 上限驱逐时清理该 vid 名下 chunk 分区状态机，见 LruEvictDeps 字段注释
  clearSubagentChunkState: (vid: string) => void = () => {},
): LruEvictDeps {
  return {
    // [W7] getter 而非快照——deleteMessageKey/deleteHydrated 会替换 .value，
    // getter 保证 deps 消费方始终读到当前 Map/Set（消除快照陈旧引用 bug）。
    messagesValue: () => messages.value,
    hydratedValue: () => hydrated.value,
    isExempt,
    // W14: 走 deleteMessages 不可变写入口（与 commitMessages 对称），收敛所有 messages
    // 写入到 chat-mutations，不再散落 new Map + delete + 赋值。
    // has 检查保留——避免无该 session 时也构造新 Map 触发无谓响应式。
    // W11 D-3: 删 key 时同步清 streaming flag 派生缓存（内联在此处而非各驱逐点，
    // 使 evictIfNeeded/evictSessionWithVirtual 的主 key 与虚拟 key 联动驱逐全路径覆盖）。
    // flag 清理不受 has 检查门控：keyless sid（messages 分区已不存在，但 flag 曾被
    // isGenerating 查询创建）同样清理——Map.delete 幂等无代价，防 flag 残留慢泄漏。
    // W19 review Fix-2: 同点内联清 changeSetStatuses 前缀条目（同 D-3 模式——驱逐路径
    // 全覆盖：evictIfNeeded/evictSessionWithVirtual 主 key + subagent 虚拟 key 联动 +
    // evictVirtualKey 单虚拟 key）。此前仅 disposeSession 清理，LRU 驱逐不清 → map 泄漏，
    // 且 W19 后 ready 帧扫描语义首次依赖其生命周期（驱逐重进后历史 messageId 与残留
    // status key 异源）。清理在 has 检查外（幂等前缀删除，无条目时零代价）。
    deleteMessageKey: (sid) => {
      if (messages.value.has(sid)) {
        deleteMessages(messages, sid)
      }
      deleteStreamingFlag(sid)
      deleteChangeSetStatuses(sid)
    },
    deleteHydrated: (sid) => {
      if (hydrated.value.has(sid)) {
        const next = new Set(hydrated.value)
        next.delete(sid)
        hydrated.value = next
      }
    },
    agentCallEvictionsOf,
    viewedVids,
    clearSubagentChunkState,
  }
}
