import { describe, it, expect } from 'vitest'
import type {
  SessionManagerSendResult,
  SessionManagerErrorResult,
  SessionManagerSendParams,
} from './types'
import { SESSION_MANAGER_ACTIONS } from './marker'

/**
 * A8: sd-u5 协议类型形状测试（SendResult {blocked, rejected} → {messageId, accepted: true}
 * （C1 投递契约）+ 错误形状）。
 *
 * 类型级断言（@ts-expect-error 锁旧形状拒绝）+ 运行时形状断言（JSON 往返——
 * select 通道的 wire 形态正是 JSON 字符串，协议形状即 wire 契约）。
 */
describe('A8-protocol-types-vitest: SendResult 排队语义的协议形状', () => {
  it('成功形状：{messageId, accepted, willNotify}（bridge 面）与 {queued, willNotify}（marker 兼容面，MF-11 裁决）', () => {
    // willNotify（notify-once D6）注入后必红适配：optional-notifyId 的 arm 结果显式化，
    // 缺省/畸形 notifyId → willNotify:false（零完成通知）而非字段缺席
    const result: SessionManagerSendResult = { messageId: 'd-1', accepted: true, willNotify: true }
    expect(result).toEqual({ messageId: 'd-1', accepted: true, willNotify: true })
    // wire 往返（bridge invokeAction/MethodRouter result.value 通道）
    expect(JSON.parse(JSON.stringify(result))).toEqual({ messageId: 'd-1', accepted: true, willNotify: true })
    const noNotify: SessionManagerSendResult = { messageId: 'd-2', accepted: true, willNotify: false }
    expect(noNotify).toEqual({ messageId: 'd-2', accepted: true, willNotify: false })
    // marker 兼容面（SessionManagerHandler.handle 的 select respond 值）：旧形 {queued, willNotify}
    // 恢复——外部旧版 session-manager 扩展按旧契约读 queued；双面契约见 SessionManagerSendResult 注释。
    const markerReply = { queued: true, willNotify: false } satisfies { queued: boolean; willNotify: boolean }
    expect(JSON.parse(JSON.stringify(markerReply))).toEqual({ queued: true, willNotify: false })
  })

  it('旧形状 {blocked, rejected} 被类型系统拒绝', () => {
    // @ts-expect-error - 旧拒绝形状不再可赋值（sd-u5 起 busy 排队，不拒绝）
    const oldResult: SessionManagerSendResult = { blocked: true, rejected: true }
    expect(oldResult).toBeDefined()
  })

  it('部分形状 {queued: false} 同样被拒绝（queued 是字面量 true）', () => {
    // @ts-expect-error - queued: false 不在 'queued: true' 判别内
    const notQueued: SessionManagerSendResult = { queued: false }
    expect(notQueued).toBeDefined()
  })

  it('错误形状：send 同步失败走 SessionManagerErrorResult（error + hint）', () => {
    const errorResult: SessionManagerErrorResult = {
      error: 'pi process died',
      hint: 'delivery promise kept in queue; redelivery is owned by replay reconciliation (process restart / session_start delta) — do not resend the same content, it would be delivered twice',
    }
    expect(errorResult.error).toBe('pi process died')
    // [C02-3/C04-6] 首败 hint 禁 retry 话术（同正文重发 = 双投）
    expect(errorResult.hint).not.toContain('retry')
    // wire 往返：agent 在工具结果里看到的正是这两个键
    expect(Object.keys(JSON.parse(JSON.stringify(errorResult))).sort()).toEqual(['error', 'hint'])
  })

  it('send params 形状：sessionId + prompt + optional notifyId，action 集合含 send', () => {
    // notifyId 注入后必红适配（notify-once D6）：present 时须入 toEqual
    const params: SessionManagerSendParams = {
      sessionId: 's1',
      prompt: 'hello',
      notifyId: 'sm-123e4567-e89b-12d3-a456-426614174000',
    }
    expect(params).toEqual({
      sessionId: 's1',
      prompt: 'hello',
      notifyId: 'sm-123e4567-e89b-12d3-a456-426614174000',
    })
    // optional：缺省形态照旧合法（兼容判据 = 字段有无，不破坏旧调用方）
    const legacy: SessionManagerSendParams = { sessionId: 's1', prompt: 'hello' }
    expect(legacy).toEqual({ sessionId: 's1', prompt: 'hello' })
    expect(SESSION_MANAGER_ACTIONS).toContain('send')
  })
})
