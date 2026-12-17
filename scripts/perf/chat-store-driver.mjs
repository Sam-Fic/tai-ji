/**
 * [frontend-incremental T2-T6 共享驱动] chat store 真实实例驱动帮手（tsx import packages/core 源码）。
 *
 * 驱动形态 = store-incremental-projection.test.ts / property-model.mts 单测同款：
 * effectScope 内 createChatStore 真实工厂（零 mock、零 pinia——store factory 不依赖 pinia），
 * 消息基线与 hint/confirmation 帧构造逐字对齐单测。探针只读对外可观察事实
 * （分区引用 / testInternals 折叠状态诊断口 / getMessages 投影）。
 */
import { effectScope, watch } from 'vue'
import { createChatStore } from '../../packages/core/src/domain/chat/store.ts'
import { provideDevMode } from '../../packages/core/src/platform/dev-mode.ts'

/** 解析 --key value 形态命令行参数（缺省回落 default）。 */
export function parseArgs(argv, defaults) {
  const args = { ...defaults }
  for (let i = 2; i < argv.length; i += 1) {
    const key = argv[i]
    if (!key.startsWith('--')) continue
    const value = argv[i + 1]
    if (value === undefined || value.startsWith('--')) continue
    args[key.slice(2)] = value
    i += 1
  }
  return args
}

/** effectScope 内建真实 chat store（单测同款）。 */
export function makeStore() {
  provideDevMode(false) // 快照不一致走 warn 而非 throw（探针容错口径与单测一致）
  const scope = effectScope(true)
  const store = scope.run(() => createChatStore())
  return { store, dispose: () => scope.stop() }
}

let ordinalSeq = 0

/** 带超大 toolOutput 的 complete assistant（6000 chars → 4KB 截断缓存路径全覆盖）。 */
export function toolAssistant(id, outputChars) {
  return {
    id,
    piEntryId: `entry-${id}`,
    role: 'assistant',
    content: `reply ${id}`,
    status: 'complete',
    timestamp: 1,
    ordinal: ordinalSeq,
    toolCalls: [{
      id: `tc-${id}`,
      toolName: 'read',
      input: {},
      output: 'x'.repeat(outputChars),
      status: 'completed',
      startTime: 1,
    }],
  }
}

export function userAt(id) {
  return {
    id,
    piEntryId: `entry-${id}`,
    role: 'user',
    content: 'hi',
    status: 'complete',
    timestamp: 1,
    ordinal: ordinalSeq,
  }
}

export function nextOrdinal() {
  return ordinalSeq++
}

export function resetOrdinals() {
  ordinalSeq = 0
}

/** 交替 user / 带大 output assistant 的基线（单测 makeBaseline 同款）。 */
export function makeBaseline(count) {
  return baselineRange(ordinalSeq, ordinalSeq + count)
}

/** 按 ordinal 区间 [from, to) 构造交替基线（prefix 页 / 窗口页共用同一 ordinal 空间）。 */
export function baselineRange(from, to) {
  const messages = []
  for (let ordinal = from; ordinal < to; ordinal += 1) {
    const i = ordinal % 2 === 0 ? 0 : 1
    messages.push(i === 0
      ? { ...userAt(`m${ordinal}`), ordinal }
      : { ...toolAssistant(`m${ordinal}`, 6000), ordinal })
  }
  if (to > ordinalSeq) ordinalSeq = to
  return messages
}

/** filelog 模式快照（runtime 恒带 pathVersion 的契约形态）。 */
export function snapshotOf(messages, instance, watermark) {
  return { messages, pathVersion: { instance, n: 0 }, watermark }
}

export function hint(sessionId, type, payload) {
  return { type, payload: { sessionId, ...payload } }
}

/** user/assistant message entry（确认帧 / pendingEnd 帧的 entry 形态）。 */
export function messageEntry(id, role, text) {
  return {
    type: 'message',
    id,
    parentId: null,
    timestamp: new Date(0).toISOString(),
    message: { role, content: [{ type: 'text', text }], timestamp: 0 },
  }
}

/** 分区 commit 计数（ShallowRef 触发计数：内层分区 ref 的 .value 每次替换 = 一次 commit）。 */
export function countCommits(store, sid) {
  let commits = 0
  const inner = store.messages.value.get(sid)
  const stop = watch(inner, () => { commits += 1 })
  return {
    get count() { return commits },
    stop: () => stop(),
  }
}

/** 断言失败即 exit 1（带上下文）。 */
export function assertOk(condition, message) {
  if (!condition) {
    console.error(`PROBE_ASSERT_FAIL: ${message}`)
    process.exit(1)
  }
}

/** 消息 content 归一为文本（Segment[] / string 两形态）。 */
export function contentTextOf(message) {
  const content = message.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((part) => part !== null && typeof part === 'object' && part.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text)
    .join('')
}
