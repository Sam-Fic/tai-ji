/**
 * workflow 可视化 U3 两 RPC 契约测试（workflow-visualization 设计 §3.1-4 / §3.1-5，
 * SessionRecords 服务级——经真实 workflow2 journal fixture 驱动；B11① 换源后拉取
 * 单源 = workflow2 journal 磁盘冷读 `<dataDir>/ext-sessions/<mainSessionId>/workflow/runs/<runId>.jsonl`）：
 *
 * - session.getWorkflowRunEvents：journal 全量读 + 大字段 2KB 截断（shared
 *   WORKFLOW_RUN_EVENT_TRUNCATE_BYTES 白名单；现行投影可触发面 = args / scriptSource /
 *   result / entryMessage——worker-log.message 按 entryMessage 键标注；step.started 不再
 *   透传 input 全文，只带 inputHash）+ truncatedFields 逐行标注 + 骨架字段透传；
 *   record_not_found（runId 不在本会话 runs 目录 / journal 已清理 / 白名单拒绝归并单码 /
 *   runId 词表防穿越）+ legacy_format_unsupported（仅存旧 `.record.jsonl` 一刀切拒读，
 *   裁决 2=A，journal 在场时新格式优先）；RPC 通道错误（非 ENOENT fs 错误）上抛；
 *   oversize 降级（journal 超 READ_PRECHECK_MAX_BYTES——不全文读取，events 恒空 +
 *   oversize 标志，RT-4#8「不可用 ≠ 无数据」分形）。
 * - session.getWorkflowDag：错误码四形态全枚举（no_script_source / record_not_found /
 *   path_rejected / legacy_format_unsupported）+ 解析零否决权（坏源码不产 parse_failed
 *   错误臂——parsed:false 随骨架透出 + dag 降级空节点，解析结果确定性缓存）+ runId
 *   内存缓存仅缓存成功结果 + 缓存 LRU 上界 5（第 6 个 run 逐出最旧——被逐出者重新
 *   拉取读盘、最近者仍缓存命中）。
 *
 * 测试写删目标 = mkdtemp tmp 自建自删（红线：vitest guard）；getConfigDir（路由派生域）/
 * getPiAgentDir + getSessionStoreDir（读侧白名单双锚）经 vi.mock 指向 tmp。journalPath 是
 * 路由层派生物（无旧 recordPath 注入面），白名单拒绝用例经锚点改指构造。
 *
 * 运行：cd packages/runtime && TAIJI_TEST_INTEGRATION=1 npx vitest run src/services/session/__tests__/workflow-viz-run-events-rpc.test.ts --project=main
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { closeSync, ftruncateSync, mkdirSync, mkdtempSync, openSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { IProcessManager } from '../../ports/pi-engine.js'
import type { ISessionStore } from '../../ports/session.js'
import type { SessionRecordsDeps } from '../session-records.js'
import { SessionRecords } from '../session-records.js'
import { READ_PRECHECK_MAX_BYTES, WORKFLOW_RUN_EVENT_TRUNCATE_BYTES } from '@taiji/shared'
import type { WorkflowRunEventEntry, WorkflowRunEventsReply, WorkflowDagReply } from '@taiji/shared'

const SID = 's1'
/** 新格式 runId 词表形态（wf2-<毫秒时戳>-<12 hex>）——isWorkflowRunId 白名单是路由定位的前提。 */
const RUN_ID = 'wf2-1765500000000-abcdefabcdef'

/** run.created 条目 argsSummary 的派生上限（workflow2-events-entry WF2_ARGS_SUMMARY_MAX_CHARS 同值镜像，模块内常量不导出）。 */
const ARGS_SUMMARY_MAX_CHARS = 200

/** 路由派生域与读侧白名单双锚的重定向目标（hoisted：vi.mock 工厂内引用；判定域 = tmp）。 */
const mockedDirs = vi.hoisted(() => ({ configDir: '', piAgentDir: '', storeDir: '' }))

vi.mock('../../../infra/pi/pi-paths.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../infra/pi/pi-paths.js')>()
  // getConfigDir = 数据根（runsDir 路由派生）；getPiAgentDir = 白名单锚（pi 宿主树域）
  return { ...actual, getConfigDir: () => mockedDirs.configDir, getPiAgentDir: () => mockedDirs.piAgentDir }
})

vi.mock('@taiji/shared/paths', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@taiji/shared/paths')>()
  // getSessionStoreDir = 白名单锚（session 存储树域）
  return { ...actual, getSessionStoreDir: () => mockedDirs.storeDir }
})

let dir: string
let runsDir: string
let journalPath: string
let legacyRecordPath: string

/** 可解析骨架脚本（2 节点、phase review——调用点坐标 L3C9 / L4C9，与 step.started.callSiteId 查表对账）。 */
const DAG_SCRIPT = [
  'phase("review")',
  'parallel([',
  // 可区分 name：同 phase 无名调用点会被解析器按不可区分调用点合并收尾，
  // 本测试锚定通道透传形态而非解析器语义（合并在 parser 单测覆盖）
  '  () => agent("sec", { name: "reviewer-security" }),',
  '  () => agent("perf", { name: "reviewer-perf" }),',
  '])',
].join('\n')

/** DAG_SCRIPT 骨架两调用点的解析坐标（callSiteId 1 / 2 查表结果；探针核实）。 */
const SITE1_COORD = { line: 3, column: 9 }
const SITE2_COORD = { line: 4, column: 9 }

/** 单调用点脚本（1 节点）——LRU 淘汰测试里换脚本观察「重新拉取读盘 vs 缓存命中」。 */
const SOLO_SCRIPT = 'agent("solo", { name: "solo-agent" })'

/** run.created 首帧（v:1 信封；overrides 可覆写任意字段，undefined 值 JSON 序列化时整体缺席）。 */
function runCreatedFrame(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    v: 1,
    type: 'run.created',
    seq: 1,
    ts: 1000,
    runId: RUN_ID,
    mainSessionId: SID,
    workflowName: 'flow',
    displayScriptPath: '/tmp/scripts',
    scriptSource: SOLO_SCRIPT,
    args: { prompt: 'task=demo' },
    ...overrides,
  }
}

/** 写 run journal fixture（覆盖式；行 = workflow2 事件 v:1 信封 JSONL，seq 从 1 连续）。 */
function writeJournal(frames: Array<Record<string, unknown>>): void {
  writeFileSync(journalPath, frames.map((f) => JSON.stringify(f)).join('\n') + '\n', 'utf8')
}

/** 超过 2KB 截断阈值的文本。 */
function overThresholdText(pad = 'x'): string {
  return pad.repeat(WORKFLOW_RUN_EVENT_TRUNCATE_BYTES + 512)
}

function makeRecords(sessionStoreOverride?: ISessionStore['scanSessions']): SessionRecords {
  const deps: SessionRecordsDeps = {
    pm: { getClient: vi.fn(() => ({})) } as unknown as IProcessManager,
    sessionStore: {
      scanSessions: sessionStoreOverride ?? vi.fn(() => []),
    } as unknown as ISessionStore,
    hasSession: vi.fn(() => true),
    getMessageBus: () => null,
  }
  return new SessionRecords(deps)
}

/**
 * DAG 成功臂 additive skeleton 的形状守卫窄化（shared 类型未声明的附加 wire 字段，
 * unknown + 守卫——禁 as 直取，消费同 reader 头注释约定）。
 */
function skeletonOf(reply: WorkflowDagReply): { parsed: boolean } | undefined {
  if (!('dag' in reply)) return undefined
  const raw: unknown = reply
  if (typeof raw !== 'object' || raw === null || !('skeleton' in raw)) return undefined
  const skeleton: unknown = (raw as { skeleton?: unknown }).skeleton
  if (typeof skeleton !== 'object' || skeleton === null || !('parsed' in skeleton)) return undefined
  return { parsed: (skeleton as { parsed?: unknown }).parsed === true }
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'wf-viz-rpc-'))
  // 现行布局：runsDir = 路由层按 sessionId 派生（resolvePiWorkflowRunsDir 同式）；
  // 旧 .record.jsonl 与新 .jsonl 同目录按后缀隔离（裁决 2=A）
  runsDir = join(dir, 'ext-sessions', SID, 'workflow', 'runs')
  journalPath = join(runsDir, `${RUN_ID}.jsonl`)
  legacyRecordPath = join(runsDir, `${RUN_ID}.record.jsonl`)
  mkdirSync(runsDir, { recursive: true })
  writeJournal([runCreatedFrame()])
  mockedDirs.configDir = dir
  mockedDirs.piAgentDir = join(dir, 'agent')
  mockedDirs.storeDir = join(dir, 'ext-sessions')
})

afterEach(() => {
  mockedDirs.configDir = ''
  mockedDirs.piAgentDir = ''
  mockedDirs.storeDir = ''
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})

describe('session.getWorkflowRunEvents（§3.1-4 事件流拉取）', () => {
  it('成功形态：骨架字段透传 + 大字段 2KB 截断 + truncatedFields 逐行标注', async () => {
    const ARGS_VALUE = { prompt: overThresholdText('a') }
    writeJournal([
      runCreatedFrame({ args: ARGS_VALUE, scriptSource: overThresholdText('s') }),
      { v: 1, type: 'phase.entered', seq: 2, ts: 1050, occurrenceIndex: 0, phase: 'review' },
      {
        v: 1, type: 'step.started', seq: 3, ts: 1100, stepIndex: 0, attempt: 1,
        name: 'reviewer-security', phase: 'review', inputHash: 'h0', reuse: false,
      },
      {
        v: 1, type: 'step.settled', seq: 4, ts: 1300, stepIndex: 0, attempt: 1, outcome: 'done',
        durationMs: 200, result: { text: overThresholdText('r') },
      },
      { v: 1, type: 'run.logged', seq: 5, ts: 1310, level: 'log', message: 'hi' },
    ])
    const records = makeRecords()
    const reply: WorkflowRunEventsReply = await records.getWorkflowRunEvents(SID, RUN_ID)
    expect(reply).toHaveProperty('events')
    expect(reply.sessionId).toBe(SID) // C-comm-05：两臂恒带 sessionId
    if (!('events' in reply)) throw new Error('expected success arm')
    const created = reply.events.find((e): e is Extract<WorkflowRunEventEntry, { type: 'run-created' }> => e.type === 'run-created')
    const phaseStarted = reply.events.find((e): e is Extract<WorkflowRunEventEntry, { type: 'phase-started' }> => e.type === 'phase-started')
    const started = reply.events.find((e): e is Extract<WorkflowRunEventEntry, { type: 'agent-started' }> => e.type === 'agent-started')
    const settled = reply.events.find((e): e is Extract<WorkflowRunEventEntry, { type: 'agent-settled' }> => e.type === 'agent-settled')
    const workerLog = reply.events.find((e): e is Extract<WorkflowRunEventEntry, { type: 'worker-log' }> => e.type === 'worker-log')

    // 大字段截断：白名单字段命中 + 值为字节上限内前缀（多字节安全截断后 ≤2048 字节）
    expect(created!.truncatedFields).toEqual(['args', 'scriptSource'])
    expect(Buffer.byteLength(created!.args ?? '', 'utf8')).toBeLessThanOrEqual(WORKFLOW_RUN_EVENT_TRUNCATE_BYTES)
    expect(Buffer.byteLength(created!.scriptSource ?? '', 'utf8')).toBeLessThanOrEqual(WORKFLOW_RUN_EVENT_TRUNCATE_BYTES)
    // argsSummary = args JSON 的上限字符派生前缀（摘要位自有上限，不经 2KB 通道）
    expect(created!.argsSummary).toBe(JSON.stringify(ARGS_VALUE).slice(0, ARGS_SUMMARY_MAX_CHARS))
    expect(created!.scriptPath).toBe('/tmp/scripts')
    expect(settled!.truncatedFields).toEqual(['result'])
    expect(Buffer.byteLength(settled!.result ?? '', 'utf8')).toBeLessThanOrEqual(WORKFLOW_RUN_EVENT_TRUNCATE_BYTES)

    // 骨架字段透传（Gantt 对账口径 = ts/type/taskIndex/attempt/phase/durationMs/outcome）
    expect(phaseStarted).toEqual({ type: 'phase-started', ts: 1050, seq: 2, phase: 'review' })
    expect(started).toMatchObject({ type: 'agent-started', ts: 1100, seq: 3, taskIndex: 0, attempt: 1, phase: 'review', agentName: 'reviewer-security' })
    expect(settled).toMatchObject({ type: 'agent-settled', ts: 1300, taskIndex: 0, attempt: 1, outcome: 'done', durationMs: 200 })
    // 无截断行不造 truncatedFields 键（缺省 = 无截断）
    expect(started).not.toHaveProperty('truncatedFields')
    expect(workerLog).not.toHaveProperty('truncatedFields')
    expect(phaseStarted).not.toHaveProperty('truncatedFields')
  })

  it('worker-log：超长 message 按 entryMessage 键 2KB 截断 + truncatedFields 标注；短行不造键', async () => {
    writeJournal([
      runCreatedFrame(),
      { v: 1, type: 'run.logged', seq: 2, ts: 1100, level: 'warn', message: overThresholdText('w') },
      { v: 1, type: 'run.logged', seq: 3, ts: 1200, level: 'log', message: 'hi' },
    ])
    const records = makeRecords()
    const reply: WorkflowRunEventsReply = await records.getWorkflowRunEvents(SID, RUN_ID)
    if (!('events' in reply)) throw new Error('expected success arm')
    const logs = reply.events.filter((e): e is Extract<WorkflowRunEventEntry, { type: 'worker-log' }> => e.type === 'worker-log')
    expect(logs).toHaveLength(2)
    // 超长行：message 为字节上限内前缀 + level 透传 + truncatedFields 标注白名单键 entryMessage
    expect(Buffer.byteLength(logs[0]!.entry.message, 'utf8')).toBeLessThanOrEqual(WORKFLOW_RUN_EVENT_TRUNCATE_BYTES)
    expect(logs[0]!.entry.message.startsWith('w')).toBe(true)
    expect(logs[0]!.entry.level).toBe('warn')
    expect(logs[0]!.truncatedFields).toEqual(['entryMessage'])
    // 短行：原样透传，不造 truncatedFields 键（缺省 = 无截断）
    expect(logs[1]).toEqual({ type: 'worker-log', ts: 1200, seq: 3, entry: { level: 'log', message: 'hi' } })
  })

  it('run-created 帧缺 args：argsSummary 派生回退（JSON.stringify({})，键恒在不透传 undefined）', async () => {
    writeJournal([runCreatedFrame({ args: undefined })])
    const records = makeRecords()
    const reply: WorkflowRunEventsReply = await records.getWorkflowRunEvents(SID, RUN_ID)
    if (!('events' in reply)) throw new Error('expected success arm')
    const created = reply.events.find(
      (e): e is Extract<WorkflowRunEventEntry, { type: 'run-created' }> => e.type === 'run-created',
    )
    expect(created).toBeDefined()
    // args 缺席 → 空参数对象 JSON 派生：argsSummary 与 args 两键恒在、值非 undefined
    // （不透传 undefined，防 renderer 渲染字面 undefined）
    expect(created!.argsSummary).toBe('{}')
    expect(created!.args).toBe('{}')
  })

  it('agent-started 调用点坐标经 callSiteId→骨架查表解析透传：不截断、不进 truncatedFields；无 callSiteId 不造键', async () => {
    writeJournal([
      runCreatedFrame({ scriptSource: DAG_SCRIPT }),
      {
        v: 1, type: 'step.started', seq: 2, ts: 1100, stepIndex: 0, attempt: 1, name: 'reviewer',
        phase: 'review', callSiteId: 1, memberSubagentId: 'rec-review-1', inputHash: 'h0', reuse: false,
      },
      // 无 callSiteId（未归属实例）：坐标不造键
      { v: 1, type: 'step.started', seq: 3, ts: 1200, stepIndex: 1, attempt: 1, name: 'fixer', inputHash: 'h1', reuse: false },
      { v: 1, type: 'step.started', seq: 4, ts: 1300, stepIndex: 2, attempt: 1, name: 'dev', callSiteId: 2, inputHash: 'h2', reuse: false },
    ])
    const records = makeRecords()
    const reply: WorkflowRunEventsReply = await records.getWorkflowRunEvents(SID, RUN_ID)
    if (!('events' in reply)) throw new Error('expected success arm')
    const started = reply.events.filter(
      (e): e is Extract<WorkflowRunEventEntry, { type: 'agent-started' }> => e.type === 'agent-started',
    )
    expect(started).toHaveLength(3)
    // callSiteId=1 → 骨架查表坐标（callSiteId 数字本身不透传——坐标是首帧源码骨架的解析产物）
    expect(started[0]).toMatchObject({ taskIndex: 0, attempt: 1, phase: 'review', memberSubagentId: 'rec-review-1', callSite: SITE1_COORD })
    expect(started[0]).not.toHaveProperty('callSiteId')
    expect(started[1]).toEqual({ type: 'agent-started', ts: 1200, seq: 3, taskIndex: 1, agentName: 'fixer', attempt: 1 })
    expect(started[2]).toMatchObject({ taskIndex: 2, callSite: SITE2_COORD })
    // 坐标是短结构化数据，不在截断白名单：无截断行不造 truncatedFields 键
    expect(started[2]).not.toHaveProperty('truncatedFields')
  })

  it('agent-started 调用点坐标经 RPC JSON 往返无损（renderer 侧拿到的与骨架查表坐标逐字段相等）', async () => {
    writeJournal([
      runCreatedFrame({ scriptSource: DAG_SCRIPT }),
      {
        v: 1, type: 'step.started', seq: 2, ts: 1100, stepIndex: 0, attempt: 1, name: 'reviewer',
        callSiteId: 1, inputHash: 'h0', reuse: false,
      },
    ])
    const records = makeRecords()
    const reply: WorkflowRunEventsReply = await records.getWorkflowRunEvents(SID, RUN_ID)
    if (!('events' in reply)) throw new Error('expected success arm')
    // WS 通道序列化形态（JSON 往返）与骨架查表产物逐字段相等
    const roundTrip = JSON.parse(JSON.stringify(reply.events[1]))
    expect(roundTrip).toEqual({
      type: 'agent-started', ts: 1100, seq: 2, taskIndex: 0, agentName: 'reviewer', attempt: 1, callSite: SITE1_COORD,
    })
  })

  it('record_not_found：runId 不在本会话 runs 目录与 journal 已清理（ENOENT）', async () => {
    const noJournal = makeRecords()
    const reply1 = await noJournal.getWorkflowRunEvents(SID, 'wf2-1765500000001-111111111111')
    expect(reply1).toEqual({ sessionId: SID, runId: 'wf2-1765500000001-111111111111', code: 'record_not_found', message: expect.any(String) })

    rmSync(journalPath)
    const reply2 = await noJournal.getWorkflowRunEvents(SID, RUN_ID)
    expect(reply2).toEqual({ sessionId: SID, runId: RUN_ID, code: 'record_not_found', message: expect.any(String) })
  })

  it('路径白名单拒绝归并 record_not_found（事件流结构化闭集单码；留痕文案）', async () => {
    // journal 在场（路由可定位），读侧白名单双锚改指他处 = 防御形态
    // （journalPath 是路由派生物，无旧 recordPath 注入面——拒绝经锚点改指构造）
    mockedDirs.piAgentDir = join(dir, 'elsewhere-agent')
    mockedDirs.storeDir = join(dir, 'elsewhere-store')
    const records = makeRecords()
    const reply = await records.getWorkflowRunEvents(SID, RUN_ID)
    expect(reply).toEqual({ sessionId: SID, runId: RUN_ID, code: 'record_not_found', message: expect.stringContaining('rejected by allowlist') })
  })

  it('非常规文件（目录）→ 结构化 record_not_found（读侧 fail-closed：常规文件前置拦截，不区分缺失形态）', async () => {
    rmSync(journalPath)
    mkdirSync(journalPath, { recursive: true }) // 目录：openRegularFileSync 前置判非常规
    const records = makeRecords()
    const reply = await records.getWorkflowRunEvents(SID, RUN_ID)
    expect(reply).toEqual({ sessionId: SID, runId: RUN_ID, code: 'record_not_found', message: expect.any(String) })
  })

  it('runId 词表防穿越归一 record_not_found（查询通道结构性拒绝：不经 session 扫描、不抛错）', async () => {
    const scanSessions = vi.fn(() => { throw new Error('disk unavailable') })
    const records = makeRecords(scanSessions)
    const reply = await records.getWorkflowRunEvents(SID, '../escape/run-x')
    expect(reply).toEqual({ sessionId: SID, runId: '../escape/run-x', code: 'record_not_found', message: expect.any(String) })
    // B11① 换源后查询 = 磁盘路径派生单源：session 扫描不再参与读路径（旧 scanSessions 前置臂退役）
    expect(scanSessions).not.toHaveBeenCalled()
  })

  it('oversize：journal 超 READ_PRECHECK_MAX_BYTES 不全文读取——events 恒空 + oversize 标志（RT-4#8 分形）', async () => {
    // 稀疏文件撑过阈值（ftruncate 不写真实数据，磁盘占用近零）
    const fd = openSync(journalPath, 'r+')
    ftruncateSync(fd, READ_PRECHECK_MAX_BYTES + 1)
    closeSync(fd)
    const records = makeRecords()
    const reply: WorkflowRunEventsReply = await records.getWorkflowRunEvents(SID, RUN_ID)
    expect(reply).toEqual({ sessionId: SID, runId: RUN_ID, events: [], oversize: true })
  })

  it('legacy_format_unsupported：仅存旧 .record.jsonl 一刀切拒读（裁决 2=A）；journal 在场时新格式优先', async () => {
    rmSync(journalPath)
    writeFileSync(
      legacyRecordPath,
      `${JSON.stringify({ type: 'run-created', seq: 1, ts: 1000, runId: RUN_ID, workflowName: 'flow' })}\n`,
      'utf8',
    )
    const records = makeRecords()
    // 两通道同码：按 ID 触达仅存旧 record 的 run 显式拒读（静态指引，无重试按钮语义）
    const eventsReply = await records.getWorkflowRunEvents(SID, RUN_ID)
    expect(eventsReply).toEqual({ sessionId: SID, runId: RUN_ID, code: 'legacy_format_unsupported', message: expect.any(String) })
    const dagReply = await records.getWorkflowDag(SID, RUN_ID)
    expect(dagReply).toEqual({ sessionId: SID, runId: RUN_ID, code: 'legacy_format_unsupported', message: expect.any(String) })

    // 新旧并存：`<runId>.jsonl` 在场即新格式源（拒读臂不再触发，旧文件不参与）
    writeJournal([runCreatedFrame()])
    const reply = await records.getWorkflowRunEvents(SID, RUN_ID)
    if (!('events' in reply)) throw new Error('expected success arm')
    expect(reply.events).toHaveLength(1)
  })
})

describe('session.getWorkflowDag（§3.1-5 DAG 透出通道）', () => {
  it('成功形态：共享解析器产出 DAG JSON；runId 内存缓存命中后不再读盘', async () => {
    writeJournal([runCreatedFrame({ scriptSource: DAG_SCRIPT })])
    const records = makeRecords()
    const reply1: WorkflowDagReply = await records.getWorkflowDag(SID, RUN_ID)
    expect(reply1).toHaveProperty('dag')
    expect(reply1.sessionId).toBe(SID) // C-comm-05：两臂恒带 sessionId
    if (!('dag' in reply1)) throw new Error('expected success arm')
    expect(reply1.dag.nodes).toHaveLength(2) // 探针核实：fixture 脚本 → 2 个 agent 调用点节点
    expect(reply1.dag.phases).toEqual([{ name: 'review', order: 0 }])

    // 缓存命中证据：改写 journal（换脚本）后仍返回首次结果——成功缓存不再读盘
    writeJournal([runCreatedFrame({ scriptSource: 'phase("other")' })])
    const reply2 = await records.getWorkflowDag(SID, RUN_ID)
    expect(reply2).toEqual(reply1)
  })

  it('坏源码零否决权：不产 parse_failed 错误臂——parsed:false 随骨架透出 + dag 降级空节点，解析结果确定性缓存', async () => {
    writeJournal([runCreatedFrame({ scriptSource: 'const = (' })])
    const records = makeRecords()
    const reply1 = await records.getWorkflowDag(SID, RUN_ID)
    if (!('dag' in reply1)) throw new Error(`expected success arm, got ${JSON.stringify(reply1)}`)
    expect(reply1.dag.nodes).toEqual([])
    expect(skeletonOf(reply1)?.parsed).toBe(false)
    // 解析结果确定性缓存（含 parsed:false）：重拉命中缓存不再读盘
    writeJournal([runCreatedFrame({ scriptSource: DAG_SCRIPT })])
    const reply2 = await records.getWorkflowDag(SID, RUN_ID)
    expect(reply2).toEqual(reply1)
  })

  it('dagCache LRU 上界 5：第 6 个 run 逐出最旧——被逐出者改盘重新拉取生效，最近者改盘仍命中旧缓存', async () => {
    const RUNS = [
      'wf2-1765500000001-aaaaaaaaaaaa',
      'wf2-1765500000002-bbbbbbbbbbbb',
      'wf2-1765500000003-cccccccccccc',
      'wf2-1765500000004-dddddddddddd',
      'wf2-1765500000005-eeeeeeeeeeee',
      'wf2-1765500000006-ffffffffffff',
    ]
    const journalOf = (rid: string): string => join(runsDir, `${rid}.jsonl`)
    const writeSoloJournal = (rid: string): void => {
      writeFileSync(journalOf(rid), `${JSON.stringify(runCreatedFrame({ runId: rid, scriptSource: SOLO_SCRIPT }))}\n`, 'utf8')
    }
    // 6 个 run journal（首帧 DAG_SCRIPT = 2 节点）
    for (const rid of RUNS) {
      writeFileSync(journalOf(rid), `${JSON.stringify(runCreatedFrame({ runId: rid, scriptSource: DAG_SCRIPT }))}\n`, 'utf8')
    }
    const records = makeRecords()
    for (const rid of RUNS) {
      const reply = await records.getWorkflowDag(SID, rid)
      expect(reply).toHaveProperty('dag')
    }
    // run-6（最近使用）仍缓存命中：改盘换脚本后重新拉取返回旧缓存（2 节点，不读盘）
    writeSoloJournal('wf2-1765500000006-ffffffffffff')
    const hitReply = await records.getWorkflowDag(SID, 'wf2-1765500000006-ffffffffffff')
    if (!('dag' in hitReply)) throw new Error('expected success arm')
    expect(hitReply.dag.nodes).toHaveLength(2)
    // run-1（最旧、已被 run-6 挤出上界）重新拉取重新读盘解析：新脚本 1 节点生效
    writeSoloJournal('wf2-1765500000001-aaaaaaaaaaaa')
    const evictedReply = await records.getWorkflowDag(SID, 'wf2-1765500000001-aaaaaaaaaaaa')
    if (!('dag' in evictedReply)) throw new Error('expected success arm')
    expect(evictedReply.dag.nodes).toHaveLength(1)
  })

  it('no_script_source：首帧 run.created 缺冻结 scriptSource（写侧契约违规形态）', async () => {
    writeJournal([runCreatedFrame({ scriptSource: undefined })])
    const records = makeRecords()
    const reply = await records.getWorkflowDag(SID, RUN_ID)
    expect(reply).toEqual({ sessionId: SID, runId: RUN_ID, code: 'no_script_source', message: expect.any(String) })
  })

  it('record_not_found：journal 文件不存在', async () => {
    rmSync(journalPath)
    const records = makeRecords()
    const reply = await records.getWorkflowDag(SID, RUN_ID)
    expect(reply).toEqual({ sessionId: SID, runId: RUN_ID, code: 'record_not_found', message: expect.any(String) })
  })

  it('path_rejected：journal 路径落白名单双域外（防御性返回）', async () => {
    mockedDirs.piAgentDir = join(dir, 'elsewhere-agent')
    mockedDirs.storeDir = join(dir, 'elsewhere-store')
    const records = makeRecords()
    const reply = await records.getWorkflowDag(SID, RUN_ID)
    expect(reply).toEqual({ sessionId: SID, runId: RUN_ID, code: 'path_rejected', message: expect.any(String) })
  })
})
