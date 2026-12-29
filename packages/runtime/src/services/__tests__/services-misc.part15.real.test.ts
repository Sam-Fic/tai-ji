/** @real-impl src/infra/pi/pi-paths.ts, src/services/canvas/__tests__/canvas-helpers.ts, src/services/canvas/canvas-domain.ts, src/services/canvas/canvas-export.ts, src/services/canvas/canvas-service.ts, src/services/workspace/recent-workspaces-store.ts, src/transport/workspace-message-handler.ts, src/utils/fs-utils.ts */
/**
 * services-misc 合并目标 part 15（gated 真实进程层，源：test/mcp-codemode-bundle.test.ts 的
 * workspace-message-handler 节 + src/services/canvas/__tests__/canvas-invariants.test.ts +
 * test/recent-workspaces-real.test.ts + src/services/workspace/__tests__/recent-workspaces-store.test.ts）。
 *
 * 机械合并产物（P5 落盘，bucket B40 part 15）；源文件保持原位不删（清理由收尾任务统一做）。
 * 相对路径已按目标目录深度重算。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'node:fs'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import * as os from 'node:os'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ClientMessage } from '@taiji/shared'
import { getSessionArtifactsDir, getSessionCanvasesDir } from '@taiji/shared/paths'
import { ACTION_EVENT_MAP, CANVAS_ACTIONS, CANVAS_ACTOR_MATRIX, canvasError, type CanvasAction, type CanvasActor, type CanvasMutateReply, type CanvasState, type CanvasNodeLifecycle } from '@zhushanwen/extension-protocol'
import { generateTableTests } from '@zhushanwen/state-machine/testing'
import { convergenceBlockers, dispatchableLeaves, findTrunkCycle, isQuestionReady, isRootReady, pathToRoot, subtreeOf, canvasLifecycleMachine, isCanvasDomainError } from '../canvas/canvas-domain.js'
import { renderPlanningDoc } from '../canvas/canvas-export.js'
import { CanvasService, unbindCanvasOnSessionDeleted, CANVAS_SNAPSHOT_INTERVAL, type CanvasExportPublisher } from '../canvas/canvas-service.js'
import { ArtifactRepository } from '../artifact/artifact-repository.js'
import { FileArtifactProvider } from '../artifact/providers/file-artifact-provider.js'
import { createCanvas, expectRejected, expectThrown, growCanvas, makeService, buildAllGreenCanvas, ServiceHandle, SID, SID_B, expectOk, runActionHappyPath, makeTmpCanvasDir, removeDir, buildConvergedCanvas } from '../canvas/__tests__/canvas-helpers.js'
import { getConfigDir } from '../../infra/pi/pi-paths.js'
import { atomicWrite } from '../../utils/fs-utils.js'
import { RecentWorkspacesStore } from '../workspace/recent-workspaces-store.js'

// ======================================================================
// ← 合并后的 vi.mock（node:fs 给 recent-workspaces 两源 / fs-utils 给
//   recent-workspaces-store；默认代理真实实现，recent-workspaces-store 节内
//   经 fsMockState.workspaceStoreMode 切回源测试的 vi.fn() 默认行为）
// ======================================================================

const fsMockState = vi.hoisted(() => ({ workspaceStoreMode: false }))

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return {
    ...actual,
    writeFileSync: vi.fn(actual.writeFileSync),
    readFileSync: vi.fn((...args: Parameters<typeof actual.readFileSync>) =>
      fsMockState.workspaceStoreMode ? undefined : actual.readFileSync(...args)),
    existsSync: vi.fn((...args: Parameters<typeof actual.existsSync>) =>
      fsMockState.workspaceStoreMode ? undefined : actual.existsSync(...args)),
    mkdirSync: vi.fn((...args: Parameters<typeof actual.mkdirSync>) =>
      fsMockState.workspaceStoreMode ? undefined : actual.mkdirSync(...args)),
  }
})

vi.mock('../../utils/fs-utils.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../utils/fs-utils.js')>()
  const fsActual = await import('node:fs')
  return {
    atomicWrite: vi.fn((...args: Parameters<typeof actual.atomicWrite>) =>
      (fsMockState.workspaceStoreMode ? undefined : actual.atomicWrite(...args))),
    ensureDir: (dir: string, opts?: { mode?: number }) => {
      if (!fsMockState.workspaceStoreMode) return actual.ensureDir(dir, opts)
      fsActual.mkdirSync(dir, { recursive: true, ...(opts?.mode !== undefined ? { mode: opts.mode } : {}) })
    },
  }
})

// ======================================================================
// ← canvas 导出发布端口装配（export 用例注入真实 ArtifactRepository 写口）
// ======================================================================

/** canvas 导出发布端口：真实 ArtifactRepository + FileArtifactProvider（落会话 artifacts 树）。 */
function makeArtifactPublisher(dir: string): CanvasExportPublisher {
  const repo = new ArtifactRepository(new FileArtifactProvider({ dataDir: dir }))
  return async (input) => {
    const res = await repo.publishArtifact(input)
    return res.ok ? { ok: true, ref: res.ref } : { ok: false, error: res.error }
  }
}

/** 带导出发布端口的 service（dir 与 publisher 共享同一 dataDir）。 */
function makeExportService(): ServiceHandle {
  const dir = makeTmpCanvasDir()
  return makeService({ dir, publishArtifact: makeArtifactPublisher(dir) })
}

// ======================================================================
// ← test/mcp-codemode-bundle.test.ts（workspace-message-handler 节）
// ======================================================================

describe('test-extra2 > workspace-message-handler', () => {
describe('WorkspaceMessageHandler — T1.9 RPC 贯穿', () => {
  it('workspace.listRecent → reply workspace.recentList with 子代理', async () => {
    const { WorkspaceMessageHandler } = await import('../../transport/workspace-message-handler.js')
    const mockRecords = [
      { cwd: '/a', lastUsedAt: 1000, label: 'a' },
      { cwd: '/b', lastUsedAt: 2000, label: 'b' },
    ]
    const cap = { replies: [] as Array<{ id: string | undefined; type: string; payload: Record<string, unknown> }> }
    const ctx = {
      send: vi.fn(),
      sendError: vi.fn(),
      reply: vi.fn((_ws: unknown, id: string | undefined, type: string, payload: Record<string, unknown>) => {
        cap.replies.push({ id, type, payload })
      }),
      workspaceService: { list: vi.fn().mockReturnValue(mockRecords), record: vi.fn() },
    }
    const handler = new WorkspaceMessageHandler(ctx as unknown as ConstructorParameters<typeof WorkspaceMessageHandler>[0])
    const msg = { type: 'workspace.listRecent', id: 'req1', payload: {} } as unknown as ClientMessage
    const WS = {} as never

    await handler.handleWorkspaceMessage(msg, WS)

    expect(cap.replies).toHaveLength(1)
    expect(cap.replies[0]).toMatchObject({
      id: 'req1',
      type: 'workspace.recentList',
      payload: { records: mockRecords },
    })
  })

  it('workspace.listRecent → empty list returns empty array', async () => {
    const { WorkspaceMessageHandler } = await import('../../transport/workspace-message-handler.js')
    const cap = { replies: [] as Array<{ id: string | undefined; type: string; payload: Record<string, unknown> }> }
    const ctx = {
      send: vi.fn(),
      sendError: vi.fn(),
      reply: vi.fn((_ws: unknown, id: string | undefined, type: string, payload: Record<string, unknown>) => {
        cap.replies.push({ id, type, payload })
      }),
      workspaceService: { list: vi.fn().mockReturnValue([]), record: vi.fn() },
    }
    const handler = new WorkspaceMessageHandler(ctx as unknown as ConstructorParameters<typeof WorkspaceMessageHandler>[0])
    const msg = { type: 'workspace.listRecent', id: 'req2', payload: {} } as unknown as ClientMessage
    const WS = {} as never

    await handler.handleWorkspaceMessage(msg, WS)

    expect(cap.replies[0].payload).toMatchObject({ records: [] })
  })

  it('workspace.record → record(cwd) 被调并 reply 最新records（热更新）', async () => {
    const { WorkspaceMessageHandler } = await import('../../transport/workspace-message-handler.js')
    const mockRecords = [
      { cwd: '/new', lastUsedAt: 3000, label: 'new' },
      { cwd: '/a', lastUsedAt: 1000, label: 'a' },
    ]
    const cap = { replies: [] as Array<{ id: string | undefined; type: string; payload: Record<string, unknown> }> }
    const workspaceService = {
      record: vi.fn(),
      list: vi.fn().mockReturnValue(mockRecords),
    }
    const ctx = {
      send: vi.fn(),
      sendError: vi.fn(),
      reply: vi.fn((_ws: unknown, id: string | undefined, type: string, payload: Record<string, unknown>) => {
        cap.replies.push({ id, type, payload })
      }),
      workspaceService,
    }
    const handler = new WorkspaceMessageHandler(ctx as unknown as ConstructorParameters<typeof WorkspaceMessageHandler>[0])
    const msg = { type: 'workspace.record', id: 'req3', payload: { cwd: '/new' } } as unknown as ClientMessage
    const WS = {} as never

    await handler.handleWorkspaceMessage(msg, WS)

    // 子代理被调传入 cwd
    expect(workspaceService.record).toHaveBeenCalledWith('/new')
    expect(workspaceService.record).toHaveBeenCalledTimes(1)
    // reply 返回刷新后的列表（一次往返完成写入+刷新）
    expect(cap.replies).toHaveLength(1)
    expect(cap.replies[0]).toMatchObject({
      id: 'req3',
      type: 'workspace.recentList',
      payload: { records: mockRecords },
    })
  })

  it('workspace.record空 cwd → 仍 reply workspace.recentList（W6：校验失败不破坏 RPC 契约）', async () => {
    const { WorkspaceMessageHandler } = await import('../../transport/workspace-message-handler.js')
    const mockRecords = [{ cwd: '/a', lastUsedAt: 1000, label: 'a' }]
    const cap = { replies: [] as Array<{ id: string | undefined; type: string; payload: Record<string, unknown> }> }
    const workspaceService = {
      record: vi.fn(),
      list: vi.fn().mockReturnValue(mockRecords),
    }
    const ctx = {
      send: vi.fn(),
      sendError: vi.fn(),
      reply: vi.fn((_ws: unknown, id: string | undefined, type: string, payload: Record<string, unknown>) => {
        cap.replies.push({ id, type, payload })
      }),
      workspaceService,
    }
    const handler = new WorkspaceMessageHandler(ctx as unknown as ConstructorParameters<typeof WorkspaceMessageHandler>[0])
    const msg = { type: 'workspace.record', id: 'req4', payload: { cwd: '   ' } } as unknown as ClientMessage
    const WS = {} as never

    await handler.handleWorkspaceMessage(msg, WS)

    // 空 cwd 不应子代理（不污染最近工作区列表）
    expect(workspaceService.record).not.toHaveBeenCalled()
    // 但仍必须 reply，否则前端 pending Promise 永不 resolve（破坏 RPC 契约）
    expect(cap.replies).toHaveLength(1)
    expect(cap.replies[0]).toMatchObject({
      id: 'req4',
      type: 'workspace.recentList',
      payload: { records: mockRecords },
    })
  })
})
})

// ======================================================================
// ← src/services/canvas/__tests__/canvas-invariants.test.ts
// ======================================================================



/**
 * 本文件另为 canvas 域合并载体（cluster：mutate-matrix / ownership / persistence /
 * review-loop / state-machine 五文件折叠为分节，各节以基名 describe 包裹）。
 */
/**
 * 不变量 1-11 逐条正逆用例（problem-solve-canvas U2 验收条款）。
 *
 * 不变量权威 = 概念文档（.tmp/problem-solve-canvas.md）§2.5 聚合 1（画布）不变量清单；
 * 聚合 2（审查报告）不变量并入 review-append / review-resolve 用例。
 * MVP 边界：constrain / reference 边不在词表（不变量 6 退化为构造性满足，见对应用例）。
 */

describe('不变量 1：有且仅有一个根节点，类型 question，带完成判据与范围排除', () => {
  it('正例：create 后根三要素可见（用户可见断言：canvas.get 视图含 statement/criterias/scopeExclusions）', async () => {
    const h: ServiceHandle = makeService()
    try {
      const c = await createCanvas(h.svc, 'agent', '如何规划多引擎支持')
      const state = c.state()
      expect(state.root.statement).toBe('如何规划多引擎支持')
      expect(state.root.criterias.length).toBeGreaterThan(0)
      expect(state.root.scopeExclusions.length).toBeGreaterThan(0)
      const root = state.nodes.find((n) => n.id === state.root.nodeId)
      expect(root?.type).toBe('question')
      // 唯一根：root nodeId 精确命中一个节点
      expect(state.nodes.filter((n) => n.id === state.root.nodeId)).toHaveLength(1)
    } finally {
      h.dispose()
    }
  })

  it('逆例：完成判据为空数组 → create 拒绝（invalid_params）', async () => {
    const h = makeService()
    try {
      const reply = await h.svc.mutate({ action: 'create', params: { statement: 'X', criterias: [], scopeExclusions: [] } }, 'agent', SID)
      await expectRejected(reply, 'invalid_params')
    } finally {
      h.dispose()
    }
  })

  it('逆例：statement 为空白 → create 拒绝', async () => {
    const h = makeService()
    try {
      const reply = await h.svc.mutate({ action: 'create', params: { statement: '   ', criterias: ['c'], scopeExclusions: [] } }, 'agent', SID)
      await expectRejected(reply, 'invalid_params')
    } finally {
      h.dispose()
    }
  })
})

describe('不变量 2：主干图（decompose + resolve）无环', () => {
  it('正例：链式分解 root→q1→q2 成功且 isRootReady 可递归', async () => {
    const h = makeService()
    try {
      const c = await createCanvas(h.svc)
      const grow = await h.svc.mutate({
        action: 'grow',
        params: {
          canvasId: c.canvasId,
          batch: [
            { id: 'q1', type: 'question', content: '子问题一', attachTo: c.rootId, edge: 'decompose' },
            { id: 'q2', type: 'question', content: '孙问题', attachTo: 'q1', edge: 'decompose' },
          ],
          reason: '两层分解',
        },
      }, 'agent', SID)
      expect(grow.ok).toBe(true)
      expect(h.svc.readState(c.canvasId, SID).edges).toHaveLength(2)
    } finally {
      h.dispose()
    }
  })

  it('逆例：同批同 id 分歧重声明（历史成环通道）= invalid_params upfront 拒绝，整批不落盘', async () => {
    const h = makeService()
    try {
      const c = await createCanvas(h.svc)
      // 每节点至多一条入边（边 id 确定性派生 e-<子id>，upsert 覆盖式重挂）。历史成环
      // 通道 = 同 id 节点的边被后继 item 覆盖重挂（x→y + y→x）——该通道
      // 在边覆盖前即被分歧判定拦截（invalid_params），cycle_detected 守卫退为结构性
      // 兜底（不可达；检测逻辑见下方 findTrunkCycle 纯函数用例）。
      const reply = await h.svc.mutate({
        action: 'grow',
        params: {
          canvasId: c.canvasId,
          batch: [
            { id: 'x', type: 'question', content: 'x', attachTo: c.rootId, edge: 'decompose' },
            { id: 'y', type: 'question', content: 'y', attachTo: 'x', edge: 'decompose' },
            { id: 'x', type: 'question', content: 'x 重挂到 y 下', attachTo: 'y', edge: 'decompose' },
          ],
          reason: '构造环',
        },
      }, 'agent', SID)
      await expectRejected(reply, 'invalid_params')
      if (!reply.ok) expect(reply.error.message).toContain('patch')
      // 原子事务：整批拒绝，x / y 均不得落盘
      const state = h.svc.readState(c.canvasId, SID)
      expect(state.nodes.find((n) => n.id === 'x')).toBeUndefined()
      expect(state.nodes.find((n) => n.id === 'y')).toBeUndefined()
      expect(state.edges.find((e) => e.id === 'e-x')).toBeUndefined()
    } finally {
      h.dispose()
    }
  })

  it('不变量 2 守卫（findTrunkCycle 纯函数）：合成环即定位环上节点，DAG 返回 null', async () => {
    const h = makeService()
    try {
      const c = await growCanvas(h.svc, await createCanvas(h.svc))
      const state = structuredClone(c.state())
      expect(findTrunkCycle(state)).toBeNull()
      // 合成环：root→q1 已存在，补 q1→root 的 decompose 边（mutate 不可达——分歧判定拦截）
      state.edges.push({ id: 'e-synthetic-cycle', type: 'decompose', from: 'q1', to: state.root.nodeId })
      expect(findTrunkCycle(state)).toBe(state.root.nodeId)
      // 自环同样命中
      state.edges.pop()
      state.edges.push({ id: 'e-self-loop', type: 'decompose', from: 'q1', to: 'q1' })
      expect(findTrunkCycle(state)).toBe('q1')
    } finally {
      h.dispose()
    }
  })
})

describe('不变量 3：selected 至多一条；selected 变更产生方案选择事件并留对比理由', () => {
  it('正例：select 写入 selected 标记 + 对比理由 + OptionSelected 事件', async () => {
    const h = makeService()
    try {
      const c = await growCanvas(h.svc, await createCanvas(h.svc))
      const reply = await h.svc.mutate({ action: 'select', params: { canvasId: c.canvasId, questionId: c.q1, optionId: c.o1, reason: '演进性优先' } }, 'user', SID)
      expect(reply.ok).toBe(true)
      const o1 = c.state().nodes.find((n) => n.id === c.o1)
      expect(o1?.selected).toBe(true)
      expect(o1?.selectionReason).toBe('演进性优先')
      if (reply.ok) expect(reply.evType).toBe(ACTION_EVENT_MAP.select)
    } finally {
      h.dispose()
    }
  })

  it('逆例：已选定时再 select 另一候选（无 replace）→ selection_conflict', async () => {
    const h = makeService()
    try {
      const c = await growCanvas(h.svc, await createCanvas(h.svc))
      expect((await h.svc.mutate({ action: 'select', params: { canvasId: c.canvasId, questionId: c.q1, optionId: c.o1, reason: 'r' } }, 'user', SID)).ok).toBe(true)
      const reply = await h.svc.mutate({ action: 'select', params: { canvasId: c.canvasId, questionId: c.q1, optionId: c.o2, reason: 'r2' } }, 'user', SID)
      await expectRejected(reply, 'selection_conflict')
    } finally {
      h.dispose()
    }
  })

  it('正例：replace 换选 = 同一调用事务内迁出旧 selected 再置新', async () => {
    const h = makeService()
    try {
      const c = await growCanvas(h.svc, await createCanvas(h.svc))
      expect((await h.svc.mutate({ action: 'select', params: { canvasId: c.canvasId, questionId: c.q1, optionId: c.o1, reason: 'r1' } }, 'user', SID)).ok).toBe(true)
      const reply = await h.svc.mutate({ action: 'select', params: { canvasId: c.canvasId, questionId: c.q1, optionId: c.o2, replace: { fromOptionId: c.o1 }, reason: '改选 o2：成本更低' } }, 'user', SID)
      expect(reply.ok).toBe(true)
      const state = c.state()
      expect(state.nodes.find((n) => n.id === c.o1)?.selected).toBe(false)
      expect(state.nodes.find((n) => n.id === c.o2)?.selected).toBe(true)
    } finally {
      h.dispose()
    }
  })

  it('逆例：replace.fromOptionId 与当前 selected 不符 → invalid_params', async () => {
    const h = makeService()
    try {
      const c = await growCanvas(h.svc, await createCanvas(h.svc))
      expect((await h.svc.mutate({ action: 'select', params: { canvasId: c.canvasId, questionId: c.q1, optionId: c.o1, reason: 'r1' } }, 'user', SID)).ok).toBe(true)
      const reply = await h.svc.mutate({ action: 'select', params: { canvasId: c.canvasId, questionId: c.q1, optionId: c.o2, replace: { fromOptionId: c.o2 }, reason: 'r' } }, 'user', SID)
      await expectRejected(reply, 'invalid_params')
    } finally {
      h.dispose()
    }
  })

  it('逆例：option 与 question 无 resolve 边相连 → invalid_params', async () => {
    const h = makeService()
    try {
      const c = await createCanvas(h.svc)
      const reply = await h.svc.mutate({ action: 'select', params: { canvasId: c.canvasId, questionId: c.rootId, optionId: 'ghost', reason: 'r' } }, 'user', SID)
      await expectRejected(reply, 'node_not_found')
    } finally {
      h.dispose()
    }
  })
})

describe('不变量 3 转移侧：否决 / 搁置同步清除 selected（放弃该候选）', () => {
  it('否决当前选定方案 → selected 清除、该问题不再按 resolve 路径判就绪、导出不显「已选定」；重启重建后清除效果保持（直写 ≡ 重放）', async () => {
    const h = makeService()
    try {
      const c = await growCanvas(h.svc, await createCanvas(h.svc))
      expect((await h.svc.mutate({ action: 'select', params: { canvasId: c.canvasId, questionId: c.q1, optionId: c.o1, reason: '演进性优先' } }, 'user', SID)).ok).toBe(true)
      expect(c.state().nodes.find((n) => n.id === c.o1)?.selected).toBe(true)
      // 否决链（draft → under-review → rejected，与不变量 4 用例同款合法转移）
      expect((await h.svc.mutate({ action: 'transition', params: { canvasId: c.canvasId, nodeId: c.o1, to: 'under-review', reason: '提案' } }, 'agent', SID)).ok).toBe(true)
      expect((await h.svc.mutate({ action: 'transition', params: { canvasId: c.canvasId, nodeId: c.o1, to: 'rejected', rejection: { reason: '成本超预算' }, reason: '用户否决当前选定' } }, 'user', SID)).ok).toBe(true)
      const state = c.state()
      const o1 = state.nodes.find((n) => n.id === c.o1)
      expect(o1?.selected).toBe(false)
      expect(o1?.selectionReason).toBeUndefined()
      // 就绪递归：q1 的选定已清除且无分解子问题 → 悬空不就绪（收敛门禁②拦截，不得以
      // 被否决方案继续按 resolve 路径判就绪）
      expect(isQuestionReady(state, c.q1)).toBe(false)
      // 导出渲染：否决行保留否决语义（理由可读），不渲染「已选定」
      const doc = renderPlanningDoc(state, new Date().toISOString())
      expect(doc).not.toContain('已选定')
      expect(doc).toContain('成本超预算')
      // 重启重建：清除效果随事件流还原（重放执行同一 applyTransition 同清除）
      const reborn = new CanvasService({ dataDir: h.dir, generateId: (): string => 'u' })
      try {
        expect(reborn.readState(c.canvasId, SID).nodes.find((n) => n.id === c.o1)?.selected).toBe(false)
      } finally {
        reborn.dispose()
      }
    } finally {
      h.dispose()
    }
  })

  it('搁置当前选定方案 → selected 同步清除（否决 / 搁置同款转移侧语义）', async () => {
    const h = makeService()
    try {
      const c = await growCanvas(h.svc, await createCanvas(h.svc))
      expect((await h.svc.mutate({ action: 'select', params: { canvasId: c.canvasId, questionId: c.q1, optionId: c.o1, reason: 'r1' } }, 'user', SID)).ok).toBe(true)
      expect((await h.svc.mutate({ action: 'transition', params: { canvasId: c.canvasId, nodeId: c.o1, to: 'shelved', reason: '暂缓该方案' } }, 'user', SID)).ok).toBe(true)
      const o1 = c.state().nodes.find((n) => n.id === c.o1)
      expect(o1?.selected).toBe(false)
      expect(o1?.selectionReason).toBeUndefined()
    } finally {
      h.dispose()
    }
  })
})

describe('导出渲染 §3：方案选择段按 resolve 父问题去重', () => {
  it('一问题挂 ≥2 条 resolve 边（多候选比较）→ 导出仅一个「### 问题」段落，候选行各一条不重复', async () => {
    const h = makeService()
    try {
      // growCanvas 标准形态：q1 挂 o1 / o2 两条 resolve 边（方案比较核心场景）
      const c = await growCanvas(h.svc, await createCanvas(h.svc))
      const doc = renderPlanningDoc(c.state(), new Date().toISOString())
      // 段落唯一：同父问题只产出一个段标题（修复前逐 resolve 边整段重复输出 2 次）
      const sectionHeadings = doc.split('\n').filter((l) => l.startsWith('### 问题 '))
      expect(sectionHeadings).toHaveLength(1)
      expect(sectionHeadings[0]).toContain(c.q1)
      // 候选行各一条：两个候选各恰好渲染一行「未选定」（修复前每候选随段落重复出现 2 次）
      const candidateLines = doc.split('\n').filter((l) => l.startsWith('- 未选定 '))
      expect(candidateLines).toHaveLength(2)
      expect(doc).toContain('(o1)')
      expect(doc).toContain('(o2)')
    } finally {
      h.dispose()
    }
  })
})

describe('不变量 4：rejected 节点不可删除、不可从 rejected 直接转 passed', () => {
  it('逆例：rejected → passed 表外转移 → lifecycle_transition_illegal', async () => {
    const h = makeService()
    try {
      const c = await growCanvas(h.svc, await createCanvas(h.svc))
      expect((await h.svc.mutate({ action: 'transition', params: { canvasId: c.canvasId, nodeId: c.o2, to: 'under-review', reason: '提案' } }, 'agent', SID)).ok).toBe(true)
      expect((await h.svc.mutate({ action: 'transition', params: { canvasId: c.canvasId, nodeId: c.o2, to: 'rejected', rejection: { reason: '成本不可接受' }, reason: '审查否决' } }, 'user', SID)).ok).toBe(true)
      const reply = await h.svc.mutate({ action: 'transition', params: { canvasId: c.canvasId, nodeId: c.o2, to: 'passed', reason: '越级转 passed' } }, 'user', SID)
      await expectRejected(reply, 'lifecycle_transition_illegal')
    } finally {
      h.dispose()
    }
  })

  it('正例：rejected → draft 复活（留理由），否决记录灰显保留', async () => {
    const h = makeService()
    try {
      const c = await growCanvas(h.svc, await createCanvas(h.svc))
      expect((await h.svc.mutate({ action: 'transition', params: { canvasId: c.canvasId, nodeId: c.o2, to: 'under-review', reason: '提案' } }, 'agent', SID)).ok).toBe(true)
      expect((await h.svc.mutate({ action: 'transition', params: { canvasId: c.canvasId, nodeId: c.o2, to: 'rejected', rejection: { reason: '成本不可接受', reviveCondition: '成本下降 50%' }, reason: '审查否决' } }, 'user', SID)).ok).toBe(true)
      const revive = await h.svc.mutate({ action: 'transition', params: { canvasId: c.canvasId, nodeId: c.o2, to: 'draft', reason: '新证据：缓存方案使成本减半（用户裁决复活）' } }, 'user', SID)
      expect(revive.ok).toBe(true)
      const o2 = c.state().nodes.find((n) => n.id === c.o2)
      expect(o2?.lifecycle).toBe('draft')
      // 否决记录不可删除：复活后仍保留（防 agent 重复提出已否决项）
      expect(o2?.rejection?.reason).toBe('成本不可接受')
    } finally {
      h.dispose()
    }
  })

  it('构造性满足：「不可删除」由词表无删除动作保证（全部图变更经 16 action 词表）', () => {
    expect(CANVAS_ACTIONS.some((a) => a.includes('delete') || a.includes('remove'))).toBe(false)
  })
})

describe('不变量 5：fact 论据必须携带核实状态；未核实论据不得作为 passed 依据', () => {
  it('正例：已核实 fact 论据支撑 → passed 放行', async () => {
    const h = makeService()
    try {
      const c = await growCanvas(h.svc, await createCanvas(h.svc), { o1Dispatchable: true })
      expect((await h.svc.mutate({ action: 'patch', params: { canvasId: c.canvasId, nodeId: c.o1, criterias: ['覆盖率 ≥ 90%'], reason: '补判据' } }, 'user', SID)).ok).toBe(true)
      expect((await h.svc.mutate({
        action: 'grow',
        params: { canvasId: c.canvasId, batch: [{ id: 'arg1', type: 'argument', content: '基准测试显示内存占用减半', attachTo: c.o1, edge: 'argue', edgePolarity: 'support', materiality: 'fact', factVerified: true }], reason: '补支撑论据' },
      }, 'agent', SID)).ok).toBe(true)
      expect((await h.svc.mutate({ action: 'transition', params: { canvasId: c.canvasId, nodeId: c.o1, to: 'under-review', reason: '提案' } }, 'agent', SID)).ok).toBe(true)
      const reply = await h.svc.mutate({ action: 'transition', params: { canvasId: c.canvasId, nodeId: c.o1, to: 'passed', reason: '审查通过' } }, 'user', SID)
      expect(reply.ok).toBe(true)
    } finally {
      h.dispose()
    }
  })

  it('逆例：未核实 fact 论据支撑 → passed 拒绝（unverified_fact）', async () => {
    const h = makeService()
    try {
      const c = await growCanvas(h.svc, await createCanvas(h.svc), { o1Dispatchable: true })
      expect((await h.svc.mutate({ action: 'patch', params: { canvasId: c.canvasId, nodeId: c.o1, criterias: ['覆盖率 ≥ 90%'], reason: '补判据' } }, 'user', SID)).ok).toBe(true)
      expect((await h.svc.mutate({
        action: 'grow',
        params: { canvasId: c.canvasId, batch: [{ id: 'arg1', type: 'argument', content: '基准测试显示内存占用减半', attachTo: c.o1, edge: 'argue', edgePolarity: 'support', materiality: 'fact' }], reason: '补支撑论据（未核实）' },
      }, 'agent', SID)).ok).toBe(true)
      expect((await h.svc.mutate({ action: 'transition', params: { canvasId: c.canvasId, nodeId: c.o1, to: 'under-review', reason: '提案' } }, 'agent', SID)).ok).toBe(true)
      const reply = await h.svc.mutate({ action: 'transition', params: { canvasId: c.canvasId, nodeId: c.o1, to: 'passed', reason: '审查通过' } }, 'user', SID)
      await expectRejected(reply, 'unverified_fact')
      // 恢复动作可操作：补核实后重试 → 放行
      expect((await h.svc.mutate({ action: 'patch', params: { canvasId: c.canvasId, nodeId: 'arg1', factVerified: true, reason: '已复核基准数据' } }, 'agent', SID)).ok).toBe(true)
      expect((await h.svc.mutate({ action: 'transition', params: { canvasId: c.canvasId, nodeId: c.o1, to: 'passed', reason: '审查通过' } }, 'user', SID)).ok).toBe(true)
    } finally {
      h.dispose()
    }
  })

  it('词表外极性/素材性 fail-fast（invalid_params）且整批不落盘：「Support」形态进不了图，伪 support 未核实 fact 无旁路通道', async () => {
    const h = makeService()
    try {
      const c = await growCanvas(h.svc, await createCanvas(h.svc), { o1Dispatchable: true })
      // 'Support' 大小写漂移：修复前直接落盘 node.polarity='Support'，不匹配
      // argumentPolarity(...) === 'support' → unverified_fact 拦截面（下方逆例）对该节点失守；
      // 修复后 runtime 值域校验 fail-fast（契约守卫同口径，直调 service 通道兜底）。
      // as never = 故意注入契约类型词表外的值（测试运行时防线的必要形态）。
      const drifted = await h.svc.mutate({
        action: 'grow',
        params: { canvasId: c.canvasId, batch: [{ id: 'arg-bad', type: 'argument', content: '基准测试显示内存占用减半', attachTo: c.o1, edge: 'argue', edgePolarity: 'Support', materiality: 'fact' }], reason: '补支撑论据' } as never,
      }, 'agent', SID)
      await expectRejected(drifted, 'invalid_params')
      if (!drifted.ok) expect(drifted.error.message).toContain('support | object')
      // 素材性词表外值同口径拒绝
      const badMateriality = await h.svc.mutate({
        action: 'grow',
        params: { canvasId: c.canvasId, batch: [{ id: 'arg-mat', type: 'argument', content: 'x', attachTo: c.o1, edge: 'argue', edgePolarity: 'support', materiality: 'Fact' }], reason: '补论据' } as never,
      }, 'agent', SID)
      await expectRejected(badMateriality, 'invalid_params')
      if (!badMateriality.ok) expect(badMateriality.error.message).toContain('fact | claim')
      // 拒绝 = 无写入：伪极性 / 伪素材性节点均未落盘
      const state = c.state()
      expect(state.nodes.some((n) => n.id === 'arg-bad')).toBe(false)
      expect(state.nodes.some((n) => n.id === 'arg-mat')).toBe(false)
      // 拦截面完好对照：合法 'support' + 未核实 fact 仍被 unverified_fact 拦截
      expect((await h.svc.mutate({
        action: 'grow',
        params: { canvasId: c.canvasId, batch: [{ id: 'arg1', type: 'argument', content: '基准测试显示内存占用减半', attachTo: c.o1, edge: 'argue', edgePolarity: 'support', materiality: 'fact' }], reason: '补支撑论据（未核实）' },
      }, 'agent', SID)).ok).toBe(true)
      expect((await h.svc.mutate({ action: 'patch', params: { canvasId: c.canvasId, nodeId: c.o1, criterias: ['覆盖率 ≥ 90%'], reason: '补判据' } }, 'user', SID)).ok).toBe(true)
      expect((await h.svc.mutate({ action: 'transition', params: { canvasId: c.canvasId, nodeId: c.o1, to: 'under-review', reason: '提案' } }, 'agent', SID)).ok).toBe(true)
      await expectRejected(h.svc.mutate({ action: 'transition', params: { canvasId: c.canvasId, nodeId: c.o1, to: 'passed', reason: '审查通过' } }, 'user', SID), 'unverified_fact')
    } finally {
      h.dispose()
    }
  })

  it('构造性满足前半句：grow 创建的 fact 论据恒携带核实状态（缺省 false = 已携带「未核实」）', async () => {
    const h = makeService()
    try {
      const c = await createCanvas(h.svc)
      expect((await h.svc.mutate({
        action: 'grow',
        params: { canvasId: c.canvasId, batch: [{ id: 'a1', type: 'argument', content: 'x', attachTo: c.rootId, edge: 'argue', edgePolarity: 'object', materiality: 'fact' }], reason: 'r' },
      }, 'agent', SID)).ok).toBe(true)
      const a1 = h.svc.readState(c.canvasId, SID).nodes.find((n) => n.id === 'a1')
      expect(a1?.materiality).toBe('fact')
      expect(a1?.factVerified).toBe(false)
      // claim 论据不带核实状态字段要求
      expect((await h.svc.mutate({
        action: 'grow',
        params: { canvasId: c.canvasId, batch: [{ id: 'a2', type: 'argument', content: 'y', attachTo: c.rootId, edge: 'argue', edgePolarity: 'object' }], reason: 'r' },
      }, 'agent', SID)).ok).toBe(true)
      const a2 = h.svc.readState(c.canvasId, SID).nodes.find((n) => n.id === 'a2')
      expect(a2?.materiality).toBe('claim')
      expect(a2?.factVerified).toBeUndefined()
    } finally {
      h.dispose()
    }
  })
})

describe('论据极性纪律：rebut 边必带极性（与 argue 同口径——工具面 edgePolarity REQUIRED 承诺的 runtime 执行点）', () => {
  it('rebut 缺极性 → invalid_params 且整批不落盘；带极性重试 → 落库', async () => {
    const h = makeService()
    try {
      const c = await growCanvas(h.svc, await createCanvas(h.svc))
      // 被反驳目标：带极性的 argue 论据（argue 侧极性强制为既有口径）
      expect((await h.svc.mutate({ action: 'grow', params: { canvasId: c.canvasId, batch: [{ id: 'a1', type: 'argument', content: '目标论据', attachTo: c.o1, edge: 'argue', edgePolarity: 'support' }], reason: '落支撑论据' } }, 'agent', SID)).ok).toBe(true)
      // rebut 缺极性：拒绝（工具描述「REQUIRED when edge is argue/rebut」的 runtime 兑现）
      const rejected = await h.svc.mutate({ action: 'grow', params: { canvasId: c.canvasId, batch: [{ id: 'a2', type: 'argument', content: '反驳论据', attachTo: 'a1', edge: 'rebut' }], reason: '反驳目标论据' } }, 'agent', SID)
      await expectRejected(rejected, 'invalid_params')
      expect(c.state().nodes.some((n) => n.id === 'a2')).toBe(false)
      // 带极性重试：落库
      expect((await h.svc.mutate({ action: 'grow', params: { canvasId: c.canvasId, batch: [{ id: 'a2', type: 'argument', content: '反驳论据', attachTo: 'a1', edge: 'rebut', edgePolarity: 'object' }], reason: '反驳目标论据' } }, 'agent', SID)).ok).toBe(true)
      expect(c.state().nodes.some((n) => n.id === 'a2')).toBe(true)
    } finally {
      h.dispose()
    }
  })
})

describe('不变量 6：constrain 边目标必须是画布内存在的节点（MVP 构造性满足）', () => {
  it('构造性满足：constrain / reference 不在 MVP 边词表，契约守卫直接拒绝', async () => {
    const { isCanvasMarkerRequest } = await import('@zhushanwen/extension-protocol')
    const bad = {
      action: 'grow',
      params: {
        canvasId: 'c',
        batch: [{ id: 'x', type: 'constraint', content: 'c', attachTo: 'r', edge: 'decompose' }],
        reason: 'r',
      },
    }
    // 约束节点类型可入图（四类节点含 constraint），但 constrain 边类型不在词表——
    // 不变量 6 的「边」语义在 MVP 无构造通道，目标存在性校验随第二版边类型引入。
    expect(isCanvasMarkerRequest({ ...bad, params: { ...bad.params, batch: [{ id: 'x', type: 'question', content: 'c', attachTo: 'r', edge: 'constrain' }] } })).toBe(false)
    expect(isCanvasMarkerRequest({ ...bad, params: { ...bad.params, batch: [{ id: 'x', type: 'question', content: 'c', attachTo: 'r', edge: 'reference' }] } })).toBe(false)
  })
})

describe('不变量 7：执行叶子 passed 前判据必填；dispatched 前必须 passed', () => {
  it('逆例：无判据执行叶子 → passed 拒绝', async () => {
    const h = makeService()
    try {
      const c = await growCanvas(h.svc, await createCanvas(h.svc), { o1Dispatchable: true })
      expect((await h.svc.mutate({ action: 'transition', params: { canvasId: c.canvasId, nodeId: c.o1, to: 'under-review', reason: '提案' } }, 'agent', SID)).ok).toBe(true)
      const reply = await h.svc.mutate({ action: 'transition', params: { canvasId: c.canvasId, nodeId: c.o1, to: 'passed', reason: '跳过判据' } }, 'user', SID)
      await expectRejected(reply, 'lifecycle_transition_illegal')
    } finally {
      h.dispose()
    }
  })

  it('逆例：未 passed → dispatch 拒绝（dispatch_blocked）', async () => {
    const h = makeService()
    try {
      const c = await growCanvas(h.svc, await createCanvas(h.svc), { o1Dispatchable: true })
      const reply = await h.svc.mutate({ action: 'dispatch', params: { canvasId: c.canvasId, nodeId: c.o1, pointer: 'docs/req-card.md' } }, 'user', SID)
      await expectRejected(reply, 'dispatch_blocked')
    } finally {
      h.dispose()
    }
  })

  it('正例：passed + 判据 → dispatch 成功且下游指针可见（用户可见断言：readState 的 dispatch.pointer）', async () => {
    const h = makeService()
    try {
      const c = await growCanvas(h.svc, await createCanvas(h.svc), { o1Dispatchable: true })
      expect((await h.svc.mutate({ action: 'patch', params: { canvasId: c.canvasId, nodeId: c.o1, criterias: ['覆盖率 ≥ 90%'], reason: '补判据' } }, 'user', SID)).ok).toBe(true)
      expect((await h.svc.mutate({ action: 'transition', params: { canvasId: c.canvasId, nodeId: c.o1, to: 'under-review', reason: '提案' } }, 'agent', SID)).ok).toBe(true)
      expect((await h.svc.mutate({ action: 'transition', params: { canvasId: c.canvasId, nodeId: c.o1, to: 'passed', reason: '审查通过' } }, 'user', SID)).ok).toBe(true)
      const reply = await h.svc.mutate({ action: 'dispatch', params: { canvasId: c.canvasId, nodeId: c.o1, pointer: 'sessions/design-leaf-o1' } }, 'user', SID)
      expect(reply.ok).toBe(true)
      const leaf = c.state().nodes.find((n) => n.id === c.o1)
      expect(leaf?.dispatch?.pointer).toBe('sessions/design-leaf-o1')
    } finally {
      h.dispose()
    }
  })

  it('逆例：dispatch 非 dispatchable 的 option → dispatch_blocked', async () => {
    const h = makeService()
    try {
      const c = await growCanvas(h.svc, await createCanvas(h.svc))
      const reply = await h.svc.mutate({ action: 'dispatch', params: { canvasId: c.canvasId, nodeId: c.o2, pointer: 'x' } }, 'user', SID)
      await expectRejected(reply, 'dispatch_blocked')
    } finally {
      h.dispose()
    }
  })

  it('逆例：pointer 空串（含纯空白）→ invalid_params 且 node.dispatch 不落（不变量 7：下游产物指针必填）', async () => {
    const h = makeService()
    try {
      const c = await growCanvas(h.svc, await createCanvas(h.svc), { o1Dispatchable: true })
      expect((await h.svc.mutate({ action: 'patch', params: { canvasId: c.canvasId, nodeId: c.o1, criterias: ['覆盖率 ≥ 90%'], reason: '补判据' } }, 'user', SID)).ok).toBe(true)
      expect((await h.svc.mutate({ action: 'transition', params: { canvasId: c.canvasId, nodeId: c.o1, to: 'under-review', reason: '提案' } }, 'agent', SID)).ok).toBe(true)
      expect((await h.svc.mutate({ action: 'transition', params: { canvasId: c.canvasId, nodeId: c.o1, to: 'passed', reason: '审查通过' } }, 'user', SID)).ok).toBe(true)
      const reply = await h.svc.mutate({ action: 'dispatch', params: { canvasId: c.canvasId, nodeId: c.o1, pointer: '   ' } }, 'user', SID)
      await expectRejected(reply, 'invalid_params')
      if (!reply.ok) expect(reply.error.message).toContain('指针')
      // 拒绝 = 无写入：passed 执行叶子上不得留下空指针 dispatch
      expect(c.state().nodes.find((n) => n.id === c.o1)?.dispatch).toBeUndefined()
    } finally {
      h.dispose()
    }
  })
})

describe('不变量 8：评论初始待响应；留痕前不得转已响应（响应义务）', () => {
  it('正例：comment（user）→ pending；comment-respond（agent, adopted）→ responded + 留痕可见', async () => {
    const h = makeService()
    try {
      const c = await growCanvas(h.svc, await createCanvas(h.svc))
      const added = await h.svc.mutate({ action: 'comment', params: { canvasId: c.canvasId, anchorId: c.q1, text: '独立窗口会被挤占吗' } }, 'user', SID)
      expect(added.ok).toBe(true)
      const pending = c.state().comments[0]
      expect(pending?.status).toBe('pending')
      if (!added.ok) return
      const commentId = (c.state().comments[0] as { id: string }).id
      expect(commentId).toBeTruthy()
      const respond = await h.svc.mutate({ action: 'comment-respond', params: { canvasId: c.canvasId, commentId, disposition: 'adopted', note: '采纳：补独立窗口候选 o3 并留对比' } }, 'agent', SID)
      expect(respond.ok).toBe(true)
      const responded = c.state().comments[0]
      expect(responded?.status).toBe('responded')
      expect(responded?.response?.disposition).toBe('adopted')
      expect(responded?.response?.note).toContain('采纳')
    } finally {
      h.dispose()
    }
  })

  it('逆例：重复响应已响应评论 → 拒绝', async () => {
    const h = makeService()
    try {
      const c = await createCanvas(h.svc)
      expect((await h.svc.mutate({ action: 'comment', params: { canvasId: c.canvasId, anchorId: c.rootId, text: 'q' } }, 'user', SID)).ok).toBe(true)
      const commentId = c.state().comments[0]!.id
      expect((await h.svc.mutate({ action: 'comment-respond', params: { canvasId: c.canvasId, commentId, disposition: 'rebutted', note: '反驳理由：范围排除已含此项' } }, 'agent', SID)).ok).toBe(true)
      const reply = await h.svc.mutate({ action: 'comment-respond', params: { canvasId: c.canvasId, commentId, disposition: 'adopted', note: '再次响应' } }, 'agent', SID)
      await expectRejected(reply, 'invalid_params')
    } finally {
      h.dispose()
    }
  })

  it('构造性满足：转已响应的唯一通道 comment-respond 强制 note 留痕（空 note 拒绝）', async () => {
    const h = makeService()
    try {
      const c = await createCanvas(h.svc)
      expect((await h.svc.mutate({ action: 'comment', params: { canvasId: c.canvasId, anchorId: c.rootId, text: 'q' } }, 'user', SID)).ok).toBe(true)
      const commentId = c.state().comments[0]!.id
      const reply = await h.svc.mutate({ action: 'comment-respond', params: { canvasId: c.canvasId, commentId, disposition: 'adopted', note: '   ' } }, 'agent', SID)
      await expectRejected(reply, 'invalid_params')
      expect(c.state().comments[0]?.status).toBe('pending')
    } finally {
      h.dispose()
    }
  })
})

describe('不变量 9（D9 传播）：用户改动后该节点到根路径进待重审集合', () => {
  it('正例：user patch → 上溯路径进 dirtyPaths（q1 → root）', async () => {
    const h = makeService()
    try {
      const c = await growCanvas(h.svc, await createCanvas(h.svc))
      const reply = await h.svc.mutate({ action: 'patch', params: { canvasId: c.canvasId, nodeId: c.q1, content: '引擎抽象层怎么设计（修订）', reason: '用户改述' } }, 'user', SID)
      expect(reply.ok).toBe(true)
      const dirty = c.state().dirtyPaths
      expect(dirty).toContain(c.q1)
      expect(dirty).toContain(c.rootId)
    } finally {
      h.dispose()
    }
  })

  it('逆例：agent patch 不触发待重审（D9 语义 = 用户改动；agent 修复走处置表）', async () => {
    const h = makeService()
    try {
      const c = await growCanvas(h.svc, await createCanvas(h.svc))
      const reply = await h.svc.mutate({ action: 'patch', params: { canvasId: c.canvasId, nodeId: c.q1, content: 'x', reason: 'agent 修复' } }, 'agent', SID)
      expect(reply.ok).toBe(true)
      expect(c.state().dirtyPaths).not.toContain(c.q1)
    } finally {
      h.dispose()
    }
  })

  it('正例：换选（select replace）→ 上溯路径 + 旧选中方案整个子树进待重审', async () => {
    const h = makeService()
    try {
      const c = await growCanvas(h.svc, await createCanvas(h.svc))
      // 给 o1 长子问题 q3（o1 子树），选定 o1 后换选 o2
      expect((await h.svc.mutate({
        action: 'grow',
        params: { canvasId: c.canvasId, batch: [{ id: 'q3', type: 'question', content: 'o1 下的执行子问题', attachTo: c.o1, edge: 'decompose' }], reason: '生长 o1 子树' },
      }, 'agent', SID)).ok).toBe(true)
      expect((await h.svc.mutate({ action: 'select', params: { canvasId: c.canvasId, questionId: c.q1, optionId: c.o1, reason: 'r1' } }, 'user', SID)).ok).toBe(true)
      // 上一条 select 已 dirty；发起审查消费（清空）后再换选，隔离本轮断言
      expect((await h.svc.mutate({ action: 'review-request', params: { canvasId: c.canvasId } }, 'agent', SID)).ok).toBe(true)
      expect(c.state().dirtyPaths).toHaveLength(0)
      const reply = await h.svc.mutate({ action: 'select', params: { canvasId: c.canvasId, questionId: c.q1, optionId: c.o2, replace: { fromOptionId: c.o1 }, reason: '换选 o2' } }, 'user', SID)
      expect(reply.ok).toBe(true)
      const dirty = c.state().dirtyPaths
      const expected = new Set([...pathToRoot(c.state(), c.q1), ...subtreeOf(c.state(), c.o1)])
      for (const id of expected) expect(dirty).toContain(id)
      expect(dirty).toContain(c.o1)
      expect(dirty).toContain('q3')
    } finally {
      h.dispose()
    }
  })

  it('正例：user comment（锚节点 / 锚边）→ 锚定目标上溯路径进待重审', async () => {
    const h = makeService()
    try {
      const c = await growCanvas(h.svc, await createCanvas(h.svc))
      expect((await h.svc.mutate({ action: 'comment', params: { canvasId: c.canvasId, anchorId: c.q1, text: '这里 MECE 吗' } }, 'user', SID)).ok).toBe(true)
      expect(c.state().dirtyPaths).toContain(c.q1)
      // 锚边：decompose 边 id = e-<子节点id>（边 id 确定性派生自子节点）
      expect((await h.svc.mutate({ action: 'review-request', params: { canvasId: c.canvasId } }, 'agent', SID)).ok).toBe(true)
      expect((await h.svc.mutate({ action: 'comment', params: { canvasId: c.canvasId, anchorId: `e-${c.q1}`, text: '这条分解边存疑' } }, 'user', SID)).ok).toBe(true)
      expect(c.state().dirtyPaths).toContain(c.q1)
    } finally {
      h.dispose()
    }
  })
})

describe('不变量 10：收敛终态前置 = 待重审空 + must-fix 清零 + 执行叶子全 passed（三门禁）', () => {
  it('逆例群：各门禁缺口逐一 not_converged（含动态计数的恢复提示）', async () => {
    const h = makeService()
    try {
      const c = await growCanvas(h.svc, await createCanvas(h.svc), { o1Dispatchable: true })
      // 缺口：无选定方案（就绪递归不成立）+ 无判据 + 叶子未 passed
      const r1 = await h.svc.mutate({ action: 'converge-check', params: { canvasId: c.canvasId } }, 'user', SID)
      await expectRejected(r1, 'not_converged')
      if (r1.ok) return
      expect(r1.error.message).toContain('就绪递归未成立')
      // 补齐选定 + 判据 + passed + 消费 dirty，但留下未处置 must-fix
      expect((await h.svc.mutate({ action: 'select', params: { canvasId: c.canvasId, questionId: c.q1, optionId: c.o1, reason: 'r' } }, 'user', SID)).ok).toBe(true)
      expect((await h.svc.mutate({ action: 'patch', params: { canvasId: c.canvasId, nodeId: c.o1, criterias: ['c1'], reason: '判据' } }, 'user', SID)).ok).toBe(true)
      expect((await h.svc.mutate({ action: 'transition', params: { canvasId: c.canvasId, nodeId: c.o1, to: 'under-review', reason: '提案' } }, 'agent', SID)).ok).toBe(true)
      expect((await h.svc.mutate({ action: 'transition', params: { canvasId: c.canvasId, nodeId: c.o1, to: 'passed', reason: '过审' } }, 'user', SID)).ok).toBe(true)
      expect((await h.svc.mutate({ action: 'review-request', params: { canvasId: c.canvasId } }, 'agent', SID)).ok).toBe(true)
      expect((await h.svc.mutate({
        action: 'review-append',
        params: { canvasId: c.canvasId, round: 1, entries: [{ id: 'mf1', round: 1, dimension: 'completeness', severity: 'must-fix', targetId: c.q1, note: '缺一条分解分支' }] },
      }, 'review', SID)).ok).toBe(true)
      const r2 = await h.svc.mutate({ action: 'converge-check', params: { canvasId: c.canvasId } }, 'user', SID)
      await expectRejected(r2, 'not_converged')
      if (!r2.ok) expect(r2.error.message).toContain('1 条 must-fix 未处置')
    } finally {
      h.dispose()
    }
  })

  it('逆例：无执行叶子（activeLeaves 空集断言）→ not_converged', async () => {
    const h = makeService()
    try {
      const c = await growCanvas(h.svc, await createCanvas(h.svc))
      // o1 未标 dispatchable：即使 select + passed，也没有执行叶子
      expect((await h.svc.mutate({ action: 'select', params: { canvasId: c.canvasId, questionId: c.q1, optionId: c.o1, reason: 'r' } }, 'user', SID)).ok).toBe(true)
      expect((await h.svc.mutate({ action: 'transition', params: { canvasId: c.canvasId, nodeId: c.o1, to: 'under-review', reason: '提案' } }, 'agent', SID)).ok).toBe(true)
      expect((await h.svc.mutate({ action: 'transition', params: { canvasId: c.canvasId, nodeId: c.o1, to: 'passed', reason: '过审' } }, 'user', SID)).ok).toBe(true)
      expect((await h.svc.mutate({ action: 'review-request', params: { canvasId: c.canvasId } }, 'agent', SID)).ok).toBe(true)
      const reply = await h.svc.mutate({ action: 'converge-check', params: { canvasId: c.canvasId } }, 'user', SID)
      await expectRejected(reply, 'not_converged')
      if (!reply.ok) expect(reply.error.message).toContain('没有执行叶子')
    } finally {
      h.dispose()
    }
  })

  it('正例：三门禁全绿 → converged 终态 + 根判据确认（用户可见断言：converged/confirmed 可读）', async () => {
    const h = makeService()
    try {
      const c = await growCanvas(h.svc, await createCanvas(h.svc), { o1Dispatchable: true })
      expect((await h.svc.mutate({ action: 'select', params: { canvasId: c.canvasId, questionId: c.q1, optionId: c.o1, reason: 'r' } }, 'user', SID)).ok).toBe(true)
      expect((await h.svc.mutate({ action: 'patch', params: { canvasId: c.canvasId, nodeId: c.o1, criterias: ['c1'], reason: '判据' } }, 'user', SID)).ok).toBe(true)
      expect((await h.svc.mutate({ action: 'transition', params: { canvasId: c.canvasId, nodeId: c.o1, to: 'under-review', reason: '提案' } }, 'agent', SID)).ok).toBe(true)
      expect((await h.svc.mutate({ action: 'transition', params: { canvasId: c.canvasId, nodeId: c.o1, to: 'passed', reason: '过审' } }, 'user', SID)).ok).toBe(true)
      expect((await h.svc.mutate({ action: 'review-request', params: { canvasId: c.canvasId } }, 'agent', SID)).ok).toBe(true)
      expect(convergenceBlockers(c.state())).toHaveLength(0)
      const reply = await h.svc.mutate({ action: 'converge-check', params: { canvasId: c.canvasId } }, 'user', SID)
      expect(reply.ok).toBe(true)
      const state = c.state()
      expect(state.converged).toBe(true)
      expect(state.root.confirmed).toBe(true)
      expect(state.review?.status).toBe('converged')
    } finally {
      h.dispose()
    }
  })

  it('export 前置含收敛确认：三门禁全绿但未经 converge-check → not_converged（agent 代执行通道同口径）；确认后导出放行', async () => {
    const h = makeExportService()
    try {
      const c = await buildAllGreenCanvas(h.svc, await createCanvas(h.svc))
      expect(convergenceBlockers(c.state())).toHaveLength(0)
      // 未经收敛确认：agent 通道导出同样拒绝——GUI 门禁①（root.confirmed）与 runtime 同一前置
      const beforeConfirm = await h.svc.mutate({ action: 'export', params: { canvasId: c.canvasId, target: { target: 'planning-doc' } } }, 'agent', SID)
      await expectRejected(beforeConfirm, 'not_converged')
      if (!beforeConfirm.ok) expect(beforeConfirm.error.message).toContain('收敛确认')
      // 收敛确认后导出放行
      expect((await h.svc.mutate({ action: 'converge-check', params: { canvasId: c.canvasId } }, 'user', SID)).ok).toBe(true)
      const afterConfirm = await h.svc.mutate({ action: 'export', params: { canvasId: c.canvasId, target: { target: 'planning-doc' } } }, 'agent', SID)
      expect(afterConfirm.ok).toBe(true)
    } finally {
      h.dispose()
    }
  })

  it('辅助断言：isRootReady / dispatchableLeaves 与 blockers 清单的派生一致', async () => {
    const h = makeService()
    try {
      const c = await growCanvas(h.svc, await createCanvas(h.svc), { o1Dispatchable: true })
      expect(isRootReady(c.state())).toBe(false)
      expect(dispatchableLeaves(c.state())).toHaveLength(1)
      expect(convergenceBlockers(c.state()).length).toBeGreaterThan(0)
    } finally {
      h.dispose()
    }
  })
})

describe('不变量 11：唯一入口（图元素增删改 / 状态转移 / 评价 / 派发均经 mutate）', () => {
  it('API 面快照：写入口唯一（mutate），其余公开方法 = 查询 / 绑定 / 生命周期；内部方法 = 落盘与重建编排', () => {
    const methods = Object.getOwnPropertyNames(CanvasService.prototype).sort()
    // 快照即守卫：新增公开方法（尤其第二个写入口）或内部方法时此处红，强制审视唯一入口纪律。
    expect(methods).toEqual([
      'assertCanvasIdFormat',
      'assertOwnership',
      'broadcast',
      'canvasDir',
      'constructor',
      'dispose',
      'eventsPath',
      'generateCanvasId',
      'getBoundSessions',
      'listCanvases',
      'loadAll',
      'loadCanvas',
      'mutate',
      'mutateCreate',
      'mutateTransform',
      'persistEvents',
      'readState',
      'releaseMutateChain',
      'replayEvent',
      'snapshotPath',
      'unbindSession',
      'withOwner',
      'writeSnapshot',
    ].sort())
  })

  it('聚合 2 不变量 1：review-append 引用不存在的图元素 id → entry_ref_missing', async () => {
    const h = makeService()
    try {
      const c = await createCanvas(h.svc)
      const reply = await h.svc.mutate({
        action: 'review-append',
        params: { canvasId: c.canvasId, round: 1, entries: [{ id: 'e1', round: 1, dimension: 'support', severity: 'suggestion', targetId: 'ghost-node', note: 'x' }] },
      }, 'review', SID)
      await expectRejected(reply, 'entry_ref_missing')
    } finally {
      h.dispose()
    }
  })

  it('聚合 2 first-writer-wins：已处置条目再 resolve → already_resolved 且错误含处置归属', async () => {
    const h = makeService()
    try {
      const c = await createCanvas(h.svc)
      expect((await h.svc.mutate({
        action: 'review-append',
        params: { canvasId: c.canvasId, round: 1, entries: [{ id: 'e1', round: 1, dimension: 'depth', severity: 'must-fix', targetId: c.rootId, note: '根分支过浅' }] },
      }, 'review', SID)).ok).toBe(true)
      expect((await h.svc.mutate({ action: 'review-resolve', params: { canvasId: c.canvasId, entryId: 'e1', disposition: 'deferred', note: '登记后做' } }, 'agent', SID)).ok).toBe(true)
      const reply = await h.svc.mutate({ action: 'review-resolve', params: { canvasId: c.canvasId, entryId: 'e1', disposition: 'accepted', note: '改判尝试' } }, 'user', SID)
      await expectRejected(reply, 'already_resolved')
      if (!reply.ok) expect(reply.error.message).toContain('agent')
      // 处置归属可读（GUI 呈现处置归属的契约数据）
      const entry = c.state().review?.entries.find((e) => e.id === 'e1')
      expect(entry?.resolution?.by).toBe('agent')
      expect(entry?.resolution?.disposition).toBe('deferred')
    } finally {
      h.dispose()
    }
  })
})

describe('canvasId 格式守卫（落盘寻址边界：生成形态即契约，`../` 等越界形态不入文件路径）', () => {
  it('越界 / 畸形形态全入口 invalid_params 拒绝，且不在 canvases 根产生任何目录', async () => {
    const h = makeService()
    try {
      const evilIds = ['cvs-../../escape', 'cvs-/abs', 'cvs-', '../cvs-x', 'cvs-a/b', 'cvs-a..b']
      for (const id of evilIds) {
        // 查询入口（throw 形态）
        expectThrown(() => h.svc.readState(id, SID), 'invalid_params')
        // mutate 入口（reply 失败腿形态——领域拒绝不抛）
        await expectRejected(h.svc.mutate({ action: 'patch', params: { canvasId: id, nodeId: 'n1', content: 'x', reason: 'r' } }, 'user', SID), 'invalid_params')
      }
      // 零文件系统泄漏：守卫先于一切落盘寻址
      expect(readdirSync(h.dir)).toEqual([])
    } finally {
      h.dispose()
    }
  })

  it('合法形态不误拦：格式合法但不存在的 id → canvas_not_found（守卫只拦格式）', () => {
    const h = makeService()
    try {
      expectThrown(() => h.svc.readState('cvs-doesnotexist', SID), 'canvas_not_found')
    } finally {
      h.dispose()
    }
  })
})

// ════════════════ 来源: canvas-mutate-matrix.test.ts ════════════════

describe('canvas-mutate-matrix', () => {
  const ALL_ACTIONS = Object.keys(CANVAS_ACTOR_MATRIX) as CanvasAction[]
  const ALL_ACTORS: readonly CanvasActor[] = ['user', 'agent', 'review']
  /** 矩阵 true 格的合法执行通道（read / list 走查询方法，不在 mutate 词表执行）。 */
  const HAPPY_PATH_ACTIONS = Object.keys(ACTION_EVENT_MAP) as (keyof typeof ACTION_EVENT_MAP)[]

  function eventsFilePath(dir: string, canvasId: string): string {
    return join(getSessionCanvasesDir(SID, dir), canvasId, 'events.jsonl')
  }

  function readEvents(dir: string, canvasId: string): Array<{ seq: number; eventId: string; type: string; action: string; actor: string }> {
    const file = eventsFilePath(dir, canvasId)
    if (!existsSync(file)) return []
    return readFileSync(file, 'utf-8').split('\n').filter((l) => l.trim() !== '').map((l) => JSON.parse(l) as { seq: number; eventId: string; type: string; action: string; actor: string })
  }

  describe('actor 权限矩阵执行（48 格全扫描）', () => {
    it('false 格：服务入口 fail-fast actor_not_allowed（矩阵校验先于寻址与领域应用）', async () => {
      const h: ServiceHandle = makeService()
      try {
        for (const action of ALL_ACTIONS) {
          for (const actor of ALL_ACTORS) {
            if (CANVAS_ACTOR_MATRIX[action][actor]) continue
            const request = action === 'create'
              ? { action: 'create' as const, params: { statement: 'x', criterias: ['c'], scopeExclusions: [] } }
              : { action: action as Exclude<CanvasAction, 'create'>, params: { canvasId: 'nonexistent' } as never }
            const reply = await h.svc.mutate(request, actor, SID)
            expect(reply.ok, `${action}×${actor} 应为 false 格`).toBe(false)
            if (!reply.ok) {
              expect(reply.error.code, `${action}×${actor} 应报 actor_not_allowed`).toBe('actor_not_allowed')
              expect(reply.error.recover.length).toBeGreaterThan(0)
            }
          }
        }
      } finally {
        h.dispose()
      }
    })

    it('true 格：合法场景执行成功（每格独立画布，read/list 走查询方法无 actor 门禁）', async () => {
      for (const action of ALL_ACTIONS) {
        for (const actor of ALL_ACTORS) {
          if (!CANVAS_ACTOR_MATRIX[action][actor]) continue
          if (action === 'read' || action === 'list') {
            // 查询类：对全部 actor 开放 = 查询方法不设 actor 参数 / 无矩阵门禁；经 mutate 传入则
            // 被指向查询方法（invalid_params），不走矩阵拒绝。
            const h = makeService()
            try {
              const base = await createCanvas(h.svc)
              const mutated = await h.svc.mutate({ action, params: { canvasId: base.canvasId } as never }, actor, SID)
              expect(mutated.ok, `${action} 经 mutate 应被引导到查询通道`).toBe(false)
              if (!mutated.ok) expect(mutated.error.code).toBe('invalid_params')
              expect(h.svc.readState(base.canvasId, SID).canvasId).toBe(base.canvasId)
              expect(h.svc.listCanvases(SID).canvases.length).toBeGreaterThan(0)
            } finally {
              h.dispose()
            }
            continue
          }
          const h = makeExportService()
          try {
            const result = await runActionHappyPath(h.svc, action as Parameters<typeof runActionHappyPath>[1], actor)
            expect(result.ok, `${action}×${actor} true 格应执行成功`).toBe(true)
          } finally {
            h.dispose()
          }
        }
      }
    })
  })

  describe('原子事务（批量 grow）', () => {
    it('批内任一条校验失败 = 整批拒绝：合法条目不得落盘、事件不得追加', async () => {
      const h = makeService()
      try {
        const c = await createCanvas(h.svc)
        const eventsBefore = readEvents(h.dir, c.canvasId).length
        const nodesBefore = c.state().nodes.length
        const reply = await h.svc.mutate({
          action: 'grow',
          params: {
            canvasId: c.canvasId,
            batch: [
              { id: 'ok-node', type: 'question', content: '合法条目', attachTo: c.rootId, edge: 'decompose' },
              { id: 'bad-node', type: 'question', content: '挂到不存在的父节点', attachTo: 'ghost', edge: 'decompose' },
            ],
            reason: '原子事务断言',
          },
        }, 'agent', SID)
        expect(reply.ok).toBe(false)
        if (!reply.ok) expect(reply.error.code).toBe('node_not_found')
        const state = h.svc.readState(c.canvasId, SID)
        expect(state.nodes.find((n) => n.id === 'ok-node')).toBeUndefined()
        expect(state.nodes).toHaveLength(nodesBefore)
        expect(readEvents(h.dir, c.canvasId)).toHaveLength(eventsBefore)
      } finally {
        h.dispose()
      }
    })
  })

  describe('幂等 upsert（崩溃窗口重试安全）', () => {
    it('同 id grow 重放：节点 / 边不重复，createdAt 保留首次值，状态与单次写入全等', async () => {
      const h = makeService()
      try {
        const c = await createCanvas(h.svc)
        const item = { id: 'dup-1', type: 'option' as const, content: '候选 A', attachTo: c.rootId, edge: 'resolve' as const }
        const params = { canvasId: c.canvasId, batch: [item], reason: '首次写入' }
        expect((await h.svc.mutate({ action: 'grow', params }, 'agent', SID)).ok).toBe(true)
        const afterFirst = c.state()
        // 崩溃窗口重试：同 id 同内容再写一次
        expect((await h.svc.mutate({ action: 'grow', params }, 'agent', SID)).ok).toBe(true)
        const afterRetry = c.state()
        expect(afterRetry.nodes.filter((n) => n.id === 'dup-1')).toHaveLength(1)
        expect(afterRetry.edges.filter((e) => e.id === 'e-dup-1')).toHaveLength(1)
        expect(afterRetry.nodes.find((n) => n.id === 'dup-1')?.createdAt).toBe(afterFirst.nodes.find((n) => n.id === 'dup-1')?.createdAt)
        // 重试后领域内容与首次写入后全等（「无副作用」的强断言；updatedAt 是每次 mutate
        // 的合法时间戳推进，不在幂等语义内）
        const domainOf = (s: CanvasState): unknown => ({ root: s.root, nodes: s.nodes, edges: s.edges, comments: s.comments, dirtyPaths: s.dirtyPaths, review: s.review, converged: s.converged })
        expect(domainOf(afterRetry)).toEqual(domainOf(afterFirst))
      } finally {
        h.dispose()
      }
    })

    it('重试已被后续 mutate 修改过的节点：原样保留积累状态（selected / criterias / lifecycle 不丢失）', async () => {
      const h = makeService()
      try {
        const g = await growCanvas(h.svc, await createCanvas(h.svc), { o1Dispatchable: true })
        // 后续 mutate 在 o1 上积累状态：选定 + 判据 + 生命周期推进
        expect((await h.svc.mutate({ action: 'select', params: { canvasId: g.canvasId, questionId: g.q1, optionId: g.o1, reason: '长期演进性优先' } }, 'user', SID)).ok).toBe(true)
        expect((await h.svc.mutate({ action: 'patch', params: { canvasId: g.canvasId, nodeId: g.o1, criterias: ['抽象层单测覆盖率 ≥ 90%'], reason: '补判据' } }, 'user', SID)).ok).toBe(true)
        expect((await h.svc.mutate({ action: 'transition', params: { canvasId: g.canvasId, nodeId: g.o1, to: 'under-review', reason: '提案' } }, 'agent', SID)).ok).toBe(true)
        const before = g.state()
        // 崩溃窗口重试：同 id 同内容整批重放
        const retry = await h.svc.mutate({
          action: 'grow',
          params: {
            canvasId: g.canvasId,
            batch: [
              { id: 'q1', type: 'question', content: '引擎层抽象怎么设计', attachTo: g.rootId, edge: 'decompose' },
              { id: 'o1', type: 'option', content: '混合形态', attachTo: 'q1', edge: 'resolve', dispatchable: true },
              { id: 'o2', type: 'option', content: '单一形态', attachTo: 'q1', edge: 'resolve' },
            ],
            reason: '按 MECE 分解引擎层',
          },
        }, 'agent', SID)
        expect(retry.ok).toBe(true)
        const after = g.state()
        // 无重复节点 / 边
        expect(after.nodes.filter((n) => n.id === 'o1')).toHaveLength(1)
        expect(after.edges.filter((e) => e.id === 'e-o1')).toHaveLength(1)
        // 积累状态原样保留（旧实现以全新对象覆盖：selected / criterias / lifecycle 全部丢失）
        const o1 = after.nodes.find((n) => n.id === 'o1')
        expect(o1?.selected).toBe(true)
        expect(o1?.criterias).toEqual(['抽象层单测覆盖率 ≥ 90%'])
        expect(o1?.lifecycle).toBe('under-review')
        expect(o1?.selectionReason).toBe(before.nodes.find((n) => n.id === 'o1')?.selectionReason)
      } finally {
        h.dispose()
      }
    })

    it('重试声明分歧（同 id 不同内容）= fail-fast 拒绝：grow 是创建语义，修改已存在节点走 patch', async () => {
      const h = makeService()
      try {
        const g = await growCanvas(h.svc, await createCanvas(h.svc))
        const reply = await h.svc.mutate({
          action: 'grow',
          params: { canvasId: g.canvasId, batch: [{ id: 'q1', type: 'question', content: '改述后的子问题', attachTo: g.rootId, edge: 'decompose' }], reason: '重试' },
        }, 'agent', SID)
        await expectRejected(reply, 'invalid_params')
        if (!reply.ok) {
          expect(reply.error.message).toContain('q1')
          expect(reply.error.message).toContain('patch')
        }
        // 原节点不被改写（拒绝即无写入）
        expect(g.state().nodes.find((n) => n.id === 'q1')?.content).toBe('引擎层抽象怎么设计')
      } finally {
        h.dispose()
      }
    })

    it('review-append 同 id 重放：条目不重复且已登记的处置记录保留', async () => {
      const h = makeService()
      try {
        const c = await createCanvas(h.svc)
        const append = { canvasId: c.canvasId, round: 1, entries: [{ id: 'ent-1', round: 1, dimension: 'depth' as const, severity: 'must-fix' as const, targetId: c.rootId, note: '过浅' }] }
        expect((await h.svc.mutate({ action: 'review-append', params: append }, 'review', SID)).ok).toBe(true)
        expect((await h.svc.mutate({ action: 'review-resolve', params: { canvasId: c.canvasId, entryId: 'ent-1', disposition: 'accepted', note: '已补分支' } }, 'agent', SID)).ok).toBe(true)
        // 崩溃窗口重试 append：覆盖条目字段但保留 resolution（first-writer-wins 不被重试冲掉）
        expect((await h.svc.mutate({ action: 'review-append', params: append }, 'review', SID)).ok).toBe(true)
        const entries = c.state().review?.entries ?? []
        expect(entries.filter((e) => e.id === 'ent-1')).toHaveLength(1)
        expect(entries[0]?.resolution?.by).toBe('agent')
        // 重试后 resolve 仍被 already_resolved 拦截
        const again = await h.svc.mutate({ action: 'review-resolve', params: { canvasId: c.canvasId, entryId: 'ent-1', disposition: 'deferred', note: 'x' } }, 'user', SID)
        expect(again.ok).toBe(false)
        if (!again.ok) expect(again.error.code).toBe('already_resolved')
      } finally {
        h.dispose()
      }
    })
  })

  describe('reason 留痕纪律（契约「canvas_edit 族共享 reason 强制字段」的运行时落地）', () => {
    /**
     * 五个携带 reason 的 action（grow / patch / decide-direction / select / transition）各自的
     * 最小合法前置 + 空 reason 请求（actor 取权限矩阵合法格；空串与纯空白各覆盖）。
     * 返回 reply 与拒绝前的事件行数（断言「拒绝 = 无写入」）。
     */
    const emptyReasonCases: Array<{
      name: string
      run: (h: ServiceHandle) => Promise<{ reply: CanvasMutateReply; canvasId: string; eventsBefore: number }>
    }> = [
      {
        name: 'grow',
        run: async (h) => {
          const c = await createCanvas(h.svc)
          const eventsBefore = readEvents(h.dir, c.canvasId).length
          return {
            canvasId: c.canvasId,
            eventsBefore,
            reply: await h.svc.mutate({ action: 'grow', params: { canvasId: c.canvasId, batch: [{ id: 'g1', type: 'question', content: '子问题', attachTo: c.rootId, edge: 'decompose' }], reason: '' } }, 'agent', SID),
          }
        },
      },
      {
        name: 'patch',
        run: async (h) => {
          const c = await createCanvas(h.svc)
          const eventsBefore = readEvents(h.dir, c.canvasId).length
          return {
            canvasId: c.canvasId,
            eventsBefore,
            reply: await h.svc.mutate({ action: 'patch', params: { canvasId: c.canvasId, nodeId: c.rootId, content: '改述后的问题', reason: '   ' } }, 'user', SID),
          }
        },
      },
      {
        name: 'decide-direction',
        run: async (h) => {
          const c = await createCanvas(h.svc)
          const eventsBefore = readEvents(h.dir, c.canvasId).length
          return {
            canvasId: c.canvasId,
            eventsBefore,
            reply: await h.svc.mutate({ action: 'decide-direction', params: { canvasId: c.canvasId, direction: 'top-down', reason: '' } }, 'user', SID),
          }
        },
      },
      {
        name: 'select',
        run: async (h) => {
          const c = await growCanvas(h.svc, await createCanvas(h.svc))
          const eventsBefore = readEvents(h.dir, c.canvasId).length
          return {
            canvasId: c.canvasId,
            eventsBefore,
            reply: await h.svc.mutate({ action: 'select', params: { canvasId: c.canvasId, questionId: c.q1, optionId: c.o1, reason: '  ' } }, 'user', SID),
          }
        },
      },
      {
        name: 'transition',
        run: async (h) => {
          const c = await createCanvas(h.svc)
          const eventsBefore = readEvents(h.dir, c.canvasId).length
          return {
            canvasId: c.canvasId,
            eventsBefore,
            reply: await h.svc.mutate({ action: 'transition', params: { canvasId: c.canvasId, nodeId: c.rootId, to: 'under-review', reason: '' } }, 'user', SID),
          }
        },
      },
    ]

    it('空 reason（含纯空白）→ invalid_params 且不落任何写入（禁「已更新（内容）：」式残缺 summary 与空 why 留痕）', async () => {
      for (const { name, run } of emptyReasonCases) {
        const h = makeService()
        try {
          const { reply, canvasId, eventsBefore } = await run(h)
          expect(reply.ok, `${name} 空 reason 应被拒绝`).toBe(false)
          if (!reply.ok) {
            expect(reply.error.code, `${name} 应报 invalid_params`).toBe('invalid_params')
            expect(reply.error.message, `${name} 文案应说明留痕纪律`).toContain('留痕')
            expect(reply.error.recover.length, `${name} 恢复文案非空`).toBeGreaterThan(0)
          }
          // 拒绝 = 无写入：事件行数不变（draft 副本整体丢弃）
          expect(readEvents(h.dir, canvasId), `${name} 拒绝后不得追加事件`).toHaveLength(eventsBefore)
        } finally {
          h.dispose()
        }
      }
    })
  })

  describe('领域事件对账（ACTION_EVENT_MAP SSOT）', () => {
    it('每个 mutation action 成功执行至少产出一个事件，主事件类型 = ACTION_EVENT_MAP 映射', async () => {
      for (const action of HAPPY_PATH_ACTIONS) {
        const h = makeExportService()
        try {
          const actor: CanvasActor = CANVAS_ACTOR_MATRIX[action].user ? 'user' : (CANVAS_ACTOR_MATRIX[action].agent ? 'agent' : 'review')
          const result = await runActionHappyPath(h.svc, action, actor)
          const events = readEvents(h.dir, result.canvasId)
          const matched = events.filter((e) => e.type === ACTION_EVENT_MAP[action])
          expect(matched.length, `action「${action}」应产出主事件 ${ACTION_EVENT_MAP[action]}`).toBeGreaterThan(0)
          // who / when / what 留痕字段完备（events.jsonl = append-only 领域事件流）
          expect(matched[0]?.actor).toBeTruthy()
          expect(matched[0]?.eventId).toBe(String(matched[0]?.seq))
        } finally {
          h.dispose()
        }
      }
    })

    it('read / list 查询不产事件（append-only 日志体积不随读取次数增长）', async () => {
      const h = makeService()
      try {
        const c = await createCanvas(h.svc)
        const file = eventsFilePath(h.dir, c.canvasId)
        const before = readFileSync(file, 'utf-8').length
        h.svc.readState(c.canvasId, SID)
        h.svc.readState(c.canvasId, SID)
        h.svc.listCanvases(SID)
        expect(readFileSync(file, 'utf-8').length).toBe(before)
      } finally {
        h.dispose()
      }
    })

    it('附属事件随主事务落盘：user patch → DirtiedPathMarked；converge-check → ReviewConverged', async () => {
      const h = makeService()
      try {
        const c = await createCanvas(h.svc)
        await expectOk(h.svc.mutate({ action: 'patch', params: { canvasId: c.canvasId, nodeId: c.rootId, content: '改述', reason: 'r' } }, 'user', SID))
        let events = readEvents(h.dir, c.canvasId)
        expect(events.filter((e) => e.type === 'DirtiedPathMarked')).toHaveLength(1)
        const g = await growCanvas(h.svc, c, { o1Dispatchable: true })
        await expectOk(h.svc.mutate({ action: 'select', params: { canvasId: g.canvasId, questionId: g.q1, optionId: g.o1, reason: 'r' } }, 'user', SID))
        await expectOk(h.svc.mutate({ action: 'patch', params: { canvasId: g.canvasId, nodeId: g.o1, criterias: ['c'], reason: 'r' } }, 'user', SID))
        await expectOk(h.svc.mutate({ action: 'transition', params: { canvasId: g.canvasId, nodeId: g.o1, to: 'under-review', reason: '提案' } }, 'agent', SID))
        await expectOk(h.svc.mutate({ action: 'transition', params: { canvasId: g.canvasId, nodeId: g.o1, to: 'passed', reason: '过审' } }, 'user', SID))
        await expectOk(h.svc.mutate({ action: 'review-request', params: { canvasId: g.canvasId } }, 'agent', SID))
        await expectOk(h.svc.mutate({ action: 'converge-check', params: { canvasId: g.canvasId } }, 'user', SID))
        events = readEvents(h.dir, g.canvasId)
        expect(events.filter((e) => e.type === 'ReviewConverged')).toHaveLength(1)
        expect(events.filter((e) => e.type === 'ConvergenceChecked')).toHaveLength(1)
      } finally {
        h.dispose()
      }
    })

    it('reply 成功腿与广播同源同值（eventId / evType / summary 一致）', async () => {
      const updates: Array<{ canvasId: string; evType: string; eventId: string; summary: string }> = []
      const h = makeService({ onUpdated: (u) => updates.push(u) })
      try {
        const c = await createCanvas(h.svc)
        const reply = await h.svc.mutate({ action: 'decide-direction', params: { canvasId: c.canvasId, direction: 'top-down', reason: 'r' } }, 'user', SID)
        await expectOk(reply)
        expect(updates).toHaveLength(2) // create + decide-direction
        const last = updates[updates.length - 1]
        expect(reply.ok && reply.eventId).toBe(last?.eventId)
        expect(reply.ok && reply.evType).toBe(last?.evType)
        expect(reply.ok && reply.summary).toBe(last?.summary)
      } finally {
        h.dispose()
      }
    })

    it('mutate 收到查询类 action → invalid_params 引导到查询通道（不产事件）', async () => {
      const h = makeService()
      try {
        const c = await createCanvas(h.svc)
        const before = readEvents(h.dir, c.canvasId).length
        for (const action of ['read', 'list'] as const) {
          const reply = await h.svc.mutate({ action, params: { canvasId: c.canvasId } as never }, 'user', SID)
          expect(reply.ok).toBe(false)
          if (!reply.ok) {
            expect(reply.error.code).toBe('invalid_params')
            expect(reply.error.recover).toBe(canvasError('invalid_params', '').recover)
          }
        }
        expect(readEvents(h.dir, c.canvasId)).toHaveLength(before)
      } finally {
        h.dispose()
      }
    })
  })
})

// ════════════════ 来源: canvas-ownership.test.ts ════════════════

describe('canvas-ownership', () => {
  describe('归属矩阵：跨会话拒绝（forbidden）', () => {
    it('B 会话 mutate A 的画布 → forbidden，恢复指引指回归属会话', async () => {
      const h = makeService()
      try {
        const c = await createCanvas(h.svc)
        const reply = await h.svc.mutate({ action: 'patch', params: { canvasId: c.canvasId, nodeId: c.rootId, content: '越会话改写', reason: 'r' } }, 'user', SID_B)
        await expectRejected(reply, 'forbidden')
        if (!reply.ok) {
          expect(reply.error.message).toContain(c.canvasId)
          expect(reply.error.message).toContain('归属会话')
          expect(reply.error.recover).toContain('归属会话')
        }
        // 拒绝后画布状态未被改动（写面零副作用）
        expect(c.state().root.statement).toBe('如何落地多引擎支持')
      } finally {
        h.dispose()
      }
    })

    it('B 会话 readState / enter（读全量）A 的画布 → forbidden（throw 形态）', async () => {
      const h = makeService()
      try {
        const c = await createCanvas(h.svc)
        expectThrown(() => h.svc.readState(c.canvasId, SID_B), 'forbidden')
      } finally {
        h.dispose()
      }
    })

    it('越权探测不泄漏存在性：未知 id 对任何会话都是 canvas_not_found（先存在性后归属的判定次序）', async () => {
      const h = makeService()
      try {
        expectThrown(() => h.svc.readState('cvs-ghost', SID_B), 'canvas_not_found')
        await expectRejected(h.svc.mutate({ action: 'patch', params: { canvasId: 'cvs-ghost', nodeId: 'n1', content: 'x', reason: 'r' } }, 'user', SID_B), 'canvas_not_found')
      } finally {
        h.dispose()
      }
    })

    it('非法 sessionId（路径穿越形态）create → invalid_params（树分区键同域校验先行）', async () => {
      const h = makeService()
      try {
        await expectRejected(h.svc.mutate({ action: 'create', params: { statement: 's', criterias: ['c'], scopeExclusions: [] } }, 'agent', '../evil'), 'invalid_params')
        // 零文件系统泄漏：非法分区键未触落盘
        expect(h.svc.listCanvases(SID).canvases).toHaveLength(0)
      } finally {
        h.dispose()
      }
    })
  })

  describe('归属矩阵：清单过滤与 1:N', () => {
    it('listCanvases(sid) 只返回归属该会话的画布（1:N 两张都在；B 清单为空）', async () => {
      const h = makeService()
      try {
        const c1 = await createCanvas(h.svc, 'agent', '画布一')
        const c2 = await createCanvas(h.svc, 'agent', '画布二')
        const mine = h.svc.listCanvases(SID).canvases
        expect(mine.map((e) => e.canvasId).sort()).toEqual([c1.canvasId, c2.canvasId].sort())
        // 清单条目回显归属（CanvasListEntry.ownerSessionId）
        expect(mine.every((e) => e.ownerSessionId === SID)).toBe(true)
        // 跨会话清单为空（隔离：B 看不到 A 的任何画布）
        expect(h.svc.listCanvases(SID_B).canvases).toEqual([])
      } finally {
        h.dispose()
      }
    })

    it('多画布互不串分区：同会话两张画布各自独立落盘（1:N 由 canvasId 层承载）', async () => {
      const h = makeService()
      try {
        const c1 = await createCanvas(h.svc, 'agent', '画布一')
        const c2 = await createCanvas(h.svc, 'agent', '画布二')
        await growCanvas(h.svc, c1)
        expect(h.svc.readState(c1.canvasId, SID).nodes.length).toBeGreaterThan(1)
        expect(h.svc.readState(c2.canvasId, SID).nodes.length).toBe(1)
        expect(h.svc.readState(c1.canvasId, SID).name).toBe('画布一')
        expect(h.svc.readState(c2.canvasId, SID).name).toBe('画布二')
      } finally {
        h.dispose()
      }
    })
  })

  describe('归属矩阵：崩溃恢复回推（跨实例）', () => {
    it('runtime 重启后 owner 回推通道恢复、B 仍被拒（owner 持久在路径，重启不丢归属）', async () => {
      const dir = makeTmpCanvasDir()
      const first = new CanvasService({ dataDir: dir })
      let canvasId = ''
      try {
        const c = await createCanvas(first)
        canvasId = c.canvasId
      } finally {
        first.dispose()
      }
      // 模拟重启：新实例同树扫描重建
      const reborn = new CanvasService({ dataDir: dir })
      try {
        expect(reborn.getBoundSessions(canvasId)).toEqual([SID])
        expect(reborn.readState(canvasId, SID).canvasId).toBe(canvasId)
        // B 的写读在重启后依然被拒（归属随路径持久化，不随进程消亡）
        expectThrown(() => reborn.readState(canvasId, SID_B), 'forbidden')
        await expectRejected(reborn.mutate({ action: 'patch', params: { canvasId, nodeId: reborn.readState(canvasId, SID).root.nodeId, content: 'x', reason: 'r' } }, 'user', SID_B), 'forbidden')
      } finally {
        reborn.dispose()
        removeDir(dir)
      }
    })
  })
})

// ════════════════ 来源: canvas-persistence.test.ts ════════════════

describe('canvas-persistence', () => {
  interface PersistedLine { // oe-exempt:20261015:framework:画布域类型契约（数据形状/端口/测试 harness，非抽象接口单实现）
    seq: number
    eventId: string
    type: string
    action: string
    actor: string
    at: string
    data: Record<string, unknown>
  }

  /** 画布域目录（D4 布局：`<dataDir>/ext-sessions/<SID>/canvases/`；断言经 shared SSOT 推导）。 */
  function canvasesRootOf(dir: string): string {
    return getSessionCanvasesDir(SID, dir)
  }

  function readLines(dir: string, canvasId: string): PersistedLine[] {
    return readFileSync(join(canvasesRootOf(dir), canvasId, 'events.jsonl'), 'utf-8')
      .split('\n').filter((l) => l.trim() !== '').map((l) => JSON.parse(l) as PersistedLine)
  }

  describe('快照 + 重放 ≡ 直写', () => {
    it('跨快照边界的事件流（> N 条）：新实例重建 ≡ 直写终态；删快照全量重放 ≡ 直写终态', async () => {
      const h = makeService()
      try {
        const c = await createCanvas(h.svc)
        // 累计跨过快照间隔的事件数（create 1 条 + 多轮 patch，每轮 patch(user) 产 2 条：附属 + 主）
        const rounds = Math.ceil((CANVAS_SNAPSHOT_INTERVAL + 7) / 2)
        for (let i = 0; i < rounds; i++) {
          await expectOk(h.svc.mutate({ action: 'patch', params: { canvasId: c.canvasId, nodeId: c.rootId, content: `改述 v${i}`, reason: `第 ${i} 轮修订` } }, 'user', SID))
        }
        expect(c.state().dirtyPaths.length).toBeGreaterThan(0)
        const directWrite = h.svc.readState(c.canvasId, SID)
        expect(existsSync(join(canvasesRootOf(h.dir), c.canvasId, 'canvas.json'))).toBe(true)
        // 形状分叉守护：activeBindings（绑定徽标的 canvas.get 查询侧派生，transport 附加）
        // 不得进快照——绑定是 runtime 内存态，落盘会污染「快照可由事件流全量重放推导」
        // 的唯一权威承诺（CanvasState.activeBindings 契约注释）
        const snapState = (JSON.parse(readFileSync(join(canvasesRootOf(h.dir), c.canvasId, 'canvas.json'), 'utf-8')) as { state: Record<string, unknown> }).state
        expect(snapState).not.toHaveProperty('activeBindings')

        // 新实例（模拟 runtime 重启）从磁盘重建
        const reborn = new CanvasService({ dataDir: h.dir, generateId: (): string => 'replay-unused-id' })
        try {
          expect(reborn.readState(c.canvasId, SID)).toEqual(directWrite)
        } finally {
          reborn.dispose()
        }
        // 删除快照 → 全量重放路径（「一律以事件流为准」）
        rmSync(join(canvasesRootOf(h.dir), c.canvasId, 'canvas.json'))
        const fullReplay = new CanvasService({ dataDir: h.dir, generateId: (): string => 'replay-unused-id' })
        try {
          expect(fullReplay.readState(c.canvasId, SID)).toEqual(directWrite)
        } finally {
          fullReplay.dispose()
        }
      } finally {
        h.dispose()
      }
    })
  })

  describe('comment 事件重放 ≡ 直写（评论 id 随事件落盘按值恢复）', () => {
    it('含用户评论的画布重启重建（快照 + 增量重放 / 删快照全量重放）≡ 直写终态，评论 id 逐字还原', async () => {
      const h = makeService()
      try {
        const c = await createCanvas(h.svc)
        await expectOk(h.svc.mutate({ action: 'comment', params: { canvasId: c.canvasId, anchorId: c.rootId, text: '根判据第二条可量化吗' } }, 'user', SID))
        const directWrite = h.svc.readState(c.canvasId, SID)
        expect(directWrite.comments).toHaveLength(1)
        // 新实例重建（模拟 runtime 重启）——comment 主事件不经附属事件过滤，重放必触
        // applyComment 的 id 生成点：按落盘 generated.commentId 恢复，不得触恒抛生成器
        const reborn = new CanvasService({ dataDir: h.dir, generateId: (): string => 'replay-unused-id' })
        try {
          const rebornState = reborn.readState(c.canvasId, SID)
          expect(rebornState).toEqual(directWrite)
          // 评论 id 逐字还原（`${anchorId}#c-<生成段>` 契约形态，非重造）
          expect(rebornState.comments[0]!.id).toBe(directWrite.comments[0]!.id)
        } finally {
          reborn.dispose()
        }
        // 删快照走全量重放分支（create + comment 未跨快照间隔，快照不存在为正常形态：
        // force 幂等删除——有则删、无则本用例等价于全量重放主链的重复验证）
        rmSync(join(canvasesRootOf(h.dir), c.canvasId, 'canvas.json'), { force: true })
        const fullReplay = new CanvasService({ dataDir: h.dir, generateId: (): string => 'replay-unused-id' })
        try {
          expect(fullReplay.readState(c.canvasId, SID)).toEqual(directWrite)
        } finally {
          fullReplay.dispose()
        }
      } finally {
        h.dispose()
      }
    })

    it('评论跨快照锚点两侧：锚点前评论由快照承载、锚点后评论走增量重放，重建 ≡ 直写', async () => {
      const h = makeService()
      try {
        const c = await createCanvas(h.svc)
        // 锚点前评论（快照将携带其状态，重放循环按 seq 跳过）
        await expectOk(h.svc.mutate({ action: 'comment', params: { canvasId: c.canvasId, anchorId: c.rootId, text: '锚点前的议题' } }, 'user', SID))
        // 跨过快照间隔（每轮 user patch 产 2 条事件：附属 + 主）
        const rounds = Math.ceil((CANVAS_SNAPSHOT_INTERVAL + 3) / 2)
        for (let i = 0; i < rounds; i++) {
          await expectOk(h.svc.mutate({ action: 'patch', params: { canvasId: c.canvasId, nodeId: c.rootId, content: `改述 v${i}`, reason: 'r' } }, 'user', SID))
        }
        // 锚点后评论（增量重放执行该 comment 行）
        await expectOk(h.svc.mutate({ action: 'comment', params: { canvasId: c.canvasId, anchorId: c.rootId, text: '锚点后的议题' } }, 'user', SID))
        const directWrite = h.svc.readState(c.canvasId, SID)
        expect(directWrite.comments).toHaveLength(2)
        expect(existsSync(join(canvasesRootOf(h.dir), c.canvasId, 'canvas.json'))).toBe(true)
        const reborn = new CanvasService({ dataDir: h.dir, generateId: (): string => 'replay-unused-id' })
        try {
          expect(reborn.readState(c.canvasId, SID)).toEqual(directWrite)
        } finally {
          reborn.dispose()
        }
      } finally {
        h.dispose()
      }
    })

    it('comment 事件缺生成 id（事件流数据损坏）→ fail-fast 指向权威源，不静默另造 id', async () => {
      const h = makeService()
      try {
        const c = await createCanvas(h.svc)
        await expectOk(h.svc.mutate({ action: 'comment', params: { canvasId: c.canvasId, anchorId: c.rootId, text: '议题' } }, 'user', SID))
        // 手工抹掉 comment 行的 generated（模拟损坏 / 非本服务产出的历史数据）
        const eventsFile = join(canvasesRootOf(h.dir), c.canvasId, 'events.jsonl')
        const stripped = readFileSync(eventsFile, 'utf-8')
          .split('\n').filter((l) => l.trim() !== '')
          .map((l) => {
            const ev = JSON.parse(l) as { action?: string; data: Record<string, unknown> }
            if (ev.action !== 'comment') return l
            const data = { ...ev.data }
            delete data.generated
            return JSON.stringify({ ...ev, data })
          })
        writeFileSync(eventsFile, `${stripped.join('\n')}\n`, 'utf-8')
        const reborn = new CanvasService({ dataDir: h.dir, generateId: (): string => 'u' })
        try {
          expectThrown(() => reborn.readState(c.canvasId, SID), 'invalid_params')
        } finally {
          reborn.dispose()
        }
      } finally {
        h.dispose()
      }
    })
  })

  describe('崩溃窗口截断重放一致性（锚点对齐守护用例）', () => {
    /** 构造带快照的画布：返回事件流全量行与快照文件路径。 */
    async function buildEventStream(dir: string): Promise<{ canvasId: string; lines: PersistedLine[]; total: number }> {
      const svc = new CanvasService({ dataDir: dir, generateId: makeDeterministicId() })
      try {
        const c = await createCanvas(svc)
        const rounds = Math.ceil((CANVAS_SNAPSHOT_INTERVAL + 13) / 2)
        for (let i = 0; i < rounds; i++) {
          await expectOk(svc.mutate({ action: 'patch', params: { canvasId: c.canvasId, nodeId: c.rootId, content: `v${i}`, reason: 'r' } }, 'user', SID))
        }
        const lines = readLines(dir, c.canvasId)
        return { canvasId: c.canvasId, lines, total: lines.length }
      } finally {
        svc.dispose()
      }
    }

    function makeDeterministicId(): () => string {
      let i = 0
      return () => `d${++i}`
    }

    /** 在副本目录组装「崩溃窗口截断」现场：事件流前 k 行 + （若 k 覆盖到快照锚点）快照原样保留。 */
    function assembleTruncated(sourceDir: string, canvasId: string, lines: PersistedLine[], k: number, snapshotAnchor: number): string {
      const copy = mkdtempSync(join(tmpdir(), 'taiji-canvas-trunc-'))
      mkdirSync(join(canvasesRootOf(copy), canvasId), { recursive: true })
      writeFileSync(join(canvasesRootOf(copy), canvasId, 'events.jsonl'), lines.slice(0, k).map((l) => `${JSON.stringify(l)}\n`).join(''), 'utf-8')
      const snapSrc = join(canvasesRootOf(sourceDir), canvasId, 'canvas.json')
      if (k >= snapshotAnchor && existsSync(snapSrc)) copyFileSync(snapSrc, join(canvasesRootOf(copy), canvasId, 'canvas.json'))
      return copy
    }

    it('对多个截断点断言：锚点 ≤ 流末 eventId 且 重建 ≡ 截断流全量重放', async () => {
      const src = makeTmpCanvasDir()
      try {
        const { canvasId, lines, total } = await buildEventStream(src)
        const snapshotAnchor = Number((JSON.parse(readFileSync(join(canvasesRootOf(src), canvasId, 'canvas.json'), 'utf-8')) as { anchorEventId: string }).anchorEventId)
        // 锚点 = 首次跨过 N 倍数那批的流末 eventId（≥ N；锚点 ≤ 流末恒成立——快照永不超前）
        expect(snapshotAnchor).toBeGreaterThanOrEqual(CANVAS_SNAPSHOT_INTERVAL)
        expect(snapshotAnchor).toBeLessThanOrEqual(total)
        const truncationPoints = [10, CANVAS_SNAPSHOT_INTERVAL - 1, CANVAS_SNAPSHOT_INTERVAL, CANVAS_SNAPSHOT_INTERVAL + 7, total]
        for (const k of truncationPoints) {
          const copy = assembleTruncated(src, canvasId, lines, k, snapshotAnchor)
          try {
            const lastSeq = lines[k - 1]!.seq
            const snapPath = join(canvasesRootOf(copy), canvasId, 'canvas.json')
            if (k >= snapshotAnchor) {
              // 锚点对齐断言（唯一权威声明的守护断言）：快照锚点 ≤ 截断流末 eventId
              const anchor = Number((JSON.parse(readFileSync(snapPath, 'utf-8')) as { anchorEventId: string }).anchorEventId)
              expect(anchor, `截断点 ${k}：快照永不超前`).toBeLessThanOrEqual(lastSeq)
            }
            // 重建（快照 + 增量重放，快照存在时）
            const rebuilt = new CanvasService({ dataDir: copy, generateId: makeDeterministicId() })
            let rebuiltState
            try {
              rebuiltState = rebuilt.readState(canvasId, SID)
            } finally {
              rebuilt.dispose()
            }
            // 基准：截断流全量重放（删快照走「以事件流为准」路径）
            rmSync(snapPath, { force: true })
            const full = new CanvasService({ dataDir: copy, generateId: makeDeterministicId() })
            let fullState
            try {
              fullState = full.readState(canvasId, SID)
            } finally {
              full.dispose()
            }
            expect(rebuiltState, `截断点 ${k}：重建 ≡ 截断流全量重放`).toEqual(fullState)
            // 与直写前缀终态交叉核对：重建态的 updatedAt 事件序列与流一致（防两边同错）
            expect(rebuiltState.updatedAt).toBe(lines[k - 1]!.at)
          } finally {
            removeDir(copy)
          }
        }
      } finally {
        removeDir(src)
      }
    })

    it('快照滞后（事件已 append、快照未写——两写之间崩溃）：丢弃快照场景与增量重放场景皆 ≡ 直写', async () => {
      const src = makeTmpCanvasDir()
      try {
        const svc = new CanvasService({ dataDir: src, generateId: ((): () => string => { let i = 0; return () => `d${++i}` })() })
        let canvasId: string
        try {
          const c = await createCanvas(svc)
          canvasId = c.canvasId
          for (let i = 0; i < CANVAS_SNAPSHOT_INTERVAL / 2; i++) {
            await expectOk(svc.mutate({ action: 'patch', params: { canvasId, nodeId: c.rootId, content: `v${i}`, reason: 'r' } }, 'user', SID))
          }
          // 恰在快照锚点：快照已写
          await expectOk(svc.mutate({ action: 'patch', params: { canvasId, nodeId: c.rootId, content: 'final', reason: 'r' } }, 'user', SID))
        } finally {
          svc.dispose()
        }
        const directWrite = new CanvasService({ dataDir: src, generateId: ((): () => string => { let i = 0; return () => `x${++i}` })() })
        let expected
        try {
          expected = directWrite.readState(canvasId, SID)
        } finally {
          directWrite.dispose()
        }
        // 场景 A：快照仍在（滞后于流末）——增量重放收敛
        const withStaleSnap = new CanvasService({ dataDir: src, generateId: ((): () => string => { let i = 0; return () => `y${++i}` })() })
        try {
          expect(withStaleSnap.readState(canvasId, SID)).toEqual(expected)
        } finally {
          withStaleSnap.dispose()
        }
        // 场景 B：快照丢失（写失败 / 未及写）——全量重放收敛
        rmSync(join(canvasesRootOf(src), canvasId, 'canvas.json'))
        const noSnap = new CanvasService({ dataDir: src, generateId: ((): () => string => { let i = 0; return () => `z${++i}` })() })
        try {
          expect(noSnap.readState(canvasId, SID)).toEqual(expected)
        } finally {
          noSnap.dispose()
        }
      } finally {
        removeDir(src)
      }
    })

    it('锚点超前的快照（写入顺序违约的产物）被丢弃并全量重放——「一律以事件流为准」', async () => {
      const h = makeService()
      try {
        const c = await createCanvas(h.svc)
        const expected = h.svc.readState(c.canvasId, SID)
        // 手工构造超前快照：锚点 999 > 流末 1
        const snapPath = join(canvasesRootOf(h.dir), c.canvasId, 'canvas.json')
        writeFileSync(snapPath, JSON.stringify({ version: 1, anchorEventId: '999', state: { ...expected, converged: true, name: '被污染的快照' } }), 'utf-8')
        const reborn = new CanvasService({ dataDir: h.dir, generateId: (): string => 'u' })
        try {
          const state = reborn.readState(c.canvasId, SID)
          expect(state).toEqual(expected)
          expect(state.converged).toBe(false)
        } finally {
          reborn.dispose()
        }
      } finally {
        h.dispose()
      }
    })

    it('事件流行损坏 fail-fast（无更高权威可对，不静默跳过；启动扫描留痕不拖垮服务）', async () => {
      const h = makeService()
      try {
        const c = await createCanvas(h.svc)
        const eventsFile = join(canvasesRootOf(h.dir), c.canvasId, 'events.jsonl')
        writeFileSync(eventsFile, `${readFileSync(eventsFile, 'utf-8')}{broken-json\n`, 'utf-8')
        // 启动扫描：单画布损坏不拖垮服务（catch 留痕），但该画布读路径 fail-fast（指向权威源 events.jsonl）
        const reborn = new CanvasService({ dataDir: h.dir, generateId: (): string => 'u' })
        try {
          expect(() => reborn.readState(c.canvasId, SID)).toThrow(/行损坏/)
        } finally {
          reborn.dispose()
        }
      } finally {
        h.dispose()
      }
    })

    it('listCanvases 经重建恢复（冷启动托盘列表恢复——A5 场景的数据半边）', async () => {
      const h = makeService()
      try {
        const c1 = await createCanvas(h.svc, 'agent', '画布一')
        await createCanvas(h.svc, 'agent', '画布二')
        const sortById = (l: { canvases: Array<{ canvasId: string }> }): Array<{ canvasId: string }> =>
          [...l.canvases].sort((a, b) => a.canvasId.localeCompare(b.canvasId))
        const listBefore = sortById(h.svc.listCanvases(SID))
        expect(listBefore).toHaveLength(2)
        const reborn = new CanvasService({ dataDir: h.dir, generateId: (): string => 'u' })
        try {
          expect(sortById(reborn.listCanvases(SID))).toEqual(listBefore)
          expect(reborn.readState(c1.canvasId, SID).name).toBe('画布一')
        } finally {
          reborn.dispose()
        }
      } finally {
        h.dispose()
      }
    })
  })

  describe('回推通道（owner 持久在落盘路径，D4 回推收窄）', () => {
    it('getBoundSessions = [owner]（回推对象即归属会话，创建即建立——无 enter 登记语义）', async () => {
      const h = makeService()
      try {
        const c = await createCanvas(h.svc)
        expect(h.svc.getBoundSessions(c.canvasId)).toEqual([SID])
      } finally {
        h.dispose()
      }
    })

    it('session 真删除摘内存经模块级分发（session-lifecycle delete 编排侧的调用目标）', async () => {
      const h = makeService()
      try {
        const c1 = await createCanvas(h.svc)
        const c2 = await createCanvas(h.svc)
        unbindCanvasOnSessionDeleted(SID)
        // 摘内存 = 回推通道与读路径都不可达（磁盘树随 ext-sessions 整树回收归 u-deletion）
        expect(h.svc.getBoundSessions(c1.canvasId)).toEqual([])
        expect(h.svc.getBoundSessions(c2.canvasId)).toEqual([])
        expectThrown(() => h.svc.readState(c1.canvasId, SID), 'canvas_not_found')
        // 幂等：重复摘除无副作用
        unbindCanvasOnSessionDeleted(SID)
        expect(h.svc.getBoundSessions(c1.canvasId)).toEqual([])
      } finally {
        h.dispose()
      }
    })

    it('owner 持久在落盘路径：runtime 重启（新实例）后回推通道与归属校验即恢复（崩溃恢复回推语义）', async () => {
      const h = makeService()
      try {
        const c = await createCanvas(h.svc)
        const reborn = new CanvasService({ dataDir: h.dir, generateId: (): string => 'u' })
        try {
          expect(reborn.getBoundSessions(c.canvasId)).toEqual([SID])
          // owner 查询照常可达（重启不丢归属——路径即归属的构造性承载）
          expect(reborn.readState(c.canvasId, SID).canvasId).toBe(c.canvasId)
        } finally {
          reborn.dispose()
        }
      } finally {
        h.dispose()
      }
    })
  })

  describe('导出（artifacts 树发布 + 不变量 10 同校验）', () => {
    const artifactsRootOf = (dir: string): string => getSessionArtifactsDir(SID, dir)

    it('未收敛 export → not_converged 且 artifacts 树无产物', async () => {
      const h = makeExportService()
      try {
        const c = await growCanvas(h.svc, await createCanvas(h.svc))
        const reply = await h.svc.mutate({ action: 'export', params: { canvasId: c.canvasId, target: { target: 'planning-doc' } } }, 'user', SID)
        expect(reply.ok).toBe(false)
        if (!reply.ok) {
          expect(reply.error.code).toBe('not_converged')
          expect(reply.error.recover).toContain('must-fix')
        }
        expect(existsSync(join(artifactsRootOf(h.dir), 'canvas'))).toBe(false)
        expect(existsSync(join(canvasesRootOf(h.dir), c.canvasId, 'exports'))).toBe(false)
      } finally {
        h.dispose()
      }
    })

    it('收敛后：方向规划文档与需求卡发布到 artifacts 树（内容 + sidecar + reply.artifact + summary 含产物 entry）', async () => {
      const h = makeExportService()
      try {
        const conv = await buildConvergedCanvas(h.svc, await createCanvas(h.svc))
        const doc = await h.svc.mutate({ action: 'export', params: { canvasId: conv.canvasId, target: { target: 'planning-doc' } } }, 'user', SID)
        await expectOk(doc)
        const card = await h.svc.mutate({ action: 'export', params: { canvasId: conv.canvasId, target: { target: 'requirement-card', leafId: conv.leaf } } }, 'user', SID)
        await expectOk(card)
        const artifactsRoot = artifactsRootOf(h.dir)
        const docEntry = `canvas/${conv.canvasId}/planning-doc.md`
        const cardEntry = `canvas/${conv.canvasId}/requirement-card-${conv.leaf}.md`
        // artifacts 树落盘：入口文件 + manifest sidecar
        expect(existsSync(join(artifactsRoot, docEntry))).toBe(true)
        expect(existsSync(join(artifactsRoot, `${docEntry}.artifact.json`))).toBe(true)
        expect(existsSync(join(artifactsRoot, cardEntry))).toBe(true)
        expect(existsSync(join(artifactsRoot, `${cardEntry}.artifact.json`))).toBe(true)
        const docContent = readFileSync(join(artifactsRoot, docEntry), 'utf-8')
        expect(docContent).toContain('方向规划文档')
        expect(docContent).toContain('完成判据')
        expect(docContent).toContain('执行清单')
        const cardContent = readFileSync(join(artifactsRoot, cardEntry), 'utf-8')
        // 五要素：目标 / 上溯论证链 / 已排除方案及理由 / 关键论据引用 / 生效约束
        for (const section of ['1. 目标', '2. 上溯论证链', '3. 已排除方案及理由', '4. 关键论据引用', '5. 生效约束']) {
          expect(cardContent).toContain(section)
        }
        // sidecar manifest：entry 与产物路径一致、origin 指向画布
        const docManifest = JSON.parse(readFileSync(join(artifactsRoot, `${docEntry}.artifact.json`), 'utf-8')) as {
          entry: string
          kind: string
          origin?: { kind: string; refId: string }
        }
        expect(docManifest.entry).toBe(docEntry)
        expect(docManifest.kind).toBe('markdown')
        expect(docManifest.origin).toEqual({ kind: 'canvas', refId: conv.canvasId })
        // reply 成功腿：artifact 引用 + summary 含产物 entry
        expect(doc.ok && doc.artifact?.artifactId).toBe(`${SID}/${docEntry}`)
        expect(card.ok && card.artifact?.artifactId).toBe(`${SID}/${cardEntry}`)
        expect(doc.ok && doc.summary).toContain(`canvas/${conv.canvasId}/`)
        expect(card.ok && card.summary).toContain(`canvas/${conv.canvasId}/`)
        // 不再写私有 exports/ 目录（落盘统一走 artifacts 树）
        expect(existsSync(join(canvasesRootOf(h.dir), conv.canvasId, 'exports'))).toBe(false)
        // 导出是只读派生操作：画布状态不变（converged 保持、无图变更）
        expect(h.svc.readState(conv.canvasId, SID).converged).toBe(true)
      } finally {
        h.dispose()
      }
    })

    it('未装配 publishArtifact → artifact_publish_failed 且事件流与 artifacts 树均无写入', async () => {
      const h = makeService()
      try {
        const conv = await buildConvergedCanvas(h.svc, await createCanvas(h.svc))
        const eventsFile = join(canvasesRootOf(h.dir), conv.canvasId, 'events.jsonl')
        const eventsBefore = readFileSync(eventsFile, 'utf-8')
        const reply = await h.svc.mutate({ action: 'export', params: { canvasId: conv.canvasId, target: { target: 'planning-doc' } } }, 'user', SID)
        await expectRejected(reply, 'artifact_publish_failed')
        if (!reply.ok) expect(reply.error.recover.length).toBeGreaterThan(0)
        // 发布失败 = 事件未落、内存未提交（副作用先行）
        expect(readFileSync(eventsFile, 'utf-8')).toBe(eventsBefore)
        expect(existsSync(join(artifactsRootOf(h.dir), 'canvas'))).toBe(false)
      } finally {
        h.dispose()
      }
    })

    it('并发回归：export 发布挂起期间同画布 mutate 排队等待，内存态/快照/事件流重放一致', async () => {
      const dir = makeTmpCanvasDir()
      let releasePublish!: () => void
      const gate = new Promise<void>((resolve) => { releasePublish = resolve })
      const basePublisher = makeArtifactPublisher(dir)
      const svc = new CanvasService({
        dataDir: dir,
        publishArtifact: async (input) => {
          await gate
          return basePublisher(input)
        },
      })
      try {
        const conv = await buildConvergedCanvas(svc, await createCanvas(svc))
        const eventsPath = join(canvasesRootOf(dir), conv.canvasId, 'events.jsonl')
        const lineCount = (): number => readFileSync(eventsPath, 'utf-8').split('\n').filter((l) => l.trim() !== '').length
        let pad = 0
        while (lineCount() < 40) {
          await expectOk(svc.mutate({
            action: 'comment',
            params: { canvasId: conv.canvasId, anchorId: conv.rootId, text: `pad-${++pad}` },
          }, 'user', SID))
        }
        // 填充评论后发起审查清空待重审路径，再重新收敛确认
        await expectOk(svc.mutate({ action: 'review-request', params: { canvasId: conv.canvasId } }, 'agent', SID))
        await expectOk(svc.mutate({ action: 'converge-check', params: { canvasId: conv.canvasId } }, 'user', SID))
        // 逐条响应待响应评论（每次恰 1 事件且不脏化收敛）把事件流精确垫到 seq=49
        const pending = svc.readState(conv.canvasId, SID).comments.filter((c) => c.status === 'pending')
        for (const c of pending) {
          if (lineCount() >= 49) break
          await expectOk(svc.mutate({
            action: 'comment-respond',
            params: { canvasId: conv.canvasId, commentId: c.id, disposition: 'adopted', note: 'pad-ack' },
          }, 'agent', SID))
        }
        expect(lineCount()).toBe(49)
        // export 先入链并卡在 publish await（将跨过 seq=50 触发快照落盘）
        const exportPromise = svc.mutate({
          action: 'export',
          params: { canvasId: conv.canvasId, target: { target: 'planning-doc' } },
        }, 'user', SID)
        let commentSettled = false
        const commentPromise = svc.mutate({
          action: 'comment',
          params: { canvasId: conv.canvasId, anchorId: conv.rootId, text: '并发评论' },
        }, 'user', SID).then((reply) => {
          commentSettled = true
          return reply
        })
        await Promise.resolve()
        await Promise.resolve()
        await Promise.resolve()
        // 链式串行：export 未提交前，后续同画布 mutate 不得越过
        expect(commentSettled).toBe(false)
        releasePublish()
        const [exportReply, commentReply] = await Promise.all([exportPromise, commentPromise])
        expect(exportReply.ok).toBe(true)
        expect(commentReply.ok).toBe(true)
        // 内存态包含并发评论（无丢失）
        const memState = svc.readState(conv.canvasId, SID)
        expect(memState.comments.some((c) => c.text === '并发评论')).toBe(true)
        // 新实例从磁盘重建（快照 + 增量事件重放）与内存态逐字段一致（快照未被过期 state 污染）
        const reborn = new CanvasService({ dataDir: dir })
        try {
          expect(reborn.readState(conv.canvasId, SID)).toEqual(memState)
        } finally {
          reborn.dispose()
        }
      } finally {
        svc.dispose()
        removeDir(dir)
      }
    })

    it('需求卡目标非执行叶子 → node_not_found', async () => {
      const h = makeExportService()
      try {
        const conv = await buildConvergedCanvas(h.svc, await createCanvas(h.svc))
        const reply = await h.svc.mutate({ action: 'export', params: { canvasId: conv.canvasId, target: { target: 'requirement-card', leafId: conv.q1 } } }, 'user', SID)
        expect(reply.ok).toBe(false)
        if (!reply.ok) expect(reply.error.code).toBe('node_not_found')
        expect(existsSync(join(artifactsRootOf(h.dir), 'canvas'))).toBe(false)
      } finally {
        h.dispose()
      }
    })
  })

  describe('子树读（readState subtree：节点 / 边 / 评论三维过滤）', () => {
    it('边锚评论随其所在边进入子树读（F1-12：锚点 = 节点 id 或边 id；两端点皆在子树内的边，其评论在）', async () => {
      const h = makeService()
      try {
        const c = await growCanvas(h.svc, await createCanvas(h.svc))
        // argue 可指主干边（attachTo = 边 id）——grow 一条锚在 e-q1（root →(decompose) q1）上的反论据
        await expectOk(h.svc.mutate({
          action: 'grow',
          params: { canvasId: c.canvasId, batch: [{ id: 'a1', type: 'argument', content: '该分解漏了迁移成本维度', attachTo: `e-${c.q1}`, edge: 'argue', edgePolarity: 'object' }], reason: '补反论据' },
        }, 'agent', SID))
        // 对该主干边评论（anchorId = 边 id——applyComment 合法允许）
        await expectOk(h.svc.mutate({ action: 'comment', params: { canvasId: c.canvasId, anchorId: `e-${c.q1}`, text: '这条分解边存疑' } }, 'user', SID))
        // 子树读父节点 root（decompose 子树 = {root, q1}；边 e-q1 两端点皆在子树内 → 边与评论都应在）
        const sub = h.svc.readState(c.canvasId, SID, c.rootId)
        expect(sub.nodes.map((n) => n.id).sort()).toEqual([c.rootId, c.q1].sort())
        expect(sub.edges.map((e) => e.id)).toEqual([`e-${c.q1}`])
        expect(sub.comments.map((cm) => cm.anchorId)).toEqual([`e-${c.q1}`])
      } finally {
        h.dispose()
      }
    })

    it('逆例：锚点边跨越子树边界时评论不进入（端点在外 = 边本身已被过滤，评论与边同判据）', async () => {
      const h = makeService()
      try {
        const c = await growCanvas(h.svc, await createCanvas(h.svc))
        // 评论锚在 resolve 边 e-o1（q1 → o1）：root 的 decompose 子树不含 o1，边与评论都不进
        await expectOk(h.svc.mutate({ action: 'comment', params: { canvasId: c.canvasId, anchorId: 'e-o1', text: '这条 resolve 边对比充分吗' } }, 'user', SID))
        const sub = h.svc.readState(c.canvasId, SID, c.rootId)
        expect(sub.edges.map((e) => e.id)).not.toContain('e-o1')
        expect(sub.comments).toHaveLength(0)
      } finally {
        h.dispose()
      }
    })

    it('节点锚评论照常进入子树读（锚点在子树内的既有路径零回归）', async () => {
      const h = makeService()
      try {
        const c = await growCanvas(h.svc, await createCanvas(h.svc))
        await expectOk(h.svc.mutate({ action: 'comment', params: { canvasId: c.canvasId, anchorId: c.q1, text: '这里 MECE 吗' } }, 'user', SID))
        const sub = h.svc.readState(c.canvasId, SID, c.rootId)
        expect(sub.comments.map((cm) => cm.anchorId)).toEqual([c.q1])
      } finally {
        h.dispose()
      }
    })
  })
})

// ════════════════ 来源: canvas-review-loop.test.ts ════════════════

describe('canvas-review-loop', () => {
  interface PersistedLine { // oe-exempt:20261015:framework:画布域类型契约（数据形状/端口/测试 harness，非抽象接口单实现）
    seq: number
    eventId: string
    type: string
    action: string
    actor: string
    at: string
    data: Record<string, unknown>
  }

  function readLines(dir: string, canvasId: string): PersistedLine[] {
    return readFileSync(join(getSessionCanvasesDir(SID, dir), canvasId, 'events.jsonl'), 'utf-8')
      .split('\n').filter((l) => l.trim() !== '').map((l) => JSON.parse(l) as PersistedLine)
  }

  /** 完成一轮：发起（round = 当前轮）+ 报告写回（当前轮有条目 = 轮次完成判据）。 */
  async function completeRound(svc: CanvasService, canvasId: string, targetId: string): Promise<void> {
    await expectOk(svc.mutate({ action: 'review-request', params: { canvasId } }, 'agent', SID))
    const review = svc.readState(canvasId, SID).review
    expect(review).toBeDefined()
    if (!review) throw new Error('review 聚合缺失：review-request 未生效')
    const round = review.round
    await expectOk(svc.mutate({
      action: 'review-append',
      params: { canvasId, round, entries: [{ id: `re-r${round}`, round, dimension: 'completeness', severity: 'must-fix', targetId, note: `R${round} 报告条目` }] },
    }, 'review', SID))
  }

  /** 推进到审查轮次上限：完成 5 轮循环（发起 + 报告写回各 5 次）→ round = maxRounds = 5。 */
  async function exhaustRounds(svc: CanvasService, canvasId: string, targetId: string): Promise<void> {
    for (let i = 0; i < 5; i++) {
      await completeRound(svc, canvasId, targetId)
    }
  }

  describe('轮次口径（一轮 = 一循环：GUI 双跳 / 重发不虚增轮次）', () => {
    it('当前轮无报告条目时再发起 = 同一轮重发（round 不动，不消耗预算）——GUI 链路 user 发起 + agent run 两跳计一轮', async () => {
      const h = makeService()
      try {
        const c = await growCanvas(h.svc, await createCanvas(h.svc))
        // GUI 双跳：user 发起（WS mutate）→ 回推 → agent run 再发起（marker mutate）
        await expectOk(h.svc.mutate({ action: 'review-request', params: { canvasId: c.canvasId } }, 'user', SID))
        expect(c.state().review?.round).toBe(1)
        await expectOk(h.svc.mutate({ action: 'review-request', params: { canvasId: c.canvasId } }, 'agent', SID))
        expect(c.state().review?.round).toBe(1)
        // R1 报告写回后，下一次发起才推进 R2
        await expectOk(h.svc.mutate({
          action: 'review-append',
          params: { canvasId: c.canvasId, round: 1, entries: [{ id: 're-r1', round: 1, dimension: 'completeness', severity: 'must-fix', targetId: c.q1, note: 'R1 报告' }] },
        }, 'review', SID))
        await expectOk(h.svc.mutate({ action: 'review-request', params: { canvasId: c.canvasId } }, 'agent', SID))
        expect(c.state().review?.round).toBe(2)
      } finally {
        h.dispose()
      }
    })
  })

  describe('零发现轮（空 entries 写回也是审查结论——轮次推进与 max-rounds 预算不失灵）', () => {
    it('零发现写回（空 entries）→ lastRunRound 落聚合（无占位假条目污染 entries 消费方），再发起推进 R2', async () => {
      const h = makeService()
      try {
        const c = await growCanvas(h.svc, await createCanvas(h.svc))
        await expectOk(h.svc.mutate({ action: 'review-request', params: { canvasId: c.canvasId } }, 'agent', SID))
        await expectOk(h.svc.mutate({ action: 'review-append', params: { canvasId: c.canvasId, round: 1, entries: [] } }, 'review', SID))
        expect(c.state().review?.entries).toHaveLength(0)
        expect(c.state().review?.lastRunRound).toBe(1)
        // 零发现轮完成 → 再发起推进 R2（修复前按条目存在判完成 → 卡死 R1、预算永不消耗）
        await expectOk(h.svc.mutate({ action: 'review-request', params: { canvasId: c.canvasId } }, 'agent', SID))
        expect(c.state().review?.round).toBe(2)
        expect(c.state().review?.status).toBe('in-progress')
      } finally {
        h.dispose()
      }
    })

    it('连续零发现轮烧完预算 → 再发起触发 max-rounds 终态（停回保护对零发现形态生效）', async () => {
      const h = makeService()
      try {
        const c = await growCanvas(h.svc, await createCanvas(h.svc))
        for (let round = 1; round <= 5; round++) {
          await expectOk(h.svc.mutate({ action: 'review-request', params: { canvasId: c.canvasId } }, 'agent', SID))
          expect(c.state().review?.round).toBe(round)
          await expectOk(h.svc.mutate({ action: 'review-append', params: { canvasId: c.canvasId, round, entries: [] } }, 'review', SID))
        }
        const reply = await h.svc.mutate({ action: 'review-request', params: { canvasId: c.canvasId } }, 'agent', SID)
        expect(reply.ok).toBe(true)
        if (reply.ok) expect(reply.summary).toContain('停回')
        expect(c.state().review?.status).toBe('max-rounds')
        expect(c.state().review?.round).toBe(5)
        expect(c.state().review?.entries).toHaveLength(0)
        expect(readLines(h.dir, c.canvasId).map((l) => l.type)).toContain('ReviewMaxRoundsReached')
      } finally {
        h.dispose()
      }
    })

    it('直写 ≡ 重放：零发现轮的 lastRunRound 经 events.jsonl 重建一致，且重建侧完成判据照常推进轮次', async () => {
      const h = makeService()
      try {
        const c = await growCanvas(h.svc, await createCanvas(h.svc))
        // 两轮零发现：R1 完成推进 R2、R2 完成待推进（直写态锚点）
        for (let round = 1; round <= 2; round++) {
          await expectOk(h.svc.mutate({ action: 'review-request', params: { canvasId: c.canvasId } }, 'agent', SID))
          await expectOk(h.svc.mutate({ action: 'review-append', params: { canvasId: c.canvasId, round, entries: [] } }, 'review', SID))
        }
        const directWrite: CanvasState = h.svc.readState(c.canvasId, SID)
        expect(directWrite.review?.round).toBe(2)
        expect(directWrite.review?.lastRunRound).toBe(2)
        const reborn = new CanvasService({ dataDir: h.dir, generateId: (): string => 'replay-unused-id' })
        try {
          expect(reborn.readState(c.canvasId, SID)).toEqual(directWrite)
          // 重放侧 lastRunRound 判据成立：重建后再发起 = 推进 R3（非卡死 R2）
          await expectOk(reborn.mutate({ action: 'review-request', params: { canvasId: c.canvasId } }, 'agent', SID))
          expect(reborn.readState(c.canvasId, SID).review?.round).toBe(3)
        } finally {
          reborn.dispose()
        }
      } finally {
        h.dispose()
      }
    })
  })

  describe('轮次口径确定性（聚合 2「当前轮已有报告条目 = 轮次完成」：review-append 必须写回当前轮）', () => {
    it('已有审查聚合时 params.round 与当前轮不符 → invalid_params（恢复文案含当前轮次号）且条目不落；当前轮写回放行', async () => {
      const h = makeService()
      try {
        const c = await growCanvas(h.svc, await createCanvas(h.svc))
        // 完成 R1（发起 + 报告写回）→ 再次发起推进到 R2（当前轮 = R2）
        await expectOk(h.svc.mutate({ action: 'review-request', params: { canvasId: c.canvasId } }, 'agent', SID))
        await expectOk(h.svc.mutate({
          action: 'review-append',
          params: { canvasId: c.canvasId, round: 1, entries: [{ id: 're-r1', round: 1, dimension: 'completeness', severity: 'must-fix', targetId: c.q1, note: 'R1 报告' }] },
        }, 'review', SID))
        await expectOk(h.svc.mutate({ action: 'review-request', params: { canvasId: c.canvasId } }, 'agent', SID))
        expect(c.state().review?.round).toBe(2)
        // R2 进行中携带 R1 轮次写回 → 拒绝（roundHasReport / maxRounds 预算的完成判定须确定性）
        const reply = await h.svc.mutate({
          action: 'review-append',
          params: { canvasId: c.canvasId, round: 1, entries: [{ id: 're-late', round: 1, dimension: 'completeness', severity: 'suggestion', targetId: c.q1, note: '迟到的 R1 条目' }] },
        }, 'review', SID)
        await expectRejected(reply, 'invalid_params')
        if (!reply.ok) expect(reply.error.message).toContain('R2')
        // 拒绝 = 无写入：R1 条目仍在、迟到条目未落
        expect(c.state().review?.entries.map((e) => e.id)).toEqual(['re-r1'])
        // 当前轮（R2）写回放行
        await expectOk(h.svc.mutate({
          action: 'review-append',
          params: { canvasId: c.canvasId, round: 2, entries: [{ id: 're-r2', round: 2, dimension: 'completeness', severity: 'suggestion', targetId: c.q1, note: 'R2 报告' }] },
        }, 'review', SID))
        expect(c.state().review?.entries.map((e) => e.id)).toEqual(['re-r1', 're-r2'])
      } finally {
        h.dispose()
      }
    })
  })

  describe('审查终态 max-rounds（设计 §3.1 失败路径②：置终态 + 停回说明 + 留痕）', () => {
    it('达上限再发起 = 合法终态转移（非校验失败）：status=max-rounds + stopNote/recoverHint + ReviewMaxRoundsReached 事件 + round 不动 + dirtyPaths 不清（本轮未开始）', async () => {
      const h = makeService()
      try {
        const c = await growCanvas(h.svc, await createCanvas(h.svc))
        await exhaustRounds(h.svc, c.canvasId, c.q1)
        expect(c.state().review?.status).toBe('in-progress')
        // 用户改动造待重审（达上限分支不得消费——审查没有开始）
        await expectOk(h.svc.mutate({ action: 'patch', params: { canvasId: c.canvasId, nodeId: c.q1, content: '补丁后表述', reason: '修订' } }, 'user', SID))
        expect(c.state().dirtyPaths.length).toBeGreaterThan(0)
        const reply = await h.svc.mutate({ action: 'review-request', params: { canvasId: c.canvasId } }, 'agent', SID)
        expect(reply.ok).toBe(true)
        if (reply.ok) expect(reply.summary).toContain('停回')
        const review = c.state().review
        expect(review?.status).toBe('max-rounds')
        expect(review?.round).toBe(5)
        expect(review?.stopNote).toContain('轮次上限')
        expect(review?.stopNote).toContain('停回')
        expect(review?.recoverHint).toContain('升级裁决')
        expect(c.state().dirtyPaths.length).toBeGreaterThan(0)
        expect(readLines(h.dir, c.canvasId).map((l) => l.type)).toContain('ReviewMaxRoundsReached')
      } finally {
        h.dispose()
      }
    })

    it('停回后 agent 再发起 → review_max_rounds 拒绝（恢复文案指向用户升级裁决——错误 → 恢复动作闭环）', async () => {
      const h = makeService()
      try {
        const c = await growCanvas(h.svc, await createCanvas(h.svc))
        await exhaustRounds(h.svc, c.canvasId, c.q1)
        await expectOk(h.svc.mutate({ action: 'review-request', params: { canvasId: c.canvasId } }, 'agent', SID))
        const reply = await h.svc.mutate({ action: 'review-request', params: { canvasId: c.canvasId } }, 'agent', SID)
        await expectRejected(reply, 'review_max_rounds')
        if (!reply.ok) expect(reply.error.message).toContain('agent 不得自主继续')
        expect(c.state().review?.status).toBe('max-rounds')
      } finally {
        h.dispose()
      }
    })

    it('停回后 user 再发起 = 升级裁决 → 放行 R6（maxRounds 同步抬升）+ ReviewEscalated 留痕 + 停回说明清除 + 待重审随发起消费；升级后 agent run 的 review-request 可正常开始（同一轮重发不触发上限）', async () => {
      const h = makeService()
      try {
        const c = await growCanvas(h.svc, await createCanvas(h.svc))
        await exhaustRounds(h.svc, c.canvasId, c.q1)
        await expectOk(h.svc.mutate({ action: 'review-request', params: { canvasId: c.canvasId } }, 'agent', SID))
        expect(c.state().review?.status).toBe('max-rounds')
        const reply = await h.svc.mutate({ action: 'review-request', params: { canvasId: c.canvasId, scope: '升级裁决：聚焦换选风险' } }, 'user', SID)
        expect(reply.ok).toBe(true)
        const review = c.state().review
        expect(review?.status).toBe('in-progress')
        expect(review?.round).toBe(6)
        expect(review?.maxRounds).toBe(6)
        expect(review?.stopNote).toBeUndefined()
        expect(review?.recoverHint).toBeUndefined()
        expect(c.state().dirtyPaths).toHaveLength(0)
        expect(readLines(h.dir, c.canvasId).map((l) => l.type)).toContain('ReviewEscalated')
        // 升级轮可执行：GUI 链路回推后 agent run 的 review-request（R6 尚无报告条目 =
        // 同一轮重发）不再被 max-rounds 拦截，reviewer 可派发
        const agentRun = await h.svc.mutate({ action: 'review-request', params: { canvasId: c.canvasId } }, 'agent', SID)
        expect(agentRun.ok).toBe(true)
        expect(c.state().review?.round).toBe(6)
        expect(c.state().review?.status).toBe('in-progress')
      } finally {
        h.dispose()
      }
    })

    it('升级后再达上限 → 可再次停回（升级裁决无预算上限——每次升级恰放行一轮，轮次上限是引擎参数，用户裁决优先）', async () => {
      const h = makeService()
      try {
        const c = await growCanvas(h.svc, await createCanvas(h.svc))
        await exhaustRounds(h.svc, c.canvasId, c.q1)
        await expectOk(h.svc.mutate({ action: 'review-request', params: { canvasId: c.canvasId } }, 'agent', SID))
        await expectOk(h.svc.mutate({ action: 'review-request', params: { canvasId: c.canvasId } }, 'user', SID))
        expect(c.state().review?.round).toBe(6)
        // R6 报告写回（轮次完成）后，再发起立即再停回
        await expectOk(h.svc.mutate({
          action: 'review-append',
          params: { canvasId: c.canvasId, round: 6, entries: [{ id: 're-r6', round: 6, dimension: 'completeness', severity: 'must-fix', targetId: c.q1, note: 'R6 报告' }] },
        }, 'review', SID))
        await expectOk(h.svc.mutate({ action: 'review-request', params: { canvasId: c.canvasId } }, 'user', SID))
        expect(c.state().review?.status).toBe('max-rounds')
        expect(c.state().review?.round).toBe(6)
      } finally {
        h.dispose()
      }
    })

    it('直写 ≡ 重放：max-rounds 停回 + 升级链经 events.jsonl 重建后 review 终态字段一致', async () => {
      const h = makeService()
      try {
        const c = await growCanvas(h.svc, await createCanvas(h.svc))
        await exhaustRounds(h.svc, c.canvasId, c.q1)
        await expectOk(h.svc.mutate({ action: 'review-request', params: { canvasId: c.canvasId } }, 'agent', SID))
        await expectOk(h.svc.mutate({ action: 'review-request', params: { canvasId: c.canvasId } }, 'user', SID))
        await expectOk(h.svc.mutate({ action: 'review-request', params: { canvasId: c.canvasId } }, 'agent', SID))
        const directWrite = h.svc.readState(c.canvasId, SID)
        expect(directWrite.review?.status).toBe('in-progress')
        expect(directWrite.review?.round).toBe(6)
        expect(directWrite.review?.maxRounds).toBe(6)
        const reborn = new CanvasService({ dataDir: h.dir, generateId: (): string => 'replay-unused-id' })
        try {
          expect(reborn.readState(c.canvasId, SID)).toEqual(directWrite)
        } finally {
          reborn.dispose()
        }
      } finally {
        h.dispose()
      }
    })
  })

  describe('条目身份 = (round, id) 二元组（跨轮同 id 碰撞不覆盖历史条目——收敛门禁③不被旁路）', () => {
    /** R1 前置：must-fix 条目 rv-1 写回并处置（登记 resolution）→ 再发起推进 R2。 */
    async function advanceToR2WithResolvedR1(
      h: ReturnType<typeof makeService>,
      canvasId: string,
      targetId: string,
    ): Promise<void> {
      await expectOk(h.svc.mutate({ action: 'review-request', params: { canvasId } }, 'agent', SID))
      await expectOk(h.svc.mutate({
        action: 'review-append',
        params: { canvasId, round: 1, entries: [{ id: 'rv-1', round: 1, dimension: 'completeness', severity: 'must-fix', targetId, note: 'R1 缺口' }] },
      }, 'review', SID))
      await expectOk(h.svc.mutate({ action: 'review-resolve', params: { canvasId, entryId: 'rv-1', disposition: 'accepted', note: '已修' } }, 'agent', SID))
      await expectOk(h.svc.mutate({ action: 'review-request', params: { canvasId } }, 'agent', SID))
    }

    it('R2 写回与 R1 条目同 id（reviewer rv-<序号> 惯性）→ invalid_params（错误文案指引换 id）；R1 条目内容与处置记录原样保留，无部分写入', async () => {
      const h = makeService()
      try {
        const c = await growCanvas(h.svc, await createCanvas(h.svc))
        await advanceToR2WithResolvedR1(h, c.canvasId, c.q1)
        expect(c.state().review?.round).toBe(2)
        const reply = await h.svc.mutate({
          action: 'review-append',
          params: { canvasId: c.canvasId, round: 2, entries: [{ id: 'rv-1', round: 2, dimension: 'support', severity: 'must-fix', targetId: c.q1, note: 'R2 新缺口' }] },
        }, 'review', SID)
        await expectRejected(reply, 'invalid_params')
        if (!reply.ok) expect(reply.error.message).toContain('rv-1')
        // R1 条目不被覆盖：轮次 / 原文 / 分级 / 处置记录全部原样——R2 新 must-fix 不得
        // 未处置即继承已处置态（继承会让 must-fix 清零门禁被错误满足）
        const entries = c.state().review?.entries ?? []
        expect(entries).toHaveLength(1)
        expect(entries[0]?.round).toBe(1)
        expect(entries[0]?.note).toBe('R1 缺口')
        expect(entries[0]?.severity).toBe('must-fix')
        expect(entries[0]?.resolution).toEqual({ disposition: 'accepted', by: 'agent', note: '已修' })
      } finally {
        h.dispose()
      }
    })

    it('条目 round 与报告轮次不一致 → invalid_params（直连调用方伪造异轮 round 借同轮幂等语义改写历史条目的路径同拦——runtime 唯一防线）', async () => {
      const h = makeService()
      try {
        const c = await growCanvas(h.svc, await createCanvas(h.svc))
        await advanceToR2WithResolvedR1(h, c.canvasId, c.q1)
        // R2 批次夹带自称 R1 的条目（round 伪造成 1 = 与历史条目同 (round, id)）→ 拒绝
        const reply = await h.svc.mutate({
          action: 'review-append',
          params: { canvasId: c.canvasId, round: 2, entries: [{ id: 'rv-1', round: 1, dimension: 'support', severity: 'must-fix', targetId: c.q1, note: '冒充 R1 改写' }] },
        }, 'review', SID)
        await expectRejected(reply, 'invalid_params')
        const entries = c.state().review?.entries ?? []
        expect(entries).toHaveLength(1)
        expect(entries[0]?.note).toBe('R1 缺口')
        expect(entries[0]?.resolution).toEqual({ disposition: 'accepted', by: 'agent', note: '已修' })
      } finally {
        h.dispose()
      }
    })

    it('同批两条同 (round, id) 条目（异 note）→ invalid_params 整批不落盘；跨调用重试同 (round, id) 仍幂等覆盖（崩溃重试合法路径不受影响）', async () => {
      const h = makeService()
      try {
        const c = await growCanvas(h.svc, await createCanvas(h.svc))
        await expectOk(h.svc.mutate({ action: 'review-request', params: { canvasId: c.canvasId } }, 'agent', SID))
        // 同批两条同 id 条目（异 note）：last-wins upsert 会静默合并丢一条发现（可能为
        // must-fix），收敛门禁③按残缺条目集判定——必须 upfront 整批拒绝
        const reply = await h.svc.mutate({
          action: 'review-append',
          params: {
            canvasId: c.canvasId,
            round: 1,
            entries: [
              { id: 'rv-1', round: 1, dimension: 'completeness', severity: 'must-fix', targetId: c.q1, note: '缺口 A' },
              { id: 'rv-1', round: 1, dimension: 'support', severity: 'suggestion', targetId: c.o1, note: '缺口 B' },
            ],
          },
        }, 'review', SID)
        await expectRejected(reply, 'invalid_params')
        if (!reply.ok) expect(reply.error.message).toContain('rv-1')
        // 整批不落盘：两条均未落
        expect(c.state().review?.entries ?? []).toHaveLength(0)
        // 跨调用重试批与已落库条目同 (round, id) = 幂等 upsert（崩溃重试合法路径），不拦
        await expectOk(h.svc.mutate({
          action: 'review-append',
          params: { canvasId: c.canvasId, round: 1, entries: [{ id: 'rv-1', round: 1, dimension: 'completeness', severity: 'must-fix', targetId: c.q1, note: '缺口 A 修订' }] },
        }, 'review', SID))
        expect(c.state().review?.entries).toHaveLength(1)
        expect(c.state().review?.entries[0]?.note).toBe('缺口 A 修订')
      } finally {
        h.dispose()
      }
    })

    it('直写 ≡ 重放：R1 与 R2 条目异 id 共存经 events.jsonl 重建后一致（跨轮条目累积是设计内形态）', async () => {
      const h = makeService()
      try {
        const c = await growCanvas(h.svc, await createCanvas(h.svc))
        await advanceToR2WithResolvedR1(h, c.canvasId, c.q1)
        await expectOk(h.svc.mutate({
          action: 'review-append',
          params: { canvasId: c.canvasId, round: 2, entries: [{ id: 'rv-r2-1', round: 2, dimension: 'support', severity: 'must-fix', targetId: c.q1, note: 'R2 新缺口' }] },
        }, 'review', SID))
        const directWrite: CanvasState = h.svc.readState(c.canvasId, SID)
        expect(directWrite.review?.entries.map((e) => `${e.round}:${e.id}`)).toEqual(['1:rv-1', '2:rv-r2-1'])
        const reborn = new CanvasService({ dataDir: h.dir, generateId: (): string => 'replay-unused-id' })
        try {
          expect(reborn.readState(c.canvasId, SID)).toEqual(directWrite)
        } finally {
          reborn.dispose()
        }
      } finally {
        h.dispose()
      }
    })
  })

  describe('支撑度写回（概念 §2.4：边的缺陷经支撑度表达——review-append 附带评价）', () => {
    /** 标准形态：growCanvas 的边 id 确定性派生（e-<子节点 id>）；e-o1 = q1 →(resolve) o1 主干边。 */
    const TRUNK_EDGE = 'e-o1'

    async function appendEntry(
      svc: CanvasService,
      canvasId: string,
      entry: Record<string, unknown>,
    ): ReturnType<CanvasService['mutate']> {
      return await svc.mutate({
        action: 'review-append',
        params: { canvasId, round: 2, entries: [{ id: 're1', round: 2, dimension: 'support', severity: 'must-fix', targetId: TRUNK_EDGE, note: '悬空断言', ...entry }] },
      }, 'review', SID)
    }

    it('主干边 gap 评价（附清单）→ edge.support 落 rating/gaps/round（round 按报告轮次溯源）', async () => {
      const h = makeService()
      try {
        const c = await growCanvas(h.svc, await createCanvas(h.svc))
        const reply = await appendEntry(h.svc, c.canvasId, { supportRating: 'gap', supportGaps: ['缺性能基准论据', '缺迁移成本论据'] })
        expect(reply.ok).toBe(true)
        const edge = c.state().edges.find((e) => e.id === TRUNK_EDGE)
        expect(edge?.support).toEqual({ rating: 'gap', gaps: ['缺性能基准论据', '缺迁移成本论据'], round: 2 })
        // 报告条目留输入原文（评价结果在边上，条目承载过程——图与报告分界）
        expect(c.state().review?.entries[0]?.supportRating).toBe('gap')
      } finally {
        h.dispose()
      }
    })

    it('主干边 sufficient / invalid 评价（无清单）→ edge.support 落 rating + round', async () => {
      const h = makeService()
      try {
        const c = await growCanvas(h.svc, await createCanvas(h.svc))
        expect((await appendEntry(h.svc, c.canvasId, { id: 're1', supportRating: 'sufficient' })).ok).toBe(true)
        expect(c.state().edges.find((e) => e.id === TRUNK_EDGE)?.support).toEqual({ rating: 'sufficient', round: 2 })
        expect((await appendEntry(h.svc, c.canvasId, { id: 're1', supportRating: 'invalid' })).ok).toBe(true)
        expect(c.state().edges.find((e) => e.id === TRUNK_EDGE)?.support).toEqual({ rating: 'invalid', round: 2 })
      } finally {
        h.dispose()
      }
    })

    it('非主干边携带评价 → invalid_params（论证边不评级——裁决点 R3）', async () => {
      const h = makeService()
      try {
        const c = await growCanvas(h.svc, await createCanvas(h.svc))
        // argue 边：argument 节点 a1 → o1（边 id = e-a1）
        await expectOk(h.svc.mutate({
          action: 'grow',
          params: { canvasId: c.canvasId, batch: [{ id: 'a1', type: 'argument', content: '成本主张', attachTo: c.o1, edge: 'argue', edgePolarity: 'object' }], reason: '补反论据' },
        }, 'agent', SID))
        await expectRejected(appendEntry(h.svc, c.canvasId, { targetId: 'e-a1', supportRating: 'gap', supportGaps: ['g'] }), 'invalid_params')
      } finally {
        h.dispose()
      }
    })

    it('节点 id 携带评价 → invalid_params（支撑度只评价主干边）', async () => {
      const h = makeService()
      try {
        const c = await growCanvas(h.svc, await createCanvas(h.svc))
        await expectRejected(appendEntry(h.svc, c.canvasId, { targetId: c.q1, supportRating: 'sufficient' }), 'invalid_params')
      } finally {
        h.dispose()
      }
    })

    it('gap 未附清单 → invalid_params（「有缺口附清单」词条语义；重放 / WS 直连不经 marker 守卫，runtime 是唯一防线）', async () => {
      const h = makeService()
      try {
        const c = await growCanvas(h.svc, await createCanvas(h.svc))
        await expectRejected(appendEntry(h.svc, c.canvasId, { supportRating: 'gap' }), 'invalid_params')
        await expectRejected(appendEntry(h.svc, c.canvasId, { supportRating: 'gap', supportGaps: [] }), 'invalid_params')
        // 拒绝 = 整批无部分写入（原子事务）：边与条目均未落
        expect(c.state().edges.find((e) => e.id === TRUNK_EDGE)?.support).toBeUndefined()
        expect(c.state().review?.entries ?? []).toHaveLength(0)
      } finally {
        h.dispose()
      }
    })

    it('sufficient / invalid 夹带清单 → invalid_params（契约守卫反向规则的 runtime 同款防线：WS 直连不经 marker 守卫）', async () => {
      const h = makeService()
      try {
        const c = await growCanvas(h.svc, await createCanvas(h.svc))
        await expectRejected(appendEntry(h.svc, c.canvasId, { supportRating: 'sufficient', supportGaps: ['多余清单'] }), 'invalid_params')
        await expectRejected(appendEntry(h.svc, c.canvasId, { supportRating: 'invalid', supportGaps: ['多余清单'] }), 'invalid_params')
        // 拒绝 = 无写入：非 gap 评价不得把清单落上边
        expect(c.state().edges.find((e) => e.id === TRUNK_EDGE)?.support).toBeUndefined()
        expect(c.state().review?.entries ?? []).toHaveLength(0)
      } finally {
        h.dispose()
      }
    })

    it('不带评价的条目 → 边 support 不动（既有路径零回归）', async () => {
      const h = makeService()
      try {
        const c = await growCanvas(h.svc, await createCanvas(h.svc))
        expect((await appendEntry(h.svc, c.canvasId, {})).ok).toBe(true)
        expect(c.state().edges.find((e) => e.id === TRUNK_EDGE)?.support).toBeUndefined()
        expect(c.state().review?.entries).toHaveLength(1)
      } finally {
        h.dispose()
      }
    })

    it('直写 ≡ 重放：支撑度经 review-append 事件重放恢复（round 溯源保持）', async () => {
      const h = makeService()
      try {
        const c = await growCanvas(h.svc, await createCanvas(h.svc))
        expect((await appendEntry(h.svc, c.canvasId, { supportRating: 'gap', supportGaps: ['缺论据'] })).ok).toBe(true)
        const directWrite: CanvasState = h.svc.readState(c.canvasId, SID)
        const reborn = new CanvasService({ dataDir: h.dir, generateId: (): string => 'replay-unused-id' })
        try {
          const replayed = reborn.readState(c.canvasId, SID)
          expect(replayed.edges.find((e) => e.id === TRUNK_EDGE)?.support).toEqual({ rating: 'gap', gaps: ['缺论据'], round: 2 })
          expect(replayed).toEqual(directWrite)
        } finally {
          reborn.dispose()
        }
      } finally {
        h.dispose()
      }
    })
  })
})

// ════════════════ 来源: canvas-state-machine.test.ts ════════════════

describe('canvas-state-machine', () => {
  const ALL_LIFECYCLES: readonly CanvasNodeLifecycle[] = ['draft', 'under-review', 'passed', 'rejected', 'shelved']

  const LEGAL: ReadonlyArray<readonly [CanvasNodeLifecycle, CanvasNodeLifecycle]> = [
    ['draft', 'under-review'],
    ['draft', 'shelved'],
    ['under-review', 'passed'],
    ['under-review', 'rejected'],
    ['under-review', 'shelved'],
    ['rejected', 'draft'],
    ['shelved', 'draft'],
  ]

  /**
   * 合法边查询（期望源 = 机器声明的表行静态派生，独立于 transition 判定路径——
   * 两侧不同源，穷举对拍才设防）。
   */
  function isLegalTransition(from: CanvasNodeLifecycle, to: CanvasNodeLifecycle): boolean {
    return canvasLifecycleMachine.definition.transitions.some((row) => {
      const froms = Array.isArray(row.from) ? row.from : [row.from]
      return froms.includes(from) && row.to === to
    })
  }

  interface Scenario { // oe-exempt:20261015:framework:画布域类型契约（数据形状/端口/测试 harness，非抽象接口单实现）
    canvasId: string
    nodeIdByLifecycle: Map<CanvasNodeLifecycle, string>
  }

  /** 构造画布并把 5 个节点分别推进到 5 个生命周期态（穷举各 from 态的出发前置）。 */
  async function buildScenario(svc: CanvasService): Promise<Scenario> {
    const c = await growCanvas(svc, await createCanvas(svc), { o1Dispatchable: true })
    const byLifecycle = new Map<CanvasNodeLifecycle, string>()
    byLifecycle.set('draft', c.o1)
    expect((await svc.mutate({ action: 'patch', params: { canvasId: c.canvasId, nodeId: c.o2, criterias: ['c'], reason: '补判据' } }, 'user', SID)).ok).toBe(true)
    expect((await svc.mutate({ action: 'transition', params: { canvasId: c.canvasId, nodeId: c.o2, to: 'under-review', reason: '提案' } }, 'agent', SID)).ok).toBe(true)
    byLifecycle.set('under-review', c.o2)
    expect((await svc.mutate({ action: 'transition', params: { canvasId: c.canvasId, nodeId: c.q1, to: 'under-review', reason: '提案' } }, 'agent', SID)).ok).toBe(true)
    expect((await svc.mutate({ action: 'transition', params: { canvasId: c.canvasId, nodeId: c.q1, to: 'passed', reason: '过审' } }, 'user', SID)).ok).toBe(true)
    byLifecycle.set('passed', c.q1)
    expect((await svc.mutate({ action: 'grow', params: { canvasId: c.canvasId, batch: [
      { id: 'q-rej', type: 'question', content: '待否决', attachTo: c.rootId, edge: 'decompose' },
      { id: 'q-shl', type: 'question', content: '待搁置', attachTo: c.rootId, edge: 'decompose' },
    ], reason: '状态机场景' } }, 'agent', SID)).ok).toBe(true)
    expect((await svc.mutate({ action: 'transition', params: { canvasId: c.canvasId, nodeId: 'q-rej', to: 'under-review', reason: '提案' } }, 'agent', SID)).ok).toBe(true)
    expect((await svc.mutate({ action: 'transition', params: { canvasId: c.canvasId, nodeId: 'q-rej', to: 'rejected', rejection: { reason: '否决理由' }, reason: '否决' } }, 'user', SID)).ok).toBe(true)
    byLifecycle.set('rejected', 'q-rej')
    expect((await svc.mutate({ action: 'transition', params: { canvasId: c.canvasId, nodeId: 'q-shl', to: 'shelved', reason: '暂缓' } }, 'user', SID)).ok).toBe(true)
    byLifecycle.set('shelved', 'q-shl')
    return { canvasId: c.canvasId, nodeIdByLifecycle: byLifecycle }
  }

  describe('机器声明（canvasLifecycleMachine）与合法集合一致', () => {
    it('表内恰 7 条合法转移，表外全部禁止（含 5 条自转移）', () => {
      const legalPairs = new Set(LEGAL.map(([f, t]) => `${f}->${t}`))
      let legalCount = 0
      for (const from of ALL_LIFECYCLES) {
        for (const to of ALL_LIFECYCLES) {
          const allowed = isLegalTransition(from, to)
          expect(allowed).toBe(legalPairs.has(`${from}->${to}`))
          if (allowed) legalCount += 1
        }
      }
      expect(legalCount).toBe(7)
      // 词表形状完整：5 态全在状态词表；passed 是唯一终态（无出边吸收）
      expect([...canvasLifecycleMachine.states].sort()).toEqual([...ALL_LIFECYCLES].sort())
      expect(canvasLifecycleMachine.terminalStates).toEqual(['passed'])
    })

    it('表外转移抛既有 CanvasDomainError（类型保形：isCanvasDomainError 命中 + 错误码 + recover 指引）', () => {
      let caught: unknown
      try {
        canvasLifecycleMachine.transition('rejected', 'passed')
      } catch (e) {
        caught = e
      }
      expect(isCanvasDomainError(caught), 'errorFactory 须构造 CanvasDomainError 实例（消费方 instanceof 分类依赖）').toBe(true)
      if (isCanvasDomainError(caught)) {
        expect(caught.detail.code).toBe('lifecycle_transition_illegal')
        expect(caught.detail.recover.length).toBeGreaterThan(0)
        expect(caught.detail.message).toContain('rejected')
        expect(caught.detail.message).toContain('passed')
      }
    })
  })

  // 基建穷举生成组（@zhushanwen/state-machine/testing）——5 态 × 5 事件全组合：
  // 7 组合断言次态、18 组合断言表外 throw（含 passed 终态吸收）。
  generateTableTests(canvasLifecycleMachine)

  describe('经 mutate 的行为级穷举（25 组合全表，每组合独立画布）', () => {
    it('合法 7 条转移成功，落地 lifecycle 与 StateTransitioned 事件', async () => {
      for (const [from, to] of LEGAL) {
        const h = makeService()
        try {
          const s = await buildScenario(h.svc)
          const id = s.nodeIdByLifecycle.get(from) as string
          const reply = await h.svc.mutate({
            action: 'transition',
            params: {
              canvasId: s.canvasId,
              nodeId: id,
              to,
              // 否决记录是 to='rejected' 的强制前置（契约与领域校验）——穷举该转移时补上
              rejection: to === 'rejected' ? { reason: `穷举否决 ${from}→${to}` } : undefined,
              reason: `穷举 ${from}→${to}`,
            },
          }, 'user', SID)
          expect(reply.ok, `${from}→${to} 应合法`).toBe(true)
          if (reply.ok) expect(reply.evType).toBe('StateTransitioned')
          const node = h.svc.readState(s.canvasId, SID).nodes.find((n) => n.id === id)
          expect(node?.lifecycle).toBe(to)
        } finally {
          h.dispose()
        }
      }
    })

    it('非法 18 条组合（含 5 条自转移）全部 lifecycle_transition_illegal 且带恢复动作', async () => {
      for (const from of ALL_LIFECYCLES) {
        for (const to of ALL_LIFECYCLES) {
          if (isLegalTransition(from, to)) continue
          const h = makeService()
          try {
            const s = await buildScenario(h.svc)
            const id = s.nodeIdByLifecycle.get(from) as string
            const reply = await h.svc.mutate({ action: 'transition', params: { canvasId: s.canvasId, nodeId: id, to, reason: `穷举非法 ${from}→${to}` } }, 'user', SID)
            expect(reply.ok, `${from}→${to} 应非法`).toBe(false)
            if (!reply.ok) {
              expect(reply.error.code).toBe('lifecycle_transition_illegal')
              expect(reply.error.recover.length).toBeGreaterThan(0)
            }
          } finally {
            h.dispose()
          }
        }
      }
    })

    it('根节点豁免：根不可转 shelved / rejected（根豁免先于转移表）', async () => {
      const h = makeService()
      try {
        const c = await createCanvas(h.svc)
        for (const to of ['shelved', 'rejected'] as const) {
          const reply = await h.svc.mutate({ action: 'transition', params: { canvasId: c.canvasId, nodeId: c.rootId, to, reason: '根搁置尝试' } }, 'user', SID)
          expect(reply.ok, `根→${to} 应被根豁免拦截`).toBe(false)
          if (!reply.ok) expect(reply.error.code).toBe('lifecycle_transition_illegal')
        }
        // 根可走表内合法路径：draft → under-review
        expect((await h.svc.mutate({ action: 'transition', params: { canvasId: c.canvasId, nodeId: c.rootId, to: 'under-review', reason: '根提案' } }, 'agent', SID)).ok).toBe(true)
      } finally {
        h.dispose()
      }
    })

    it('派发维度正交：dispatch 不改 lifecycle；dispatched 后 patch 无门槛（D8）', async () => {
      const h = makeService()
      try {
        const c = await growCanvas(h.svc, await createCanvas(h.svc), { o1Dispatchable: true })
        expect((await h.svc.mutate({ action: 'patch', params: { canvasId: c.canvasId, nodeId: c.o1, criterias: ['c'], reason: '判据' } }, 'user', SID)).ok).toBe(true)
        expect((await h.svc.mutate({ action: 'transition', params: { canvasId: c.canvasId, nodeId: c.o1, to: 'under-review', reason: '提案' } }, 'agent', SID)).ok).toBe(true)
        expect((await h.svc.mutate({ action: 'transition', params: { canvasId: c.canvasId, nodeId: c.o1, to: 'passed', reason: '过审' } }, 'user', SID)).ok).toBe(true)
        expect((await h.svc.mutate({ action: 'dispatch', params: { canvasId: c.canvasId, nodeId: c.o1, pointer: 'p1' } }, 'user', SID)).ok).toBe(true)
        let node = h.svc.readState(c.canvasId, SID).nodes.find((n) => n.id === c.o1)
        expect(node?.lifecycle).toBe('passed')
        expect(node?.dispatch?.pointer).toBe('p1')
        expect((await h.svc.mutate({ action: 'patch', params: { canvasId: c.canvasId, nodeId: c.o1, content: '修订', reason: '派发后修订' } }, 'user', SID)).ok).toBe(true)
        node = h.svc.readState(c.canvasId, SID).nodes.find((n) => n.id === c.o1)
        expect(node?.dispatch?.pointer).toBe('p1')
        expect(node?.lifecycle).toBe('passed')
      } finally {
        h.dispose()
      }
    })
  })
})

// ======================================================================
// ← test/recent-workspaces-real.test.ts
// ======================================================================

const writeFileSyncMock = vi.mocked(fs.writeFileSync)

describe('T1.10 (integration real): 数据目录与 pi 隔离 + 真实落盘', () => {
  let tmpConfigDir: string

  afterEach(() => {
    if (tmpConfigDir) {
      fs.rmSync(tmpConfigDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
    // writeFileSync 默认委托真实实现；mockClear 只清调用记录，不动默认实现
    writeFileSyncMock.mockClear()
  })

  it('getConfigDir() 返回值不含 pi 数据目录路径（.pi/agent 或 pi/agent）', () => {
    const dir = getConfigDir()
    // NFR 核心：taiji 数据根与系统 pi 的 ~/.pi/agent 隔离（ADR-0009）。
    // 注意：getPiAgentDir() 返回 <dataDir>/pi/agent 含该子串是正常的，
    // 这里断言的是数据根 getConfigDir() 本身不是 pi 数据目录。
    expect(dir).not.toContain('.pi/agent')
    expect(dir).not.toContain('pi/agent')
  })

  it('真实文件系统：record + flushAll → recent-workspaces.json 落盘且内容正确', () => {
    tmpConfigDir = fs.mkdtempSync(join(os.tmpdir(), 'rws-real-t110-'))
    const cwd = join(tmpConfigDir, 'project-alpha')

    // 用真实 configDir 构造 store；writeFileSync 默认委托真实实现 → 真实落盘
    const store = new RecentWorkspacesStore(tmpConfigDir)
    store.record(cwd)
    store.flushAll() // 触发真实 atomicWrite（temp + rename）

    const filePath = join(tmpConfigDir, 'recent-workspaces.json')
    // 端到端：真实文件存在
    expect(fs.existsSync(filePath)).toBe(true)

    // 读回内容，解析后含刚子代理的 cwd（端到端验证落盘正确）
    const raw = fs.readFileSync(filePath, 'utf-8')
    const records = JSON.parse(raw) as Array<{ cwd: string }>
    expect(records.some(r => r.cwd === cwd)).toBe(true)
  })
})

describe('E1/E2 (W0/W1 integration real): persist 失败不 crash + dirname 落盘', () => {
  let tmpDir: string

  afterEach(() => {
    if (tmpDir) {
      // 只读目录无法 rmSync，先恢复权限
      try { fs.chmodSync(tmpDir, 0o755) } catch { /* 已删或权限已恢复 */ }
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  // E1: W0 端到端 — 只读目录（模拟盘满/权限）下 flushAll 不 crash + console.error
  it('E1: 只读目录下子代理 + flushAll 不抛异常且记 console.error（W0 真实集成）', () => {
    tmpDir = fs.mkdtempSync(join(os.tmpdir(), 'rws-real-e1-'))
    const cwd = join(tmpDir, 'project')
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    const store = new RecentWorkspacesStore(tmpDir)
    store.record(cwd)

    // 先正常 flush 一次创建目录+文件（后续 chmod 只读后 atomicWrite 走 writeFileSync(tmp) 失败）
    store.flushAll()
    errorSpy.mockClear()

    // 设为只读，模拟盘满/权限不足
    fs.chmodSync(tmpDir, 0o444)

    // 再子代理新 cwd + flushAll → atomicWrite 内 writeFileSync(tmp) 遭 EACCES 失败
    store.record(join(tmpDir, 'project-2'))
    expect(() => store.flushAll()).not.toThrow()
    // W0：console.error 记录了 flush 失败（非 crash）
    expect(errorSpy).toHaveBeenCalled()

    errorSpy.mockRestore()

    // cleanup：恢复权限 + flushAll 成功清 dirty，避免 W0 catch 内 scheduleFlush 的
    // 重试 timer 在测试结束后泄漏到下一个 it（pending timer 到点时 dirty 为空 → no-op）
    fs.chmodSync(tmpDir, 0o755)
    store.flushAll()
  })

  // E2: W1 端到端 — dirname 路径推导在真实文件系统正常落盘（回归保护）
  it('E2: record + flushAll 落盘到 configDir/recent-workspaces.json（dirname 路径推导验证）', () => {
    tmpDir = fs.mkdtempSync(join(os.tmpdir(), 'rws-real-e2-'))
    const cwd = join(tmpDir, 'project-dn')

    const store = new RecentWorkspacesStore(tmpDir)
    store.record(cwd)
    store.flushAll()

    const filePath = join(tmpDir, 'recent-workspaces.json')
    expect(fs.existsSync(filePath)).toBe(true)
    const raw = fs.readFileSync(filePath, 'utf-8')
    const records = JSON.parse(raw) as Array<{ cwd: string }>
    expect(records.some(r => r.cwd === cwd)).toBe(true)
  })
})

describe('T1.11 (integration real): atomicWrite temp+rename 原子性', () => {
  let tmpDir: string

  afterEach(() => {
    if (tmpDir) {
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
    // 场景 A 用 mockImplementationOnce，调用后自动回退到默认（委托真实实现）；
    // 这里只清调用记录。不动默认实现。
    writeFileSyncMock.mockClear()
  })

  it('场景 A（崩溃保护）：写 tmp 阶段抛错 → 主文件不被污染', () => {
    tmpDir = fs.mkdtempSync(join(os.tmpdir(), 'rws-real-t111a-'))
    const filePath = join(tmpDir, 'target.json')
    const payload = '{"version":1}'

    // 只让 writeFileSync（写 tmp 阶段）抛错；
    // renameSync / existsSync 保持真实（vi.mock 工厂里 importActual 展开）。
    writeFileSyncMock.mockImplementationOnce(() => {
      throw new Error('simulated crash mid-write')
    })

    // atomicWrite 在写 tmp 时抛错（rename 阶段不会到达）
    expect(() => atomicWrite(filePath, payload)).toThrow('simulated crash mid-write')

    // NFR 核心：主文件不存在（半成品没有污染主文件）。
    // 残留 tmp 是否存在不强制（这里 writeFileSync 抛错，未真实落盘 tmp）。
    expect(fs.existsSync(filePath)).toBe(false)
  })

  it('场景 B（正常原子完成）：atomicWrite 后主文件内容正确且 tmp 已清', () => {
    tmpDir = fs.mkdtempSync(join(os.tmpdir(), 'rws-real-t111b-'))
    const filePath = join(tmpDir, 'target.json')
    const payload = '{"records":[]}'

    atomicWrite(filePath, payload)

    // 主文件存在且内容正确
    expect(fs.existsSync(filePath)).toBe(true)
    expect(fs.readFileSync(filePath, 'utf-8')).toBe(payload)

    // tmp 文件已被 rename 掉（原子完成的副产物）
    expect(fs.existsSync(`${filePath}.tmp`)).toBe(false)
  })
})


// ======================================================================
// ← src/services/workspace/__tests__/recent-workspaces-store.test.ts（pin 语义）
// ======================================================================

describe('RecentWorkspacesStore pin 语义', () => {
  let configDir: string

  function makeStore(): RecentWorkspacesStore {
    return new RecentWorkspacesStore(configDir)
  }

  beforeEach(() => {
    fsMockState.workspaceStoreMode = true
    configDir = mkdtempSync(join(tmpdir(), 'recent-workspaces-test-'))
  })

  afterEach(() => {
    // maxRetries：teardown 递归删除与在途异步写竞争时一次瞬态失败即抛（ENOTEMPTY flake，
    // 教训 commit d9ad39cb）——rmSync 默认 maxRetries=0，显式带重试。
    rmSync(configDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    fsMockState.workspaceStoreMode = false
  })

  it('setPinned 翻转 pinned 标记，list() 中 pinned 条目置前', () => {
    const store = makeStore()
    store.record('/a')
    store.record('/b')

    expect(store.setPinned('/b', true)).toBe(true)
    expect(store.list().map((r) => r.cwd)).toEqual(['/b', '/a'])
    expect(store.list()[0].pinned).toBe(true)

    expect(store.setPinned('/b', false)).toBe(true)
    // unpin 后回到最近使用排序（两子代理同毫秒时序不稳定，只断言成员与 pinned 清除）
    const after = store.list()
    expect(after.map((r) => r.cwd).sort()).toEqual(['/a', '/b'])
    expect(after.every((r) => !r.pinned)).toBe(true)
  })

  it('pinned 条目豁免 LRU 淘汰：record 7 条后未 pinned 的最新 6 条保留，pinned 恒在', () => {
    const store = makeStore()
    // pin 最旧的条目
    store.record('/pinned-old')
    store.record('/r1')
    store.setPinned('/pinned-old', true)
    // 再子代理 6 条（总未 pinned 条数达 7 > 6 → 淘汰未 pinned 最旧者 /r1）
    for (const cwd of ['/r2', '/r3', '/r4', '/r5', '/r6', '/r7']) store.record(cwd)

    const cwds = store.list().map((r) => r.cwd)
    expect(cwds).toContain('/pinned-old') // pinned 豁免淘汰
    expect(cwds).not.toContain('/r1') // 未 pinned 最旧者被淘汰
    expect(cwds).toContain('/r7') // 未 pinned 最新者保留
    expect(store.list().filter((r) => !r.pinned)).toHaveLength(6) // 未 pinned 区保持 ≤6
  })

  it('未 pinned 区独立上限：pinned 条目不挤占最近区名额', () => {
    const store = makeStore()
    // pin 5 条（达上限）
    for (let i = 0; i < 5; i++) {
      store.record(`/p${i}`)
      store.setPinned(`/p${i}`, true)
    }
    // 最近区子代理 6 条
    for (let i = 0; i < 6; i++) store.record(`/r${i}`)

    const list = store.list()
    expect(list.filter((r) => r.pinned)).toHaveLength(5)
    expect(list.filter((r) => !r.pinned)).toHaveLength(6)
    expect(list[0].pinned).toBe(true) // pinned 置前
  })

  it('pin 上限 5：第 6 个 pin 拒绝（返回 false，列表不变）', () => {
    const store = makeStore()
    for (let i = 0; i < 5; i++) {
      store.record(`/p${i}`)
      expect(store.setPinned(`/p${i}`, true)).toBe(true)
    }
    store.record('/r0')
    expect(store.setPinned('/r0', true)).toBe(false)
    expect(store.list().find((r) => r.cwd === '/r0')?.pinned).toBeFalsy()
  })

  it('setPinned 条目不存在 → no-op 生效（返回 true，不抛）', () => {
    const store = makeStore()
    expect(store.setPinned('/not-exist', true)).toBe(true)
    expect(store.list()).toHaveLength(0)
  })

  it('子代理已 pinned 条目保留 pinned 标记（合并写，重录不因 set 整值替换失固定）', () => {
    const store = makeStore()
    store.record('/a')
    store.record('/b')
    expect(store.setPinned('/a', true)).toBe(true)

    // 用户再次选用已固定目录：子代理刷新 lastUsedAt/label，pinned 标记不被抹掉
    store.record('/a')

    const again = store.list().find((r) => r.cwd === '/a')
    expect(again?.pinned).toBe(true)
    expect(again?.label).toBe('a')
    expect(store.list()[0].cwd).toBe('/a') // pinned 置前
  })
})

// ======================================================================
// ← src/services/workspace/__tests__/recent-workspaces-store.test.ts（store 行为）
// ======================================================================

describe('recent-workspaces-store', () => {
  const mockedAtomicWrite = vi.mocked(atomicWrite)
  const mockedReadFileSync = vi.mocked(readFileSync)
  const mockedExistsSync = vi.mocked(existsSync)
  const mockedMkdirSync = vi.mocked(mkdirSync)

  const TEST_CONFIG_DIR = '/home/user/.taiji'

  describe('RecentWorkspacesStore', () => {
    let store: RecentWorkspacesStore

    beforeEach(() => {
      fsMockState.workspaceStoreMode = true
      vi.useFakeTimers()
      vi.clearAllMocks()
      // 默认：文件不存在（首启场景）
      mockedExistsSync.mockReturnValue(false)
      mockedReadFileSync.mockImplementation(() => {
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
      })
      store = new RecentWorkspacesStore(TEST_CONFIG_DIR)
    })

    afterEach(() => {
      vi.useRealTimers()
      fsMockState.workspaceStoreMode = false
    })

    // ── T1.1: record 3 个 cwd → list 返 3 条倒序 ──────────────────

    it('T1.1: record 3 cwd → list returns 3 records in reverse order', () => {
      store.record('/project/a')
      vi.advanceTimersByTime(10)
      store.record('/project/b')
      vi.advanceTimersByTime(10)
      store.record('/project/c')

      const list = store.list()
      expect(list).toHaveLength(3)
      // 倒序：最新的在前
      expect(list[0].cwd).toBe('/project/c')
      expect(list[1].cwd).toBe('/project/b')
      expect(list[2].cwd).toBe('/project/a')
      expect(list[0].label).toBe('c')
      expect(list[1].label).toBe('b')
      expect(list[2].label).toBe('a')
    })

    // ── T1.2: MAX_RECORDS=6 后，7 个 cwd → 淘汰最旧保 6（INV-2，W1 改 10→6）──────────────────

    it('T1.2: 7 cwd → evicts oldest, keeps 6 (INV-2, W1 MAX_RECORDS 10→6)', () => {
      for (let i = 1; i <= 7; i++) {
        store.record(`/project/dir-${i}`)
        vi.advanceTimersByTime(10)
      }

      const list = store.list()
      expect(list).toHaveLength(6)
      // 最旧的 dir-1 被淘汰
      expect(list.find(r => r.cwd === '/project/dir-1')).toBeUndefined()
      // 最新的 dir-7 在首位
      expect(list[0].cwd).toBe('/project/dir-7')
    })

    // ── T1.3: 同 cwd 多次 → 不重复（INV-3）───────────────────────

    it('T1.3: same cwd recorded multiple times → no duplicate (INV-3)', () => {
      store.record('/project/same')
      vi.advanceTimersByTime(10)
      store.record('/project/same')
      vi.advanceTimersByTime(10)
      store.record('/project/other')
      vi.advanceTimersByTime(10)
      store.record('/project/same')

      const list = store.list()
      expect(list).toHaveLength(2)
      // 更新后的 same 在首位
      expect(list[0].cwd).toBe('/project/same')
      expect(list[1].cwd).toBe('/project/other')
    })

    // ── T1.4: cwd 空串静默跳过（INV-1 双层检查）───────────────────

    it('T1.4: empty string cwd silently skipped (INV-1)', () => {
      store.record('')
      store.record('   ')

      expect(store.list()).toHaveLength(0)
    })

    // ── T1.5: 文件不存在首启 → list 返 [] 不抛 ────────────────────

    it('T1.5: file not exist on first launch → list returns [] no throw', () => {
      expect(() => store.list()).not.toThrow()
      expect(store.list()).toEqual([])
    })

    // ── T1.6: 文件损坏非法 JSON → list 返 []（INV-4）───────────────

    it('T1.6: corrupt JSON file → list returns [] (INV-4)', () => {
      mockedReadFileSync.mockReturnValue('not-valid-json{{{')
      mockedExistsSync.mockReturnValue(true)
      // 新建 store 触发 loadPartition
      const corruptStore = new RecentWorkspacesStore(TEST_CONFIG_DIR)
      expect(() => corruptStore.list()).not.toThrow()
      expect(corruptStore.list()).toEqual([])
    })

    // ── T1.7: debounce：record N 次 advance 500ms → atomicWrite 1 次 ─

    it('T1.7: debounce: record N times + advance 500ms → atomicWrite called', () => {
      store.record('/project/a')
      store.record('/project/b')
      store.record('/project/c')

      // debounce 尚未触发
      expect(mockedAtomicWrite).not.toHaveBeenCalled()

      // advance 500ms 触发 flush
      vi.advanceTimersByTime(500)

      // atomicWrite 被调用
      expect(mockedAtomicWrite).toHaveBeenCalled()
      const callCount = mockedAtomicWrite.mock.calls.length

      // 再 advance 不会额外写入（dirty 已清）
      vi.advanceTimersByTime(1000)
      expect(mockedAtomicWrite).toHaveBeenCalledTimes(callCount)
    })

    // ── T1.8: INV-5 路径含 configDir，无硬编码 ────────────────────

    it('T1.8: file path derived from configDir, no hardcoded path (INV-5)', () => {
      store.record('/project/test')
      vi.advanceTimersByTime(500)

      // atomicWrite 应使用 configDir 拼接的路径
      const expectedPath = join(TEST_CONFIG_DIR, 'recent-workspaces.json')
      expect(mockedAtomicWrite).toHaveBeenCalledWith(
        expectedPath,
        expect.any(String),
      )
    })

    it('T1.8b: different configDir → different file path', () => {
      const otherConfigDir = '/tmp/other-config'
      const otherStore = new RecentWorkspacesStore(otherConfigDir)
      otherStore.record('/project/test')
      vi.advanceTimersByTime(500)

      const expectedPath = join(otherConfigDir, 'recent-workspaces.json')
      expect(mockedAtomicWrite).toHaveBeenCalledWith(
        expectedPath,
        expect.any(String),
      )
    })

    // ── W1: persistToFile 用 dirname 推导目录（非手写 substring），修复 Windows 路径 bug ──

    it('W1: persistToFile 用 dirname 推导目录，mkdirSync 收到 configDir 而非空串', () => {
      // existsSync 返 false → persistToFile 走 mkdirSync 分支
      mockedExistsSync.mockReturnValue(false)
      store.record('/project/test')
      vi.advanceTimersByTime(500)

      // dirname(join(configDir, 'recent-workspaces.json')) === configDir
      // 修复前用 substring(0, lastIndexOf('/')) 在 Windows 下得空串
      expect(mockedMkdirSync).toHaveBeenCalledWith(TEST_CONFIG_DIR, { recursive: true })
    })

    // ── W1: loadFromFile 文件损坏（非 ENOENT）→ quarantine 隔离（D1c 对齐，非静默）──

    it('W1: loadFromFile 文件损坏时 quarantine 隔离 + error 日志（非静默、非覆盖）', () => {
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      mockedReadFileSync.mockReturnValue('not-valid-json{{{')
      mockedExistsSync.mockReturnValue(true)

      const corruptStore = new RecentWorkspacesStore(TEST_CONFIG_DIR)
      corruptStore.list()

      // fail-soft 非 fail-silent：quarantineCorruptFile 的隔离日志（error 级）替代旧 warn
      expect(errSpy).toHaveBeenCalledTimes(1)
      const msg = String(errSpy.mock.calls[0]!.join(' '))
      expect(msg).toContain('损坏隔离') // 成功（已隔离至）/ 失败（隔离失败）分支都命中

      errSpy.mockRestore()
    })

    it('W1: loadFromFile ENOENT（首启）静默不 warn', () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
      // 默认 beforeEach 已是 ENOENT 场景
      const freshStore = new RecentWorkspacesStore(TEST_CONFIG_DIR)
      freshStore.list()

      expect(warnSpy).not.toHaveBeenCalled()

      warnSpy.mockRestore()
    })

    // 注：以下这条为 flushAll 的「行为测试」，不占用 NFR 用例 ID。
    // T1.10（数据目录与 pi 隔离）与 T1.11（atomicWrite 原子性）属于 integration(real)
    // NFR 测试，见 recent-workspaces-real.test.ts（用真实文件系统验证）。

    it('flushAll: persists immediately without waiting for debounce', () => {
      store.record('/project/a')
      store.record('/project/b')

      expect(mockedAtomicWrite).not.toHaveBeenCalled()

      store.flushAll()

      expect(mockedAtomicWrite).toHaveBeenCalled()
    })

    // ── W1（MAX_RECORDS 改 6）：边界用例 ─────────────────────────

    it('W1: 6 cwd → keeps all 6（恰达上限不淘汰）', () => {
      for (let i = 1; i <= 6; i++) {
        store.record(`/project/dir-${i}`)
        vi.advanceTimersByTime(10)
      }

      const list = store.list()
      expect(list).toHaveLength(6)
      // 全部保留（dir-1..dir-6），无一淘汰
      expect(list.find(r => r.cwd === '/project/dir-1')).toBeTruthy()
      expect(list.find(r => r.cwd === '/project/dir-6')).toBeTruthy()
    })

    it('W1: 8 cwd → keeps 6（超过上限即淘汰最旧两个，INV-2）', () => {
      for (let i = 1; i <= 8; i++) {
        store.record(`/project/dir-${i}`)
        vi.advanceTimersByTime(10)
      }

      const list = store.list()
      expect(list).toHaveLength(6)
      // 最旧的 dir-1、dir-2 被淘汰
      expect(list.find(r => r.cwd === '/project/dir-1')).toBeUndefined()
      expect(list.find(r => r.cwd === '/project/dir-2')).toBeUndefined()
      // dir-3..dir-8 保留，dir-8 最新在首位
      expect(list[0].cwd).toBe('/project/dir-8')
    })
  })

  // ── 合法文件读路径（真实 fs）：loadFromFile 过滤 homedir / 丢弃非法条目后建 Map ──

  describe('loadFromFile 合法文件（真实 fs）', () => {
    let loadConfigDir: string

    beforeEach(async () => {
      fsMockState.workspaceStoreMode = false
      const realFs = await vi.importActual<typeof import('node:fs')>('node:fs')
      mockedReadFileSync.mockImplementation(realFs.readFileSync as unknown as typeof readFileSync)
      mockedExistsSync.mockImplementation(realFs.existsSync as unknown as typeof existsSync)
      mockedMkdirSync.mockImplementation(realFs.mkdirSync as unknown as typeof mkdirSync)
      loadConfigDir = mkdtempSync(join(tmpdir(), 'recent-workspaces-load-'))
    })

    afterEach(() => {
      rmSync(loadConfigDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
      mockedReadFileSync.mockReset()
      mockedExistsSync.mockReset()
      mockedMkdirSync.mockReset()
    })

    it('T1.12: 合法 recent-workspaces.json → list() 返回正常条目并跳过 homedir 条目', () => {
      const home = os.homedir()
      writeFileSync(
        join(loadConfigDir, 'recent-workspaces.json'),
        JSON.stringify([
          { cwd: '/project/keep', lastUsedAt: 100, label: 'keep' },
          { cwd: home, lastUsedAt: 200, label: 'home' },
          { cwd: '/project/keep2', lastUsedAt: 50, label: 'keep2' },
        ]),
      )

      const loaded = new RecentWorkspacesStore(loadConfigDir)
      const cwds = loaded.list().map((r) => r.cwd)
      expect(cwds).not.toContain(home)
      expect(cwds.sort()).toEqual(['/project/keep', '/project/keep2'])
      expect(loaded.list()[0].cwd).toBe('/project/keep')
    })
  })
})
