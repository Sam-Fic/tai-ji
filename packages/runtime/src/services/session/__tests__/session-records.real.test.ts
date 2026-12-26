/** @real-impl src/infra/pi/pi-paths.ts, src/services/session/session-records.ts */
/**
 * session-records gated 集成段（P6 拆分）：profiling 门① 性能水位半场（real timers）。
 * 默认单测文件（session-records.test.ts）只留 mock 用例；本文件由 TAIJI_TEST_INTEGRATION 门控。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { INTEGRATION_TESTS_ENABLED, INTEGRATION_TESTS_SKIP_REASON } from '../../../../../../test-guard/integration-gate.ts'
import type { IMessageBus } from '../../message-bus/message-bus.js'
import type { IPiEngine, IProcessManager } from '../../ports/pi-engine.js'
import type { ISessionStore } from '../../ports/session.js'
import { SessionRecords, RECORD_RECONCILE_SCAN_BUDGET_MS, type SessionRecordsDeps } from '../session-records.js'

/** record-entry 失效防抖窗口（ms）：与 session-records.invalidateRecordEntries 的防抖等值（该域防抖仍在，与标量快照无关）。 */
const RECORD_ENTRY_DEBOUNCE_MS = 300

/** reconcile 专属数据目录（hoisted：vi.mock 工厂内引用）——dir 为空时回落真实实现。 */
const dataDirRef = vi.hoisted(() => ({ dir: '' }))

vi.mock('../../../infra/pi/pi-paths.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../infra/pi/pi-paths.js')>()
  return {
    ...actual,
    getPiAgentDir: () => dataDirRef.dir || actual.getPiAgentDir(),
    // 投影事件源目录（recordsDir 第二参）与生产 getConfigDir 同源，一并重定向
    getConfigDir: () => dataDirRef.dir || actual.getConfigDir(),
  }
})

// session 存储树数据根（<dataDir>/ext-sessions/）同 ref 重定向——守卫锚与 fixture
// 树根一致的既有形态
vi.mock('@taiji/shared/paths', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@taiji/shared/paths')>()
  return {
    ...actual,
    getDataDir: () => dataDirRef.dir || actual.getDataDir(),
  }
})

/** get_entries RPC 返回形态（pi GetEntriesResponse：{entries, leafId}）。 */
type GetEntriesResult = { data?: { entries?: unknown[]; leafId?: string | null } }

/**
 * v2 subagent-record 条目族的终局域键词表（[登记 §3.3] v1 全量快照兼容层已删，现行契约 =
 * 「注册 + 终态两条小条目」）——extra 里落终态条目的键，其余身份域键落注册条目。
 */
const SUBAGENT_SETTLED_KEYS: readonly string[] = [
  'stopReason', 'outcome', 'error', 'endedAt', 'turns', 'totalTokens',
  'model', 'thinkingLevel', 'engine', 'engineHandle', 'sessionFile', 'result',
]

/** custom entry 包裹（entryId/parentId/timestamp 对齐 pi appendCustomEntry 契约）。 */
function recordEntry(customType: string, entryId: string, data: Record<string, unknown>): Record<string, unknown> {
  return {
    type: 'custom',
    customType,
    id: entryId,
    parentId: null,
    timestamp: '2026-08-19T00:00:00Z',
    data,
  }
}

/**
 * v2 subagent-record 条目族（W1 [D1]：「注册 + 终态两条小条目」）。
 *
 * 注册条目恒在场（身份域：id/agent/task/slug/家族链/起点；mainSessionId 默认 's1' 供派生视图
 * 的会话归属过滤）；status 非 running 再补终态条目（终局域：停因/统计/引擎锚/结果全文）。
 * extra 按键域路由：终局域键 → settled，其余 → registered（生产写侧 toRegisteredEntryData /
 * toSettledEntryData 同形态）。返回整族由调用处 spread 进 entries 数组。
 */
function subagentRecordEntries(id: string, status: string, entryId: string, extra: Record<string, unknown> = {}): Array<Record<string, unknown>> {
  const registeredExtra: Record<string, unknown> = {}
  const settledExtra: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(extra)) {
    if (SUBAGENT_SETTLED_KEYS.includes(key)) settledExtra[key] = value
    else registeredExtra[key] = value
  }
  const family = [recordEntry('subagent-record', entryId, {
    v: 2,
    kind: 'registered',
    id,
    agent: 'worker',
    task: 'Do work',
    slug: 'work',
    origin: 'tool',
    mainSessionId: 's1',
    depth: 0,
    startedAt: 1000,
    ...registeredExtra,
  })]
  if (status !== 'running') {
    family.push(recordEntry('subagent-record', `${entryId}-settled`, {
      v: 2,
      kind: 'settled',
      id,
      status: 'idle',
      stopReason: 'completed',
      endedAt: 2000,
      turns: 1,
      totalTokens: 10,
      model: 'default',
      thinkingLevel: 'off',
      ...settledExtra,
    }))
  }
  return family
}

/** plan-state entry fixture（data 平铺四必填 + 三 optional）。 */
function planStateEntry(data: Record<string, unknown>, entryId: string): Record<string, unknown> {
  return {
    type: 'custom',
    customType: 'plan-state',
    id: entryId,
    parentId: null,
    timestamp: '2026-09-18T00:00:00Z',
    data,
  }
}

function fullPlanData(reviewState: 'awaiting' | 'revising'): Record<string, unknown> {
  return {
    isActive: true,
    planFilePath: '/tmp/taiji-plan/auth/plan.md',
    requirement: '重构 auth 模块',
    templateName: 'tech-design',
    skills: ['tech-design', 'dev-flow'],
    docs: [{ fileName: 'design.md', absPath: '/tmp/taiji-plan/auth/design.md', sourceSkill: 'tech-design', version: 1 }],
    reviewState,
  }
}

/** 最小装置：deps 全 mock（publish spy 收集 bus 发布；client 可编程）。 */
function makeRecords(depsOverrides: Partial<SessionRecordsDeps> = {}) {
  const publish = vi.fn()
  const client = {
    getEntries: vi.fn(async (_since?: string) => ({ data: { entries: [], leafId: null } }) as GetEntriesResult),
    prompt: vi.fn(async (_text: string) => undefined),
  }
  const deps: SessionRecordsDeps = {
    pm: { getClient: vi.fn(() => client as unknown as IPiEngine) } as unknown as IProcessManager,
    sessionStore: { scanSessions: vi.fn(() => [] as Array<{ id: string; filePath: string }>) } as unknown as ISessionStore,
    hasSession: vi.fn(() => true),
    getMessageBus: () => ({ publish } as unknown as IMessageBus),
    ...depsOverrides,
  }
  const records = new SessionRecords(deps)
  return { records, publish, client, deps }
}

/** subscribe 后收集注册 handler，返回手动触发器（模拟 lifecycle 同步直发）。 */
function registerSession(records: SessionRecords): (sessionId: string) => void {
  const handlers: Array<(sessionId: string) => void> = []
  records.subscribe({ onSessionRegistered: (h) => { handlers.push(h) } })
  return (sessionId: string) => { for (const h of handlers) h(sessionId) }
}

/** 推进防抖并等待在途拉取落定。 */
async function flushDebounce(): Promise<void> {
  await vi.advanceTimersByTimeAsync(RECORD_ENTRY_DEBOUNCE_MS)
}

// ── profiling 门①·性能水位半场（real timers）——集成门控，本地默认跳过 ─────────

describe.skipIf(
  !INTEGRATION_TESTS_ENABLED,
)(`profiling 门①：单轮对账耗时水位（real timers，性能预算归集成组）${INTEGRATION_TESTS_SKIP_REASON ? `｜skip：${INTEGRATION_TESTS_SKIP_REASON}` : ''}`, () => {
  beforeEach(() => { dataDirRef.dir = join(tmpdir(), `session-records-reconcile-void-${process.pid}`) })
  afterEach(() => { dataDirRef.dir = '' })
  let recordsUnderTest: SessionRecords | null = null

  afterEach(() => {
    // 清理：dispose 域内 session 停掉（unref 的）定时对账 timer
    recordsUnderTest?.onSessionDisposed('s1')
    recordsUnderTest = null
  })

  it('稳态单轮对账 ≤100ms/session/轮（faux 规模：50 subagent×2KB + 20 workflow + plan 全量比对）', async () => {
    // workflow 域换运行日志推送驱动（E28）：20 个 run 注册走推送，entry 通道只携 subagent + plan。
    const bigTask = 'x'.repeat(2048)
    const subEntries = Array.from({ length: 50 }, (_, i) => subagentRecordEntries(`sa-${i}`, 'idle', `e-sub-${i}`, { task: bigTask, result: bigTask })).flat()
    const entries = [...subEntries, planStateEntry(fullPlanData('awaiting'), 'e-plan')]

    const { records, publish, client } = makeRecords()
    recordsUnderTest = records
    const fire = registerSession(records)

    // 轮 1：全量拉取 + 首发布（建立水位）——debounce 段用假时钟推进（性能水位段仍真 timers）
    client.getEntries.mockResolvedValue({ data: { entries, leafId: 'e-plan' } })
    vi.useFakeTimers()
    try {
      fire('s1')
      records.invalidateRecordEntries('s1', 'subagent-record')
      await flushDebounce()
      expect(publish).toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }

    // 轮 2（对账）：增量批返回全部同值 entry（新 entryId 同内容）——merge 全量 + 水位全量
    // 比对 + 零帧输出 = 单轮对账最重形态（稳态 diff 路径全走、无 publish 兜底）
    const sameValueDelta = entries.map((e) => ({ ...(e as Record<string, unknown>), id: `${(e as { id: string }).id}-r2` }))
    client.getEntries.mockResolvedValue({ data: { entries: sameValueDelta, leafId: 'e-plan-r2' } })
    const framesBefore = publish.mock.calls.length
    const t0 = performance.now()
    records.reconcileRecordEntries('s1')
    await new Promise<void>((resolve) => { setImmediate(resolve) })
    const elapsedMs = performance.now() - t0

    expect(client.getEntries).toHaveBeenCalledWith('e-plan') // 增量路径确认
    expect(publish.mock.calls.length).toBe(framesBefore) // 全量比对后 diff 空（零帧）
    expect(elapsedMs).toBeLessThan(RECORD_RECONCILE_SCAN_BUDGET_MS)
  })
})
