/**
 * exec-form-ask.ts 通道选路与应答折叠全分支测试（file-gate 补测）。
 * mock extension-protocol/host-bridge 的 callHostBridgeOrFallback（可控走 bridge 返回或触发 fallback），
 * 以及 extension-protocol 的 uiFormInteract（fallback 结果折叠分支）。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ExtensionContext } from '@earendil-works/pi-coding-agent'
import type { ChoiceQuestion } from '@zhushanwen/extension-protocol'

const bridgeMock = vi.hoisted(() => ({
  impl: undefined as ((feature: string, method: string, params: unknown, fallback: () => Promise<unknown>) => Promise<unknown>) | undefined,
}))
const uiFormMock = vi.hoisted(() => ({
  impl: undefined as ((...args: unknown[]) => Promise<unknown>) | undefined,
}))

vi.mock('@zhushanwen/extension-protocol/host-bridge', () => ({
  ChannelRpcError: class ChannelRpcError extends Error {
    code: string
    constructor(code: string, message: string) {
      super(message)
      this.code = code
      this.name = 'ChannelRpcError'
    }
  },
  callHostBridgeOrFallback: (feature: string, method: string, params: unknown, fallback: () => Promise<unknown>) =>
    bridgeMock.impl ? bridgeMock.impl(feature, method, params, fallback) : fallback(),
}))

vi.mock('@zhushanwen/extension-protocol', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@zhushanwen/extension-protocol')>()
  return {
    ...actual,
    uiFormInteract: (...args: unknown[]) =>
      uiFormMock.impl ? uiFormMock.impl(...args) : Promise.resolve({ ok: false, reason: 'cancelled' }),
  }
})

import { ChannelRpcError } from '@zhushanwen/extension-protocol/host-bridge'
import { askExecChoiceViaBridgeOrLegacy } from '../exec-form-ask'

const question = { question: 'Choose execution mode', header: 'mode', options: [], multiSelect: false } as unknown as ChoiceQuestion
const signal = new AbortController().signal

function makeCtx(): ExtensionContext {
  return {
    mode: 'tui',
    hasUI: true,
    ui: { select: vi.fn() },
  } as unknown as ExtensionContext
}

afterEach(() => {
  bridgeMock.impl = undefined
  uiFormMock.impl = undefined
  vi.restoreAllMocks()
})

describe('askExecChoiceViaBridgeOrLegacy', () => {
  it('fallback：uiFormInteract 成功 → 返回 answered + label', async () => {
    uiFormMock.impl = async () => ({ ok: true, answers: { mode: '执行' } })
    const res = await askExecChoiceViaBridgeOrLegacy(makeCtx(), 'mode', question, signal)
    expect(res).toEqual({ kind: 'answered', label: '执行' })
  })

  it('fallback：form.reason=timeout 归一为 cancelled（构造点④折叠）', async () => {
    uiFormMock.impl = async () => ({ ok: false, reason: 'timeout', message: 'timed out' })
    const res = await askExecChoiceViaBridgeOrLegacy(makeCtx(), 'mode', question, signal)
    expect(res).toEqual({ kind: 'channel-failure', reason: 'cancelled', message: 'timed out' })
  })

  it('fallback：非取消原因原样保留 reason（不折成 cancelled）', async () => {
    uiFormMock.impl = async () => ({ ok: false, reason: 'channel-error', message: 'transport down' })
    const res = await askExecChoiceViaBridgeOrLegacy(makeCtx(), 'mode', question, signal)
    expect(res).toEqual({ kind: 'channel-failure', reason: 'channel-error', message: 'transport down' })
  })

  it('bridge：返回 null（用户取消回填）→ channel-failure cancelled', async () => {
    bridgeMock.impl = async () => null
    const res = await askExecChoiceViaBridgeOrLegacy(makeCtx(), 'mode', question, signal)
    expect(res).toEqual({ kind: 'channel-failure', reason: 'cancelled' })
  })

  it('bridge：返回合法 FormAnswers JSON 字符串 → 解析 answered + label', async () => {
    bridgeMock.impl = async () => JSON.stringify({ mode: '计划' })
    const res = await askExecChoiceViaBridgeOrLegacy(makeCtx(), 'mode', question, signal)
    expect(res).toEqual({ kind: 'answered', label: '计划' })
  })

  it('bridge：返回非法 JSON 字符串 → non-json', async () => {
    bridgeMock.impl = async () => '{not-json'
    const res = await askExecChoiceViaBridgeOrLegacy(makeCtx(), 'mode', question, signal)
    expect(res).toEqual({ kind: 'channel-failure', reason: 'non-json' })
  })

  it('bridge：返回 JSON 但非 FormAnswers 形状 → non-json', async () => {
    bridgeMock.impl = async () => JSON.stringify(42)
    const res = await askExecChoiceViaBridgeOrLegacy(makeCtx(), 'mode', question, signal)
    expect(res).toEqual({ kind: 'channel-failure', reason: 'non-json' })
  })

  it('bridge：返回已折叠 ChoiceAskResult 对象 → 原样透传', async () => {
    bridgeMock.impl = async () => ({ kind: 'channel-failure', reason: 'host-closed' })
    const res = await askExecChoiceViaBridgeOrLegacy(makeCtx(), 'mode', question, signal)
    expect(res).toEqual({ kind: 'channel-failure', reason: 'host-closed' })
  })

  it('bridge：ChannelRpcError(cancelled) → 折叠为 cancelled（不 throw 出 gui 分支）', async () => {
    bridgeMock.impl = async () => { throw new ChannelRpcError('cancelled', 'aborted locally') }
    const res = await askExecChoiceViaBridgeOrLegacy(makeCtx(), 'mode', question, signal)
    expect(res).toEqual({ kind: 'channel-failure', reason: 'cancelled' })
  })

  it('bridge：非 cancelled 错误原样抛出（fail-fast 语义）', async () => {
    bridgeMock.impl = async () => { throw new ChannelRpcError('timeout', 'bridge timed out') }
    await expect(askExecChoiceViaBridgeOrLegacy(makeCtx(), 'mode', question, signal)).rejects.toThrow('bridge timed out')
  })
})
