// Host Bridge `models.refresh` 直发路径（C2 命令式控制：refreshModelSnapshotViaCommand
// —— set_model 失败自愈链的唯一刷新入口）。四形态对齐 workflow.control bridge 直发路径
// describe：直发成功 / 未 READY 回退旧链 / 已发帧失败不回退 / 编排缺席显式失败。
// pi 侧 handler 与 `__taiji_refresh_models__` 命令共用同一执行体（provider live-sync
// 扩展侧对拍测试）。

import { describe, expect, it, vi } from 'vitest'

import { refreshModelSnapshotViaCommand, type SystemCommandSender } from '../model-snapshot-refresh.js'

describe('models refresh bridge 直发路径（set_model 失败自愈链刷新入口）', () => {
  const SESSION = 's-model-refresh-bridge'

  function makeSender(outcome: 'sent' | 'extension-missing' = 'sent'): SystemCommandSender & ReturnType<typeof vi.fn> {
    return vi.fn(async () => ({ kind: outcome })) as unknown as SystemCommandSender & ReturnType<typeof vi.fn>
  }

  it('bridge READY → 直发 models.refresh 且不走旧命令链（refreshed = handler 已返回）', async () => {
    const sender = makeSender()
    const callPiBridge = vi.fn(async () => ({ ok: true as const, value: { refreshed: true } }))
    await expect(refreshModelSnapshotViaCommand(sender, SESSION, callPiBridge)).resolves.toEqual({
      kind: 'refreshed',
    })
    expect(callPiBridge).toHaveBeenCalledWith(SESSION, 'models.refresh', {})
    expect(sender).not.toHaveBeenCalled()
  })

  it('bridge 未 READY（{ok:false}）→ 回退旧命令链（命令名 + requireCommand 探测形态保留）', async () => {
    const sender = makeSender()
    const callPiBridge = vi.fn(async () => ({ ok: false as const }))
    await expect(refreshModelSnapshotViaCommand(sender, SESSION, callPiBridge)).resolves.toEqual({
      kind: 'refreshed',
    })
    expect(callPiBridge).toHaveBeenCalledTimes(1)
    expect(sender).toHaveBeenCalledWith(SESSION, '/__taiji_refresh_models__', '__taiji_refresh_models__')
  })

  it('旧链四态判别保留：extension-missing → channel-missing（桥接缺席时对齐既有语义）', async () => {
    const sender = makeSender('extension-missing')
    await expect(refreshModelSnapshotViaCommand(sender, SESSION, undefined)).resolves.toEqual({
      kind: 'channel-missing',
    })
  })

  it('bridge 已发帧后的失败 → failed 不回退（禁止双发；重试 set_model 即事后校验的旧约定不变）', async () => {
    const sender = makeSender()
    const callPiBridge = vi.fn(async () => {
      throw Object.assign(new Error('pi method not registered: models.refresh'), { code: 'method_unavailable' })
    })
    const outcome = await refreshModelSnapshotViaCommand(sender, SESSION, callPiBridge)
    expect(outcome.kind).toBe('failed')
    if (outcome.kind === 'failed') {
      expect(outcome.message).toContain('models refresh bridge call failed')
      expect(outcome.message).toContain('pi method not registered')
    }
    expect(sender).not.toHaveBeenCalled()
  })

  it('编排缺席（sender undefined）→ 显式 failed（假装成功会让重试空转，伪装成「切了但没生效」）', async () => {
    await expect(refreshModelSnapshotViaCommand(undefined, SESSION, undefined)).resolves.toEqual({
      kind: 'failed',
      message: 'message dispatcher not assembled',
    })
  })
})
