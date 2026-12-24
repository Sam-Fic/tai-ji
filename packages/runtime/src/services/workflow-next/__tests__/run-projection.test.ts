/**
 * WorkflowNext 单测合集（投影 / 控制 / 事件摄入 / 查询四文件并簇）：
 *
 * - WorkflowNextProjection：live ≡ 冷读重放、seq 缺口补读与 applyEvent 布尔语义、
 *   「拉为主」磁盘 size 水位收敛（P1-1）、非活跃 ops 全 false 门控（P0-2）、ownerIsSelf
 *   跨进程活 owner 门控（P2-4）、resumable 三事实本地判定（P1-10，frontier 按 name 匹配）、
 *   wf2- 拒入与分区生命周期；
 * - WorkflowNextControl：四动词命令串与 `--__req <uuid>` 后缀、prompt resolve 后同步读
 *   回执并即删、回执缺失/畸形/ok:false/prompt reject 错误面、命令注册门控与非活跃硬拒；
 * - routeWorkflowNextReport：domain 所有权与 ACK/NACK 收敛、逐事件消费与增量帧发布；
 * - WorkflowNextQueries：workflowNextList 投影透传、sessionId 前置校验 + 共享协议面对齐。
 *
 * 默认经 IO 缝注入内存替身（零真文件系统）；仅 spill / 回执严格校验用例在 tmpdir()
 * randomUUID 子目录写小文件（自建自删、不用 mkdtemp、不碰真实数据目录）。零定时器。
 */
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { CLIENT_MESSAGE_TYPES, type ClientMessage, type ServerMessage } from '@taiji/shared'
import type { ModelSelection, WorkflowRunView } from '@taiji/shared/workflow-next'
import type { WorkflowRun } from '@zhushanwen/subagent-core/workflow'
import {
  decodeWorkflowModelArg,
  readSpillEnvelope,
  workflowActionReplyPath,
  workflowRunLogPath,
  workflowRunSpillDir,
  workflowRunsDir,
  type WorkflowRunEvent,
} from '@zhushanwen/subagent-core/workflow'
import type { SubagentLogReport } from '@zhushanwen/extension-protocol'
import type { WebSocket as WsType } from 'ws'
import * as sessionApi from '@taiji/core/transport/api/domains/session'
import { session as mockSessionApi } from '@taiji/core/transport/mock'

import { logger } from '../../../infra/logger.js'
import { createWorkflowNextActionReplyIo } from '../../../infra/workflow-next/action-reply-io.js'
import { createWorkflowNextProjectionIo } from '../../../infra/workflow-next/projection-io.js'
import { SessionMessageHandler, type SessionHandlerContext } from '../../../transport/session-message-handler.js'
import { setLogReportSink, routeLogReport } from '../../session/log-report-router.js'
import type { WorkflowModelAvailabilitySnapshot } from '../../session/session-model-guards.js'
import {
  WorkflowNextControl,
  WORKFLOW_NEXT_CONTROL_ACTIONS,
  type WorkflowNextControlAction,
  type WorkflowNextControlDeps,
  type WorkflowNextPromptClient,
} from '../control.js'
import { setWorkflowNextServices, routeWorkflowNextReport, WORKFLOW_NEXT_LOG_DOMAIN } from '../event-ingestion.js'
import { WorkflowNextProjection, type WorkflowNextProjectionIo } from '../run-projection.js'
import { WorkflowNextQueries } from '../run-queries.js'
import {
  InMemoryRunLogStore,
  LEGACY_WF2_RUN_ID,
  RUN_ID_A,
  RUN_ID_B,
  runCreated,
  runInterrupted,
  runSettled,
  standardLog,
  stepSettled,
  stepStarted,
} from './helpers/in-memory-run-store.js'

const SESSION = 'sess-1'
const tempDirs: string[] = []

function makeTempDataDir(): string {
  const dir = join(tmpdir(), `taiji-wf-test-${randomUUID()}`)
  mkdirSync(dir, { recursive: true })
  tempDirs.push(dir)
  return dir
}

/** 控制面构造 helper：回执 IO 端口注入 infra fs 实装（与组合根同源；services 层零 node:fs）。 */
function makeControl(deps: Omit<WorkflowNextControlDeps, 'replyIo'>): WorkflowNextControl {
  return new WorkflowNextControl({ ...deps, replyIo: createWorkflowNextActionReplyIo() })
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  }
  setWorkflowNextServices(null)
  setLogReportSink(null)
  vi.restoreAllMocks()
})

/** 单 run 读取辅助（走 listViews 拉取通道，顺带触发磁盘 size 水位收敛）。 */
function viewOf(projection: WorkflowNextProjection, sessionId: string, runId: string): WorkflowRunView | undefined {
  return projection.listViews(sessionId).find((v) => v.runId === runId)
}

describe('WorkflowNextProjection：live ≡ 冷读重放（同一 fold 双路径等价）', () => {
  it('逐帧增量应用的 listViews ≡ 新实例首次冷读的 listViews（同事件流逐字段相等）', () => {
    const events = standardLog(RUN_ID_A, SESSION)
    const store = new InMemoryRunLogStore()
    store.seed(SESSION, RUN_ID_A, events)

    const live = new WorkflowNextProjection({ io: store })
    for (const event of events) expect(live.applyEvent(SESSION, RUN_ID_A, event)).toBe(true)
    const cold = new WorkflowNextProjection({ io: store })

    expect(live.listViews(SESSION)).toEqual(cold.listViews(SESSION))
    expect(live.listViews(SESSION)).toHaveLength(1)
    const view = viewOf(live, SESSION, RUN_ID_A) as WorkflowRunView
    expect(view.status).toBe('completed')
    expect(view.terminal).toBe(true)
    expect(view.usageTotal).toEqual({ input: 10, output: 5 })
    expect(view.workflowName).toBe(RUN_ID_A)
    expect('scriptSource' in view.spec).toBe(false)
    expect(view.artifactsDir).toBe(workflowRunSpillDir(SESSION))
    expect(view.runLogPath).toBe(workflowRunLogPath(SESSION, RUN_ID_A))
  })

  it('事件帧入口对无内存态的 run 冷读补齐（首帧即经磁盘事件流）', () => {
    const events = standardLog(RUN_ID_A, SESSION)
    const store = new InMemoryRunLogStore()
    store.seed(SESSION, RUN_ID_A, events)
    const projection = new WorkflowNextProjection({ io: store })

    expect(projection.applyEvent(SESSION, RUN_ID_A, events[0]!)).toBe(true)
    expect(store.readCalls).toBe(1)
    expect(viewOf(projection, SESSION, RUN_ID_A)?.seq).toBe(4)
  })
})

describe('WorkflowNextProjection：丢帧按 seq 缺口补读（构造性实现）', () => {
  it('seq 跳号（已知+2）触发该 run 冷读重放；冷读未覆盖帧 seq 返回 false 并保留重放态', () => {
    const store = new InMemoryRunLogStore()
    store.seed(SESSION, RUN_ID_A, standardLog(RUN_ID_A, SESSION).slice(0, 2))
    const projection = new WorkflowNextProjection({ io: store })
    vi.spyOn(logger, 'warn').mockImplementation(() => {})

    expect(projection.applyEvent(SESSION, RUN_ID_A, stepStarted(2, 0, 1010))).toBe(true)
    expect(projection.listViews(SESSION)[0]?.seq).toBe(2)

    const readsBefore = store.readCalls
    // 磁盘仍 seq 1-2，冷读后磁盘水位 2 < 帧 seq 4 → 未覆盖返回 false
    expect(projection.applyEvent(SESSION, RUN_ID_A, runSettled(4, 1030))).toBe(false)
    expect(store.readCalls).toBe(readsBefore + 1)
    expect(projection.listViews(SESSION)[0]?.seq).toBe(2)

    // 磁盘追平（seq=4 落盘可见）后，同 seq 帧再次到达 → 冷读收敛并返回 true
    store.seed(SESSION, RUN_ID_A, standardLog(RUN_ID_A, SESSION))
    expect(projection.applyEvent(SESSION, RUN_ID_A, runSettled(4, 1030))).toBe(true)
    const view = viewOf(projection, SESSION, RUN_ID_A)
    expect(view?.seq).toBe(4)
    expect(view?.status).toBe('completed')
    expect(view?.steps[0]?.status).toBe('done')
  })

  it('迟到/重复帧（seq ≤ 已知）幂等覆盖返回 true，不重复应用不触发补读', () => {
    const store = new InMemoryRunLogStore()
    store.seed(SESSION, RUN_ID_A, standardLog(RUN_ID_A, SESSION).slice(0, 1))
    const projection = new WorkflowNextProjection({ io: store })
    const events = standardLog(RUN_ID_A, SESSION)
    projection.applyEvent(SESSION, RUN_ID_A, events[0]!)
    projection.applyEvent(SESSION, RUN_ID_A, events[1]!)

    const readsBefore = store.readCalls
    expect(projection.applyEvent(SESSION, RUN_ID_A, events[1]!)).toBe(true)
    expect(store.readCalls).toBe(readsBefore)
    expect(projection.listViews(SESSION)[0]?.steps).toHaveLength(1)
  })

  it('冷读后仍缺帧 warn 留痕（logger.warn，不再裸 console）', () => {
    const store = new InMemoryRunLogStore()
    const projection = new WorkflowNextProjection({ io: store })
    store.seed(SESSION, RUN_ID_A, standardLog(RUN_ID_A, SESSION).slice(0, 2))
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {})
    projection.applyEvent(SESSION, RUN_ID_A, runSettled(4, 1030))
    expect(warnSpy.mock.calls.some((args) => String(args[0]).includes('ahead of replayed log'))).toBe(true)
  })
})

describe('WorkflowNextProjection：P1-1 拉为主磁盘 size 水位收敛', () => {
  it('已缓存 seq=1 running run，磁盘追加 run.settled seq=2 但未收到推送 → 再次 listViews 返回 completed / seq=2', () => {
    const store = new InMemoryRunLogStore()
    const seq1 = runCreated(1, RUN_ID_A, SESSION)
    store.seed(SESSION, RUN_ID_A, [seq1])
    const projection = new WorkflowNextProjection({ io: store })

    expect(projection.applyEvent(SESSION, RUN_ID_A, seq1)).toBe(true)
    const first = projection.listViews(SESSION)
    expect(first).toHaveLength(1)
    expect(first[0]?.seq).toBe(1)
    expect(first[0]?.status).toBe('running')

    // 磁盘前进（推送完全丢失）：追加 seq=2 run.settled，未调 applyEvent
    store.seed(SESSION, RUN_ID_A, [seq1, runSettled(2, 1050)])
    const second = projection.listViews(SESSION)
    expect(second).toHaveLength(1)
    expect(second[0]?.seq).toBe(2)
    expect(second[0]?.status).toBe('completed')
    expect(second[0]?.terminal).toBe(true)

    // 磁盘未再变化：稳态重复拉取不重复冷读（幂等收敛后命中缓存）
    const readsAfterSync = store.readCalls
    expect(projection.listViews(SESSION)[0]?.seq).toBe(2)
    expect(store.readCalls).toBe(readsAfterSync)
  })

  it('正常增量 applyEvent 后未同步 logSize：下一次 listViews 多冷读一次对齐磁盘字节水位（幂等）', () => {
    const store = new InMemoryRunLogStore()
    const seq1 = runCreated(1, RUN_ID_A, SESSION)
    const seq2 = stepStarted(2, 0, 1010)
    store.seed(SESSION, RUN_ID_A, [seq1])
    const projection = new WorkflowNextProjection({ io: store })
    projection.applyEvent(SESSION, RUN_ID_A, seq1)
    projection.listViews(SESSION)

    store.seed(SESSION, RUN_ID_A, [seq1, seq2])
    expect(projection.applyEvent(SESSION, RUN_ID_A, seq2)).toBe(true)
    expect(store.readCalls).toBe(1)
    // listViews 检测 size 不一致冷读一次收敛到磁盘事实 seq=2
    expect(projection.listViews(SESSION)[0]?.seq).toBe(2)
    expect(store.readCalls).toBe(2)
    projection.listViews(SESSION)
    expect(store.readCalls).toBe(2)
  })

  it('首次 listViews 后磁盘新出现的 run（推送完全丢失）在下一次 listViews 冷读补入；单 run 损坏跳过不拖垮整表', () => {
    const store = new InMemoryRunLogStore()
    store.seed(SESSION, RUN_ID_A, standardLog(RUN_ID_A, SESSION))
    const projection = new WorkflowNextProjection({ io: store })
    expect(projection.listViews(SESSION).map((r) => r.runId)).toEqual([RUN_ID_A])

    // 推送丢失模拟：直接往磁盘替身写新 run，不发任何 applyEvent
    store.seed(SESSION, RUN_ID_B, [...standardLog(RUN_ID_B, SESSION).slice(0, 1)]) // running run B
    expect(projection.listViews(SESSION).map((r) => r.runId)).toEqual([RUN_ID_A, RUN_ID_B])

    // 损坏 run：readEvents 抛非 missing 错误 → warn 跳过，健康 run 仍在
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {})
    const corruptId = 'wf-3d5efb23-be53-4a71-8a8d-8c4b6f7e9c13'
    const baseList = store.listRunIds.bind(store)
    const failingIo = {
      listRunIds: (sessionId: string) => [...baseList(sessionId), corruptId],
      statSize: (sessionId: string, runId: string) => store.statSize(sessionId, runId) ?? 1,
      readEvents: (sessionId: string, runId: string) => {
        if (runId === corruptId) throw new Error('EIO disk read error')
        return store.readEvents(sessionId, runId)
      },
    }
    const proj2 = new WorkflowNextProjection({ io: failingIo })
    proj2.listViews(SESSION) // 首次即遇损坏 run 也不抛
    expect(proj2.listViews(SESSION).map((r) => r.runId)).toEqual([RUN_ID_A, RUN_ID_B])
    expect(warnSpy.mock.calls.some((args) => String(args[0]).includes('cold read failed'))).toBe(true)
  })

  it('非活跃会话：listViews 的 ops 四项 allowed 全 false（其余字段保留），转活跃恢复', () => {
    const store = new InMemoryRunLogStore()
    store.seed(SESSION, RUN_ID_A, [...standardLog(RUN_ID_A, SESSION).slice(0, 2), runInterrupted(3, 1015)])
    let active = false
    const projection = new WorkflowNextProjection({
      io: store,
      ownerLiveness: () => 'dead',
      isSessionActive: () => active,
    })
    const offList = projection.listViews(SESSION)[0]!
    expect(offList.ops.stop.allowed).toBe(false)
    expect(offList.ops.discard.allowed).toBe(false)
    expect(offList.ops.resume.allowed).toBe(false)
    expect(offList.ops.setModel.allowed).toBe(false)
    expect(offList.status).toBe('interrupted')
    expect(offList.runId).toBe(RUN_ID_A)

    active = true
    const onList = projection.listViews(SESSION)[0]!
    expect(onList.ops.resume.allowed).toBe(true)
    expect(onList.ops.setModel.allowed).toBe(true)
  })

  it('P1-8：默认 IO 未显式传 dataDir 时回落 getDataDir()（读空不抛 core_host_not_configured；只读 env 不污染共享池）', () => {
    // 测试防线已将 TAIJI_AGENT_DATA_DIR 固定在 tmp 隔离目录，只读不改写（zero-mock-pool 禁 envWrite）。
    expect(process.env.TAIJI_AGENT_DATA_DIR).toBeTruthy()
    const projection = new WorkflowNextProjection({ io: createWorkflowNextProjectionIo() }) // 不显式传 dataDir，走缺省 getDataDir() 路径推导
    const sid = `nonexistent-p18-proj-${process.pid}`
    expect(projection.listViews(sid)).toEqual([])
  })
})

describe('projection-io 真实 fs 实装（readdir/stat/readRunLogEventsWithBytes）', () => {
  it('目录枚举按 isWorkflowRunId 白名单过滤；readEvents/statSize 读真实 run log；缺目录返回空/undefined', () => {
    const base = makeTempDataDir()
    const sid = 'sess-proj-io'
    const io = createWorkflowNextProjectionIo(base)
    expect(io.listRunIds(sid)).toEqual([])
    expect(typeof io.statSize).toBe('function')
    expect(io.statSize?.(sid, RUN_ID_A)).toBeUndefined()

    const runsDir = workflowRunsDir(sid, base)
    mkdirSync(runsDir, { recursive: true })
    const events = standardLog(RUN_ID_A, sid)
    const text = events.map((e) => JSON.stringify(e)).join('\n') + '\n'
    writeFileSync(workflowRunLogPath(sid, RUN_ID_A, base), text, 'utf8')
    writeFileSync(join(runsDir, 'notes.txt'), 'x', 'utf8')
    writeFileSync(join(runsDir, `${LEGACY_WF2_RUN_ID}.jsonl`), '', 'utf8')
    writeFileSync(join(runsDir, 'wf-not-a-uuid.jsonl'), '', 'utf8')

    expect(io.listRunIds(sid)).toEqual([RUN_ID_A])
    const cold = io.readEvents(sid, RUN_ID_A)
    expect(cold.events).toEqual(events)
    expect(cold.consumedBytes).toBe(Buffer.byteLength(text, 'utf8'))
    expect(io.statSize?.(sid, RUN_ID_A)).toBe(Buffer.byteLength(text, 'utf8'))
  })

  it('非 ENOENT（路径中间是文件）：listRunIds warn 并抛出，statSize warn 后降级 undefined', () => {
    const base = makeTempDataDir()
    const blocker = join(base, 'not-a-dir')
    writeFileSync(blocker, 'x', 'utf8')
    const io = createWorkflowNextProjectionIo(blocker)
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {})

    expect(() => io.listRunIds(SESSION)).toThrow()
    expect(warn).toHaveBeenCalled()
    warn.mockClear()
    expect(io.statSize?.(SESSION, RUN_ID_A)).toBeUndefined()
    expect(warn).toHaveBeenCalled()
  })
})

describe('WorkflowNextProjection：runId 白名单（裁决④ wf2- 旧格式拒入）', () => {
  it('applyEvent 对 wf2- 旧格式 id 拒入（返回 false、零状态、零读盘）', () => {
    const store = new InMemoryRunLogStore()
    const projection = new WorkflowNextProjection({ io: store })
    const events = standardLog(LEGACY_WF2_RUN_ID, SESSION)
    expect(projection.applyEvent(SESSION, LEGACY_WF2_RUN_ID, events[0]!)).toBe(false)
    expect(store.readCalls).toBe(0)
    expect(projection.listViews(SESSION)).toEqual([])
  })

  it('listViews 过滤 runs 目录：wf2- 条目不入投影，合法 run 正常读取', () => {
    const store = new InMemoryRunLogStore()
    store.seed(SESSION, RUN_ID_A, standardLog(RUN_ID_A, SESSION))
    const rawList = store.listRunIds.bind(store)
    const mixedIo = {
      listRunIds: (sessionId: string) => [LEGACY_WF2_RUN_ID, ...rawList(sessionId)],
      statSize: (sessionId: string, runId: string) => store.statSize(sessionId, runId),
      readEvents: (sessionId: string, runId: string) => store.readEvents(sessionId, runId),
    }
    const projection = new WorkflowNextProjection({ io: mixedIo })
    const runs = projection.listViews(SESSION)
    expect(runs).toHaveLength(1)
    expect(runs[0]?.runId).toBe(RUN_ID_A)
  })
})

describe('WorkflowNextProjection：P2-4 ownerIsSelf 归属判定', () => {
  it('running + ownerLiveness=alive：仅 getSessionPid 与 run.owner.pid 一致才放行 stop/discard/setModel，否则全拒 owner_alive', () => {
    const store = new InMemoryRunLogStore()
    store.seed(SESSION, RUN_ID_A, standardLog(RUN_ID_A, SESSION).slice(0, 2)) // owner.pid = 4242

    // 未注入 getSessionPid：fail-closed 非本进程
    const noPid = new WorkflowNextProjection({ io: store, ownerLiveness: () => 'alive' })
    const v0 = noPid.listViews(SESSION)[0]!
    expect(v0.ops.stop.allowed).toBe(false)
    expect(v0.ops.stop).toMatchObject({ code: 'run_already_running', reason: 'owner_alive' })
    expect(v0.ops.discard.allowed).toBe(false)
    expect(v0.ops.setModel.allowed).toBe(false)

    // pid 不匹配（跨进程活 owner）：不放行
    const foreignProj = new WorkflowNextProjection({ io: store, ownerLiveness: () => 'alive', getSessionPid: () => 9999 })
    const vForeign = foreignProj.listViews(SESSION)[0]!
    expect(vForeign.ops.stop.allowed).toBe(false)
    expect(vForeign.ops.discard.allowed).toBe(false)
    expect(vForeign.ops.setModel.allowed).toBe(false)
    expect(vForeign.ops.resume.allowed).toBe(false)

    // pid 匹配：本目标会话 pi 进程持有 → 放行 stop/discard/setModel，resume 仍拒
    const selfProj = new WorkflowNextProjection({ io: store, ownerLiveness: () => 'alive', getSessionPid: () => 4242 })
    const vSelf = selfProj.listViews(SESSION)[0]!
    expect(vSelf.ops.stop.allowed).toBe(true)
    expect(vSelf.ops.discard.allowed).toBe(true)
    expect(vSelf.ops.setModel.allowed).toBe(true)
    expect(vSelf.ops.resume.allowed).toBe(false)

    // getSessionPid 抛错 → fail-closed false
    vi.spyOn(logger, 'warn').mockImplementation(() => {})
    const errProj = new WorkflowNextProjection({
      io: store,
      ownerLiveness: () => 'alive',
      getSessionPid: () => { throw new Error('process lookup failed') },
    })
    expect(errProj.listViews(SESSION)[0]!.ops.stop.allowed).toBe(false)
  })

  it('ownerLiveness=dead 时不需 ownerIsSelf（按接管规则放行）；非活跃会话仍全拒', () => {
    const store = new InMemoryRunLogStore()
    store.seed(SESSION, RUN_ID_A, [...standardLog(RUN_ID_A, SESSION).slice(0, 2), runInterrupted(3, 1015)])
    const dead = new WorkflowNextProjection({ io: store, ownerLiveness: () => 'dead', getSessionPid: () => undefined })
    expect(dead.listViews(SESSION)[0]!.ops.resume.allowed).toBe(true)
    const off = new WorkflowNextProjection({ io: store, ownerLiveness: () => 'dead', isSessionActive: () => false })
    expect(off.listViews(SESSION)[0]!.ops.resume.allowed).toBe(false)
  })
})

describe('WorkflowNextProjection：视图派生与 P1-10 resumable 三事实', () => {
  it('interrupted run：owner 已清（ownerAlive=false），resumable=true、ops.resume 放行', () => {
    const store = new InMemoryRunLogStore()
    const events = [...standardLog(RUN_ID_A, SESSION).slice(0, 2), runInterrupted(3, 1015)]
    store.seed(SESSION, RUN_ID_A, events)

    const projection = new WorkflowNextProjection({ io: store, ownerLiveness: () => 'dead' })
    const view = viewOf(projection, SESSION, RUN_ID_A)
    expect(view?.status).toBe('interrupted')
    expect(view?.ownerAlive).toBe(false)
    expect(view?.resumable).toEqual({ resumable: true })
    expect(view?.ops.resume.allowed).toBe(true)
    expect(view?.ops.setModel.allowed).toBe(true)
  })

  it('running run：ownerAlive 探针三态透传（dead 可接管 / unknown fail-closed / alive 本进程可 stop）', () => {
    const store = new InMemoryRunLogStore()
    store.seed(SESSION, RUN_ID_A, standardLog(RUN_ID_A, SESSION).slice(0, 2))

    const dead = new WorkflowNextProjection({ io: store, ownerLiveness: () => 'dead' })
    const deadView = viewOf(dead, SESSION, RUN_ID_A)
    expect(deadView?.ownerAlive).toBe(false)
    expect(deadView?.resumable).toEqual({ resumable: true })

    const unknown = new WorkflowNextProjection({ io: store, ownerLiveness: () => 'unknown' })
    const unknownView = viewOf(unknown, SESSION, RUN_ID_A)
    expect(unknownView?.ownerAlive).toBe('unknown')
    expect(unknownView?.ops.resume.allowed).toBe(false)
    expect(unknownView?.ops.resume.reason).toBe('owner_unknown')

    const alive = new WorkflowNextProjection({ io: store, ownerLiveness: () => 'alive', getSessionPid: () => 4242 })
    const aliveView = viewOf(alive, SESSION, RUN_ID_A)
    expect(aliveView?.ownerAlive).toBe(true)
    expect(aliveView?.ops.stop.allowed).toBe(true)
    expect(aliveView?.ops.discard.allowed).toBe(true)
    expect(aliveView?.ops.setModel.allowed).toBe(true)
    expect(aliveView?.ops.resume.allowed).toBe(false)
  })

  it('settledReplayable：spill 指针缺失/文件不可读 → replay_unavailable；完整内联 result → 放行', () => {
    const dataDir = makeTempDataDir()
    const envelope = { ok: true, value: { big: 'x'.repeat(20) }, rawText: 'raw' }
    const bytes = Buffer.from(JSON.stringify(envelope), 'utf8')
    const sha256 = createHash('sha256').update(bytes).digest('hex')
    const spillRef = 'wf-test-spill-1.json'
    const spillDir = workflowRunSpillDir(SESSION, dataDir)
    mkdirSync(spillDir, { recursive: true })
    writeFileSync(join(spillDir, spillRef), bytes)

    const stepWithSpill: WorkflowRunEvent = {
      type: 'step.settled',
      seq: 3,
      ts: 1020,
      stepIndex: 0,
      attempt: 1,
      outcome: 'done',
      spill: { ref: spillRef, sha256 },
    }
    const makeStore = (settled: WorkflowRunEvent) => {
      const s = new InMemoryRunLogStore()
      s.seed(SESSION, RUN_ID_A, [runCreated(1, RUN_ID_A, SESSION), stepStarted(2, 0, 1010), settled, runInterrupted(4, 1030)])
      return s
    }

    const okProj = new WorkflowNextProjection({ io: makeStore(stepWithSpill), dataDir })
    expect(viewOf(okProj, SESSION, RUN_ID_A)?.resumable).toEqual({ resumable: true })

    const wrongHash: WorkflowRunEvent = { ...stepWithSpill, spill: { ref: spillRef, sha256: '0'.repeat(64) } }
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {})
    const badHashProj = new WorkflowNextProjection({ io: makeStore(wrongHash), dataDir })
    expect(viewOf(badHashProj, SESSION, RUN_ID_A)?.resumable).toEqual({ resumable: false, code: 'replay_unavailable' })
    expect(viewOf(badHashProj, SESSION, RUN_ID_A)?.ops.resume.allowed).toBe(false)

    const missingFile: WorkflowRunEvent = { ...stepWithSpill, spill: { ref: 'nonexistent-spill.json', sha256 } }
    const missingProj = new WorkflowNextProjection({ io: makeStore(missingFile), dataDir })
    expect(viewOf(missingProj, SESSION, RUN_ID_A)?.resumable).toEqual({ resumable: false, code: 'replay_unavailable' })

    expect(warnSpy).toHaveBeenCalled()
  })

  it('frontierReleased：无 subagentId 短 name 走精确 slug 兜底；活跃拦截 / 已停放行 / 异常 fail-closed', () => {
    const store = new InMemoryRunLogStore()
    store.seed(SESSION, RUN_ID_A, [runCreated(1, RUN_ID_A, SESSION), stepStarted(2, 0, 1010), runInterrupted(3, 1015)])
    const seenSlugs: string[][] = []
    const seenIds: string[][] = []

    const activeProj = new WorkflowNextProjection({
      io: store,
      hasRunningSubagentIds: (_sid, ids) => { seenIds.push([...ids]); return false },
      hasRunningWorkflowSlugs: (_sid, _runId, slugs) => { seenSlugs.push([...slugs]); return true },
    })
    const v1 = viewOf(activeProj, SESSION, RUN_ID_A)!
    expect(seenSlugs).toEqual([['step-0']])
    expect(seenIds).toEqual([])
    expect(v1.resumable).toEqual({ resumable: false, code: 'run_already_running', reason: 'frontier_active' })
    expect(v1.ops.resume.allowed).toBe(false)

    // 正常可续跑的 interrupted run：子代理已停不误禁
    const stoppedProj = new WorkflowNextProjection({ io: store, hasRunningWorkflowSlugs: () => false })
    expect(viewOf(stoppedProj, SESSION, RUN_ID_A)!.resumable).toEqual({ resumable: true })

    // 查询抛错 → fail-closed 按未释放
    vi.spyOn(logger, 'warn').mockImplementation(() => {})
    const errProj = new WorkflowNextProjection({
      io: store,
      hasRunningWorkflowSlugs: () => { throw new Error('records store unavailable') },
    })
    expect(viewOf(errProj, SESSION, RUN_ID_A)!.resumable).toEqual({ resumable: false, code: 'run_already_running', reason: 'frontier_active' })
  })

  it('frontierReleased：绑定 subagentId 的 frontier step 走 hasRunningSubagentIds（slug >35 字也正确判在跑），不走 slug 兜底', () => {
    const store = new InMemoryRunLogStore()
    const longName = 'x'.repeat(48) // slug 截断 35 字后无法与 name 精确相等
    store.seed(SESSION, RUN_ID_A, [runCreated(1, RUN_ID_A, SESSION), stepStarted(2, 0, 1010), runInterrupted(3, 1015)])

    const projection = new WorkflowNextProjection({
      io: store,
      hasRunningSubagentIds: (_sid, ids) => ids.includes('sub-bound-9'),
      hasRunningWorkflowSlugs: () => { throw new Error('slug fallback must not run when all agent frontier steps have subagentId') },
    })
    projection.listViews(SESSION)
    const sessions = (projection as unknown as { sessions: Map<string, Map<string, { run: WorkflowRun }>> }).sessions
    const step = sessions.get(SESSION)!.get(RUN_ID_A)!.run.steps[0]!
    step.name = longName
    step.subagentId = 'sub-bound-9'

    const v = viewOf(projection, SESSION, RUN_ID_A)!
    expect(v.steps[0]?.subagentId).toBe('sub-bound-9')
    expect(v.resumable).toEqual({ resumable: false, code: 'run_already_running', reason: 'frontier_active' })

    // 绑定 subagentId 不在跑 → 放行（即便别的同名 slug 成员在跑也不走 slug 兜底误锁）
    const releasedProj = new WorkflowNextProjection({
      io: store,
      hasRunningSubagentIds: () => false,
      hasRunningWorkflowSlugs: () => true,
    })
    releasedProj.listViews(SESSION)
    const s2 = (releasedProj as unknown as { sessions: Map<string, Map<string, { run: WorkflowRun }>> }).sessions.get(SESSION)!.get(RUN_ID_A)!.run.steps[0]!
    s2.subagentId = 'sub-bound-9'
    expect(viewOf(releasedProj, SESSION, RUN_ID_A)!.resumable).toEqual({ resumable: true })
  })

  it('modelAvailable：frontier 模型目录/凭据不可用或查询异常 → model_unavailable；候选优先 run.modelOverride', () => {
    const store = new InMemoryRunLogStore()
    const overrideModel: ModelSelection = { provider: 'p2', modelId: 'm2' }
    const overrideEv: WorkflowRunEvent = { type: 'model.overridden', seq: 3, ts: 1012, model: overrideModel }
    store.seed(SESSION, RUN_ID_A, [runCreated(1, RUN_ID_A, SESSION), stepStarted(2, 0, 1010, { provider: 'p1', modelId: 'm1' }), overrideEv, runInterrupted(4, 1015)])

    const seen: ModelSelection[] = []
    const okProj = new WorkflowNextProjection({
      io: store,
      isModelAvailable: (m) => { seen.push(m); return true },
    })
    expect(viewOf(okProj, SESSION, RUN_ID_A)!.resumable).toEqual({ resumable: true })
    expect(seen).toEqual([overrideModel]) // run.modelOverride 优先于 step.model

    const noModelProj = new WorkflowNextProjection({ io: store, isModelAvailable: () => false })
    const v = viewOf(noModelProj, SESSION, RUN_ID_A)!
    expect(v.resumable).toEqual({ resumable: false, code: 'model_unavailable' })
    expect(v.ops.resume.allowed).toBe(false)

    vi.spyOn(logger, 'warn').mockImplementation(() => {})
    const errProj = new WorkflowNextProjection({ io: store, isModelAvailable: () => { throw new Error('registry io failed') } })
    expect(viewOf(errProj, SESSION, RUN_ID_A)!.resumable).toEqual({ resumable: false, code: 'model_unavailable' })
  })

  it('增量应用抛不变量错：返回 false、内存态作废、logger.warn 留痕；下次 listViews 从磁盘冷读恢复', () => {
    const store = new InMemoryRunLogStore()
    store.seed(SESSION, RUN_ID_A, standardLog(RUN_ID_A, SESSION))
    const projection = new WorkflowNextProjection({ io: store })
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {})

    expect(projection.applyEvent(SESSION, RUN_ID_A, runCreated(1, RUN_ID_A, SESSION))).toBe(true) // 冷读 seq=4
    expect(projection.applyEvent(SESSION, RUN_ID_A, runCreated(5, RUN_ID_A, SESSION))).toBe(false) // 终态后 run.created 表外
    expect(warnSpy.mock.calls.some((args) => String(args[0]).includes('apply failed'))).toBe(true)

    // 下次 listViews 从磁盘冷读恢复
    expect(projection.listViews(SESSION)[0]?.seq).toBe(4)
  })
})

describe('WorkflowNextProjection：分区生命周期', () => {
  it('多 run / 多会话分区互不串扰；dropSession 清分区后重拉走冷读', () => {
    const store = new InMemoryRunLogStore()
    store.seed(SESSION, RUN_ID_A, standardLog(RUN_ID_A, SESSION))
    store.seed('sess-2', RUN_ID_B, standardLog(RUN_ID_B, 'sess-2'))
    const projection = new WorkflowNextProjection({ io: store })
    expect(projection.listViews(SESSION).map((r) => r.runId)).toEqual([RUN_ID_A])
    expect(projection.listViews('sess-2').map((r) => r.runId)).toEqual([RUN_ID_B])
    expect(store.readCalls).toBe(2)

    projection.dropSession(SESSION)
    projection.listViews(SESSION)
    expect(store.readCalls).toBe(3)
    expect(projection.listViews('sess-2').map((r) => r.runId)).toEqual([RUN_ID_B])
  })
})

describe('WorkflowNextProjection：幽灵 run 清理与空分区 peek', () => {
  it('已缓存 run 的 .jsonl 被删后下一次 listViews 移除（不留在返回列表）', () => {
    const store = new InMemoryRunLogStore()
    store.seed(SESSION, RUN_ID_A, standardLog(RUN_ID_A, SESSION))
    store.seed(SESSION, RUN_ID_B, standardLog(RUN_ID_B, SESSION))
    const projection = new WorkflowNextProjection({ io: store })
    expect(projection.listViews(SESSION).map((r) => r.runId)).toEqual([RUN_ID_A, RUN_ID_B])

    store.deleteRun(SESSION, RUN_ID_B) // 直接删磁盘文件，无推送帧
    expect(projection.listViews(SESSION).map((r) => r.runId)).toEqual([RUN_ID_A])
  })

  it('模拟 listRunIds 抛错（枚举失败）：不清除任何内存项，保留旧视图防误删', () => {
    const store = new InMemoryRunLogStore()
    store.seed(SESSION, RUN_ID_A, standardLog(RUN_ID_A, SESSION))
    store.seed(SESSION, RUN_ID_B, standardLog(RUN_ID_B, SESSION))
    let failList = false
    const io: WorkflowNextProjectionIo = {
      listRunIds: (sid) => {
        if (failList) throw new Error('EACCES runs dir')
        return store.listRunIds(sid)
      },
      statSize: (sid, rid) => store.statSize(sid, rid),
      readEvents: (sid, rid) => store.readEvents(sid, rid),
    }
    const projection = new WorkflowNextProjection({ io })
    vi.spyOn(logger, 'warn').mockImplementation(() => {})
    expect(projection.listViews(SESSION)).toHaveLength(2)

    failList = true
    store.deleteRun(SESSION, RUN_ID_B) // 即便此刻有文件消失，枚举失败也不误删内存项
    const views = projection.listViews(SESSION)
    expect(views.map((r) => r.runId)).toEqual([RUN_ID_A, RUN_ID_B])
    expect(views.every((v) => v.status === 'completed')).toBe(true)
  })

  it('无内存分区 + 磁盘零 run（或枚举失败）→ 返回 [] 且不创建内存分区；磁盘有 run 才建分区', () => {
    const store = new InMemoryRunLogStore()
    const projection = new WorkflowNextProjection({ io: store })
    expect(projection.listViews(SESSION)).toEqual([])
    const sessions = (projection as unknown as { sessions: Map<string, Map<string, unknown>> }).sessions
    expect(sessions.has(SESSION)).toBe(false)

    const failing = new WorkflowNextProjection({
      io: { listRunIds: () => { throw new Error('EIO') }, readEvents: (sid, rid) => store.readEvents(sid, rid) },
    })
    vi.spyOn(logger, 'warn').mockImplementation(() => {})
    expect(failing.listViews(SESSION)).toEqual([])
    expect((failing as unknown as { sessions: Map<string, unknown> }).sessions.size).toBe(0)

    store.seed(SESSION, RUN_ID_A, standardLog(RUN_ID_A, SESSION))
    expect(projection.listViews(SESSION)).toHaveLength(1)
    expect(sessions.has(SESSION)).toBe(true)
  })
})

describe('WorkflowNextProjection：consumedBytes 字节前缀水位与 listViews IO 收敛', () => {
  it('水位 = 已消费换行字节前缀：EOF 半行等长补全为完整行（总 size 不变）后必触发冷读，绝不漏刷', () => {
    const seq1 = runCreated(1, RUN_ID_A, SESSION)
    const seq2 = runSettled(2, 1050)
    const line1 = `${JSON.stringify(seq1)}\n`
    const line2 = `${JSON.stringify(seq2)}\n`
    const byteLen = (s: string) => Buffer.byteLength(s, 'utf8')
    // 初始 = 完整 line1 + 与 line2 完全等长的无换行残余尾（空格填充，不含 \n）
    let fileContent = line1 + ' '.repeat(byteLen(line2))
    let reads = 0
    const io: WorkflowNextProjectionIo = {
      listRunIds: () => [RUN_ID_A],
      statSize: () => byteLen(fileContent),
      readEvents: () => {
        reads += 1
        const lastNl = fileContent.lastIndexOf('\n')
        const prefix = lastNl >= 0 ? fileContent.slice(0, lastNl + 1) : ''
        const events = prefix.split('\n').filter(Boolean).map((l) => JSON.parse(l) as WorkflowRunEvent)
        return { events, consumedBytes: byteLen(prefix) }
      },
    }
    const projection = new WorkflowNextProjection({ io })
    expect(projection.listViews(SESSION)[0]?.seq).toBe(1)
    const sizeWithTail = byteLen(fileContent)

    // 残余尾被补全/重写为完整 line2：总 size 与之前一字不差（等长重写场景）
    fileContent = line1 + line2
    expect(byteLen(fileContent)).toBe(sizeWithTail)
    const readsBeforeComplete = reads
    const views = projection.listViews(SESSION)
    expect(views[0]?.seq).toBe(2)
    expect(views[0]?.status).toBe('completed')
    expect(reads).toBe(readsBeforeComplete + 1)

    // 收敛后磁盘 size == 新 consumedBytes → 稳态不再重复冷读
    projection.listViews(SESSION)
    expect(reads).toBe(readsBeforeComplete + 1)
  })

  it('statSize 返回 undefined（或缺省未实现）：水位无效保守冷读，状态仍正确', () => {
    const store = new InMemoryRunLogStore()
    store.seed(SESSION, RUN_ID_A, standardLog(RUN_ID_A, SESSION))
    let reads = 0
    const io: WorkflowNextProjectionIo = {
      listRunIds: (sid) => store.listRunIds(sid),
      statSize: () => undefined,
      readEvents: (sid, rid) => { reads += 1; return store.readEvents(sid, rid) },
    }
    const projection = new WorkflowNextProjection({ io })
    expect(projection.listViews(SESSION)[0]?.seq).toBe(4)
    expect(projection.listViews(SESSION)[0]?.seq).toBe(4)
    expect(reads).toBe(2)
  })

  it('外置 spill 内容寻址缓存：多次 listViews 的 spill 读取/校验次数不随次数线性增长；dropSession 释放缓存', () => {
    const dataDir = makeTempDataDir()
    const envelope = { ok: true, value: { big: 'x'.repeat(20) }, rawText: 'raw' }
    const bytes = Buffer.from(JSON.stringify(envelope), 'utf8')
    const sha256 = createHash('sha256').update(bytes).digest('hex')
    const spillRef = 'wf-test-spill-cache.json'
    const spillDir = workflowRunSpillDir(SESSION, dataDir)
    mkdirSync(spillDir, { recursive: true })
    writeFileSync(join(spillDir, spillRef), bytes)

    const stepWithSpill: WorkflowRunEvent = {
      type: 'step.settled', seq: 3, ts: 1020, stepIndex: 0, attempt: 1, outcome: 'done', spill: { ref: spillRef, sha256 },
    }
    const store = new InMemoryRunLogStore()
    store.seed(SESSION, RUN_ID_A, [runCreated(1, RUN_ID_A, SESSION), stepStarted(2, 0, 1010), stepWithSpill, runInterrupted(4, 1030)])

    let verifyCalls = 0
    const projection = new WorkflowNextProjection({
      io: store,
      dataDir,
      verifySpill: (spill, dir) => {
        verifyCalls += 1
        readSpillEnvelope(spill, dir)
      },
    })
    for (let i = 0; i < 6; i++) {
      expect(viewOf(projection, SESSION, RUN_ID_A)?.resumable).toEqual({ resumable: true })
    }
    expect(verifyCalls).toBe(1) // 同 (artifactsDir, ref, sha256) 只校验一次，与 listViews 次数无关

    projection.dropSession(SESSION)
    expect(viewOf(projection, SESSION, RUN_ID_A)?.resumable).toEqual({ resumable: true })
    expect(verifyCalls).toBe(2) // dropSession 清理缓存后重拉重新校验
  })

  it('同 owner 多 run：ownerLiveness 同一轮 listViews 只探测一次，下一轮重新探测（死亡感知，无跨轮时间窗缓存）', () => {
    const store = new InMemoryRunLogStore()
    store.seed(SESSION, RUN_ID_A, standardLog(RUN_ID_A, SESSION).slice(0, 2))
    store.seed(SESSION, RUN_ID_B, standardLog(RUN_ID_B, SESSION).slice(0, 2)) // owner.pid 同为 4242
    let probes = 0
    const projection = new WorkflowNextProjection({
      io: store,
      ownerLiveness: () => { probes += 1; return 'alive' },
    })
    expect(projection.listViews(SESSION)).toHaveLength(2)
    expect(probes).toBe(1)
    projection.listViews(SESSION)
    expect(probes).toBe(2)
  })

  it('loadModelAvailabilitySnapshot 每轮 listViews 只加载一次并传给各 run 的 isModelAvailable', () => {
    const store = new InMemoryRunLogStore()
    store.seed(SESSION, RUN_ID_A, [runCreated(1, RUN_ID_A, SESSION), stepStarted(2, 0, 1010), runInterrupted(3, 1015)])
    store.seed(SESSION, RUN_ID_B, [runCreated(1, RUN_ID_B, SESSION), stepStarted(2, 0, 1010), runInterrupted(3, 1015)])
    const snapshot: WorkflowModelAvailabilitySnapshot = { providers: [], scopedModels: [], credentialIds: new Set() }
    let loads = 0
    const seenSnapshots: Array<WorkflowModelAvailabilitySnapshot | undefined> = []
    const projection = new WorkflowNextProjection({
      io: store,
      loadModelAvailabilitySnapshot: () => { loads += 1; return snapshot },
      isModelAvailable: (_m, s) => { seenSnapshots.push(s); return true },
    })
    expect(projection.listViews(SESSION)).toHaveLength(2)
    expect(loads).toBe(1)
    expect(seenSnapshots).toEqual([snapshot, snapshot])
  })
})


// ── WorkflowNextControl（控制面）────────────────────────────────────────

const REQUEST_ID = '11111111-2222-4333-8444-555555555555'

function writeReceiptAtomic(replyPath: string, payload: unknown): void {
  mkdirSync(dirname(replyPath), { recursive: true })
  const tmp = `${replyPath}.tmp`
  writeFileSync(tmp, JSON.stringify(payload), 'utf8')
  renameSync(tmp, replyPath)
}

/** 提取 prompt 命令串末尾 `--__req <id>`（剥离后返回 [命令主体, requestId]）。 */
function splitReqCommand(text: string): [string, string] {
  const marker = ' --__req '
  const idx = text.lastIndexOf(marker)
  if (idx < 0) throw new Error(`prompt missing --__req suffix: ${text}`)
  return [text.slice(0, idx), text.slice(idx + marker.length)]
}

function mockPromptClient(prompt: WorkflowNextPromptClient['prompt']): WorkflowNextPromptClient {
  return { getCommands: async () => [{ name: 'workflows' }], prompt }
}

describe('动词映射 + 同步回执读取', () => {
  it('stop / discard / resume / setModel → 命令串末尾追加 --__req <uuid>，回执 ok:true 后 resolve {ok:true} 并即删文件', async () => {
    const dataDir = makeTempDataDir()
    const prompts: string[] = []
    const bodies: string[] = []
    const client = mockPromptClient((text) => {
      prompts.push(text)
      const [body, reqId] = splitReqCommand(text)
      bodies.push(body)
      const replyPath = workflowActionReplyPath(SESSION, reqId, dataDir)
      writeReceiptAtomic(replyPath, { ok: true, view: { runId: RUN_ID_A } })
      return Promise.resolve({ disposition: 'handled' })
    })
    const control = makeControl({ getClient: () => client, dataDir, createRequestId: () => REQUEST_ID })
    await expect(control.action(SESSION, 'stop', RUN_ID_A)).resolves.toEqual({ ok: true })
    await expect(control.action(SESSION, 'discard', RUN_ID_A)).resolves.toEqual({ ok: true })
    await expect(control.action(SESSION, 'resume', RUN_ID_A)).resolves.toEqual({ ok: true })
    const m1 = { provider: 'p1', modelId: 'm1' }
    const m2 = { provider: 'p1', modelId: 'm1', thinkingLevel: 'high' }
    await expect(control.action(SESSION, 'setModel', RUN_ID_A, m1)).resolves.toEqual({ ok: true })
    await expect(control.action(SESSION, 'setModel', RUN_ID_A, m2)).resolves.toEqual({ ok: true })

    expect(bodies[0]).toBe(`/workflows stop ${RUN_ID_A}`)
    expect(bodies[1]).toBe(`/workflows discard ${RUN_ID_A}`)
    expect(bodies[2]).toBe(`/workflows resume ${RUN_ID_A}`)
    const modelPrefix = `/workflows model ${RUN_ID_A} --__model `
    expect(bodies[3]?.startsWith(modelPrefix)).toBe(true)
    expect(bodies[4]?.startsWith(modelPrefix)).toBe(true)
    expect(decodeWorkflowModelArg(bodies[3]!.slice(modelPrefix.length))).toEqual(m1)
    expect(decodeWorkflowModelArg(bodies[4]!.slice(modelPrefix.length))).toEqual(m2)
    expect(prompts.every((p) => splitReqCommand(p)[1].length > 0)).toBe(true)
    for (const p of prompts) {
      expect(existsSync(workflowActionReplyPath(SESSION, splitReqCommand(p)[1], dataDir))).toBe(false)
    }
  })

  it('prompt resolve 后读回执（不依赖 prompt 期间预写——resolve 前最后一刻落盘也可读到）', async () => {
    const dataDir = makeTempDataDir()
    const client = mockPromptClient((text) => {
      const [, reqId] = splitReqCommand(text)
      const replyPath = workflowActionReplyPath(SESSION, reqId, dataDir)
      writeReceiptAtomic(replyPath, { ok: true })
      return Promise.resolve('handled')
    })
    const control = makeControl({ getClient: () => client, dataDir, createRequestId: () => REQUEST_ID })
    await expect(control.action(SESSION, 'stop', RUN_ID_A)).resolves.toEqual({ ok: true })
    expect(existsSync(workflowActionReplyPath(SESSION, REQUEST_ID, dataDir))).toBe(false)
  })

  it('回执 ok:false → reject Error(message) 且透传原 code，回执文件被清理', async () => {
    const dataDir = makeTempDataDir()
    let writtenPath = ''
    const client = mockPromptClient((text) => {
      const [, reqId] = splitReqCommand(text)
      writtenPath = workflowActionReplyPath(SESSION, reqId, dataDir)
      writeReceiptAtomic(writtenPath, { ok: false, error: { code: 'already_terminal', message: 'run already settled' } })
      return Promise.resolve('handled')
    })
    const control = makeControl({ getClient: () => client, dataDir, createRequestId: () => REQUEST_ID })
    await expect(control.action(SESSION, 'stop', RUN_ID_A)).rejects.toMatchObject({
      message: 'run already settled',
      code: 'already_terminal',
    })
    expect(existsSync(writtenPath)).toBe(false)
  })

  it('prompt resolve 但不写回执文件 → reject code=workflow_action_reply_missing', async () => {
    const dataDir = makeTempDataDir()
    const client = { getCommands: async () => [{ name: 'workflows' }], prompt: vi.fn(() => Promise.resolve('handled')) }
    const control = makeControl({ getClient: () => client, dataDir, createRequestId: () => REQUEST_ID })
    await expect(control.action(SESSION, 'resume', RUN_ID_A)).rejects.toMatchObject({
      code: 'workflow_action_reply_missing',
    })
    expect(client.prompt).toHaveBeenCalledWith(`/workflows resume ${RUN_ID_A} --__req ${REQUEST_ID}`)
  })

  it('回执非合法 JSON / 形状非法（含 error:null 畸形）→ reject code=workflow_action_reply_invalid 且文件清理', async () => {
    const dataDir = makeTempDataDir()
    const replyPath = workflowActionReplyPath(SESSION, REQUEST_ID, dataDir)
    const cases: Array<'raw' | unknown> = [
      '{broken-json',
      { nonsense: true },
      { ok: 'yes' },
      null,
      { ok: false },
      { ok: false, error: null },
      { ok: false, error: { code: 123, message: 'bad code type' } },
    ]
    for (const payload of cases) {
      writeReceiptAtomic(replyPath, { placeholder: true }) // 先确保目录在
      if (payload === '{broken-json') writeFileSync(replyPath, payload, 'utf8')
      else writeFileSync(replyPath, JSON.stringify(payload), 'utf8')
      const control = makeControl({
        getClient: () => mockPromptClient(() => Promise.resolve('ok')),
        dataDir,
        createRequestId: () => REQUEST_ID,
      })
      await expect(control.action(SESSION, 'stop', RUN_ID_A)).rejects.toMatchObject({
        code: 'workflow_action_reply_invalid',
      })
      expect(existsSync(replyPath)).toBe(false)
    }
  })
})

describe('错误面（带码错误、命令注册门控与非活跃硬拒）', () => {
  it('prompt reject（带 code）→ 原 Error 对象原样抛出（透传 code），尽力清理残留回执与 .tmp', async () => {
    const dataDir = makeTempDataDir()
    const origErr = Object.assign(new Error('pi rpc transport broken'), { code: 'EPIPE' })
    const replyPath = workflowActionReplyPath(SESSION, REQUEST_ID, dataDir)

    const control = makeControl({
      getClient: () => ({
        getCommands: async () => [{ name: 'workflows' }],
        prompt: () => {
          writeReceiptAtomic(replyPath, { ok: false, error: { code: 'late', message: 'late' } })
          writeFileSync(`${replyPath}.tmp`, 'partial', 'utf8')
          return Promise.reject(origErr)
        },
      }),
      dataDir,
      createRequestId: () => REQUEST_ID,
    })
    await expect(control.action(SESSION, 'stop', RUN_ID_A)).rejects.toBe(origErr)
    await expect(control.action(SESSION, 'stop', RUN_ID_A)).rejects.toMatchObject({ code: 'EPIPE', message: 'pi rpc transport broken' })
    expect(existsSync(replyPath)).toBe(false)
    expect(existsSync(`${replyPath}.tmp`)).toBe(false)
  })

  it('prompt reject（无 code 裸 Error）→ 包装 workflow_action_prompt_failed 保留原因文本，并清理 replyPath 与 .tmp', async () => {
    const dataDir = makeTempDataDir()
    const replyPath = workflowActionReplyPath(SESSION, REQUEST_ID, dataDir)
    const control = makeControl({
      getClient: () => ({
        getCommands: async () => [{ name: 'workflows' }],
        prompt: () => {
          writeReceiptAtomic(replyPath, { ok: true })
          writeFileSync(`${replyPath}.tmp`, 'partial', 'utf8')
          return Promise.reject(new Error('pi stdin EPIPE broken pipe'))
        },
      }),
      dataDir,
      createRequestId: () => REQUEST_ID,
    })
    await expect(control.action(SESSION, 'stop', RUN_ID_A)).rejects.toMatchObject({
      code: 'workflow_action_prompt_failed',
      message: 'pi stdin EPIPE broken pipe',
    })
    expect(existsSync(replyPath)).toBe(false)
    expect(existsSync(`${replyPath}.tmp`)).toBe(false)
  })

  it('getCommands 不含 workflows → reject workflow_next_command_unavailable 且 prompt 零调用、不建目录', async () => {
    const dataDir = makeTempDataDir()
    const prompt = vi.fn(() => Promise.resolve({ disposition: 'handled' }))
    const control = makeControl({
      getClient: () => ({ getCommands: async () => [{ name: 'compact' }, { name: 'goal' }], prompt }),
      dataDir,
      createRequestId: () => REQUEST_ID,
    })
    await expect(control.action(SESSION, 'stop', RUN_ID_A)).rejects.toMatchObject({
      code: 'workflow_next_command_unavailable',
    })
    expect(prompt).not.toHaveBeenCalled()
    expect(existsSync(join(dataDir, 'ext-sessions'))).toBe(false)
  })

  it('getCommands 自身 reject → 包装 workflow_next_command_unavailable 且保留原因文本，prompt 零调用', async () => {
    const dataDir = makeTempDataDir()
    const prompt = vi.fn(() => Promise.resolve({ disposition: 'handled' }))
    const control = makeControl({
      getClient: () => ({ getCommands: () => Promise.reject(new Error('rpc get_commands timed out')), prompt }),
      dataDir,
      createRequestId: () => REQUEST_ID,
    })
    await expect(control.action(SESSION, 'stop', RUN_ID_A)).rejects.toMatchObject({
      code: 'workflow_next_command_unavailable',
    })
    await expect(control.action(SESSION, 'stop', RUN_ID_A)).rejects.toThrow(/rpc get_commands timed out/)
    expect(prompt).not.toHaveBeenCalled()
  })

  it('prompt resolve { disposition: started }（未按 slash 命令同步处理）→ reject workflow_next_command_unavailable 并清理回执', async () => {
    const dataDir = makeTempDataDir()
    const replyPath = workflowActionReplyPath(SESSION, REQUEST_ID, dataDir)
    const control = makeControl({
      getClient: () => ({
        getCommands: async () => [{ name: 'workflows' }],
        prompt: () => {
          writeReceiptAtomic(replyPath, { ok: true })
          return Promise.resolve({ disposition: 'started' })
        },
      }),
      dataDir,
      createRequestId: () => REQUEST_ID,
    })
    await expect(control.action(SESSION, 'stop', RUN_ID_A)).rejects.toMatchObject({
      code: 'workflow_next_command_unavailable',
    })
    expect(existsSync(replyPath)).toBe(false)
  })

  it('非法 runId 提前拒发：code=invalid_params 且不触 client', async () => {
    const dataDir = makeTempDataDir()
    const prompt = vi.fn(() => Promise.resolve('ok'))
    const control = makeControl({ getClient: () => mockPromptClient(prompt), dataDir })
    await expect(control.action(SESSION, 'stop', '../escape')).rejects.toMatchObject({ code: 'invalid_params' })
    await expect(control.action(SESSION, 'stop', '../escape')).rejects.toThrow(/wf-<uuid v4>/)
    await expect(control.action(SESSION, 'stop', 'wf-not-a-uuid')).rejects.toMatchObject({ code: 'invalid_params' })
    expect(prompt).not.toHaveBeenCalled()
  })

  it('会话不活跃（getClient undefined 或 client.exited=true）：code=session_not_active，不发 prompt 不建目录', async () => {
    const dataDir = makeTempDataDir()
    const prompt = vi.fn(() => Promise.resolve('ok'))
    const control1 = makeControl({ getClient: () => undefined, dataDir })
    await expect(control1.action(SESSION, 'stop', RUN_ID_A)).rejects.toMatchObject({ code: 'session_not_active' })
    await expect(control1.action(SESSION, 'stop', RUN_ID_A)).rejects.toThrow(`Session ${SESSION} not active`)
    const control2 = makeControl({ getClient: () => ({ getCommands: async () => [{ name: 'workflows' }], prompt, exited: true }), dataDir })
    await expect(control2.action(SESSION, 'stop', RUN_ID_A)).rejects.toMatchObject({ code: 'session_not_active' })
    expect(prompt).not.toHaveBeenCalled()
    expect(existsSync(join(dataDir, 'ext-sessions'))).toBe(false)
  })

  it('setModel 缺 model 或 model 含空白/空 provider：code=invalid_params，先于 getClient / prompt fail-fast', async () => {
    const dataDir = makeTempDataDir()
    const getClient = vi.fn(() => mockPromptClient(() => Promise.resolve('ok')))
    const control = makeControl({ getClient, dataDir })
    await expect(control.action(SESSION, 'setModel', RUN_ID_A)).rejects.toMatchObject({ code: 'invalid_params' })
    await expect(control.action(SESSION, 'setModel', RUN_ID_A)).rejects.toThrow(/model is required/)
    await expect(control.action(SESSION, 'setModel', RUN_ID_A, { provider: 'p 1', modelId: 'm1' })).rejects.toMatchObject({ code: 'invalid_params' })
    await expect(control.action(SESSION, 'setModel', RUN_ID_A, { provider: '', modelId: 'm1' })).rejects.toMatchObject({ code: 'invalid_params' })
    await expect(control.action(SESSION, 'bogus' as WorkflowNextControlAction, RUN_ID_A)).rejects.toMatchObject({ code: 'invalid_params' })
    expect(getClient).not.toHaveBeenCalled()
    expect(existsSync(join(dataDir, 'ext-sessions'))).toBe(false)
  })
})

describe('词表', () => {
  it('next 控制动词闭集 = stop / discard / resume / setModel', () => {
    expect(WORKFLOW_NEXT_CONTROL_ACTIONS).toEqual(['stop', 'discard', 'resume', 'setModel'])
  })
})


// ── routeWorkflowNextReport（事件摄入）──────────────────────────────────

interface Harness { // oe-exempt:20261222:test:测试夹具接口（单文件局部 mock 形状契约）
  applied: Array<{ sessionId: string; runId: string; seq: number }>
  published: ServerMessage[]
  projection: WorkflowNextProjection
}

function assemble(store: InMemoryRunLogStore): Harness {
  const harness: Harness = { applied: [], published: [], projection: new WorkflowNextProjection({ io: store }) }
  const originalApply = harness.projection.applyEvent.bind(harness.projection)
  harness.projection.applyEvent = (sessionId: string, runId: string, event) => {
    harness.applied.push({ sessionId, runId, seq: event.seq })
    return originalApply(sessionId, runId, event)
  }
  setWorkflowNextServices({
    projection: harness.projection,
    queries: new WorkflowNextQueries({ projection: harness.projection }),
    control: makeControl({ getClient: () => ({ getCommands: async () => [{ name: 'workflows' }], prompt: () => Promise.resolve('ok') }) }),
    publish: (_sessionId: string, message: ServerMessage) => harness.published.push(message),
  })
  return harness
}


function report(domain: string, fileKey: string, events: unknown): Record<string, unknown> {
  return { domain, fileKey, events, sessionId: SESSION, emittedAt: 1234 }
}

function asSubagentReport(r: Record<string, unknown>): SubagentLogReport {
  return r as unknown as SubagentLogReport
}

describe('domain 所有权判定与 ACK 语义', () => {
  it('非 workflow-next 域（旧 run / record 域）routeWorkflowNextReport 返回 false——router 照旧下沉 sink', () => {
    const sinkApply = vi.fn(() => true)
    setLogReportSink({ applyLogReport: sinkApply })
    expect(routeWorkflowNextReport(SESSION, report('run', RUN_ID_A, []))).toBe(false)
    expect(routeWorkflowNextReport(SESSION, report('record', 'sa-1', []))).toBe(false)
    expect(routeWorkflowNextReport(SESSION, undefined)).toBe(false)
    expect(routeWorkflowNextReport(SESSION, 'not-an-object')).toBe(false)

    const runReport = report('run', RUN_ID_A, [])
    expect(routeLogReport(SESSION, asSubagentReport(runReport))).toBe(true)
    expect(sinkApply).toHaveBeenCalledTimes(1)
  })

  it('workflow-next 域全部事件应用成功返回 true（回 ACK），帧与增量发布一一对应', () => {
    const store = new InMemoryRunLogStore()
    store.seed(SESSION, RUN_ID_A, standardLog(RUN_ID_A, SESSION))
    const harness = assemble(store)
    const sinkApply = vi.fn(() => true)
    setLogReportSink({ applyLogReport: sinkApply })
    const events = standardLog(RUN_ID_A, SESSION)
    expect(routeWorkflowNextReport(SESSION, report(WORKFLOW_NEXT_LOG_DOMAIN, RUN_ID_A, events))).toBe(true)
    expect(harness.applied.map((a) => a.seq)).toEqual(events.map((e) => e.seq))
    expect(harness.published).toHaveLength(events.length)
    // 路由层同样返回 true 且绝不落旧域 sink
    expect(routeLogReport(SESSION, asSubagentReport(report(WORKFLOW_NEXT_LOG_DOMAIN, RUN_ID_A, events)))).toBe(true)
    expect(sinkApply).not.toHaveBeenCalled()
  })

  it('workflow-next 域但本域丢弃（坏 runId / services 缺失 / events 非数组）返回 false 且不落入旧域 sink', () => {
    const sinkApply = vi.fn(() => true)
    setLogReportSink({ applyLogReport: sinkApply })
    vi.spyOn(logger, 'warn').mockImplementation(() => {})

    setWorkflowNextServices(null)
    expect(routeLogReport(SESSION, asSubagentReport(report(WORKFLOW_NEXT_LOG_DOMAIN, RUN_ID_A, [])))).toBe(false)

    const store = new InMemoryRunLogStore()
    const harness = assemble(store)
    expect(routeLogReport(SESSION, asSubagentReport(report(WORKFLOW_NEXT_LOG_DOMAIN, LEGACY_WF2_RUN_ID, [runCreated(1, LEGACY_WF2_RUN_ID, SESSION)])))).toBe(false)
    expect(routeLogReport(SESSION, asSubagentReport(report(WORKFLOW_NEXT_LOG_DOMAIN, '../escape', [])))).toBe(false)
    expect(routeLogReport(SESSION, asSubagentReport(report(WORKFLOW_NEXT_LOG_DOMAIN, RUN_ID_A, 'not-array')))).toBe(false)

    expect(harness.applied).toEqual([])
    expect(harness.published).toEqual([])
    expect(sinkApply).not.toHaveBeenCalled()
  })
})

describe('逐事件消费与增量帧发布', () => {
  it('每事件：投影 applyEvent + 轻量 bus 帧 { sessionId, runId, seq }（type=workflowNext:event，不带完整 event 体）', () => {
    const store = new InMemoryRunLogStore()
    store.seed(SESSION, RUN_ID_A, standardLog(RUN_ID_A, SESSION))
    const harness = assemble(store)
    const events = standardLog(RUN_ID_A, SESSION).map((e) =>
      e.type === 'run.created' ? { ...e, spec: { ...e.spec, scriptSource: 'x'.repeat(200_000) } } : e,
    )
    expect(routeWorkflowNextReport(SESSION, report(WORKFLOW_NEXT_LOG_DOMAIN, RUN_ID_A, events))).toBe(true)

    expect(harness.published.map((m) => m.type)).toEqual(events.map(() => 'workflowNext:event'))
    for (const [i, published] of harness.published.entries()) {
      expect(published.payload).toEqual({ sessionId: SESSION, runId: RUN_ID_A, seq: events[i]!.seq })
      expect('event' in published.payload).toBe(false)
    }
    expect(JSON.stringify(harness.published).length).toBeLessThan(10_000)
    expect(harness.applied[0]).toEqual({ sessionId: SESSION, runId: RUN_ID_A, seq: events[0]!.seq })
  })

  it('重复帧（seq ≤ 已知）属已覆盖幂等 → 返回 true 照发增量（消费端幂等），投影状态不变', () => {
    const store = new InMemoryRunLogStore()
    store.seed(SESSION, RUN_ID_A, standardLog(RUN_ID_A, SESSION))
    const harness = assemble(store)
    const events = standardLog(RUN_ID_A, SESSION)
    routeWorkflowNextReport(SESSION, report(WORKFLOW_NEXT_LOG_DOMAIN, RUN_ID_A, events))
    const publishedAfterFirstPass = harness.published.length
    expect(routeWorkflowNextReport(SESSION, report(WORKFLOW_NEXT_LOG_DOMAIN, RUN_ID_A, events))).toBe(true)
    expect(harness.published.length - publishedAfterFirstPass).toBe(events.length)
    expect(harness.projection.listViews(SESSION)[0]?.seq).toBe(4)
  })

  it('空 events 数组（格式合法、runId 合法、已装配）：无待应用事件 → 返回 true', () => {
    const harness = assemble(new InMemoryRunLogStore())
    expect(routeWorkflowNextReport(SESSION, report(WORKFLOW_NEXT_LOG_DOMAIN, RUN_ID_A, []))).toBe(true)
    expect(harness.published).toEqual([])
  })

  it('部分事件信封畸形：畸形事件不应用不发布、整体返回 false（不回成功 ACK）；合法事件仍照常应用', () => {
    const store = new InMemoryRunLogStore()
    store.seed(SESSION, RUN_ID_A, standardLog(RUN_ID_A, SESSION))
    const harness = assemble(store)
    vi.spyOn(logger, 'warn').mockImplementation(() => {})
    const good = stepStarted(2, 0, 1010)
    expect(routeWorkflowNextReport(SESSION, report(WORKFLOW_NEXT_LOG_DOMAIN, RUN_ID_A, [
      { type: 'unknown.type', seq: 1, ts: 1 }, // 词表外 type
      { type: 'step.started', seq: 0, ts: 1 }, // seq 非正
      { type: 'step.started', seq: 'x', ts: 1 }, // seq 非数值
      good,
    ]))).toBe(false)
    expect(harness.applied).toHaveLength(1)
    expect(harness.published).toHaveLength(1)
  })

  it('投影未覆盖（seq 缺口冷读后磁盘仍滞后）：applyEvent 返回 false → 帧返回 false 且不发布该帧增量', () => {
    const store = new InMemoryRunLogStore()
    store.seed(SESSION, RUN_ID_A, standardLog(RUN_ID_A, SESSION).slice(0, 1)) // 磁盘仅 seq 1
    const harness = assemble(store)
    vi.spyOn(logger, 'warn').mockImplementation(() => {})
    // 推 seq=3（缺口 > 1+1，冷读磁盘仍 seq=1 未覆盖 seq=3）→ 未应用，不 ACK 不发增量帧
    expect(routeWorkflowNextReport(SESSION, report(WORKFLOW_NEXT_LOG_DOMAIN, RUN_ID_A, [stepStarted(3, 0, 1020)]))).toBe(false)
    expect(harness.published).toEqual([])
  })
})


// ── WorkflowNextQueries（查询面）────────────────────────────────────────

function makeQueries(store: InMemoryRunLogStore): WorkflowNextQueries {
  const projection = new WorkflowNextProjection({ io: store })
  return new WorkflowNextQueries({ projection })
}

describe('session.workflowNextList：投影透传', () => {
  it('冷会话首拉自动冷读；多 run 按 createdAt 稳定序；恒带 sessionId', () => {
    const store = new InMemoryRunLogStore()
    store.seed(SESSION, RUN_ID_B, [...standardLog(RUN_ID_B, SESSION).slice(0, 2)])
    store.seed(SESSION, RUN_ID_A, standardLog(RUN_ID_A, SESSION))
    const reply = makeQueries(store).list(SESSION)
    expect(reply.sessionId).toBe(SESSION)
    expect(reply.runs.map((r) => r.runId)).toEqual([RUN_ID_A, RUN_ID_B]) // 同 ts → runId 稳定 tie-break
    expect(reply.runs[0]?.status).toBe('completed')
    expect(reply.runs[1]?.status).toBe('running')
  })

  it('恒成功单臂：单 run 损坏由投影跳过/保留旧态，list 本身不抛', () => {
    const store = new InMemoryRunLogStore()
    store.seed(SESSION, RUN_ID_A, standardLog(RUN_ID_A, SESSION))
    const projection = new WorkflowNextProjection({
      io: {
        listRunIds: () => [RUN_ID_A, RUN_ID_B],
        readEvents: (sid, runId) => {
          if (runId === RUN_ID_B) throw new Error('corrupt run log')
          return store.readEvents(sid, runId)
        },
      },
    })
    const queries = new WorkflowNextQueries({ projection })
    const reply = queries.list(SESSION)
    expect(reply.runs.map((r) => r.runId)).toEqual([RUN_ID_A])
  })
})

describe('session.workflowNextList handler：sessionId 前置校验', () => {
  afterEach(() => {
    setWorkflowNextServices(null)
    vi.restoreAllMocks()
  })

  it('非法 sessionId（路径穿越/含分隔符冒号空格/空串/非字符串）→ invalid_params error envelope，不调 queries.list、不建投影分区', async () => {
    const store = new InMemoryRunLogStore()
    store.seed('../escape', RUN_ID_A, standardLog(RUN_ID_A, '../escape')) // 即便磁盘路径存在也不读
    const projection = new WorkflowNextProjection({ io: store })
    const queries = new WorkflowNextQueries({ projection })
    const listSpy = vi.spyOn(queries, 'list')

    const sendError = vi.fn()
    const reply = vi.fn()
    const ctx = {
      sendError,
      reply,
      workflowNext: { action: vi.fn(), list: queries.list.bind(queries) },
    } as unknown as SessionHandlerContext
    const handler = new SessionMessageHandler(ctx)
    const invalidIds: unknown[] = ['../escape', 'a/b', 'btw:abc', 'bad id', '', 'trail.', 42, null]
    for (const [i, badId] of invalidIds.entries()) {
      await handler.handleSessionMessage(
        { type: 'session.workflowNextList', id: `req-${i}`, payload: { sessionId: badId } } as unknown as ClientMessage,
        {} as WsType,
      )
    }

    expect(sendError).toHaveBeenCalledTimes(invalidIds.length)
    for (const call of sendError.mock.calls) {
      expect(call[1]).toBe('invalid_params')
    }
    expect(reply).not.toHaveBeenCalled()
    expect(listSpy).not.toHaveBeenCalled()
    expect((projection as unknown as { sessions: Map<string, unknown> }).sessions.size).toBe(0)
  })

  it('合法 sessionId 正常透传 queries.list 并回 session.workflowNextList', async () => {
    const sid = 'sess-valid-list'
    const store = new InMemoryRunLogStore()
    store.seed(sid, RUN_ID_A, standardLog(RUN_ID_A, sid))
    const projection = new WorkflowNextProjection({ io: store })
    const queries = new WorkflowNextQueries({ projection })
    const reply = vi.fn()
    const sendError = vi.fn()
    const handler = new SessionMessageHandler({
      sendError,
      reply,
      workflowNext: { action: vi.fn(), list: queries.list.bind(queries) },
    } as unknown as SessionHandlerContext)

    await handler.handleSessionMessage(
      { type: 'session.workflowNextList', id: 'req-ok', payload: { sessionId: sid } } as unknown as ClientMessage,
      {} as WsType,
    )
    expect(sendError).not.toHaveBeenCalled()
    expect(reply).toHaveBeenCalledTimes(1)
    expect(reply.mock.calls[0]?.[2]).toBe('session.workflowNextList')
  })
})

describe('共享协议面对齐（protocol / core api / core mock 三方一致）', () => {
  it('CLIENT_MESSAGE_TYPES 只登记 workflowNextList（已删的 workflowNextEvents 不在内）', () => {
    expect(CLIENT_MESSAGE_TYPES).toContain('session.workflowNextList')
    expect(CLIENT_MESSAGE_TYPES).not.toContain('session.workflowNextEvents')
  })

  it('core api 域与 mock 暴露 workflowNextList / workflowAction，不再暴露 workflowNextEvents', () => {
    expect(typeof sessionApi.workflowNextList).toBe('function')
    expect(typeof mockSessionApi.workflowNextList).toBe('function')
    expect(typeof mockSessionApi.workflowAction).toBe('function')
    expect('workflowNextEvents' in sessionApi).toBe(false)
    expect('workflowNextEvents' in mockSessionApi).toBe(false)
  })

  it('mock 契约：空列表（mock 无投影基建，不伪造 fixture）', async () => {
    await expect(mockSessionApi.workflowNextList(SESSION)).resolves.toEqual({ sessionId: SESSION, runs: [] })
  })

  it('mock workflowAction 接受扩展动词（stop / discard / setModel + model）', async () => {
    await expect(mockSessionApi.workflowAction(SESSION, 'stop', RUN_ID_A)).resolves.toBeUndefined()
    await expect(mockSessionApi.workflowAction(SESSION, 'setModel', RUN_ID_A, { provider: 'p1', modelId: 'm1' })).resolves.toBeUndefined()
  })
})
