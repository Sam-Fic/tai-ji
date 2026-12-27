/**
 * 输出速率判卡检测器（output-stall-guard）——session 域纯逻辑测量件（与
 * event-interpreter 同族：pi 事件帧 → 域内决策信号；零 IO、零 pi 依赖）。
 *
 * 接线形态：session-lifecycle 经 client.onEvent 喂帧（纯只读旁路，零 pi 侧改动、不拦截）；
 * 中断与续推动作由回调注入方（session-lifecycle → dispatcher）经 pi 公开 RPC 命令执行，
 * 与用户手动停止走同一命令面。
 *
 * 背景（2026-12-27 会话 01a2b660 事故）：慢渠道下单轮超大输出（16K thinking + 27KB write
 * 参数）以正常速率 1/10~1/20 爬行 54~84 分钟，最终被服务端断连（ECONNRESET）或用户手动
 * abort，且自动重试原样重来循环 3 次。本检测把「静默爬行 1 小时」收敛为「3 分钟发现、
 * 自动中断 + 注入分片引导」。
 *
 * 判据（事实驱动）：速率是确定性测量事实，时间只用于分桶防抖——不存在「等 N 分钟就判死」
 * 的纯时间判据（对照 ADR-0190；放行裁决 2026-12-27 用户确认）。
 * - 流式输出按 60s 桶计量字符总量（text/thinking/toolcall 三类 delta 同权重累加）；
 * - 桶速率 < 30 字符/s（≈10 tokens/s）计一个慢桶，连续 3 个慢桶 = 判卡（最快 3 分钟触发）；
 * - 阈值依据（事故同会话实测）：正常轮 ~440 字符/s，事故三轮 0.6~17 字符/s；30 字符/s
 *   保有约一个数量级的安全边际，不误伤「慢但可用」渠道（30~120 字符/s）。
 *
 * 有界（防自动循环）：每个 agent run（agent_start→agent_end）自动中断 ≤ 2 次；第 3 次
 * 判卡不再中断，转 onLimitExceeded 告警（run 内只发一次），收终归人。
 *
 * 工具执行期不计桶：流式窗口只在 assistant 生成期（delta 帧存在期）活跃，turn_end 复位
 * 窗口——bash 长跑等无 delta 期间不会被误判为慢。
 */

/** 桶宽 60s：与「连续 3 桶」共同决定最快触发时长（3 分钟）。 */
export const OUTPUT_STALL_WINDOW_MS = 60_000
/** 慢桶阈值（字符/s）：事故实测 0.6~17，正常 ~440，取一个数量级边际。 */
export const OUTPUT_STALL_WINDOW_CHARS_PER_SEC = 30
/** 连续慢桶数上限：达到即判卡。 */
export const OUTPUT_STALL_SLOW_STREAK_LIMIT = 3
/** 每 agent run 自动中断上限：超出后只告警归人。 */
export const OUTPUT_STALL_MAX_AUTO_ABORTS_PER_RUN = 2

export interface OutputStallHandlers { // oe-exempt:20261227:framework:检测器回调注入边界（动作段由 session-lifecycle 单点装配，单实现常态；形状由消费方决定非投机抽象）
  /** 判卡且有自动中断余量：中断 + 注入分片引导（回调方负责吞错，检测器不关心结果）。 */
  onAutoAbort: () => void
  /** 判卡且自动中断已达上限：只告警（run 内只回调一次）。 */
  onLimitExceeded: (info: { slowStreak: number; windowCharsPerSec: number }) => void
}

/** ms → s 换算系数（closeWindow 速率计量用；仓内既有具名常量惯例）。 */
const MS_PER_SECOND = 1_000

export interface OutputStallDetectorOptions { // oe-exempt:20261227:framework:配置面（常量覆盖仅测试注入用，真实装配走默认值；与 handlers 同属检测器契约组）
  handlers: OutputStallHandlers
  /** 时间源（默认 Date.now）；单测注入虚拟时钟。 */
  now?: () => number
  /** 常量覆盖（仅测试用）。 */
  windowMs?: number
  windowCharsPerSecThreshold?: number
  slowStreakLimit?: number
  maxAutoAbortsPerRun?: number
}

import { PI_EVENT } from '../../infra/pi/pi-protocol.js'

/** 事件帧的窄化读取结果：流式 delta 字符数 / 回合边界信号 / 其余帧忽略。 */
type FrameSignal =
  | { kind: 'delta'; chars: number }
  | { kind: 'streamWindowEnd' }
  | { kind: 'agentRunStart' }

/**
 * 从 pi 事件帧提取判卡相关信号。wire 帧经 JSON 解析字段可能缺位（pi 动态 JSON），
 * 逐字段防御读取，不整帧断言——读不出信号即忽略（宁漏帧不误判）。
 */
function readFrameSignal(raw: unknown): FrameSignal | null {
  if (typeof raw !== 'object' || raw === null) return null
  const type = (raw as { type?: unknown }).type
  if (type === PI_EVENT.agentStart) return { kind: 'agentRunStart' }
  if (type === PI_EVENT.turnEnd) return { kind: 'streamWindowEnd' }
  if (type !== PI_EVENT.messageUpdate) return null
  const sub = (raw as { assistantMessageEvent?: unknown }).assistantMessageEvent
  if (typeof sub !== 'object' || sub === null) return null
  const subType = (sub as { type?: unknown }).type
  // text/thinking/toolcall 三类 delta 覆盖 assistant 生成的全部输出流（toolcall_delta 是
  // write 等大参数的生成流——事故轮的最大头，必须计入）。
  if (subType !== 'text_delta' && subType !== 'thinking_delta' && subType !== 'toolcall_delta') return null
  const delta = (sub as { delta?: unknown }).delta
  if (typeof delta !== 'string') return null
  return { kind: 'delta', chars: delta.length }
}

/** 判卡检测器。per pi-client 一个实例，随 client 生命周期（client 死即静止，无需显式销毁）。 */
export class OutputStallDetector {
  private readonly handlers: OutputStallHandlers
  private readonly now: () => number
  private readonly windowMs: number
  private readonly threshold: number
  private readonly streakLimit: number
  private readonly maxAutoAborts: number

  private windowStart: number | null = null
  private windowChars = 0
  private slowStreak = 0
  private autoAborts = 0
  private limitNotified = false

  constructor(options: OutputStallDetectorOptions) {
    this.handlers = options.handlers
    this.now = options.now ?? Date.now
    this.windowMs = options.windowMs ?? OUTPUT_STALL_WINDOW_MS
    this.threshold = options.windowCharsPerSecThreshold ?? OUTPUT_STALL_WINDOW_CHARS_PER_SEC
    this.streakLimit = options.slowStreakLimit ?? OUTPUT_STALL_SLOW_STREAK_LIMIT
    this.maxAutoAborts = options.maxAutoAbortsPerRun ?? OUTPUT_STALL_MAX_AUTO_ABORTS_PER_RUN
  }

  /** 事件帧入口（rpc-client onEvent listener 签名兼容：unknown 入参）。 */
  feedEvent = (raw: unknown): void => {
    const signal = readFrameSignal(raw)
    if (signal === null) return
    switch (signal.kind) {
      case 'agentRunStart':
        this.resetRunScope()
        this.resetWindow()
        return
      case 'streamWindowEnd':
        // assistant 消息收尾 → 进入工具执行期，窗口与连击计数全部失效。
        this.resetWindow()
        return
      case 'delta':
        this.absorbDelta(signal.chars)
        return
    }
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
    // 判卡即复位连击：同一次爬行只触发一次动作，续推后的新窗口从零计数。
    this.slowStreak = 0
    if (this.autoAborts < this.maxAutoAborts) {
      this.autoAborts += 1
      this.handlers.onAutoAbort()
      return
    }
    if (this.limitNotified) return
    this.limitNotified = true
    this.handlers.onLimitExceeded({ slowStreak: this.streakLimit, windowCharsPerSec: charsPerSec })
  }

  private resetWindow(): void {
    this.windowStart = null
    this.windowChars = 0
    this.slowStreak = 0
  }

  private resetRunScope(): void {
    this.autoAborts = 0
    this.limitNotified = false
  }
}

export function createOutputStallDetector(options: OutputStallDetectorOptions): OutputStallDetector {
  return new OutputStallDetector(options)
}
