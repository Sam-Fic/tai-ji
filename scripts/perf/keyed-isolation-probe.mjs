/**
 * T12 keyed-isolation-probe —— createKeyedShallowMap 跨会话隔离轻量验收探针（零 app 依赖）。
 *
 * 验收（acceptance.md T12）：exit 0 且逐字输出
 *   CROSS_SESSION_RECOMPUTE_0 / SESSION_BY_ID_O1 / SHALLOW_WATCH_OK
 *
 * 三段验证（全部裸 effect/watch 计数，驱动形态参照
 * packages/core/src/domain/chat/__tests__/store-w3-lru.test.ts 的既有「A 写 B 零重算」用例）：
 *
 * ① 跨会话零重算：驱动 packages/core 真实 chat store，会话 B 的 derivedStatus 读口
 *    （core deriveSessionStatus 单点 + occupancy/retry/delivery/subagents/workflows/
 *    extension-ui 六族分区输入）包成裸 effect；会话 A 对六族分区各写 2 次，
 *    B 的 effect 重算次数 = 0。subagents/workflows/extension-ui 三族经
 *    renderer lib/partitioned-session-records 真实工厂驱动（三 store 的分区语义
 *    单源在该工厂，store 仅薄包装——tsx headless 无法装 pinia 版 store，
 *    工厂即对应面的真实实现）。
 * ② sessionById O(1)：core session store 建 1000 会话，sessionById 是 Map 索引
 *    （E9/C3），计时对比 `sessionById.get` vs `list.find` 线性扫描。
 * ③ 浅 watch 语义事实源：core session store 的 applySnapshot/updateProjectId
 *    浅层不可变替换行为验证（W5）——patch 只换命中条目与所在组引用，其余组/条目
 *    引用恒等；无 deep 的 watch 即可感知描述字段变化（deep:true 不再必要）；
 *    同值 no-op 不替换 groups 引用（浅 watch 不无谓失效）。
 *
 * 运行：node --import tsx scripts/perf/keyed-isolation-probe.mjs（cwd = 仓库根）。
 * 退出码：PASS=0 / FAIL=1。零定时器；不改生产代码。
 */
import { effect, effectScope, watch } from 'vue'
import { createChatStore } from '../../packages/core/src/domain/chat/store.ts'
import {
  getDeliveryProjectionRef,
  replaceDeliveryProjection,
  resetDeliveryProjectionForTest,
} from '../../packages/core/src/domain/chat/effects/user-delivery.ts'
import { resetNaturalTurnEndSeenForTest } from '../../packages/core/src/domain/chat/effects/registry.ts'
import { provideDevMode, __resetDevModeForTesting } from '../../packages/core/src/platform/dev-mode.ts'
import { createSessionStore, deriveSessionStatus } from '../../packages/core/src/domain/session/store.ts'
import { createPartitionedRecords } from '../../packages/renderer/src/lib/partitioned-session-records.ts'

/** 探针内轻量断言（失败累积，末尾统一裁决退出码） */
const failures = []
function check(cond, label) {
  if (!cond) failures.push(label)
  return cond
}

/** 裸 effect 重算计数器（effect 同步重跑，无需 nextTick） */
function effectCounter(run) {
  let n = 0
  effect(() => {
    n += 1
    return run()
  })
  return { count: () => n }
}

// ── 段①：core chat store 六族分区 A 写 B 零重算 ─────────────────────────────

function crossSessionRecompute() {
  __resetDevModeForTesting()
  provideDevMode(false)
  resetNaturalTurnEndSeenForTest()
  resetDeliveryProjectionForTest()

  const scope = effectScope(true)
  const chat = scope.run(() => createChatStore())
  // subagents / workflows / extension-ui 三族分区：真实 partitioned-session-records 工厂
  // （stores/subagent.ts、stores/workflow.ts、stores/extension-ui.ts 的分区实现单源）
  const subagentPart = createPartitionedRecords()
  const workflowPart = createPartitionedRecords()
  const extensionUIPart = createPartitionedRecords()
  const sessionStore = scope.run(() => createSessionStore())

  // B 会话元数据先入表（metaStatus 读 sessionById 索引）
  const summaryOf = (id, status) => ({ id, label: `label-${id}`, cwd: '/probe', status, lastActiveAt: 1 })
  sessionStore.applySnapshot({ groups: [{ cwd: '/probe', sessions: [summaryOf('s-a', 'done'), summaryOf('s-b', 'done')] }] })

  // 稳态隔离前提：先建 B 全部分区（KeyedShallowMap 缺席 key 读 track 键集版本号，
  // 首次 set 任意 key 会唤醒缺席读者；稳态隔离指 B 已有分区后 A 的写入零触发）
  chat.setOccupancy('s-b', { turn: 'idle', compacting: false, bash: false })
  chat.applyMessageEvent('s-b', {
    type: 'message.auto_retry_start',
    payload: { sessionId: 's-b', attempt: 1, maxAttempts: 3 },
  })
  subagentPart.apply('s-b', [{ subagentId: 'sub-b', status: 'running', stopReason: undefined }])
  workflowPart.apply('s-b', [{ workflowId: 'wf-b', status: 'running' }])
  extensionUIPart.apply('s-b', [{ requestId: 'r-b', form: true }])
  replaceDeliveryProjection('s-b', [{ clientUuid: 'u-b', state: 'queued', text: 'qb', seq: 1 }])

  // hasBackgroundWork 输入收集（useBackgroundWork 同构：subagent running 或 workflow running）
  const isRunningRecord = (r) => r.status === 'running' && r.stopReason === undefined
  const hasBackgroundWork = (sid) =>
    subagentPart.get(sid).some(isRunningRecord) || workflowPart.get(sid).some((r) => r.status === 'running')
  // hasBlockingOverlay 输入收集（extension-ui hasPendingBlockingOverlay 判定键同构）
  const hasBlockingOverlay = (sid) =>
    extensionUIPart.get(sid).some((r) => r.form === true || r.planReview === true || r.permission === true)

  // 会话 B 的 derivedStatus 读口（core deriveSessionStatus 单点 + occupancy/retry/
  // delivery 消费面 + 三族分区输入 + metaStatus）包成裸 effect
  const projection = getDeliveryProjectionRef()
  const b = effectCounter(() =>
    // sessionPhase 读口覆盖 occupancy 族；deriveSessionStatus 内读 messages/retry/
    // isGenerating 分区；六族输入齐备（与桌面 useSessionDerivations.derivedStatus 同构）
    void chat.sessionPhase('s-b') &&
    void projection.value.get('s-b') &&
    deriveSessionStatus('s-b', chat, {
      isActive: chat.isActive('s-b'),
      isCompacting: chat.isCompacting('s-b'),
      hasBackgroundWork: hasBackgroundWork('s-b'),
      metaStatus: sessionStore.sessionById.value.get('s-b')?.status,
      hasBlockingOverlay: hasBlockingOverlay('s-b'),
    }),
  )
  const baseB = b.count()

  // 会话 A 对六族各写 2 次：occupancies / retryStates / delivery / subagents /
  // workflows / extension-ui——B 的 derivedStatus effect 重算次数必须纹丝不动
  chat.setOccupancy('s-a', { turn: 'generating', compacting: false, bash: false })
  chat.setOccupancy('s-a', { turn: 'settling', compacting: false, bash: false })
  chat.applyMessageEvent('s-a', {
    type: 'message.auto_retry_start',
    payload: { sessionId: 's-a', attempt: 1, maxAttempts: 3 },
  })
  chat.applyMessageEvent('s-a', {
    type: 'message.auto_retry_start',
    payload: { sessionId: 's-a', attempt: 2, maxAttempts: 3 },
  })
  replaceDeliveryProjection('s-a', [{ clientUuid: 'u-1', state: 'queued', text: 'q1', seq: 1 }])
  replaceDeliveryProjection('s-a', [{ clientUuid: 'u-1', state: 'delivered', text: 'q1', seq: 1 }])
  subagentPart.apply('s-a', [{ subagentId: 'sub-1', status: 'running', stopReason: undefined }])
  subagentPart.apply('s-a', [{ subagentId: 'sub-2', status: 'running', stopReason: undefined }])
  workflowPart.apply('s-a', [{ workflowId: 'wf-1', status: 'running' }])
  workflowPart.apply('s-a', [{ workflowId: 'wf-2', status: 'running' }])
  extensionUIPart.apply('s-a', [{ requestId: 'r-1', form: true }])
  extensionUIPart.apply('s-a', [{ requestId: 'r-2', planReview: true }])

  check(b.count() === baseB, `A 写六族后 B derivedStatus 重算 ${b.count() - baseB} 次（期望 0）`)

  // 活性自证：B 自身写入仍正常唤醒（防「effect 没挂上依赖」假绿）
  chat.setOccupancy('s-b', { turn: 'idle', compacting: true, bash: false })
  check(b.count() > baseB, `B 自身 occupancy 写入未唤醒 derivedStatus effect（${b.count()} vs ${baseB}）`)
  check(chat.getRetryState('s-a')?.attempt === 2, 'A retryStates 写入未生效（活性对照失效）')
  check(hasBackgroundWork('s-a'), 'A subagents/workflows 分区写入未生效（活性对照失效）')

  scope.stop()
}

// ── 段②：sessionById O(1) ──────────────────────────────────────────────────

function sessionByIdO1() {
  const scope = effectScope(true)
  const store = scope.run(() => createSessionStore())
  const TOTAL = 1000
  const summaryOf = (id) => ({ id, label: `s-${id}`, cwd: '/probe', status: 'done', lastActiveAt: 1 })
  const sessions = Array.from({ length: TOTAL }, (_, i) => summaryOf(`sess-${String(i).padStart(4, '0')}`))
  const half = Math.floor(TOTAL / 2)
  store.applySnapshot({
    groups: [
      { cwd: '/probe-a', sessions: sessions.slice(0, half) },
      { cwd: '/probe-b', sessions: sessions.slice(half) },
    ],
  })
  const map = store.sessionById.value
  check(map instanceof Map, 'sessionById 不是 Map 索引（O(1) 查找路径前提失效）')
  check(map.size === TOTAL, `sessionById.size=${map.size}（期望 ${TOTAL}）`)

  // 计时对比：Map.get O(1) vs list.find 线性扫描 O(S)。N 足够大使比值远离噪声带。
  const N = 20000
  const ids = [...map.keys()]
  let sink = 0
  for (let i = 0; i < N; i += 1) sink += map.get(ids[i % TOTAL]) !== undefined ? 1 : 0
  const t0 = process.hrtime.bigint()
  for (let i = 0; i < N; i += 1) {
    const id = ids[i % TOTAL]
    sink += store.list.value.find((s) => s.id === id) !== undefined ? 1 : 0
  }
  const findMs = Number(process.hrtime.bigint() - t0) / 1e6
  const t1 = process.hrtime.bigint()
  for (let i = 0; i < N; i += 1) sink += map.get(ids[i % TOTAL]) !== undefined ? 1 : 0
  const getMs = Number(process.hrtime.bigint() - t1) / 1e6
  console.log(
    `[sessionById] 1000 sessions × ${N} lookups: sessionById.get=${getMs.toFixed(1)}ms, ` +
      `list.find=${findMs.toFixed(1)}ms, ratio=${(findMs / Math.max(getMs, 0.01)).toFixed(0)}x`,
  )
  check(findMs >= getMs * 5, `O(1) 对比失衡：find=${findMs.toFixed(1)}ms vs get=${getMs.toFixed(1)}ms（期望 ≥5x）`)
  if (sink < 0) console.log(sink) // 防 JIT 消除
  scope.stop()
}

// ── 段③：core session store 浅层不可变替换（浅 watch 语义事实源，W5）────────

function shallowWatchSemantics() {
  const scope = effectScope(true)
  const store = scope.run(() => createSessionStore())
  const summaryOf = (id) => ({ id, label: `label-${id}`, cwd: '/probe', status: 'done', lastActiveAt: 1 })
  store.applySnapshot({
    groups: [{ cwd: '/probe', sessions: [summaryOf('s-a'), summaryOf('s-b')] }],
  })

  // 无 deep 的浅 watch（flush sync 便于同步断言；deep 与否是本验证点，flush 时序不是）
  let fires = 0
  const stop = watch(store.groups, () => {
    fires += 1
  }, { flush: 'sync' })

  const groupsBefore = store.groups.value
  const entryABefore = store.sessionById.value.get('s-a')
  const entryBBefore = store.sessionById.value.get('s-b')

  // updateProjectId 变值：浅层不可变替换——groups 引用替换、A 条目新对象、B 条目引用恒等，
  // 浅 watch 无 deep 即感知（deep:true 缺陷收口的语义事实源）
  store.updateProjectId('s-a', 'proj-1')
  check(fires === 1, `浅 watch 触发 ${fires} 次（期望 1——浅层替换必须让浅 watch 感知）`)
  check(store.groups.value !== groupsBefore, 'groups 引用未替换（非不可变替换写法）')
  const entryAAfter = store.sessionById.value.get('s-a')
  check(entryAAfter !== entryABefore, 'A 条目未换新对象（应为浅替换新条目）')
  check(entryAAfter?.projectId === 'proj-1', 'A projectId 未更新')
  check(store.sessionById.value.get('s-b') === entryBBefore, 'B 条目引用被连带破坏（应恒等——未变条目保持原引用）')

  // 同值 no-op：不替换 groups 引用，浅 watch 不无谓失效
  const groupsMid = store.groups.value
  store.updateProjectId('s-a', 'proj-1')
  check(fires === 1, `同值 no-op 后浅 watch 触发 ${fires} 次（期望仍 1）`)
  check(store.groups.value === groupsMid, '同值 no-op 替换了 groups 引用（应早退不失效浅 watch）')

  // 单 session 快照（applySnapshot(id, {...})）同走浅替换：B 变 A 不动
  store.applySnapshot('s-b', { label: 'relabel-b' })
  check(fires === 2, `label 快照后浅 watch 触发 ${fires} 次（期望 2）`)
  check(store.sessionById.value.get('s-b')?.label === 'relabel-b', 'B label 未更新')
  check(store.sessionById.value.get('s-a') === entryAAfter, 'B 快照连带替换了 A 条目引用（应恒等）')

  stop()
  scope.stop()
}

crossSessionRecompute()
sessionByIdO1()
shallowWatchSemantics()

if (failures.length > 0) {
  console.error('FAIL keyed-isolation-probe:')
  for (const f of failures) console.error(`  - ${f}`)
  process.exit(1)
}
console.log('CROSS_SESSION_RECOMPUTE_0')
console.log('SESSION_BY_ID_O1')
console.log('SHALLOW_WATCH_OK')
console.log('PASS keyed-isolation-probe')
