/**
 * mock transport 的 quota-call-refresh set 与 runtime 规范化对偶（D4-8 升格）。
 *
 * 断言 mock 的 setQuotaCallRefresh 回写落盘规范化形状 {threshold}（剥掉客户端额外字段）——
 * 与 runtime handler 的修复后行为一致；对偶断裂时（mock 回显原对象）本用例转红。
 */
import { describe, expect, it } from 'vitest'
import { config as configMock } from '../index'

describe('mock config.setQuotaCallRefresh 规范化对偶（D4-8）', () => {
  it('set 回写只含 threshold（客户端额外字段被剥），与 runtime 一致', async () => {
    const reply = await configMock.setQuotaCallRefresh({ threshold: 5, extra: 'x' } as never)
    expect(reply).toEqual({ config: { threshold: 5 }, corrupted: false })
  })

  it('get 返回缺省阈值 50（corrupted=false），与 runtime 读侧同形', async () => {
    const reply = await configMock.getQuotaCallRefresh()
    expect(reply).toEqual({ config: { threshold: 50 }, corrupted: false })
  })

  it('set 后广播规范化 config（订阅面 = 初推当前值 + set 广播，与 runtime 订阅语义一致）', async () => {
    const seen: Array<{ cfg: { threshold: number }; corrupted: boolean }> = []
    const off = configMock.onQuotaCallRefresh((cfg, corrupted) => seen.push({ cfg, corrupted }))
    // 订阅即微任务初推当前快照（模拟 runtime sendInitialState，工厂 queueMicrotask 语义）
    await Promise.resolve()
    expect(seen).toEqual([{ cfg: { threshold: 50 }, corrupted: false }])
    await configMock.setQuotaCallRefresh({ threshold: 9, extra: 'x' } as never)
    expect(seen).toEqual([
      { cfg: { threshold: 50 }, corrupted: false },
      { cfg: { threshold: 9 }, corrupted: false },
    ])
    off()
  })
})
