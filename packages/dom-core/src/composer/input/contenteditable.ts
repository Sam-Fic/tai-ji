/**
 * composer contenteditable 输入组合逻辑 —— packages/dom-core/src/composer/input/contenteditable.ts（W2）。
 *
 * 定位：迁自 renderer useContenteditableInput.ts（873 行）的 composable 部分。
 * 职责（单一变化原因「contenteditable 输入事件 + 文本/光标操作」）：
 * - getText/getSegments：TreeWalker 文本提取（委托 input-dom.ts）
 * - syncEmpty/detectHashTrigger：空态判定与 # 文件触发检测
 * - scrollCursorIntoView：Shift+Enter 后光标滚动进可见区
 * - saveSelection/restoreSelection：命令浮层夺焦前后保存/恢复光标
 * - clearSlashQueryText/clearHashQueryText/clearDollarFileQueryText/clearSubagentQueryText：清过滤文本
 * - clear/setText/insertTextAtCursor：程序化整框写入
 * - onInput/onKeydown/onCompositionEnd/onPaste：输入事件处理（IME/Shift+Enter/paste 富呈现）
 * - moveCaretVertical：视觉行上下移动（委托 input-dom）
 *
 * [W2 改造] handleImagePasteEvent 原直接 import handleImagePaste（走 IPC），现改经 callbacks.pasteImage
 * 注入（clarify C1 D1），core 不再 import useImageAttachment。paste 通路（占位 badge 插入 +
 * 异步回填/降级编排）保留，仅 IPC 调用上移壳层。
 *
 * 行为约定（CRITICAL）：
 * - IME 组词中（composing.value）onInput 不序列化（emitInput）不触发检测，空态同步
 *   （syncEmpty）与光标锚复位照跑——isEmpty 须跟随组词期真实 DOM；compositionend 统一处理
 * - IME 组合中（composing.value / e.isComposing）不拦截 Enter
 * - Shift+Enter → insertLineBreak + onInput + scrollCursorIntoView
 * - Enter（无 shift）→ emit('keydown', e)
 */
import { ref, type Ref } from 'vue'
import { randomUuid } from '@taiji/core'
import type { Segment } from '@taiji/shared'
import {
  getSegmentsFromEl,
  getTextFromEl,
  textBeforeCursorFromEl,
  detectHashTriggerFromEl,
  detectFileDollarTriggerFromEl,
  detectSubagentTriggerFromEl,
  detectSlashTriggerFromEl,
  detectSkillTriggerFromEl,
  CHIP_PRESENCE_SELECTOR,
  skillTriggerPatternFor,
  getCaretLineRect,
  moveCaretVerticalOf,
  pickClipboardImageItem,
  findImageChipEl,
  applyImagePersistResult,
} from './input-dom'
import type { ContenteditableCallbacks, HandleImagePasteResult } from './types'
import { useSelectionRestore } from './selection-restore'

/**
 * Cmd/Ctrl+V 富呈现通路处理（原 useContenteditableInput 模块级私有，改接收 pasteImage）。
 *
 * 异步间隙（TO1）：先插占位 badge「粘贴中...」，await pasteImage 后回填真实 path/name；
 * 失败（IPC throw / 非 electron undefined / 读 blob 失败 → kind:'text'）移除占位 + insertText 降级。
 *
 * @param pasteImage 壳层注入的图片持久化回调（替代直接 import handleImagePaste）
 * @returns true 表示已接管（走 image 通路），false 表示无 image item（onPaste 回退纯文本通路）
 */
function handleImagePasteEvent(
  e: ClipboardEvent,
  deps: {
    getEl: () => HTMLDivElement | null
    insertImageBadge: (path: string, fileName: string, displayName: string, needsMigrate?: boolean) => void
    onInput: () => void
    getSessionId: () => string | null
    pasteImage: (file: File, sessionId: string | null) => Promise<HandleImagePasteResult>
  },
): boolean {
  const imageItem = pickClipboardImageItem(e)
  const file = imageItem?.getAsFile()
  if (!file) return false
  // randomUuid 而非 crypto.randomUUID：移动壳经 LAN http 访问是非安全上下文，
  // crypto.randomUUID 为 undefined（secure-context-only API），直调在粘贴事件里裸抛。
  const placeholderMark = `__paste_pending_${randomUuid()}__`
  deps.insertImageBadge(placeholderMark, placeholderMark, '粘贴中...', false)
  const sessionId = deps.getSessionId()
  void (async () => {
    const result = await deps.pasteImage(file, sessionId)
    const el = deps.getEl()
    const placeholder = el ? findImageChipEl(el, placeholderMark) : null
    applyImagePersistResult({
      placeholderEl: placeholder,
      result,
      insertImageBadge: deps.insertImageBadge,
    })
    deps.onInput()
  })()
  return true
}

/**
 * 文本偏移 → Range 折叠点（setText 数值 caret 档的放置器，模块级纯函数——
 * composable 行数预算项）。偏移口径 = DOM 文本节点串联（br/块级分行不占字符，
 * getText 的 \n 来自它们）；偏移越界/无文本节点回退末尾，同 'end' 兼底。
 */
function placeRangeAtTextOffset(el: HTMLDivElement, range: Range, offset: number): void {
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT)
  let remaining = offset
  let lastText: Text | null = null
  let placed = false
  while (walker.nextNode()) {
    const current = walker.currentNode as Text
    const len = current.textContent?.length ?? 0
    if (remaining <= len) {
      range.setStart(current, Math.max(0, remaining))
      range.collapse(true)
      placed = true
      break
    }
    remaining -= len
    lastText = current
  }
  if (placed) return
  if (lastText) {
    range.setStart(lastText, lastText.length)
    range.collapse(true)
  } else {
    range.selectNodeContents(el)
    range.collapse(false)
  }
}

/**
 * @param elRef contenteditable 根元素 ref
 * @param callbacks 触发事件 + Backspace-chip 删除委派 + pasteImage 注入
 */
export function useContenteditableInput(
  elRef: Ref<HTMLDivElement | null>,
  callbacks: ContenteditableCallbacks,
): {
  composing: Ref<boolean>
  isEmpty: Ref<boolean>
  onInput: () => void
  onKeydown: (e: KeyboardEvent) => void
  onCompositionEnd: () => void
  onPaste: (e: ClipboardEvent) => void
  syncEmpty: (text?: string) => void
  getText: () => string
  /** 光标前文本（caret-based 触发检测消费；无光标形态返回 null，语义见 textBeforeCursorFromEl） */
  getTextBeforeCursor: () => string | null
  getSegments: () => Segment[]
  saveSelection: () => void
  restoreSelection: () => void
  clearSlashQueryText: () => void
  clearHashQueryText: () => void
  clearDollarFileQueryText: () => void
  clearSubagentQueryText: () => void
  clearSkillQueryText: () => void
  clear: () => void
  setText: (text: string, caretPosition?: 'start' | 'end' | number) => void
  insertTextAtCursor: (text: string) => void
  moveCaretVertical: (dir: 'up' | 'down') => 'moved' | 'at-edge'
} {
  const {
    onInput: emitInput,
    onSlashTrigger,
    onFileTrigger,
    onDollarFileTrigger,
    onSubagentTrigger,
    onSkillTrigger,
    shouldSuppressTriggers,
    onEnterKeydown,
    onKeydown: forwardKeydown,
    handleBackspaceOnChip,
    insertImageBadge,
    getSessionId,
    pasteImage,
  } = callbacks

  const composing = ref(false)
  const isEmpty = ref(true)
  // 选区保存/恢复（savedRange 闭包状态）提取到 selection-restore 工厂，实例级语义不变
  const selectionRestore = useSelectionRestore(getEl)
  let preferredCaretX: number | null = null

  function getEl(): HTMLDivElement | null {
    return elRef.value
  }

  function getText(): string {
    return getTextFromEl(getEl())
  }

  function getTextBeforeCursor(): string | null {
    return textBeforeCursorFromEl(getEl())
  }

  function getSegments(): Segment[] {
    return getSegmentsFromEl(getEl())
  }

  /**
   * 空态判定唯一汇总入口（8 个调用点：onInput / clear 族 / clear / setText + ComposerInput onMounted）。
   * @param text 调用方已持有的全文快照（可选）——onInput 传参复用同一次 getText 遍历，
   * 避免同帧对同一棵 DOM 树二次全量解析；未传时自行读取（clear 族等「DOM 写后判定」调用点
   * 必须走读取分支，不能复用写前旧值）。
   */
  function syncEmpty(text?: string): void {
    isEmpty.value = (text ?? getText()).trim() === ''
  }

  function detectHashTrigger(): { query: string } | null {
    return detectHashTriggerFromEl(getEl())
  }

  /**
   * slash 触发检测编排（D5 正则化：光标所在行行首 / 才触发，替代全文 startsWith）。
   *
   * 双路设计的原因：真实用户输入路径必有光标（走 detectSlashTriggerFromEl 行首正则，
   * 多行任意行行首可触发——显式行为放宽，对齐 TUI）；程序化 input 事件（测试/辅助技术）
   * 无光标选区，回退旧 startsWith 判定（单行场景与旧行为等价，锁定既有回归）。
   * 「有光标但明确不命中」（如「帮我看看 /usr」空格后）不进兜底——否则第二行编辑时
   * 会被第一行行首 / 误触发。chip 存在时不触发（chip label 的 / 文本不构成新命令），
   * 沿用旧 hasChip 语义；slash-chip 后光标处的 / 天然不命中（光标前缀有 ZWSP spacer）。
   * 抑制门与 skill 域的行首收编（skillTriggerPatternFor）同用 CHIP_PRESENCE_SELECTOR——
   * 有 chip 时行首 / 由 skill 域承接（换行续链，两域不重叠）。
   */
  function detectSlashTrigger(): { query: string } | null {
    const el = getEl()
    if (!el) return null
    const hasChip = !!el.querySelector(CHIP_PRESENCE_SELECTOR)
    if (hasChip) return null
    const sel = window.getSelection()
    if (sel && sel.rangeCount > 0 && el.contains(sel.anchorNode)) {
      return detectSlashTriggerFromEl(el)
    }
    const text = getText()
    return text.startsWith('/') ? { query: text.slice(1) } : null
  }

  /**
   * skill 触发检测编排（多 skill 注入设计 D1/D2）。
   *
   * 与命令触发（detectSlashTrigger）互斥派发：两正则触发域不重叠（无 chip：行首归命令、
   * 行中非换行空白或 chip spacer（ZWSP）后归 skill；有 chip：命令域被 hasChip 门整体
   * 抑制，行首/换行后行首并入 skill 域——见 skillTriggerPatternFor），同一次 onInput 至多一路非 null。无
   * hasChip 抑制——skill 浮层解除「存在任何 chip 时 slash 不触发」限制（D2：多 skill
   * chip 与正文混排是核心语义；chip 后光标处的 / 经 ZWSP spacer 边界命中 skill 域——
   * Tab 确认后直接敲 / 连续注入多 skill 的主链路，见 SKILL_TRIGGER_PATTERN 注释）。
   * 无程序化兜底（对照 slash 的 startsWith 兜底）：skill 触发域是「行中空白后」，必须
   * 有光标才能定位「光标前文本」，程序化 input（无选区）返回 null（关闭浮层，安全侧）。
   */
  function detectSkillTrigger(): { query: string } | null {
    return detectSkillTriggerFromEl(getEl())
  }

  function onInput(): void {
    // 单次全文遍历复用（性能 A 档）：syncEmpty 判空与 emitInput 消费同一 text 快照。
    // 两者之间原本就无 DOM 写（syncEmpty 只赋 isEmpty ref），同帧读取恒等价。
    const text = getText()
    // 空态同步先于 IME 检查（S-B1）：isEmpty 只做空态判定、不含触发/序列化语义，组词期
    // 也必须跟随真实 DOM 内容——否则组词期 isEmpty 停留旧值，placeholder（is-empty 类
    // 驱动）与显在的组词假文本瞬态重叠（demo 用 CSS :empty 伪类原生机制无此瞬态）。
    syncEmpty(text)
    preferredCaretX = null
    // IME 组词检查（demo onInput 首行同款）：组词期间每次按键都会派发 input 事件，
    // 此时不序列化（emitInput）也不跑五路触发检测（组词中的假文本不构成触发），统一由
    // onCompositionEnd（先复位 composing 再调本函数）收尾处理。空态同步与光标锚复位
    // 不在该检查之内——见上。接线：ComposerInput.vue `@compositionstart="composing = true"`。
    if (composing.value) return
    emitInput(text)
    // bash 豁免短路（设计 D6）：bash 态（!/!! 前缀）下符号全是命令语法成分，
    // 全部触发回调发 null（关闭浮层语义）且不做检测；draft 同步（emitInput）不受影响
    if (shouldSuppressTriggers?.()) {
      onSlashTrigger(null)
      onFileTrigger(null)
      onDollarFileTrigger?.(null)
      onSubagentTrigger?.(null)
      onSkillTrigger?.(null)
      return
    }
    onSlashTrigger(detectSlashTrigger())
    onFileTrigger(detectHashTrigger())
    onDollarFileTrigger?.(detectFileDollarTriggerFromEl(getEl()))
    onSubagentTrigger?.(detectSubagentTriggerFromEl(getEl()))
    onSkillTrigger?.(detectSkillTrigger())
  }

  function onCompositionEnd(): void {
    composing.value = false
    onInput()
  }

  function scrollCursorIntoView(): void {
    const el = getEl()
    if (!el) return
    const sel = window.getSelection()
    if (!sel || sel.rangeCount === 0 || !sel.isCollapsed) return
    const range = sel.getRangeAt(0).cloneRange()
    const caretRect = getCaretLineRect(range)
    if (!caretRect) return
    const elRect = el.getBoundingClientRect()
    if (caretRect.bottom > elRect.bottom) {
      el.scrollTop += caretRect.bottom - elRect.bottom
    } else if (caretRect.top < elRect.top) {
      el.scrollTop -= elRect.top - caretRect.top
    }
  }

  function moveCaretVertical(dir: 'up' | 'down'): 'moved' | 'at-edge' {
    const el = getEl()
    if (!el) return 'at-edge'
    const { result, preferredX } = moveCaretVerticalOf(el, dir, preferredCaretX)
    preferredCaretX = preferredX
    return result
  }

  function onKeydown(e: KeyboardEvent): void {
    if (composing.value || e.isComposing) return
    if (e.key === 'Enter') {
      e.preventDefault()
      if (e.shiftKey) {
        document.execCommand('insertLineBreak')
        onInput()
        scrollCursorIntoView()
        return
      }
      onEnterKeydown(e)
      return
    }
    if (e.key === 'Backspace' && handleBackspaceOnChip()) {
      e.preventDefault()
      return
    }
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight' || e.key === 'Home' || e.key === 'End') {
      preferredCaretX = null
    }
    forwardKeydown(e)
  }

  function onPaste(e: ClipboardEvent): void {
    e.preventDefault()
    if (handleImagePasteEvent(e, { getEl, insertImageBadge, onInput, getSessionId, pasteImage })) return
    const text = e.clipboardData?.getData('text/plain') ?? ''
    document.execCommand('insertText', false, text)
    onInput()
  }

  /** 夺焦前保存选区（savedRange 归 selection-restore 工厂；preferredCaretX 属光标移动轴，此处清空） */
  function saveSelection(): void {
    selectionRestore.saveSelection()
    preferredCaretX = null
  }

  /** 夺焦后恢复选区（活选区优先 / savedRange 回退 / addRange 静默失败落末尾，语义见 selection-restore.ts） */
  const restoreSelection = selectionRestore.restoreSelection

  /**
   * 「符号+query 到光标」段删除的共用实现（boundaryLen 模式）。
   *
   * pattern 形如 /(?:^|\s)#(\S*)$/：m[0] 含边界（^ 空串 / \s 一字符）+ 符号 + query，
   * boundaryLen = m[0] 长度 - 1（符号）- query 长度 = 边界宽，删除起点 = m.index +
   * boundaryLen（符号处），终点 = 光标。绝不仿 slash 旧版的全清——多行草稿中段触发
   * 浮层后选中，全清会吞掉整框内容（旧 clearSlashQueryText 的已知 bug，D5 修正）。
   * 返回 true 表示删除了内容（调用方据此同步状态）；false = 无光标/不匹配，什么都不动。
   */
  function clearSymbolQueryBeforeCursor(el: HTMLDivElement | null, pattern: RegExp): boolean {
    if (!el) return false
    const sel = window.getSelection()
    if (!sel || !sel.isCollapsed || sel.rangeCount === 0) return false
    const node = sel.anchorNode
    if (!node || !el.contains(node)) return false
    if (node.nodeType !== Node.TEXT_NODE) return false
    const offset = sel.anchorOffset
    const text = node.textContent ?? ''
    const beforeCursor = text.slice(0, offset)
    const m = pattern.exec(beforeCursor)
    if (!m) return false
    const boundaryLen = m[0].length - 1 - m[1].length
    const symbolStart = (m.index ?? 0) + boundaryLen
    const range = document.createRange()
    range.setStart(node, symbolStart)
    range.setEnd(node, offset)
    range.deleteContents()
    // 选区写入单次化（IME 首字失效修复另一半，用户报告 2026-10-13）：删完后 range 两端点
    // 已重合，直接 Selection.collapse() 一次到位。旧写法 removeAllRanges()+addRange() 会让
    // 选区先整体清空再重建（两次通知 + 空档），与紧随其后的 chip 插入选区写入叠加，macOS
    // IME 的组字上下文不重臂 → 确认 skill 后首个中文键不走 compositionstart 裸插字母。
    sel.collapse(range.startContainer, range.startOffset)
    return true
  }

  /**
   * 清除行首 /query 段（D5 修正：从「清空整个输入框」改为 boundaryLen 模式只删
   * 「/ 到光标」段——中途触发浮层后选中不再吞掉整框草稿；无光标或不匹配时不动作）。
   * 选中浮层项的完整消费链（onCmdSelect: clearSlashQueryText → insertSlashChip）在
   * 真实用户流必有光标（contenteditable blur 时浏览器保留 range，refocus 后回到
   * query 处），与 clearHashQueryText 生产验证过的同一模式。
   */
  function clearSlashQueryText(): void {
    if (!clearSymbolQueryBeforeCursor(getEl(), /(?:^|\n)\/(\S*)$/)) return
    syncEmpty()
    emitInput(getText())
  }

  /** 清除 $query 段（$ 文件触发选中后清过滤文本，boundaryLen 模式，边界空格保留） */
  function clearDollarFileQueryText(): void {
    if (!clearSymbolQueryBeforeCursor(getEl(), /(?:^|\s)\$(\S*)$/)) return
    syncEmpty()
    emitInput(getText())
  }

  /** 清除 @query 段（@ subagent 触发选中后清过滤文本，boundaryLen 模式） */
  function clearSubagentQueryText(): void {
    if (!clearSymbolQueryBeforeCursor(getEl(), /(?:^|\s)@(\S*)$/)) return
    syncEmpty()
    emitInput(getText())
  }

  /** 清除 #query 段（# 文件触发选中后清过滤文本，行为与旧版一致——逻辑收敛进共用实现） */
  function clearHashQueryText(): void {
    if (!clearSymbolQueryBeforeCursor(getEl(), /(?:^|\s)#(\S*)$/)) return
    syncEmpty()
    emitInput(getText())
  }

  /**
   * 清除「空白或 chip spacer（ZWSP）/query」段，有 chip 时亦含行首/换行后行首形态
   * （skill 触发选中后清过滤文本，多 skill 注入 D2；boundaryLen 模式与命令通道同款——
   * 边界空白/ZWSP 保留不吞草稿，spacer 是光标锚点须留守）。pattern 与
   * detectSkillTriggerFromEl 同源（skillTriggerPatternFor 唯一决策点，chip 判定两侧一致）。
   */
  function clearSkillQueryText(): void {
    if (!clearSymbolQueryBeforeCursor(getEl(), skillTriggerPatternFor(getEl()))) return
    syncEmpty()
    emitInput(getText())
  }

  function clear(): void {
    const el = getEl()
    if (!el) return
    el.textContent = ''
    selectionRestore.reset()
    preferredCaretX = null
    syncEmpty()
    emitInput('')
  }

  function insertTextAtCursor(text: string): void {
    const el = getEl()
    if (!el) return
    restoreSelection()
    document.execCommand('insertText', false, text)
    onInput()
  }

  /**
   * 程序化整框重写 + 光标定位。
   *
   * caretPosition 三档：'start' / 'end'（既有档）；number = 文本偏移（getText 序列化口径
   * = 文本节点串联，不含 <br>/chip 子树）。mobile-redesign §4 caret-based 触发检测配套：
   * 中间触发候选 pick 的剥符重写需把光标落在剥离点（原位插 chip），'start'/'end' 两档
   * 均无法表达——文本中段光标缺失即 pick 链 chip 错位到末尾。
   */
  function setText(text: string, caretPosition: 'start' | 'end' | number = 'end'): void {
    const el = getEl()
    if (!el) return
    preferredCaretX = null
    el.replaceChildren()
    const parts = text.split('\n')
    for (let i = 0; i < parts.length; i++) {
      if (i > 0) el.appendChild(document.createElement('br'))
      if (parts[i]) el.appendChild(document.createTextNode(parts[i]))
    }
    selectionRestore.reset()
    el.focus()
    const range = document.createRange()
    if (typeof caretPosition === 'number') {
      placeRangeAtTextOffset(el, range, caretPosition)
    } else if (caretPosition === 'start') {
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT)
      const firstText = walker.nextNode()
      if (firstText) {
        range.setStart(firstText, 0)
        range.collapse(true)
      } else {
        range.selectNodeContents(el)
        range.collapse(true)
      }
    } else {
      let lastText: Text | null = null
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT)
      while (walker.nextNode()) lastText = walker.currentNode as Text
      if (lastText) {
        range.setStart(lastText, lastText.length)
        range.collapse(true)
      } else {
        range.selectNodeContents(el)
        range.collapse(false)
      }
    }
    const sel = window.getSelection()
    sel?.removeAllRanges()
    sel?.addRange(range)
    syncEmpty()
    emitInput(text)
  }

  return {
    composing,
    isEmpty,
    onInput,
    onKeydown,
    onCompositionEnd,
    onPaste,
    syncEmpty,
    getText,
    getTextBeforeCursor,
    getSegments,
    saveSelection,
    restoreSelection,
    clearSlashQueryText,
    clearHashQueryText,
    clearDollarFileQueryText,
    clearSubagentQueryText,
    clearSkillQueryText,
    clear,
    setText,
    insertTextAtCursor,
    moveCaretVertical,
  }
}
