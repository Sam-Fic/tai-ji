/**
 * provider-live-sync 测试的 session_start 驱动共用件（catalog-bridge 与 model-sync 的
 * 同款夹具）。
 *
 * 启动扩展并注入 fake modelRegistry 会话 ctx（session_start 同步用例的共同骨架）：
 * 捕获 session_start handler、以 `{ refresh, getError }` spy 的 ctx 调用它（handler
 * 为 async——harness await 其完成，断言在同步链落定后进行）。`piStub` = 各测试文件
 * 特有的 pi 宿主面（appendEntry / registerProvider 等 spy）。
 *
 * `registerCommand` 兜底：扩展工厂现在会注册按需刷新内部命令（REFRESH_MODELS_COMMAND），
 * 而各测试文件的 piStub 只桩自己关心的宿主面——缺该方法会让工厂直接抛 TypeError，把
 * 「测试桩不全」伪装成「同步链异常」。因此 harness 统一补一个可断言的 registerCommand spy
 * （已是 vi.fn 的调用方可通过 piStub 覆盖）。
 */
import { expect, vi } from 'vitest'
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import providerLiveSync from '../index.ts'

export type SessionStartHarness = {
  refresh: ReturnType<typeof vi.fn>
  getError: ReturnType<typeof vi.fn>
  on: ReturnType<typeof vi.fn>
  registerCommand: ReturnType<typeof vi.fn>
}

/** 启动扩展并触发一次 session_start（await 同步链完整落地）。 */
export async function startWithRegistryCtx<T extends Record<string, unknown>>(
  piStub: T,
): Promise<SessionStartHarness> {
  const refresh = vi.fn(async () => ({ aborted: false, errors: new Map() }))
  const getError = vi.fn(() => null)
  const ctx = { modelRegistry: { refresh, getError } }
  const on = vi.fn()
  const registerCommand = vi.fn()
  providerLiveSync({ ...piStub, on, registerCommand } as unknown as ExtensionAPI)
  const handler = on.mock.calls.find((call) => call[0] === 'session_start')?.[1] as
    | ((event: unknown, sessionCtx: unknown) => Promise<void> | void)
    | undefined
  expect(handler).toBeTypeOf('function')
  await handler?.({ type: 'session_start' }, ctx)
  return { refresh, getError, on, registerCommand }
}

/** 取出扩展注册的按需刷新命令 handler（不存在则断言失败，防静默漏注册）。 */
export function refreshCommandHandler(
  registerCommand: ReturnType<typeof vi.fn>,
): (args: string, ctx: { modelRegistry: unknown }) => Promise<void> {
  const call = registerCommand.mock.calls.find(
    (entry) => entry[0] === '__taiji_refresh_models__',
  )
  expect(call, 'refresh command must be registered').toBeDefined()
  return call?.[1]?.handler as (args: string, ctx: { modelRegistry: unknown }) => Promise<void>
}
