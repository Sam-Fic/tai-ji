// edge-geometry 定向单测（canvas2 连线几何路由——demo 渲染器规则移植的纯函数层）。
// 覆盖：同列右细道 / 相邻列走廊中点 / 虚节点行分配（R-S1：净距/走廊错开/越顶预留）/
// 回边通道分层（R-B2：loopNest 降序占深道/泳道垫高）/ 汇流总线（R-B1：桩-干线-主干-
// 汇流锚点与主干 y 重叠区间规则）/ 自环固定形态 / 全路由烟囱（零 NaN、通道标注契约）。
import { describe, expect, it } from 'vitest'

import {
  BACK_CHANNEL_BASE_GAP,
  BACK_CHANNEL_STEP,
  BUS_TRUNK_INSET,
  SKIP_CORRIDOR_BASE,
  SKIP_CORRIDOR_STEP,
  SKIP_LANE_MIN_CLEARANCE,
  SKIP_LANE_TOP_GAP,
  SKIP_LANE_TOP_MIN,
  backChannelLabel,
  laneReservedBottom,
  routeEdges,
  type GeoEdge,
  type GeoNode,
} from '../edge-geometry'

/** 构造几何节点（x/y/w/h + 成员行中心；headY = y + 15）。 */
function node(key: string, x: number, y: number, w = 200, h = 60, memberRows?: number[]): GeoNode {
  return { key, x, y, w, h, headY: y + 15, memberRows: memberRows ?? [y + 15], loopNest: 0, pending: false }
}

function edge(partial: Partial<GeoEdge> & { id: string; from: string; to: string }): GeoEdge {
  return {
    kind: 'forward',
    spanCols: 1,
    lane: 1,
    dashed: false,
    structure: false,
    loopNest: 0,
    ...partial,
  }
}

/** path data 的指令序列（M/H/V 拆词；trim 掉指令间空格残留）。 */
function commands(d: string): string[] {
  return (d.match(/[MHV][^MHV]*/g) ?? []).map((s) => s.trim())
}

describe('edge-geometry（连线几何路由）', () => {
  it('同列右细道：源下四分位出 → 右车道（base + 6×laneIndex）→ 目标头行中心入（目标右缘）', () => {
    const a = node('a', 100, 200, 200, 80)
    const b = node('b', 100, 320, 200, 60)
    const result = routeEdges({ a, b }, [edge({ id: 'e0', from: 'a', to: 'b', spanCols: 0 })], {})
    expect(result.routed).toHaveLength(1)
    const d = result.routed[0]?.d ?? ''
    // M 起点在源右缘、y 为下四分位（200 + max(33, 60) = 260）
    expect(d.startsWith('M300,260')).toBe(true)
    // 车道 x = 右缘 + 10；终点回到目标右缘、y = 目标头行中心
    expect(d).toContain(`H${300 + 10}`)
    expect(d.endsWith(`H300`)).toBe(true)
    expect(d).toContain('V335')
  })

  it('相邻列走廊：竖线 x = 两卡间距中点，目标左缘入（case 34）', () => {
    const a = node('a', 100, 100)
    const b = node('b', 400, 100)
    const result = routeEdges({ a, b }, [edge({ id: 'e0', from: 'a', to: 'b' })], {})
    const d = result.routed[0]?.d ?? ''
    // sx = 300, tx = 400, via = 中点 350（区间 [312, 388] 内）
    expect(d).toBe('M300,115 H350 V115 H400')
  })

  it('走廊 clamp：间距过窄（< 2×12）时 via 回退裸中点，不产生倒置区间', () => {
    const a = node('a', 100, 100)
    const b = node('b', 330, 100) // gutter = 30
    const result = routeEdges({ a, b }, [edge({ id: 'e0', from: 'a', to: 'b' })], {})
    const d = result.routed[0]?.d ?? ''
    expect(d).toBe('M300,115 H315 V115 H330')
  })

  it('虚节点行（R-S1）：候选 = 横跨区间最高顶 − 16；净距不足逐级上移；同源列走廊错开', () => {
    const a1 = node('a1', 100, 100)
    const b1 = node('b1', 700, 100)
    const a2 = node('a2', 100, 300)
    const b2 = node('b2', 700, 300)
    const edges = [
      edge({ id: 's1', from: 'a1', to: 'b1', spanCols: 2 }),
      edge({ id: 's2', from: 'a2', to: 'b2', spanCols: 2 }),
    ]
    const result = routeEdges({ a1, b1, a2, b2 }, edges, {})
    expect(result.routed).toHaveLength(2)
    // 两条边横跨区间同为 [100,900] → 候选同为 84；第二条净距 < 10 → 上移至 74
    const d1 = result.routed[0]?.d ?? ''
    const d2 = result.routed[1]?.d ?? ''
    expect(d1).toContain(`V${100 - SKIP_LANE_TOP_GAP}`)
    expect(d2).toContain(`V${100 - SKIP_LANE_TOP_GAP - SKIP_LANE_MIN_CLEARANCE}`)
    // 路径形态：源端口出 → 走廊 xIn → 虚行 → 走廊 xOut → 目标端口 → 目标左缘
    expect(commands(d1)).toEqual([`M300,115`, `H${300 + SKIP_CORRIDOR_BASE}`, `V${100 - SKIP_LANE_TOP_GAP}`, `H${700 - SKIP_CORRIDOR_BASE}`, 'V115', 'H700'])
    // 同源列两条跨列边：走廊 x 按 +STEP 错开
    const closeEdges = [
      edge({ id: 'c1', from: 'a1', to: 'b1', spanCols: 2 }),
      edge({ id: 'c2', from: 'a2', to: 'b1', spanCols: 2 }),
    ]
    const closeResult = routeEdges({ a1, b1, a2, b2 }, closeEdges, {})
    const c2 = commands(closeResult.routed.find((r) => r.edge.id === 'c2')?.d ?? '')
    expect(c2[1]).toBe(`H${300 + SKIP_CORRIDOR_BASE + SKIP_CORRIDOR_STEP}`)
  })

  it('同源列密集交叉：候选净距不足 → 上移 10（demo R-S1），越顶出 padTop 兜底信号', () => {
    const a1 = node('a1', 100, 100)
    const a2 = node('a2', 100, 104) // 同列紧邻
    const b = node('b', 700, 100)
    const edges = [
      edge({ id: 's1', from: 'a1', to: 'b', spanCols: 2 }),
      edge({ id: 's2', from: 'a2', to: 'b', spanCols: 2 }),
    ]
    const result = routeEdges({ a1, a2, b }, edges, {})
    const ys = result.routed.map((r) => commands(r.d).find((c) => c.startsWith('V')) ?? '')
    // 第一条候选 84；第二条候选 88（84 与 88 净距 4 < 10 → 上移至 74）
    expect(ys[0]).toBe('V84')
    expect(ys[1]).toBe(`V${84 - SKIP_LANE_MIN_CLEARANCE}`)
    expect(result.padTop).toBe(0)
    // 越顶形态：节点贴 wrapper 顶（y=20 → 候选 4 < TOP_MIN 12）→ padTop = 8
    const top1 = node('t1', 100, 20)
    const top2 = node('t2', 700, 20)
    const topResult = routeEdges({ t1: top1, t2: top2 }, [edge({ id: 's', from: 't1', to: 't2', spanCols: 2 })], {})
    expect(topResult.padTop).toBe(SKIP_LANE_TOP_MIN - (20 - SKIP_LANE_TOP_GAP))
  })

  it('回边通道（R-B2）：通道 y = 泳道内容底 + 30；loopNest 降序占深道；垫高 = 基距 + 步距×(n−1) + 标注位', () => {
    const a = node('a', 100, 100, 200, 60) // 底 160
    const b = node('b', 400, 100, 200, 60)
    const c = node('c', 700, 100, 200, 60)
    const edges = [
      edge({ id: 'f1', from: 'a', to: 'b' }),
      edge({ id: 'f2', from: 'b', to: 'c' }),
      edge({ id: 'inner', kind: 'back', lane: 1, loopNest: 1, from: 'b', to: 'a' }),
      edge({ id: 'outer', kind: 'back', lane: 1, loopNest: 2, from: 'c', to: 'a' }),
    ]
    const result = routeEdges({ a, b, c }, edges, { 1: 160 })
    const backs = result.routed.filter((r) => r.edge.kind === 'back')
    expect(backs).toHaveLength(2)
    // 内层（loopNest 1）浅道：160 + 30；外层（loopNest 2）深道：160 + 30 + 24（case 47）
    const inner = backs.find((r) => r.edge.id === 'inner')
    const outer = backs.find((r) => r.edge.id === 'outer')
    expect(inner?.channel?.y).toBe(160 + BACK_CHANNEL_BASE_GAP)
    expect(outer?.channel?.y).toBe(160 + BACK_CHANNEL_BASE_GAP + BACK_CHANNEL_STEP)
    expect(result.lanePadBottom[1]).toBe(laneReservedBottom(2))
    // 通道标注文本契约
    expect(inner?.channel?.label).toBe(backChannelLabel(1))
    // 回边路径：底边中点出 → 通道 y → 目标底边中点入
    expect(commands(outer?.d ?? '')).toEqual(['M800,160', `V${160 + BACK_CHANNEL_BASE_GAP + BACK_CHANNEL_STEP}`, 'H200', 'V160'])
  })

  it('汇流总线（R-B1）：源 N 桩 → 源侧干线 → 主干 → 目标侧干线 → M 桩；汇流锚点 = 目标数 + 1；间隙紧张压缩干线偏移', () => {
    const a = node('a', 100, 100, 200, 90, [125, 147, 169]) // 3 成员行
    const b = node('b', 600, 100, 200, 60, [115, 137]) // 2 成员行
    const result = routeEdges({ a, b }, [edge({ id: 'bus1', from: 'a', to: 'b', kind: 'bus' })], {})
    expect(result.routed).toHaveLength(1)
    const r = result.routed[0]
    // 宽间隙（gutter 300 ≥ 2×22）→ 干线 = demo 常量 22：xIn = 322, xOut = 578
    expect(r?.d).toContain('H322')
    expect(r?.d).toContain('M322,125 V169') // 源侧干线
    expect(r?.d).toContain('M578,115 V137') // 目标侧干线
    expect(r?.d).toContain('M578,115 H600') // 目标成员短桩
    // 主干 y：源区间 [125,169] 与目标区间 [115,137] 重叠 [125,137] → 中点 131
    expect(r?.d).toContain('M322,131 H578')
    // 汇流锚点：源侧 1 + 目标侧 1
    expect(r?.junctions).toEqual([
      { x: 100 + 200 + BUS_TRUNK_INSET, y: 147 },
      { x: 600 - BUS_TRUNK_INSET, y: 131 },
    ])
    // 窄间隙（gutter 30）：干线偏移压缩（≥5，gutter×0.35 = 11）
    const c = node('c', 330, 100, 200, 60, [115])
    const narrow = routeEdges({ a, c }, [edge({ id: 'bus2', from: 'a', to: 'c', kind: 'bus' })], {})
    expect(narrow.routed[0]?.d).toContain('H311')
  })

  it('自环固定形态（case 39）：右缘头行带出 → 绕卡顶 → 顶边（右边 − 52）入', () => {
    const a = node('a', 100, 100)
    const result = routeEdges({ a }, [edge({ id: 'self1', from: 'a', to: 'a', kind: 'self', spanCols: 0 })], {})
    expect(commands(result.routed[0]?.d ?? '')).toEqual(['M300,115', 'H316', 'V76', 'H248', 'V100'])
  })

  it('全路由烟囱：缺节点边安全剔除；全部 d 串零 NaN 且以 M 开头', () => {
    const a = node('a', 100, 100)
    const b = node('b', 400, 100)
    const edges = [
      edge({ id: 'ok', from: 'a', to: 'b' }),
      edge({ id: 'ghost', from: 'a', to: 'missing', spanCols: 3 }),
      edge({ id: 'skip-ok', from: 'a', to: 'b', spanCols: 2 }),
    ]
    const result = routeEdges({ a, b }, edges, {})
    expect(result.routed.map((r) => r.edge.id).sort()).toEqual(['ok', 'skip-ok'])
    for (const r of result.routed) {
      expect(r.d.startsWith('M')).toBe(true)
      expect(r.d).not.toContain('NaN')
    }
  })

  it('声明边（fork）：同列路径消费 upper/lower 端口 + 产出标签锚点', () => {
    const entry = node('entry', 100, 200, 200, 80)
    const arm1 = node('arm1', 100, 340, 200, 60)
    const arm2 = node('arm2', 100, 460, 200, 60)
    const fork1 = edge({ id: 'f1', from: 'entry', to: 'arm1', spanCols: 0, fromPort: 'upper', toPort: 'mid', declaration: { branchId: 'branch-1', regionLabel: '并发声明', armId: 'arm-1', role: 'fork', taken: false } })
    const fork2 = edge({ id: 'f2', from: 'entry', to: 'arm2', spanCols: 0, fromPort: 'lower', toPort: 'mid', declaration: { branchId: 'branch-1', regionLabel: '并发声明', armId: 'arm-2', role: 'fork', taken: true } })
    const result = routeEdges({ entry, arm1, arm2 }, [fork1, fork2], {})
    expect(result.routed).toHaveLength(2)
    const [r1, r2] = result.routed as [typeof result.routed[number], typeof result.routed[number]]
    // fork1 从 upper 端口出（钳到头行带 min(headY, y+17) = y+15），fork2 从 lower 出（y+0.75h）
    const start = (d: string): number => Number(/M(\d+),(\d+)/.exec(d)?.[2])
    expect(start(r1.d)).toBe(Math.min(entry.y + 15, entry.y + 11 + 6))
    expect(start(r2.d)).toBe(entry.y + Math.round(entry.h * 0.75))
    // 标签锚点 = 两端点中点（端点 y 按端口函数取值；确定性、零测量）
    expect(r1.labelAnchor?.y).toBe(Math.round((Math.min(entry.y + 15, entry.y + 17) + arm1.y + 15) / 2))
    expect(r2.labelAnchor?.x).toBe(Math.round((entry.x + entry.w + arm2.x) / 2))
  })

  it('声明边（join）：跨列走廊消费 toPort，非声明边无标签锚点', () => {
    const src = node('src', 100, 200, 200, 60)
    const join = node('join', 420, 200, 200, 60)
    const joinEdge = edge({ id: 'j1', from: 'src', to: 'join', spanCols: 1, fromPort: 'mid', toPort: 'lower', declaration: { branchId: 'branch-1', regionLabel: '并发声明', armId: 'arm-1', role: 'join', taken: true } })
    const plain = edge({ id: 'p1', from: 'src', to: 'join', spanCols: 1 })
    const result = routeEdges({ src, join }, [joinEdge, plain], {})
    expect(result.routed).toHaveLength(2)
    const [rj, rp] = result.routed as [typeof result.routed[number], typeof result.routed[number]]
    // join 边落 lower 端口（y + 0.75h）：走廊路径的 V 段 = 目标端口 y
    const endY = (d: string): number => Number(/V(\d+)/.exec(d)?.[1])
    expect(endY(rj.d)).toBe(join.y + 45)
    expect(rp.labelAnchor).toBeUndefined()
  })
})
