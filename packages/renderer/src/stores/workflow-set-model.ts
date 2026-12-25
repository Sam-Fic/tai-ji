/**
 * WorkflowSetModelPopover 全局单例开合态（Pinia store，跨 split mode / 多托盘实例共享一份）。
 *
 * 薄命令 `taiji.workflowSetModel` 只调 `openForRun` 打开浮卡，不直接发 RPC；浮卡确认后
 * 由卡片自身经 `useWorkflowNextStore().runAction` 派发并在成功/失败分支呈现回执。
 * `triggerElement` 只留在 store 实例闭包内（非响应式 DOM 引用），供外部点击排除触发钮与
 * resize/scroll 时重读实时锚点矩形；其余状态均为可序列化标量/纯对象。
 */
import { ref } from 'vue'
import { defineStore } from 'pinia'

export const SET_MODEL_POPOVER_WIDTH = 352
const POPOVER_MARGIN = 8
const POPOVER_HORIZONTAL_INSET = 16
const ANCHOR_GAP = 6
const DEFAULT_RIGHT_OFFSET = 24
const DEFAULT_BOTTOM_OFFSET = 88
/** 卡片收起菜单时的估算高度（用于开卡瞬间的上下翻转决策；挂载后按实测高度校正） */
export const SET_MODEL_POPOVER_ESTIMATED_HEIGHT = 248

export type SetModelAnchorRect = {
  top: number
  left: number
  right: number
  bottom: number
  width: number
  height: number
}

export type SetModelAnchor = {
  rect: SetModelAnchorRect | null
  element: HTMLElement | null
}

function toAnchorRect(rect: DOMRect): SetModelAnchorRect {
  return {
    top: rect.top,
    left: rect.left,
    right: rect.right,
    bottom: rect.bottom,
    width: rect.width,
    height: rect.height,
  }
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), Math.max(min, max))
}

/**
 * 锚定点击按钮（右缘对齐、优先下方、下方空间不足翻到上方）并做视口钳制；
 * 拿不到锚点时回落视口右下（composer 上方右侧）的合理默认位置。
 */
export function computeSetModelPopoverPosition(
  anchor: SetModelAnchorRect | null,
  viewportWidth: number,
  viewportHeight: number,
  estimatedHeight: number = SET_MODEL_POPOVER_ESTIMATED_HEIGHT,
): { left: number; top: number } {
  const width = Math.min(SET_MODEL_POPOVER_WIDTH, Math.max(0, viewportWidth - POPOVER_HORIZONTAL_INSET))
  const maxLeft = viewportWidth - width - POPOVER_MARGIN
  const maxTop = viewportHeight - POPOVER_MARGIN
  if (!anchor) {
    return {
      left: clamp(viewportWidth - width - DEFAULT_RIGHT_OFFSET, POPOVER_MARGIN, maxLeft),
      top: clamp(viewportHeight - estimatedHeight - DEFAULT_BOTTOM_OFFSET, POPOVER_MARGIN, maxTop),
    }
  }
  const left = clamp(anchor.right - width, POPOVER_MARGIN, maxLeft)
  const belowTop = anchor.bottom + ANCHOR_GAP
  const aboveTop = anchor.top - estimatedHeight - ANCHOR_GAP
  let top = belowTop
  if (belowTop + estimatedHeight > viewportHeight - POPOVER_MARGIN && aboveTop >= POPOVER_MARGIN) {
    top = aboveTop
  }
  return { left, top: clamp(top, POPOVER_MARGIN, maxTop) }
}

/**
 * 薄命令触发瞬间解析锚点：优先「tray 面板内的聚焦按钮」，其次可见的 tray-panel 元素，
 * 都拿不到返回 null（由 computeSetModelPopoverPosition 走默认位置）。
 */
export function resolveSetModelAnchor(): SetModelAnchor {
  const active = document.activeElement
  if (
    active instanceof HTMLElement
    && active.closest('[data-testid="tray-panel"]') !== null
    && (active.tagName === 'BUTTON' || active.getAttribute('role') === 'button')
  ) {
    return { rect: toAnchorRect(active.getBoundingClientRect()), element: active }
  }
  const panels = Array.from(document.querySelectorAll<HTMLElement>('[data-testid="tray-panel"]'))
  for (const panel of panels) {
    const rect = panel.getBoundingClientRect()
    if (rect.width > 0 && rect.height > 0) {
      return {
        rect: {
          top: rect.top,
          bottom: rect.top,
          left: rect.left,
          right: rect.right,
          width: rect.width,
          height: 0,
        },
        element: null,
      }
    }
  }
  return { rect: null, element: null }
}

export const useWorkflowSetModelStore = defineStore('workflowSetModel', () => {
  const isOpen = ref(false)
  const sessionId = ref<string | null>(null)
  const runId = ref<string | null>(null)
  const anchorRect = ref<SetModelAnchorRect | null>(null)
  /** 每次 open 递增：Host 用它作子卡片 key 的一部分，切 run / 重开必重置草稿 */
  const openSeq = ref(0)
  let triggerElement: HTMLElement | null = null

  function openForRun(targetSessionId: string, targetRunId: string, anchor: SetModelAnchor): void {
    if (!targetSessionId || !targetRunId) return
    sessionId.value = targetSessionId
    runId.value = targetRunId
    anchorRect.value = anchor.rect
    triggerElement = anchor.element
    isOpen.value = true
    openSeq.value += 1
  }

  function close(): void {
    isOpen.value = false
  }

  /** 当前锚点矩形：触发钮仍在 DOM 中则实时量取（滚动/缩放后跟随），否则用开卡快照 */
  function currentAnchorRect(): SetModelAnchorRect | null {
    if (triggerElement !== null && triggerElement.isConnected) {
      return toAnchorRect(triggerElement.getBoundingClientRect())
    }
    return anchorRect.value
  }

  function isTriggerTarget(target: EventTarget | null): boolean {
    return triggerElement !== null && target instanceof Node && triggerElement.contains(target)
  }

  return {
    isOpen,
    sessionId,
    runId,
    anchorRect,
    openSeq,
    openForRun,
    close,
    currentAnchorRect,
    isTriggerTarget,
  }
})
