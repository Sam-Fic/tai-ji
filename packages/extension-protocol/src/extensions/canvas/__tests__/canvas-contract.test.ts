// canvas-contract.test.ts —— canvas 契约簇合并产物。
// 共同被测业务模块：`src/extensions/canvas/`（marker / matrix / actions / state / errors 契约面）。
// mock 相容：全簇零 vi.mock、零 fake timers。顶层正文按来源包注释分节，it 层名零改动。
//
// 来源：
//   - src/extensions/canvas/__tests__/canvas-schema.test.ts（16 用例，skip 0）
//   - src/extensions/canvas/__tests__/canvas-matrix.test.ts（9 用例，skip 0）
//   - src/extensions/canvas/__tests__/canvas-consistency.test.ts（19 用例，skip 0）
//   - src/extensions/canvas/__tests__/canvas-actions-guards.test.ts（13 用例，skip 0）

import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { CANVAS_MARKER, CANVAS_ACTIONS, CANVAS_MARKER_ACTIONS } from '../marker'
import {
  CANVAS_ACTOR_MATRIX,
  TOOL_ACTION_MAP,
  CANVAS_TOOL_NAMES,
  NON_TOOL_ACTIONS,
  toolOfAction,
  allToolActions,
  allCanvasActions,
  isActionAllowed,
} from '../matrix'
import { ACTION_EVENT_MAP, CANVAS_EVENT_TYPES } from '../state'
import type { CanvasState, CanvasListEntry, ReviewReport, CanvasEventType } from '../state'
import { CANVAS_ERROR_CODES, CANVAS_ERROR_RECOVERY, canvasError } from '../errors'
import {
  isCanvasMarkerRequest,
  isCanvasPatchParams,
  isCanvasSelectParams,
  isCanvasTransitionParams,
  isCanvasExportParams,
  isCanvasReadParams,
  isCanvasEnterParams,
  isArgumentMateriality,
  isArgumentPolarity,
} from '../actions'
import type {
  CanvasAction,
  CanvasActor,
  CanvasMarkerRequest,
  CanvasMutateRequest,
  CanvasMutateReply,
  CanvasListReply,
} from '../actions'


// ======== 来源：canvas-schema.test.ts ========

/**
 * U1 契约验收 ①：schema 往返。
 *
 * 形状即契约：extension / runtime / renderer 三侧按此序列化（wire JSON 与
 * canvas.json 落盘共用形状）——本组测试锁定「可实例化 + JSON 往返无损」；
 * 时间字段一律 ISO string（无 Date），往返全等是构造性要求。
 */
describe('U1 schema 往返：CanvasState 全量快照', () => {
  /** 全字段实例（覆盖每个 per-type 可选字段——schema 完备性锚）。 */
  const fullState: CanvasState = {
    canvasId: 'cv-01',
    ownerSessionId: 'sid-owner',
    name: '多引擎支持怎么落地',
    root: {
      nodeId: 'n-root',
      statement: 'taiji 多引擎支持怎么落地',
      criterias: ['每个执行叶子可独立进入 tech-design-wf T1'],
      scopeExclusions: ['引擎运行时稳定性问题'],
      confirmed: true,
    },
    direction: { direction: 'top-down', reason: '目标清晰', decidedAt: '2026-10-14T00:00:00.000Z' },
    nodes: [
      {
        id: 'n-root',
        type: 'question',
        content: '根问题',
        lifecycle: 'under-review',
        createdAt: '2026-10-14T00:00:00.000Z',
      },
      {
        id: 'o1',
        type: 'option',
        content: '混合形态',
        lifecycle: 'passed',
        selected: true,
        selectionReason: '长期成本最优',
        dispatchable: true,
        criterias: ['需求卡可导出'],
        dispatch: { pointer: 'docs/design/xxx.md', dispatchedAt: '2026-10-14T01:00:00.000Z' },
        createdAt: '2026-10-14T00:10:00.000Z',
      },
      {
        id: 'o2',
        type: 'option',
        content: '单引擎扩展',
        lifecycle: 'rejected',
        rejection: { reason: '成本高', reviveCondition: '混合形态被否决时' },
        createdAt: '2026-10-14T00:11:00.000Z',
      },
      {
        id: 'a1',
        type: 'argument',
        content: '已有两引擎并存先例',
        lifecycle: 'passed',
        polarity: 'support',
        materiality: 'fact',
        factVerified: true,
        createdAt: '2026-10-14T00:12:00.000Z',
      },
      {
        id: 'c1',
        type: 'constraint',
        content: '不引入原生模块',
        lifecycle: 'draft',
        createdAt: '2026-10-14T00:13:00.000Z',
      },
    ],
    edges: [
      { id: 'e1', type: 'decompose', from: 'n-root', to: 'o1' },
      {
        id: 'e2',
        type: 'resolve',
        from: 'n-root',
        to: 'o2',
        support: { rating: 'gap', gaps: ['缺迁移方案'], round: 1 },
      },
      { id: 'e3', type: 'argue', from: 'a1', to: 'e1', polarity: 'support' },
    ],
    comments: [
      {
        id: 'cm1',
        anchorId: 'o1',
        text: '独立窗口会被挤占吗',
        status: 'responded',
        response: { disposition: 'adopted', note: '补浮层形态候选' },
        createdAt: '2026-10-14T00:20:00.000Z',
      },
    ],
    dirtyPaths: ['o1', 'n-root'],
    review: null,
    converged: false,
    // canvas.get reply 查询侧派生（wire 形状分叉唯一字段——快照与 marker 工具结果不携带）
    activeBindings: 1,
    createdAt: '2026-10-14T00:00:00.000Z',
    updatedAt: '2026-10-14T01:00:00.000Z',
  }

  it('U1 全字段 CanvasState 可实例化且 JSON 往返无损', () => {
    const round = JSON.parse(JSON.stringify(fullState)) as CanvasState
    expect(round).toEqual(fullState)
  })

  it('U1 review 聚合（ReviewReport 全字段）可实例化且 JSON 往返无损', () => {
    const report: ReviewReport = {
      status: 'max-rounds',
      round: 3,
      maxRounds: 3,
      lastRunRound: 3,
      entries: [
        {
          id: 're1',
          round: 1,
          dimension: 'completeness',
          severity: 'must-fix',
          targetId: 'o2',
          note: '缺迁移方案',
          resolution: { disposition: 'accepted', by: 'agent', note: '已补 patch' },
        },
        {
          id: 're2',
          round: 1,
          dimension: 'depth',
          severity: 'suggestion',
          targetId: 'e1',
          note: '分支过浅',
          supportRating: 'gap',
          supportGaps: ['缺一层执行分解'],
        },
      ],
      stopNote: '连续两轮未清零',
      recoverHint: '扩大审查范围或修改判据后重新发起',
    }
    expect(JSON.parse(JSON.stringify(report))).toEqual(report)
  })

  it('U1 canvas.list 条目（阶段徽标派生输入三字段齐备）且 JSON 往返无损', () => {
    const entry: CanvasListEntry = {
      canvasId: 'cv-01',
      ownerSessionId: 'sid-owner',
      name: '多引擎支持',
      statement: '怎么落地',
      converged: false,
      openMustFix: 2,
      reviewStatus: 'in-progress',
      openComments: 0,
    }
    const reply: CanvasListReply = { canvases: [entry] }
    expect(JSON.parse(JSON.stringify(reply))).toEqual(reply)
  })
})

describe('U1 schema 往返：mutate 两态信封与事件回执', () => {
  it('U1 成功腿（事件回执）evType 取自领域事件词表且 JSON 往返无损', () => {
    const ok: CanvasMutateReply = {
      ok: true,
      eventId: 'ev-1',
      evType: 'OptionSelected',
      summary: '选定混合形态，理由留痕',
    }
    expect(CANVAS_EVENT_TYPES).toContain(ok.evType)
    expect(JSON.parse(JSON.stringify(ok))).toEqual(ok)
  })

  it('U1 失败腿（结构化错误）每码附恢复指引且 JSON 往返无损', () => {
    const fail: CanvasMutateReply = {
      ok: false,
      error: {
        code: 'selection_conflict',
        message: '该问题已有选定方案',
        recover: CANVAS_ERROR_RECOVERY.selection_conflict,
      },
    }
    expect(fail.ok).toBe(false)
    expect(JSON.parse(JSON.stringify(fail))).toEqual(fail)
  })

  it('U1 错误码词表与恢复文案表键集全等、文案非空（每码一句恢复指引）', () => {
    expect(Object.keys(CANVAS_ERROR_RECOVERY).sort()).toEqual([...CANVAS_ERROR_CODES].sort())
    for (const code of CANVAS_ERROR_CODES) {
      expect(CANVAS_ERROR_RECOVERY[code].length).toBeGreaterThan(0)
    }
  })

  it('U1 广播 payload 形状四字段齐备（canvasId/evType/eventId/summary）', () => {
    // shared ServerMessageMapBase['canvas.updated'] 的形状引用（shared type-only 直引
    // 本包导出——此处按同构字面量锁定词表消费面；形状 SSOT 漂移由 shared 侧 tsc 红）
    const broadcast: { canvasId: string; evType: CanvasEventType; eventId: string; summary: string } = {
      canvasId: 'cv-01',
      evType: 'CanvasCreated',
      eventId: 'ev-0',
      summary: '画布已创建',
    }
    expect(Object.keys(broadcast).sort()).toEqual(['canvasId', 'evType', 'eventId', 'summary'])
  })
})

describe('U1 schema 往返：mutate 请求判别联合（16 action 全量构造）', () => {
  /** 16 action 的合法请求样例（params SSOT 每成员至少一条可实例化路径）。 */
  const requests: CanvasMutateRequest[] = [
    { action: 'create', params: { statement: 's', criterias: ['c'], scopeExclusions: ['x'] } },
    {
      action: 'grow',
      params: {
        canvasId: 'cv',
        reason: 'MECE 分解',
        batch: [{ id: 'n1', type: 'question', content: 'q1', attachTo: 'n-root', edge: 'decompose' }],
      },
    },
    { action: 'patch', params: { canvasId: 'cv', nodeId: 'n1', content: 'q1*', reason: '表述修正' } },
    { action: 'decide-direction', params: { canvasId: 'cv', direction: 'top-down', reason: '目标清晰' } },
    {
      action: 'select',
      params: { canvasId: 'cv', questionId: 'q1', optionId: 'o1', replace: { fromOptionId: 'o0' }, reason: '成本最优' },
    },
    {
      action: 'transition',
      params: { canvasId: 'cv', nodeId: 'o2', to: 'rejected', rejection: { reason: '成本高' }, reason: '审查否决' },
    },
    { action: 'comment', params: { canvasId: 'cv', anchorId: 'o1', text: '会被挤占吗' } },
    {
      action: 'comment-respond',
      params: { canvasId: 'cv', commentId: 'cm1', disposition: 'adopted', note: '补候选' },
    },
    { action: 'review-request', params: { canvasId: 'cv' } },
    {
      action: 'review-append',
      params: {
        canvasId: 'cv',
        round: 1,
        entries: [{ id: 're1', round: 1, dimension: 'completeness', severity: 'must-fix', targetId: 'o2', note: '缺迁移' }],
      },
    },
    { action: 'review-resolve', params: { canvasId: 'cv', entryId: 're1', disposition: 'accepted', note: '已补' } },
    { action: 'converge-check', params: { canvasId: 'cv' } },
    { action: 'export', params: { canvasId: 'cv', target: { target: 'planning-doc' } } },
    { action: 'export', params: { canvasId: 'cv', target: { target: 'requirement-card', leafId: 'o1' } } },
    { action: 'dispatch', params: { canvasId: 'cv', nodeId: 'o1', pointer: 'docs/design/x.md' } },
    { action: 'read', params: { canvasId: 'cv' } },
    { action: 'list', params: {} },
  ]

  it('U1 CANVAS_MARKER 精确值 NUL 前缀且与既有 marker 不冲突', () => {
    expect(CANVAS_MARKER).toBe('\x00TAIJI_CANVAS')
    expect(CANVAS_MARKER.charCodeAt(0)).toBe(0)
  })

  it('U1 marker 词表 = 16 mutate action + enter（17 值）', () => {
    expect(CANVAS_MARKER_ACTIONS).toHaveLength(17)
    expect(CANVAS_MARKER_ACTIONS.filter((a) => a !== 'enter')).toHaveLength(16)
  })

  it('U1 16 个 action 的判别联合请求全部可实例化（params 不含 action 字段）', () => {
    const actions = new Set(requests.map((r) => r.action))
    expect(actions.size).toBe(CANVAS_ACTIONS.length)
    for (const req of requests) {
      expect(req.params).not.toHaveProperty('action')
    }
  })

  it('U1 每个请求 JSON 往返无损（wire 序列化契约）', () => {
    for (const req of requests) {
      expect(JSON.parse(JSON.stringify(req))).toEqual(req)
    }
  })
})

describe('U1 运行时守卫：marker 请求信任边界', () => {
  const valid: CanvasMarkerRequest[] = [
    { action: 'enter', params: { canvasId: 'cv' } },
    { action: 'create', params: { statement: 's', criterias: ['c'], scopeExclusions: ['x'] } },
    { action: 'list', params: {} },
    { action: 'read', params: { canvasId: 'cv', subtree: 'n1' } },
  ]

  it('U1 合法 marker 请求（含 enter）通过守卫', () => {
    for (const req of valid) expect(isCanvasMarkerRequest(req)).toBe(true)
  })

  it('U1 畸形请求全部拒绝（非对象 / 数组 / 词表外 action / 缺必填 / enter 夹带第二键）', () => {
    const malformed: unknown[] = [
      null,
      42,
      'create',
      [],
      { action: 'nope', params: {} },
      { action: 'create', params: { criterias: ['c'], scopeExclusions: [] } }, // 缺 statement
      { action: 'create', params: { statement: 's', criterias: 'c', scopeExclusions: [] } }, // criterias 非数组
      { action: 'grow', params: { canvasId: 'cv', reason: 'r', batch: [{ type: 'question' }] } }, // 条目缺 id/content/attachTo/edge
      { action: 'select', params: { canvasId: 'cv', questionId: 'q', optionId: 'o' } }, // 缺 reason
      { action: 'transition', params: { canvasId: 'cv', nodeId: 'n', to: 'done', reason: 'r' } }, // to 词表外
      { action: 'enter', params: { canvasId: 'cv', extra: 1 } }, // enter 封闭单键
      { action: 'export', params: { canvasId: 'cv', target: { target: 'requirement-card' } } }, // 缺 leafId
    ]
    for (const m of malformed) expect(isCanvasMarkerRequest(m)).toBe(false)
  })
})

describe('review-append 支撑度评价字段（概念 §2.4「边的缺陷经支撑度表达」的输入契约）', () => {
  /** support 维度条目样例（targetId 指主干边）；over 覆盖支撑度字段做正逆例。 */
  const entry = (over: Record<string, unknown>): unknown => ({
    id: 're1',
    round: 1,
    dimension: 'support',
    severity: 'must-fix',
    targetId: 'e-o1',
    note: '悬空断言',
    ...over,
  })
  const request = (entries: unknown[]): unknown => ({ action: 'review-append', params: { canvasId: 'cv', round: 1, entries } })

  it('合法评价通过守卫：gap 附清单 / sufficient 无清单', () => {
    expect(isCanvasMarkerRequest(request([entry({ supportRating: 'gap', supportGaps: ['缺性能论据'] })]))).toBe(true)
    expect(isCanvasMarkerRequest(request([entry({ supportRating: 'sufficient' })]))).toBe(true)
    expect(isCanvasMarkerRequest(request([entry({ supportRating: 'invalid' })]))).toBe(true)
  })

  it('畸形评价拒绝：词表外 rating / gap 无清单 / 清单非字符串数组', () => {
    expect(isCanvasMarkerRequest(request([entry({ supportRating: 'strong' })]))).toBe(false)
    expect(isCanvasMarkerRequest(request([entry({ supportRating: 'gap' })]))).toBe(false)
    expect(isCanvasMarkerRequest(request([entry({ supportRating: 'gap', supportGaps: [] })]))).toBe(false)
    expect(isCanvasMarkerRequest(request([entry({ supportRating: 'gap', supportGaps: [42] })]))).toBe(false)
    expect(isCanvasMarkerRequest(request([entry({ supportGaps: ['孤儿清单'] })]))).toBe(false)
  })

  it('畸形评价拒绝：sufficient / invalid 夹带缺口清单（字段注释「sufficient/invalid 不带」的反向规则）', () => {
    expect(isCanvasMarkerRequest(request([entry({ supportRating: 'sufficient', supportGaps: ['多余清单'] })]))).toBe(false)
    expect(isCanvasMarkerRequest(request([entry({ supportRating: 'invalid', supportGaps: ['多余清单'] })]))).toBe(false)
    // 正例仍放行：gap 附清单 / sufficient、invalid 无清单
    expect(isCanvasMarkerRequest(request([entry({ supportRating: 'gap', supportGaps: ['缺性能论据'] })]))).toBe(true)
    expect(isCanvasMarkerRequest(request([entry({ supportRating: 'sufficient' })]))).toBe(true)
    expect(isCanvasMarkerRequest(request([entry({ supportRating: 'invalid' })]))).toBe(true)
  })
})



// ======== 来源：canvas-matrix.test.ts ========

/**
 * U1 契约验收 ②：权限矩阵表外组合穷举为非法。
 *
 * 期望表逐格抄自设计文档 §3.1(1) 权限矩阵（权威源），不引用实现派生——
 * 实现与设计漂移时此处早炸。穷举 16 action × 3 actor = 48 格：
 * 合法格 isActionAllowed 必须 true，表外格（同 action 下其余 actor）必须 false。
 */
const EXPECTED_MATRIX: Record<CanvasAction, Record<CanvasActor, boolean>> = {
  create: { user: true, agent: true, review: false },
  grow: { user: false, agent: true, review: false },
  patch: { user: true, agent: true, review: false },
  'decide-direction': { user: true, agent: false, review: false },
  select: { user: true, agent: true, review: false },
  transition: { user: true, agent: true, review: false },
  comment: { user: true, agent: false, review: false },
  'comment-respond': { user: false, agent: true, review: false },
  'review-request': { user: true, agent: true, review: false },
  'review-append': { user: false, agent: false, review: true },
  'review-resolve': { user: true, agent: true, review: false },
  'converge-check': { user: true, agent: false, review: false },
  export: { user: true, agent: true, review: false },
  dispatch: { user: true, agent: false, review: false },
  read: { user: true, agent: true, review: true },
  list: { user: true, agent: true, review: true },
}

const ACTORS: CanvasActor[] = ['user', 'agent', 'review']

describe('U1 权限矩阵：逐格对齐设计 §3.1(1)', () => {
  it('U1 矩阵行键与 16 action 词表全等（无缺行、无多行）', () => {
    expect(Object.keys(CANVAS_ACTOR_MATRIX).sort()).toEqual([...CANVAS_ACTIONS].sort())
  })

  it('U1 全 48 格逐格断言（期望表 = 设计矩阵，非实现派生）', () => {
    for (const action of CANVAS_ACTIONS) {
      for (const actor of ACTORS) {
        expect(CANVAS_ACTOR_MATRIX[action][actor], `${action} × ${actor}`).toBe(
          EXPECTED_MATRIX[action][actor],
        )
      }
    }
  })

  it('U1 isActionAllowed 与矩阵全格一致', () => {
    for (const action of CANVAS_ACTIONS) {
      for (const actor of ACTORS) {
        expect(isActionAllowed(action, actor)).toBe(EXPECTED_MATRIX[action][actor])
      }
    }
  })

  it('U1 表外组合穷举为非法：非查询 action 的非授权 actor 全部拒绝', () => {
    for (const action of CANVAS_ACTIONS) {
      const denied = ACTORS.filter((actor) => !EXPECTED_MATRIX[action][actor])
      for (const actor of denied) {
        expect(isActionAllowed(action, actor), `${action} × ${actor} 应为表外拒绝`).toBe(false)
      }
    }
  })

  it('U1 查询类（read/list）全 actor 开放、其余 14 action 各有至少一个表外组合', () => {
    for (const action of CANVAS_ACTIONS) {
      const denied = ACTORS.filter((actor) => !EXPECTED_MATRIX[action][actor])
      if (action === 'read' || action === 'list') {
        expect(denied, `${action} 查询类应全开放`).toHaveLength(0)
      } else {
        expect(denied.length, `${action} 应有表外组合`).toBeGreaterThan(0)
      }
    }
  })

  it('U1 用户裁决性动作仅 user（decide-direction/comment/converge-check/dispatch）', () => {
    const userOnly: CanvasAction[] = ['decide-direction', 'comment', 'converge-check', 'dispatch']
    for (const action of userOnly) {
      expect(isActionAllowed(action, 'user')).toBe(true)
      expect(isActionAllowed(action, 'agent')).toBe(false)
      expect(isActionAllowed(action, 'review')).toBe(false)
    }
  })

  it('U1 review-append 仅 review（报告写回专属通道）', () => {
    expect(isActionAllowed('review-append', 'review')).toBe(true)
    expect(isActionAllowed('review-append', 'user')).toBe(false)
    expect(isActionAllowed('review-append', 'agent')).toBe(false)
  })

  it('U1 read / list 全 actor 开放（查询类）', () => {
    for (const action of ['read', 'list'] as const) {
      for (const actor of ACTORS) {
        expect(isActionAllowed(action, actor)).toBe(true)
      }
    }
  })

  it('U1 select 的 agent 格放行（语义约束落 prompt 指引层，runtime 按通道放行）', () => {
    expect(isActionAllowed('select', 'agent')).toBe(true)
  })
})



// ======== 来源：canvas-consistency.test.ts ========

/**
 * U1 契约验收 ③：词表与工具映射表一致性。
 *
 * 对账口径（matrix.ts 文件头 SSOT）：16 action 全部进入映射对账、无悬空——
 * ① TOOL_ACTION_MAP 引用的每个 action ∈ CANVAS_ACTIONS（无幽灵 action）；
 * ② 映射动作并集 = 经工具可达 action 集：agent 列 true 的 11 个 + review-append
 *   （review actor 经 canvas_review 工具的写入路径，设计 §3.1(2) 审查编排节明文）；
 *   映射内每个 action 的可达格（agent 或 review）恒为 true——工具不暴露无权动作；
 * ③ NON_TOOL_ACTIONS = 其余 4 个 GUI-only 动作（agent 与 review 双 false，仅 user）；
 * ④ 并集 ∪ 非工具集 = 16 全集、交集为空。
 *
 * 注：设计 §3.1(1) 权限矩阵明文——decide-direction / dispatch / comment /
 * converge-check 仅 user、review-append 仅 review，「agent 侧不持有的 action
 * 不进任何工具」（§3.1(2)）。故「16 action 全被映射覆盖」的机器可验形态 =
 * 全部 16 个 action 均有显式归属（12 经工具 + 4 显式 GUI-only），而非 16 个全部
 * 进工具映射（那会与权限矩阵直接矛盾）。
 */

describe('U1 词表完整性', () => {
  it('U1 CANVAS_ACTIONS 恰 16 个、无重复', () => {
    expect(CANVAS_ACTIONS).toHaveLength(16)
    expect(new Set(CANVAS_ACTIONS).size).toBe(16)
  })

  it('U1 CANVAS_MARKER_ACTIONS = CANVAS_ACTIONS + enter，无重复', () => {
    expect(CANVAS_MARKER_ACTIONS).toHaveLength(17)
    expect(new Set(CANVAS_MARKER_ACTIONS).size).toBe(17)
    for (const action of CANVAS_ACTIONS) expect(CANVAS_MARKER_ACTIONS).toContain(action)
    expect(CANVAS_MARKER_ACTIONS).toContain('enter')
  })
})

describe('U1 工具映射一致性（6 工具动词族）', () => {
  it('U1 恰 6 个工具、无重复', () => {
    expect(CANVAS_TOOL_NAMES).toHaveLength(6)
    expect(new Set(CANVAS_TOOL_NAMES).size).toBe(6)
    expect([...CANVAS_TOOL_NAMES].sort()).toEqual(
      ['canvas_edit', 'canvas_enter', 'canvas_export', 'canvas_list', 'canvas_read', 'canvas_review'].sort(),
    )
  })

  it('U1 映射表引用的每个 action 都在词表内（无幽灵 action）', () => {
    for (const action of allToolActions()) {
      expect((CANVAS_ACTIONS as readonly string[]).includes(action), `幽灵 action: ${action}`).toBe(true)
    }
  })

  it('U1 映射动作并集 = 工具可达 action 集（agent 11 + review-append 1 = 12）', () => {
    const toolReachable = (CANVAS_ACTIONS as readonly CanvasAction[]).filter(
      (a) => CANVAS_ACTOR_MATRIX[a].agent || CANVAS_ACTOR_MATRIX[a].review,
    )
    expect(allToolActions().sort()).toEqual([...toolReachable].sort())
    expect(toolReachable).toHaveLength(12)
  })

  it('U1 映射内每个动作的可达格恒 true（工具不暴露无权动作）', () => {
    for (const action of allToolActions()) {
      const reachable = CANVAS_ACTOR_MATRIX[action].agent || CANVAS_ACTOR_MATRIX[action].review
      expect(reachable, `${action} 经工具可达但矩阵 agent/review 双 false`).toBe(true)
    }
  })

  it('U1 映射动作并集中 agent 可用的恰 11 个（agent 暴露面 = agent 列 true 集）', () => {
    const agentAllowed = allToolActions().filter((a) => CANVAS_ACTOR_MATRIX[a].agent)
    expect(agentAllowed).toHaveLength(11)
  })

  it('U1 各工具动作清单与设计 §3.1(2) 表逐工具一致', () => {
    expect([...TOOL_ACTION_MAP.canvas_enter].sort()).toEqual(['create'])
    expect([...TOOL_ACTION_MAP.canvas_edit].sort()).toEqual([
      'comment-respond',
      'grow',
      'patch',
      'select',
      'transition',
    ])
    expect([...TOOL_ACTION_MAP.canvas_read]).toEqual(['read'])
    expect([...TOOL_ACTION_MAP.canvas_review].sort()).toEqual(['review-append', 'review-request', 'review-resolve'])
    expect([...TOOL_ACTION_MAP.canvas_export]).toEqual(['export'])
    expect([...TOOL_ACTION_MAP.canvas_list]).toEqual(['list'])
  })

  it('U1 NON_TOOL_ACTIONS = 4 个 GUI-only 动作（agent 与 review 双 false）', () => {
    const nonTool = NON_TOOL_ACTIONS.map((n) => n.action).sort()
    const guiOnly = (CANVAS_ACTIONS as readonly CanvasAction[]).filter(
      (a) => !CANVAS_ACTOR_MATRIX[a].agent && !CANVAS_ACTOR_MATRIX[a].review,
    ).sort()
    expect(nonTool).toEqual([...guiOnly].sort())
    expect(nonTool).toEqual(['comment', 'converge-check', 'decide-direction', 'dispatch'])
  })

  it('U1 三方对账：映射并集 ∪ 非工具集 = 16 全集、交集为空（无悬空 action）', () => {
    const toolSet = new Set<string>(allToolActions())
    const nonToolSet = new Set<string>(NON_TOOL_ACTIONS.map((n) => n.action))
    for (const a of nonToolSet) expect(toolSet.has(a)).toBe(false)
    const union = new Set<string>([...toolSet, ...nonToolSet])
    expect(union.size).toBe(16)
    for (const action of allCanvasActions()) expect(union.has(action)).toBe(true)
  })

  it('U1 toolOfAction 反查与映射表一致；非工具动作反查为空', () => {
    expect(toolOfAction('grow')).toBe('canvas_edit')
    expect(toolOfAction('review-request')).toBe('canvas_review')
    expect(toolOfAction('review-append')).toBe('canvas_review')
    expect(toolOfAction('create')).toBe('canvas_enter')
    expect(toolOfAction('decide-direction')).toBeUndefined()
    expect(toolOfAction('dispatch')).toBeUndefined()
  })
})

describe('U1 事件词表与 action 对账 SSOT', () => {
  it('U1 ACTION_EVENT_MAP 键集 = 全部 mutation action（16 − read/list）', () => {
    const mutationActions = (CANVAS_ACTIONS as readonly string[]).filter((a) => a !== 'read' && a !== 'list')
    expect(Object.keys(ACTION_EVENT_MAP).sort()).toEqual([...mutationActions].sort())
  })

  it('U1 每个映射事件值 ∈ CANVAS_EVENT_TYPES（含 CommentResponded）', () => {
    expect(CANVAS_EVENT_TYPES).toContain('CommentResponded')
    expect(CANVAS_EVENT_TYPES).toContain('CanvasCreated')
    for (const ev of Object.values(ACTION_EVENT_MAP)) {
      expect((CANVAS_EVENT_TYPES as readonly string[]).includes(ev)).toBe(true)
    }
  })

  it('U1 read / list 不在事件对账范围（查询类不产事件）', () => {
    expect(ACTION_EVENT_MAP).not.toHaveProperty('read')
    expect(ACTION_EVENT_MAP).not.toHaveProperty('list')
  })
})

describe('U1 错误码表自洽', () => {
  it('U1 错误码无重复、恢复文案键集全等且每句非空', () => {
    expect(new Set(CANVAS_ERROR_CODES).size).toBe(CANVAS_ERROR_CODES.length)
    expect(Object.keys(CANVAS_ERROR_RECOVERY).sort()).toEqual([...CANVAS_ERROR_CODES].sort())
    for (const code of CANVAS_ERROR_CODES) {
      expect(CANVAS_ERROR_RECOVERY[code].length).toBeGreaterThan(0)
    }
  })

  it('U1 拦截场景关键码在册（双选定 / 成环 / 未收敛 / 重复处置 / 轮次上限）', () => {
    for (const code of ['selection_conflict', 'cycle_detected', 'not_converged', 'already_resolved', 'review_max_rounds'] as const) {
      expect(CANVAS_ERROR_CODES).toContain(code)
    }
  })
})

describe('U1 桶出口登记', () => {
  const INDEX_TS = resolve(__dirname, '../../../index.ts')

  it('U1 index.ts 导出 CANVAS_MARKER（三侧唯一 marker 入口）', () => {
    expect(readFileSync(INDEX_TS, 'utf-8')).toContain('CANVAS_MARKER')
  })

  it('U1 index.ts canvas 契约段注释头唯一（extensions 清单 SSOT 防双副本）', () => {
    const content = readFileSync(INDEX_TS, 'utf-8')
    const sectionHead = '── ./extensions/canvas：'
    const first = content.indexOf(sectionHead)
    expect(first).toBeGreaterThan(-1)
    expect(content.indexOf(sectionHead, first + 1)).toBe(-1)
  })
})

describe('U1 marker 值卫生', () => {
  it('U1 CANVAS_MARKER 为 NUL 前缀内部服务类 marker（不入对话框降级表的形态前提）', () => {
    expect(CANVAS_MARKER.charCodeAt(0)).toBe(0)
    expect(CANVAS_MARKER).not.toContain(' ')
  })
})



// ======== 来源：canvas-actions-guards.test.ts ========

const cv = 'cv-01'

/** 17 marker action 的合法请求样例（params 与 canvas-schema.test.ts 的 SSOT 样例同构）。 */
const allActionsValid: Array<[string, Record<string, unknown>]> = [
  ['create', { statement: 's', criterias: ['c'], scopeExclusions: ['x'] }],
  ['grow', { canvasId: cv, reason: 'MECE 分解', batch: [{ id: 'n1', type: 'question', content: 'q1', attachTo: 'root', edge: 'decompose' }] }],
  ['patch', { canvasId: cv, nodeId: 'n1', content: 'q1*', reason: '表述修正' }],
  ['decide-direction', { canvasId: cv, direction: 'top-down', reason: '目标清晰' }],
  ['select', { canvasId: cv, questionId: 'q1', optionId: 'o1', replace: { fromOptionId: 'o0' }, reason: '成本最优' }],
  ['transition', { canvasId: cv, nodeId: 'o2', to: 'rejected', rejection: { reason: '成本高', reviveCondition: '混合形态被否' }, reason: '审查否决' }],
  ['comment', { canvasId: cv, anchorId: 'o1', text: '会被挤占吗' }],
  ['comment-respond', { canvasId: cv, commentId: 'cm1', disposition: 'adopted', note: '补候选' }],
  ['review-request', { canvasId: cv, scope: 'o1 子树' }],
  ['review-append', { canvasId: cv, round: 1, entries: [{ id: 're1', round: 1, dimension: 'completeness', severity: 'must-fix', targetId: 'o2', note: '缺迁移' }] }],
  ['review-resolve', { canvasId: cv, entryId: 're1', disposition: 'accepted', note: '已补' }],
  ['converge-check', { canvasId: cv }],
  ['export', { canvasId: cv, target: { target: 'planning-doc' } }],
  ['dispatch', { canvasId: cv, nodeId: 'o1', pointer: 'docs/design/x.md' }],
  ['read', { canvasId: cv, subtree: 'n1' }],
  ['list', {}],
  ['enter', { canvasId: cv }],
]

describe('marker 分派全量（17 action 查表守卫）', () => {
  it('每个 marker action 携合法 params 通过 isCanvasMarkerRequest', () => {
    for (const [action, params] of allActionsValid) {
      expect(isCanvasMarkerRequest({ action, params }), `action=${action}`).toBe(true)
    }
  })

  it('per-action params 畸形逐键拒绝（分派到对应守卫后负分支收口）', () => {
    const malformed: Array<[string, Record<string, unknown>]> = [
      ['grow', { canvasId: cv, reason: 'r', batch: 'not-array' }],
      ['patch', { canvasId: cv, nodeId: 'n1', criterias: 'not-array', reason: 'r' }],
      ['decide-direction', { canvasId: cv, direction: 'sideways', reason: 'r' }],
      ['select', { canvasId: cv, questionId: 'q', optionId: 'o', replace: {}, reason: 'r' }],
      ['transition', { canvasId: cv, nodeId: 'n', to: 'rejected', rejection: { reviveCondition: 42 }, reason: 'r' }],
      ['comment', { canvasId: cv, anchorId: 'o1' }],
      ['comment-respond', { canvasId: cv, commentId: 'cm1', disposition: 'maybe', note: 'n' }],
      ['review-request', { canvasId: cv, scope: 42 }],
      ['review-resolve', { canvasId: cv, entryId: 're1', disposition: 'accepted' }],
      ['export', { canvasId: cv, target: 'planning-doc' }],
      ['dispatch', { canvasId: cv, nodeId: 'o1' }],
      ['read', { canvasId: cv, subtree: 42 }],
      ['enter', { canvasId: 42 }],
    ]
    for (const [action, params] of malformed) {
      expect(isCanvasMarkerRequest({ action, params }), `action=${action}`).toBe(false)
    }
  })
})

describe('per-action 守卫可选字段分支', () => {
  it('patch：全可选字段齐备通过；字段类型不符拒绝；全缺省（仅必填）通过', () => {
    expect(isCanvasPatchParams({ canvasId: cv, nodeId: 'n1', content: 'c', criterias: ['a'], dispatchable: true, factVerified: false, reason: 'r' })).toBe(true)
    expect(isCanvasPatchParams({ canvasId: cv, nodeId: 'n1', dispatchable: 1, reason: 'r' })).toBe(false)
    expect(isCanvasPatchParams({ canvasId: cv, nodeId: 'n1', factVerified: 'yes', reason: 'r' })).toBe(false)
    expect(isCanvasPatchParams({ canvasId: cv, nodeId: 'n1', reason: 'r' })).toBe(true)
  })

  it('select：replace 附 fromOptionId 通过；replace 非 Record 拒绝', () => {
    expect(isCanvasSelectParams({ canvasId: cv, questionId: 'q', optionId: 'o', replace: { fromOptionId: 'o0' }, reason: 'r' })).toBe(true)
    expect(isCanvasSelectParams({ canvasId: cv, questionId: 'q', optionId: 'o', replace: 'o0', reason: 'r' })).toBe(false)
  })

  it('transition：rejected 附完整否决记录（含复活条件）通过；reviveCondition 非串拒绝', () => {
    expect(isCanvasTransitionParams({ canvasId: cv, nodeId: 'n', to: 'rejected', rejection: { reason: '成本高', reviveCondition: '另案被否' }, reason: 'r' })).toBe(true)
    expect(isCanvasTransitionParams({ canvasId: cv, nodeId: 'n', to: 'rejected', rejection: { reason: '成本高' }, reason: 'r' })).toBe(true)
    expect(isCanvasTransitionParams({ canvasId: cv, nodeId: 'n', to: 'rejected', rejection: { reviveCondition: 42 }, reason: 'r' })).toBe(false)
  })

  it('export：requirement-card 带 leafId 通过；planning-doc 无需 leafId；target 非 Record 拒绝', () => {
    expect(isCanvasExportParams({ canvasId: cv, target: { target: 'requirement-card', leafId: 'o1' } })).toBe(true)
    expect(isCanvasExportParams({ canvasId: cv, target: { target: 'planning-doc' } })).toBe(true)
    expect(isCanvasExportParams({ canvasId: cv, target: { target: 'requirement-card' } })).toBe(false)
    expect(isCanvasExportParams({ canvasId: cv, target: 42 })).toBe(false)
  })

  it('read：subtree 可缺省；enter 封闭单键（缺键 / 多键 / 值非串均拒绝）', () => {
    expect(isCanvasReadParams({ canvasId: cv })).toBe(true)
    expect(isCanvasReadParams({ canvasId: cv, subtree: 'n1' })).toBe(true)
    expect(isCanvasEnterParams({})).toBe(false)
    expect(isCanvasEnterParams({ canvasId: cv, other: 1 })).toBe(false)
  })

  it('grow：edgePolarity / materiality 词表校验（undefined 放行、词表内通过、词表外拒绝）', () => {
    const grow = (item: Record<string, unknown>): boolean =>
      isCanvasMarkerRequest({ action: 'grow', params: { canvasId: cv, reason: 'r', batch: [{ id: 'n1', type: 'argument', content: 'c', attachTo: 'root', edge: 'argue', ...item }] } })
    // 缺省放行（argument 节点极性/素材性可走 argue 必带极性的 runtime 强制）
    expect(grow({})).toBe(true)
    // 词表内通过
    expect(grow({ edgePolarity: 'support', materiality: 'fact' })).toBe(true)
    expect(grow({ edgePolarity: 'object', materiality: 'claim' })).toBe(true)
    // 词表外拒绝：'Support' 大小写漂移会落成不匹配 argumentPolarity==='support' 的伪极性，
    // 绕过 passed 的 unverified_fact 拦截面（不变量 5）；'Fact' 同理不判 fact——契约层拦在形状放行
    expect(grow({ edgePolarity: 'Support' })).toBe(false)
    expect(grow({ edgePolarity: 'OBJECT' })).toBe(false)
    expect(grow({ materiality: 'Fact' })).toBe(false)
    expect(grow({ edgePolarity: 'neutral' })).toBe(false)
    expect(grow({ materiality: 'opinion' })).toBe(false)
  })

  it('材料性 / 极性守卫：词表内收窄、词表外拒绝', () => {
    expect(isArgumentMateriality('fact')).toBe(true)
    expect(isArgumentMateriality('opinion')).toBe(false)
    expect(isArgumentPolarity('support')).toBe(true)
    expect(isArgumentPolarity('neutral')).toBe(false)
  })
})

describe('review-append 支撑度子守卫（shape × semantics 组合面）', () => {
  const entry = (over: Record<string, unknown>): unknown => ({
    id: 're1',
    round: 1,
    dimension: 'support',
    severity: 'must-fix',
    targetId: 'e-o1',
    note: '悬空断言',
    ...over,
  })
  const request = (entries: unknown[]): unknown => ({ action: 'review-append', params: { canvasId: cv, round: 1, entries } })

  it('rating 缺省 + gaps 缺省：通过（无评价的纯缺陷条目）', () => {
    expect(isCanvasMarkerRequest(request([entry({})]))).toBe(true)
  })

  it('gaps 为 null / 非数组：shape 拒绝（类型面）', () => {
    expect(isCanvasMarkerRequest(request([entry({ supportRating: 'gap', supportGaps: null })]))).toBe(false)
    expect(isCanvasMarkerRequest(request([entry({ supportRating: 'gap', supportGaps: '缺性能' })]))).toBe(false)
  })

  it('gaps 非空数组 + rating=gap：通过（「有缺口附清单」正例——多条清单）', () => {
    expect(isCanvasMarkerRequest(request([entry({ supportRating: 'gap', supportGaps: ['缺性能论据', '缺成本论据'] })]))).toBe(true)
  })
})

describe('canvasError 恢复指引缺省回填', () => {
  it('每码构造结果 recover 取词表模板（结构化错误 → 恢复动作闭环）', () => {
    for (const code of CANVAS_ERROR_CODES) {
      const err = canvasError(code, '测试消息')
      expect(err.recover).toBe(CANVAS_ERROR_RECOVERY[code])
      expect(err.recover.length).toBeGreaterThan(0)
    }
  })
})
