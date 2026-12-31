/**
 * apply-entry 模块群共享底层（apply-entry.ts + apply-entry-convert.ts + apply-entry-utils.ts 三件套）。
 *
 * 本文件承载三件套的共享底层：工具产出归一（normalizePiToolResult / stripAnsi）、
 * 确定性派生与 Record 检查（toMs / isLooseRecord / isPlainRecord）、reducer 簇共用
 * 类型（PiToolResultBody）。reducer 本体在 apply-entry.ts，
 * message body 转换群在 apply-entry-convert.ts；整体职责叙事见 apply-entry.ts 文件头。
 *
 * 本模块群自包含约束（runtime tsup 打包 / renderer vite 消费双重入口）：本模块群
 * （apply-entry.ts + apply-entry-convert.ts + apply-entry-utils.ts）只 import
 * '@taiji/shared' 与群内文件，不 import core 内群外模块（防 vue 依赖渗入 runtime bundle）。
 */
import type { Message, PiMessageBody } from '@taiji/shared'

/** toolResult role 的窄化 body（role 字面量收窄后构造，供 orphan 收集的类型自洽）。 */
export interface PiToolResultBody extends PiMessageBody {
  role: 'toolResult'
}

// ── auto-retry omission 共享派生（auto-retry-aggregate 方案 A；三个 collector 共用，
//    两 fold 路径产物 deep-equal 的前提——归 utils 使 apply-entry.ts 不超 max-lines 门）──

/**
 * 判定一条消息是否是可省略的 error assistant（omission 回填的资格谓词）：pi 的
 * context_edit(replacement:null) 只指向失败 attempt 的 assistant message entry（本机近百
 * session 实测 100%），回填前仍按字段复核——非 assistant / 非 error 终态的命中一律不标
 * （防 targetId 意外指向 user / toolResult 时误标对话消息）。
 */
export function isOmissibleErrorAssistant(msg: Message): boolean {
  return msg.role === 'assistant' && msg.status === 'error' && msg.retryOmitted !== true
}

/**
 * appendMessage 的 omission 后向消化（纯函数）：msg.piEntryId 在 pending 集合中且资格命中
 * → 打 retryOmitted 标记并出集合（顺序无关性：context_edit 先于目标 entry 到达时，目标
 * fold 到的此刻回填）；未命中或资格不符 → 原引用透传（集合保持，等后续同 id 消息再消化
 * ——piEntryId 唯一，残留集合金无后续消费不影响 fold 产物）。pending 集合是 collector
 * 内部可变容器（不进 ChatViewState 快照），本函数的 delete 是 fold 过程内可变性的延伸
 * （与 messages 容器同性质）。
 */
export function consumePendingOmission(pending: Set<string>, msg: Message): Message {
  const id = msg.piEntryId
  if (id === undefined || !pending.has(id) || !isOmissibleErrorAssistant(msg)) return msg
  pending.delete(id)
  return { ...msg, retryOmitted: true }
}

// ── entryStates 条目级截断（crash-resilience §3.3 D6-⑧ / u7-memory-governance）──────

/**
 * 累积态单条 tool output 截断阈值：64KB（UTF-8 字节）。
 *
 * 与 truncate-tool-output.ts 的 TOOL_OUTPUT_MAX_BYTES(4KB) 是两个层级：4KB 是**渲染派生视图**
 * （六类工具，reducer 之外的 display 层，entryStates 保持全量的旧契约）；本阈值是**累积态
 * 本体**的条目级帽——entryStates 累积的 toolCall.output/outputRaw 超限即截断 + 标记
 * （ToolCall.outputTruncated），消除「长会话大 entry 在 reducer 累积面无界」的内存压力
 * （R3，单 session 累计 tee 流量 198MB 的主要成分之一）。
 *
 * 同时是 live/reload 截断层统一的根治点（D3 代价 C）：本函数被 reducer 的
 * computeToolCallFill（live applyEntryFrame 与 reload replayEntries 共用）与 live overlay
 * （registry tool_call_end handler）三方调用——六类截断工具之外的 write/edit/MCP 大结果
 * 在 live 与重载后呈现一致形态，live ≡ reload 构造性恢复。
 */
export const ENTRY_TOOL_OUTPUT_MAX_BYTES = 65_536

/** 累积态截断标记（对齐 truncate-tool-output.ts 的 TRUNCATION_MARKER 形态，渲染层零新增处理）。 */
const ENTRY_TRUNCATION_MARKER = '\n\n[...output truncated...]'

/** UTF-8 续字节判定掩码与前缀（10xxxxxx：续字节高 2 位）——codepoint 边界对齐用。 */
const UTF8_CONTINUATION_MASK = 0xc0
const UTF8_CONTINUATION_PREFIX = 0x80

const entryTextEncoder = new TextEncoder()
const entryTextDecoder = new TextDecoder('utf-8', { fatal: false })
const ENTRY_MARKER_BYTES = entryTextEncoder.encode(ENTRY_TRUNCATION_MARKER).length

/**
 * 累积态条目级截断（64KB，UTF-8 codepoint 边界对齐）。
 *
 * ≤64KB 原样返回（truncated=false，零拷贝）；超限截到「64KB - 标记」并追加标记
 * （含标记总长 ≤ 64KB）。codepoint 对齐逻辑与 truncate-tool-output.ts 的
 * truncateToBytes 同型——不复用是模块群自包含约束（apply-entry 三件套只 import
 * '@taiji/shared' 与群内文件，防 vue 依赖渗入 runtime bundle，见文件头），
 * 两处是「派生视图层 vs 累积层」不同变化原因的真差异，收敛归 shared 留待后续 wave。
 */
export function truncateEntryToolOutput(text: string): { text: string; truncated: boolean } {
  const encoded = entryTextEncoder.encode(text)
  if (encoded.length <= ENTRY_TOOL_OUTPUT_MAX_BYTES) return { text, truncated: false }
  const bodyBudget = ENTRY_TOOL_OUTPUT_MAX_BYTES - ENTRY_MARKER_BYTES
  let cutPos = bodyBudget
  // UTF-8 续字节（10xxxxxx）回退找 codepoint 起点，不切断多字节字符
  while (cutPos > 0 && (encoded[cutPos]! & UTF8_CONTINUATION_MASK) === UTF8_CONTINUATION_PREFIX) cutPos--
  return {
    text: entryTextDecoder.decode(encoded.subarray(0, cutPos)) + ENTRY_TRUNCATION_MARKER,
    truncated: true,
  }
}

// ── 确定性派生工具 ───────────────────────────────────────────────────

/** ISO string → ms；非字符串（类型异常）兜底 0（pi entry.timestamp 契约恒为 string）。 */
export function toMs(timestamp: string): number {
  const ms = new Date(timestamp).getTime()
  return Number.isFinite(ms) ? ms : 0
}

/** unknown → Record 检查（details 透传用；数组也放行——迁移前 custom details 是 cast 透传）。 */
export function isLooseRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null
}

/** unknown → 非数组 Record 检查（toolResult details 透传用，迁移前显式排除数组）。 */
export function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

/**
 * edit 工具 result.details.diff → 增删行数统计（ToolCall.diffStat 数据源，live overlay 与
 * reducer computeToolCallFill 同函数同口径——live ≡ reload 构造性成立）。
 *
 * pi edit 工具 diff 行格式（pi-coding-agent dist edit-diff.js generateDiffString）：变更行 =
 * `+<行号> <内容>`（新增）/ `-<行号> <内容>`（删除），上下文行与省略标记以空格开头——
 * 行首字符 +/- 即增删语义，逐行计数即可。非字符串（write 工具 details 恒 undefined /
 * 畸形数据）或空 diff → undefined，ToolCall.diffStat 缺省，渲染侧不显示统计段。
 */
export function parseDiffStat(diff: unknown): { additions: number; deletions: number } | undefined {
  if (typeof diff !== 'string' || diff === '') return undefined
  let additions = 0
  let deletions = 0
  for (const line of diff.split('\n')) {
    if (line.startsWith('+')) additions++
    else if (line.startsWith('-')) deletions++
  }
  return { additions, deletions }
}

// ── stripAnsi / normalizePiToolResult（迁移自 runtime normalize-tool-result.ts）──────
//
// 迁移副本（非 import）：core 包不依赖 runtime（包依赖方向），而 reducer 需要归一规则。
// 实时路径 SSOT 仍在 runtime normalize-tool-result.ts（event-adapter 消费，W21 领地），
// 两份并存是 W20 的已知分叉，收敛到 shared 留待后续 wave（见 apply-entry.ts 文件头注释）。

const ANSI_REGEX = /\x1b\[[0-9;]*m/g

function stripAnsi(text: string): string {
  return text.replace(ANSI_REGEX, '')
}

/** 归一后的工具结果（镜像 runtime NormalizedToolResult；W5 起含 images，行为对齐）。 */
export interface NormalizedToolResult {
  output: string
  outputRaw?: string
  /**
   * 提取出的 image 块（来自 content-array 的 type==='image' 块，过滤空 data）。
   * W5 对齐 runtime 版：pi ToolResultMessage.content 是 (TextContent | ImageContent)[]
   * （pi-ai types.d.ts ToolResultMessage），extension 工具可返回 image block。
   */
  images?: Array<{ data: string; mimeType: string }>
}

/**
 * 工具产出三态归一（string / content block 数组 / 对象 → output + outputRaw + images）。
 * [W21] 由 apply-entry.ts re-export 保持 core API 不变，供 effects/registry 消费
 * （tool_call_end 的 entry.message.content 是原始产出——与 pi 持久化 toolResult entry
 * 同构，归一化在消费侧做）；convert 侧 computeToolCallFill 同源调用。
 * [W5] content-array 分支的 image 块提取与 runtime 版逐字对齐（images 差异消除，
 * 见 apply-entry.ts 文件头分叉注释）。
 */
export function normalizePiToolResult(raw: unknown): NormalizedToolResult {
  let output: string
  let outputRaw: string | undefined
  let images: Array<{ data: string; mimeType: string }> | undefined

  if (typeof raw === 'string') {
    output = stripAnsi(raw)
    if (output !== raw) outputRaw = raw
  } else if (raw && typeof raw === 'object' && Array.isArray((raw as Record<string, unknown>).content)) {
    const contentArr = (raw as Record<string, unknown>).content as Array<Record<string, unknown>>
    const rawText = contentArr
      .filter((c) => c.type === 'text')
      .map((c) => (c.text as string) ?? '')
      .join('\n')
    output = stripAnsi(rawText)
    if (output !== rawText) outputRaw = rawText
    const imageBlocks = contentArr
      .filter((c) => c.type === 'image')
      .map((c) => ({ data: String(c.data ?? ''), mimeType: String(c.mimeType ?? '') }))
      .filter((img) => img.data !== '' || img.mimeType !== '')
    if (imageBlocks.length > 0) images = imageBlocks
  } else if (raw != null) {
    output = JSON.stringify(raw)
  } else {
    output = ''
  }

  return { output, outputRaw, images }
}

// ── 归一 + 截断的合并派生（tool_call_end live 帧双路径共享的单一计算点）──────────────

/** 归一（normalizePiToolResult）+ 64KB 截断（truncateEntryToolOutput）一次算清的字段包。 */
export interface ToolResultOutputs {
  output: { text: string; truncated: boolean }
  outputRaw: { text: string; truncated: boolean } | undefined
  images: Array<{ data: string; mimeType: string }> | undefined
}

/**
 * 归一 + 64KB 截断按 body 引用 memo 后一次算清（perf：tool_call_end 双路径单次归一）。
 *
 * message.tool_call_end 一帧把同一 toolResult body 喂两处：reducer 路径
 * （applyEntryFrame → fillHostToolCall → computeToolCallFill）与 live overlay 路径
 * （registry deriveToolCallEndOverlay）。两路径各自 inline 归一 + 截断时，同一 MB 级
 * output 在 WS 回调同步段重复全文正则扫描 + 重复 UTF-8 encode（单次 encode ≈ 1-2ms，
 * 见 truncate-tool-output.ts）。本函数以 body 对象引用为键 memo 产物：两路径持同一
 * entry.message 引用时第二路径命中，全文扫描与 encode 各只发生一次。
 *
 * 正确性前提 =「引用同 ⇒ 内容同」：pi entry body 在本模块群内不可变（reducer 纯度契约
 * 「不 mutate 输入 entry」），与登记表 #58 派生缓存族同款归属语义。对 memo 无关的路径
 * 天然无行为差异：replay（replayEntries）逐条喂入的 body 引用互不相同（文件 lift 产物 /
 * adapter 逐帧构造），缓存恒 miss，逐条自算——与不经 memo 的直接计算产物逐字节一致。
 * WeakMap 条目随 body 引用 GC 自动回收，无清理义务。
 */
// @data-owner #58 —— chat 对话流渲染派生 memo ③（toolResult body 引用 → 归一截断产物，
// 纯派生可随时丢弃重建、无独立生命周期；条目 ③ 成员扩行登记随本改动批次补）
const toolResultOutputsMemo = new WeakMap<object, ToolResultOutputs>()

export function deriveToolResultOutputs(body: PiMessageBody): ToolResultOutputs {
  // 防御：运行时畸形帧的 body 可能非对象（WeakMap.set 非对象键抛 TypeError）——
  // 非对象键跳过 memo（归一本身对 string/null 分支有既定语义，照常计算）。
  const memoKey: object | undefined = typeof body === 'object' && body !== null ? body : undefined
  const hit = memoKey !== undefined ? toolResultOutputsMemo.get(memoKey) : undefined
  if (hit !== undefined) return hit
  const { output, outputRaw, images } = normalizePiToolResult(body)
  const derived: ToolResultOutputs = {
    output: truncateEntryToolOutput(output),
    outputRaw: outputRaw !== undefined ? truncateEntryToolOutput(outputRaw) : undefined,
    images,
  }
  if (memoKey !== undefined) toolResultOutputsMemo.set(memoKey, derived)
  return derived
}

/**
 * 在消息数组中定位可省略目标（piEntryId 匹配 + 资格命中）并返回打标副本数组（copy-on-write
 * 产物，未变元素保留引用）；未命中返回 null（调用方零分配 no-op）。copy-on-write collector
 * 的 markOmittedByEntryId 共享实现。
 */
export function markOmittedInMessages(messages: Message[], targetId: string): Message[] | null {
  const index = messages.findIndex((m) => m.piEntryId === targetId && isOmissibleErrorAssistant(m))
  if (index < 0) return null
  return messages.map((m, i) => (i === index ? { ...m, retryOmitted: true } : m))
}
