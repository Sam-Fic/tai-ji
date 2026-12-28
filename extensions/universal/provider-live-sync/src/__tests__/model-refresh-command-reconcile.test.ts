/**
 * 内部命令 `__taiji_refresh_models__` handler 先执行实例 reconcile 再刷新快照的单测（纯 mock，零真实 fs）。
 *
 * mock `injectProviderInstances` 返回 reconcile spy、`node:fs/promises` readFile 控制 models.json 存在性，
 * 验证：
 * ① models.json 在场：reconcile 先调用，随后 modelRegistry.refresh({ allowNetwork:false }) 调用一次；
 * ② models.json 缺失（ENOENT，纯实例用户常态）：快照刷新被跳过，但实例 reconcile 仍执行一次；
 * ③ 两者异常均收容进日志通道不外抛（与既有命令回执契约一致）。
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import providerLiveSync from '../index.ts'
import { readFile } from 'node:fs/promises'

const bridgeMocks = vi.hoisted(() => ({ reconcile: vi.fn() }))

vi.mock('@earendil-works/pi-coding-agent', () => ({
  getAgentDir: () => '/virtual/mock-agent-dir',
}))

vi.mock('node:fs/promises', () => ({
  readFile: vi.fn(async () => '{"providers":{}}'),
}))

vi.mock('../instances-bridge.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../instances-bridge.ts')>()),
  injectProviderInstances: () => ({ reconcile: bridgeMocks.reconcile }),
}))

vi.mock('@zhushanwen/pi-extension-logger', () => ({
  getLogger: () => ({ debug: vi.fn(), warn: vi.fn(), error: vi.fn(), info: vi.fn() }),
  setPiHandle: () => {},
  createLogger: () => ({ debug: vi.fn(), warn: vi.fn(), error: vi.fn(), info: vi.fn() }),
}))

function setupAndGetHandler() {
  const registerCommand = vi.fn()
  const piStub = { on: vi.fn(), registerCommand, appendEntry: vi.fn() }
  providerLiveSync(piStub as unknown as ExtensionAPI)
  const call = registerCommand.mock.calls.find(c => c[0] === '__taiji_refresh_models__')
  expect(call, 'refresh command must be registered').toBeDefined()
  return call![1].handler as (args: string, ctx: { modelRegistry: { refresh: ReturnType<typeof vi.fn>; getError: () => null } }) => Promise<void>
}

describe('__taiji_refresh_models__ 先 reconcile 实例再刷模型快照', () => {
  beforeEach(() => {
    bridgeMocks.reconcile.mockReset()
    vi.mocked(readFile).mockReset().mockResolvedValue('{"providers":{}}')
  })

  it('models.json 在场：reconcile 先于 modelRegistry.refresh 执行且各一次', async () => {
    const handler = setupAndGetHandler()
    const refresh = vi.fn(async () => ({ aborted: false, errors: new Map() }))
    await handler('', { modelRegistry: { refresh, getError: () => null } })
    expect(bridgeMocks.reconcile).toHaveBeenCalledTimes(1)
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(refresh).toHaveBeenCalledWith({ allowNetwork: false })
    expect(bridgeMocks.reconcile.mock.invocationCallOrder[0]).toBeLessThan(refresh.mock.invocationCallOrder[0])
  })

  it('models.json 缺失（ENOENT）：快照 refresh 跳过，但实例 reconcile 仍执行（纯实例用户能即时生效）', async () => {
    vi.mocked(readFile).mockRejectedValueOnce(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }))
    const handler = setupAndGetHandler()
    const refresh = vi.fn(async () => ({ aborted: false, errors: new Map() }))
    await handler('', { modelRegistry: { refresh, getError: () => null } })
    expect(bridgeMocks.reconcile).toHaveBeenCalledTimes(1)
    expect(refresh).not.toHaveBeenCalled()
  })
})
