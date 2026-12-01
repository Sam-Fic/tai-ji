import { randomUuid } from '../../utils/random-uuid.js'

/**
 * 消息身份 clientUuid 发号器（P-06-03 wave-2.5 单点收口）：`u-<randomUuid()>` 形态，
 * 与 shared 的 `isMessageClientUuid` 谓词构成「产生集 = 判定集」契约（runtime WS 三签发
 * 入口按同一谓词 fail-closed）。core 内所有新消息身份（乐观气泡 id = 内核条目 id =
 * 出站标记身份源）一律经本函数签发，禁再手拼 `u-${randomUuid()}` 模板串。
 *
 * 随机源走 core 唯一入口 randomUuid（secure-context 安全包装——移动壳 LAN http 下
 * crypto.randomUUID 缺席，fallback 手拼 RFC 4122 v4，输出恒为小写规范 8-4-4-4-12）。
 */
export function issueMessageClientUuid(): string {
  return `u-${randomUuid()}`
}
