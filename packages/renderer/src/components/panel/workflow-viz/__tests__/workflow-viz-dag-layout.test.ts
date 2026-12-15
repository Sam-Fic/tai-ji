/**
 * workflow-viz-dag-layout.test.ts —— D-1 拓扑列式布局白盒测试（设计 §2.5 C1-C6 +
 * V4 验收的机器断言面，阶段 4）。旧布局测试的避让②③/组框/词法序断言退役后，
 * 新断言面在此承载：序（C1 拓扑 + 反馈弧 / C2 执行序三键）、形态（C3 五形态 +
 * 端点模型 D-P）、检测器四不变量（C4）、表层（C5 窄条 / C6 截断）与 11 产物 +
 * 真实 run 脱敏投影的 V4 证据断言。全部纯函数（布局输入 = DAG 数据，输出 = 坐标
 * / 路径），零 DOM——渲染断言在 workflow-viz-pure-bundle。
 */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { WorkflowDag, WorkflowDagEdge, WorkflowDagNode, WorkflowRunEventEntry } from '@taiji/shared'
import { instanceZoneHeight, layoutDag, PORT_OFFSETS, SCRIPT_ONLY_W, TOP_PORT_OFFSET } from '../dag/layout'
import { layoutEdges } from '../dag/layout-edges'
import { createMemoizedGanttSegments, deriveWorkflowGanttSegments } from '../gantt-segments'
import { checkGeometry, reportOk } from './dag-geometry'

function node(partial: Partial<WorkflowDagNode> & { id: string }): WorkflowDagNode {
  return {
    kind: 'agent',
    templateName: partial.id,
    matchPattern: '',
    phase: 'p0',
    line: 1,
    ...partial,
  }
}

function dag(partial: Partial<WorkflowDag> = {}): WorkflowDag {
  return {
    nodes: [],
    edges: [],
    phases: [],
    parallelGroups: [],
    loops: [],
    ...partial,
  }
}

function edge(from: string, to: string, kind: WorkflowDagEdge['kind'] = 'sequence', id = `e-${from}-${to}-${kind}-${Math.random().toString(36).slice(2, 6)}`, predicate?: string): WorkflowDagEdge {
  return { id, from, to, kind, ...(predicate !== undefined ? { predicate } : {}) }
}

/** 构造 → 布局 → 路由 → 检测（全链样板；zones 缺省 = 全节点 0 实例占位高）。 */
function runLayout(d: WorkflowDag, zones?: Map<string, number>, instanceOrder?: Map<string, number>) {
  const layout = layoutDag(d, zones ?? new Map(d.nodes.map((n) => [n.id, 0])), instanceOrder)
  const edges = layoutEdges(d, layout)
  return { layout, edges, report: checkGeometry(d, layout, edges) }
}

/** 全绿断言（检测器四不变量 + 表层 + 方向），失败时输出缺陷明细。 */
function expectAllGreen(r: ReturnType<typeof runLayout>): void {
  if (!reportOk(r.report)) {
    throw new Error(`geometry defects: ${JSON.stringify(r.report, null, 1)}`)
  }
  expect(reportOk(r.report)).toBe(true)
}

// ═══════════ C1：phase 图拓扑列序 + 最小反馈弧集 ═══════════

describe('C1 列序 = phase 图拓扑序 + 最小反馈弧集', () => {
  it('无环 phase 图：列序 = 拓扑序，拓扑并列按静态声明序决胜', () => {
    // 声明序 [a, b, c]，边 b→a（把 a 推到 b 之后——拓扑序 ≠ 声明序）
    const d = dag({
      phases: [{ name: 'a', order: 0 }, { name: 'b', order: 1 }, { name: 'c', order: 2 }],
      nodes: [node({ id: 'n1', phase: 'a' }), node({ id: 'n2', phase: 'b' }), node({ id: 'n3', phase: 'c' })],
      edges: [edge('n2', 'n1')],
    })
    const { layout, report } = runLayout(d)
    expect(layout.clusters.map((c) => c.phase)).toEqual(['b', 'a', 'c'])
    expect(report.backwardEdges).toEqual([])
    expectAllGreen({ layout, edges: layoutEdges(d, layout), report })
  })

  it('phase 环（a→b→c→a）：最小反馈弧集破 1 边，被破边标回边走总线形态', () => {
    const loopEdge = edge('n3', 'n1', 'sequence', 'cycle-back')
    const d = dag({
      phases: [{ name: 'a', order: 0 }, { name: 'b', order: 1 }, { name: 'c', order: 2 }],
      nodes: [node({ id: 'n1', phase: 'a' }), node({ id: 'n2', phase: 'b' }), node({ id: 'n3', phase: 'c' })],
      edges: [edge('n1', 'n2'), edge('n2', 'n3'), loopEdge],
    })
    const layout = layoutDag(d, new Map(d.nodes.map((n) => [n.id, 0])))
    // 破环边 = n3→n1（反馈弧集最小 = 1）
    expect(layout.ledger.brokenEdgeIds).toEqual(new Set(['cycle-back']))
    expect(layout.ledger.shapeOf.get('cycle-back')).toBe('back-bus')
    // 列序保持声明序（破掉回边后拓扑序 = 声明序）
    expect(layout.clusters.map((c) => c.phase)).toEqual(['a', 'b', 'c'])
  })

  it('破环边的回边形态：几何走底部总线（busY 在全图最深节点之下），检测器全绿', () => {
    const loopEdge = edge('n3', 'n1', 'sequence', 'cycle-back')
    const d = dag({
      phases: [{ name: 'a', order: 0 }, { name: 'b', order: 1 }, { name: 'c', order: 2 }],
      nodes: [node({ id: 'n1', phase: 'a' }), node({ id: 'n2', phase: 'b' }), node({ id: 'n3', phase: 'c' })],
      edges: [edge('n1', 'n2'), edge('n2', 'n3'), loopEdge],
    })
    const { layout, edges, report } = runLayout(d)
    const back = edges.find((le) => le.edge.id === 'cycle-back')!
    const deepest = Math.max(...layout.nodes.map((ln) => ln.y + ln.h + ln.zoneH))
    expect(back.shape).toBe('back-bus')
    expect(back.points[1].y).toBeGreaterThan(deepest)
    expectAllGreen({ layout, edges, report })
  })

  it('纯脚本空段：按声明序插进活跃拓扑列之间（窄条列）', () => {
    const d = dag({
      phases: [
        { name: '脚本段一', order: 0 },
        { name: 'gates', order: 1 },
        { name: '脚本段二', order: 2 },
        { name: 'dev', order: 3 },
      ],
      nodes: [node({ id: 'n1', phase: 'gates' }), node({ id: 'n2', phase: 'dev' })],
      edges: [edge('n1', 'n2')],
    })
    const { layout } = runLayout(d)
    expect(layout.clusters.map((c) => c.phase)).toEqual(['脚本段一', 'gates', '脚本段二', 'dev'])
    expect(layout.clusters[0].scriptOnly).toBe(true)
    expect(layout.clusters[2].scriptOnly).toBe(true)
  })

  it('loop-back 边不参与 phase 图（不产生拓扑约束、不判破环）', () => {
    // b→a 的 loop-back 若参与 phase 图会成环；不参与 → 列序保持声明序、无破环边
    const d = dag({
      phases: [{ name: 'a', order: 0 }, { name: 'b', order: 1 }],
      nodes: [node({ id: 'n1', phase: 'a' }), node({ id: 'n2', phase: 'b' })],
      edges: [edge('n2', 'n1', 'loop-back', 'lb')],
    })
    const { layout } = runLayout(d)
    expect(layout.clusters.map((c) => c.phase)).toEqual(['a', 'b'])
    expect(layout.ledger.brokenEdgeIds.size).toBe(0)
    expect(layout.ledger.shapeOf.get('lb')).toBe('back-bus')
  })

  it('活跃 phase 超 8 个（贪心路径）：无环脚本列序仍保持声明序', () => {
    const names = Array.from({ length: 10 }, (_, i) => `p${i}`)
    const d = dag({
      phases: names.map((name, order) => ({ name, order })),
      nodes: names.map((name, i) => node({ id: `n${i}`, phase: name })),
      edges: names.slice(0, -1).map((_name, i) => edge(`n${i}`, `n${i + 1}`)),
    })
    const { layout, report } = runLayout(d)
    expect(layout.clusters.map((c) => c.phase)).toEqual(names)
    expect(report.backwardEdges).toEqual([])
  })
})

// ═══════════ C2：列内执行序（三键） ═══════════

describe('C2 列内序 = 执行序（实例 taskIndex → 同列前向边拓扑 → templateName）', () => {
  it('无约束列内：templateName 词法序（既有词法口径的退化形态保留）', () => {
    const d = dag({
      phases: [{ name: 'p0', order: 0 }],
      nodes: [node({ id: 'b', templateName: 'reviewer-types' }), node({ id: 'a', templateName: 'reviewer-biz' })],
    })
    const { layout } = runLayout(d)
    expect(layout.nodes.map((ln) => ln.node.id)).toEqual(['a', 'b'])
  })

  it('同列前向边：目标恒在源下方（拓扑约束压过词法序）', () => {
    // 词法序 cs < gate-fix < smoke-fix；执行链 gate-fix→smoke-fix→cs
    const d = dag({
      phases: [{ name: 'gates', order: 0 }],
      nodes: [
        node({ id: 'gf', templateName: 'dmg-gate-fix-r1', phase: 'gates' }),
        node({ id: 'sf', templateName: 'dmg-smoke-fix-r1', phase: 'gates' }),
        node({ id: 'cs', templateName: 'dmg-changeset-draft', phase: 'gates' }),
      ],
      edges: [edge('gf', 'sf'), edge('sf', 'cs')],
    })
    const { layout, report } = runLayout(d)
    expect(layout.nodes.map((ln) => ln.node.id)).toEqual(['gf', 'sf', 'cs'])
    expect(report.sameColumnUpward).toEqual([])
  })

  it('实例 taskIndex 序优先于词法序（有实例节点按最早实例 id 升序）', () => {
    // 词法序 a < b；实例序 b(taskIndex 0) → a(taskIndex 1)
    const d = dag({
      phases: [{ name: 'p0', order: 0 }],
      nodes: [node({ id: 'a', templateName: 'aa', phase: 'p0' }), node({ id: 'b', templateName: 'bb', phase: 'p0' })],
    })
    const layout = layoutDag(d, new Map(d.nodes.map((n) => [n.id, 0])), new Map([['a', 1], ['b', 0]]))
    expect(layout.nodes.map((ln) => ln.node.id)).toEqual(['b', 'a'])
  })

  it('静态同列边与实例序矛盾 → 实例序优先，静态边改判回边形态（back-u）', () => {
    // 静态边 a→b（词法 a 上）；实例序 b 先（taskIndex 0）→ b 在上、a→b 为逆序边
    const d = dag({
      phases: [{ name: 'p0', order: 0 }],
      nodes: [node({ id: 'a', templateName: 'aa', phase: 'p0' }), node({ id: 'b', templateName: 'bb', phase: 'p0' })],
      edges: [edge('a', 'b', 'sequence', 'inv-edge')],
    })
    const layout = layoutDag(d, new Map(d.nodes.map((n) => [n.id, 0])), new Map([['a', 1], ['b', 0]]))
    expect(layout.nodes.map((ln) => ln.node.id)).toEqual(['b', 'a'])
    expect(layout.ledger.invertedEdgeIds).toEqual(new Set(['inv-edge']))
    expect(layout.ledger.shapeOf.get('inv-edge')).toBe('back-u')
    // 检测器：前向形态「同列向上 = 0」结构性成立（该边已是回边形态）
    const edges = layoutEdges(d, layout)
    expectAllGreen({ layout, edges, report: checkGeometry(d, layout, edges) })
  })

  it('零实例节点按列内前向边约束插入（不破坏有实例链）', () => {
    // 有实例链 a(0) → c(1)；零实例 b 被 a→b→c 链约束夹中
    const d = dag({
      phases: [{ name: 'p0', order: 0 }],
      nodes: [
        node({ id: 'a', templateName: 'za', phase: 'p0' }),
        node({ id: 'b', templateName: 'mb', phase: 'p0' }),
        node({ id: 'c', templateName: 'ac', phase: 'p0' }),
      ],
      edges: [edge('a', 'b'), edge('b', 'c')],
    })
    const layout = layoutDag(d, new Map(d.nodes.map((n) => [n.id, 0])), new Map([['a', 0], ['c', 1]]))
    expect(layout.nodes.map((ln) => ln.node.id)).toEqual(['a', 'b', 'c'])
  })
})

// ═══════════ 端点模型（D-P） ═══════════

describe('端点模型 D-P（PORT_OFFSETS + TOP，单向唯一）', () => {
  it('全部边端点落在合法值域（检测器 portIllegal = 0）；每端点至多 1 线', () => {
    // 扇入 3：目标左缘 3 端点各占一线
    const d = dag({
      phases: [{ name: 'p0', order: 0 }, { name: 'p1', order: 1 }],
      nodes: [
        node({ id: 's1', templateName: 'a', phase: 'p0' }),
        node({ id: 's2', templateName: 'b', phase: 'p0' }),
        node({ id: 's3', templateName: 'c', phase: 'p0' }),
        node({ id: 't', templateName: 'z', phase: 'p1' }),
      ],
      edges: [edge('s1', 't'), edge('s2', 't'), edge('s3', 't')],
    })
    const { layout, edges, report } = runLayout(d)
    expect(report.portIllegal).toEqual([])
    expect(report.portConflicts).toEqual([])
    // 目标三条入线各占不同左缘端点
    const inOffsets = edges.map((le) => le.toPort.offset).sort((a, b) => a - b)
    expect(inOffsets).toEqual([...PORT_OFFSETS])
    expectAllGreen({ layout, edges, report })
  })

  it('同列前向边在同一卡用两个端点：源右缘 33 出、目标右缘 22 入', () => {
    const d = dag({
      phases: [{ name: 'p0', order: 0 }],
      nodes: [node({ id: 'a', phase: 'p0' }), node({ id: 'b', templateName: 'zb', phase: 'p0' })],
      edges: [edge('a', 'b')],
    })
    const { edges, report } = runLayout(d)
    const [le] = edges
    expect(le.fromPort).toEqual({ side: 'right', offset: 33 })
    expect(le.toPort).toEqual({ side: 'right', offset: 22 })
    expect(report.portIllegal).toEqual([])
  })

  it('自环两端口：右缘 11 出、顶边 104 入（D-B）；无其他线经过两端口之间', () => {
    const d = dag({
      phases: [{ name: 'p0', order: 0 }],
      nodes: [node({ id: 'a', phase: 'p0' })],
      edges: [edge('a', 'a', 'loop-back', 'self')],
    })
    const { edges, report } = runLayout(d)
    const [le] = edges
    expect(le.shape).toBe('self-loop')
    expect(le.fromPort).toEqual({ side: 'right', offset: PORT_OFFSETS[0] })
    expect(le.toPort).toEqual({ side: 'top', offset: TOP_PORT_OFFSET })
    // 环体在卡顶上方（横段 y < 节点顶），右缘出、顶边入之间无其他线（单边 DAG 平凡成立）
    expect(le.points[0].y).toBe(le.points[1].y)
    expect(le.points[3].y).toBe(le.points[2].y)
    expect(le.points[4]).toEqual({ x: le.points[3].x, y: le.points[3].y + SELF_RISE_CHECK })
    expect(report.portConflicts).toEqual([])
  })

  it('自环有几何（D-B 推翻 A10）：loop-back 自环不再无几何', () => {
    const d = dag({
      phases: [{ name: 'p0', order: 0 }],
      nodes: [node({ id: 'a', phase: 'p0' })],
      edges: [edge('a', 'a', 'loop-back', 'self')],
    })
    const { layout, edges, report } = runLayout(d)
    expect(edges).toHaveLength(1)
    expect(report.noGeometry).toEqual([])
    expectAllGreen({ layout, edges, report })
  })

  it('跨列出端点超容量（4 条出线）→ 全族收编汇流总线（×N 徽章）', () => {
    const d = dag({
      phases: [{ name: 'p0', order: 0 }, { name: 'p1', order: 1 }],
      nodes: [
        node({ id: 'hub', phase: 'p0' }),
        node({ id: 't1', templateName: 'a', phase: 'p1' }),
        node({ id: 't2', templateName: 'b', phase: 'p1' }),
        node({ id: 't3', templateName: 'c', phase: 'p1' }),
        node({ id: 't4', templateName: 'd', phase: 'p1' }),
      ],
      edges: [edge('hub', 't1'), edge('hub', 't2'), edge('hub', 't3'), edge('hub', 't4')],
    })
    const { layout, edges, report } = runLayout(d)
    // 3 端点容不下 4 条出线 → 4 边收编 1 条总线（主边 + absorbed）
    const busEdges = edges.filter((le) => le.shape === 'bus')
    expect(busEdges).toHaveLength(1)
    expect(busEdges[0].busCount).toBe(4)
    expect(busEdges[0].absorbedEdgeIds).toHaveLength(3)
    expect(layout.ledger.shapeOf.get('hub') === undefined || layout.ledger.shapeOf.get('hub') === 'bus').toBe(true)
    expect(report.noGeometry).toEqual([])
    expectAllGreen({ layout, edges, report })
  })
})

// ═══════════ C3：边形态 ═══════════

describe('C3 边形态（前向车道 / 虚节点行 / 回边总线 / 自环 / 总线）', () => {
  it('相邻列前向边：右出 → 走廊车道竖线 → 左入，车道在列间隙内（不穿卡）', () => {
    const d = dag({
      phases: [{ name: 'p0', order: 0 }, { name: 'p1', order: 1 }],
      // p1 列占位节点把 b 排到第二行（a→b 异行走三段折线；同行退化为直线由独立用例断言）
      nodes: [
        node({ id: 'a', phase: 'p0' }),
        node({ id: 'pad', templateName: 'za-pad', phase: 'p1' }),
        node({ id: 'b', templateName: 'zzb', phase: 'p1' }),
      ],
      edges: [edge('a', 'b')],
    })
    const { layout, edges, report } = runLayout(d)
    const [le] = edges
    expect(le.shape).toBe('forward')
    expect(le.points).toHaveLength(4)
    // 走廊车道 x 在两分区之间
    const laneX = le.points[1].x
    expect(laneX).toBeGreaterThan(layout.clusters[0].x + layout.clusters[0].width)
    expect(laneX).toBeLessThan(layout.clusters[1].x)
    expectAllGreen({ layout, edges, report })
  })

  it('同通道向下/向上边分道：向下靠右、向上靠左（D6 修复）', () => {
    const d = dag({
      phases: [{ name: 'p0', order: 0 }, { name: 'p1', order: 1 }],
      nodes: [
        node({ id: 'a1', templateName: 'a', phase: 'p0' }),
        node({ id: 'a2', templateName: 'b', phase: 'p0' }),
        node({ id: 'b1', templateName: 'c', phase: 'p1' }),
        node({ id: 'b2', templateName: 'd', phase: 'p1' }),
        node({ id: 'pad1', templateName: 'p1-pad', phase: 'p1' }),
        node({ id: 'pad2', templateName: 'p2-pad', phase: 'p1' }),
      ],
      // 两列内边目标错行：a1(row0)→b2(row3) 向下、a2(row1)→b1(row0) 向上——纵向
      // 跨度交叉且桩段不同行（同行对退化直线不进通道池）
      edges: [edge('a1', 'b2'), edge('a2', 'b1')],
    })
    const { edges, report } = runLayout(d)
    expect(report.collinear).toEqual([])
    const down = edges.find((le) => le.edge.from === 'a1')! // a1(row0) → b2(row1)：向下
    const up = edges.find((le) => le.edge.from === 'a2')! // a2(row1) → b1(row0)：向上
    expect(down.points[1].x).toBeGreaterThan(up.points[1].x)
  })

  it('跨 ≥2 列前向边走虚节点行：横行 y 落在中间列空行带（skipLanes 供给），零穿卡', () => {
    const d = dag({
      phases: [{ name: 'p0', order: 0 }, { name: 'p1', order: 1 }, { name: 'p2', order: 2 }],
      nodes: [
        node({ id: 'a', phase: 'p0' }),
        node({ id: 'm', templateName: 'zm', phase: 'p1' }),
        node({ id: 'f', templateName: 'zf', phase: 'p2' }),
      ],
      edges: [edge('a', 'f')],
    })
    const { layout, edges, report } = runLayout(d)
    const [le] = edges
    expect(le.shape).toBe('forward-skip')
    expect(layout.skipLanes.get('e-a-f-sequence-0') ?? layout.skipLanes.get(le.edge.id)).toBeDefined()
    // 横行 y 在中间列节点的上方或下方空带（不落在节点障碍盒内）
    const laneY = layout.skipLanes.get(le.edge.id)![0]
    const m = layout.nodes.find((ln) => ln.node.id === 'm')!
    expect(laneY < m.y || laneY > m.y + m.h + m.zoneH).toBe(true)
    expect(report.pierces).toEqual([])
    expectAllGreen({ layout, edges, report })
  })

  it('跨列回边（loop-back）走底部总线：横行 y 压在全图最深节点之下', () => {
    const d = dag({
      phases: [{ name: 'p0', order: 0 }, { name: 'p1', order: 1 }],
      nodes: [node({ id: 'a', phase: 'p0' }), node({ id: 'b', templateName: 'zb', phase: 'p1' })],
      edges: [edge('b', 'a', 'loop-back', 'lb')],
    })
    const { layout, edges, report } = runLayout(d)
    const [le] = edges
    expect(le.shape).toBe('back-bus')
    const deepest = Math.max(...layout.nodes.map((ln) => ln.y + ln.h + ln.zoneH))
    expect(le.points[1].y).toBeGreaterThan(deepest)
    expectAllGreen({ layout, edges, report })
  })

  it('同列回边 U 形左细道与同列前向右细道分居两侧（前向右、回边左）', () => {
    const d = dag({
      phases: [{ name: 'p0', order: 0 }],
      nodes: [node({ id: 'a', phase: 'p0' }), node({ id: 'b', templateName: 'zb', phase: 'p0' })],
      edges: [edge('a', 'b', 'sequence', 'fw'), edge('b', 'a', 'loop-back', 'bk')],
    })
    const { edges, report } = runLayout(d)
    const fw = edges.find((le) => le.edge.id === 'fw')!
    const bk = edges.find((le) => le.edge.id === 'bk')!
    expect(fw.shape).toBe('forward-same')
    expect(bk.shape).toBe('back-u')
    expect(fw.points[1].x).toBeGreaterThan(bk.points[2].x) // 右细道 x > 左细道 x
    expect(report.collinear).toEqual([])
  })

  it('同 (from,to) 多条回边合并为一条（loops[].label 并集，mergedEdgeIds 承载）', () => {
    const d = dag({
      phases: [{ name: 'p0', order: 0 }],
      nodes: [node({ id: 'a', phase: 'p0' })],
      edges: [edge('a', 'a', 'loop-back', 'self-1'), edge('a', 'a', 'loop-back', 'self-2')],
      loops: [{ id: 'l1', nodeIds: ['a'], backEdgeId: 'self-1', label: 'round <= 2' }, { id: 'l2', nodeIds: ['a'], backEdgeId: 'self-2', label: 'round <= 5' }],
    })
    const { edges, report } = runLayout(d)
    expect(edges).toHaveLength(1)
    expect(edges[0].mergedEdgeIds).toEqual(['self-2'])
    expect(edges[0].mergedLabels).toEqual(['round <= 2', 'round <= 5'])
    expect(report.noGeometry).toEqual([])
  })

  it('嵌套同列回边（b→a、c→a 不同对）分 2 车道，细道竖线不重叠', () => {
    const d = dag({
      phases: [{ name: 'p0', order: 0 }],
      nodes: [
        node({ id: 'a', phase: 'p0' }),
        node({ id: 'b', templateName: 'zb', phase: 'p0' }),
        node({ id: 'c', templateName: 'zc', phase: 'p0' }),
      ],
      edges: [edge('b', 'a', 'loop-back', 'bk1'), edge('c', 'a', 'loop-back', 'bk2')],
    })
    const { edges, report } = runLayout(d)
    expect(report.collinear).toEqual([])
    const bk1 = edges.find((le) => le.edge.id === 'bk1')!
    const bk2 = edges.find((le) => le.edge.id === 'bk2')!
    expect(bk1.shape).toBe('back-u')
    expect(bk2.shape).toBe('back-u')
    // 车道错开：两条 U 形细道 x 不同
    expect(bk1.points[2].x).not.toBe(bk2.points[2].x)
  })

  it('并行组 3×3 全连接收编汇流总线：源桩 → 竖总线 → 干线 ×N → 竖总线 → 目标桩', () => {
    const members = [0, 1, 2].map((i) => `g${i}`)
    const d = dag({
      phases: [{ name: 'p0', order: 0 }, { name: 'p1', order: 1 }],
      nodes: [
        node({ id: 'a0', templateName: 'a', phase: 'p0' }),
        node({ id: 'a1', templateName: 'b', phase: 'p0' }),
        node({ id: 'a2', templateName: 'c', phase: 'p0' }),
        node({ id: 'b0', templateName: 'd', phase: 'p1' }),
        node({ id: 'b1', templateName: 'e', phase: 'p1' }),
        node({ id: 'b2', templateName: 'f', phase: 'p1' }),
      ],
      edges: members.flatMap((s) => members.map((t) => edge(`a${s.slice(1)}`, `b${t.slice(1)}`))),
      parallelGroups: [{ nodeIds: ['a0', 'a1', 'a2'] }, { nodeIds: ['b0', 'b1', 'b2'] }],
    })
    const { layout, edges, report } = runLayout(d)
    // 9 边收编为「出族 + 入族」总线（组外入族 + 组外出族），不再逐边全连接
    const busEdges = edges.filter((le) => le.shape === 'bus')
    expect(busEdges.length).toBeGreaterThanOrEqual(1)
    const plainEdges = edges.filter((le) => le.shape !== 'bus')
    expect(plainEdges).toHaveLength(0)
    for (const le of busEdges) {
      expect(le.busCount).toBeGreaterThan(0)
      expect(le.stubs?.length).toBeGreaterThan(0)
      expect(le.fromPort).toEqual({ side: 'right', offset: 22 })
      expect(le.toPort).toEqual({ side: 'left', offset: 22 })
    }
    expect(report.noGeometry).toEqual([])
    expectAllGreen({ layout, edges, report })
  })

  it('组 N→1 扇入收编总线：双源桩汇入单目标桩（D-C 全形态之一），检测器全绿', () => {
    const d = dag({
      phases: [{ name: 'p0', order: 0 }, { name: 'p1', order: 1 }],
      nodes: [
        node({ id: 'a0', templateName: 'a', phase: 'p0' }),
        node({ id: 'a1', templateName: 'b', phase: 'p0' }),
        node({ id: 't', templateName: 'z', phase: 'p1' }),
      ],
      edges: [edge('a0', 't'), edge('a1', 't')],
      parallelGroups: [{ nodeIds: ['a0', 'a1'] }],
    })
    const { layout, edges, report } = runLayout(d)
    // 组成员 → 组外同一目标 ≥2 条 = N→1 出族收编一条总线（2 源桩 + 1 目标桩）
    const busEdges = edges.filter((le) => le.shape === 'bus')
    expect(busEdges).toHaveLength(1)
    expect(busEdges[0].busCount).toBe(2)
    expect(busEdges[0].stubs).toHaveLength(1) // 主干承载首源桩 + 末目标桩，stub = 第二源桩
    expect(report.portConflicts).toEqual([])
    expectAllGreen({ layout, edges, report })
  })
})

// ═══════════ C5/C6：表层 ═══════════

describe('C5 窄条 / C6 标题截断', () => {
  it('纯脚本段折叠 28px 窄条（A7 调整；虚线 + 序号语义由渲染层承载）', () => {
    const d = dag({
      phases: [{ name: '纯脚本段', order: 0 }, { name: 'dev', order: 1 }],
      nodes: [node({ id: 'a', phase: 'dev' })],
    })
    const { layout, report } = runLayout(d)
    const scriptCluster = layout.clusters.find((c) => c.phase === '纯脚本段')!
    expect(scriptCluster.scriptOnly).toBe(true)
    expect(scriptCluster.width).toBe(SCRIPT_ONLY_W)
    expect(report.scriptOnlyWidthWrong).toEqual([])
  })

  it('0 节点 run 不渲染分区（clusters = []，D12 修复）', () => {
    const d = dag({
      phases: [{ name: 'batch', order: 0 }, { name: '纯脚本', order: 1 }],
      nodes: [],
    })
    const { layout, report } = runLayout(d)
    expect(layout.clusters).toEqual([])
    expect(report.zeroNodeClusters).toBe(false)
  })

  it('长分区标题截断到分区宽 − 24（titleText 常显截短，全文由 title 悬停）', () => {
    const longName = '审查修复循环（每轮重审活跃维度）超长分区标题测试用例文本继续加长'
    const d = dag({
      phases: [{ name: longName, order: 0 }],
      nodes: [node({ id: 'a', phase: longName })],
    })
    const { layout, report } = runLayout(d)
    const cluster = layout.clusters[0]
    expect(cluster.titleText.length).toBeLessThan(longName.length)
    expect(cluster.titleText.endsWith('…')).toBe(true)
    expect(report.titleOverflow).toEqual([])
  })

  it('短标题不截断（titleText = 全名）', () => {
    const d = dag({
      phases: [{ name: 'gates', order: 0 }],
      nodes: [node({ id: 'a', phase: 'gates' })],
    })
    const { layout } = runLayout(d)
    expect(layout.clusters[0].titleText).toBe('gates')
  })
})

// ═══════════ C4：几何检测器（68 格形态矩阵） ═══════════

describe('C4 检测器四不变量 × 形态矩阵（拓扑列式布局下的格穷举）', () => {
  const COLS = ['p0', 'p1', 'p2', 'p3']
  const KINDS = ['sequence', 'dataflow', 'conditional', 'loop-back'] as const
  /** kind × 列关系 × 行关系穷举（拓扑列式布局下行关系由 C2 推导，构造后全绿判定）。 */
  const matrixCases: Array<{ name: string; build: () => WorkflowDag }> = []
  for (const kind of KINDS) {
    for (let src = 0; src < COLS.length; src++) {
      for (let dst = 0; dst < COLS.length; dst++) {
        if (src === dst) continue // 同列单节点自连不存在（自环单独构造）
        matrixCases.push({
          name: `${kind} p${src}→p${dst}`,
          build: () => {
            const nodes: WorkflowDagNode[] = COLS.flatMap((ph, ci) => [0, 1].map((ri) => node({ id: `n${ci}${ri}`, templateName: `n${ci}${ri}`, phase: ph })))
            const from = `n${src}0`
            const to = `n${dst}${src === dst ? 0 : 1}`
            return dag({
              phases: COLS.map((name, order) => ({ name, order })),
              nodes,
              edges: [edge(from, to, kind, 'mx', kind === 'conditional' ? 'fixMode === true' : undefined)],
            })
          },
        })
      }
    }
  }

  it(`形态矩阵 ${matrixCases.length} 格：每格零穿卡 / 端点合法唯一 / 零共线 / 徽章三零 / 方向不变量`, () => {
    const defects: string[] = []
    for (const c of matrixCases) {
      const d = c.build()
      const { layout, edges, report } = runLayout(d)
      if (!reportOk(report)) defects.push(`${c.name}: ${JSON.stringify(report)}`)
      expect(layout.clusters.length).toBeGreaterThan(0)
      expect(edges.length).toBe(1)
    }
    expect(defects).toEqual([])
  })

  it('自环构造（12 脚本形态的合成补位）：布法 C 环体 + 检测器全绿', () => {
    const d = dag({
      phases: [{ name: 'p0', order: 0 }],
      nodes: [node({ id: 'fixer', templateName: 'fix-loop', phase: 'p0' })],
      edges: [edge('fixer', 'fixer', 'loop-back', 'self-loop')],
      loops: [{ id: 'l', nodeIds: ['fixer'], backEdgeId: 'self-loop', label: 'round <= MAX_GATE_ROUNDS' }],
    })
    const { layout, edges, report } = runLayout(d)
    expect(edges[0].shape).toBe('self-loop')
    expect(edges[0].mergedLabels).toEqual(['round <= MAX_GATE_ROUNDS'])
    expectAllGreen({ layout, edges, report })
  })

  it('混合形态（前向 + 跳列 + 回边 + 自环 + 条件徽章并存）检测器全绿', () => {
    const d = dag({
      phases: [
        { name: 'gates', order: 0 },
        { name: 'dev', order: 1 },
        { name: 'review', order: 2 },
        { name: 'fix', order: 3 },
      ],
      nodes: [
        node({ id: 'g', templateName: 'ga', phase: 'gates' }),
        node({ id: 'd', templateName: 'da', phase: 'dev' }),
        node({ id: 'r', templateName: 'ra', phase: 'review' }),
        node({ id: 'f', templateName: 'fa', phase: 'fix' }),
      ],
      edges: [
        edge('g', 'd'),
        edge('d', 'r'),
        { ...edge('r', 'g', 'loop-back', 'lb') },
        edge('g', 'r', 'conditional', 'cond', 'fixMode === true'),
        edge('f', 'f', 'loop-back', 'self'),
        edge('r', 'f'),
      ],
    })
    const { layout, edges, report } = runLayout(d)
    expect(edges.find((le) => le.edge.id === 'self')?.shape).toBe('self-loop')
    expectAllGreen({ layout, edges, report })
  })
})

// ═══════════ V4 证据断言：11 产物 + 真实 run 脱敏投影 ═══════════

type FixtureDagJson = {
  nodes: Array<WorkflowDagNode>
  edges: WorkflowDagEdge[]
  phases: Array<{ name: string; order: number }>
  parallelGroups: Array<{ nodeIds: string[] }>
  loops: unknown[]
}

describe('V4 证据断言：11 产物 + 真实 run 投影（检测器全绿）', () => {
  const productFixture = JSON.parse(
    readFileSync(resolve(__dirname, 'fixtures', 'product-dag-full.json'), 'utf-8'),
  ) as { _meta: { note: string }; scripts: Array<{ name: string; dag: FixtureDagJson }> }
  const runFixture = JSON.parse(
    readFileSync(resolve(__dirname, 'fixtures', 'real-run-displays.json'), 'utf-8'),
  ) as { _meta: { note: string }; runs: Array<{ workflow: string; runCount: number; dag: FixtureDagJson; zones: Record<string, number> }> }

  it('11 产物：布局 + 路由 + 检测器全绿（含 0 节点产物 clusters = []）', () => {
    const defects: string[] = []
    for (const s of productFixture.scripts) {
      const d = dag({ ...s.dag, loops: [] as never[] })
      const { layout, report } = runLayout(d)
      if (!reportOk(report)) defects.push(`${s.name}: ${JSON.stringify(report)}`)
      if (s.dag.nodes.length === 0) expect(layout.clusters).toEqual([])
    }
    expect(defects).toEqual([])
  })

  it('真实 run 脱敏投影：布局 + 路由 + 检测器全绿（实例卡区高度随 zones 表）', () => {
    const defects: string[] = []
    for (const r of runFixture.runs) {
      const d = dag({ ...r.dag, loops: [] as never[] })
      const zones = new Map(Object.entries(r.zones))
      const { layout, edges, report } = runLayout(d, zones)
      if (!reportOk(report)) defects.push(`${r.workflow}: ${JSON.stringify(report)}`)
      if (d.nodes.length === 0) expect(layout.clusters).toEqual([])
      else expect(layout.clusters.length).toBeGreaterThan(0)
      expect(edges.length).toBe(d.edges.length)
    }
    expect(defects).toEqual([])
  })

  it('dev-merge-gates 实例事实序：同列实例链约束下「同列向上 = 0」构造性成立', () => {
    const script = productFixture.scripts.find((s) => s.name === 'dev-merge-gates')
    expect(script).toBeDefined()
    const d = dag({ ...(script?.dag as FixtureDagJson), loops: [] as never[] })
    // gates 列执行链（gate-fix → smoke-fix → changeset）的实例序约束
    const order = new Map<string, number>([
      [script?.dag.nodes.find((n) => n.templateName.includes('gate-fix'))?.id ?? '', 0],
      [script?.dag.nodes.find((n) => n.templateName.includes('smoke-fix'))?.id ?? '', 1],
      [script?.dag.nodes.find((n) => n.templateName.includes('changeset'))?.id ?? '', 2],
    ].filter(([k]) => k !== '') as Array<[string, number]>)
    const { layout, edges, report } = runLayout(d, new Map(d.nodes.map((n) => [n.id, instanceZoneHeight(1)])), order)
    expect(report.sameColumnUpward).toEqual([])
    // 同列前向边目标在源下方
    const byId = new Map(layout.nodes.map((ln) => [ln.node.id, ln] as const))
    for (const le of edges) {
      if (le.shape !== 'forward-same') continue
      const from = byId.get(le.edge.from)!
      const to = byId.get(le.edge.to)!
      expect(to.y).toBeGreaterThan(from.y)
    }
    expectAllGreen({ layout, edges, report })
  })
})

// 自环几何检查用的 rise 常量（layout-shapes SELF_LOOP_RISE 的白盒对照值）
const SELF_RISE_CHECK = 14

// ═══ 来源：gantt-memo.test.ts（W6 分段派生记忆化单测）═══
// 同族纯派生面（布局 ← 事件流），与上文共享「输入 = 纯数据、输出 = 派生结果」的白盒口径。

/** 最小事件流 fixture：phase 启动 + agent 派发/终局 + run 终局（分段派生的完备输入形态） */
function eventsFixture(): WorkflowRunEventEntry[] {
  return [
    { type: 'run-created', ts: 1000, runId: 'run-1', workflowName: 'wf', argsSummary: '-' },
    { type: 'phase-started', ts: 1010, phase: 'alpha' },
    { type: 'agent-started', ts: 1020, taskIndex: 0, agentName: 'reviewer-a', attempt: 1, phase: 'alpha' },
    { type: 'agent-settled', ts: 1100, taskIndex: 0, attempt: 1, outcome: 'done' },
    { type: 'phase-settled', ts: 1110, phase: 'alpha', outcome: 'done' },
    { type: 'run-settled', ts: 1120, outcome: 'done' },
  ] as unknown as WorkflowRunEventEntry[]
}

describe('createMemoizedGanttSegments — 同引用命中缓存（W6）', () => {
  it('相同 events 引用重复派生：命中缓存返回同一结果对象（引用全等）', () => {
    const memo = createMemoizedGanttSegments()
    const events = eventsFixture()

    const first = memo.derive(events)
    const second = memo.derive(events)
    const third = memo.derive(events)

    expect(second).toBe(first)
    expect(third).toBe(first)
    // 命中缓存时不再重算：结果与直接派生逐字段等价（首算正确性锚）
    expect(first).toEqual(deriveWorkflowGanttSegments(events))
  })

  it('数组引用变化（内容相同的重建数组）→ 重算：结果引用更新、内容逐字段等价', () => {
    const memo = createMemoizedGanttSegments()
    const events = eventsFixture()
    const first = memo.derive(events)
    const rebuilt = [...events] // 同内容新引用（store 拉取替换数组的生产形态）
    const second = memo.derive(rebuilt)

    expect(second).not.toBe(first)
    expect(second).toEqual(first)
    // 新引用再次派生命中新缓存
    expect(memo.derive(rebuilt)).toBe(second)
  })

  it('每实例独立缓存（工厂两次创建互不共享）——非模块级可变量的实例隔离', () => {
    const memoA = createMemoizedGanttSegments()
    const memoB = createMemoizedGanttSegments()
    const events = eventsFixture()

    const fromA = memoA.derive(events)
    const fromB = memoB.derive(events)
    expect(fromA).not.toBe(fromB)
    expect(fromA).toEqual(fromB)
    expect(memoA.derive(events)).toBe(fromA)
    expect(memoB.derive(events)).toBe(fromB)
  })

  it('空事件流输入：合法空容器输出，重复同引用命中缓存', () => {
    const memo = createMemoizedGanttSegments()
    const empty: WorkflowRunEventEntry[] = []
    const first = memo.derive(empty)
    expect(first.attemptSegments).toEqual([])
    expect(first.phaseBands).toEqual([])
    expect(first.phaseCards).toEqual([])
    expect(memo.derive(empty)).toBe(first)
  })
})
