/**
 * Client UUID ↔ user entry ID mapping。
 *
 * Establishes clientUuid ↔ userEntryId mapping for taiji session metadata
 * preservation across sessions.
 *
 * Mechanism (no pi source modification, pure extension hooks):
 *  1. taiji appends HTML comment marker `<!--taiji:msg:<uuid>-->` to prompt text
 *     (uuid is the full user message id from appendUser, formatted as `u-<36hex>`).
 *  2. `input` hook intercepts prompts with source==='rpc', strips the marker
 *     (LLM doesn't see the transformed content beyond the transform), and stores
 *     the uuid in the pending slot.
 *  3. `identity-bind` 的 user `message_end` 替换钩子取走该 uuid 写进消息体
 *     `taijiMsgId`（durable key，随 pi 落盘的 entry 持久化）——旧形态经
 *     `pi.appendEntry("taiji.client-msg-id", ...)` custom entry 写映射的整条路径已退役
 *     （writeMapping / flush / awaitingUserPersist 三重安全网一并删除）。
 *
 * 旧文件兼容读（旧版扩展写下的 `taiji.client-msg-id` custom entry）保留在 runtime
 * entry-tree-builder 的 clientUuidMap 构建处；本模块只写新形态、不读旧形态。
 *
 * Degradation strategy: any hook error → pi runner's try/catch swallows it,
 * mapping is missing, and taiji degrades to textToSegments (split by plain text).
 * Missing mapping doesn't affect the agent main flow.
 *
 * Same package shape as @zhushanwen/pi-system-prompt (extensions/taiji/system-prompt/):
 * TypeScript source with no build step, bundled as a builtin extension by
 * scripts/bundle-extensions.mjs. Runtime dependency: @zhushanwen/pi-extension-logger
 * (inlined into the builtin bundle at bundle time; pi remains a peer dep).
 */

import type { ExtensionAPI, InputEvent } from '@earendil-works/pi-coding-agent'
import { getLogger } from '@zhushanwen/pi-extension-logger'

const logger = getLogger('taiji-client-msg-id-mapper')

// uuid = appendUser 生成的 user message id（`u-` + 36 字符 hex uuid，共 38 字符）。
// 与 shared SegmentsMetadataEntry.clientUuid 严格一致（同 appendUser 返回值）：
// identity-bind 写进消息体的 taijiMsgId = segments.json 的 clientUuid key，
// entry-tree-builder 据此精确回填 segments（无前缀转换、无双 source of truth）。
//
// m1 修复：拆两个正则。TAG_MATCH 非全局，用于 .match 提取第一个 uuid 捕获组（input hook
// 只需首个 pending uuid）；TAG_STRIP 全局，用于 .replace 剥离所有残留标记（防并发/重试
// 场景多个标记拼接在同一 prompt 末尾时只剥掉第一个）。两正则分离避免 g 标志的 lastIndex
// 状态污染（String.match 与全局 exec 混用易踩坑）。
// [双侧同构字面量] 标记格式 SSOT = 本文件（marker 由 taiji 发送侧注入、本扩展剥离）：
// runtime 侧 clientUuid 提取正则（原 message-dispatcher.publishSkillNotices，A2 后随
// 编排提取迁至 skill-notice-publisher.ts 的 MSG_ID_TAG_RE）与本文件同构字面量，
// 两侧禁单侧修改（收敛 shared 不可行——extension 独立发布体系不依赖 @taiji/shared）。
const TAG_MATCH = /<!--taiji:msg:(u-[0-9a-fA-F-]{36})-->/
const TAG_STRIP = /<!--taiji:msg:u-[0-9a-fA-F-]{36}-->/g

/**
 * 待处理的 client uuid（input hook 抓到标记后写入，identity-bind 的 user `message_end`
 * 替换钩子取走即清）。
 *
 * 模块级而非 registration 闭包：两个模块（msg-id-mapper 的 input 钩子 / identity-bind 的
 * message_end 钩子）经此槽交接，而 pi 进程内扩展装配只有一个实例（index.ts default 同
 * 时注册两者）——同 msg-id-mapper 原有「单实例」前提，不引入第二份状态。
 */
let pendingClientUuid: string | undefined = undefined

/** 提取 prompt 里首个标记的 client uuid；无标记 → undefined。 */
function extractClientUuid(text: string): string | undefined {
  return text.match(TAG_MATCH)?.[1]
}

/**
 * 取走并清空待处理的 client uuid（identity-bind 的 user `message_end` 钩子调用）。
 *
 * 取后即清 = 幂等：同一 user 消息二次 message_end（pi 重试路径）第二次取到 undefined，
 * 由 identity-bind 的「已有 taijiMsgId 不覆盖」分支兜住，不会产出第二个 durable key。
 */
export function takePendingClientUuid(): string | undefined {
  const uuid = pendingClientUuid
  pendingClientUuid = undefined
  return uuid
}

/** 测试专用：清空待处理槽（跨用例隔离）。 */
export function __resetPendingClientUuidForTest(): void {
  pendingClientUuid = undefined
}

export function registerMsgIdMapper(pi: ExtensionAPI): void {
  // input hook：拦截 taiji 发来的 prompt（source === 'rpc'），剥离标记。
  // 非 rpc（interactive/extension）输入不含标记，直接 continue。
  pi.on('input', (event: InputEvent) => {
    try {
      if (event.source !== 'rpc') return { action: 'continue' as const }
      const clientUuid = extractClientUuid(event.text)
      if (!clientUuid) return { action: 'continue' as const }
      pendingClientUuid = clientUuid
      // transform 后 LLM 看到的是剥离了标记的纯文本。
      // TAG_STRIP 全局替换：防多个标记残留时只剥掉第一个（m1 修复）。
      return { action: 'transform' as const, text: event.text.replace(TAG_STRIP, '').trimEnd() }
    } catch (err) {
      // 吞错，不阻断主流程（pi runner 也会 try/catch，但显式兜底避免意外 return）：
      // 吞错只丢该条 clientUuid（durable key 退化为 `m-<uuid>`），对话不受影响。
      logger.error('input hook error', { detail: String(err) })
      return undefined
    }
  })
}
