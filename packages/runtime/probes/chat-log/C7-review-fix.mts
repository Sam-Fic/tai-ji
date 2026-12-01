import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const root = join(dirname(fileURLToPath(import.meta.url)), '../../../..')
const read = (path: string): string => readFileSync(join(root, path), 'utf8')
const uiDeps = read('packages/ui/src/features/chat/chat-view-deps.ts')
const thinkingRow = read('packages/ui/src/features/chat/process-aggregate/SegmentThinkingRow.vue')
const rendererDeps = read('packages/renderer/src/composables/panel/useChatViewDeps.ts')
for (const [path, source] of [['chat-view-deps.ts', uiDeps], ['SegmentThinkingRow.vue', thinkingRow], ['useChatViewDeps.ts', rendererDeps]] as const) {
  assert.equal(source.includes('unsubscribeBody'), false, `${path} still contains the removed unsubscribeBody chain`)
}
assert.equal(thinkingRow.includes('点开 / 收起时按需订阅 / 退订'), false)
const sink = read('packages/runtime/src/services/message-bus/chat-log-record-sink.ts')
assert.equal(sink.includes('- `append`：'), false, 'ChatLogRecordSink header still documents deleted append')
assert.equal(sink.includes('`append` 自行取号'), false, 'ChatLogRecordSink header still assigns seq to deleted append')
const batchBus = read('packages/runtime/src/services/message-bus/delta-batch-bus.ts')
assert.equal(batchBus.includes('只留三个委托点'), false, 'DeltaBatchBusAdapter header still describes deleted delegates')
console.log('OK: C7 removed body-unsubscribe chain and stale primitive comments')
