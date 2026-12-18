/**
 * SessionItem hover 详情卡状态机（demo .sess-pop 交互）：定位 + 开合 + 按需消息计数拉取。
 *
 * 两路独立开关（事件模型）：
 *  - pointer 悬停：pointerenter 开 / pointerleave 关（demo @mouseenter=openCard 同款，无防扫过延迟）
 *  - 键盘 focus-visible：focusin 开 / focusout（离开行子树）关
 *
 * 不用单一 visible ref 的原因：程序化焦点恢复（右键菜单 / Popover 关闭时 reka 把焦点还给触发
 * 元素）会触发 focusin 而指针不在行上，此后没有任何 pointerleave 能替它收卡。按来源分状态后，
 * 非键盘焦点（鼠标点击 / 菜单恢复）因 :focus-visible 不成立根本不开卡。
 *
 * 收口路径补齐（防离开事件缺失时卡片残留）：滚动 / 窗口失焦 / 拖拽 / 右键菜单打开。
 */
import { computed, ref, type Ref } from 'vue'
import { useEventListener } from '@vueuse/core'
import { fetchSessionMessageCount } from './use-message-count'

/** 卡宽（demo .sess-pop 232px 固定宽）；定位常量 = demo Sidebar.vue openCard 公式：
 *  右弹 gap 8px，右缘 clamp 预留 240（卡宽 232 + 8），视口下缘按卡估高 158 钳制，四边最小 8px */
const DETAIL_CARD_GAP_PX = 8
const DETAIL_VIEWPORT_MARGIN = 240
const DETAIL_CARD_ESTIMATED_H = 158
const DETAIL_MIN_EDGE_PX = 8

export function useDetailCard(
  rootEl: Ref<HTMLElement | null>,
  session: () => { id: string; lastActiveAt: number },
) {
  const pointerHovering = ref(false)
  const keyboardFocused = ref(false)
  const detailVisible = computed(() => pointerHovering.value || keyboardFocused.value)
  const detailStyle = ref<Record<string, string>>({})
  /** 计数段值：null = 未返回 / 拉取失败（该段不渲染，避免闪 0 与失败误显示） */
  const messageCount = ref<number | null>(null)

  /** 开卡触发的按需拉取（缓存命中 lastActiveAt 未变即回，失败占位 null 不缓存） */
  async function loadMessageCount(): Promise<void> {
    messageCount.value = await fetchSessionMessageCount({
      id: session().id,
      lastActiveAt: session().lastActiveAt,
    })
  }

  /** 定位 + 按需拉取消息计数（开卡时调用） */
  function showDetailCard(): void {
    void loadMessageCount()
    const el = rootEl.value
    if (!el) return
    const rect = el.getBoundingClientRect()
    const left = Math.min(
      rect.right + DETAIL_CARD_GAP_PX,
      window.innerWidth - DETAIL_VIEWPORT_MARGIN,
    )
    detailStyle.value = {
      left: `${Math.max(DETAIL_MIN_EDGE_PX, left)}px`,
      top: `${Math.max(DETAIL_MIN_EDGE_PX, Math.min(rect.top, window.innerHeight - DETAIL_CARD_ESTIMATED_H))}px`,
    }
  }

  /** 收掉两路状态（滚动 / 窗口失焦 / 拖拽 / 右键菜单打开共用收口） */
  function dismissDetail(): void {
    pointerHovering.value = false
    keyboardFocused.value = false
  }

  /** 行 hover 进入：立即开卡 */
  function onDetailPointerEnter(): void {
    pointerHovering.value = true
    showDetailCard()
  }

  /** 行 hover 离开：只收 pointer 路（键盘 focus-visible 仍成立时卡片保留） */
  function onDetailPointerLeave(): void {
    pointerHovering.value = false
  }

  /** 卡体进入：卡为纯展示不可进入（demo @mouseenter=closeCard）——收 pointer 路 */
  function onDetailCardPointerEnter(): void {
    pointerHovering.value = false
  }

  /** 键盘进入开卡：只认 :focus-visible（键盘 Tab / Shift+F10 路径）。鼠标点击行与
   *  reka 菜单关闭的焦点恢复不匹配 :focus-visible，不开卡。 */
  function onDetailFocusIn(e: FocusEvent): void {
    const target = e.target
    if (!(target instanceof HTMLElement) || typeof target.matches !== 'function') return
    if (!target.matches(':focus-visible')) return
    keyboardFocused.value = true
    showDetailCard()
  }

  /** 焦点离开行（含子树）才收键盘路；子树内转移（如 Tab 到行内钮）不收 */
  function onDetailFocusOut(e: FocusEvent): void {
    const next = e.relatedTarget
    if (next instanceof Node && rootEl.value?.contains(next)) return
    keyboardFocused.value = false
  }

  /** 右键菜单打开：菜单是 modal 层，打开期间指针离开行收不到 pointerleave，显式收卡 */
  function onMenuOpenChange(open: boolean): void {
    if (open) pointerHovering.value = false
  }

  /** 滚动 / 窗口失焦：fixed 坐标会失效且离开事件可能缺失，统一收卡（scroll 不冒泡，capture 捕获） */
  useEventListener(window, 'scroll', () => {
    pointerHovering.value = false
  }, { capture: true, passive: true })
  useEventListener(window, 'blur', dismissDetail)

  return {
    detailVisible,
    detailStyle,
    messageCount,
    dismissDetail,
    onDetailPointerEnter,
    onDetailPointerLeave,
    onDetailCardPointerEnter,
    onDetailFocusIn,
    onDetailFocusOut,
    onMenuOpenChange,
  }
}
