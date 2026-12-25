// workflow-next 契约词表单测：shared 是 runtime/core/renderer 三侧的单一形状来源，
// 词表成员或顺序漂移即跨层 wire 契约破裂——此处锚定闭集与基本不变量。
import { describe, it, expect } from 'vitest'
import {
  RUN_STATUSES,
  TERMINAL_RUN_STATUSES,
  STEP_KINDS,
  STEP_STATUSES,
  STEP_SETTLED_OUTCOMES,
  INTERRUPT_REASONS,
  WORKFLOW_OP_ERROR_CODES,
  WORKFLOW_OP_ERROR_REASONS,
  WORKFLOW_EVENT_TYPES,
  WORKFLOW_RUN_ACTIONS,
} from '../workflow-next'

describe('workflow-next 契约词表', () => {
  it('run / step 状态词表闭集与终态子集关系', () => {
    expect([...RUN_STATUSES]).toEqual(['running', 'interrupted', 'completed', 'failed', 'cancelled'])
    expect([...TERMINAL_RUN_STATUSES]).toEqual(['completed', 'failed', 'cancelled'])
    expect([...STEP_KINDS]).toEqual(['agent', 'effect'])
    expect([...STEP_STATUSES]).toEqual(['running', 'interrupted', 'done', 'failed', 'cancelled'])
    expect([...STEP_SETTLED_OUTCOMES]).toEqual(['done', 'failed'])
    expect([...INTERRUPT_REASONS]).toEqual(['user_stop', 'shutdown', 'tree', 'owner_process_exited'])
  })

  it('操作错误码 / reason 词表与事件类型、变更动作词表', () => {
    expect(WORKFLOW_OP_ERROR_CODES).toContain('invalid_params')
    expect(WORKFLOW_OP_ERROR_CODES).toContain('model_unavailable')
    expect(WORKFLOW_OP_ERROR_REASONS).toContain('static_check_failed')
    expect(WORKFLOW_EVENT_TYPES).toEqual([
      'run.created',
      'step.started',
      'step.bound',
      'step.settled',
      'model.overridden',
      'run.interrupted',
      'run.resumed',
      'run.settled',
    ])
    expect([...WORKFLOW_RUN_ACTIONS]).toEqual(['stop', 'discard', 'resume', 'setModel'])
  })
})
