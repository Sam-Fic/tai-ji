/**
 * workflow-next 测试视图工厂（store 测试与组件测试共用）。
 *
 * WorkflowRunView 是 runtime 投影的完整形状（redesign §8.1/§8.2 视图字段全集）——
 * 工厂给足全字段基线，用例按场景覆写 status / ops / ownerAlive 等关注字段。ops 组合
 * 基线三档：interrupted（stop 否 / 其余允许）、running（stop·discard·setModel 允许 /
 * resume 否）、terminal（全否）——与设计 §10 序列表的操作资格一致。
 */
import type { WorkflowRunOps, WorkflowRunView } from '@taiji/shared/workflow-next'

/** interrupted 场景 ops（§10：interrupted 不允许 stop，ops 不暴露）。 */
export const OPS_INTERRUPTED: WorkflowRunOps = {
  stop: { allowed: false, code: 'not_interrupted' },
  discard: { allowed: true },
  resume: { allowed: true },
  setModel: { allowed: true },
}

/** running 场景 ops（§10：running 不允许 resume / setModel 走 owner_alive 拒绝？——
 * 按 §7 裁决：running 上 setModel 经 owner_alive 拒绝，不暴露）。 */
export const OPS_RUNNING: WorkflowRunOps = {
  stop: { allowed: true },
  discard: { allowed: true },
  resume: { allowed: false, code: 'run_already_running', reason: 'owner_alive' },
  setModel: { allowed: false, code: 'run_already_running', reason: 'owner_alive' },
}

/** terminal 场景 ops（终态四操作全拒）。 */
export const OPS_TERMINAL: WorkflowRunOps = {
  stop: { allowed: false, code: 'already_terminal' },
  discard: { allowed: false, code: 'already_terminal' },
  resume: { allowed: false, code: 'already_terminal' },
  setModel: { allowed: false, code: 'already_terminal' },
}

/** owner unknown 场景 ops（§10：任何变更 op 被 owner_unknown 拒绝，全否）。 */
export const OPS_OWNER_UNKNOWN: WorkflowRunOps = {
  stop: { allowed: false, code: 'run_already_running', reason: 'owner_unknown' },
  discard: { allowed: false, code: 'run_already_running', reason: 'owner_unknown' },
  resume: { allowed: false, code: 'run_already_running', reason: 'owner_unknown' },
  setModel: { allowed: false, code: 'run_already_running', reason: 'owner_unknown' },
}

let seqCounter = 0

/** 构造一个完整 WorkflowRunView（全字段基线 + 场景覆写）。 */
export function makeRunView(overrides: Partial<WorkflowRunView> = {}): WorkflowRunView {
  seqCounter += 1
  const status = overrides.status ?? 'interrupted'
  const runId = overrides.runId ?? `run-${seqCounter.toString().padStart(3, '0')}`
  return {
    runId,
    mainSessionId: 'main-session',
    workflowName: overrides.workflowName ?? 'review-fix-loop',
    spec: {
      args: {},
      workspace: '/tmp/workspace',
    },
    artifactsDir: `/tmp/wf-test/${runId}/artifacts`,
    runLogPath: `/tmp/wf-test/runs/${runId}.jsonl`,
    status,
    owner: status === 'running' ? { pid: 4242, pidStartTimeSec: 1700000000 } : undefined,
    ownerAlive: status === 'running' ? true : false,
    modelOverride: undefined,
    interruptedReason: status === 'interrupted' ? 'user_stop' : undefined,
    steps: [
      {
        stepIndex: 0,
        kind: 'agent',
        attempt: 1,
        name: 'reviewer',
        inputHash: 'hash-0',
        status: 'done',
        startedAt: 1700000001000,
        settledAt: 1700000011000,
        model: { provider: 'acme', modelId: 'm1' },
        usage: { input: 10, output: 5 },
        durationMs: 10000,
        totalTokens: 15,
      },
    ],
    result: undefined,
    resultSpill: undefined,
    error: undefined,
    seq: 3,
    createdAt: 1700000000000,
    lastEventTs: 1700000011000,
    elapsed: 11000,
    terminal: status === 'completed' || status === 'failed' || status === 'cancelled',
    resumable:
      status === 'interrupted'
        ? { resumable: true }
        : { resumable: false, code: 'already_terminal' },
    ops: status === 'interrupted' ? OPS_INTERRUPTED : status === 'running' ? OPS_RUNNING : OPS_TERMINAL,
    usageTotal: { input: 10, output: 5 },
    ...overrides,
  }
}
