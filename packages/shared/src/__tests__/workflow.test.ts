// workflow.test.ts —— [W2 D5/D8] shared 侧 workflow 词表常量的在盘断言。
//
// 覆盖（V0 验收条款 4）：
// - WORKFLOW_RUN_OUTCOME_ALL：五值成员集（值级跟随锚的 shared 侧载体；含
//   [subagent-observability §3.3.8] partially_succeeded 第五值）；
// - WORKFLOW_RUN_OUTCOME_COVERAGE_LOCK / WORKFLOW_DONE_REASON_COVERAGE_LOCK：反向
//   完备编译锁在盘（联合扩值漏改元组时编译红——运行期仅断言锁值为 true）；
// - WORKFLOW_RUN_OUTCOME_LABELS：状态中文显示名五条（成功/失败/已取消/已超时/
//   部分成功，「已取消」主动与「已中断」被动禁混用）；
// - WORKFLOW_DONE_REASON_ALL：done 终态原因六值全集对账锚（§3.3.8 消费链②——
//   runtime 收窄点 WORKFLOW_DONE_REASON_SET 扩值入对账的 shared 侧成员集合）。
import { describe, expect, it } from 'vitest'
import {
  WORKFLOW_DONE_REASON_ALL,
  WORKFLOW_DONE_REASON_COVERAGE_LOCK,
  WORKFLOW_RUN_OUTCOME_ALL,
  WORKFLOW_RUN_OUTCOME_COVERAGE_LOCK,
  WORKFLOW_RUN_OUTCOME_LABELS,
} from '../workflow'

describe('WORKFLOW_RUN_OUTCOME_ALL（[W2 D5] 词表全集常量）', () => {
  it('四成员与预期全表一致（扩缩值时本用例红——强制显式重审；time_limited 已随词表收口退役——ADR-0190 后墙钟超时终局不存在）', () => {
    expect([...WORKFLOW_RUN_OUTCOME_ALL].sort()).toEqual([
      'cancelled',
      'done',
      'failed',
      'partially_succeeded',
    ])
  })

  it('反向完备编译锁在盘且为 true（类型层承重，运行期仅验证在盘）', () => {
    expect(WORKFLOW_RUN_OUTCOME_COVERAGE_LOCK).toBe(true)
  })
})

describe('WORKFLOW_DONE_REASON_ALL（[subagent-observability §3.3.8] done 终态原因对账锚）', () => {
  it('五成员与预期全表一致（联合扩值漏改元组由 COVERAGE_LOCK 编译红；time_limited 已随词表收口退役）', () => {
    expect([...WORKFLOW_DONE_REASON_ALL].sort()).toEqual([
      'aborted',
      'budget_limited',
      'completed',
      'failed',
      'partially_succeeded',
    ])
  })

  it('反向完备编译锁在盘且为 true（类型层承重，运行期仅验证在盘）', () => {
    expect(WORKFLOW_DONE_REASON_COVERAGE_LOCK).toBe(true)
  })
})

describe('WORKFLOW_RUN_OUTCOME_LABELS（[W2 D8] 状态中文显示名单源词表）', () => {
  it('四条显示名（done/failed/cancelled + [§3.3.8] partially_succeeded；time_limited 已随词表收口退役）', () => {
    expect(WORKFLOW_RUN_OUTCOME_LABELS.done).toBe('成功')
    expect(WORKFLOW_RUN_OUTCOME_LABELS.failed).toBe('失败')
    expect(WORKFLOW_RUN_OUTCOME_LABELS.cancelled).toBe('已取消')
    expect(WORKFLOW_RUN_OUTCOME_LABELS.partially_succeeded).toBe('部分成功')
  })

  it('中断语义已移出 outcome 入 status 三态；time_limited 不在词表（ADR-0190 后墙钟超时终局不存在）', () => {
    expect(WORKFLOW_RUN_OUTCOME_ALL).not.toContain('interrupted')
    expect(WORKFLOW_RUN_OUTCOME_ALL).not.toContain('time_limited')
  })

  it('显示名覆盖与词表全集键数一致（Record 键型穷尽，扩值漏配编译红）', () => {
    expect(Object.keys(WORKFLOW_RUN_OUTCOME_LABELS).sort()).toEqual([
      ...WORKFLOW_RUN_OUTCOME_ALL,
    ].sort())
  })
})
