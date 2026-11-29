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
})
