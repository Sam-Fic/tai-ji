import { check, finish, read } from './_assert.mjs'

const reg = read('packages/runtime/src/services/session/session-delivery-registry.ts')
check('命令不进 outbox（独立提交类型）', !reg.includes('isUnmarkedEntry') && !reg.includes('matchUnmarkedEntryId'))
check('手动压缩瞬态保持 pending 等 compaction_end', reg.includes('compaction_end') || reg.includes('compactionEnd'))
check('processing 瞬态带 streamingBehavior 重发', reg.includes('toStreamingBehavior'))
check('确定性失败转 lastError 留 pending', reg.includes('lastError'))
check('无 200ms 抑制窗与宏任务补丁', !reg.includes('RECONCILE_MIN_INTERVAL_MS') && !reg.includes('holdEdgeTick'))
check('不收养 pi 队列外来文本', !reg.includes('adoptText') && !reg.includes('rebuildEntry'))
const dispatcher = read('packages/runtime/src/services/session/message-dispatcher.ts')
check('伪造标记防伪：投递判定只认 runtime 签发在册 id', !dispatcher.includes('matchUnmarkedEntryId'))

finish()
