/**
 * workflow-next 测试视图工厂（store 测试与组件测试共用）。
 *
 * WorkflowRunView 是 runtime 投影的完整形状（redesign §8.1/§8.2 视图字段全集）——
 * 工厂给足全字段基线，用例按场景覆写 status / ops / ownerAlive 等关注字段。ops 组合
 * 基线三档：interrupted（stop 否 / 其余允许）、running 本进程 ownerIsSelf（stop·discard·setModel
 * 允许 / resume 否——跨进程 owner_alive 拒绝由显式 ops 覆写）、terminal（全否）——与生产
 * deriveOps 裁决一致。
 */
import type { WorkflowRunOps, WorkflowRunView, WorkflowStaticDag, WorkflowStepView } from '@taiji/shared/workflow-next'
import { attributeInstances } from '../../../../../../subagent-core/src/workflow/application/instance-attribution.ts'

/** interrupted 场景 ops（§10：interrupted 不允许 stop，ops 不暴露）。 */
export const OPS_INTERRUPTED: WorkflowRunOps = {
  stop: { allowed: false, code: 'not_interrupted' },
  discard: { allowed: true },
  resume: { allowed: true },
  setModel: { allowed: true },
}

/** running 本进程（ownerIsSelf）场景 ops：stop / discard / setModel 允许，resume 拒 owner_alive。 */
export const OPS_RUNNING: WorkflowRunOps = {
  stop: { allowed: true },
  discard: { allowed: true },
  resume: { allowed: false, code: 'run_already_running', reason: 'owner_alive' },
  setModel: { allowed: true },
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

/** agent→effect 双调用点蓝图（与 dag/ 解析器产物同形；dispatchChain 帧坐标 = 节点坐标）。 */
export function makeStaticDag(): WorkflowStaticDag {
  return {
    nodes: [
      { id: 'agent-L1-C1', kind: 'agent', templateName: 'review', matchPattern: '^review$', phase: '评审', line: 1, col: 1, label: 'review', phaseCertainty: 'single', possiblePhases: ['评审'] },
      { id: 'effect-L3-C1', kind: 'effect', templateName: 'git.exec', matchPattern: '^git\\.exec$', phase: '收尾', line: 3, col: 1, label: 'git.exec', phaseCertainty: 'single', possiblePhases: ['收尾'] },
    ],
    edges: [{ id: 'edge-0', from: 'agent-L1-C1', to: 'effect-L3-C1', kind: 'sequence' }],
    phases: [
      { name: '评审', order: 0 },
      { name: '收尾', order: 1 },
    ],
    parallelGroups: [],
  }
}

/** 与 makeStaticDag() 配套的实例步（dispatchChain 精确挂接；agent 步带 subagentId 供对话 pane 绑定）。 */
export function makeDagSteps(): WorkflowStepView[] {
  return [
    {
      stepIndex: 0,
      kind: 'agent',
      attempt: 1,
      name: 'reviewer',
      inputHash: 'hash-0',
      status: 'done',
      startedAt: 1700000001000,
      settledAt: 1700000002000,
      phase: '评审',
      dispatchChain: [{ line: 1, column: 1 }],
      model: { provider: 'acme', modelId: 'm1' },
      subagentId: 'sub-1',
    },
    {
      stepIndex: 1,
      kind: 'effect',
      attempt: 1,
      name: 'write-file',
      inputHash: 'hash-1',
      status: 'done',
      startedAt: 1700000002000,
      settledAt: 1700000003000,
      phase: '收尾',
      dispatchChain: [{ line: 3, column: 1 }],
      model: { provider: 'acme', modelId: 'm1' },
    },
  ]
}

/** 构造一个完整 WorkflowRunView（全字段基线 + 场景覆写）。dag 在场时 instanceAttribution 与生产 deriveRunView 同函数派生（覆写优先）。 */
export function makeRunView(overrides: Partial<WorkflowRunView> = {}): WorkflowRunView {
  seqCounter += 1
  const status = overrides.status ?? 'interrupted'
  const runId = overrides.runId ?? `wf-00000000-0000-4000-8000-${seqCounter.toString().padStart(12, '0')}`
  const base: WorkflowRunView = {
    runId,
    mainSessionId: 'main-session',
    workflowName: overrides.workflowName ?? 'review-fix-loop',
    spec: {
      args: {},
      workspace: '/tmp/workspace',
    },
    artifactsDir: '/tmp/wf-test/artifacts',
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
  // dag 在场 → 实例归属 view-ready 投影与 runtime deriveRunView 同源同函数（覆写显式携带时优先）
  if (base.dag !== undefined && overrides.instanceAttribution === undefined) {
    base.instanceAttribution = attributeInstances(base.dag, base.steps)
  }
  return base
}
