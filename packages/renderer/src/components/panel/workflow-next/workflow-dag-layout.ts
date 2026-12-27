/**
 * workflow-next 运行态 DAG 布局推导（纯函数 + 几何常量）。
 *
 * 波次（列）判据为什么用时间区间重叠：运行态新域契约只有扁平的 steps（每 stepIndex 一行
 * 最新 attempt），不静态解析脚本源码也不带 callSiteId；步骤间真实并发关系唯一可得的
 * 确定性事实就是 step 执行时间区间 [startedAt, settledAt] 是否重叠——并行调用的区间
 * 相交，顺序调用严格先后。区间重叠 → 同波（并发），否则开新波（上一波全部落定后才开始）；
 * 相邻波全连表达「上一波全部完成后下一波开始」的 fan-out / fan-in DAG。
 */
import type { WorkflowStepView } from '@taiji/shared/workflow-next'

/** 节点卡固定尺寸（与 DAG 画布几何解耦，布局只做坐标计算）。 */
export const DAG_NODE_WIDTH = 224
export const DAG_NODE_HEIGHT = 84
export const DAG_GAP_X = 56
export const DAG_GAP_Y = 16
export const DAG_PAD = 16

/** 箭头三角形（指向目标节点左中）的几何尺寸。 */
const ARROW_LENGTH = 8
const ARROW_HALF_HEIGHT = 4
/** 画布四周留白按上下/左右双侧计入。 */
const PAD_BOTH_SIDES = 2
/** 几何中点与贝塞尔控制点的半程换算分母。 */
const MIDPOINT_DIVISOR = 2

/**
 * 节点标识单源：`${stepIndex}:${attempt}`（resume 重派 attempt 变化即 key 变化）。
 * DAG 节点 / 选中态 / 父 pane 的 selectedKey 三处共用同一公式，防各自手写漂移。
 */
export function stepNodeKey(step: Pick<WorkflowStepView, 'stepIndex' | 'attempt'>): string {
  return `${step.stepIndex}:${step.attempt}`
}

export interface WorkflowDagNode { // oe-exempt:20261227:framework:DAG 布局返回形状（组件与单测双消费的纯数据契约）
  /** `${stepIndex}:${attempt}`（resume 重派 attempt 变化时 key 随之变化）。 */
  key: string
  step: WorkflowStepView
  x: number
  y: number
  width: number
  height: number
  /** 波次列号（0 起）。 */
  col: number
  /** 同波内垂直行号（0 起）。 */
  row: number
}

export interface WorkflowDagEdge { // oe-exempt:20261227:framework:DAG 布局返回形状（组件与单测双消费的纯数据契约）
  key: string
  fromKey: string
  toKey: string
  /** 源节点右中 → 目标节点左中的三次贝塞尔 path d。 */
  path: string
  /** 目标端箭头三角形 path d（填充型）。 */
  arrowPath: string
}

export interface WorkflowDagLayout { // oe-exempt:20261227:framework:DAG 布局返回形状（组件与单测双消费的纯数据契约）
  nodes: WorkflowDagNode[]
  edges: WorkflowDagEdge[]
  width: number
  height: number
}

type Wave = {
  items: WorkflowStepView[]
  /** 当前波的最大结束时刻（走 running 步无 settledAt 时为 Infinity）。 */
  maxEnd: number
}

/**
 * 推导 DAG 布局：按 stepIndex 升序分波 → 同波垂直堆叠、各波相对最高波垂直居中 → 列 x 递增
 * → 相邻波全连边。空输入返回零尺寸空布局（调用方走 EmptyState，不依赖坐标）。
 */
export function deriveWorkflowDagLayout(steps: readonly WorkflowStepView[]): WorkflowDagLayout {
  const ordered = [...steps].sort((a, b) => a.stepIndex - b.stepIndex)
  if (ordered.length === 0) return { nodes: [], edges: [], width: 0, height: 0 }

  const waves: Wave[] = []
  for (const step of ordered) {
    // settledAt 缺省（running）视为尚未落定，结束时刻 Infinity——它占住的波不会提前收口。
    const end = step.settledAt ?? Number.POSITIVE_INFINITY
    const current = waves[waves.length - 1]
    // startedAt === 上一波 maxEnd（同一时刻边界）不算重叠：上一波已落定才开下一步 → 新波。
    if (current !== undefined && step.startedAt < current.maxEnd) {
      current.items.push(step)
      current.maxEnd = Math.max(current.maxEnd, end)
    } else {
      waves.push({ items: [step], maxEnd: end })
    }
  }

  const tallest = Math.max(...waves.map((wave) => wave.items.length))
  const contentHeight = tallest * DAG_NODE_HEIGHT + (tallest - 1) * DAG_GAP_Y
  const width = DAG_PAD * PAD_BOTH_SIDES + waves.length * DAG_NODE_WIDTH + (waves.length - 1) * DAG_GAP_X
  const height = DAG_PAD * PAD_BOTH_SIDES + contentHeight

  const nodes: WorkflowDagNode[] = []
  const nodesByCol: WorkflowDagNode[][] = []
  waves.forEach((wave, col) => {
    const colHeight = wave.items.length * DAG_NODE_HEIGHT + (wave.items.length - 1) * DAG_GAP_Y
    const startY = DAG_PAD + (contentHeight - colHeight) / MIDPOINT_DIVISOR
    const colNodes: WorkflowDagNode[] = []
    wave.items.forEach((step, row) => {
      const node: WorkflowDagNode = {
        key: stepNodeKey(step),
        step,
        x: DAG_PAD + col * (DAG_NODE_WIDTH + DAG_GAP_X),
        y: startY + row * (DAG_NODE_HEIGHT + DAG_GAP_Y),
        width: DAG_NODE_WIDTH,
        height: DAG_NODE_HEIGHT,
        col,
        row,
      }
      nodes.push(node)
      colNodes.push(node)
    })
    nodesByCol.push(colNodes)
  })

  const edges: WorkflowDagEdge[] = []
  for (let col = 0; col < nodesByCol.length - 1; col += 1) {
    for (const from of nodesByCol[col]) {
      for (const to of nodesByCol[col + 1]) {
        const x1 = from.x + from.width
        const y1 = from.y + from.height / MIDPOINT_DIVISOR
        const x2 = to.x
        const y2 = to.y + to.height / MIDPOINT_DIVISOR
        const bend = Math.max(0, (x2 - x1) / MIDPOINT_DIVISOR)
        edges.push({
          key: `${from.key}->${to.key}`,
          fromKey: from.key,
          toKey: to.key,
          path: `M ${x1} ${y1} C ${x1 + bend} ${y1}, ${x2 - bend} ${y2}, ${x2} ${y2}`,
          arrowPath: `M ${x2} ${y2} L ${x2 - ARROW_LENGTH} ${y2 - ARROW_HALF_HEIGHT} L ${x2 - ARROW_LENGTH} ${y2 + ARROW_HALF_HEIGHT} Z`,
        })
      }
    }
  }

  return { nodes, edges, width, height }
}
