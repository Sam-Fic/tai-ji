/**
 * WorkflowNextProjection 单测：live ≡ 冷读重放、seq 缺口补读与 applyEvent 布尔语义、
 * 「拉为主」磁盘 size 水位收敛（P1-1）、非活跃 ops 全 false 门控（P0-2）、ownerIsSelf
 * 跨进程活 owner 门控（P2-4）、resumable 三事实本地判定（P1-10，frontier 按 name 匹配）、
 * wf2- 拒入与分区生命周期。
 *
 * 默认经 IO 缝注入内存替身（零真文件系统）；仅 spill 严格校验用例在 tmpdir() randomUUID
 * 子目录写小文件（自建自删、不用 mkdtemp、不碰真实数据目录）。零定时器。
 */
import { createHash } from 'node:crypto'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { ModelSelection, WorkflowRunView } from '@taiji/shared/workflow-next'
import type { WorkflowRun } from '@zhushanwen/subagent-core/workflow'
import {
  readSpillEnvelope,
  workflowRunLogPath,
  workflowRunSpillDir,
  type WorkflowRunEvent,
} from '@zhushanwen/subagent-core/workflow'

import { logger } from '../../../infra/logger.js'
import { WorkflowNextProjection, type WorkflowNextProjectionIo } from '../run-projection.js'
import type { WorkflowModelAvailabilitySnapshot } from '../../session/session-model-guards.js'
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
  const dir = join(tmpdir(), `taiji-wf-proj-test-${randomUUID()}`)
  mkdirSync(dir, { recursive: true })
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  }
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
    const projection = new WorkflowNextProjection() // 不注入 io、不显式传 dataDir，走缺省 getDataDir() 路径推导
    const sid = `nonexistent-p18-proj-${process.pid}`
    expect(projection.listViews(sid)).toEqual([])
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
