import { check, finish, exists, read } from './_assert.mjs'

const reg = read('packages/runtime/src/services/session/session-delivery-registry.ts')
check('message_end 送达确认接到 markDeliveredSlot', reg.includes('markDeliveredSlot'))
const legacy = [
  'RECONCILE_MIN_INTERVAL_MS',
  'holdEdgeTick',
  'splitComposed',
  'transcriptContainsOutbound',
  'persistedPromptTextOf',
  'piQueueTexts',
  'replayDeliveries',
  'disposeCleared',
  'rebuildEntry',
  'adoptText',
  'settleAcceptedEntry',
  'isUnmarkedEntry',
  'refreshCommandList',
  'notifyDeliveryHandled',
  'matchUnmarkedEntryId',
  'genLocalId',
  'BATCH_SEP',
  'consumeGap',
  'consumeTrailingGap',
  'findSubmittedByMarker',
  'findSubmittedByText',
  'classifyClearedText',
  'restoreRuntimeForRetry',
  'dedupeUnknownViaTranscript',
]
for (const sym of legacy) check(`registry 旧机制已删：${sym}`, !reg.includes(sym))
check('registry 不再有 setTimeout 时间补丁', !reg.includes('setTimeout'))
check('registry 不再持有墙钟节流常量', !reg.includes('MIN_INTERVAL_MS'))
const runtimeWired = ['packages/runtime/src/index.ts', 'packages/runtime/src/services/session/outbox-store.ts']
  .filter((f) => exists(f))
  .map((f) => read(f))
  .join('\n')
check('runtime 消费 outbox 契约（createEmptyOutboxState / upsertPending / takeStartupPlan）', ['createEmptyOutboxState', 'upsertPending', 'takeStartupPlan', 'markDeliveredSlot'].some((s) => runtimeWired.includes(s)))

finish()
