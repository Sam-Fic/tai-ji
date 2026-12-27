import { PI_EVENT } from '../../infra/pi/pi-protocol.js'

/**
 * 输出速率判卡检测器（output-stall-guard）——session 域纯逻辑测量件（与
 * event-interpreter 同族：pi 事件帧 → 域内决策信号；零 IO 依赖；pi 事件名与子事件判别值
 * 是本文件对 pi wire 形态的编码面，顶层名经 PI_EVENT 具名出口引用）。
 *
 * 接线形态：session-lifecycle 经 client.onEvent 喂帧（纯只读旁路，零 pi 侧改动、不拦截）；
 * 判卡动作由回调注入方（session-lifecycle → dispatcher.abortForOutputStall）经 pi 公开
 * RPC 命令执行，与用户手动停止走同一命令面。
 *
 * 背景（2026-12-27 会话 01a2b660 事故）：慢渠道下单轮超大输出（16K thinking + 27KB write
 * 参数）以正常速率 1/10~1/20 爬行 54~84 分钟，最终被服务端断连（ECONNRESET）或用户手动
 * abort，且自动重试原样重来循环 3 次。本检测把「静默爬行 1 小时」收敛为「3 分钟发现、
 * 有界动作 + 用户可见」。
 *
 * 判据（事实驱动）：速率是确定性测量事实，时间只用于分桶防抖——不存在「等 N 分钟就判死」
 * 的纯时间判据（对照 ADR-0190；例外登记见 docs/adr/decisions.md ADR-0190 ⑧，2026-12-27
 * 用户裁决）。scope 声明：本检测覆盖的是「delta 在推进但极慢」的爬行形态；provider 完全
 * 静默（零 delta）的停滞不在检测范围——零 delta 无关窗驱动帧，仍归用户手动停止。
 * - 流式输出按 60s 桶计量字符总量（text/thinking/toolcall 三类 delta 同权重累加）；
 * - 桶速率 < 30 字符/s（≈10 tokens/s）计一个慢桶，连续 3 个慢桶 = 判卡（最快 3 分钟触发）；
 * - 阈值依据（事故同会话实测）：正常轮 ~440 字符/s，事故三轮 0.6~17 字符/s；30 字符/s
 *   保有约一个数量级的安全边际，不误伤「慢但可用」渠道（30~120 字符/s）。
 * - 窗口只在 assistant 生成期活跃：回合边界（turn_end/message_start）、工具执行期
 *   （tool_execution_start/end）、pi 自动重试退避期（auto_retry_start）均复位窗口——
 *   工具耗时与退避等待不进入分母，不产生伪慢桶。
 *
 * 有界性（防 guard 自驱循环；ADR-0122 ⑦⑧对齐）：判卡计数跨 agent run 累积（agent_start
 * 不清零——否则 guard 自己注入的引导 prompt 开启的新 run 会清掉预算，退化成每 ~3 分钟一轮
 * 的无界「中断→注入→再爬行」循环，恰是本 guard 要治理的病灶形态）。动作分界由消费方按
 * stallCount 决定：首次判卡允许「中断 + 注入引导」给模型一次自纠机会；此后判卡只中断不再
 * 注入——不注入则 guard 不产生新 run，循环天然终止，后续推进必须由用户输入驱动（换模型 /
 * 分段指令 / 放弃）。全部动作有用户可见 notice，收终归人。
 */

/** 桶宽 60s：与「连续 3 桶」共同决定最快触发时长（3 分钟）。 */
export const OUTPUT_STALL_WINDOW_MS = 60_000
/** 慢桶阈值（字符/s）：事故实测 0.6~17，正常 ~440，取一个数量级边际。 */
export const OUTPUT_STALL_WINDOW_CHARS_PER_SEC = 30
/** 连续慢桶数上限：达到即判卡。 */
export const OUTPUT_STALL_SLOW_STREAK_LIMIT = 3

/** ms → s 换算系数（closeWindow 速率计量用；仓内既有具名常量惯例）。 */
const MS_PER_SECOND = 1_000

export interface OutputStallHandlers { // oe-exempt:20261227:framework:检测器回调注入边界（动作段由 session-lifecycle 单点装配，单实现常态；形状由消费方决定非投机抽象）
  /**
   * 判卡回调（每次判卡恰好一次）。stallCount = 本会话累计判卡次数（跨 agent run 累积，
   * 会话生命周期内单调递增）；消费方按次数分界动作（首次允许注入引导，此后只中断）。
   * 回调方负责吞错，检测器不关心动作结果。
   */
  onStall: (info: { stallCount: number; windowCharsPerSec: number }) => void
}

export interface OutputStallDetectorOptions { // oe-exempt:20261227:framework:配置面（常量覆盖仅测试注入用，真实装配走默认值；与 handlers 同属检测器契约组）
  handlers: OutputStallHandlers
  /** 时间源（默认 Date.now）；单测注入虚拟时钟。 */
  now?: () => number
  /** 常量覆盖（仅测试用）。 */
  windowMs?: number
  windowCharsPerSecThreshold?: number
  slowStreakLimit?: number
}

/** 事件帧的窄化读取结果：流式 delta 字符数 / 流断点信号（窗口失效）/ 其余帧忽略。 */
type FrameSignal =
  | { kind: 'delta'; chars: number }
  | { kind: 'streamBreak' }

/** pi wire 子事件判别值（assistantMessageEvent.type 的 delta 家族）——不在 PI_EVENT 词表
 * （词表只含顶层事件名），与 pi-protocol.ts 的 PiAssistantMessageSubEvent 联合同源。 */
const DELTA_SUB_TYPES = new Set(['text_delta', 'thinking_delta', 'toolcall_delta'])

/**
 * 从 pi 事件帧提取判卡相关信号。wire 帧经 JSON 解析字段可能缺位（pi 动态 JSON），
 * 逐字段防御读取，不整帧断言——读不出信号即忽略（宁漏帧不误判）。
 *
 * streamBreak = 一切非 delta 的 pi 事件帧（回合边界 / 工具执行 / 自动重试 / 消息定稿等）：
 * delta 流在这些帧处存在真实断点，窗口自下一帧重新计量，断点时长不进分母。
 */
function readFrameSignal(raw: unknown): FrameSignal | null {
  if (typeof raw !== 'object' || raw === null) return null
  const type = (raw as { type?: unknown }).type
  if (typeof type !== 'string') return null
  if (type === PI_EVENT.messageUpdate) {
    const sub = (raw as { assistantMessageEvent?: unknown }).assistantMessageEvent
    if (typeof sub !== 'object' || sub === null) return null
    const subType = (sub as { type?: unknown }).type
    if (typeof subType !== 'string' || !DELTA_SUB_TYPES.has(subType)) return null
    const delta = (sub as { delta?: unknown }).delta
    if (typeof delta !== 'string') return null
    return { kind: 'delta', chars: delta.length }
  }
  // 非 message_update 帧 = delta 流的断点（turn 边界 / 工具执行 / 重试退避 / 用户消息等）。
  return { kind: 'streamBreak' }
}

/** 判卡检测器。per pi-client 一个实例，随 client 生命周期（client 死即静止，无需显式销毁）。 */
export class OutputStallDetector {
  private readonly handlers: OutputStallHandlers
  private readonly now: () => number
  private readonly windowMs: number
  private readonly threshold: number
  private readonly streakLimit: number

  private windowStart: number | null = null
  private windowChars = 0
  private slowStreak = 0
  private stallCount = 0

  constructor(options: OutputStallDetectorOptions) {
    this.handlers = options.handlers
    this.now = options.now ?? Date.now
    this.windowMs = options.windowMs ?? OUTPUT_STALL_WINDOW_MS
    this.threshold = options.windowCharsPerSecThreshold ?? OUTPUT_STALL_WINDOW_CHARS_PER_SEC
    this.streakLimit = options.slowStreakLimit ?? OUTPUT_STALL_SLOW_STREAK_LIMIT
  }

  /** 事件帧入口（rpc-client onEvent listener 签名兼容：unknown 入参）。 */
  feedEvent = (raw: unknown): void => {
    const signal = readFrameSignal(raw)
    if (signal === null) return
    if (signal.kind === 'streamBreak') {
      // delta 流断点：窗口与连击计数全部失效（agent_start 亦然——判卡计数跨 run 累积，
      // 不随 run 边界清零，见类头注「有界性」）。
      this.resetWindow()
      return
    }
    this.absorbDelta(signal.chars)
  }

  private absorbDelta(chars: number): void {
    const now = this.now()
    if (this.windowStart === null) {
      this.windowStart = now
      this.windowChars = chars
      return
    }
    this.windowChars += chars
    const elapsed = now - this.windowStart
    if (elapsed < this.windowMs) return
    this.closeWindow(elapsed)
  }

  /** 关桶评估：慢桶连击 +1 或清零；达连击上限即判卡。 */
  private closeWindow(elapsedMs: number): void {
    const elapsedSec = elapsedMs / MS_PER_SECOND
    const charsPerSec = elapsedSec > 0 ? this.windowChars / elapsedSec : Infinity
    if (charsPerSec < this.threshold) {
      this.slowStreak += 1
    } else {
      this.slowStreak = 0
    }
    this.windowStart = this.now()
    this.windowChars = 0
    if (this.slowStreak < this.streakLimit) return
    this.raiseStall(charsPerSec)
  }

  private raiseStall(charsPerSec: number): void {
    // 判卡即复位连击：同一次爬行只触发一次动作，动作后的新窗口从零计数。
    this.slowStreak = 0
    this.stallCount += 1
    this.handlers.onStall({ stallCount: this.stallCount, windowCharsPerSec: charsPerSec })
  }

  private resetWindow(): void {
    this.windowStart = null
    this.windowChars = 0
    this.slowStreak = 0
  }
}

export function createOutputStallDetector(options: OutputStallDetectorOptions): OutputStallDetector {
  return new OutputStallDetector(options)
}
