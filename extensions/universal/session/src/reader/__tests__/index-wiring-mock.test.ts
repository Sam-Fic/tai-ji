// src/__tests__/index-wiring-mock.test.ts
//
// index.ts execute 成功路径接线的 mock 型单测（默认档收集；本体与一阶本地 import 零
// mkdtemp——不入 fs 池；既有 index.test.ts 因本体含 mkdtemp 入池，默认档排除，覆盖不到
// execute 的 handleSessionRead / withResultSummary 两行，故出本 mock 版）。
//
// 断言面 = execute 成功路径的接线（不是 handler 内部逻辑——那归 tool-handler 组）：
// getAgentDir mock 指向不存在路径 → find 零匹配走 findNoMatch 结果对象（不 throw）→
// handleSessionRead 返回值经 withResultSummary 追加 details.summary 一行摘要。

import { describe, expect, it, vi, beforeEach } from 'vitest'

const piMocks = vi.hoisted(() => {
  const state = { agentDir: '/tmp/pi-session-reader-mock-wiring-agent' }
  const listAll = vi.fn(async (_dir: string) => [] as Array<Record<string, unknown>>)
  return { state, listAll }
})

vi.mock('@earendil-works/pi-coding-agent', () => ({
  getAgentDir: () => piMocks.state.agentDir,
  SessionManager: class {
    static listAll = piMocks.listAll
  },
}))

import sessionReaderExtension from '../index.js'

interface FakePi { // oe-exempt:20261204:test:测试夹具接口（makeFakePi 单工厂 mock 形状契约，同 index.test.ts 先例）
  pi: Record<string, unknown>
  registerTool: ReturnType<typeof vi.fn>
  registerCommand: ReturnType<typeof vi.fn>
  on: ReturnType<typeof vi.fn>
}

function makeFakePi(): FakePi {
  const registerTool = vi.fn()
  const registerCommand = vi.fn()
  const on = vi.fn()
  return { pi: { registerTool, registerCommand, on }, registerTool, registerCommand, on }
}

type ExecFn = (
  toolCallId: string,
  params: unknown,
  signal: AbortSignal | undefined,
  onUpdate: unknown,
  ctx: unknown,
) => Promise<{ content: Array<{ type: string; text: string }>; details?: Record<string, unknown> }>

beforeEach(() => {
  piMocks.state.agentDir = '/tmp/pi-session-reader-mock-wiring-agent'
  piMocks.listAll.mockClear()
})

describe('index execute 成功路径接线（mock 型）', () => {
  it('action=find 落空查询 → resolves（零匹配结果对象）且 details.summary 为一行字符串', async () => {
    const fake = makeFakePi()
    sessionReaderExtension(fake.pi as unknown as never)
    const toolDef = fake.registerTool.mock.calls[0]?.[0] as { name: string; execute: ExecFn }
    expect(toolDef.name).toBe('session_read')
    const result = await toolDef.execute('tc-mock-1', { action: 'find', query: 'no-such-anything' }, undefined, undefined, undefined)
    expect(Array.isArray(result.content)).toBe(true)
    expect(typeof result.details?.summary).toBe('string')
    expect((result.details?.summary as string).length).toBeGreaterThan(0)
  })

  it('ctx 信号包采集降级（ctx.sessionManager.getSessionDir 抛错 → liveSessionDir=undefined）同路径不炸', async () => {
    const fake = makeFakePi()
    sessionReaderExtension(fake.pi as unknown as never)
    const toolDef = fake.registerTool.mock.calls[0]?.[0] as { name: string; execute: ExecFn }
    const ctx = {
      sessionManager: {
        getSessionDir: () => {
          throw new Error('host exploded')
        },
      },
    }
    const result = await toolDef.execute('tc-mock-2', { action: 'find', query: 'no-such-anything' }, undefined, undefined, ctx)
    expect(Array.isArray(result.content)).toBe(true)
    expect(typeof result.details?.summary).toBe('string')
  })
})
