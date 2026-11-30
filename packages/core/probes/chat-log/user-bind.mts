/**
 * chat-log I3（轻量）：user 消息绑定（docs/chat-log/acceptance.md I3 行）。
 *
 * 三形态（design.md 契约要点 6 / api.md「消息体字段」节 / L46），全部走真实模块：
 * ① 带 `<!--taiji:msg:u-…-->` 标记的 prompt → msg-id-mapper `input` 钩子提取 clientUuid
 *    → user `message_end` 替换钩子写 `taijiMsgId = clientUuid`（与乐观气泡 key 同值）→
 *    `message_end` 记录的 durableKey 同值、`agent_end` 后 piEntryId 回填；
 * ② 无标记的工具直发 user 消息 → `m-<uuid>`（durable key 与 clientUuid 无关，分区内唯一）；
 * ③ 旧文件（含 `taiji.client-msg-id` custom entry）→ runtime 种子路径兼容读仍建
 *    clientUuid 映射（新文件走消息体 taijiMsgId，零 custom entry）。
 *
 * 跨包直读（既有先例 = core `apply-entry-merged.test.ts` 对 runtime 源文件的 live≡reload
 * 等价性验证）：extension 源经 `extensions/taiji/host-internals/src/` 相对路径驱动真实
 * 钩子（pi SDK 是 peer dep，`import type` 编译期擦除；logger 依赖从扩展自身 node_modules
 * 解析）；runtime 的种子兼容读经 `packages/runtime/src/infra/pi/entry-tree-builder.ts`。
 * 探针不进任何包的门禁文件清单（probes/ 由 acceptance 按需执行）。
 *
 * 运行：cd packages/core && node --import tsx probes/chat-log/user-bind.mts
 * 成功标记：USER_BIND_OK
 */
import { effectScope } from 'vue'
import { createChatStore } from '../../src/domain/chat/store'
import type { ChatStoreInstance } from '../../src/domain/chat/store'
import type { PiEntry, ServerMessage } from '@taiji/shared'
import { clearBindRecordState } from '../../src/domain/chat/effects/bind-record'
// host-internals 真实钩子（input / message_end 替换 / agent_end）
import registerExtension from '../../../../extensions/taiji/host-internals/src/index.ts'
import { __resetPendingClientUuidForTest } from '../../../../extensions/taiji/host-internals/src/msg-id-mapper.ts'
// runtime 种子兼容读（旧文件 taiji.client-msg-id custom entry）
import { rebuildHistoryFromEntries } from '../../../runtime/src/infra/pi/entry-tree-builder.js'
import type { PiSessionEntry } from '../../../runtime/src/infra/pi/pi-protocol.js'
import { assertEqual, assertTrue, fail, markers, rec } from './_lib.mts'

const SID = 's-i3-user-bind'
const CLIENT_UUID = 'u-123e4567-e89b-12d3-a456-426614174000'
const MARKER = `<!--taiji:msg:${CLIENT_UUID}-->`
const M_PREFIX_RE = /^m-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

// ── 扩展钩子驱动（结构化 pi 桩，与 host-internals 自身单测同款最小桩）──────────
interface Harness {
  input: (text: string, source?: string) => { action?: string; text?: string } | undefined
  messageEnd: (message: Record<string, unknown>) => { message?: { taijiMsgId?: string } } | undefined
  agentEnd: (messages: Record<string, unknown>[], branch: Array<{ type: string; id: string; message?: unknown }>) => void
}

function createHarness(): Harness {
  const handlers = new Map<string, ((event: unknown, ctx?: unknown) => unknown)[]>()
  const pi = {
    registerCommand: () => {},
    on: (event: string, handler: (e: unknown, ctx?: unknown) => unknown) => {
      const list = handlers.get(event) ?? []
      list.push(handler)
      handlers.set(event, list)
      return () => {}
    },
  } as unknown as Parameters<typeof registerExtension>[0]
  registerExtension(pi)
  const fire = (event: string, payload: unknown, ctx?: unknown): unknown => handlers.get(event)![0]!(payload, ctx)
  return {
    input: (text, source = 'rpc') =>
      fire('input', { type: 'input', text, source }) as { action?: string; text?: string } | undefined,
    messageEnd: (message) =>
      fire('message_end', { type: 'message_end', message }) as { message?: { taijiMsgId?: string } } | undefined,
    agentEnd: (messages, branch) =>
      void fire(
        'agent_end',
        { type: 'agent_end', messages },
        { sessionManager: { getBranch: () => branch } } as unknown as never,
      ),
  }
}

/** user message entry（durableKey 经消息体 taijiMsgId 派生，与 runtime handleMessageEnd 同形）。 */
function userEntry(taijiMsgId: string, text: string): PiEntry {
  return {
    type: 'message',
    parentId: null,
    timestamp: new Date(1_700_000_000_000).toISOString(),
    message: { role: 'user', content: [{ type: 'text', text }], timestamp: 1_700_000_000_000, taijiMsgId },
  } as unknown as PiEntry
}

function messageEndFrame(key: string, durableKey: string, entry: PiEntry, seq: number): ServerMessage {
  return rec(SID, 'message.message_end', seq, 1, { key, durableKey, entry })
}

function bindFrame(durableKey: string, piEntryId: string, seq: number): ServerMessage {
  return rec(SID, 'message.bind', seq, 1, { durableKey, piEntryId, source: 'agent-end' })
}

function messagesOf(store: ChatStoreInstance) {
  return store.messages.value.get(SID)?.value ?? []
}

const scope = effectScope(true)
const store = scope.run(() => createChatStore())!
clearBindRecordState(SID)

try {
  const harness = createHarness()

  // ── ① 带标记 prompt：input 提取 clientUuid → message_end 写 taijiMsgId ──
  __resetPendingClientUuidForTest()
  const transformed = harness.input(`做这个任务 ${MARKER}`)
  assertEqual(transformed?.action, 'transform', '① input 钩子走 transform（剥离标记）')
  assertEqual(transformed?.text, '做这个任务', '① 标记已从 prompt 剥离（LLM 看不到）')

  // 消息体经替换钩子后带 taijiMsgId = clientUuid（与乐观气泡 key 同值）
  const replaced = harness.messageEnd({ role: 'user', content: [{ type: 'text', text: '做这个任务' }] })
  assertEqual(replaced?.message?.taijiMsgId, CLIENT_UUID, '① message_end 替换钩子写 taijiMsgId = clientUuid')

  // 记录 durableKey 同值 → store 投影出的消息 durableKey 同值
  store.applyMessageEvent(SID, messageEndFrame(CLIENT_UUID, CLIENT_UUID, userEntry(CLIENT_UUID, '做这个任务'), 1))
  const marked = messagesOf(store).find((m) => m.durableKey === CLIENT_UUID)
  assertTrue(marked !== undefined, '① message_end 记录的 durableKey = clientUuid（与乐观气泡 key 同值）')

  // agent_end 帧附 taijiEntryId → runtime 产 bind → piEntryId 回填
  const userMessage = { role: 'user', content: [], taijiMsgId: CLIENT_UUID }
  harness.agentEnd([userMessage], [{ type: 'message', id: 'e-user-1', message: userMessage }])
  assertEqual((userMessage as { taijiEntryId?: string }).taijiEntryId, 'e-user-1', '① agent_end 钩子按对象身份补齐 taijiEntryId')
  store.applyMessageEvent(SID, bindFrame(CLIENT_UUID, 'e-user-1', 2))
  assertEqual(messagesOf(store).find((m) => m.durableKey === CLIENT_UUID)?.piEntryId, 'e-user-1', '① agent_end 后 piEntryId 回填')

  // ── ② 无标记的工具直发 user 消息 → m-<uuid> ──────────────────────────
  __resetPendingClientUuidForTest()
  const unmarked = harness.messageEnd({ role: 'user', content: [{ type: 'text', text: 'injected by tool' }] })
  const unmarkedKey = unmarked?.message?.taijiMsgId ?? ''
  assertTrue(M_PREFIX_RE.test(unmarkedKey), `② 无标记 user 消息 durableKey = m-<uuid>（实际 ${unmarkedKey}）`)

  store.applyMessageEvent(SID, messageEndFrame(unmarkedKey, unmarkedKey, userEntry(unmarkedKey, 'injected by tool'), 3))
  const direct = messagesOf(store).find((m) => m.durableKey === unmarkedKey)
  assertTrue(direct !== undefined, '② 工具直发 user 消息的记录 durableKey = m-<uuid>')
  // 两条 user 消息的 durableKey 互不相同（分区内至多一次）
  assertTrue(unmarkedKey !== CLIENT_UUID, '② 两条 user 消息 durableKey 不相交')

  // ── ③ 旧文件（含 taiji.client-msg-id custom entry）种子路径兼容读 ──────
  const legacyEntries: PiSessionEntry[] = [
    {
      type: 'message',
      id: 'legacy-user-1',
      parentId: null,
      timestamp: '2026-07-25T10:00:00.000Z',
      message: { role: 'user', content: [{ type: 'text', text: 'legacy prompt' }], timestamp: 1_700_000_000_000 },
    },
    {
      type: 'custom',
      customType: 'taiji.client-msg-id',
      id: 'legacy-custom-1',
      parentId: 'legacy-user-1',
      timestamp: '2026-07-25T10:00:00.100Z',
      data: { clientUuid: 'uuid-legacy', userEntryId: 'legacy-user-1' },
    },
  ]
  const { clientUuidMap } = rebuildHistoryFromEntries(legacyEntries, null)
  assertEqual(clientUuidMap.get('legacy-user-1'), 'uuid-legacy', '③ 旧文件 custom entry 兼容读仍建 clientUuid 映射')

  // 新文件（零 custom entry）走消息体 taijiMsgId
  const newEntries: PiSessionEntry[] = [
    {
      type: 'message',
      id: 'new-user-1',
      parentId: null,
      timestamp: '2026-07-25T10:00:00.000Z',
      message: {
        role: 'user',
        content: [{ type: 'text', text: 'new prompt' }],
        timestamp: 1_700_000_000_000,
        taijiMsgId: CLIENT_UUID,
      },
    },
  ]
  assertEqual(rebuildHistoryFromEntries(newEntries, null).clientUuidMap.get('new-user-1'), CLIENT_UUID, '③ 新文件走消息体 taijiMsgId（零 custom entry）')

  // 旧文件投影侧：custom entry 是 no-op（不进对话流），user 消息照常
  const legacyMessages = rebuildHistoryFromEntries(legacyEntries, null).messages
  assertEqual(legacyMessages.length, 1, '③ 旧文件 custom entry 不进对话流（reducer no-op）')
  assertEqual(legacyMessages[0]!.role, 'user', '③ 旧文件 user 消息照常投影')

  clearBindRecordState(SID)
  markers('USER_BIND_OK')
} catch (e) {
  clearBindRecordState(SID)
  fail(e instanceof Error ? e.message : String(e))
} finally {
  scope.dispose()
}
