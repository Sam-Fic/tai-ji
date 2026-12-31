/**
 * useTurnTrace —— Turn 的 trace 区渲染单元派生（聚合块形态，chat-flow-process-aggregate U3）。
 *
 * 职责（turn 内一维块序列 → trace 区「正文块 + 聚合块」两型单元列表，core 纯函数在本
 * composable 内接线，渲染层零解析 AX7）：
 * - flatBlocks：拍平（flattenTurnBlocks，跨 assistant 连续 flatIndex）。
 * - segments：切段（splitProcessSegments，core 单点算好段边界 / 组分组 / 计数口径）。
 * - traceUnits：三态矩阵汇合的单元列表（工作态全显 / 非工作折叠仅末位正文 / 非工作展开
 *   全显，见 traceUnits 注释）。
 *   旧四层折叠编排（窗口切片 / 并入计数摘要行 / run 组 / 接管态 takeover）的 UI 消费路径
 *   随聚合块形态退役（D1/D9）；core 既有三符号语义不动，其去留按死代码纪律单独处置。
 * - isActionsAnchor / unitKey / unitMemoDeps / textUnitProps：单层 v-for 的锚单元判定、
 *   两型键（正文 flatIndex / 聚合段 id，键空间不相交）、v-memo deps 二型、TextRow props
 *   收敛（v-memo 与 v-for 同元素挂载，正文/聚合两分支收敛在同一 wrapper 内）。
 *
 * showTrace 已退役（trace 容器恒渲染）；非工作 turn 的折叠/展开两形态经 turnExpanded 入参
 * 区分（chat-turn-fold-redesign：折叠 = 仅末位正文，展开 = 全部正文 + 全部聚合块摘要行），
 * isExpanded 的 store 侧消费（TurnMeta chevron / TurnRail 指示）不经本 composable。
 */
import { computed } from 'vue'
import {
  deriveProcessSegmentsIncremental,
  flattenTurnBlocks,
  type ProcessSegmentDerivation,
} from '@taiji/core/domain/chat'
import type { FlatBlock, MessageTurn, ProcessSegment } from '@taiji/core/domain/chat'
import type { Message, ToolCall } from '@taiji/shared'

/** TextRow props（正文单元直渲染；定义随单元派生逻辑内聚于本文件）。 */
export interface TextUnitProps {
  content: string
  /** streaming 态（所属 assistant 文本仍在写）：驱动正文颜色（chat-flow-text-color D1
   *  逐消息派生，事实源 = core message_end 写入的 textFinalized）。 */
  streaming: boolean
  /** 正文入场动效判据（chat-flow-process-aggregate D10 一次性语义）=「真实到达」信号：
   *  回合流式 ∧ 文本未定稿。TextRow setup 期捕获一次、此后不随 prop 变化——钉挂集合只含
   *  isStreaming 回合（useStreamingPin），流式回合不卸载、挂载即首次插入；等待态工作回合
   *  （ask-user/compacting，不流式不入集合）滚出视口卸载、滚回重挂时判据已翻 false，
   *  不重放。判据在本处单点求值（Turn 侧持回合级 streaming 信号），挂点形态见 TextRow
   *  entrance prop 注释。 */
  entrance: boolean
  /** 所属 assistant 消息终态（error 追加形态判定） */
  status?: Message['status']
  error?: string
  messageTimestamp?: number
}

/** trace 区渲染单元（三型）：正文块（TextRow 直渲染）、聚合块（ProcessAggregateBlock）与
 *  模型切换行（SystemNotice，G9 回合内按序锚插入）。 */
export type TraceUnit =
  | { kind: 'text'; block: FlatBlock }
  | { kind: 'aggregate'; segment: ProcessSegment }
  | { kind: 'notice'; message: Message }

/**
 * 拍平块序列 + 段列表 + 回合内切换行 → 单元列表（按真实发生顺序交错）。
 *
 * 走查单 pass：text 块直接成正文单元；过程块遇到「段首成员」时 emit 其所属段（段成员
 * 连续、段首即入列位置，后续成员跳过）；切换行按序锚（switchAfter，规则 4c 附着时点的
 * assistant 数）插在首个「所属 assistant 序号 ≥ 锚」的块之前（晚于全部块的殿后）。锚不
 * 比较时间戳：pi assistant 消息体 timestamp 是会话级常量、与 entry/帧时钟不同源，回放侧
 * 跨钟比较会错位——实时与回放按同一数组序推导同一锚。切换行是元信息分隔行族，折叠态
 * 不丢失：先按展开形态产出完整时序列，折叠态只把正文收敛到末位一条、切换行保持原位。
 */
/**
 * 锚时点已到的切换行落位：从 noticeIndex 起，把插入锚 ≤ 块锚（assistantIdx）的行依序推入
 * units，返回推进后的下标（行已尽或锚晚于当前块即停——行按到达序保持原位）。
 */
function drainDueSwitchNotices(
  units: TraceUnit[],
  switchNotices: Message[],
  noticeIndex: number,
  assistantIdx: number,
  switchAfter: Record<string, number> | undefined,
): number {
  let i = noticeIndex
  for (;;) {
    const notice = switchNotices[i]
    if (notice === undefined) break
    const anchor = switchAfter?.[notice.id] ?? Number.MAX_SAFE_INTEGER
    if (anchor > assistantIdx) break
    units.push({ kind: 'notice', message: notice })
    i += 1
  }
  return i
}

/** 剩余切换行全部落位（块的殿后——晚于全部块的切换行在 trace 区末尾依序出现）。 */
function drainRemainingSwitchNotices(units: TraceUnit[], switchNotices: Message[], noticeIndex: number): void {
  for (const notice of switchNotices.slice(noticeIndex)) {
    units.push({ kind: 'notice', message: notice })
  }
}

/**
 * 折叠态收敛（chat-turn-fold-redesign）：正文收敛到末位一条，中间正文与聚合块不渲染；
 * 切换单元保持原位不随折叠丢失（分隔行族恒显语义）。
 */
function foldToLastText(units: TraceUnit[]): TraceUnit[] {
  let lastTextIndex = -1
  for (let i = units.length - 1; i >= 0; i--) {
    const unit = units[i]
    if (unit?.kind === 'text') {
      lastTextIndex = i
      break
    }
  }
  return units.filter((unit, i) => unit.kind !== 'text' || i === lastTextIndex)
}

/**
 * [H6/F16 巨轮前缀复用] 拍平的前缀复用包装（frontend-incremental-impl Stage 3）。
 *
 * 巨型单轮（实测 297 assistant 同 turn）流式期间每个 delta 帧都对全部 assistant 重建
 * FlatBlock 包装（约 700 个/帧）——展开本体已被 core expandSegmentMemo 按消息引用缓存，
 * 未复用的只有包装层。本工厂按 assistant 引用序列做前缀比对：前缀 assistant 引用全等
 * ⇒ 其块集 / status / flatIndex 布局逐字段不变 ⇒ 前缀 FlatBlock 引用 100% 复用，仅重算
 * 变化尾部并拼接（引用恒等范式，frontend-incremental design 槽位 2/3）。尾部单 assistant
 * 的展开仍走 core flattenTurnBlocks（expandSegmentMemo 命中，不重复配对）。
 *
 * 正确性锚：ADR-0039 不可变替换——assistant 内容任何变化必产生新 Message 引用，引用同
 * ⇒ 内容同；flatIndex 是前缀块数的确定函数，前缀不变则前缀 flatIndex 不变。
 * 输入序列与上次全等时整表复用上次产物（含数组壳），下游 segments 增量切段全短路。
 *
 * 工厂形态（每调用者独占闭包状态，非模块级可变量）：Turn 每实例一份（useTurnTrace 内），
 * 单测直接消费引用恒等契约（297 assistant 末条变化前缀块引用全等）。
 */
export interface PrefixReusingTurnFlatten {
  /** 拍平（带前缀复用）；输入与上次引用序列全等时返回上次数组本身。 */
  flatten(assistants: readonly Message[]): FlatBlock[]
}

export function createPrefixReusingTurnFlatten(): PrefixReusingTurnFlatten {
  let prevAssistants: readonly Message[] = []
  let prevGroups: FlatBlock[][] = []
  let prevOut: FlatBlock[] = []
  return {
    flatten(assistants) {
      const maxCommon = Math.min(prevAssistants.length, assistants.length)
      let k = 0
      while (k < maxCommon && prevAssistants[k] === assistants[k]) k += 1
      // 输入与上次引用序列全等：整表复用（数组壳 + 全部块引用）
      if (k === assistants.length && k === prevAssistants.length) return prevOut
      // 前缀组原样复用；k.. 为重算尾段（组内 FlatBlock 对象新建，与全量重算逐字段等价）
      const groups: FlatBlock[][] = prevGroups.slice(0, k)
      let offset = 0
      for (const g of groups) offset += g.length
      for (let i = k; i < assistants.length; i += 1) {
        const msg = assistants[i]
        if (msg === undefined) break
        const local = flattenTurnBlocks([msg])
        const group = local.map((fb) => ({ ...fb, flatIndex: offset + fb.flatIndex }))
        groups.push(group)
        offset += group.length
      }
      prevAssistants = assistants
      prevGroups = groups
      const out: FlatBlock[] = []
      for (const g of groups) {
        for (const fb of g) out.push(fb)
      }
      prevOut = out
      return out
    },
  }
}

function buildTraceUnits(
  blocks: FlatBlock[],
  segs: ProcessSegment[],
  folded: boolean,
  switchNotices: Message[],
  assistantIndex: Map<string, number>,
  switchAfter: Record<string, number> | undefined,
): TraceUnit[] {
  const segmentHead = new Map<number, ProcessSegment>()
  for (const seg of segs) segmentHead.set(seg.members[0].flatIndex, seg)
  const units: TraceUnit[] = []
  let noticeIndex = 0
  for (const fb of blocks) {
    noticeIndex = drainDueSwitchNotices(
      units,
      switchNotices,
      noticeIndex,
      assistantIndex.get(fb.assistantId) ?? Number.MAX_SAFE_INTEGER,
      switchAfter,
    )
    if (fb.block.kind === 'text') {
      // 正文原生展示（D2）：展开态每条正文都直接渲染
      units.push({ kind: 'text', block: fb })
      continue
    }
    const seg = segmentHead.get(fb.flatIndex)
    if (seg && !folded) units.push({ kind: 'aggregate', segment: seg })
  }
  drainRemainingSwitchNotices(units, switchNotices, noticeIndex)
  return folded ? foldToLastText(units) : units
}

/**
 * trace 区渲染单元派生。
 *
 * @param turn 当前 MessageTurn getter（props.turn；computed 内经 getter 读，保持响应式追踪）
 * @param isWorkingTurn 工作 turn 判定 getter（Turn.vue isWorkingTurn：sessionActive ∧
 *   (isLastTurn ∨ turn.isStreaming)，[chat-flow-consistency D2] 放宽后双工作态并存）
 * @param turnStreaming 回合级流式 getter（Turn.vue isStreaming）：正文入场判据的「真实到达」
 *   信号（钉挂集合只含 isStreaming 回合，流式回合不卸载、挂载即首插；不流式挂载 = 重挂/
 *   历史，无入场——D10 一次性语义，见 TextUnitProps.entrance 注释）
 * @param turnExpanded 回合展开态 getter（deps.isExpanded(turnStableId(turn))，store 派生）：
 *   仅作用于非工作态折叠/展开切换，工作态不受其影响
 */
export function useTurnTrace(
  turn: () => MessageTurn,
  isWorkingTurn: () => boolean,
  turnStreaming: () => boolean,
  turnExpanded: () => boolean,
) {
  /**
   * trace 拍平 + 切段（chat-flow-process-aggregate U1 契约）。
   * - flatBlocks：turn 内所有 assistant 块按真实时序拍平为一维（跨 assistant 连续 flatIndex）。
   * - segments：按 text 边界切段（core 增量派生单点；复用上次 blocks/segments，尾部追加只重切
   *   开放尾段，非尾更新只重切所在段，text 内容变化全部复用——AX1）。段 id 结构定位
   *   seg:<段首 flatIndex>，流式生长稳定。
   */
  const flatBlocks = computed<FlatBlock[]>(() => {
    // [H6/F16] 每 Turn 实例独占前缀复用（工厂闭包状态，非模块级）：巨轮流式期间前缀
    // assistant 引用全等即复用前缀 FlatBlock 引用，仅尾部重算拼接（见工厂注释）。
    return prefixFlatten.flatten(turn().assistants)
  })
  // 每个 Turn 实例独占缓存；只持上次输入与输出，不引入定时器或时间阈值。
  let previous: ProcessSegmentDerivation | undefined
  const segments = computed<ProcessSegment[]>(() => {
    previous = deriveProcessSegmentsIncremental(flatBlocks.value, previous)
    return previous.segments
  })

  // [H6/F16] 拍平前缀复用器（本 Turn 实例独占，只持上次输入与输出）
  const prefixFlatten = createPrefixReusingTurnFlatten()

  /** 回合内模型切换行（规则 4c 归 notices，G9）：按到达序参与 trace 交错；bash 等其余
   *  notice 不入 trace 区（bash 维持回合末尾渲染）。 */
  const switchNotices = computed<Message[]>(() => turn().notices?.filter((m) => m.modelSwitch !== undefined) ?? [])

  /** assistantId → 回合内序号（切换行插入锚的比较基准，见 buildTraceUnits）。 */
  const assistantIndex = computed<Map<string, number>>(() => {
    const index = new Map<string, number>()
    let i = 0
    for (const a of turn().assistants) index.set(a.id, i++)
    return index
  })

  /**
   * trace 区单元列表（三态矩阵，chat-turn-fold-redesign §1）：
   * - 工作态（isWorkingTurn）：全部正文 + 全部聚合块（聚合块三态由组件按 turnWorking +
   *   followedByText 自判——段后无 text 的开放段双窗进行中，已封闭段摘要行），不受折叠开关影响。
   * - 非工作态折叠（默认，!isWorkingTurn ∧ !turnExpanded）：仅末位一条正文；中间全部正文
   *   与全部聚合块不渲染（用户裁决「折叠只展示最后一段 text」）；切换行保持原位恒显；
   *   纯工具无正文 turn 的 trace 区只剩切换行。
   * - 非工作态展开（!isWorkingTurn ∧ turnExpanded）：全部正文 + 全部聚合块摘要行 + 末位
   *   正文（真实时序交错）；聚合块内部平铺由组件本地展开态控制（D6 不落 store）。
   * 三态共同：模型切换行按序锚插入正文/聚合块之间（G9——回合进行中切换的行在该回合
   * trace 区内、新模型内容之前）。
   */
  const traceUnits = computed<TraceUnit[]>(() => {
    const folded = !isWorkingTurn() && !turnExpanded()
    return buildTraceUnits(flatBlocks.value, segments.value, folded, switchNotices.value, assistantIndex.value, turn().switchAfter)
  })

  /**
   * [actions-anchor] hover actions 锚单元 = trace 末单元且是 text 型：正文后面跟了任何块
   * （聚合块）就不得有占位行（流式「正文→聚合块」场景占位行夹在正文与聚合块之间会把块间距
   * 撑出空洞，2026-10-17 用户裁决）。操作栏（TurnSummary）经 #turn-actions 插槽只挂在该正文
   * 单元上：悬停区收窄到 text 块本身，悬浮位随块定位。turn 以聚合块结尾（无末尾正文）或无
   * text 块时操作栏无挂载点、不渲染——复制/fork/handoff 服务于正文回复，无正文可悬停属预期
   * 形态。折叠态唯一单元是末位正文 → 锚恒在；展开态按真实时序交错，以聚合块结尾时无锚
   * （与工作态同构，不改锚判定——见 chat-turn-fold-redesign §3.1）。
   */
  const actionsAnchorFlatIndex = computed<number | null>(() => {
    const units = traceUnits.value
    const last = units.length > 0 ? units[units.length - 1] : undefined
    if (!last || last.kind !== 'text') return null
    return last.block.flatIndex
  })

  /** 锚单元判定（模板插槽 v-if 与 v-memo deps 共用单点）；聚合单元永不命中。 */
  function isActionsAnchor(unit: TraceUnit): boolean {
    return unit.kind === 'text' && unit.block.flatIndex === actionsAnchorFlatIndex.value
  }

  /**
   * 渲染单元 key：正文单元 = flatIndex（数字）；聚合单元 = 段 id（`seg:<n>` 字符串）；
   * 切换单元 = 消息 id（uuid 字符串，消息身份不可变——M5 stable-key 同源）。
   * 三型键空间互不相交（数字 / seg: 前缀 / uuid），同层 v-for 键不撞。
   * 段 id 结构定位（派生源只有段首位置）：流式成员追加 / 新段出现都不改变既有段 id——
   * 键抖 = remount = 组件本地展开态丢 + 滚动锚点跳（AX1 / 旧 PR-6 同因）。
   */
  function unitKey(unit: TraceUnit): string | number {
    if (unit.kind === 'aggregate') return unit.segment.id
    if (unit.kind === 'notice') return unit.message.id
    return unit.block.flatIndex
  }

  /**
   * v-memo deps（按单元类型二选一，见模板注释）。
   * 聚合单元键 = [members.length, 逐成员 block.ref（map 展开）, counts 三类步数 / 思考数 /
   * 总耗时 / 失败数 / 重试数, followedByText, turnWorking]：段内成员 ref 即「身份+内容」（D-1 不可变
   * 替换语义，引用同 ⇒ 内容同；成员中途改状态是常态，逐成员展开入键即全段内容指纹，不假设
   * 「只有末成员会变」——0c81f904c 教训）；length 覆盖成员增减；counts 各字段覆盖摘要行 /
   * 聚合条 / 组头的计数显示（ProcessSegmentCounts 契约：三处计数唯一口径，字段值是原始类型，
   * 逐项入键——段对象与 counts 对象在受影响段重切时重建，引用入键 memo 永远失效）；followedByText
   * 覆盖段完成翻转（双窗 → 摘要行的三态切换）；turnWorking 覆盖回合落成瞬间全部开放段同时
   * 转摘要的渲染批次（RL2 边沿）。组级信号（durationMs / failedCount / hasRunning）由成员
   * ref 指纹覆盖（派生自成员，成员不变即不变）；units 平铺序由 members 覆盖（同源派生）。
   * 正文单元键 = [块 ref, assistant 状态, assistant error, timestamp, textFinalized, 锚标记]：
   * text 的 ref 是 normalizeContent 字符串（按值比较），error/timestamp/textFinalized 来自
   * assistantById 查表（streaming 灰 → 定稿翻白 / error 追加行的驱动源）；锚标记覆盖操作栏
   * 插槽挂载点切换——流式追加使锚在正文块间移动时旧块摘插槽、新块挂插槽，漏了它被缓存的
   * vnode 不重渲染。刻意不含 TextRow 本地状态（无）与聚合块本地展开 ref（组件实例经 :key
   * 保活，v-memo 不 gate 子组件内部更新）。sessionId 不入键：跨 session 时 renderKey 不同
   * → Turn 实例整体重建，不存在同实例跨 session 复用。deps 在父组件渲染作用域求值
   * （assistantById 为 computed，此处取 .value）。
   */
  function unitMemoDeps(unit: TraceUnit): unknown[] {
    if (unit.kind === 'aggregate') {
      const seg = unit.segment
      return [
        seg.members.length,
        ...seg.members.map((m) => m.block.ref),
        seg.counts.categoryCounts.explore,
        seg.counts.categoryCounts.edit,
        seg.counts.categoryCounts.exec,
        seg.counts.thinkingCount,
        seg.counts.totalDurationMs,
        seg.counts.failedCount,
        seg.counts.retryCount,
        seg.followedByText,
        isWorkingTurn(),
      ]
    }
    if (unit.kind === 'notice') {
      // 消息身份 = 引用（ADR-0039 不可变替换）：切换行落定后不再变更，单引用入键即全量指纹
      return [unit.message]
    }
    const assistant = assistantById.value.get(unit.block.assistantId)
    return [
      unit.block.block.ref,
      unit.block.assistantStatus,
      assistant?.error,
      assistant?.timestamp,
      assistant?.textFinalized,
      isActionsAnchor(unit),
    ]
  }

  /**
   * TextRow props（正文单元直渲染）：从 FlatBlock 解出 content + 所属 assistant 的
   * streaming/error/timestamp。streaming 按「该消息文本是否仍在写」逐消息派生，不直接跟
   * assistantStatus——pi 回合 =「assistant 消息 → 工具 → assistant 消息 → …」循环，mid-turn
   * 气泡的 status 要到回合级 message.complete 才收尾，直接跟 status 会让长工具回合中已写完
   * 的正文一直处于 streaming 灰（chat-flow-text-color D1，事实源 = core message_end 写入的
   * textFinalized 确定性事件边沿）。
   * entrance = 回合流式 ∧ 文本未定稿（D10 入场一次性判据的「真实到达」信号，TextRow setup
   * 期捕获一次；判据细节见 TextUnitProps.entrance 注释）。
   */
  function textUnitProps(block: FlatBlock): TextUnitProps {
    const assistant = assistantById.value.get(block.assistantId)
    const textLive = block.assistantStatus === 'streaming' && !assistant?.textFinalized
    return {
      content: block.block.ref as string,
      streaming: textLive,
      entrance: turnStreaming() && !assistant?.textFinalized,
      // [auto-retry-aggregate] 已被 pi 省略的中间失败（retryOmitted）：error 由过程卡
      // retry 行承载，即便该消息留有 partial 正文，正文块也不以 error 形态红显。
      status: assistant?.retryOmitted ? 'complete' : block.assistantStatus,
      error: assistant?.retryOmitted ? undefined : assistant?.error,
      messageTimestamp: assistant?.timestamp,
    }
  }

  /** assistantId → Message 映射（取 error/timestamp/textFinalized 透传给 TextRow）。 */
  const assistantById = computed(() => {
    const m = new Map<string, Message>()
    for (const a of turn().assistants) m.set(a.id, a)
    return m
  })

  /**
   * streaming-tail 光标显隐的末单元判定：isStreaming && 末单元不是「进行中的工具活动」。
   * 末单元是聚合块时看段内末成员——kind 为 tool/agentgraph 且 ref.status === 'running' →
   * 隐藏（聚合窗自带进行中信号，避免光标与聚合条流光并存）；其余（含末单元是正文 / 无单元
   * 的防御性兜底 ES1）→ 显示。
   */
  function lastUnitIsRunningTool(): boolean {
    const units = traceUnits.value
    const last = units.length > 0 ? units[units.length - 1] : undefined
    if (!last || last.kind !== 'aggregate') return false
    const members = last.segment.members
    const lastMember = members.length > 0 ? members[members.length - 1] : undefined
    if (!lastMember) return false
    if (lastMember.block.kind === 'tool' || lastMember.block.kind === 'agentgraph') {
      return (lastMember.block.ref as ToolCall).status === 'running'
    }
    return false
  }

  return {
    traceUnits,
    isActionsAnchor,
    unitKey,
    unitMemoDeps,
    textUnitProps,
    lastUnitIsRunningTool,
  }
}
