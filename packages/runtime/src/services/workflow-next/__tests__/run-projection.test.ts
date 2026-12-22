/**
 * WorkflowNextProjection 单测：live ≡ 冷读重放、seq 缺口补读与 applyEvent 布尔语义、
 * 「拉为主」磁盘目录 diff 冷读收敛（P0-2）、非活跃 ops 全 false 门控（P0-2）、
 * resumable 三事实本地判定（P1-10）、wf2- 拒入与分区生命周期。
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
import {
  workflowRunSpillDir,
  type WorkflowRunEvent,
} from '@zhushanwen/subagent-core/workflow'

import { logger } from '../../../infra/logger.js'
import { WorkflowNextProjection } from '../run-projection.js'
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

describe('WorkflowNextProjection：live ≡ 冷读重放（同一 fold 双路径等价）', () => {
  it('逐帧增量应用的视图 ≡ rebuildCold 全量重放的视图（同事件流逐字段相等）', () => {
    const events = standardLog(RUN_ID_A, SESSION)
    const store = new InMemoryRunLogStore()
    store.seed(SESSION, RUN_ID_A, events)

    const live = new WorkflowNextProjection({ io: store })
    for (const event of events) expect(live.applyEvent(SESSION, RUN_ID_A, event)).toBe(true)
    const cold = new WorkflowNextProjection({ io: store })
    cold.rebuildCold(SESSION)

    expect(live.listViews(SESSION)).toEqual(cold.listViews(SESSION))
    expect(live.listViews(SESSION)).toHaveLength(1)
    const view = live.viewOf(SESSION, RUN_ID_A) as WorkflowRunView
    expect(view.status).toBe('completed')
    expect(view.terminal).toBe(true)
    expect(view.usageTotal).toEqual({ input: 10, output: 5 })
    expect(view.workflowName).toBe(RUN_ID_A)
  })

  it('事件帧入口对无内存态的 run 冷读补齐（首帧即经磁盘事件流）', () => {
    const events = standardLog(RUN_ID_A, SESSION)
    const store = new InMemoryRunLogStore()
    store.seed(SESSION, RUN_ID_A, events)
    const projection = new WorkflowNextProjection({ io: store })

    expect(projection.applyEvent(SESSION, RUN_ID_A, events[0]!)).toBe(true)
    expect(store.readCalls).toBe(1)
    expect(projection.viewOf(SESSION, RUN_ID_A)?.seq).toBe(4)
  })
})

describe('WorkflowNextProjection：丢帧按 seq 缺口补读（构造性实现）', () => {
  it('seq 跳号（已知+2）触发该 run 冷读重放；冷读未覆盖帧 seq 返回 false 并保留重放态', () => {
    const store = new InMemoryRunLogStore()
    store.seed(SESSION, RUN_ID_A, standardLog(RUN_ID_A, SESSION).slice(0, 2))
    const projection = new WorkflowNextProjection({ io: store })
    vi.spyOn(logger, 'warn').mockImplementation(() => {})

    expect(projection.applyEvent(SESSION, RUN_ID_A, stepStarted(2, 0, 1010))).toBe(true)
    expect(projection.viewOf(SESSION, RUN_ID_A)?.seq).toBe(2)

    const readsBefore = store.readCalls
    // 磁盘仍 seq 1-2，冷读后磁盘水位 2 < 帧 seq 4 → 未覆盖返回 false
    expect(projection.applyEvent(SESSION, RUN_ID_A, runSettled(4, 1030))).toBe(false)
    expect(store.readCalls).toBe(readsBefore + 1)
    expect(projection.viewOf(SESSION, RUN_ID_A)?.seq).toBe(2)

    // 磁盘追平（seq=3 落盘可见）后，同 seq 帧再次到达 → 冷读收敛并返回 true
    store.seed(SESSION, RUN_ID_A, standardLog(RUN_ID_A, SESSION))
    expect(projection.applyEvent(SESSION, RUN_ID_A, runSettled(4, 1030))).toBe(true)
    const view = projection.viewOf(SESSION, RUN_ID_A)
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
    expect(projection.viewOf(SESSION, RUN_ID_A)?.seq).toBe(2)

    const readsBefore = store.readCalls
    expect(projection.applyEvent(SESSION, RUN_ID_A, events[1]!)).toBe(true)
    expect(store.readCalls).toBe(readsBefore)
    expect(projection.viewOf(SESSION, RUN_ID_A)?.seq).toBe(2)
    expect(projection.viewOf(SESSION, RUN_ID_A)?.steps).toHaveLength(1)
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

describe('WorkflowNextProjection：P0-2 拉为主磁盘目录 diff 收敛', () => {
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

  it('viewOf 对从未经 applyEvent 的磁盘 run 冷读兜底；run 不在磁盘返回 undefined；非法 runId 零读盘', () => {
    const store = new InMemoryRunLogStore()
    store.seed(SESSION, RUN_ID_A, standardLog(RUN_ID_A, SESSION))
    const projection = new WorkflowNextProjection({ io: store })
    expect(projection.viewOf(SESSION, RUN_ID_A)?.seq).toBe(4)
    expect(projection.viewOf(SESSION, RUN_ID_B)).toBeUndefined()
    expect(projection.viewOf(SESSION, LEGACY_WF2_RUN_ID)).toBeUndefined()
    expect(projection.viewOf(SESSION, '../escape')).toBeUndefined()
  })

  it('非活跃会话：listViews 与 viewOf 的 ops 四项 allowed 全 false（其余字段保留），转活跃恢复', () => {
    const store = new InMemoryRunLogStore()
    store.seed(SESSION, RUN_ID_A, [...standardLog(RUN_ID_A, SESSION).slice(0, 2), runInterrupted(3, 1015)])
    let active = false
    const projection = new WorkflowNextProjection({
      io: store,
      ownerLiveness: () => 'dead',
      isSessionActive: () => active,
    })
    const offList = projection.listViews(SESSION)[0]!
    const offView = projection.viewOf(SESSION, RUN_ID_A)!
    for (const v of [offList, offView]) {
      expect(v.ops.stop.allowed).toBe(false)
      expect(v.ops.discard.allowed).toBe(false)
      expect(v.ops.resume.allowed).toBe(false)
      expect(v.ops.setModel.allowed).toBe(false)
      expect(v.status).toBe('interrupted')
      expect(v.runId).toBe(RUN_ID_A)
    }

    active = true
    const onView = projection.viewOf(SESSION, RUN_ID_A)!
    expect(onView.ops.resume.allowed).toBe(true)
    expect(onView.ops.setModel.allowed).toBe(true)
  })

  it('P1-8：默认 IO 未显式传 dataDir 时回落 getDataDir()（读空不抛 core_host_not_configured；只读 env 不污染共享池）', () => {
    // 测试防线已将 TAIJI_AGENT_DATA_DIR 固定在 tmp 隔离目录，只读不改写（zero-mock-pool 禁 envWrite）。
    expect(process.env.TAIJI_AGENT_DATA_DIR).toBeTruthy()
    const projection = new WorkflowNextProjection() // 不注入 io、不显式传 dataDir，走缺省 getDataDir() 路径推导
    const sid = `nonexistent-p18-proj-${process.pid}`
    expect(projection.listViews(sid)).toEqual([])
    expect(projection.viewOf(sid, RUN_ID_A)).toBeUndefined()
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

  it('rebuildCold / listViews 过滤 runs 目录：wf2- 条目不入投影，合法 run 正常重建', () => {
    const store = new InMemoryRunLogStore()
    store.seed(SESSION, RUN_ID_A, standardLog(RUN_ID_A, SESSION))
    const rawList = store.listRunIds.bind(store)
    const mixedIo = {
      listRunIds: (sessionId: string) => [LEGACY_WF2_RUN_ID, ...rawList(sessionId)],
      readEvents: (sessionId: string, runId: string) => store.readEvents(sessionId, runId),
    }
    const projection = new WorkflowNextProjection({ io: mixedIo })
    projection.rebuildCold(SESSION)
    const runs = projection.listViews(SESSION)
    expect(runs).toHaveLength(1)
    expect(runs[0]?.runId).toBe(RUN_ID_A)
  })
})

describe('WorkflowNextProjection：视图派生与 P1-10 resumable 三事实', () => {
  it('interrupted run：owner 已清（ownerAlive=false），resumable=true、ops.resume 放行', () => {
    const store = new InMemoryRunLogStore()
    const events = [...standardLog(RUN_ID_A, SESSION).slice(0, 2), runInterrupted(3, 1015)]
    store.seed(SESSION, RUN_ID_A, events)

    const projection = new WorkflowNextProjection({ io: store, ownerLiveness: () => 'dead' })
    projection.rebuildCold(SESSION)
    const view = projection.viewOf(SESSION, RUN_ID_A)
    expect(view?.status).toBe('interrupted')
    expect(view?.ownerAlive).toBe(false)
    expect(view?.resumable).toEqual({ resumable: true })
    expect(view?.ops.resume.allowed).toBe(true)
    expect(view?.ops.setModel.allowed).toBe(true)
  })

  it('running run：ownerAlive 探针三态透传（dead 可接管 / unknown fail-closed / alive 控制面可 stop）', () => {
    const store = new InMemoryRunLogStore()
    store.seed(SESSION, RUN_ID_A, standardLog(RUN_ID_A, SESSION).slice(0, 2))

    const dead = new WorkflowNextProjection({ io: store, ownerLiveness: () => 'dead' })
    dead.rebuildCold(SESSION)
    const deadView = dead.viewOf(SESSION, RUN_ID_A)
    expect(deadView?.ownerAlive).toBe(false)
    expect(deadView?.resumable).toEqual({ resumable: true })

    const unknown = new WorkflowNextProjection({ io: store, ownerLiveness: () => 'unknown' })
    unknown.rebuildCold(SESSION)
    const unknownView = unknown.viewOf(SESSION, RUN_ID_A)
    expect(unknownView?.ownerAlive).toBe('unknown')
    expect(unknownView?.ops.resume.allowed).toBe(false)
    expect(unknownView?.ops.resume.reason).toBe('owner_unknown')

    const alive = new WorkflowNextProjection({ io: store, ownerLiveness: () => 'alive' })
    alive.rebuildCold(SESSION)
    const aliveView = alive.viewOf(SESSION, RUN_ID_A)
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

    // 1. 合法 spill → settledReplayable=true → 可续
    const okProj = new WorkflowNextProjection({ io: makeStore(stepWithSpill), dataDir })
    expect(okProj.viewOf(SESSION, RUN_ID_A)?.resumable).toEqual({ resumable: true })

    // 2. spill sha256 不匹配（文件内容被改）→ replay_unavailable
    const wrongHash: WorkflowRunEvent = { ...stepWithSpill, spill: { ref: spillRef, sha256: '0'.repeat(64) } }
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {})
    const badHashProj = new WorkflowNextProjection({ io: makeStore(wrongHash), dataDir })
    expect(badHashProj.viewOf(SESSION, RUN_ID_A)?.resumable).toEqual({ resumable: false, code: 'replay_unavailable' })
    expect(badHashProj.viewOf(SESSION, RUN_ID_A)?.ops.resume.allowed).toBe(false)

    // 3. spill 文件缺失 → replay_unavailable
    const missingFile: WorkflowRunEvent = { ...stepWithSpill, spill: { ref: 'nonexistent-spill.json', sha256 } }
    const missingProj = new WorkflowNextProjection({ io: makeStore(missingFile), dataDir })
    expect(missingProj.viewOf(SESSION, RUN_ID_A)?.resumable).toEqual({ resumable: false, code: 'replay_unavailable' })

    expect(warnSpy).toHaveBeenCalled()
  })

  it('frontierReleased：frontier agent 步骤有运行中子代理 → run_already_running(frontier_active)；已停则不误禁；查询异常 fail-closed', () => {
    const store = new InMemoryRunLogStore()
    store.seed(SESSION, RUN_ID_A, [runCreated(1, RUN_ID_A, SESSION), stepStarted(2, 0, 1010), runInterrupted(3, 1015)])

    const activeProj = new WorkflowNextProjection({ io: store, frontierStepActive: () => true })
    const v1 = activeProj.viewOf(SESSION, RUN_ID_A)!
    expect(v1.resumable).toEqual({ resumable: false, code: 'run_already_running', reason: 'frontier_active' })
    expect(v1.ops.resume.allowed).toBe(false)

    // 正常可续跑的 interrupted run：子代理已停（frontierStepActive false）不误禁
    const stoppedProj = new WorkflowNextProjection({ io: store, frontierStepActive: () => false })
    expect(stoppedProj.viewOf(SESSION, RUN_ID_A)!.resumable).toEqual({ resumable: true })

    // 查询抛错 → fail-closed 按未释放
    vi.spyOn(logger, 'warn').mockImplementation(() => {})
    const errProj = new WorkflowNextProjection({
      io: store,
      frontierStepActive: () => { throw new Error('records store unavailable') },
    })
    expect(errProj.viewOf(SESSION, RUN_ID_A)!.resumable).toEqual({ resumable: false, code: 'run_already_running', reason: 'frontier_active' })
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
    expect(okProj.viewOf(SESSION, RUN_ID_A)!.resumable).toEqual({ resumable: true })
    expect(seen).toEqual([overrideModel]) // run.modelOverride 优先于 step.model

    const noModelProj = new WorkflowNextProjection({ io: store, isModelAvailable: () => false })
    const v = noModelProj.viewOf(SESSION, RUN_ID_A)!
    expect(v.resumable).toEqual({ resumable: false, code: 'model_unavailable' })
    expect(v.ops.resume.allowed).toBe(false)

    vi.spyOn(logger, 'warn').mockImplementation(() => {})
    const errProj = new WorkflowNextProjection({ io: store, isModelAvailable: () => { throw new Error('registry io failed') } })
    expect(errProj.viewOf(SESSION, RUN_ID_A)!.resumable).toEqual({ resumable: false, code: 'model_unavailable' })
  })

  it('增量应用抛不变量错：返回 false、内存态作废、logger.warn 留痕；下次 listViews / viewOf 从磁盘冷读恢复', () => {
    const store = new InMemoryRunLogStore()
    store.seed(SESSION, RUN_ID_A, standardLog(RUN_ID_A, SESSION))
    const projection = new WorkflowNextProjection({ io: store })
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {})

    expect(projection.applyEvent(SESSION, RUN_ID_A, runCreated(1, RUN_ID_A, SESSION))).toBe(true) // 冷读 seq=4
    expect(projection.applyEvent(SESSION, RUN_ID_A, runCreated(5, RUN_ID_A, SESSION))).toBe(false) // 终态后 run.created 表外
    expect(warnSpy.mock.calls.some((args) => String(args[0]).includes('apply failed'))).toBe(true)

    // 下次访问从磁盘冷读恢复（listViews 目录 diff 补缺 & viewOf 缺失冷读双路径）
    expect(projection.listViews(SESSION)[0]?.seq).toBe(4)
    expect(projection.viewOf(SESSION, RUN_ID_A)?.seq).toBe(4)
  })
})

describe('WorkflowNextProjection：分区生命周期', () => {
  it('多 run / 多会话分区互不串扰；dropSession 清分区后重拉走冷读', () => {
    const store = new InMemoryRunLogStore()
    store.seed(SESSION, RUN_ID_A, standardLog(RUN_ID_A, SESSION))
    store.seed('sess-2', RUN_ID_B, standardLog(RUN_ID_B, 'sess-2'))
    const projection = new WorkflowNextProjection({ io: store })
    projection.rebuildCold(SESSION)
    projection.rebuildCold('sess-2')
    expect(projection.listViews(SESSION).map((r) => r.runId)).toEqual([RUN_ID_A])
    expect(projection.listViews('sess-2').map((r) => r.runId)).toEqual([RUN_ID_B])

    projection.dropSession(SESSION)
    expect(store.readCalls).toBe(2)
    projection.listViews(SESSION)
    expect(store.readCalls).toBe(3)
    expect(projection.listViews('sess-2').map((r) => r.runId)).toEqual([RUN_ID_B])
  })
})
