/**
 * 列式布局产物数据形状单源（DagLayoutNode / DagLayoutCluster / 共享布局常量）。
 *
 * 独立成文件的原因：layout-skip-lanes（skip-lane 横行分配）与 layout（编排器）互相
 * 消费对方的产物——类型与共享常量若留在任一侧都会形成 import 环（fallow 循环依赖
 * fail / C-data-27）。本文件只承载零依赖的数据形状与常量，layout 与 layout-skip-lanes
 * 单向下依赖于此；消费方经 layout 的 re-export 零改动。
 */

import type { WorkflowDagNode } from '@taiji/shared'

/** 分区簇底部内边距（px）——簇内容底线与簇框的间距。 */
export const CLUSTER_PAD_BOTTOM = 12

/** 布局后的节点几何（x/y = 主体左上角，h = 主体高恒 DAG_NODE_H）。 */
export interface DagLayoutNode { // oe-exempt:20261002:framework:workflow-viz 布局产物数据形状类型——列式布局纯函数的输出契约（数据形状非抽象接口，layout 单源）
  node: WorkflowDagNode
  /** 渲染键（展示键）：单分区节点 = node.id；复制节点 = `<nodeId>@<phase>`（单源 blueprint-attribution）。 */
  key: string
  x: number
  y: number
  h: number
  /** 实例卡区总高（含与主体的上间隙；回边总线底锚与穿卡障碍盒消费）。 */
  zoneH: number
}

/** 布局后的 phase 分区矩形（背景分区列）。 */
export interface DagLayoutCluster { // oe-exempt:20261002:framework:workflow-viz 布局产物数据形状类型——列式布局纯函数的输出契约（数据形状非抽象接口，layout 单源）
  phase: string
  x: number
  y: number
  width: number
  height: number
  /**
   * 纯脚本段（C5 窄条）：无归属调用点的非 default 分区。渲染层出虚线边框 +
   * 窄条竖排序号；空 default 分区（解析器缺省兜底名）整体消隐不占列。
   */
  scriptOnly: boolean
  /** 分区展示序号（1 起，执行序）。渲染层副标题消费。 */
  order: number
  /** 分区归属调用点数（副标题「n 调用点」数据源）。 */
  nodeCount: number
  /** 谓词徽章带行数（≥1；列内条件边按需增行——A9 修复的槽位分配）。 */
  badgeBandRows: number
  /** 徽章带行 0 基线 y（行 k 基线 = 本值 − BADGE_BAND_ROW_H×k；渲染与路由徽章锚单源）。 */
  badgeBandBaseY: number
  /** C6 标题常显文本（截断到分区宽 − TITLE_TRUNCATE_INSET；窄条不截断，渲染层竖排）。 */
  titleText: string
}
