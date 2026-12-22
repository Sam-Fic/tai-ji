/**
 * WorkflowNextProjection 单测（B5/G5-3）：live 应用 ≡ 冷读重放、seq 缺口触发补读、
 * wf2- 旧格式拒入（rollout §B5 冻结裁决④）、视图派生与分区生命周期。
 *
 * 全部经 IO 缝注入内存替身（helpers/in-memory-run-store.ts）——零真文件系统、零定时器。
 */
import { describe, expect, it, vi } from 'vitest'
import type { WorkflowRunView } from '@taiji/shared/workflow-next'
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

describe('WorkflowNextProjection：live ≡ 冷读重放（同一 fold 双路径等价）', () => {
  it('逐帧增量应用的视图 ≡ rebuildCold 全量重放的视图（同事件流逐字段相等）', () => {
    const events = standardLog(RUN_ID_A, SESSION)
    const store = new InMemoryRunLogStore()
    store.seed(SESSION, RUN_ID_A, events)

    const live = new WorkflowNextProjection({ io: store })
    for (const event of events) live.applyEvent(SESSION, RUN_ID_A, event)
    const cold = new WorkflowNextProjection({ io: store })
    cold.rebuildCold(SESSION)

    expect(live.listViews(SESSION)).toEqual(cold.listViews(SESSION))
    expect(live.listViews(SESSION)).toHaveLength(1)
    const view = live.viewOf(SESSION, RUN_ID_A) as WorkflowRunView
    expect(view.status).toBe('completed')
    expect(view.terminal).toBe(true)
    expect(view.usageTotal).toEqual({ input: 10, output: 5 })
    expect(view.workflowName).toBe(RUN_ID_A) // scriptSource 无 @pi-meta → 回落 runId
  })

  it('事件帧入口对无内存态的 run 冷读补齐（首帧即经磁盘事件流）', () => {
    const events = standardLog(RUN_ID_A, SESSION)
    const store = new InMemoryRunLogStore()
    store.seed(SESSION, RUN_ID_A, events)
    const projection = new WorkflowNextProjection({ io: store })

    projection.applyEvent(SESSION, RUN_ID_A, events[0]!)
    expect(store.readCalls).toBe(1) // 首帧触发冷读（readRunLogEvents + replayRun）
    expect(projection.viewOf(SESSION, RUN_ID_A)?.seq).toBe(4) // 冷读覆盖全流，非单帧
  })
})

describe('WorkflowNextProjection：丢帧按 seq 缺口补读（构造性实现）', () => {
  it('seq 跳号（已知+2）触发该 run 冷读重放，视图收敛到磁盘真相', () => {
    const store = new InMemoryRunLogStore()
    store.seed(SESSION, RUN_ID_A, standardLog(RUN_ID_A, SESSION).slice(0, 2)) // 磁盘仅 seq 1-2
    const projection = new WorkflowNextProjection({ io: store })

    projection.applyEvent(SESSION, RUN_ID_A, stepStarted(2, 0, 1010))
    expect(projection.viewOf(SESSION, RUN_ID_A)?.seq).toBe(2)

    // 帧缺口：直接推送 seq=4（seq=3 step.settled 帧丢失）——磁盘仍 seq 1-2，4 > 2+1 → 冷读补齐
    const readsBefore = store.readCalls
    projection.applyEvent(SESSION, RUN_ID_A, runSettled(4, 1030))
    expect(store.readCalls).toBe(readsBefore + 1)
    expect(projection.viewOf(SESSION, RUN_ID_A)?.seq).toBe(2) // 冷读后仍缺帧：保留重放态丢弃该帧

    // 磁盘追平（seq=3 落盘可见）后，下一帧再次触发冷读 → 收敛到磁盘真相（丢失帧由重放补齐）
    store.seed(SESSION, RUN_ID_A, standardLog(RUN_ID_A, SESSION))
    projection.applyEvent(SESSION, RUN_ID_A, runSettled(4, 1030))
    const view = projection.viewOf(SESSION, RUN_ID_A)
    expect(view?.seq).toBe(4)
    expect(view?.status).toBe('completed')
    expect(view?.steps[0]?.status).toBe('done')
  })

  it('迟到/重复帧（seq ≤ 已知）幂等丢弃，不重复应用不触发补读', () => {
    const store = new InMemoryRunLogStore()
    store.seed(SESSION, RUN_ID_A, standardLog(RUN_ID_A, SESSION).slice(0, 1)) // 磁盘仅首帧
    const projection = new WorkflowNextProjection({ io: store })
    const events = standardLog(RUN_ID_A, SESSION)
    projection.applyEvent(SESSION, RUN_ID_A, events[0]!) // 冷读 → seq=1
    projection.applyEvent(SESSION, RUN_ID_A, events[1]!) // seq=2 增量应用
    expect(projection.viewOf(SESSION, RUN_ID_A)?.seq).toBe(2)

    const readsBefore = store.readCalls
    projection.applyEvent(SESSION, RUN_ID_A, events[1]!) // 重复 seq=2：幂等丢弃
    expect(store.readCalls).toBe(readsBefore)
    expect(projection.viewOf(SESSION, RUN_ID_A)?.seq).toBe(2)
    expect(projection.viewOf(SESSION, RUN_ID_A)?.steps).toHaveLength(1)
  })

  it('冷读后仍缺帧（推送早于落盘可见）：保留重放态、丢弃该帧并 warn 留痕，下一帧再收敛（无时间窗）', () => {
    const store = new InMemoryRunLogStore()
    const projection = new WorkflowNextProjection({ io: store })
    // 磁盘只有前 2 帧，推送 seq=4（磁盘尚不可见）→ 冷读只到 seq=2，4 仍 > 3 → 丢弃留痕
    store.seed(SESSION, RUN_ID_A, standardLog(RUN_ID_A, SESSION).slice(0, 2))
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      projection.applyEvent(SESSION, RUN_ID_A, runSettled(4, 1030))
      expect(projection.viewOf(SESSION, RUN_ID_A)?.seq).toBe(2)
      expect(
        warnSpy.mock.calls.some((args) => String(args[0]).includes('ahead of replayed log')),
      ).toBe(true)
    } finally {
      warnSpy.mockRestore()
    }
    // 磁盘追平后，同 seq 帧再次到达 → 冷读收敛到全流
    store.seed(SESSION, RUN_ID_A, standardLog(RUN_ID_A, SESSION))
    projection.applyEvent(SESSION, RUN_ID_A, runSettled(4, 1030))
    expect(projection.viewOf(SESSION, RUN_ID_A)?.seq).toBe(4)
    expect(projection.viewOf(SESSION, RUN_ID_A)?.status).toBe('completed')
  })
})

describe('WorkflowNextProjection：runId 白名单（裁决④ wf2- 旧格式拒入）', () => {
  it('applyEvent 对 wf2- 旧格式 id 拒入（零状态、零读盘）', () => {
    const store = new InMemoryRunLogStore()
    const projection = new WorkflowNextProjection({ io: store })
    const events = standardLog(LEGACY_WF2_RUN_ID, SESSION)
    projection.applyEvent(SESSION, LEGACY_WF2_RUN_ID, events[0]!)
    expect(store.readCalls).toBe(0)
    expect(projection.listViews(SESSION)).toEqual([])
  })

  it('rebuildCold 过滤 runs 目录：wf2- 条目不入投影，合法 run 正常重建', () => {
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

describe('WorkflowNextProjection：视图派生（barrel 单源，读侧事实注入）', () => {
  it('interrupted run：owner 已清（ownerAlive=false），resumable=true、ops.resume 放行', () => {
    const store = new InMemoryRunLogStore()
    const events = [...standardLog(RUN_ID_A, SESSION).slice(0, 2), runInterrupted(3, 1015)]
    store.seed(SESSION, RUN_ID_A, events)

    const projection = new WorkflowNextProjection({ io: store, ownerLiveness: () => 'dead' })
    projection.rebuildCold(SESSION)
    const view = projection.viewOf(SESSION, RUN_ID_A)
    expect(view?.status).toBe('interrupted')
    expect(view?.ownerAlive).toBe(false) // interrupted 清 owner（I3）：无主 = false
    expect(view?.resumable).toEqual({ resumable: true })
    expect(view?.ops.resume.allowed).toBe(true)
    expect(view?.ops.setModel.allowed).toBe(true)
  })

  it('running run：ownerAlive 探针三态透传（dead 可接管 / unknown fail-closed / alive 控制面可 stop）', () => {
    const store = new InMemoryRunLogStore()
    store.seed(SESSION, RUN_ID_A, standardLog(RUN_ID_A, SESSION).slice(0, 2)) // running（owner 在场）

    const dead = new WorkflowNextProjection({ io: store, ownerLiveness: () => 'dead' })
    dead.rebuildCold(SESSION)
    const deadView = dead.viewOf(SESSION, RUN_ID_A)
    expect(deadView?.ownerAlive).toBe(false)
    expect(deadView?.resumable).toEqual({ resumable: true })

    const unknown = new WorkflowNextProjection({ io: store, ownerLiveness: () => 'unknown' })
    unknown.rebuildCold(SESSION)
    const unknownView = unknown.viewOf(SESSION, RUN_ID_A)
    expect(unknownView?.ownerAlive).toBe('unknown')
    expect(unknownView?.ops.resume.allowed).toBe(false) // unknown fail-closed
    expect(unknownView?.ops.resume.reason).toBe('owner_unknown')

    const alive = new WorkflowNextProjection({ io: store, ownerLiveness: () => 'alive' })
    alive.rebuildCold(SESSION)
    const aliveView = alive.viewOf(SESSION, RUN_ID_A)
    expect(aliveView?.ownerAlive).toBe(true)
    // 控制面视角（ownerIsSelf=true，命令薄转发到目标 pi 进程内执行）：活 owner 下
    // stop/discard/setModel 可用，resume 仍拒（运行中不可 resume）
    expect(aliveView?.ops.stop.allowed).toBe(true)
    expect(aliveView?.ops.discard.allowed).toBe(true)
    expect(aliveView?.ops.setModel.allowed).toBe(true)
    expect(aliveView?.ops.resume.allowed).toBe(false)
  })

  it('增量应用抛不变量错（异常流）：内存态作废 + warn 留痕（fail-visible，不污染分区）', () => {
    const store = new InMemoryRunLogStore()
    store.seed(SESSION, RUN_ID_A, standardLog(RUN_ID_A, SESSION))
    const projection = new WorkflowNextProjection({ io: store })
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      projection.applyEvent(SESSION, RUN_ID_A, runCreated(1, RUN_ID_A, SESSION)) // 冷读：磁盘流为合法全量 → seq=4
      projection.applyEvent(SESSION, RUN_ID_A, runCreated(5, RUN_ID_A, SESSION)) // 终态后 run.created 表外
      expect(projection.viewOf(SESSION, RUN_ID_A)).toBeUndefined() // 内存态已作废
      expect(warnSpy.mock.calls.some((args) => String(args[0]).includes('apply failed'))).toBe(true)
    } finally {
      warnSpy.mockRestore()
    }
    // 下次访问（缺口路径）冷读收敛回磁盘真相
    projection.applyEvent(SESSION, RUN_ID_A, stepSettled(3, 0, 1020))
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
    projection.listViews(SESSION) // 分区重建（冷会话首拉语义）
    expect(store.readCalls).toBe(3)
    expect(projection.listViews('sess-2').map((r) => r.runId)).toEqual([RUN_ID_B])
  })
})
