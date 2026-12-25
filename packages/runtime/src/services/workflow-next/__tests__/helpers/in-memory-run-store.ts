/**
 * workflow-next 投影/查询测试共用替身（内存 run log 存储 + 8 类事件构造器）。
 *
 * 测试纪律（docs/TEST-STRATEGY.md 两档判据）：零真文件系统 / 零定时器 / 零 pi 进程——
 * 投影的 IO 缝（WorkflowNextProjectionIo）注入内存实现，事件应用语义由 barrel 纯函数
 * 承载，本文件只造数据（保持默认单测池，不进集成门控）。
 *
 * seq 显式传参（无全局计数器——seq 是 per-run 从 1 严格 +1 的领域事实，构造器不代管）。
 */
import { RunLogStoreError, type WorkflowRunEvent } from '@zhushanwen/subagent-core/workflow'
import type { WorkflowNextProjectionIo } from '../../run-projection.js'

/** 合法 wf-<uuid v4> 形态的确定性 runId（isWorkflowRunId 可过的字面量，非 randomUUID——断言可复现）。 */
export const RUN_ID_A = 'wf-1b3dfa01-9c31-4e5f-8e6b-6a2f4d5c7a01'
export const RUN_ID_B = 'wf-2c4efa12-ad42-4f60-9f7c-7b3a5e6d8b12'
/** wf2- 旧格式字面量（裁决④：共存期合法存在，新投影拒入）。 */
export const LEGACY_WF2_RUN_ID = 'wf2-legacy-format-id'

export function runCreated(seq: number, runId: string, sessionId: string, ts = 1000): WorkflowRunEvent {
  return {
    type: 'run.created',
    seq,
    ts,
    runId,
    mainSessionId: sessionId,
    owner: { pid: 4242, pidStartTimeSec: 100 },
    spec: { scriptSource: 'export const agent = () => "x"', args: {}, workspace: '/tmp/wk' },
  }
}

export function stepStarted(seq: number, stepIndex: number, ts: number, model = { provider: 'p1', modelId: 'm1' }): WorkflowRunEvent {
  return {
    type: 'step.started',
    seq,
    ts,
    stepIndex,
    kind: 'agent',
    attempt: 1,
    name: `step-${stepIndex}`,
    inputHash: `hash-${stepIndex}`,
    model,
  }
}

export function stepSettled(seq: number, stepIndex: number, ts: number, usage = { input: 10, output: 5 }): WorkflowRunEvent {
  return {
    type: 'step.settled',
    seq,
    ts,
    stepIndex,
    attempt: 1,
    outcome: 'done',
    result: { ok: true, value: 'v', rawText: 'v' },
    usage,
  }
}

export function runSettled(seq: number, ts: number, outcome: 'completed' | 'failed' | 'cancelled' = 'completed'): WorkflowRunEvent {
  return {
    type: 'run.settled',
    seq,
    ts,
    outcome,
    ...(outcome === 'completed' ? { result: 'done-value' } : { error: 'boom' }),
  }
}

export function runInterrupted(seq: number, ts: number): WorkflowRunEvent {
  return { type: 'run.interrupted', seq, ts, reason: 'user_stop' }
}

/** 全量标准序列（seq 1-4：run.created → step0 started/settled → run.settled；usage 10+5）。 */
export function standardLog(runId: string, sessionId: string): WorkflowRunEvent[] {
  return [
    runCreated(1, runId, sessionId, 1000),
    stepStarted(2, 0, 1010),
    stepSettled(3, 0, 1020),
    runSettled(4, 1030),
  ]
}

/** 内存 run log 存储（sessionId → runId → 事件数组；readEvents 缺失抛 RunLogStoreError('missing')）。 */
export class InMemoryRunLogStore implements WorkflowNextProjectionIo {
  private readonly logs = new Map<string, Map<string, WorkflowRunEvent[]>>()
  /** readEvents 调用计数（seq 缺口触发补读的断言锚）。 */
  readCalls = 0

  seed(sessionId: string, runId: string, events: WorkflowRunEvent[]): void {
    let runs = this.logs.get(sessionId)
    if (runs === undefined) {
      runs = new Map()
      this.logs.set(sessionId, runs)
    }
    runs.set(runId, [...events])
  }

  /** 模拟磁盘删除单个 .jsonl 文件（内存缓存未清、文件已不在场的幽灵项测试用）。 */
  deleteRun(sessionId: string, runId: string): void {
    this.logs.get(sessionId)?.delete(runId)
  }

  listRunIds(sessionId: string): string[] {
    return [...(this.logs.get(sessionId)?.keys() ?? [])]
  }

  private logLines(events: readonly WorkflowRunEvent[]): string {
    return events.map((e) => `${JSON.stringify(e)}\n`).join('')
  }

  /** 模拟磁盘文件字节数（每行 JSON + 换行符——与 readEvents consumedBytes 同口径）。 */
  statSize(sessionId: string, runId: string): number | undefined {
    const events = this.logs.get(sessionId)?.get(runId)
    if (events === undefined) return undefined
    return Buffer.byteLength(this.logLines(events), 'utf8')
  }

  readEvents(sessionId: string, runId: string): { events: readonly WorkflowRunEvent[]; consumedBytes: number } {
    this.readCalls += 1
    const events = this.logs.get(sessionId)?.get(runId)
    if (events === undefined) throw new RunLogStoreError('missing', `no run log for ${runId}`)
    return { events: [...events], consumedBytes: Buffer.byteLength(this.logLines(events), 'utf8') }
  }
}
