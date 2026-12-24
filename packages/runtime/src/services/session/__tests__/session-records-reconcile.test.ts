/**
 * SessionRecords 送达水位对账直测（reload-closeout D2+D6，u1）。
 *
 * 覆盖（A3 全部转化为单测 + A5 反向 + agent_settled 对账路径/profiling 门①；
 * 定时对账路径及其覆盖声明（含实施期门③）已随 ADR-0122 退役删除，无定时路径用例）：
 * - 发布门换基线：发布判定 = 当前派生快照 vs 已发布快照（水位），补发帧构造来源 =
 *   水位 diff 差异集（非 merge 变化信号）；稳态快照==水位零帧。
 * - A3a/A3b 检查/发布门跳自愈：hasSession 瞬态 false / bus 未注入窗口 → publish 未发生
 *   → 水位滞留 → 对账触发补发（fetch 空增量下仍补发——merge 信号基线对事故主形态失明的
 *   反证）；补发后快照==水位==权威。
 * - A3c 断连丢弃行为锁定：publish 完成（零订阅者不可观测于 runtime 侧）→ 水位推进 →
 *   重连后 diff 空（该形态由 stateSnapshot 回放覆盖，水位结构性不触发）。
 * - agent_settled 对账路径：水位滞留对账补发、与在途拉取经 inflight 合并
 *   （原定时路径覆盖声明随 ADR-0122 退役删除）。
 * - A5 反向：无 reload 演进序列帧只在真实变化时发（帧序列为改动前子集），消费端最终
 *   视图等价；fullRebuild 内容不变零帧（cursor 自愈全量重新拉取旧形态发冗余帧——已知差异）。
 * - profiling 门①拆两层（单测层极端测试整治第二波）：单测半场 = 同值增量最重形态的
 *   「零帧输出」逻辑断言（fake timers，确定性完成）；性能水位半场（单轮 ≤100ms/session/轮，
 *   real timers）经 TAIJI_TEST_INTEGRATION 门控移集成组——单测不保证性能，水位断言
 *   属 bench/集成域（生产侧另有 session-records.ts 运行时耗时 warn 兜底）。
 *
 * 分层：mock 层 = deps 5 方法（与 session-records.test.ts 同形态）；extractor 生产代码
 * 真实执行；fake timers（项目规范）。fixture 复制自 session-records.test.ts（测试文件
 * 间不互相 import）。
 *
 * 数据目录隔离：SessionEventProjection 首建会 attach() 冷读 getSubagentRecordsDir(sid,
 * getConfigDir()) 真实目录（事件源缺省语义）。globalSetup 钉扎的 tmp 数据目录是全部
 * worker 共享的——fs-pool 在册文件（session-records-projection.test.ts 等）并行运行
 * 期间会在共享目录写 sid='s1' 的真实事件 fixture，本文件的投影冷读若撞上该窗口，
 * attach 折叠出事件源派生记录 → endBatch 补发先于 entry 批发布 → 基线帧数断言假红
 * （2026-12-10 dev-merge-gates coverage 轮实测）。修法与 session-records.test.ts 同款
 * （getConfigDir/getDataDir 重定向），但本文件对磁盘只读不写（mock 装置自足），故
 * 指向永不创建的 void 路径即可：coldReadDomain 对目录缺席按静默空读处理（首建缺省
 * 语义），无需 mkdtemp 建实目录（也避免真 fs 池判据误纳——本文件仍是纯 mock 型单测）。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { INTEGRATION_TESTS_ENABLED, INTEGRATION_TESTS_SKIP_REASON } from '../../../../../../test-guard/integration-gate.ts'
import type { IMessageBus } from '../../message-bus/message-bus.js'
import type { IProcessManager, IPiEngine } from '../../ports/pi-engine.js'
import type { ISessionStore } from '../../ports/session.js'
import type { SessionRecordsDeps } from '../session-records.js'
import {
  SessionRecords,
  RECORD_RECONCILE_SCAN_BUDGET_MS,
  type RecordEntriesCache,
} from '../session-records.js'
import type { Subagent } from '@taiji/shared'
import type { WorkflowRun } from '@zhushanwen/subagent-core/workflow'
import { setLogReportSink } from '../log-report-router.js'
import { WorkflowNextProjection } from '../../workflow-next/run-projection.js'
import {
  InMemoryRunLogStore,
  RUN_ID_A,
  runCreated,
  runInterrupted,
  stepSettled,
  stepStarted,
} from '../../workflow-next/__tests__/helpers/in-memory-run-store.js'
// [event-push-channel] 运行日志推送喂入生产路径路由（SessionRecords 构造期注册 sink）——
// workflow 域派生信号唯一喂入源（E28 后 workflowRecordEntries 条目不再被扫描）

/** record-entry 失效防抖窗口（ms）：与 session-records.invalidateRecordEntries 的防抖等值（该域防抖仍在，与标量快照无关）。 */
const RECORD_ENTRY_DEBOUNCE_MS = 300

/** 本文件专属数据目录（hoisted：vi.mock 工厂内引用）——见文件头「数据目录隔离」段。 */
const dataDirRef = vi.hoisted(() => ({ dir: '' }))

vi.mock('../../../infra/pi/pi-paths.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../infra/pi/pi-paths.js')>()
  return {
    ...actual,
    getPiAgentDir: () => dataDirRef.dir,
    // 投影事件源目录（recordsDir 第二参）与生产 getConfigDir 同源，一并重定向
    getConfigDir: () => dataDirRef.dir,
  }
})

// session 存储树数据根（<dataDir>/ext-sessions/）同 ref 重定向——守卫锚与 fixture
// 树根一致的既有形态（session-records.test.ts 同款）
vi.mock('@taiji/shared/paths', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@taiji/shared/paths')>()
  return {
    ...actual,
    getDataDir: () => dataDirRef.dir,
  }
})

// 文件级装置：worker 进程唯一且永不创建的 void 路径（forks 池每文件独立进程，pid 分区
// 足够防撞）——目录缺席 = coldReadDomain 静默空读（首建缺省语义），并发 worker 写共享
// tmp 数据目录的 fixture 对本文件不可见，且无需任何建删清理
beforeEach(() => { dataDirRef.dir = join(tmpdir(), `session-records-reconcile-void-${process.pid}`) })
afterEach(() => {
  dataDirRef.dir = ''
  setLogReportSink(null)
  vi.restoreAllMocks()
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

/** 按帧类型过滤 publish 调用（消息形状由调用处断言收窄，与 session-records.test.ts 同宽松度）。 */
function framesOf(publish: ReturnType<typeof vi.fn>, type: string): Array<[string, unknown]> {
  return publish.mock.calls.filter(([, m]) => (m as { type: string }).type === type) as Array<[string, unknown]>
}

/** 走一轮「失效 → 防抖 → 全量拉取」把派生缓存落上内容（发布与否随检查/bus 状态）。 */
async function seedRound(
  records: SessionRecords,
  fire: (sid: string) => void,
  client: { getEntries: ReturnType<typeof vi.fn> },
  entries: unknown[],
  leafId: string,
  sid = 's1',
): Promise<void> {
  fire(sid)
  client.getEntries.mockResolvedValue({ data: { entries, leafId } })
  records.invalidateRecordEntries(sid, 'subagent-record')
  await flushDebounce()
}

// ── 发布门换基线（D2：发布判定 = 派生快照 vs 已发布快照）────────────────────

describe('送达水位发布门', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it('正常路径首发：两家族帧发布且内容等价（帧形态与水位门前逐一等价）', async () => {
    const { records, publish, client } = makeRecords()
    const fire = registerSession(records)
    await seedRound(records, fire, client, [
      ...subagentRecordEntries('sa-1', 'running', 'e1'),
      planStateEntry(fullPlanData('awaiting'), 'e3'),
    ], 'e3')

    expect(framesOf(publish, 'session.subagents')).toHaveLength(1)
    expect((framesOf(publish, 'session.subagents')[0][1] as { payload: { subagents: Array<{ subagentId: string }> } }).payload.subagents)
      .toEqual([expect.objectContaining({ subagentId: 'sa-1', status: 'running' })])
    expect(framesOf(publish, 'session.planState')).toHaveLength(1)
  })

  it('稳态零帧：快照==水位 → 重复对账（agent_settled 路径）零帧', async () => {
    const { records, publish, client } = makeRecords()
    const fire = registerSession(records)
    await seedRound(records, fire, client, [...subagentRecordEntries('sa-1', 'running', 'e1')], 'e1')
    expect(publish).toHaveBeenCalledTimes(1)

    // 空增量：派生不变、水位已推进 → agent_settled 路径零帧
    client.getEntries.mockResolvedValue({ data: { entries: [], leafId: 'e1' } })
    records.reconcileRecordEntries('s1')
    await Promise.resolve()
    await Promise.resolve()
    expect(publish).toHaveBeenCalledTimes(1)
  })

  it('同值增量（新 entryId 同内容）不发布（水位 diff 恒空）', async () => {
    const { records, publish, client } = makeRecords()
    const fire = registerSession(records)
    await seedRound(records, fire, client, [...subagentRecordEntries('sa-1', 'running', 'e1')], 'e1')
    expect(publish).toHaveBeenCalledTimes(1)

    client.getEntries.mockResolvedValue({ data: { entries: [...subagentRecordEntries('sa-1', 'running', 'e9')], leafId: 'e9' } })
    records.invalidateRecordEntries('s1', 'subagent-record')
    await flushDebounce()
    expect(publish).toHaveBeenCalledTimes(1)
  })

  it('fullRebuild 内容不变零帧（cursor 自愈全量重新拉取旧形态发冗余帧——A5 已知差异锁定）', async () => {
    const { records, publish, client } = makeRecords()
    const fire = registerSession(records)
    await seedRound(records, fire, client, [...subagentRecordEntries('sa-1', 'running', 'e1')], 'e1')
    expect(publish).toHaveBeenCalledTimes(1)

    // 游标失效自愈：丢 cursor → 全量重建，全集内容不变 → 水位存续 diff 空 → 零新帧
    client.getEntries.mockImplementation(async (since?: string) => {
      if (since !== undefined) throw new Error('Entry not found: e1')
      return { data: { entries: [...subagentRecordEntries('sa-1', 'running', 'e1')], leafId: 'e1' } } as GetEntriesResult
    })
    records.invalidateRecordEntries('s1', 'subagent-record')
    await flushDebounce()
    expect(client.getEntries).toHaveBeenCalledWith() // 全量重建确已发生
    expect(publish).toHaveBeenCalledTimes(1) // 但零冗余帧
  })
})

// ── A3：检查/发布门跳静默丢自愈（注入单测）──────────────────────────────────

describe('A3 检查/发布门跳自愈（注入单测）', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it('A3a hasSession 瞬态 false：publish 未发生 → 水位滞留 → 对账触发补发（fetch 空增量）', async () => {
    let alive = false // 瞬态 false：session 未销毁（如 bus 重建窗口），检查拦发布
    const { records, publish, client } = makeRecords({ hasSession: vi.fn(() => alive) })
    const fire = registerSession(records)
    await seedRound(records, fire, client, [...subagentRecordEntries('sa-1', 'running', 'e1')], 'e1')
    // merge 已完成（cache 有子代理）但 publish 未发生 → 水位滞留
    expect(publish).not.toHaveBeenCalled()

    // 检查恢复 + pi 侧无新增（fetch 空增量）——merge 信号基线下无帧可发，水位门必须补发
    alive = true
    client.getEntries.mockResolvedValue({ data: { entries: [], leafId: 'e1' } })
    records.reconcileRecordEntries('s1')
    await Promise.resolve()
    await Promise.resolve()
    expect(client.getEntries).toHaveBeenCalledWith('e1') // 增量拉取（空 delta）
    const subFrames = framesOf(publish, 'session.subagents')
    expect(subFrames).toHaveLength(1)
    expect((subFrames[0][1] as { payload: { subagents: Array<{ subagentId: string; status: string }> } }).payload.subagents)
      .toEqual([expect.objectContaining({ subagentId: 'sa-1', status: 'running' })])

    // 补发后快照==水位==权威：重复对账零帧
    records.reconcileRecordEntries('s1')
    await Promise.resolve()
    await Promise.resolve()
    expect(framesOf(publish, 'session.subagents')).toHaveLength(1)
  })

  it('A3b bus 未注入窗口：publish 短路（水位滞留）→ bus 注入后对账补发', async () => {
    let bus: IMessageBus | null = null
    const { records, publish, client } = makeRecords({ getMessageBus: () => bus })
    const fire = registerSession(records)
    await seedRound(records, fire, client, [...subagentRecordEntries('sa-1', 'running', 'e1')], 'e1')
    expect(publish).not.toHaveBeenCalled() // getMessageBus() 短路：无帧、水位未推进

    bus = { publish } as unknown as IMessageBus
    client.getEntries.mockResolvedValue({ data: { entries: [], leafId: 'e1' } })
    records.reconcileRecordEntries('s1')
    await Promise.resolve()
    await Promise.resolve()
    expect(framesOf(publish, 'session.subagents')).toHaveLength(1)
  })

  it('A3c 断连丢弃行为锁定：publish 完成（零订阅者形态）→ 水位推进 → 重连后 diff 空', async () => {
    // runtime 侧不可观测订阅者——fake bus 的 publish 恒完成 = 断连丢弃形态的可达注入。
    // 行为锁定：publish 完成即推进（回放覆盖该形态，水位结构性不触发补发）
    const { records, publish, client } = makeRecords()
    const fire = registerSession(records)
    await seedRound(records, fire, client, [...subagentRecordEntries('sa-1', 'running', 'e1')], 'e1')
    expect(publish).toHaveBeenCalledTimes(1)

    client.getEntries.mockResolvedValue({ data: { entries: [], leafId: 'e1' } })
    records.reconcileRecordEntries('s1')
    await Promise.resolve()
    await Promise.resolve()
    expect(publish).toHaveBeenCalledTimes(1) // diff 恒空：零补发帧
  })
})

// ── agent_settled 路径（reconcileRecordEntries 入口）──────────────────────────

describe('agent_settled 路径（reconcileRecordEntries）', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it('扫描域门：纯聊天 session（缓存为空、从未派生子代理）对账 no-op', async () => {
    const { records, client } = makeRecords()
    const fire = registerSession(records)
    fire('s1') // 注册即缓存就位，但从未有子代理 → 域外
    records.reconcileRecordEntries('s1')
    await Promise.resolve()
    await Promise.resolve()
    expect(client.getEntries).not.toHaveBeenCalled()
  })

  it('未注册 session 对账 no-op', () => {
    const { records, client } = makeRecords()
    records.reconcileRecordEntries('s-unknown')
    expect(client.getEntries).not.toHaveBeenCalled()
  })

  it('与在途防抖拉取经 inflight 合并（对账撞在途不重复 RPC）', async () => {
    const { records, client } = makeRecords()
    const fire = registerSession(records)
    await seedRound(records, fire, client, [...subagentRecordEntries('sa-1', 'running', 'e1')], 'e1')

    let release!: (v: GetEntriesResult) => void
    client.getEntries.mockImplementation(async () => new Promise<GetEntriesResult>((resolve) => { release = resolve }))
    records.reconcileRecordEntries('s1') // 路径 A：拉取挂起（inflight 已设）
    await Promise.resolve()
    records.reconcileRecordEntries('s1') // 路径 B：对账撞在途 → 复用 inflight
    await Promise.resolve()
    release({ data: { entries: [], leafId: 'e1' } })
    await Promise.resolve()
    await Promise.resolve()
    expect(client.getEntries).toHaveBeenCalledTimes(2) // seedRound 1 次 + 对账 1 次（无第三次）
  })
})

// ── 重注册空水位（D3 ②：重注册即重建 + 空水位首发布）───────────────────────

describe('重注册空水位', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it('销毁后重注册：新缓存空水位 → 首次拉取 diff 全量非空 → 全量首发布', async () => {
    const { records, publish, client } = makeRecords()
    const fire = registerSession(records)
    await seedRound(records, fire, client, [...subagentRecordEntries('sa-1', 'running', 'e1')], 'e1')
    expect(framesOf(publish, 'session.subagents')).toHaveLength(1)

    // 销毁（水位随 cache 同批清理）→ 重注册 → 首失效全量重新拉取（cursor=null）
    records.onSessionDisposed('s1')
    await seedRound(records, fire, client, [...subagentRecordEntries('sa-1', 'running', 'e1')], 'e1')
    const subFrames = framesOf(publish, 'session.subagents')
    expect(subFrames).toHaveLength(2) // 空水位 vs 快照 diff 全量非空 → 重新发布
    expect(client.getEntries).toHaveBeenCalledWith() // 全量路径
  })
})

// ── A5 反向：无 reload 回归验证（消费端最终视图等价 + 帧序列为改动前子集）──────

describe('A5 反向：无 reload 演进序列', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it('帧只在真实内容变化时发；最终帧 == 派生终态（消费端视图等价）', async () => {
    const { records, publish, client } = makeRecords()
    const fire = registerSession(records)

    // 轮 1：subagent 起跑（entry）
    await seedRound(records, fire, client, [
      ...subagentRecordEntries('sa-1', 'running', 'e1'),
    ], 'e1')
    expect(publish).toHaveBeenCalledTimes(1) // subagents 全量帧

    // 轮 2（增量）：subagent 轮终（result 写入，entry）+ plan 进入（entry）
    client.getEntries.mockResolvedValue({
      data: { entries: [
        ...subagentRecordEntries('sa-1', 'idle', 'e3', { result: 'round output' }),
        planStateEntry(fullPlanData('awaiting'), 'e5'),
      ], leafId: 'e5' },
    })
    records.invalidateRecordEntries('s1', 'subagent-record')
    await flushDebounce()
    expect(publish).toHaveBeenCalledTimes(3) // +subagents +planState 各一

    // 轮 3（增量）：同值重复 entry（新 entryId 同内容）→ 零帧
    client.getEntries.mockResolvedValue({
      data: { entries: [
        ...subagentRecordEntries('sa-1', 'idle', 'e6', { result: 'round output' }),
        planStateEntry(fullPlanData('awaiting'), 'e8'),
      ], leafId: 'e8' },
    })
    records.invalidateRecordEntries('s1', 'subagent-record')
    await flushDebounce()
    expect(publish).toHaveBeenCalledTimes(3)

    // 消费端最终视图等价：各家族最后帧 == 派生终态
    const lastSubagents = (framesOf(publish, 'session.subagents').at(-1)![1] as { payload: { subagents: Array<{ subagentId: string; status: string; result?: string }> } }).payload.subagents
    expect(lastSubagents).toEqual([expect.objectContaining({ subagentId: 'sa-1', status: 'idle', result: 'round output' })])
    const lastPlan = (framesOf(publish, 'session.planState').at(-1)![1] as { payload: { planState: { state: string } } }).payload.planState
    expect(lastPlan.state).toBe('reviewing')
  })
})

// ── profiling 门①·单测半场：对账轮同值增量最重形态零帧（fake timers）──────────
// 性能水位断言（单轮 ≤100ms）已拆到下方集成门控 describe——单测只测逻辑正确性。

describe('对账轮同值增量全量比对零帧（profiling 门①·单测半场）', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it('faux 规模（50 subagent×2KB + 20 workflow + plan）同值增量对账：增量路径确认 + 全量比对后 diff 空（零帧）', async () => {
    // workflow 域换运行日志推送驱动（E28）：20 个 run 注册走推送，entry 通道只携 subagent + plan。
    const bigTask = 'x'.repeat(2048)
    const subEntries = Array.from({ length: 50 }, (_, i) => subagentRecordEntries(`sa-${i}`, 'idle', `e-sub-${i}`, { task: bigTask, result: bigTask })).flat()
    const entries = [...subEntries, planStateEntry(fullPlanData('awaiting'), 'e-plan')]

    const { records, publish, client } = makeRecords()
    const fire = registerSession(records)

    // 轮 1：全量拉取 + 首发布（建立水位）
    await seedRound(records, fire, client, entries, 'e-plan')
    expect(publish).toHaveBeenCalled()

    // 轮 2（对账，agent_settled 路径）：增量批返回全部同值 entry（新 entryId 同内容）——
    // merge 全量 + 水位全量比对 = 单轮对账最重形态（稳态 diff 路径全走、无 publish 兜底）
    const sameValueDelta = [...entries.map((e) => ({ ...(e as Record<string, unknown>), id: `${(e as { id: string }).id}-r2` }))]
    client.getEntries.mockResolvedValue({ data: { entries: sameValueDelta, leafId: 'e-plan-r2' } })
    const framesBefore = publish.mock.calls.length
    records.reconcileRecordEntries('s1')
    await Promise.resolve()
    await Promise.resolve()

    expect(client.getEntries).toHaveBeenCalledWith('e-plan') // 增量路径确认
    expect(publish.mock.calls.length).toBe(framesBefore) // 全量比对后 diff 空（零帧）
  })
})

// ── profiling 门①·性能水位半场（real timers）——集成门控，本地默认跳过 ─────────

describe.skipIf(
  !INTEGRATION_TESTS_ENABLED,
)(`profiling 门①：单轮对账耗时水位（real timers，性能预算归集成组）${INTEGRATION_TESTS_SKIP_REASON ? `｜skip：${INTEGRATION_TESTS_SKIP_REASON}` : ''}`, () => {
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

    // 轮 1：全量拉取 + 首发布（建立水位）
    client.getEntries.mockResolvedValue({ data: { entries, leafId: 'e-plan' } })
    fire('s1')
    records.invalidateRecordEntries('s1', 'subagent-record')
    await new Promise<void>((resolve) => { setTimeout(resolve, RECORD_ENTRY_DEBOUNCE_MS + 50) })
    expect(publish).toHaveBeenCalled()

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

// ════════════════════════════════════════════════════════════════════
// 撤回派生态失效契约（message-revoke U6d）：丢 cursor 强制全量重建——plan 路径
// 全量扫描接 leafId 活跃路径裁剪（被撤子树 plan-state 不进派生态）、subagent/workflow
// 路径照实不裁（run 真实执行过）、三水位字段刻意存续（照实族内容不变零冗余帧）
// ════════════════════════════════════════════════════════════════════

/** [U6d] 树链 fixture 包装：覆写 parentId（上方 helper 钉 null，分支 fixture 需要链）。 */
function withParent(entry: Record<string, unknown>, parentId: string): Record<string, unknown> {
  return { ...entry, parentId }
}

function messageTreeEntry(id: string, parentId: string | null): Record<string, unknown> {
  return { type: 'message', id, parentId, timestamp: '2026-09-24T00:00:00Z', message: { role: 'user', content: 'x' } }
}

function planTreeEntry(id: string, parentId: string, requirement: string): Record<string, unknown> {
  return { ...planStateEntry({ ...fullPlanData('awaiting'), requirement }, id), parentId }
}

function labelTreeEntry(id: string, parentId: string, targetId: string): Record<string, unknown> {
  return { type: 'label', id, parentId, timestamp: '2026-09-24T00:00:00Z', label: 'taiji:revoked', targetId }
}

/**
 * 撤回前线性链：q → p1（活跃 plan）→ sa1 → m → p2（将撤 plan）→ sa2（将撤 run）。
 * 撤回后形态 = 追加 label 锚（parent = e-sa1 = 撤回点父节点），leafId = label。
 */
function preRevokeEntries(): unknown[] {
  return [
    messageTreeEntry('e-q', null),
    planTreeEntry('e-p1', 'e-q', '活跃路径 plan'),
    ...subagentRecordEntries('sa-1', 'idle', 'e-sa1').map((e) => withParent(e, 'e-p1')),
    messageTreeEntry('e-m', 'e-sa1'),
    planTreeEntry('e-p2', 'e-m', '被撤子树 plan'),
    ...subagentRecordEntries('sa-2', 'idle', 'e-sa2').map((e) => withParent(e, 'e-p2')),
  ]
}

function postRevokeEntries(): unknown[] {
  return [...preRevokeEntries(), labelTreeEntry('e-lbl', 'e-sa1', 'e-m')]
}

/** 末帧 plan requirement（publish 序列的最新派生态）。 */
function lastPlanRequirement(publish: ReturnType<typeof vi.fn>): string | null {
  const frames = framesOf(publish, 'session.planState')
  return (frames.at(-1)![1] as { payload: { planState: { requirement: string | null } } }).payload.planState.requirement
}

/** fire-and-forget 拉取落定（invalidateDerivedState 直触路径无防抖可推进，微任务冲刷）。 */
async function settleRefresh(): Promise<void> {
  await vi.advanceTimersByTimeAsync(0)
  await Promise.resolve()
  await Promise.resolve()
}

describe('U6d 全量重建 plan 路径的活跃路径裁剪', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it('首次拉取（cursor=null 全量）+ 分支 leafId：plan 派生 = 活跃路径值；subagent 照实保留被撤分支 run', async () => {
    const { records, publish, client } = makeRecords()
    const fire = registerSession(records)
    fire('s1')
    client.getEntries.mockResolvedValue({ data: { entries: postRevokeEntries(), leafId: 'e-lbl' } })
    records.invalidateRecordEntries('s1', 'plan-state')
    await flushDebounce()

    expect(framesOf(publish, 'session.planState')).toHaveLength(1)
    expect(lastPlanRequirement(publish)).toBe('活跃路径 plan') // p2（被撤子树）不进派生

    const subFrame = framesOf(publish, 'session.subagents')[0]![1] as { payload: { subagents: Array<{ subagentId: string }> } }
    expect(subFrame.payload.subagents.map((s) => s.subagentId)).toEqual(['sa-1', 'sa-2']) // 照实：不裁
  })

  it('增量轮不裁剪（契约范围）：delta 内 plan-state entry 无 leafId 回溯，原样进派生基线', async () => {
    const { records, publish, client } = makeRecords()
    const fire = registerSession(records)
    fire('s1')
    client.getEntries.mockResolvedValue({ data: { entries: preRevokeEntries(), leafId: 'e-sa2' } })
    records.invalidateRecordEntries('s1', 'subagent-record')
    await flushDebounce()
    client.getEntries.mockClear()

    // delta：窗口内链断裂形态（d2 parent 指向集合外）——若增量被误接 leafId 裁剪，
    // d2 的回溯链断裂会把 d1 误滤（U6a 调用点契约同款 canary）
    client.getEntries.mockResolvedValue({ data: { entries: [
      planTreeEntry('e-d1', 'e-sa2', '增量 plan'),
      planTreeEntry('e-d2', 'e-missing', '增量 plan 2'),
    ], leafId: 'e-d2' } })
    records.invalidateRecordEntries('s1', 'subagent-record')
    await flushDebounce()

    expect(lastPlanRequirement(publish)).toBe('增量 plan 2')
  })
})

describe('U6d invalidateDerivedState 撤回失效契约', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it('丢 cursor 强制全量重建：撤回后 plan 收敛活跃路径值；subagent 内容不变零冗余帧（水位存续）', async () => {
    const { records, publish, client } = makeRecords()
    const fire = registerSession(records)
    fire('s1')
    client.getEntries.mockResolvedValue({ data: { entries: preRevokeEntries(), leafId: 'e-sa2' } })
    records.invalidateRecordEntries('s1', 'subagent-record')
    await flushDebounce()
    // 基线：plan = p2（撤回前的当前态——线性链上物理最后一条）
    expect(lastPlanRequirement(publish)).toBe('被撤子树 plan')
    expect(framesOf(publish, 'session.subagents')).toHaveLength(1)
    client.getEntries.mockClear()

    // 撤回：文件尾多 label 锚，leafId = label
    client.getEntries.mockResolvedValue({ data: { entries: postRevokeEntries(), leafId: 'e-lbl' } })
    records.invalidateDerivedState('s1')
    await settleRefresh()

    // 全量重新拉取（无 since 参——cursor 已丢）+ plan 收敛 + subagent 水位 diff 恒空零帧
    expect(client.getEntries).toHaveBeenCalledWith()
    expect(framesOf(publish, 'session.planState')).toHaveLength(2)
    expect(lastPlanRequirement(publish)).toBe('活跃路径 plan')
    expect(framesOf(publish, 'session.subagents')).toHaveLength(1)
  })

  it('失效落在增量轮在途：cursor 回写不采用，作废本轮重跑全量（forceFullRebuild 竞态安全）', async () => {
    const { records, publish, client } = makeRecords()
    const fire = registerSession(records)
    fire('s1')
    client.getEntries.mockResolvedValue({ data: { entries: preRevokeEntries(), leafId: 'e-sa2' } })
    records.invalidateRecordEntries('s1', 'subagent-record')
    await flushDebounce()
    client.getEntries.mockClear()

    // 在途增量轮：deferred promise 挂起（失效防抖 + agent_settled 边沿与撤回并发的真实竞态形态）
    let releaseInc!: (v: GetEntriesResult) => void
    client.getEntries.mockImplementation(async (since?: string) => {
      if (since !== undefined) {
        return new Promise<GetEntriesResult>((resolve) => { releaseInc = resolve })
      }
      return { data: { entries: postRevokeEntries(), leafId: 'e-lbl' } } as GetEntriesResult
    })
    records.invalidateRecordEntries('s1', 'subagent-record')
    vi.advanceTimersByTime(RECORD_ENTRY_DEBOUNCE_MS) // 同步触发防抖（拉取挂起在途）

    // 撤回失效落在增量轮在途
    records.invalidateDerivedState('s1')
    releaseInc({ data: { entries: [planTreeEntry('e-d1', 'e-sa2', '增量残影 plan')], leafId: 'e-d1' } })
    await settleRefresh()

    // 增量批的 cursor 回写（e-d1）与 plan 残影均被作废：发生全量拉取，plan = 活跃路径值
    expect(client.getEntries).toHaveBeenCalledWith()
    expect(lastPlanRequirement(publish)).toBe('活跃路径 plan')
  })

  it('撤回带走唯一 plan entry（活跃路径空）→ 全量重建收敛发布「未激活」帧，残影清零', async () => {
    const { records, publish, client } = makeRecords()
    const fire = registerSession(records)
    fire('s1')
    // 撤回前：唯一 plan entry 在将撤子树上（q → m → p2）
    client.getEntries.mockResolvedValue({ data: { entries: [
      messageTreeEntry('e-q', null),
      messageTreeEntry('e-m', 'e-q'),
      planTreeEntry('e-p2', 'e-m', '被撤子树 plan'),
    ], leafId: 'e-p2' } })
    records.invalidateRecordEntries('s1', 'subagent-record')
    await flushDebounce()
    expect(lastPlanRequirement(publish)).toBe('被撤子树 plan')

    // 撤回：label 锚 parent = q，活跃路径（lbl → q）无任何 plan entry
    client.getEntries.mockResolvedValue({ data: { entries: [
      messageTreeEntry('e-q', null),
      messageTreeEntry('e-m', 'e-q'),
      planTreeEntry('e-p2', 'e-m', '被撤子树 plan'),
      labelTreeEntry('e-lbl', 'e-q', 'e-m'),
    ], leafId: 'e-lbl' } })
    records.invalidateDerivedState('s1')
    await settleRefresh()

    const frames = framesOf(publish, 'session.planState')
    expect(frames).toHaveLength(2)
    const lastPlan = (frames[1]![1] as { payload: { planState: { isActive: boolean; requirement: string | null } } }).payload.planState
    expect(lastPlan.isActive).toBe(false) // 收敛为「未激活」缺省 View——面板不残影
    expect(lastPlan.requirement).toBeNull()
  })

  it('未激活 session（无缓存条目）→ no-op：不抛错、零 RPC', () => {
    const { records, client } = makeRecords()
    expect(() => records.invalidateDerivedState('s-none')).not.toThrow()
    expect(client.getEntries).not.toHaveBeenCalled()
  })
})

// ── E 程序 N1（摘要投影 G1）：派生视图发布后同拍计数回调 ────────────────────
//
// publishRecordChanges 尾部在 session.subagents 帧命中后调 notifyCountsChanged
// （UR-3 置零：计数读口与帧同一派生视图实例，无窗口）。生产 = Facade 闭包转发
// SessionSummaryPublisher.notifySessionChanged('counts')（publisher 逐字段 diff，无
// 变化零帧）。纯 mock 装置（本文件既有形态）。
describe('E 程序 N1：派生视图发布后同拍计数回调', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it('subagents 帧发布轮 → notifyCountsChanged 恰好一次（携 sessionId）', async () => {
    const notifyCountsChanged = vi.fn()
    const { records, publish, client } = makeRecords({ notifyCountsChanged })
    const fire = registerSession(records)
    await seedRound(records, fire, client, [
      ...subagentRecordEntries('sa-1', 'running', 'e1'),
    ], 'e1')

    expect(framesOf(publish, 'session.subagents')).toHaveLength(1)
    expect(notifyCountsChanged).toHaveBeenCalledTimes(1)
    expect(notifyCountsChanged).toHaveBeenCalledWith('s1')
  })

  it('planState-only 帧（无 subagent/workflow 帧）→ notifyCountsChanged 不触发', async () => {
    const notifyCountsChanged = vi.fn()
    const { records, publish, client } = makeRecords({ notifyCountsChanged })
    const fire = registerSession(records)
    await seedRound(records, fire, client, [
      planStateEntry(fullPlanData('awaiting'), 'e3'),
    ], 'e3')

    expect(framesOf(publish, 'session.planState')).toHaveLength(1)
    expect(notifyCountsChanged).not.toHaveBeenCalled()
  })

  it('零帧轮（稳态快照 == 水位）→ notifyCountsChanged 不触发', async () => {
    const notifyCountsChanged = vi.fn()
    const { records, client } = makeRecords({ notifyCountsChanged })
    const fire = registerSession(records)
    const entries = [...subagentRecordEntries('sa-1', 'running', 'e1')]
    await seedRound(records, fire, client, entries, 'e1')
    expect(notifyCountsChanged).toHaveBeenCalledTimes(1)
    // 第二轮同内容（cursor 前进、派生快照不变）→ 零帧 → 计数回调不触发
    await seedRound(records, fire, client, entries, 'e1')
    expect(notifyCountsChanged).toHaveBeenCalledTimes(1)
  })
})

// ── workflow-member-running（hasRunningSubagentIds / frontierReleased 联动）──

const SESSION = 'sess-member-1'

afterEach(() => {
  setLogReportSink(null)
  vi.restoreAllMocks()
})



afterEach(() => {
  setLogReportSink(null)
  vi.restoreAllMocks()
})

function makeMemberRecords(): { records: SessionRecords; put: (sub: Subagent) => void } {
  const deps: SessionRecordsDeps = {
    pm: { getClient: vi.fn(() => undefined) } as unknown as IProcessManager,
    sessionStore: { scanSessions: vi.fn(() => []) } as unknown as ISessionStore,
    hasSession: () => true,
    getMessageBus: () => ({ publish: vi.fn() } as unknown as IMessageBus),
  }
  const records = new SessionRecords(deps)
  const ensureCache = (records as unknown as { ensureRecordEntriesCache(sid: string): RecordEntriesCache }).ensureRecordEntriesCache.bind(records)
  const cache = ensureCache(SESSION)
  return {
    records,
    put: (sub) => { cache.subagents.set(sub.subagentId, sub) },
  }
}

function memberSubagent(overrides: Partial<Subagent>): Subagent {
  return {
    subagentId: 'sub-1',
    sessionFile: null,
    agent: 'general-purpose',
    slug: 'step-5',
    task: 'do step 5',
    status: 'running',
    origin: 'workflow',
    parentRunId: RUN_ID_A,
    stepIndex: 0,
    ...overrides,
  }
}

/** 构造 0..4 已落定、step 5 在跑后 interrupted 的 run 事件流（step 5 name = 'step-5'）。 */
function frontierAtStep5Events(): ReturnType<typeof runCreated>[] {
  const events: Array<ReturnType<typeof runCreated>> = [runCreated(1, RUN_ID_A, SESSION)]
  let seq = 2
  for (let i = 0; i <= 4; i++) {
    events.push(stepStarted(seq++, i, 1000 + seq))
    events.push(stepSettled(seq++, i, 1000 + seq))
  }
  events.push(stepStarted(seq++, 5, 1050))
  events.push(runInterrupted(seq, 1060))
  return events
}

function makeProjection(store: InMemoryRunLogStore, records: SessionRecords): WorkflowNextProjection {
  const projection = new WorkflowNextProjection({
    io: store,
    hasRunningSubagentIds: (sid, ids) => records.hasRunningSubagentIds(sid, ids),
    hasRunningWorkflowSlugs: (sid, runId, slugs) => records.hasRunningWorkflowSlugs(sid, runId, slugs),
  })
  return projection
}

function patchFrontierStepSubagentId(projection: WorkflowNextProjection, subagentId: string | undefined): void {
  const sessions = (projection as unknown as { sessions: Map<string, Map<string, { run: WorkflowRun }>> }).sessions
  const state = sessions.get(SESSION)?.get(RUN_ID_A)
  if (!state) throw new Error('run not cached')
  const step = state.run.steps[5]
  if (!step) throw new Error('frontier step missing')
  if (subagentId === undefined) delete step.subagentId
  else step.subagentId = subagentId
}

describe('SessionRecords.hasRunningSubagentIds / hasRunningWorkflowSlugs', () => {
  it('hasRunningSubagentIds：按 subagentId 精确判 isSubagentRunning，不看 slug / agent / stepIndex', () => {
    const { records, put } = makeMemberRecords()
    expect(records.hasRunningSubagentIds(SESSION, ['sub-5'])).toBe(false)

    // 记录 slug 截断且与 step.name 不同、stepIndex=0 旧值，只要 subagentId 命中且在跑即 true
    put(memberSubagent({ subagentId: 'sub-5', slug: 'step-5-a-very-long-description-label-trunc', stepIndex: 0 }))
    expect(records.hasRunningSubagentIds(SESSION, ['other-id', 'sub-5'])).toBe(true)
    expect(records.hasRunningSubagentIds(SESSION, ['sub-1'])).toBe(false)

    // 已停（idle / 带 stopReason 的 running）不算在跑
    put(memberSubagent({ subagentId: 'sub-5', status: 'idle' }))
    expect(records.hasRunningSubagentIds(SESSION, ['sub-5'])).toBe(false)
    put(memberSubagent({ subagentId: 'sub-5', status: 'running', stopReason: 'interrupted' }))
    expect(records.hasRunningSubagentIds(SESSION, ['sub-5'])).toBe(false)

    // 无缓存分区的会话返回 false 不抛
    expect(records.hasRunningSubagentIds('sess-no-cache', ['sub-5'])).toBe(false)
  })

  it('hasRunningWorkflowSlugs：只匹配 parentRunId + 精确 slug，不匹配 agent 类型名；空列表恒 false', () => {
    const { records, put } = makeMemberRecords()
    put(memberSubagent({ subagentId: 'sub-2', slug: 'reviewer-label', agent: 'reviewer', stepIndex: 2 }))

    expect(records.hasRunningWorkflowSlugs(SESSION, RUN_ID_A, [])).toBe(false)
    expect(records.hasRunningWorkflowSlugs(SESSION, RUN_ID_A, ['reviewer'])).toBe(false)
    expect(records.hasRunningWorkflowSlugs(SESSION, RUN_ID_A, ['reviewer-label'])).toBe(true)
    expect(records.hasRunningWorkflowSlugs(SESSION, 'wf-other', ['reviewer-label'])).toBe(false)
    expect(records.hasRunningWorkflowSlugs('sess-no-cache', RUN_ID_A, ['reviewer-label'])).toBe(false)
  })
})

describe('WorkflowNextProjection frontierReleased 按 subagentId 精确判定联动', () => {
  it('step.subagentId 在跑即拦截 resume（哪怕 slug 截断/与 step.name 不一致）；落定后放行', () => {
    const { records, put } = makeMemberRecords()
    put(memberSubagent({ subagentId: 'sub-5', slug: 'truncated-other-slug-label', status: 'running' }))

    const store = new InMemoryRunLogStore()
    store.seed(SESSION, RUN_ID_A, frontierAtStep5Events())
    const projection = makeProjection(store, records)
    projection.listViews(SESSION) // 首次冷读入缓存
    patchFrontierStepSubagentId(projection, 'sub-5')

    const blocked = projection.listViews(SESSION)[0]!
    expect(blocked.steps.find((s) => s.stepIndex === 5)?.status).toBe('interrupted')
    expect(blocked.resumable).toEqual({ resumable: false, code: 'run_already_running', reason: 'frontier_active' })
    expect(blocked.ops.resume.allowed).toBe(false)

    put(memberSubagent({ subagentId: 'sub-5', slug: 'truncated-other-slug-label', status: 'idle' }))
    expect(projection.listViews(SESSION)[0]!.resumable).toEqual({ resumable: true })
  })

  it('无绑定 subagentId 时短 slug 兜底精确比 slug（不匹配 agent 类型名）；长 slug >35 字不误锁同名类型成员', () => {
    const { records, put } = makeMemberRecords()
    put(memberSubagent({ subagentId: 'sub-2', slug: 'reviewer-label', agent: 'reviewer', status: 'running' }))

    const store = new InMemoryRunLogStore()
    store.seed(SESSION, RUN_ID_A, frontierAtStep5Events())
    const projection = makeProjection(store, records)
    projection.listViews(SESSION)
    patchFrontierStepSubagentId(projection, undefined)
    const sessions = (projection as unknown as { sessions: Map<string, Map<string, { run: WorkflowRun }>> }).sessions

    // 成员 agent 类型名 = 'reviewer' 但 slug = 'reviewer-label'：step.name='reviewer' 不再因 agent 类型名相等误锁
    sessions.get(SESSION)!.get(RUN_ID_A)!.run.steps[5]!.name = 'reviewer'
    expect(projection.listViews(SESSION)[0]!.resumable).toEqual({ resumable: true })

    // 成员的 slug 恰好等于 'reviewer'：精确 slug 兜底命中（短 name 且未绑 subagentId）
    put(memberSubagent({ subagentId: 'sub-2', slug: 'reviewer', agent: 'reviewer', status: 'running' }))
    expect(projection.listViews(SESSION)[0]!.resumable).toMatchObject({ code: 'run_already_running', reason: 'frontier_active' })

    // 长 name > 35 字（slug 会被截断）且 subagentId 缺失：即便存在同前缀 slug / agent 类型名成员也不据此误锁，交引擎预检
    const longName = 'a-very-long-workflow-agent-description-that-exceeds-35-chars'
    put(memberSubagent({ subagentId: 'sub-3', slug: longName.slice(0, 35), agent: longName, status: 'running' }))
    sessions.get(SESSION)!.get(RUN_ID_A)!.run.steps[5]!.name = longName
    delete sessions.get(SESSION)!.get(RUN_ID_A)!.run.steps[5]!.subagentId
    expect(projection.listViews(SESSION)[0]!.resumable).toEqual({ resumable: true })
  })
})
