/**
 * WorkflowNextControl 单测（B5/G5-3）：flag 开/关两形态（isWorkflowNextEngine 读 env 单点）
 * 与 stop / discard / setModel 动词映射（/workflows 命令串对齐 G5-2 实装语法）；错误面
 * （非法 runId 提前拒发 / 会话不活跃先例文案 / setModel 缺 model fail-fast）。
 *
 * 零 pi 进程：客户端窄口注入捕获 prompt 串（prompt 返回 unknown 宽回）。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WorkflowNextControl, WORKFLOW_NEXT_CONTROL_ACTIONS, WORKFLOW_NEXT_ENGINE_ENV_KEY, isWorkflowNextEngine, modelSelectionToRef } from '../control.js'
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

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('isWorkflowNextEngine（flag 读 env 单点）', () => {
  it('TAIJI_WORKFLOW_ENGINE=next → true；其余值 / 缺省 → false', () => {
    vi.stubEnv(WORKFLOW_NEXT_ENGINE_ENV_KEY, 'next')
    expect(isWorkflowNextEngine()).toBe(true)
    vi.stubEnv(WORKFLOW_NEXT_ENGINE_ENV_KEY, 'workflow2')
    expect(isWorkflowNextEngine()).toBe(false)
    vi.stubEnv(WORKFLOW_NEXT_ENGINE_ENV_KEY, '')
    expect(isWorkflowNextEngine()).toBe(false)
  })
})

describe('动词映射（flag 开/关两形态同实现——分支选择在调用方）', () => {
  it('flag 开：stop / discard → /workflows <verb> <runId>', async () => {
    vi.stubEnv(WORKFLOW_NEXT_ENGINE_ENV_KEY, 'next')
    const { prompts, client } = captureClient()
    const control = new WorkflowNextControl({ getClient: () => client })
    await control.action(SESSION, 'stop', RUN_ID_A)
    await control.action(SESSION, 'discard', RUN_ID_A)
    expect(prompts).toEqual([`/workflows stop ${RUN_ID_A}`, `/workflows discard ${RUN_ID_A}`])
  })

  it('flag 关（同一 control 形态）：动词映射不变（flag 只决定是否被调用）', async () => {
    vi.stubEnv(WORKFLOW_NEXT_ENGINE_ENV_KEY, 'workflow2')
    const { prompts, client } = captureClient()
    const control = new WorkflowNextControl({ getClient: () => client })
    await control.action(SESSION, 'stop', RUN_ID_A)
    expect(prompts).toEqual([`/workflows stop ${RUN_ID_A}`])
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
    expect(modelSelectionToRef({ provider: 'a b', modelId: 'c' })).toBe('a b/c') // 空白序列化不做（契约：ref 词形归扩展侧裁决）
  })
})

describe('错误面（照现 workflowAction handler 先例）', () => {
  it('非法 runId（含 wf2- 旧格式）提前拒发：throw 且不触 client', async () => {
    const { prompts, client } = captureClient()
    const control = new WorkflowNextControl({ getClient: () => client })
    await expect(control.action(SESSION, 'stop', '../escape')).rejects.toThrow(/wf-<uuid v4>/)
    await expect(control.action(SESSION, 'stop', 'wf2-legacy-format-id')).rejects.toThrow(/wf2-/)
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
  it('next 控制动词闭集 = stop / discard / setModel（abort/resume 旧动词不进本表）', () => {
    expect(WORKFLOW_NEXT_CONTROL_ACTIONS).toEqual(['stop', 'discard', 'setModel'])
  })
})
