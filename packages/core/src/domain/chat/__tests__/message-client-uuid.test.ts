/**
 * issueMessageClientUuid 发号器单测（P-06-03 wave-2.5）：发号器与 shared 谓词的
 * 「产生集 = 判定集」对账（identity-analysis §2.3 指定的唯一机器对账点）+ 发号面单点
 * 消费（appendUser 缺省 id 经同一发号器）。
 *
 * 运行：cd packages/core && npx vitest run src/domain/chat/__tests__/message-client-uuid.test.ts
 */
import { describe, it, expect } from 'vitest'
import { issueMessageClientUuid } from '../message-client-uuid'
import { MESSAGE_ID_UUID_SEGMENT } from '@taiji/shared'
import { createChatStore } from '../store'

/** `u-<uuid>` 形态判定（与发号器 issueMessageClientUuid 构成产生集 = 判定集对账）：
 *  shared 谓词已随消息身份契约换源退役（message-identity isMessageId 只认裸 uuid），
 *  协议层 clientUuid 仍是 `u-<uuid>` 词形——L4 协议 messageId 换源前，判定面在本测试内
 *  与发号器同文件对账（uuid 段仍取 shared 单源常量构造，禁手写模式段）。 */
const CLIENT_UUID_RE = new RegExp(`^u-${MESSAGE_ID_UUID_SEGMENT}$`)
const isMessageClientUuid = (value: unknown): value is string =>
  typeof value === 'string' && CLIENT_UUID_RE.test(value)

describe('issueMessageClientUuid ↔ isMessageClientUuid 对账（产生集 = 判定集）', () => {
  it('连续 N 次签发恒过谓词（wire 三签发入口同谓词 fail-closed，发号器输出必收）', () => {
    const N = 200
    for (let i = 0; i < N; i += 1) {
      const id = issueMessageClientUuid()
      expect(isMessageClientUuid(id), `issue#${i} → ${id}`).toBe(true)
    }
  })
  it('签发恒唯一（同进程连续签发零重复）', () => {
    const seen = new Set(Array.from({ length: 500 }, () => issueMessageClientUuid()))
    expect(seen.size).toBe(500)
  })
})

describe('发号面单点消费', () => {
  it('store.appendUser 缺省 id 经发号器签发（u-<uuid> 形态，过同一谓词）', () => {
    const store = createChatStore()
    const id = store.appendUser('sess-uuid-issuer', [{ type: 'text', text: '乐观气泡' }])
    expect(isMessageClientUuid(id)).toBe(true)
  })
})
