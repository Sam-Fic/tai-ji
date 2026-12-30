/**
 * streaming trace 拍平与过程段切段纯逻辑（chat 域 SSOT）。
 *
 * 数据模型：一个 turn 内可能有多条 assistant 消息（subagent 接力 / 多轮补写），
 * 每条 assistant 内部又含 thinking / toolCall / text 有序块（见 message-turns.expandAssistantBlocks）。
 * 渲染 trace 时先把「跨 assistant 的所有块」拍平成一维时序（flattenTurnBlocks → FlatBlock），
 * 再按 text 边界切段成聚合块段（splitProcessSegments → ProcessSegment）。
 *
 * 组成：
 * - flattenTurnBlocks：拍平一维（flatIndex 全 turn 全局递增），streaming 期间经 per-assistant
 *   展开段 memo 消除重复计算。
 * - run 分组判定原语：RUN_GROUP_TOOLS 类型表 + runBaseOf / memberDurationMs——段内组分组的
 *   唯一判定源，splitProcessSegments 复用，不另设第二判定源。
 * - splitProcessSegments（过程段切段，chat-flow-process-aggregate U1）：回合内拍平块序列按
 *   text 边界切成聚合块段（类型族与契约条文在 ./process-segment，本文件只放实现）。
 * - deriveProcessSegmentsIncremental：复用上次 blocks/segments 的增量切段；尾部追加只重切
 *   开放尾段，非尾更新只重切所在段，text 内容变化复用全部段，结构漂移回退全量。
 *
 * 归属：chat 域纯函数（零 Vue/renderer 依赖），对齐 w1-w6 chat 域绞杀模式（core SSOT）。
 * ui 包经 @taiji/core/domain/chat 子路径 import。
 */
import type { Message, ThinkingBlock, ToolCall } from '@taiji/shared'
import { expandAssistantBlocks, type OrderedBlock } from './message-turns'
import type { ProcessSegment, ProcessSegmentUnit, ProcessToolGroup } from './process-segment'

/**
 * 拍平后的渲染块单元。
 * - assistantId：所属 assistant 的 Message.id
 * - assistantStatus：所属 assistant 的 Message.status（MessageStatus，'streaming'|'complete'|'error'）
 * - block：原始有序块（复用 OrderedBlock，kind:'thinking'|'tool'|'text'|'agentgraph'|'retry'；
 *   retry = 已被 pi 恢复机制省略的中间失败块，auto-retry-aggregate 方案 A）
 * - flatIndex：全 turn 内一维时序下标（从 0 全局递增，跨 assistant 连续）
 */
export interface FlatBlock {
  assistantId: string
  assistantStatus: Message['status']
  block: OrderedBlock
  flatIndex: number
}

/**
 * 把多条 assistant Message 的内部块按 contentBlocks 真实时序解出后拍平为一维。
 *
 * 按 assistants 数组顺序遍历，对每个 assistant 调 expandAssistantBlocks(msg)（from './message-turns'），
 * 把返回的 OrderedBlock[] 拼接，每个 block 包装成 FlatBlock，flatIndex 从 0 全局递增（跨 assistant 连续）。
 * 空数组 → 返回 []。纯函数无副作用（不修改入参）。
 */
/**
 * per-assistant 展开段 memo（streaming 性能优化，范式同 TurnRail.vue railMemo）。
 *
 * 背景：ui 侧 flatBlocks computed（Turn.vue）在 streaming 期间每 delta 拍重跑，本函数对
 * turn 内全部 assistant（含已完成的历史 assistant，实测单 turn 61 个）反复重跑
 * expandAssistantBlocks 的 contentBlocks 遍历 + thinking/toolCalls find 配对。
 * WeakMap 按 msg 引用缓存是正确的：ADR-0039 不可变替换——消息体任何内容变化（content/
 * status/thinking/toolCalls/contentBlocks）必产生新 Message 引用（填充点全部「新数组 +
 * { ...m }」形态），引用同 ⇒ 内容同 ⇒ 展开段值恒等（OrderedBlock.ref 透传 thinking/
 * toolCalls 数组元素，引用同 ⇒ 数组同 ⇒ 元素同）；内容变化必然 miss 后重算。
 * msg 对象被 GC 后 WeakMap 条目自动回收，无泄漏。
 * 缓存 OrderedBlock[]（展开段）而非 FlatBlock[]：flatIndex 是拼接时才可知的全局下标，
 * 缓存包装层需 mutate 写回或逐帧浅拷贝；包装成本远低于展开+配对，留在外层每帧新建
 * （与缓存前逐字节一致）。模块级：纯函数的值语义不变，缓存只消除重复计算。
 */
// @data-owner #58 —— chat 对话流渲染派生 memo ④（turn 展开段：assistant 消息引用 →
// OrderedBlock[]，纯派生可随时丢弃重建、无独立生命周期；WeakMap 条目随引用 GC 自动回收）
const expandSegmentMemo = new WeakMap<Message, OrderedBlock[]>()

export function flattenTurnBlocks(assistants: Message[]): FlatBlock[] {
  const result: FlatBlock[] = []
  let flatIndex = 0
  for (const msg of assistants) {
    let blocks = expandSegmentMemo.get(msg)
    if (blocks === undefined) {
      blocks = expandAssistantBlocks(msg)
      expandSegmentMemo.set(msg, blocks)
    }
    for (const block of blocks) {
      result.push({
        assistantId: msg.id,
        assistantStatus: msg.status,
        block,
        flatIndex,
      })
      flatIndex += 1
    }
  }
  return result
}

/**
 * tool/agentgraph 块是否为失败块（status==='error'）。
 *
 * 注意拼写陷阱：ToolCall 完成态是 'completed'（过去式），Message 完成态是 'complete'（无 d），
 * 两者不一致；failed 判定统一用 ToolCall 的 status==='error'（非 'failed'，ToolCallStatus 无 'failed'）。
 * 铁证：message-turns.ts hasFailedTool 用 t.status === 'error'；shared/message.ts error 字段注释
 * 「与 status:'error' 同源」。
 */
function isFailedProcessBlock(block: OrderedBlock): boolean {
  return (
    (block.kind === 'tool' || block.kind === 'agentgraph') &&
    (block.ref as ToolCall).status === 'error'
  )
}

/* ══ run 类型分组（demo specs/chat/history-load-and-run-grouping.md §3，real 侧落地）══
 * 长 run 折叠的判定源只有工具行的 toolName 一个字段，不解析参数内容：组名依赖对 agent 行为的
 * 语义解读，场景一变解读就会错；纯类型映射的错判在结构上不可能——漏登记工具的安全降级是
 * 「多显示一行」，不是「归错组」。
 */

/** 组类型：探索 / 改动 / 执行命令（中文名在 ui locale panel.message.runGroup*） */
export type RunGroupBase = 'explore' | 'edit' | 'exec'

/**
 * 类型判定表（唯一维护点）：名单与 pi 内置工具注册表对齐（shared BUILTIN_TOOLS 的 7 个内置工具
 * 全覆盖，pi 0.84.1 实装锚点见该常量注释）。
 *
 * 与 demo 表的差异是工具名对齐而非分类差异：demo 写 `glob` / `multiedit`，pi 注册表里对应的是
 * `find`（无 glob）、也没有 multiedit——照抄 demo 名单会让 find 这类高频只读工具掉进「原样」档。
 * 名单外的工具（子智能体 / workflow / MCP / 扩展工具）一律原样成行：归错组比归成自定义更糟
 * ——把一次子智能体派发画成「探索」是谎报。
 */
export const RUN_GROUP_TOOLS: Record<RunGroupBase, readonly string[]> = {
  explore: ['read', 'grep', 'find', 'ls'],
  edit: ['edit', 'write'],
  exec: ['bash'],
}

/** toolName → 组类型反查表（模块级构建一次，取代逐块线性查表） */
const TOOL_RUN_BASE: Map<string, RunGroupBase> = new Map(
  (Object.keys(RUN_GROUP_TOOLS) as RunGroupBase[]).flatMap((base) =>
    RUN_GROUP_TOOLS[base].map((name): [string, RunGroupBase] => [name, base]),
  ),
)

/** 组员候选判定（分组扫描 / 段首回查共用）：工具块且 toolName 在类型表内，两者都命中才给类型。 */
function runBaseOf(fb: FlatBlock): RunGroupBase | null {
  if (fb.block.kind !== 'tool') return null
  return TOOL_RUN_BASE.get((fb.block.ref as ToolCall).toolName) ?? null
}

/** 单成员耗时：endTime 缺失（end_not_received 等）按 0 计，负值钳 0。 */
function memberDurationMs(fb: FlatBlock): number {
  const tool = fb.block.ref as ToolCall
  if (typeof tool.startTime !== 'number' || typeof tool.endTime !== 'number') return 0
  return Math.max(0, tool.endTime - tool.startTime)
}

/* ══ 过程段切段（chat-flow-process-aggregate U1，设计 D8 / AX1 / AX4 / AX5 / AX7）══
 * 回合内拍平块序列按「两条正文块之间」切段，每段过程块（thinking / tool / agentgraph）收成一个
 * 聚合块（ProcessSegment）。类型族与契约条文在 ./process-segment（切段契约与切段实现双线并行
 * 的唯一对齐点），本文件只放实现。
 */

/** 思考步骤耗时：ThinkingBlock 的 startTime/endTime 均可选，任一缺失按 0、负值钳 0——
 *  与 memberDurationMs（工具步骤）同一条时间口径（ProcessSegmentCounts.totalDurationMs 契约），
 *  不另立第二套。 */
function thinkingDurationMs(block: OrderedBlock): number {
  const th = block.ref as ThinkingBlock
  if (typeof th.startTime !== 'number' || typeof th.endTime !== 'number') return 0
  return Math.max(0, th.endTime - th.startTime)
}

/**
 * 按 text 边界把拍平块序列切成过程段（切段纯函数，聚合块组件的唯一数据源）。
 *
 * 输入：flattenTurnBlocks 的输出序列（拍平一维序，flatIndex 升序）。切段只看拍平一维序，
 * assistant 边界不是段边界——跨 assistant 相邻的过程块同段。
 *
 * 边界条款（与 ProcessSegment 契约一致）：
 * - text 块恒为段边界，永不入段（正文原生展示、不并入计数摘要，AX5）；段成员数 ≥ 1，空段不存在。
 * - 序列首端第一个 text 之前的过程块自成一段（起始边界 = 序列开始）；序列末端最后一条 text
 *   之后的过程块同属一段（结束边界 = 序列结束）——pi 回合先调工具后写正文、以工具收尾都是
 *   常见形态，两种边界都不产生无主过程块。
 * - 相邻 text 之间无过程块时不产生段；空输入或纯 text 序列 → []。
 *
 * 段内组分组：复用 RUN_GROUP_TOOLS 类型表口径（runBaseOf 同一判定源，不重新发明）；连续同
 * base 工具成组，被思考行 / 独立行打断即重新开组，单成员组照出。类型表外
 * 工具与 agentgraph 块不入组、原样成行（member 单元）——纯类型映射的漏登记，安全降级是
 * 「多显示一行」而不是「归错组」（U1 checkpoint 3）。
 *
 * 计数口径（AX7）：分类步数 / 思考数 / 总耗时（含思考，设计 §6）/ failedCount（段内已完成
 * 失败块数，RL4）段级一次算好（口径条文见 ProcessSegmentCounts），渲染层零解析。
 *
 * 三态判定输入（RL2）：本函数只吃块序列，输出 followedByText 结构信号——true = 段已被后继
 * text 封闭（完成态）；false = 序列末端开放段，完成与否由调用方（ui）合成「回合落下」信号
 * （回合工作态 isWorkingTurn 翻 false，回合内全部未完成段同时完成）后判定。回合工作态是块
 * 序列之外的调用方状态，纯函数不感知回合生死。
 *
 * 段 id（AX1）：`seg:<段首块 flatIndex>`（十进制），派生源只有段首位置——流式段生长（成员
 * 追加）不改段首位置、新段只出现在序列尾部，既有段 id 流式全程不变、新段出现才产生新 id；
 * 禁止派生自消息 id / 成员集合 / 组内序号（条文见 ProcessSegment.id）。纯函数无副作用，
 * O(n) 单 pass。
 */
export function splitProcessSegments(blocks: FlatBlock[]): ProcessSegment[] {
  const segments: ProcessSegment[] = []
  // 开放段累积态：text 边界或序列末尾统一收拢（flush），单 pass O(n) 不回扫。
  let members: FlatBlock[] = []
  let units: ProcessSegmentUnit[] = []
  let groups: ProcessToolGroup[] = []
  let groupBase: RunGroupBase | null = null
  let groupMembers: FlatBlock[] = []
  const categoryCounts: Record<RunGroupBase, number> = { explore: 0, edit: 0, exec: 0 }
  let thinkingCount = 0
  let totalDurationMs = 0
  let failedCount = 0
  let retryCount = 0

  // 收拢当前开放工具组：组级三条口径（durationMs / failedCount / hasRunning）与段级口径
  // 同 pass 算好——组资格判定复用 runBaseOf（RUN_GROUP_TOOLS 类型表），不另设第二判定源。
  const flushGroup = (): void => {
    if (groupBase === null) return
    let durationMs = 0
    let groupFailed = 0
    let hasRunning = false
    for (const m of groupMembers) {
      durationMs += memberDurationMs(m)
      const status = (m.block.ref as ToolCall).status
      if (status === 'error') groupFailed += 1
      if (status === 'running') hasRunning = true
    }
    const group: ProcessToolGroup = {
      base: groupBase,
      members: groupMembers,
      durationMs,
      failedCount: groupFailed,
      hasRunning,
    }
    groups.push(group)
    units.push({ kind: 'group', group })
    groupBase = null
    groupMembers = []
  }

  // 收拢当前开放段并复位累积态：段 id 只在收拢时按段首位置派生（流式成员追加不触发射段，
  // 这是 id 稳定性的构造性来源）。
  const flushSegment = (followedByText: boolean): void => {
    if (members.length === 0) return
    segments.push({
      id: `seg:${members[0].flatIndex}`,
      members,
      groups,
      units,
      counts: {
        categoryCounts: { ...categoryCounts },
        thinkingCount,
        totalDurationMs,
        failedCount,
        retryCount,
      },
      followedByText,
    })
    members = []
    units = []
    groups = []
    categoryCounts.explore = 0
    categoryCounts.edit = 0
    categoryCounts.exec = 0
    thinkingCount = 0
    totalDurationMs = 0
    failedCount = 0
    retryCount = 0
  }

  for (const fb of blocks) {
    if (fb.block.kind === 'text') {
      // text 恒为段边界：封闭当前开放段（无开放段则无段产生），text 自身不入段。
      flushGroup()
      flushSegment(true)
      continue
    }
    members.push(fb)
    if (fb.block.kind === 'retry') {
      // [auto-retry-aggregate 方案 A] retry 块并入过程段成员（不切段）：与 thinking 同为
      // 独立成行的 member 单元（不入工具组——retry 打断工具组连续性，组资格只看工具类型）；
      // retryCount 计入段级口径，不计 failedCount / 分类步数 / 耗时（见 ProcessSegmentCounts.retryCount
      // 契约——已省略的恢复尝试，不是失败终态）。
      flushGroup()
      retryCount += 1
      units.push({ kind: 'member', block: fb })
      continue
    }
    if (fb.block.kind === 'thinking') {
      thinkingCount += 1
      totalDurationMs += thinkingDurationMs(fb.block)
      flushGroup()
      units.push({ kind: 'member', block: fb })
      continue
    }
    // tool / agentgraph：段级口径计入（agentgraph 是段正式成员——计耗时与失败数，只是免取名）
    totalDurationMs += memberDurationMs(fb)
    if (isFailedProcessBlock(fb.block)) failedCount += 1
    const base = runBaseOf(fb)
    if (base === null) {
      // 类型表外工具与 agentgraph：不入组、原样成行（安全降级）
      flushGroup()
      units.push({ kind: 'member', block: fb })
      continue
    }
    if (groupBase !== null && groupBase !== base) flushGroup()
    if (groupBase === null) groupBase = base
    groupMembers.push(fb)
    categoryCounts[base] += 1
  }
  flushGroup()
  flushSegment(false)
  return segments
}

/** 增量切段缓存：同时持上次输入与输出，调用方负责按回合隔离。 */
export interface ProcessSegmentDerivation {
  blocks: FlatBlock[]
  segments: ProcessSegment[]
}

/** 派生重切区间：[start, end) 块范围 + 对应旧段序列的 [firstSegment, firstSegment+count)。 */
interface DerivationRange { start: number; end: number; firstSegment: number; count: number }

/** 段归属查找表：块 flatIndex → 段序号；assistantId → 其名下段序号集合。 */
interface SegmentLookup {
  segmentAt: Map<number, number>
  segmentsByAssistant: Map<string, Set<number>>
}

function buildSegmentLookup(oldSegments: ProcessSegment[]): SegmentLookup {
  const segmentAt = new Map<number, number>()
  const segmentsByAssistant = new Map<string, Set<number>>()
  oldSegments.forEach((seg, segIndex) => {
    for (const member of seg.members) {
      segmentAt.set(member.flatIndex, segIndex)
      const indexes = segmentsByAssistant.get(member.assistantId) ?? new Set<number>()
      indexes.add(segIndex)
      segmentsByAssistant.set(member.assistantId, indexes)
    }
  })
  return { segmentAt, segmentsByAssistant }
}

/** 结构漂移预检：块数收缩或 flatIndex 不连续 → 增量派生不适用。 */
function hasStructuralDrift(blocks: FlatBlock[], oldBlocks: FlatBlock[]): boolean {
  if (blocks.length < oldBlocks.length) return true
  for (let i = 0; i < blocks.length; i += 1) {
    if (blocks[i].flatIndex !== i) return true
  }
  return false
}

/**
 * 逐块对比新旧前缀，收集需要重切的段序号；返回 null = 前缀漂移
 * （成员换 assistant / 换种类 / 替换块查不到归属段），调用方回退全量。
 */
function collectDirtySegments(
  blocks: FlatBlock[],
  oldBlocks: FlatBlock[],
  lookup: SegmentLookup,
): Set<number> | null {
  const dirty = new Set<number>()
  for (let i = 0; i < oldBlocks.length; i += 1) {
    const before = oldBlocks[i]
    const next = blocks[i]
    if (before.assistantId !== next.assistantId) return null
    if (before.block.kind !== next.block.kind) return null
    if (before.assistantStatus !== next.assistantStatus) {
      // 状态属于 assistant，同一 assistant 跨 text 的多个段必须一起更新；映射只建一次，
      // 避免每个块都全量扫描段成员。
      for (const segIndex of lookup.segmentsByAssistant.get(next.assistantId) ?? []) dirty.add(segIndex)
    }
    // text 只作边界，其内容不参与段派生；其余块按 ref 身份检测不可变替换。
    if (next.block.kind !== 'text' && before.block.ref !== next.block.ref) {
      const segIndex = lookup.segmentAt.get(i)
      if (segIndex === undefined) return null
      dirty.add(segIndex)
    }
  }
  return dirty
}

/**
 * dirty 段合并为连续重切区间（相邻段区间首尾相接时合一）。开放尾段会吸收追加成员
 * （也可能被新 text 封闭），必须从段首重切；追加后缀始终纳入派生：与 dirty 开放尾段
 * 相邻时合并重切，否则独立成段。
 */
function planDerivationRanges(
  oldSegments: ProcessSegment[],
  dirty: Set<number>,
  oldCount: number,
  newCount: number,
): DerivationRange[] {
  const ranges: DerivationRange[] = []
  const appendRange = (range: DerivationRange): void => {
    const last = ranges[ranges.length - 1]
    if (last !== undefined && last.firstSegment + last.count === range.firstSegment && last.end === range.start) {
      last.end = range.end
      last.count += range.count
    } else {
      ranges.push(range)
    }
  }
  if (newCount > oldCount && oldSegments.length > 0 && !oldSegments[oldSegments.length - 1].followedByText) {
    dirty.add(oldSegments.length - 1)
  }
  const ordered = [...dirty].sort((a, b) => a - b)
  for (const segIndex of ordered) {
    const seg = oldSegments[segIndex]
    appendRange({
      start: seg.members[0].flatIndex,
      end: seg.members[seg.members.length - 1].flatIndex + 1,
      firstSegment: segIndex,
      count: 1,
    })
  }
  if (newCount > oldCount) {
    appendRange({ start: oldCount, end: newCount, firstSegment: oldSegments.length, count: 0 })
  }
  return ranges
}

/**
 * 执行重切区间：逐区间从段首重切并 splice 回结果；返回 null = 区间段数漂移不可收敛
 * （开放尾段吸收追加块新建后续段之外的情形），调用方回退全量。
 */
function applyDerivationRanges(
  blocks: FlatBlock[],
  oldCount: number,
  oldSegments: ProcessSegment[],
  ranges: DerivationRange[],
): ProcessSegment[] | null {
  const result = oldSegments.slice()
  for (const range of ranges) {
    let end = range.end
    if (blocks[end]?.block.kind === 'text') end += 1 // 保留封闭 text，重切后 followedByText 才为 true
    const replacement = splitProcessSegments(blocks.slice(range.start, end))
    // 开放尾段吸收追加块后可能新建后续段；其余区间的段数必须保持不变。
    const growsTail = range.end === blocks.length && range.end > oldCount
      && range.firstSegment + range.count === oldSegments.length
    if (!growsTail && range.count > 0 && replacement.length !== range.count) return null
    result.splice(range.firstSegment, range.count, ...replacement)
  }
  return result
}

/**
 * 复用上次切段结果派生当前过程段；previous 为空时等价于 splitProcessSegments。
 *
 * 只接受「前缀稳定 + 尾部追加」或「既有成员原位更新」：块数收缩、flatIndex 不连续、
 * text/process 种类变化等结构漂移一律回退全量。text 内容变化不改变边界，全部段直接复用；
 * 尾部追加始终纳入 [旧块数, 新块数) 后缀：与 dirty 开放尾段相邻时合并重切，否则作为独立
 * range 派生；非尾成员变化只重切所在段，assistantStatus 翻转则重切该 assistant 所在的段。
 *
 * 返回新的 blocks/segments 数组但不修改旧缓存；未受影响段的对象引用保持不变。
 */
export function deriveProcessSegmentsIncremental(
  blocks: FlatBlock[],
  previous?: ProcessSegmentDerivation,
): ProcessSegmentDerivation {
  if (previous === undefined) return { blocks, segments: splitProcessSegments(blocks) }

  const oldBlocks = previous.blocks
  const oldSegments = previous.segments
  const fallback = (): ProcessSegmentDerivation => ({
    blocks,
    segments: splitProcessSegments(blocks),
  })
  if (hasStructuralDrift(blocks, oldBlocks)) return fallback()

  const lookup = buildSegmentLookup(oldSegments)
  const dirty = collectDirtySegments(blocks, oldBlocks, lookup)
  if (dirty === null) return fallback()

  const ranges = planDerivationRanges(oldSegments, dirty, oldBlocks.length, blocks.length)
  const result = applyDerivationRanges(blocks, oldBlocks.length, oldSegments, ranges)
  if (result === null) return fallback()
  return { blocks, segments: result }
}
