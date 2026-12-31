/** trellis-case:case-a-workflow-01 */
import { describe, expect, it } from 'vitest'
import { workflowRunRefOf } from '@zhushanwen/extension-protocol/workflow-contract'
import { replayRun } from '../domain/apply.ts'
import { inspectResumability } from '../domain/resumability.ts'
import { deriveRunView } from '../application/run-view.ts'
import type { RunCreatedEvent, RunSettledEvent, StepStartedEvent, StepSettledEvent, WorkflowRunEvent } from '../domain/events.ts'

const RUN_ID = 'wf-0b6c0a9e-0f0e-4f4f-9a9a-0123456789ab'
const MAIN_SESSION = 'sess-main-1'
const OWNER = { pid: 4242, pidStartTimeSec: 1_700_000_000 }
const MODEL = { provider: 'provider-a', modelId: 'model-a' }

const events: WorkflowRunEvent[] = [
  {
    seq: 1,
    ts: 1000,
    type: 'run.created',
    runId: RUN_ID,
    mainSessionId: MAIN_SESSION,
    owner: OWNER,
    spec: { scriptSource: 'export default 1;', args: {}, workspace: '/ws' },
  } satisfies RunCreatedEvent,
  {
    seq: 2,
    ts: 1010,
    type: 'step.started',
    stepIndex: 0,
    kind: 'agent',
    attempt: 1,
    name: 'step-0',
    inputHash: 'h-0',
    model: MODEL,
  } satisfies StepStartedEvent,
  {
    seq: 3,
    ts: 1020,
    type: 'step.settled',
    stepIndex: 0,
    attempt: 1,
    outcome: 'done',
  } satisfies StepSettledEvent,
  {
    seq: 4,
    ts: 1030,
    type: 'run.settled',
    outcome: 'completed',
  } satisfies RunSettledEvent,
]

describe('case-a-workflow-01: WorkflowRunRef 读侧引用（实现不动）', () => {
  it('replayRun → deriveRunView → workflowRunRefOf 与 run log 的 runId/mainSessionId 一致', () => {
    const run = replayRun(events)
    const viewed = deriveRunView({
      run,
      events,
      ownerIsSelf: false,
      resumability: inspectResumability({
        status: run.status,
        settledReplayable: true,
        frontierReleased: true,
        modelAvailable: true,
      }),
      artifactsDir: '/tmp/artifacts',
      runLogPath: '/tmp/run.log.jsonl',
    })
    const ref = workflowRunRefOf(viewed)
    expect(ref).toEqual({ runId: RUN_ID, mainSessionId: MAIN_SESSION })
    expect(ref.runId).toBe(viewed.runId)
    expect(ref.mainSessionId).toBe(viewed.mainSessionId)
    // run log 原始事件事实一致
    const created = events[0] as RunCreatedEvent
    expect(ref).toEqual({ runId: created.runId, mainSessionId: created.mainSessionId })
  })

  it('workflowRunRefOf 只取两字段（纯函数，不改入参）', () => {
    const view = { runId: 'r-1', mainSessionId: 's-1', extra: 'ignored' }
    const ref = workflowRunRefOf(view)
    expect(ref).toEqual({ runId: 'r-1', mainSessionId: 's-1' })
    expect(Object.keys(ref).sort()).toEqual(['mainSessionId', 'runId'])
    expect(view.extra).toBe('ignored')
  })
})
