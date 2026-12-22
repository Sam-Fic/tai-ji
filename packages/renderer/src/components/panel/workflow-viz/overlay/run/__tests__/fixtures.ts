/**
 * 实例页组件族 mock 型单测的共享夹具（overlay v2 重构，任务 E）。
 *
 * 纯内存形状工厂（@taiji/shared 契约形状的最小合法实例）——零真实 fs / 进程 / 网络；
 * RPC 面由各测试文件 vi.mock('@/api') 承接。
 */
import type { WorkflowAgentCall, WorkflowRunRecord } from '@taiji/shared'

export const SID = 'sid-main-1'
export const RUN_ID = 'wf-1'

export function makeCall(overrides: Partial<WorkflowAgentCall> & Pick<WorkflowAgentCall, 'id'> = { id: 0 }): WorkflowAgentCall {
  return {
    agent: 'worker-0',
    status: 'done',
    phase: 'alpha',
    inputTokens: 100,
    outputTokens: 200,
    sessionId: `acs-${overrides.id}`,
    memberSubagentId: `rec-${overrides.id}`,
    ...overrides,
  }
}

export function makeRun(overrides: Partial<WorkflowRunRecord> = {}): WorkflowRunRecord {
  return {
    runId: RUN_ID,
    scriptName: 'panel-flow',
    status: 'running',
    startedAt: '2026-10-02T02:00:00Z',
    stateFilePath: '/tmp/record.jsonl',
    agentCalls: [makeCall({ id: 0 }), makeCall({ id: 1, status: 'failed', error: 'boom' })],
    ...overrides,
  }
}
