/**
 * mock transport 的 model-tiers stub 行为锚（model-tiers E9）：
 * 全局表 config.getModelTiers / setModelTiers / onModelTiers 与会话覆盖表
 * session.getModelTiers / setModelTiers / clearModelTiers 的内存态三态 view 派生同构
 * （覆盖存在即整表取代全局默认；两份都空 = empty）。真实校验/落盘归 runtime
 * services/model-tiers 域，mock 只锚 view 派生与分区语义——对偶断裂（如 set 不落分区）
 * 时本用例转红。
 */
import { describe, expect, it, vi } from 'vitest'
import { config as configMock, session as sessionMock } from '../index'

const SID = '019c0e58-7a11-7d70-bbbb-5f9d1e83a1a1'
const GLOBAL_PATH = '/mock/agent/config/model-tiers.json'
const SESSION_PATH = `/mock/ext-sessions/${SID}/model-tiers.json`
const TIERS = [
  { id: 't1', model: 'provider-a/model-x', thinkingLevel: 'high' },
  { id: 't2', model: 'provider-b/model-y', thinkingLevel: 'off' },
]

describe('mock config.modelTiers（全局默认表 stub）', () => {
  it('get 初态 empty（两份都空），path = 全局期望路径', async () => {
    const reply = await configMock.getModelTiers()
    expect(reply).toEqual({ view: { status: 'empty', source: 'none', tiers: [], path: GLOBAL_PATH } })
  })

  it('set 整表覆盖 → ok/global view 回内存深拷贝（外部改动不穿透 mock 内存态）', async () => {
    const input = structuredClone(TIERS)
    const reply = await configMock.setModelTiers(input)
    expect(reply.view).toEqual({ status: 'ok', source: 'global', tiers: TIERS, path: GLOBAL_PATH })
    input[0]!.model = 'mutated-after-call'
    const after = await configMock.getModelTiers()
    expect(after.view.status === 'ok' && after.view.tiers[0]?.model).toBe('provider-a/model-x')
  })

  it('set 清空表 → 回落 empty view', async () => {
    await configMock.setModelTiers([])
    const reply = await configMock.getModelTiers()
    expect(reply).toEqual({ view: { status: 'empty', source: 'none', tiers: [], path: GLOBAL_PATH } })
  })

  it('onModelTiers：订阅即微任务初推当前快照 + set 广播（退订后不再收）', async () => {
    const seen: Array<{ view: { status: string; source: string } }> = []
    const off = configMock.onModelTiers((p) => seen.push(p))
    await Promise.resolve()
    expect(seen).toHaveLength(1)
    await configMock.setModelTiers(TIERS)
    expect(seen).toHaveLength(2)
    expect(seen[1]!.view.status).toBe('ok')
    expect(seen[1]!.view.source).toBe('global')
    off()
    await configMock.setModelTiers([])
    expect(seen).toHaveLength(2)
  })
})

describe('mock session.modelTiers（会话覆盖表 stub，per-session 分区）', () => {
  it('无覆盖 → 继承全局默认（empty 全局态透传，source=none）', async () => {
    await configMock.setModelTiers([])
    const reply = await sessionMock.getModelTiers(SID)
    expect(reply).toEqual({ sessionId: SID, view: { status: 'empty', source: 'none', tiers: [], path: GLOBAL_PATH } })
  })

  it('无覆盖 + 全局有表 → 继承全局表（source=global，path=全局路径）', async () => {
    await configMock.setModelTiers(TIERS)
    const reply = await sessionMock.getModelTiers(SID)
    expect(reply.view).toEqual({ status: 'ok', source: 'global', tiers: TIERS, path: GLOBAL_PATH })
  })

  it('set 覆盖 → ok/session view（path=会话覆盖路径）；分区按 sid 隔离', async () => {
    await sessionMock.setModelTiers(SID, TIERS)
    const reply = await sessionMock.getModelTiers(SID)
    expect(reply).toEqual({
      sessionId: SID,
      view: { status: 'ok', source: 'session', tiers: TIERS, path: SESSION_PATH },
    })
    const other = await sessionMock.getModelTiers('019c0e58-7a11-7d70-bbbb-5f9d1e83a1a2')
    expect(other.view.status === 'ok' && other.view.source).toBe('global')
  })

  it('clear 删覆盖 → 恢复继承（回落全局 view），无覆盖时幂等返回当前 view', async () => {
    await configMock.setModelTiers(TIERS)
    await sessionMock.setModelTiers(SID, TIERS)
    const cleared = await sessionMock.clearModelTiers(SID)
    expect(cleared.view).toEqual({ status: 'ok', source: 'global', tiers: TIERS, path: GLOBAL_PATH })
    // 幂等：再 clear 一次不抛、view 语义不变
    const again = await sessionMock.clearModelTiers(SID)
    expect(again.view).toEqual({ status: 'ok', source: 'global', tiers: TIERS, path: GLOBAL_PATH })
  })
})
