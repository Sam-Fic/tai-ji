/**
 * toolCall（过程卡单步详情）内容域选中态（2026-11-28 用户裁决：过程卡工具步点击进右抽屉
 * tab，不再走 420px 浮层）。
 *
 * per-session 分区（useSessionScopedState，ADR-0049），键 = drawerSessionKey，与 bash-task 同构。
 * 写侧 = setToolCallView（coordination.selectToolCall 编排：过程卡成员行点击 / 面板头行 ‹ › 步进）；
 * 读侧 = useToolCallSelection（ToolCallDetailPanel + useDrawerContentDispatch 注入判定）。
 *
 * 两字段分工：selectedToolCallId = 当前展示的工具调用（undefined = 未选中 → tab 显空态）；
 * siblingToolCallIds = 打开时刻过程卡窗口内的工具步 id 序（行序快照，头行「‹ › · N / M」步进依据）。
 * 锚定 id 而非对象引用：core applyEntry 是不可变替换形态——工具完成时块对象整体替换，
 * 按 id 从 chat store 现查拿到的是最新对象，running → completed 翻转在面板里实时跟随。
 */
import { computed, reactive } from 'vue'
import type { ComputedRef } from 'vue'
import { useSessionScopedState } from '../../../foundation/use-session-scoped-state'
import { drawerSessionKey } from '../control'

export interface ToolCallSelectionState { // oe-exempt:20261128:framework:类型契约先行——selection 分区契约，renderer 消费方 ToolCallDetailPanel 即本批 D1 单元
  /** toolCall tab 当前展示的工具调用 id（pi toolCallId，跨对象替换稳定）；undefined = 未选中 */
  selectedToolCallId?: string
  /** 打开时刻过程卡窗口内的工具步 id 序（行序快照）；头行步进只在本序内移动 */
  siblingToolCallIds?: readonly string[]
}

function createDefaultToolCallSelection(): ToolCallSelectionState {
  // reactive 容器契约（ADR-0049 W2 教训）：plain object 的 mutate 不触发下游重算
  return reactive({})
}

const selection = useSessionScopedState<ToolCallSelectionState>(
  drawerSessionKey,
  createDefaultToolCallSelection,
)

const NO_SIBLINGS: readonly string[] = []

/** toolCall 选中态视图（当前分区，切 session 自动跟随） */
export function useToolCallSelection(): {
  selectedToolCallId: ComputedRef<string | undefined>
  siblingToolCallIds: ComputedRef<readonly string[]>
  } {
  return {
    selectedToolCallId: computed(() => selection.current.value.selectedToolCallId),
    siblingToolCallIds: computed(() => selection.current.value.siblingToolCallIds ?? NO_SIBLINGS),
  }
}

/**
 * 设置 toolCall tab 当前工具调用（undefined = 清选中 → 面板显空态）。
 * siblingIds 缺省 = 保留分区已有兄弟序（头行步进只换 id 不重传序）；显式传数组 = 覆盖快照。
 */
export function setToolCallView(toolCallId: string | undefined, siblingIds?: readonly string[]): void {
  const state = selection.current.value
  state.selectedToolCallId = toolCallId
  if (siblingIds !== undefined) state.siblingToolCallIds = siblingIds
}

/** 清空 toolCall 选中态分区（测试隔离用）。生产代码禁止调用。 */
export function _resetToolCallSelectionForTest(): void {
  selection._clearAllForTest()
}
