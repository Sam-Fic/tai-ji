/**
 * workflow 可视化 U3 两 RPC 契约测试（workflow-visualization 设计 §3.1-4 / §3.1-5，
 * SessionRecords 服务级——经真实 workflow2 journal fixture 驱动）：
 *
 * [B11①] 数据源 = workflow2 单文件 journal（`<store>/<sid>/workflow/runs/<runId>.jsonl`，
 * 路由层按 runId 白名单 + 文件在场定位）。[裁决 2=A / E28 收口] 旧 `.record.jsonl` 不再
 * 被读取——同目录仅存旧格式的 run 显式返回 legacy_format_unsupported。
 *
 * - session.getWorkflowRunEvents：大字段 2KB 截断（args / scriptSource / result 三白名单
 *   字段 + run.logged 的 message 按 entryMessage 键标注）+ truncatedFields 逐行标注 +
 *   骨架字段透传（ts / seq / taskIndex / attempt / phase / durationMs / outcome）+
 *   step.started 的 callSiteId 经首帧骨架回填坐标（未绑定 / 骨架未解析不造键）；
 *   record_not_found（journal 不在场，含 runId 不合白名单的穿越形态归并）；
 *   legacy_format_unsupported；RPC 通道错误（非 ENOENT fs 错误）上抛；oversize 降级
 *   （journal 超 READ_PRECHECK_MAX_BYTES——不全文读取，events 恒空 + oversize 标志，
 *   RT-4#8「不可用 ≠ 无数据」分形）。
 * - session.getWorkflowDag：错误码闭集（legacy_format_unsupported / no_script_source /
 *   record_not_found；path_rejected 只在 reader 白名单层——路由层路径由 runId 白名单
 *   派生，结构上不可越域，读侧用例见 workflow-skill-bundle.test.ts）+ 静态骨架零否决权
 *   （parsed:false 随成功臂透出，不产错误臂）+ runId 内存缓存仅缓存成功结果 +
 *   缓存 LRU 上界 5（第 6 个 run 逐出最旧）。
 *
 * 测试写删目标 = mkdtemp tmp 自建自删（红线：vitest guard）；数据根经
 * TAIJI_AGENT_DATA_DIR 指向该 tmp——路由层 resolvePiWorkflowRunsDir(sid, getConfigDir())
 * 与读侧白名单 getSessionStoreDir() 同源读 env，journal 恒落白名单域内。
 *
 * 运行：cd packages/runtime && npx vitest run src/services/session/__tests__/workflow-viz-run-events-rpc.test.ts
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { closeSync, ftruncateSync, mkdirSync, mkdtempSync, openSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolvePiWorkflowRunsDir } from '@zhushanwen/subagent-core'
import type { IProcessManager, IPiEngine } from '../../ports/pi-engine.js'
import type { ISessionStore } from '../../ports/session.js'
import type { SessionRecordsDeps } from '../session-records.js'
import { SessionRecords } from '../session-records.js'
import { READ_PRECHECK_MAX_BYTES, WORKFLOW_RUN_EVENT_TRUNCATE_BYTES } from '@taiji/shared'
import type { WorkflowRunEventEntry, WorkflowRunEventsReply, WorkflowDagReply } from '@taiji/shared'

const SID = 's1'
/** 新格式 runId（`wf2-<13 位毫秒时戳>-<12 hex>`，isWorkflowRunId 白名单形态——文件名即 runId）。 */
const RUN_ID = 'wf2-1700000000000-abcdef012345'
const RUN_ID_ABSENT = 'wf2-1700000000000-000000000000'

/** getPiAgentDir 重定向目标（hoisted：vi.mock 工厂内引用；pi 宿主树域 = tmp）。 */
const piAgentDirRef = vi.hoisted(() => ({ dir: '' }))

vi.mock('../../../infra/pi/pi-paths.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../infra/pi/pi-paths.js')>()
  return { ...actual, getPiAgentDir: () => piAgentDirRef.dir }
})

let dir: string
let savedDataDir: string | undefined
let runsDir: string
let journalPath: string

/** 超过 2KB 截断阈值的文本。 */
function overThresholdText(pad: string): string {
  return pad.repeat(WORKFLOW_RUN_EVENT_TRUNCATE_BYTES + 512)
}

/** run.created 首帧（v:1 信封；rootSessionId = 归属会话）。 */
function runCreatedFrame(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { v: 1, type: 'run.created', seq: 1, ts: 1000, runId: RUN_ID, rootSessionId: SID, workflowName: 'flow', args: {}, ...overrides }
}

const DAG_SCRIPT = [
  'phase("review")',
  'parallel([',
  '  () => agent("reviewer-security", { prompt: "sec", label: "security" }),',
  '  () => agent("reviewer-perf", { prompt: "perf", label: "perf" }),',
  '])',
].join('\n')

/** 单调用点脚本（1 节点）——LRU 淘汰测试里换脚本观察「重新拉取读盘 vs 缓存命中」。 */
const SOLO_SCRIPT = 'agent("solo-agent", { prompt: "x" })'

/** 写 run journal fixture（覆盖式；行 = workflow2 事件 JSONL，v:1 信封）。 */
function writeJournal(frames: Array<Record<string, unknown>>, target: string = journalPath): void {
  writeFileSync(target, frames.map((f) => JSON.stringify(f)).join('\n') + '\n')
}

function makeRecords(sessionStoreOverride?: ISessionStore['scanSessions']): SessionRecords {
  const deps: SessionRecordsDeps = {
    pm: { getClient: vi.fn(() => ({})) } as unknown as IProcessManager,
    sessionStore: {
      scanSessions: sessionStoreOverride ?? vi.fn(() => [{ id: SID, filePath: join(dir, 's1.jsonl') }]),
    } as unknown as ISessionStore,
    hasSession: vi.fn(() => true),
    getMessageBus: () => null,
  }
  return new SessionRecords(deps)
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'wf-viz-rpc-'))
  savedDataDir = process.env.TAIJI_AGENT_DATA_DIR
  process.env.TAIJI_AGENT_DATA_DIR = dir
  piAgentDirRef.dir = dir
  runsDir = resolvePiWorkflowRunsDir(SID, dir)
  mkdirSync(runsDir, { recursive: true })
  journalPath = join(runsDir, `${RUN_ID}.jsonl`)
  writeJournal([runCreatedFrame()])
})

afterEach(() => {
  if (savedDataDir === undefined) delete process.env.TAIJI_AGENT_DATA_DIR
  else process.env.TAIJI_AGENT_DATA_DIR = savedDataDir
  piAgentDirRef.dir = ''
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})

describe('session.getWorkflowRunEvents（§3.1-4 事件流拉取）', () => {
  it('成功形态：骨架字段透传 + 大字段 2KB 截断 + truncatedFields 逐行标注', async () => {
    writeJournal([
      runCreatedFrame({
        args: { prompt: overThresholdText('a') },
        scriptSource: overThresholdText('s'),
        displayScriptPath: '/tmp/scripts',
      }),
      { v: 1, type: 'phase.entered', seq: 2, ts: 1050, occurrenceIndex: 0, phase: 'review' },
      {
        v: 1, type: 'step.started', seq: 3, ts: 1100, stepIndex: 0, attempt: 1, name: 'reviewer-security',
        phase: 'review', inputHash: 'h', reuse: false, memberRecordId: 'rec-1',
      },
      {
        v: 1, type: 'step.settled', seq: 4, ts: 1300, stepIndex: 0, attempt: 1, outcome: 'done',
        durationMs: 200, result: { text: overThresholdText('r') },
      },
      { v: 1, type: 'run.logged', seq: 5, ts: 1310, level: 'log', message: 'hi' },
    ])
    const records = makeRecords()
    const reply: WorkflowRunEventsReply = await records.getWorkflowRunEvents(SID, RUN_ID)
    expect(reply.sessionId).toBe(SID) // C-comm-05：两臂恒带 sessionId
    if (!('events' in reply)) throw new Error('expected success arm')
    const created = reply.events.find((e): e is Extract<WorkflowRunEventEntry, { type: 'run-created' }> => e.type === 'run-created')
    const phaseStarted = reply.events.find((e): e is Extract<WorkflowRunEventEntry, { type: 'phase-started' }> => e.type === 'phase-started')
    const started = reply.events.find((e): e is Extract<WorkflowRunEventEntry, { type: 'agent-started' }> => e.type === 'agent-started')
    const settled = reply.events.find((e): e is Extract<WorkflowRunEventEntry, { type: 'agent-settled' }> => e.type === 'agent-settled')
    const workerLog = reply.events.find((e): e is Extract<WorkflowRunEventEntry, { type: 'worker-log' }> => e.type === 'worker-log')
    expect(reply.events).toHaveLength(5)

    // 大字段截断：args 先于 scriptSource（projectRunCreated 截断序），值为字节上限内前缀
    expect(created!.truncatedFields).toEqual(['args', 'scriptSource'])
    expect(Buffer.byteLength(created!.args ?? '', 'utf8')).toBeLessThanOrEqual(WORKFLOW_RUN_EVENT_TRUNCATE_BYTES)
    expect(Buffer.byteLength(created!.scriptSource ?? '', 'utf8')).toBeLessThanOrEqual(WORKFLOW_RUN_EVENT_TRUNCATE_BYTES)
    // argsSummary = args JSON 的展示位摘要（不走 2KB 截断通道，键恒在）
    expect(created!.argsSummary).toBe(JSON.stringify({ prompt: overThresholdText('a') }).slice(0, 200))
    expect(created!.scriptPath).toBe('/tmp/scripts')
    expect(created).toMatchObject({ type: 'run-created', ts: 1000, seq: 1, runId: RUN_ID, workflowName: 'flow' })
    expect(settled!.truncatedFields).toEqual(['result'])
    expect(Buffer.byteLength(settled!.result ?? '', 'utf8')).toBeLessThanOrEqual(WORKFLOW_RUN_EVENT_TRUNCATE_BYTES)

    // 骨架字段透传（Gantt 对账口径 = ts/type/taskIndex/attempt/phase/durationMs/outcome）
    expect(phaseStarted).toEqual({ type: 'phase-started', ts: 1050, seq: 2, phase: 'review' })
    expect(started).toEqual({
      type: 'agent-started', ts: 1100, seq: 3, taskIndex: 0, attempt: 1, phase: 'review',
      agentName: 'reviewer-security', memberRecordId: 'rec-1',
    })
    expect(settled).toMatchObject({ type: 'agent-settled', ts: 1300, seq: 4, taskIndex: 0, attempt: 1, outcome: 'done', durationMs: 200 })
    // 未截断行不造 truncatedFields 键（缺省 = 无截断）
    expect(started).not.toHaveProperty('truncatedFields')
    expect(workerLog).toEqual({ type: 'worker-log', ts: 1310, seq: 5, entry: { level: 'log', message: 'hi' } })
    expect(workerLog).not.toHaveProperty('truncatedFields')
    expect(phaseStarted).not.toHaveProperty('truncatedFields')
  })

  it('run.logged：超长 message 按 entryMessage 键 2KB 截断 + truncatedFields 标注；短行不造键', async () => {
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

  it('step.started 的 callSiteId 经首帧骨架回填坐标（RPC JSON 往返无损）；未绑定 callSiteId 或骨架未解析不造键', async () => {
    // 两调用点脚本：callSiteId 按骨架调用点序分配（1 起）。
    const scriptSource = [
      'await agent({ description: "first" })',
      'await agent({ description: "second" })',
    ].join('\n')
    const bound = {
      v: 1, type: 'step.started', seq: 2, ts: 1100, stepIndex: 0, attempt: 1, name: 'first',
      inputHash: 'h', reuse: false, callSiteId: 2,
    }
    const unbound = { v: 1, type: 'step.started', seq: 3, ts: 1200, stepIndex: 1, attempt: 1, name: 'second', inputHash: 'h', reuse: false }
    writeJournal([runCreatedFrame({ scriptSource }), bound, unbound])
    const records = makeRecords()
    const reply: WorkflowRunEventsReply = await records.getWorkflowRunEvents(SID, RUN_ID)
    if (!('events' in reply)) throw new Error('expected success arm')
    const started = reply.events.filter(
      (e): e is Extract<WorkflowRunEventEntry, { type: 'agent-started' }> => e.type === 'agent-started',
    )
    expect(started).toHaveLength(2)
    // callSiteId 2 → 第二个调用点坐标（line 2, column 7）；短结构化坐标不进截断白名单
    expect(started[0]).toEqual({
      type: 'agent-started', ts: 1100, seq: 2, taskIndex: 0, attempt: 1, agentName: 'first',
      callSite: { line: 2, column: 7 },
    })
    // WS 通道序列化形态（JSON 往返）与投影产物逐字段相等
    expect(JSON.parse(JSON.stringify(started[0]))).toEqual(started[0])
    // 未绑定 callSiteId：不造 callSite 键
    expect(started[1]).toEqual({ type: 'agent-started', ts: 1200, seq: 3, taskIndex: 1, attempt: 1, agentName: 'second' })

    // 骨架未解析（parsed:false）：callSiteId 在场也不回填坐标（零否决权只在 DAG 臂，坐标查表不猜）
    writeJournal([runCreatedFrame({ scriptSource: 'const = (' }), { ...bound, seq: 2 }])
    const unparsed = await records.getWorkflowRunEvents(SID, RUN_ID)
    if (!('events' in unparsed)) throw new Error('expected success arm')
    expect(unparsed.events[1]).not.toHaveProperty('callSite')
  })

  it('record_not_found：journal 不在场（runId 合法但无文件 / 已清理）；runId 不合白名单的穿越形态同码归并', async () => {
    const records = makeRecords()
    const reply1 = await records.getWorkflowRunEvents(SID, RUN_ID_ABSENT)
    expect(reply1).toEqual({ sessionId: SID, runId: RUN_ID_ABSENT, code: 'record_not_found', message: expect.any(String) })

    rmSync(journalPath)
    const reply2 = await records.getWorkflowRunEvents(SID, RUN_ID)
    expect(reply2).toEqual({ sessionId: SID, runId: RUN_ID, code: 'record_not_found', message: expect.any(String) })

    const traversal = await records.getWorkflowRunEvents(SID, '../../escape')
    expect(traversal).toEqual({ sessionId: SID, runId: '../../escape', code: 'record_not_found', message: expect.any(String) })
  })

  it('legacy_format_unsupported：同目录仅存旧 `.record.jsonl` 的 run 显式拒读（裁决 2=A 一刀切）', async () => {
    rmSync(journalPath)
    writeFileSync(join(runsDir, `${RUN_ID}.record.jsonl`), `${JSON.stringify({ type: 'run-created', seq: 1, ts: 1000, runId: RUN_ID })}\n`)
    const records = makeRecords()
    const reply = await records.getWorkflowRunEvents(SID, RUN_ID)
    expect(reply).toEqual({ sessionId: SID, runId: RUN_ID, code: 'legacy_format_unsupported', message: expect.any(String) })
  })

  it('RPC 通道错误：非 ENOENT fs 错误上抛（renderer 走 error envelope 重试按钮）', async () => {
    rmSync(journalPath)
    mkdirSync(journalPath, { recursive: true }) // EISDIR：读文件抛非 ENOENT
    const records = makeRecords()
    await expect(records.getWorkflowRunEvents(SID, RUN_ID)).rejects.toThrow()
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
})

describe('session.getWorkflowDag（§3.1-5 DAG 透出通道）', () => {
  it('成功形态：首帧 scriptSource → 骨架 + 兼容 DAG；runId 内存缓存命中后不再读盘', async () => {
    writeJournal([runCreatedFrame({ scriptSource: DAG_SCRIPT })])
    const records = makeRecords()
    const reply1: WorkflowDagReply = await records.getWorkflowDag(SID, RUN_ID)
    expect(reply1.sessionId).toBe(SID) // C-comm-05：两臂恒带 sessionId
    if (!('dag' in reply1)) throw new Error('expected success arm')
    expect(reply1.dag.nodes).toHaveLength(2) // 探针核实：fixture 脚本 → 2 个 agent 调用点节点
    expect(reply1.dag.phases).toEqual([{ name: 'review', order: 0 }])
    // additive wire 字段 skeleton（双层画布新渲染路径的数据源）随成功臂透出
    const skeleton = (reply1 as { skeleton?: { parsed?: boolean; callSites?: unknown[] } }).skeleton
    expect(skeleton?.parsed).toBe(true)
    expect(skeleton?.callSites).toHaveLength(2)

    // 缓存命中证据：改写 journal（换脚本）后仍返回首次结果——成功缓存不再读盘
    writeJournal([runCreatedFrame({ scriptSource: 'phase("other")' })])
    const reply2 = await records.getWorkflowDag(SID, RUN_ID)
    expect(reply2).toEqual(reply1)
  })

  it('零否决权：脚本语法错误 → parsed:false 随成功臂透出（dag 无节点），不产错误臂且照常缓存', async () => {
    writeJournal([runCreatedFrame({ scriptSource: 'const = (' })])
    const records = makeRecords()
    const reply = await records.getWorkflowDag(SID, RUN_ID)
    if (!('dag' in reply)) throw new Error(`expected success arm, got ${JSON.stringify(reply)}`)
    expect(reply.dag.nodes).toEqual([])
    const skeleton = (reply as { skeleton?: { parsed?: boolean; parseError?: string } }).skeleton
    expect(skeleton?.parsed).toBe(false)
    expect(typeof skeleton?.parseError).toBe('string')
    // 解析结果确定性 → 同样进缓存（改盘后仍返回首次结果）
    writeJournal([runCreatedFrame({ scriptSource: DAG_SCRIPT })])
    expect(await records.getWorkflowDag(SID, RUN_ID)).toEqual(reply)
  })

  it('dagCache LRU 上界 5：第 6 个 run 逐出最旧——被逐出者改盘重新拉取生效，最近者改盘仍命中旧缓存', async () => {
    const RUNS = ['1', '2', '3', '4', '5', '6'].map((n) => `wf2-1700000000000-abcdef01234${n}`)
    const journalOf = (rid: string): string => join(runsDir, `${rid}.jsonl`)
    // 6 个 journal（首帧 DAG_SCRIPT = 2 节点）
    for (const rid of RUNS) {
      writeJournal([runCreatedFrame({ runId: rid, scriptSource: DAG_SCRIPT })], journalOf(rid))
    }
    const records = makeRecords()
    for (const rid of RUNS) {
      const reply = await records.getWorkflowDag(SID, rid)
      expect(reply).toHaveProperty('dag')
    }
    // run-6（最近使用）仍缓存命中：改盘换脚本后重新拉取返回旧缓存（2 节点，不读盘）
    writeJournal([runCreatedFrame({ runId: RUNS[5]!, scriptSource: SOLO_SCRIPT })], journalOf(RUNS[5]!))
    const hitReply = await records.getWorkflowDag(SID, RUNS[5]!)
    if (!('dag' in hitReply)) throw new Error('expected success arm')
    expect(hitReply.dag.nodes).toHaveLength(2)
    // run-1（最旧、已被 run-6 挤出上界）重新拉取重新读盘解析：新脚本 1 节点生效
    writeJournal([runCreatedFrame({ runId: RUNS[0]!, scriptSource: SOLO_SCRIPT })], journalOf(RUNS[0]!))
    const evictedReply = await records.getWorkflowDag(SID, RUNS[0]!)
    if (!('dag' in evictedReply)) throw new Error('expected success arm')
    expect(evictedReply.dag.nodes).toHaveLength(1)
  })

  it('no_script_source：首帧无冻结 scriptSource（或 journal 无首帧）', async () => {
    const records = makeRecords()
    // beforeEach 写入的首帧无 scriptSource
    const reply = await records.getWorkflowDag(SID, RUN_ID)
    expect(reply).toEqual({ sessionId: SID, runId: RUN_ID, code: 'no_script_source', message: expect.any(String) })

    writeJournal([])
    const empty = await records.getWorkflowDag(SID, RUN_ID)
    expect(empty).toEqual({ sessionId: SID, runId: RUN_ID, code: 'no_script_source', message: expect.any(String) })
  })

  it('record_not_found：journal 不在场', async () => {
    rmSync(journalPath)
    const records = makeRecords()
    const reply = await records.getWorkflowDag(SID, RUN_ID)
    expect(reply).toEqual({ sessionId: SID, runId: RUN_ID, code: 'record_not_found', message: expect.any(String) })
  })

  it('legacy_format_unsupported：同目录仅存旧 `.record.jsonl` 的 run 显式拒读', async () => {
    rmSync(journalPath)
    writeFileSync(join(runsDir, `${RUN_ID}.record.jsonl`), `${JSON.stringify({ type: 'run-created', seq: 1, ts: 1000, runId: RUN_ID, scriptSource: DAG_SCRIPT })}\n`)
    const records = makeRecords()
    const reply = await records.getWorkflowDag(SID, RUN_ID)
    expect(reply).toEqual({ sessionId: SID, runId: RUN_ID, code: 'legacy_format_unsupported', message: expect.any(String) })
  })
})
