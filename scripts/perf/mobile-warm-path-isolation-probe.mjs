/**
 * T22 mobile-warm-path-isolation-probe —— mobile-renderer 温路径隔离轻量验收探针（M3–M7）。
 *
 * 验收（acceptance.md T22）：exit 0 且逐字输出
 *   MOBILE_CROSS_SESSION_RECOMPUTE_0 / CHANGESET_KEY_NO_RESCAN / EXCERPT_CACHED
 *
 * 三段验证（tsx 驱动 mobile-renderer 真实源码模块，裸 effect/computed 计数，驱动形态参照
 * packages/mobile-renderer/src/__tests__/mobile-warm-path-incremental.test.ts 既有用例）：
 *
 * ① M5 subagent-records 单键隔离：A 会话 onSubagents 帧（applySubagentRecords）到达时，
 *    B 会话 hasRunningSubagents / runningSubagentRecordsOf 读口（真实模块的
 *    createKeyedShallowMap 分区）裸 effect 重算 0 次；B 自身写入正常唤醒（活性自证）。
 * ② M3 changeset-markdown-env 记忆键增量：600 条消息（100 条带 fileChanges）+ 99 帧
 *    流式 delta（末条换新引用、fileChanges 数组引用不变——store 契约形态），fileChanges
 *    属性访问计数探针证明逐帧只读末条一次（O(1) 快路径，零全扫零排序零序列化），
 *    集合引用恒等；对照帧换 fileChanges 内容 → 全扫重 现（计数器活性自证）。
 * ③ M6 sessionExcerptOf 末条引用缓存：同末条消息引用重复求摘录命中缓存（content
 *    属性访问计数为 0——零 normalizeContent 零正则压平）；换末条引用重读一次（缓存
 *    按引用命中的对照面）。
 *
 * 运行：node --import tsx scripts/perf/mobile-warm-path-isolation-probe.mjs（cwd = 仓库根）。
 * 退出码：PASS=0 / FAIL=1。零定时器；不改生产代码。
 */
import { effect, ref } from 'vue'

const PROBE_DIR = new URL('.', import.meta.url).pathname
const MOBILE_SRC = `${PROBE_DIR}../../packages/mobile-renderer/src`
const src = (rel) => `file://${MOBILE_SRC}/${rel}`

/** 探针内轻量断言（失败累积，末尾统一裁决退出码） */
const failures = []
function check(cond, label) {
  if (!cond) failures.push(label)
  return cond
}

// ── ① M5 subagent-records：createKeyedShallowMap 分区 A 写 B 零重算 ──────────

const {
  applySubagentRecords,
  hasRunningSubagents,
  runningSubagentRecordsOf,
  __testing: subagentRecordsTesting,
} = await import(src('shell/subagent-records.ts'))

subagentRecordsTesting.resetSubagentPartitionsForTest()

const runningRecordOf = (id) => ({ subagentId: id, sessionFile: null, agent: 'worker', slug: id, task: 't', status: 'running', stopReason: undefined })

// 稳态隔离前提：先建 B 分区（缺席 key 读 track 键集版本号，稳态隔离指 B 已有分区后 A 写零触发）
applySubagentRecords('s-b', [runningRecordOf('sub-b1'), runningRecordOf('sub-b2')])

let flagRuns = 0
let listRuns = 0
effect(() => {
  flagRuns += 1
  return hasRunningSubagents('s-b')
})
effect(() => {
  listRuns += 1
  return runningSubagentRecordsOf('s-b')
})
const baseFlag = flagRuns
const baseList = listRuns

// A 会话 onSubagents 帧到达 ×2（首帧新增键 + 稳态帧）——B 两读口重算必须为 0
applySubagentRecords('s-a', [runningRecordOf('sub-a1')])
applySubagentRecords('s-a', [runningRecordOf('sub-a1'), runningRecordOf('sub-a2')])
check(
  flagRuns === baseFlag && listRuns === baseList,
  `A onSubagents 帧后 B 读口重算 flag=${flagRuns - baseFlag} list=${listRuns - baseList}（期望 0/0）`,
)
check(hasRunningSubagents('s-a'), 'A 分区写入未生效（活性对照失效）')

// B 自身帧正常唤醒（防「effect 没挂上依赖」假绿）
applySubagentRecords('s-b', [runningRecordOf('sub-b1')])
check(flagRuns > baseFlag && listRuns > baseList, `B 自身帧未唤醒读口（flag=${flagRuns} list=${listRuns}）`)
check(runningSubagentRecordsOf('s-b').length === 1, 'B 分区整体替换语义失效（期望单记录）')

subagentRecordsTesting.resetSubagentPartitionsForTest()
console.log(`[subagent-records] A 帧 ×2 后 B 读口重算：0/0；B 自身帧重算：flag=${flagRuns - baseFlag} list=${listRuns - baseList}`)

// ── ② M3 changeset-markdown-env：流式 delta 记忆键不全扫 ─────────────────────

const { createChangesetMarkdownEnv } = await import(src('features/changeset-markdown-env.ts'))

const MSG_TOTAL = 600
const CHANGESET_MSGS = 100
const STREAM_FRAMES = 99 // 基线计算后 99 帧流式 delta（600 消息序列）

/** fileChanges 访问计数 getter 消息（全扫读全部带变更集消息的 fileChanges——计数探针） */
function assistantWithCountedFileChanges(fileChanges, counter, id) {
  const m = { id, role: 'assistant', status: 'complete', timestamp: 1, content: `c-${id}` }
  Object.defineProperty(m, 'fileChanges', {
    enumerable: true,
    get() {
      counter.n += 1
      return fileChanges
    },
  })
  return m
}

const counter = { n: 0 }
const seedMessages = []
for (let i = 0; i < MSG_TOTAL - 1; i += 1) {
  if (i % (MSG_TOTAL / CHANGESET_MSGS) === 0) {
    seedMessages.push(assistantWithCountedFileChanges([{ filePath: `src/f${i}.ts` }], counter, `m-${i}`))
  } else {
    seedMessages.push({ id: `m-${i}`, role: 'user', status: 'complete', timestamp: 1, content: `u-${i}` })
  }
}
// 末条 = streaming assistant（fileChanges 数组引用跨帧不变——store 契约：delta 帧只换末条
// 引用、spread 复制同引用 fileChanges）
const tailFileChanges = [{ filePath: 'src/tail.ts' }]
const makeTail = (content, fileChanges) => {
  const m = { id: 'm-599', role: 'assistant', status: 'streaming', timestamp: 1, content }
  Object.defineProperty(m, 'fileChanges', {
    enumerable: true,
    get() {
      counter.n += 1
      return fileChanges
    },
  })
  return m
}
seedMessages.push(makeTail('delta-0', tailFileChanges))

const messages = ref(seedMessages)
const env = createChangesetMarkdownEnv(messages)

const baselineSets = env.value // 基线读取（首次求值触发全扫——computed 惰性，读取即求值）
const baselineAccesses = counter.n
check(baselineAccesses >= CHANGESET_MSGS, `基线全扫 fileChanges 访问 ${baselineAccesses} 次（期望 ≥${CHANGESET_MSGS}，计数器活性）`)
check(baselineSets.filePaths instanceof Set && baselineSets.filePaths.size === CHANGESET_MSGS + 1, `基线 filePaths 集合 ${baselineSets.filePaths.size}（期望 ${CHANGESET_MSGS + 1}）`)

let frameWorst = 0
let framesDeltaSum = 0
let setsReferenceStable = true
for (let frame = 1; frame <= STREAM_FRAMES; frame += 1) {
  const before = counter.n
  // 流式 delta 帧：只替换末条 streaming assistant（新引用、同 fileChanges 数组引用）
  messages.value = [...seedMessages.slice(0, -1), makeTail(`delta-${frame}`, tailFileChanges)]
  const frameSets = env.value
  const after = counter.n
  const delta = after - before
  framesDeltaSum += delta
  if (delta > frameWorst) frameWorst = delta
  if (frameSets.filePaths !== baselineSets.filePaths || frameSets.localFiles !== baselineSets.localFiles) {
    setsReferenceStable = false
  }
}
check(setsReferenceStable, '流式 delta 帧间 env 集合引用不稳定（快路径失效或键重算）')
check(frameWorst <= 5, `流式帧最大 fileChanges 访问 ${frameWorst} 次（期望 ≤5——快路径只读末条一次）`)
check(
  framesDeltaSum <= 5 * STREAM_FRAMES,
  `流式 ${STREAM_FRAMES} 帧累计 fileChanges 访问 ${framesDeltaSum} 次（期望 ≤${5 * STREAM_FRAMES}——零全扫）`,
)

// 对照帧：fileChanges 内容真变（新数组引用）→ 快路径必须失手 → 全扫重现 + 集合换新
const controlBefore = counter.n
const controlSetsBefore = env.value
messages.value = [...seedMessages.slice(0, -1), makeTail('delta-final', [{ filePath: 'src/tail.ts' }, { filePath: 'src/NEW.ts' }])]
const controlSets = env.value
const controlDelta = counter.n - controlBefore
check(controlDelta >= CHANGESET_MSGS, `对照帧 fileChanges 访问 ${controlDelta} 次（期望 ≥${CHANGESET_MSGS}——全扫重现，计数器有效）`)
check(controlSets.filePaths !== controlSetsBefore.filePaths, '对照帧集合引用未换新（内容变化应重建集合）')
check(controlSets.filePaths.has('src/NEW.ts'), '对照帧新路径未入集合（内容变化应反映）')

console.log(
  `[changeset-env] 基线全扫=${baselineAccesses}，${STREAM_FRAMES} 流式帧累计=${framesDeltaSum}（最差帧=${frameWorst}），对照全扫=${controlDelta}`,
)

// ── ③ M6 sessionExcerptOf：末条引用缓存 ─────────────────────────────────────

const { sessionExcerptOf } = await import(src('shell/sessions-runtime.ts'))

const contentReads = { n: 0 }
const makeExcerptMsg = (counterRef) => {
  const m = { id: 'x-1', role: 'user', status: 'complete', timestamp: 1 }
  Object.defineProperty(m, 'content', {
    enumerable: true,
    get() {
      counterRef.n += 1
      return 'hello '.repeat(30)
    },
  })
  return m
}
const msgA = makeExcerptMsg(contentReads)
const chat = { getMessages: () => [msgA], isGenerating: () => false }

const first = sessionExcerptOf('s-x', chat)
const readsAfterFirst = contentReads.n
check(readsAfterFirst >= 1, `首次求摘录 content 访问 ${readsAfterFirst} 次（期望 ≥1）`)
const second = sessionExcerptOf('s-x', chat)
check(second === first, '同末条引用两次摘录不一致（应恒等）')
check(contentReads.n === readsAfterFirst, `缓存命中路径重读 content ${contentReads.n - readsAfterFirst} 次（期望 0——零 normalizeContent 零正则压平）`)

// 对照：换末条消息引用 → 缓存 miss → 重读一次（缓存按末条引用命中，非全局记忆）
const msgB = makeExcerptMsg(contentReads)
const chat2 = { getMessages: () => [msgB], isGenerating: () => false }
const third = sessionExcerptOf('s-y', chat2)
check(third === first, '同 content 不同引用的摘录应一致')
check(contentReads.n === readsAfterFirst + 1, `换末条引用后 content 访问 ${contentReads.n - readsAfterFirst} 次（期望恰好 +1——miss 重算）`)

console.log(`[session-excerpt] 首算 content 访问=${readsAfterFirst}，缓存命中访问=0，换引用访问=+1`)

if (failures.length > 0) {
  console.error('FAIL mobile-warm-path-isolation-probe:')
  for (const f of failures) console.error(`  - ${f}`)
  process.exit(1)
}
console.log('MOBILE_CROSS_SESSION_RECOMPUTE_0')
console.log('CHANGESET_KEY_NO_RESCAN')
console.log('EXCERPT_CACHED')
console.log('PASS mobile-warm-path-isolation-probe')
