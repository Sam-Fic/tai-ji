/**
 * Session store —— session 列表（core 域迁移版）。
 *
 * 来源：packages/renderer/src/stores/session.ts（pinia setup store）原样迁移为纯 factory。
 * 迁移约束（IF1）：不依赖 pinia；状态/操作函数语义逐条等价；消费方自行 .value（无 pinia unwrap）。
 * renderer 旧 store 保留，待消费方迁移（strangler 逐域绞杀 §11.2）完成后删除。
 *
 * 依赖方向：session→chat 单向（derive-status 纯函数，remote-use U20 A14 状态派生谓词下沉；
 * chat 域不 import session 域，无环——同 use-session.ts 的 historyWindowFromReply 先例）。
 * 响应式包装（读双 store 的派生 computed）仍属壳层 composable（桌面 useSessionDerivations /
 * 移动 MobileSessionList），core 只承载纯判定谓词。
 *
 * 注：session 派生状态的「纯判定谓词」自 U20 起在此导出（deriveSessionStatus，A14 参数化
 * 输入下沉——桌面全量派生视图 / 移动 occupancy + subagent 运行态子集，blockingOverlay 移动
 * 恒 false 见 D9② 白名单）；跨 store 协调（chat 分区 + session 元数据的读取编排）仍是
 * 壳层职责，不在本 store factory 内。
 */
import { computed, ref } from 'vue'
import type { SessionGroup, SessionSummary, SessionTurnPhase, SessionViewSnapshot } from '@taiji/shared'
import { deriveStatus } from '@taiji/core/domain/chat'
import type { DerivedStatus, DeriveStatusChat } from '@taiji/core/domain/chat'

/**
 * 列表排序谓词（remote-use A13/U20 统一裁决：runtime 组序胜出——服务端权威序）。
 *
 * 唯一定义点：输出与输入展平原序恒等（组间序 + 组内序都不重排）——桌面 SessionList
 * 旧行为即 groups 直渲染零排序，本谓词是该语义的显式固化；移动壳曾有的 lastActiveAt
 * 客户端重排已随 U12 删除。未来任何壳想改列表顺序，必须改本谓词（单点改动双壳同源），
 * 禁止壳内自写排序。
 */
export function sessionsInRuntimeGroupOrder(groups: readonly SessionGroup[]): SessionSummary[] {
  return groups.flatMap((g) => g.sessions)
}

/**
 * 状态派生谓词的参数化输入契约（remote-use A14/U20，同 D2 端口束「按形态可选」设计）：
 * 谓词本体（9 态判定）双壳同源，输入按壳形态收集——
 * - 桌面全量派生视图：isActive/isCompacting（chat 分区）+ hasBackgroundWork（subagent/workflow
 *   store 聚合，useBackgroundWork）+ hasBlockingOverlay（extensionUI store，form/planReview
 *   键）+ metaStatus（session 元数据）；
 * - 移动子集：isActive/isCompacting（core chat store）+ hasBackgroundWork（A9 subagent
 *   运行态分区）+ metaStatus；**hasBlockingOverlay 缺省 false**——移动壳无 extensionUI
 *   store（面板族裁剪），该输入源不存在，等待态只由 toolCall 分支达成。语义损失 =
 *   富交互表单 pending 在列表不显 waiting（移动表单呈现是浮层 FormSheet，列表
 *   状态点不承载该信号）——D9② 白名单条目随移动壳 v2 hasBlockingOverlay 接线消除。
 */export interface SessionStatusInputs {
  /** pendingSend ∨ isGenerating（提交后到 message_start 空窗 + 流式占用的 UI 层 SSOT） */
  isActive: boolean
  /** compact 互斥态（occupancy 派生视图 compacting 维） */
  isCompacting: boolean
  /** 主 turn 已结束但 background subagent/workflow 仍在 running（working 态判定源） */
  hasBackgroundWork: boolean
  /** 阻塞型交互 overlay 请求 pending（waiting 态判定源；桌面 extensionUI store，移动缺省 false） */
  hasBlockingOverlay?: boolean
  /** runtime session 元数据 status（未 hydrate 分区的终态兜底，W6） */
  metaStatus?: SessionSummary['status']
  /**
   * occupancy 派生视图 turn 维（E3；core chat store sessionPhase 读口收集）。
   * 生成档（dispatching/generating）时终态判定让位于回合在飞事实；缺省 = 无记录全 idle。
   */
  occupancyTurn?: SessionTurnPhase
}

/**
 * 派生 session 9 态（A14/U20 参数化下沉入口）。
 *
 * 与桌面旧谓词（useSessionDerivations 包装层对 deriveStatus 的位置参数调用）行为等价：
 * 本函数是同一判定的对象参数形态（输入契约见 SessionStatusInputs），内部委托 chat 域
 * deriveStatus 纯函数（判定语义 SSOT 不变，derive-status.ts 注释承载 9 态优先级表）。
 * 响应式包装仍归壳层：桌面 useSessionDerivations（pinia store 收集）改引本导出，
 * 移动 MobileSessionList（core chat store + subagent 分区收集）同源消费。
 */
export function deriveSessionStatus(
  sessionId: string,
  chat: DeriveStatusChat,
  inputs: SessionStatusInputs,
): DerivedStatus {
  return deriveStatus(
    sessionId,
    chat,
    inputs.isActive,
    inputs.isCompacting,
    inputs.hasBackgroundWork,
    inputs.metaStatus,
    inputs.hasBlockingOverlay ?? false,
    inputs.occupancyTurn,
  )
}

/**
 * SessionSummary 逐字段浅比较（undefined 与缺省键等价——序列化后同形；字段集封闭，
 * SessionSummary 无嵌套对象，浅比较即全等）。
 * 与 runtime publisher 的 summaryEquals 同式（投影层/消费层各自持实现——runtime 侧
 * 本阶段冻结不反改；若未来合并，两处都改引 shared 单一实现）。
 */
function sessionSummaryEquals(a: SessionSummary, b: SessionSummary): boolean {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)])
  const left = a as unknown as Record<string, unknown>
  const right = b as unknown as Record<string, unknown>
  for (const key of keys) {
    if (left[key] !== right[key]) return false
  }
  return true
}

/**
 * 创建 session 列表 store（纯 factory，无 pinia 依赖）。
 *
 * 返回形状与原 pinia setup store 一致（ref/computed 原样返回）：
 * 消费方迁移时 storeToRefs 语义由显式 .value 取代。
 */
export function createSessionStore() {
  /**
   * 分组视图（按 cwd，对齐后端 SessionGroup[]，D7）。
   * 由 useSidebar.loadSessions 从 sessionApi.list() 填入；SessionList 按此渲染组标题 + 组内项。
   */
  const groups = ref<SessionGroup[]>([])

  /**
   * 扁平索引，供 active/applySnapshot 等按 id 查找。
   * 派生自 groups：单一真源（groups）→ 扁平视图（list），避免两处分别维护导致漂移。
   * 展平序经 sessionsInRuntimeGroupOrder 谓词（A13/U20 排序唯一定义点——组序恒等，
   * 防壳层各自重排漂移）。
   */
  const list = computed<SessionSummary[]>(() =>
    sessionsInRuntimeGroupOrder(groups.value),
  )

  /**
   * id → SessionSummary 索引（frontend-incremental E9 / C3）：由 groups 派生的 O(1) 查找表，
   * 取代侧栏派生链内逐 session 的 `list.find` 线性扫描（合计 O(S²) → O(S)）。
   * 只读暴露：消费方经 `.get(id)` 查找，写入仍归 applySnapshot / appendSession 等入口
   * （groups 是唯一真源，本索引是纯派生视图，随 groups 引用替换自动重算）。
   */
  const sessionById = computed<ReadonlyMap<string, SessionSummary>>(() => {
    const m = new Map<string, SessionSummary>()
    for (const s of list.value) m.set(s.id, s)
    return m
  })

  /**
   * 当前导航/启动语义的 session ID。不驱动 UI 高亮——UI 高亮由
   * useSidebar.focusedSessionId（panel store activePanelId → sessionId 派生）负责。
   * activeId 仅用于：removeFromList 删 active 回退判断、deleteSession 回退、
   * useNewTaskFlow landing/预建写入、AppShell 导航栈回溯。
   */
  const activeId = ref<string | null>(null)

  /**
   * 列表加载错误（S5：loadSessions 失败时设错误消息，SessionList 据此显示「加载失败，点击重试」）。
   * null = 无错误（未加载或加载成功）；非空字符串 = 加载失败的错误消息。
   */
  const listLoadError = ref<string | null>(null)

  const active = computed<SessionSummary | null>(
    () => (activeId.value ? sessionById.value.get(activeId.value) ?? null : null),
  )

  /**
   * 应用 owner 快照——session store（导航列表）数据写入口（W13 收敛为唯一入口）。
   *
   * [W1 会话架构四层分离] 本 store 降级为**导航视图**（分组 / 排序 / 侧栏可见项），只托管
   * 描述字段（label / status / projectId / cwd 等）。运行时状态（modelId / thinkingLevel /
   * tokenCount）已迁状态层（domain/session/live-state，唯一写入口 applyLiveState）——
   * 本入口**不再写**这三个字段（设计 §3.3 删除清单）。
   *
   * 两种快照粒度，均以 runtime owner 实例为权威：
   * - 整表：config.sessions 广播 / session.list RPC 的全量分组派生视图，直接替换 groups 真源
   *   （整表语义，含分组增删与重排——单条快照无法表达）。**不触碰状态层**（刷新 / 归档 /
   *   项目过滤不得清掉已缓存状态，设计 I3）；
   * - 单 session：session.renamed 广播 + 乐观更新本地入参，按 D1b 整字段覆盖合并进既有条目
   *   （未知 id 静默跳过）。只写描述字段。
   *
   * 乐观更新形态：本地入参只带乐观字段（如 rename 先显示 { label }），权威确认经 runtime
   * 广播回流（config.sessions 整表），同一入口重复写入幂等。
   *
   * [W3 终态] modelId / thinkingLevel / tokenCount 已随 W3 从 SessionSummary 删除（设计
   * §3.4.2，删除写进 W3 完成判据）：列表载荷不再携带这三字段，运行时状态的唯一权威 =
   * 状态层（domain/session/live-state，唯一写入口 applyLiveState），消费方只读状态层。
   */
  function applySnapshot(id: string, snapshot: SessionViewSnapshot): void
  function applySnapshot(listSnapshot: { groups: SessionGroup[] }): void
  function applySnapshot(
    idOrList: string | { groups: SessionGroup[] },
    snapshot?: SessionViewSnapshot,
  ): void {
    if (typeof idOrList !== 'string') {
      // [HISTORICAL] dead 态穿越刷新（fix-respawn-pi §12.2#1；随 W13 单入口收敛，检查自
      // 原 setGroups 移植至此——整表快照的唯一消费点）：runtime 在 pi 死亡时先广播
      // session.exited（markDead 置 dead），同一回调末尾紧接全量广播 config.sessions
      // （磁盘 outcome：done/stopped 等），两者数十 ms 内先后到达。dead 是运行时进程态
      // （比磁盘 outcome 新），全量覆盖会把 dead 冲回终态 → panel 的 dead 占位 UI 与
      // 「重新打开」入口永不渲染（dead 恒不可达）。故已 dead 的 session 在新列表中
      // status 非 dead 时保留 dead，仅显式 revive（restoreSession 成功后）清除。
      // 新列表中不存在的 session 不保留（首 turn 无文件死亡的终结语义：随列表消失）。
      const deadIds = new Set(
        groups.value
          .flatMap((g) => g.sessions)
          .filter((s) => s.status === 'dead')
          .map((s) => s.id),
      )
      if (deadIds.size === 0) {
        groups.value = idOrList.groups
        return
      }
      groups.value = idOrList.groups.map((g) => ({
        ...g,
        sessions: g.sessions.map((s) =>
          deadIds.has(s.id) && s.status !== 'dead' ? { ...s, status: 'dead' } : s,
        ),
      }))
      return
    }
    mergeViewSnapshot(idOrList, snapshot)
  }

  /**
   * W5 浅层不可变替换的共用底座：按 id 定位 session 所在组，仅对命中条目与所在组
   * 构造新对象/新数组并赋新 `groups.value`；其余组与 session 保持原引用。
   * patch 返回 null = 无字段变化，整体 no-op（不替换 groups 引用，浅 watch 不无谓失效）。
   *
   * 这是 groups 单条替换的标准写法（appendSession 的组内追加与之同族）：调用方
   * （useSessionDerivations 等）对 groups 用浅监听即可感知描述字段变化，不再需要
   * `{ deep: true }` 深度追踪整棵分组树（W5 缺陷收口）。
   */
  function patchSessionById(id: string, patch: (s: SessionSummary) => SessionSummary | null): void {
    const gi = groups.value.findIndex((g) => g.sessions.some((s) => s.id === id))
    if (gi === -1) return
    const group = groups.value[gi]
    const si = group.sessions.findIndex((s) => s.id === id)
    const next = patch(group.sessions[si])
    if (!next) return
    const sessions = group.sessions.slice()
    sessions[si] = next
    const nextGroups = groups.value.slice()
    nextGroups[gi] = { ...group, sessions }
    groups.value = nextGroups
  }

  /**
   * D1b 合并（[W1] 描述字段子集）：view 快照字段整字段覆盖到 SessionSummary 条目——显式提供
   * 的字段（值 !== undefined）直接覆盖，含显式空值（owner 声明空即空）；undefined = 快照未
   * 涉及，保留现值。
   *
   * [W5 浅层不可变替换] 命中字段与现值全同 → no-op 早退（groups 引用不变）；任一命中字段
   * 变化 → 该条目新对象 + 所在组新 sessions 数组 + groups 新数组，未变组/条目引用恒等——
   * 不再原地 mutate 条目（原写法不替换 groups 引用，迫使消费方 `{ deep: true }` watch）。
   *
   * [W1 会话架构四层分离] 只写**描述字段**：label / status（owner 权威；projectId 不在
   * SessionViewSnapshot 内，走整表快照 / updateProjectId）。
   * modelId / thinkingLevel / tokenCount 三个运行时状态字段的写入分支已删除——它们属于状态层
   * （domain/session/live-state），列表成员资格不得成为状态写入判据（设计 §1.3 根因一）。
   * 同批删除 W15「扫描占位值检查」的状态字段部分（检查对象已不在本函数范围）。
   */
  function mergeViewSnapshot(id: string, snapshot: SessionViewSnapshot | undefined): void {
    if (!snapshot) return
    patchSessionById(id, (target) => {
      const label = snapshot.label !== undefined ? snapshot.label : target.label
      const status = snapshot.status !== undefined ? snapshot.status : target.status
      if (label === target.label && status === target.status) return null
      return { ...target, label, status }
    })
  }

  /** 更新 session 归属 project（乐观更新，setProject RPC 后调用；广播全量覆盖幂等）。
   *  W5：同值 no-op；变化走浅层不可变替换（语义同 mergeViewSnapshot）。 */
  function updateProjectId(id: string, projectId: string): void {
    const next = projectId || undefined
    patchSessionById(id, (target) => {
      if (next === target.projectId) return null
      return { ...target, projectId: next }
    })
  }

  /**
   * 从分组移除 session；移空组时连同组移除（不留空组标题）。
   * 若移除的是 active，回退到列表首项。
   */
  function removeFromList(id: string): void {
    groups.value = groups.value
      .map((g) => ({ ...g, sessions: g.sessions.filter((s) => s.id !== id) }))
      .filter((g) => g.sessions.length > 0)
    if (activeId.value === id) {
      activeId.value = list.value[0]?.id ?? null
    }
  }

  /**
   * 标记 session 为 dead 态（进程已退出）。
   * dead session 在侧栏置灰，panel 显示「进程已退出」占位，点击不触发 restore。
   *
   * [W13 单入口薄壳，goal-audit 问题 3] 内部经 applySnapshot(id, { status }) 局部快照
   * 写入（D7：status 是 applySnapshot 托管字段，此前直写 target.status 是唯一旁路写）。
   * 语义成立性论证：dead 的数据源是 runtime 广播的 session.exited（handleSessionExited
   * 调本方法）——owner 权威信号的事件形式，折算为局部快照经单一入口写入，与
   * applySnapshot 既有「乐观更新本地入参」形态（rename 先显示 { label }，权威经广播
   * 回流收敛）同型，非 renderer 凭空派生，故不需登记表例外条目。
   */
  function markDead(id: string): void {
    applySnapshot(id, { status: 'dead' })
  }

  /**
   * 重置 session 为 idle（重开进程后调，useSidebar.restoreSession 编排）。
   * 同为 applySnapshot 薄壳；dead→idle guard（读判定，非写旁路）保留原语义——
   * 非 dead（如 runtime 广播的 active/streaming 真态）不被本地 revive 覆盖。
   */
  function revive(id: string): void {
    if (list.value.find((s) => s.id === id)?.status === 'dead') {
      applySnapshot(id, { status: 'idle' })
    }
  }

  /** 设置列表加载错误消息（loadSessions 失败时调，null 清空） */
  function setListLoadError(msg: string | null): void {
    listLoadError.value = msg
  }

  /** 追加单个新建 session（按 cwd 归组：命中已有组则入尾，否则新建组在末尾）
   *  [prune P-07-7] 命中已有组时也走不可变替换（换 groups 引用 + 换该组对象）：groups 是深 ref，
   *  原 group.sessions.push 原地写不触发浅 watch——fork 分支创建（useForkActions）正是
   *  useForkNoticeEffect 需感知的场景，原地 push 会让 fork notice 漏掉新建分支。
   *  写法与 patchSessionById 同族：slice 本地副本修改 + 索引替换命中组对象 + 重赋 groups.value。 */
  function appendSession(s: SessionSummary): void {
    const idx = groups.value.findIndex((g) => g.cwd === s.cwd)
    if (idx >= 0) {
      const hit = groups.value[idx]
      if (hit === undefined) return
      const sessions = hit.sessions.slice()
      sessions.push(s)
      const nextGroups = groups.value.slice()
      nextGroups[idx] = { ...hit, sessions }
      groups.value = nextGroups
    } else {
      groups.value = [...groups.value, { cwd: s.cwd, sessions: [s] }]
    }
  }

  // ── E 程序 branch-client：摘要增量通道消费入口（session.summary / session.removed 帧）──

  /**
   * 按会话增量 upsert（design §4 客户端 store 语义，branch-client E7）。
   *
   * 语义：last-value 幂等写入分组真源——
   * - 新会话（索引无条目）：appendSession 按 cwd 归组（命中已有组入尾，否则新建组在末尾）；
   * - 既有会话：patchSessionById 整字段替换；dead 防穿越继承 applySnapshot 整表语义——
   *   已 dead 且新 status 非 dead → 保留 dead（dead 是客户端覆盖态：session.exited 的
   *   进程死亡信号比磁盘 outcome 新，upsert 不得把 dead 打回终态；显式 revive 清除）；
   * - 引用恒等（ADR-0039/ADR-0217）：新值与现值逐字段全等 → 不替换引用（patch 返 null
   *   整体 no-op，groups 引用不变，零下游 commit）；仅替换命中条目与所在组，其余条目
   *   /组引用恒等（列表 computed 只重算受影响条目）。
   *
   * 与整表快照（applySnapshot list 形态）同为 last-value 真值，后到者胜、内容恒等
   * （同源投影：runtime publisher build 与 config.sessions reply 同一 SessionService
   * 投影）；T8 等价性由两通道喂同一变更序列终态恒等锁定。
   */
  function applySummaryUpsert(session: SessionSummary): void {
    if (sessionById.value.get(session.id) === undefined) {
      appendSession(session)
      return
    }
    patchSessionById(session.id, (target) => {
      const status = target.status === 'dead' && session.status !== 'dead' ? 'dead' : session.status
      const next = status === session.status ? session : { ...session, status }
      return sessionSummaryEquals(target, next) ? null : next
    })
  }

  /**
   * 按会话移除（session.removed 帧驱动：删除 / 归档 / purge / deleteByCwd 出列表）。
   *
   * 语义对齐现「整表快照中会话消失」：分组摘除（移空组连同组移除，不留空组标题）。
   * active 会话被删 = 只摘数据、导航不动（applySnapshot 整表形态同样不触碰 activeId；
   * removeFromList 的 active 回退是用户显式删除编排的独有语义，帧驱动路径不复制）。
   * 幂等：不在列表的 sid 早退（引用不变，零下游 commit）。未读基线摘除归壳层
   * （mobile sessions-runtime 经同一帧收同源事件——core store 无未读状态）。
   */
  function applySessionRemoved(sessionId: string): void {
    if (!groups.value.some((g) => g.sessions.some((s) => s.id === sessionId))) return
    groups.value = groups.value
      .map((g) => ({ ...g, sessions: g.sessions.filter((s) => s.id !== sessionId) }))
      .filter((g) => g.sessions.length > 0)
  }

  // ── 方法访问层（ADR-0059 决策 2）──
  // createUseSession 经这些 getter/action 访问响应式字段，不直访内部 ref（store 封装原则）。
  // 方法内部在 setup 闭包里 .value 访问自己的 ref——pinia setup store 会 unwrap 对外暴露的
  // ref/computed（外部拿到值非 ref），但方法闭包持原始 ref，.value 在 pinia/raw 双模式下都正常。
  // 故 createUseSession 经 cast 接缝注入 pinia store 后，方法访问仍正确工作。
  function getActiveId(): string | null {
    return activeId.value
  }
  function setActiveId(id: string | null): void {
    activeId.value = id
  }
  function getList(): SessionSummary[] {
    return list.value
  }

  return { groups, list, sessionById, activeId, active, listLoadError, applySnapshot, setListLoadError, appendSession, updateProjectId, removeFromList, markDead, revive, applySummaryUpsert, applySessionRemoved, getActiveId, setActiveId, getList }
}
