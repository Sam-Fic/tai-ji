/**
 * chat-log I2（轻量）：bind 边界（docs/chat-log/acceptance.md I2 行）。
 *
 * 五条边界（api.md「协议帧」表 `message.bind` 行 + design.md 契约要点 6），全部经真实
 * chat store 的 `applyMessageEvent` 驱动（不 mock 内部实现）：
 * ① `message_end` 帧无 `taijiMsgId`（host-internals 未装 / 旧版）→ durableKey 缺省 +
 *    warn 一次，不按 timestamp / responseId / 正文猜；
 * ② `agent_end` 帧某消息无 `taijiEntryId`（身份查找零命中）→ runtime 不产 bind + warn
 *    ——本探针在 runtime 侧已由 event-adapter 单测覆盖，此处复核消费侧「无 bind 时消息
 *    的 piEntryId 恒缺省」的终态；
 * ③ 同 durableKey 第二个不同 piEntryId → 拒绝后者 + warn（不覆盖）；
 * ④ 同 durableKey 同值重复 bind → no-op；
 * ⑤ bind 先于其 `message_end` 记录到达 → 进待缺索引，记录到达后应用（无定时器）。
 *
 * 运行：cd packages/core && node --import tsx probes/chat-log/bind-conflict.mts
 * 成功标记：BIND_GUARD_OK
 */
import { effectScope } from 'vue'
import { createChatStore } from '../../src/domain/chat/store'
import type { ChatStoreInstance } from '../../src/domain/chat/store'
import type { PiEntry, ServerMessage } from '@taiji/shared'
import {
  __clearBindRecordStateForTest,
  clearBindRecordState,
} from '../../src/domain/chat/effects/bind-record'
import { assertEqual, assertTrue, fail, markers, rec } from './_lib.mts'

const SID = 's-i2-bind'
const USER_KEY = 'u-123e4567-e89b-12d3-a456-426614174000'

/** user message entry（taijiMsgId 可缺省——① 的旧版形态）。 */
function userEntry(taijiMsgId: string | undefined, text = 'hi'): PiEntry {
  return {
    type: 'message',
    parentId: null,
    timestamp: new Date(1_700_000_000_000).toISOString(),
    message: {
      role: 'user',
      content: [{ type: 'text', text }],
      timestamp: 1_700_000_000_000,
      ...(taijiMsgId !== undefined ? { taijiMsgId } : {}),
    },
  } as unknown as PiEntry
}

function bindFrame(durableKey: string, piEntryId: string, seq: number): ServerMessage {
  return rec(SID, 'message.bind', seq, 1, { durableKey, piEntryId, source: 'agent-end' })
}

/** 收集 console.warn（含内容），返回恢复函数。 */
function captureWarn(): { calls: string[]; restore: () => void } {
  const calls: string[] = []
  const original = console.warn
  console.warn = (...args: unknown[]) => {
    calls.push(args.map((a) => String(a)).join(' '))
  }
  return { calls, restore: () => { console.warn = original } }
}

function makeStore(): { store: ChatStoreInstance; dispose: () => void } {
  const scope = effectScope(true)
  const store = scope.run(() => createChatStore())!
  return { store, dispose: () => scope.stop() }
}

function messagesOf(store: ChatStoreInstance) {
  return store.messages.value.get(SID)?.value ?? []
}

const scope = makeStore()
const store = scope.store
__clearBindRecordStateForTest()

try {
  // ── ① durableKey 缺省 + warn 一次（不猜）─────────────────────────────
  {
    const warn = captureWarn()
    store.applyMessageEvent(SID, rec(SID, 'message.message_end', 1, 1, {
      key: 'u-legacy-1',
      entry: userEntry(undefined, 'legacy one'),
    }))
    store.applyMessageEvent(SID, rec(SID, 'message.message_end', 2, 1, {
      key: 'u-legacy-2',
      entry: userEntry(undefined, 'legacy two'),
    }))
    const bindWarns = warn.calls.filter((c) => c.includes('without durableKey'))
    warn.restore()

    const msgs = messagesOf(store)
    assertEqual(msgs.length, 2, '① 两条旧版 user 消息照常入流')
    assertTrue(msgs.every((m) => m.durableKey === undefined), '① durableKey 缺省（不猜）')
    assertTrue(msgs.every((m) => m.piEntryId === undefined), '① piEntryId 不回填')
    assertEqual(bindWarns.length, 1, '① warn 恰好一次（两条消息只报一次）')
    assertTrue(bindWarns[0]!.includes('no timestamp/responseId/content guessing'), '① warn 文案声明不猜')
  }

  // ── ② 零命中形态：无 bind 到达 → piEntryId 恒缺省 ────────────────────
  {
    const warn = captureWarn()
    store.applyMessageEvent(SID, rec(SID, 'message.message_end', 3, 1, {
      key: USER_KEY,
      durableKey: USER_KEY,
      entry: userEntry(USER_KEY, 'bound but no bind'),
    }))
    warn.restore()
    const msgs = messagesOf(store)
    assertTrue(msgs.every((m) => m.piEntryId === undefined), '② 无 bind 时 piEntryId 恒缺省')
  }

  // ── ③ 同 durableKey 第二个不同 piEntryId → 拒绝后者 + warn ───────────
  {
    const warn = captureWarn()
    store.applyMessageEvent(SID, bindFrame(USER_KEY, 'e-first', 4))
    store.applyMessageEvent(SID, bindFrame(USER_KEY, 'e-second', 5))
    const rejectWarns = warn.calls.filter((c) => c.includes('bind rejected'))
    warn.restore()

    const target = messagesOf(store).find((m) => m.durableKey === USER_KEY)
    assertEqual(target?.piEntryId, 'e-first', '③ 已绑定值不被覆盖')
    assertEqual(rejectWarns.length, 1, '③ 拒绝 warn 恰好一次')
    assertTrue(rejectWarns[0]!.includes('e-second'), '③ warn 带被拒绝的 piEntryId')
  }

  // ── ④ 同 durableKey 同值重复 bind → no-op ───────────────────────────
  {
    const warn = captureWarn()
    const before = messagesOf(store).find((m) => m.durableKey === USER_KEY)
    store.applyMessageEvent(SID, bindFrame(USER_KEY, 'e-first', 6))
    const after = messagesOf(store).find((m) => m.durableKey === USER_KEY)
    warn.restore()

    assertTrue(before === after, '④ 同值重复 bind 无新 commit（对象身份不变）')
    assertEqual(after?.piEntryId, 'e-first', '④ 同值幂等')
    assertEqual(warn.calls.length, 0, '④ 同值重复不 warn')
  }

  // ── ⑤ bind 先于 message_end 到达 → 待缺索引，记录到达后应用 ───────────
  {
    const EARLY_KEY = 'u-999e4567-e89b-12d3-a456-426614174000'
    const warn = captureWarn()
    store.applyMessageEvent(SID, bindFrame(EARLY_KEY, 'e-early', 7))
    assertEqual(messagesOf(store).filter((m) => m.durableKey === EARLY_KEY).length, 0, '⑤ bind 先到时消息未场、无投影变化')
    store.applyMessageEvent(SID, rec(SID, 'message.message_end', 8, 1, {
      key: EARLY_KEY,
      durableKey: EARLY_KEY,
      entry: userEntry(EARLY_KEY, 'late message'),
    }))
    const applied = messagesOf(store).find((m) => m.durableKey === EARLY_KEY)
    assertEqual(applied?.piEntryId, 'e-early', '⑤ message_end 到达后 bind 应用')
    // 索引已清理：再收到同值 bind 走 no-op
    store.applyMessageEvent(SID, bindFrame(EARLY_KEY, 'e-early', 9))
    warn.restore()
    assertEqual(warn.calls.filter((c) => c.includes('bind rejected')).length, 0, '⑤ 索引清理后同值 bind 无拒绝 warn')
  }

  clearBindRecordState(SID)
  markers('BIND_GUARD_OK')
} catch (e) {
  clearBindRecordState(SID)
  fail(e instanceof Error ? e.message : String(e))
} finally {
  scope.dispose()
}
