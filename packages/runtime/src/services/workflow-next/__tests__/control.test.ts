/**
 * WorkflowNextControl 单测（B6 切流终态）：stop / discard / resume / setModel 四动词
 * 映射（/workflows 命令串对齐 G5-2 实装语法）；错误面（非法 runId 提前拒发 / 会话不活跃
 * 先例文案 / setModel 缺 model fail-fast）。
 *
 * 零 pi 进程：客户端窄口注入捕获 prompt 串（prompt 返回 unknown 宽回）。
 */
import { describe, expect, it } from 'vitest'
import { WorkflowNextControl, WORKFLOW_NEXT_CONTROL_ACTIONS, modelSelectionToRef } from '../control.js'
import { RUN_ID_A } from './helpers/in-memory-run-store.js'

const SESSION = 'sess-1'

/** prompt 捕获客户端（记录命令串；promptable 断言用）。 */
function captureClient() {
  const prompts: string[] = []
  return {
    prompts,
    client: { prompt: (text: string) => { prompts.push(text); return Promise.resolve('ok') } },
  }
}

describe('动词映射', () => {
  it('stop / discard / resume → /workflows <verb> <runId>', async () => {
    const { prompts, client } = captureClient()
    const control = new WorkflowNextControl({ getClient: () => client })
    await control.action(SESSION, 'stop', RUN_ID_A)
    await control.action(SESSION, 'discard', RUN_ID_A)
    await control.action(SESSION, 'resume', RUN_ID_A)
    expect(prompts).toEqual([
      `/workflows stop ${RUN_ID_A}`,
      `/workflows discard ${RUN_ID_A}`,
      `/workflows resume ${RUN_ID_A}`,
    ])
  })

  it('setModel：ModelSelection 序列化为 canonical ref（thinkingLevel 有/无两形态）', async () => {
    const { prompts, client } = captureClient()
    const control = new WorkflowNextControl({ getClient: () => client })
    await control.action(SESSION, 'setModel', RUN_ID_A, { provider: 'p1', modelId: 'm1' })
    await control.action(SESSION, 'setModel', RUN_ID_A, { provider: 'p1', modelId: 'm1', thinkingLevel: 'high' })
    expect(prompts).toEqual([
      `/workflows model ${RUN_ID_A} p1/m1`,
      `/workflows model ${RUN_ID_A} p1/m1:high`,
    ])
    expect(modelSelectionToRef({ provider: 'a b', modelId: 'c' })).toBe('a b/c')
  })
})

describe('错误面（照现 workflowAction handler 先例）', () => {
  it('非法 runId 提前拒发：throw 且不触 client', async () => {
    const { prompts, client } = captureClient()
    const control = new WorkflowNextControl({ getClient: () => client })
    await expect(control.action(SESSION, 'stop', '../escape')).rejects.toThrow(/wf-<uuid v4>/)
    await expect(control.action(SESSION, 'stop', 'wf-not-a-uuid')).rejects.toThrow(/wf-<uuid v4>/)
    expect(prompts).toEqual([])
  })

  it('会话不活跃：throw 先例文案（Session <sid> not active）', async () => {
    const control = new WorkflowNextControl({ getClient: () => undefined })
    await expect(control.action(SESSION, 'stop', RUN_ID_A)).rejects.toThrow(`Session ${SESSION} not active`)
  })

  it('setModel 缺 model：fail-fast（调用方协议错误）', async () => {
    const { prompts, client } = captureClient()
    const control = new WorkflowNextControl({ getClient: () => client })
    await expect(control.action(SESSION, 'setModel', RUN_ID_A)).rejects.toThrow(/model is required/)
    expect(prompts).toEqual([])
  })
})

describe('词表', () => {
  it('next 控制动词闭集 = stop / discard / resume / setModel', () => {
    expect(WORKFLOW_NEXT_CONTROL_ACTIONS).toEqual(['stop', 'discard', 'resume', 'setModel'])
  })
})
