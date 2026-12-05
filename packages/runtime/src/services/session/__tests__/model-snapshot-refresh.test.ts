/**
 * model-snapshot-refresh 单测：命令投递四态 → 三态结果的映射边界。
 *
 * 为什么这层值得单独测：`channel-missing` 与 `failed` 的区分直接决定自愈链是否重试
 * （前者重试必然同样失败），而 `failed` 的「dispatcher 未接线」分支是组合根时序问题的唯一
 * 显式信号（静默成功会让重试空转、把「切不过去」伪装成「切了没生效」）。
 */
import { describe, expect, it, vi } from 'vitest'
import type { SystemCommandOutcome } from '../message-dispatcher.js'
import {
  refreshModelSnapshotViaCommand,
  type SystemCommandSender,
} from '../model-snapshot-refresh.js'

const ok = (kind: SystemCommandOutcome['kind'], message?: string): SystemCommandOutcome =>
  kind === 'error' ? { kind, message: message ?? 'boom' } : { kind }

function senderReturning(outcome: SystemCommandOutcome): SystemCommandSender {
  return vi.fn(async () => outcome)
}

describe('refreshModelSnapshotViaCommand', () => {
  it('sent → refreshed（sent = handler 已返回，刷新已落定；handler 内部失败仅落扩展日志不改回执）', async () => {
    const result = await refreshModelSnapshotViaCommand(senderReturning(ok('sent')), 's1')
    expect(result).toEqual({ kind: 'refreshed' })
  })

  it('sent 时发出的命令形态是 /__taiji_refresh_models__ + 同名 requireCommand 探测', async () => {
    const sender = vi.fn(async () => ok('sent'))
    await refreshModelSnapshotViaCommand(sender, 's1')
    expect(sender).toHaveBeenCalledWith(
      's1',
      '/__taiji_refresh_models__',
      '__taiji_refresh_models__',
    )
  })

  it('extension-missing → channel-missing（命令未注册，扩展未启用）', async () => {
    const result = await refreshModelSnapshotViaCommand(senderReturning(ok('extension-missing')), 's1')
    expect(result).toEqual({ kind: 'channel-missing' })
  })

  it('pi-reclaimed → failed（会话拉不起来）', async () => {
    const result = await refreshModelSnapshotViaCommand(senderReturning(ok('pi-reclaimed')), 's1')
    expect(result).toMatchObject({ kind: 'failed' })
  })

  it('error → failed 且保留传输层原文', async () => {
    const result = await refreshModelSnapshotViaCommand(senderReturning(ok('error', 'stdin closed')), 's1')
    expect(result).toEqual({ kind: 'failed', message: 'stdin closed' })
  })

  it('sender 未接线（dispatcher 尚未装配）→ failed，不静默假装成功', async () => {
    const result = await refreshModelSnapshotViaCommand(undefined, 's1')
    expect(result.kind).toBe('failed')
    expect(result).toHaveProperty('message')
  })
})
