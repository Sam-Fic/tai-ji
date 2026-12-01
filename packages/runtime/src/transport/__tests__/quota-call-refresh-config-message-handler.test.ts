/**
 * SystemPromptTerminalMessageHandler 的 quota-call-refresh set 段契约测试（F04-3 升格）。
 *
 * 断言重点 = reply / broadcast 回写**落盘规范化值**（`{threshold}` 单字段）而非客户端
 * 原样回显：客户端夹带额外字段时，回执不得携带落盘不存在的形状（广播/store 与磁盘漂移）。
 * 越界值走错误信封不广播；损坏读回 corrupted 透传。
 *
 * configService 以闭包存储桩接（smart-context-config-message-handler.test.ts 同款形态）。
 */
import { describe, expect, it, vi } from 'vitest'
import type { WebSocket as WsType } from 'ws'
import type { ClientMessage, ServerMessage } from '@taiji/shared'
import { SystemPromptTerminalMessageHandler } from '../system-prompt-terminal-message-handler.js'
import type { SettingsHandlerContext } from '../settings-message-handler.js'

const TEST_WS = {} as never as WsType

function mockCtx() {
  const replies: ServerMessage[] = []
  const broadcasts: ServerMessage[] = []
  const errors: Array<{ code: string; message: string }> = []
  const stored = { threshold: 50 }
  const configService = {
    getQuotaCallRefreshConfig: vi.fn(() => ({ config: { ...stored }, corrupted: false })),
    setQuotaCallRefreshConfig: vi.fn((config: { threshold: number }): { ok: boolean; error?: string } => {
      stored.threshold = config.threshold
      return { ok: true }
    }),
  }
  const ctx = {
    send: vi.fn(),
    sendError: vi.fn((_ws: unknown, code: string, message: string) => errors.push({ code, message })),
    reply: vi.fn((_ws: unknown, id: string | undefined, type: string, payload: unknown) => {
      replies.push({ type, id, payload } as unknown as ServerMessage)
    }),
    broadcast: vi.fn((msg: unknown) => broadcasts.push(msg as ServerMessage)),
    nextPushId: vi.fn(() => 'push-1'),
    configService,
  }
  return { ctx: ctx as unknown as SettingsHandlerContext, replies, broadcasts, errors, configService }
}

function msg(type: ClientMessage['type'], payload: unknown, id = 'm1'): ClientMessage {
  return { type, payload, id } as unknown as ClientMessage
}

describe('SystemPromptTerminalMessageHandler quota-call-refresh set 段（F04-3 升格）', () => {
  it('config.setQuotaCallRefresh → reply/broadcast 回写规范化 {threshold}，不带客户端额外字段', async () => {
    const { ctx, replies, broadcasts, configService } = mockCtx()
    const handled = await new SystemPromptTerminalMessageHandler(ctx).handle(
      msg('config.setQuotaCallRefresh', { config: { threshold: 5, extra: 'attacker-controlled' } }),
      TEST_WS,
    )

    expect(handled).toBe(true)
    expect(configService.setQuotaCallRefreshConfig).toHaveBeenCalledWith({ threshold: 5, extra: 'attacker-controlled' })
    expect(replies).toHaveLength(1)
    expect(replies[0]).toMatchObject({ type: 'config.quotaCallRefresh', id: 'm1' })
    // 规范化：回执 config 只有 threshold（落盘形状），额外字段被剥掉
    expect(replies[0].payload).toEqual({ config: { threshold: 5 }, corrupted: false })
    expect(broadcasts).toHaveLength(1)
    expect(broadcasts[0].payload).toEqual({ config: { threshold: 5 }, corrupted: false })
  })

  it('config.setQuotaCallRefresh 越界 → 错误信封 + 零广播零 reply', async () => {
    const failing = mockCtx()
    failing.configService.setQuotaCallRefreshConfig.mockReturnValue({ ok: false, error: 'threshold out of range' })
    const handled = await new SystemPromptTerminalMessageHandler(failing.ctx).handle(
      msg('config.setQuotaCallRefresh', { config: { threshold: 99999 } }),
      TEST_WS,
    )

    expect(handled).toBe(true)
    expect(failing.errors).toHaveLength(1)
    expect(failing.errors[0].code).toBe('set_quota_call_refresh_failed')
    expect(failing.replies).toHaveLength(0)
    expect(failing.broadcasts).toHaveLength(0)
  })

  it('config.getQuotaCallRefresh → reply 透传读回形状（含 corrupted）', async () => {
    const { ctx, replies } = mockCtx()
    const handled = await new SystemPromptTerminalMessageHandler(ctx).handle(
      msg('config.getQuotaCallRefresh', {}),
      TEST_WS,
    )

    expect(handled).toBe(true)
    expect(replies[0]).toMatchObject({ type: 'config.quotaCallRefresh', id: 'm1' })
    expect(replies[0].payload).toEqual({ config: { threshold: 50 }, corrupted: false })
  })
})
