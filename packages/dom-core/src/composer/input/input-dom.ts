/**
 * composer input 模块 DOM 直连收敛层 —— packages/dom-core/src/composer/input/ 的 DOM 适配单一出口（W2）。
 *
 * 定位：slice design review TC1 落地——useContenteditableInput（873 行）+ useComposerChipCommands
 * 中所有 DOM 直连（document./window./Range/Selection/TreeWalker/getClientRects/caretRangeFromPoint）
 * 收敛到此文件的纯函数。其余 input composable（contenteditable/chip-commands/dragdrop）委托本文件，
 * 不再散布 DOM 直连。
 *
 * 来源：
 * - useContenteditableInput.ts 模块级函数：getSegmentsFromEl/getTextFromEl/detectHashTriggerFromEl/
 *   getCaretLineRect/getVisualLineRects/moveCaretVerticalOf/pickClipboardImageItem
 * - useComposerChipCommands.ts 模块级 DOM 辅助：findImageChipEl/findImageChipElById/isSpacerNode/
 *   placeCursorAfter/removeChipNode（重构为接收 onChanged 的纯函数）
 *
 * 零 renderer import：仅依赖 @taiji/shared 类型 + 浏览器 DOM API（segments / 文本提取子模块见 ./segment-parse）。
 * core 运行在渲染进程，DOM 类型来自 TypeScript 默认 DOM lib（core tsconfig 未排除 DOM lib）。
 *
 * 测试环境：jsdom 支持 TreeWalker/Range/getClientRects（caretRangeFromPoint 除外，多行分支
 * 由 renderer 行为测试兜底，详见 design review boundaryConditionNote）。
 */
import type { VerticalMoveResult, HandleImagePasteResult } from './types'

/** ZWSP spacer 文本（image-chip / slash-chip 后跟的零宽空格，移除占位 badge 时一并清） */
export const CHIP_SPACER_ZWSP = '\u200B'

// ── 来自 useContenteditableInput：segments / 文本提取（提取至 ./segment-parse，保留原导出清单）──
export { getSegmentsFromEl, getTextFromEl } from './segment-parse'

// ── 来自 useContenteditableInput：触发检测 ──

/**
 * 符号触发检测共用前置：取光标（折叠选区）所在文本节点的光标前文本，用 pattern 匹配。
 * 四个检测函数（# / $ / @ / 行首 slash）共享同一前置（选区折叠 / 光标在 el 内 / 文本节点），
 * 差异只在 pattern——收敛一处避免四份漂移。
 * 返回 null 的两种含义由调用方语境区分：无光标（不可判定）与明确不命中。
 */
function matchTriggerBeforeCursor(
  el: HTMLDivElement | null,
  pattern: RegExp,
): { query: string } | null {
  const beforeCursor = textBeforeCursorFromEl(el)
  if (beforeCursor === null) return null
  const m = pattern.exec(beforeCursor)
  return m ? { query: m[1] } : null
}

/**
 * 光标前文本（caret-based 触发检测的共享前置）：选区折叠 + 光标在 el 内 + 文本节点时，
 * 返回光标所在文本节点内光标前片段；无光标形态（程序化写入 / 选区未折叠 / 焦点不在
 * 本编辑器）返回 null——调用方语境区分「不可判定」与「明确不命中」（消费方自选回退：
 * 桌面 detectSlashTrigger 回退 startsWith，移动壳候选机回退全文近似）。
 * 注意语义边界：只取光标所在文本节点（chip 子树内文字不在内——光标经 mousedown
 * 原子化挡在 chip 外），与桌面四路触发检测同语义。
 */
export function textBeforeCursorFromEl(el: HTMLDivElement | null): string | null {
  if (!el) return null
  const sel = window.getSelection()
  if (!sel || !sel.isCollapsed || sel.rangeCount === 0) return null
  const node = sel.anchorNode
  if (!node || !el.contains(node)) return null
  const offset = sel.anchorOffset
  if (node.nodeType !== Node.TEXT_NODE) return null
  return (node.textContent ?? '').slice(0, offset)
}

/** # 触发检测（现行语义：文件引用，行为不变——符号语义切换由后续 wave 在 UI 层做绑定） */
export function detectHashTriggerFromEl(el: HTMLDivElement | null): { query: string } | null {
  // 行首或 \s（含全角空格）后跟 # 再到光标非空白——「任意位置」触发
  return matchTriggerBeforeCursor(el, /(?:^|\s)#(\S*)$/)
}

/**
 * $ 文件触发检测（四符号体系新符号，与 # 同正则形态）。
 * 已登记取舍（设计 D6）：非 bash 态下 ` $HOME` / ` ${var}` 等自然文本会触发——
 * `$` 在代码语境出现频率高是符号选择的固有噪声，由空候选不渲染浮层内建缓解。
 */
export function detectFileDollarTriggerFromEl(el: HTMLDivElement | null): { query: string } | null {
  return matchTriggerBeforeCursor(el, /(?:^|\s)\$(\S*)$/)
}

/** @ subagent 触发检测（与 # 同正则形态：行首或空格后跟 @） */
export function detectSubagentTriggerFromEl(el: HTMLDivElement | null): { query: string } | null {
  return matchTriggerBeforeCursor(el, /(?:^|\s)@(\S*)$/)
}

/**
 * 行首 slash 触发检测（D5 正则化，替代全文 startsWith 判定）。
 * 「行首」= 光标所在文本节点开头（跨节点换行由 <br>/块级边界产生，节点开头即行首）
 * 或节点内 \n 之后（防御：粘贴还原的罕见单节点含 \n 形态）。
 * 仅行首限定——空格后 `/` 不触发（「帮我看看 /usr/local/bin」高频路径文本，D5 否决项）。
 */
export function detectSlashTriggerFromEl(el: HTMLDivElement | null): { query: string } | null {
  return matchTriggerBeforeCursor(el, /(?:^|\n)\/(\S*)$/)
}

/**
 * skill 名合法 pattern（多 skill 注入设计 D1 误弹缓解）：小写字母/数字/连字符，0-64 字符
 * （0 = 刚敲完 `/` 无 query，合法——浮层列出全部 skill；64 对齐 pi MAX_NAME_LENGTH）。
 */
const SKILL_QUERY_PATTERN = /^[a-z0-9-]{0,64}$/

/**
 * chip 存在性判定选择器（SSOT）：命令域 hasChip 抑制门（contenteditable.detectSlashTrigger）
 * 与 skill 域行首收编条件（skillTriggerPatternFor）必须用同一判定——两处漂移会造出
 * 「命令域已抑制而 skill 域未收编」的重叠/死区。语义与既有门一致：任何 slash-chip
 * （命令/skill）或 mention-chip（file/session/subagent）存在即为 true（image chip 不在内，
 * 沿旧口径）。
 */
export const CHIP_PRESENCE_SELECTOR = '.slash-chip, .mention-chip'

/**
 * skill 触发域基础 pattern（边界 + `/` + query 捕获，多 skill 注入设计 D1）——SSOT：
 * detect（detectSkillTriggerFromEl）与 clearSkillQueryText（contenteditable.ts）经
 * skillTriggerPatternFor 同源消费，禁止手写字面量漂移。
 *
 * 边界类 `(?:[^\S\n]|\u200B)` = 非换行空白（半角空格/tab/全角空格 U+3000/NBSP——\s 空白
 * 语义仅排除 \n，对齐 `#`/`$`/`@`）∪ ZWSP（chip spacer）。收编 ZWSP 的原因：Tab 确认插
 * chip 后 `insertChipAtSelection` 在 chip 后落 `\u200B` spacer 锚定光标，用户连续注入的
 * 下一个 `/` 前缀恰是它——`\u200B` 非 `\s`，不入域则「chip 后直接敲 /」是触发死区（两域
 * 都 null，浮层不弹，多 skill 连续注入主链路断裂）。
 *
 * 互斥性（无 chip 形态，D1 仲裁）：ZWSP 既非 `^` 也非 `\n`，本 pattern 与命令域
 * `(?:^|\n)\/(\S*)$` 触发域无重叠——行首与换行后行首完整让位命令浮层。
 */
export const SKILL_TRIGGER_PATTERN = /(?:[^\S\n]|\u200B)\/(\S*)$/

/**
 * 有 chip 形态 pattern：边界类并入行首/换行后行首（`^|\n`）——命令域此刻被 hasChip
 * 门同步抑制（两域判定同用 CHIP_PRESENCE_SELECTOR），收编不产生重叠；换行后新行行首
 * 的 `/` 因而也能连续注入 skill（挤除旧死区）。无 chip 时仍用基础 pattern——行首恒归
 * 命令浮层（命令 + skill 全量候选）。
 */
export const SKILL_TRIGGER_PATTERN_WITH_LINE_START = /(?:[^\S\n]|\u200B|^|\n)\/(\S*)$/

/**
 * chip 感知的 skill 触发 pattern 选择（唯一决策点）：有 chip → 行首/换行边界并入
 * （SKILL_TRIGGER_PATTERN_WITH_LINE_START）；无 chip → 基础 pattern（行首让位命令域）。
 * detect 与 clearSkillQueryText 同调本函数——「能触发就能清」，两侧不会各用一份条件。
 */
export function skillTriggerPatternFor(el: HTMLDivElement | null): RegExp {
  return el?.querySelector(CHIP_PRESENCE_SELECTOR)
    ? SKILL_TRIGGER_PATTERN_WITH_LINE_START
    : SKILL_TRIGGER_PATTERN
}

/**
 * skill 触发检测（多 skill 注入设计 D1）：行中空白、chip spacer（ZWSP）后，或「存在 chip
 * 时的行首/换行后行首」`/` 触发 skill-only 浮层（pattern 语义见上两个常量 + skillTriggerPatternFor）。
 *
 * query 合法性过滤（D5 翻案后的误弹缓解）：query 一旦含 `/`、大写、下划线等 skill 名
 * 非法字符立即返回 null（关闭浮层）——「帮我看看 /usr」输到第二个 `/` 即关闭（场景 6①）。
 * 返回 null 的两种含义（无光标 / 不命中或 query 非法）由调用方语境区分（同四符号前置约定）。
 */
export function detectSkillTriggerFromEl(el: HTMLDivElement | null): { query: string } | null {
  const hit = matchTriggerBeforeCursor(el, skillTriggerPatternFor(el))
  if (!hit) return null
  return SKILL_QUERY_PATTERN.test(hit.query) ? hit : null
}

// ── 来自 useContenteditableInput：光标 / 视觉行 ──

/**
 * 视觉行 rect 过滤器：`<br>` 硬换行会产生零宽 line box（left === right），
 * 这些零宽 rect 会污染 lineRects 导致 currentLine/targetLine 偏移（spec 缺陷 5）。
 *
 * 两种零宽 rect：行尾 br（top 与有宽行相同，过滤）vs 空行 br（top 独立，保留）。
 */
function getVisualLineRects(range: Range): DOMRect[] {
  const all = Array.from(range.getClientRects())
  const wide = all.filter((r) => r.right > r.left)
  const TOP_TOLERANCE = 1
  const blankLines = all.filter(
    (r) => r.right <= r.left && !wide.some((w) => Math.abs(w.top - r.top) <= TOP_TOLERANCE),
  )
  return [...wide, ...blankLines].sort((a, b) => a.top - b.top)
}

/** contenteditable insertLineBreak 后 0 rect 兜底探测（scrollCursorIntoView 用） */
export function getCaretLineRect(range: Range): DOMRect | null {
  const rect = range.getBoundingClientRect()
  if (rect.top !== 0 || rect.bottom !== 0 || rect.height !== 0) return rect
  const probe = document.createTextNode('\u200B')
  try {
    range.insertNode(probe)
    const probeRange = document.createRange()
    probeRange.selectNode(probe)
    const probeRect = probeRange.getBoundingClientRect()
    if (probeRect.top === 0 && probeRect.bottom === 0) return null
    return probeRect
  } finally {
    const parent = probe.parentNode
    probe.remove()
    if (parent?.nodeType === Node.ELEMENT_NODE) {
      ;(parent as Element).normalize()
    }
  }
}

// ── moveCaretVerticalOf 的编排 helper（按光标移动流程阶段拆分，主函数只留检查与分派）──

/**
 * 零 rect caret 解析结果：
 * - 'rect'：getBoundingClientRect 命中或 ZWSP 探测成功，rect 可用于行定位；
 * - 'modify'：零 rect 且探测失败——已就地执行 sel.modify 行移动（副作用），outcome 即
 *   最终返回值，调用方不得继续行定位流程。
 */
type CaretRectResolution =
  | { kind: 'rect'; rect: DOMRect }
  | { kind: 'modify'; outcome: VerticalMoveResult }

/**
 * 目标落点解析上下文（moveCaretToLinePoint 家族 helper 的显式传参载体，避免超长参数表）。
 * 全部为构建时的不可变快照，helper 不得改写。
 */
interface CaretTargetContext {
  readonly sel: Selection
  readonly el: HTMLElement
  /** 移动前的选区首 Range（同位判定/容器校验基准） */
  readonly before: Range
  readonly lineRects: DOMRect[]
  readonly currentLine: number
  readonly targetLine: number
  /** preferredX ?? caretRect.left（主函数已解析，moved 返回值用） */
  readonly activePreferredX: number
  /** 原始 preferredX（at-edge noop 返回值回传调用方原值，区别于 activePreferredX） */
  readonly preferredX: number | null
}

/** 取选区首 Range；无选区（sel 缺失/rangeCount 0）或光标不在 el 内返回 null（调用方统一 noop）。
 *  命中时回传已窄化的 sel——window.getSelection() 的 null 性靠此处收尾，调用方不再重复判空。 */
function getInitialSelection(
  sel: Selection | null,
  el: HTMLElement,
): { sel: Selection; before: Range } | null {
  if (!sel || sel.rangeCount === 0) return null
  const before = sel.getRangeAt(0)
  if (!el.contains(before.startContainer)) return null
  return { sel, before }
}

/** 全 el 视觉行 rects（createRange + selectNodeContents + 零宽过滤；首测与滚动后重测共用） */
function getVisualLineRectsOfEl(el: HTMLElement): DOMRect[] {
  const fullRange = document.createRange()
  fullRange.selectNodeContents(el)
  return getVisualLineRects(fullRange)
}

/** caret 可视 rect 解析：正常 rect 直取；零 rect 走 ZWSP 探测，探测失败就地 sel.modify 行移动兜底 */
function resolveCaretRect(
  before: Range,
  sel: Selection,
  dir: 'up' | 'down',
  preferredX: number | null,
): CaretRectResolution {
  const caretRect = before.getBoundingClientRect()
  if (caretRect.top === 0 && caretRect.bottom === 0) {
    const probed = getCaretLineRect(before)
    if (probed) {
      return { kind: 'rect', rect: probed }
    }
    const bc = before.startContainer, bo = before.startOffset
    sel.modify('move', dir, 'line')
    const after = sel.getRangeAt(0)
    return {
      kind: 'modify',
      outcome: {
        result: (after.startContainer === bc && after.startOffset === bo) ? 'at-edge' : 'moved',
        preferredX,
      },
    }
  }
  return { kind: 'rect', rect: caretRect }
}

/** 定位 caretRect 所属视觉行：先按 top±1 命中，未命中退化取行中心点最近行 */
function resolveCurrentLineIndex(lineRects: DOMRect[], caretRect: DOMRect): number {
  for (let i = 0; i < lineRects.length; i++) {
    if (Math.abs(caretRect.top - lineRects[i].top) <= 1) return i
  }
  let closest = -1
  let minDist = Infinity
  for (let i = 0; i < lineRects.length; i++) {
    const MIDPOINT_DIVISOR = 2
    const center = (lineRects[i].top + lineRects[i].bottom) / MIDPOINT_DIVISOR
    const dist = Math.abs(caretRect.top - center)
    if (dist < minDist) { minDist = dist; closest = i }
  }
  return closest
}

/**
 * 首行再向上：把光标移到第一个文本节点起点。
 * 返回 null 表示不满足移动前置（无文本节点/已在文本起点），调用方返回 at-edge noop。
 */
function moveCaretToFirstTextStart(
  sel: Selection,
  before: Range,
  el: HTMLElement,
  activePreferredX: number,
): VerticalMoveResult | null {
  const firstText = document.createTreeWalker(el, NodeFilter.SHOW_TEXT).nextNode()
  // 无文本节点（空输入框 <br><br> 等）无行可移：与「无文本内容无行可移」语义一致直接 noop，
  // 避免 setStart(null, 0) 抛 TypeError（空输入框首行再按 ↑ 可达：两 <br> 产生两个零宽行 rect）
  if (firstText == null) return null
  const isAtTextStart = before.startContainer === firstText && before.startOffset === 0
  if (isAtTextStart) return null
  const range = document.createRange()
  range.setStart(firstText, 0)
  range.collapse(true)
  sel.removeAllRanges()
  sel.addRange(range)
  return { result: 'moved', preferredX: activePreferredX }
}

/**
 * 目标行越出 el 可视区（上下 5px margin）时滚动 el 并按滚动后几何重取目标行 top；
 * 未滚动或重测后行数不足时维持原 top。elRect/cs 由调用方一次读取传入（与原时序一致）。
 */
function scrollTargetLineIntoView(
  el: HTMLElement,
  targetLine: number,
  targetLineTop: number,
  elRect: DOMRect,
  cs: CSSStyleDeclaration,
): number {
  const NEEDS_SCROLL_MARGIN = 5
  if (targetLineTop < elRect.top + NEEDS_SCROLL_MARGIN || targetLineTop > elRect.bottom - NEEDS_SCROLL_MARGIN) {
    el.scrollTop += targetLineTop - elRect.top - parseFloat(cs.paddingTop) - NEEDS_SCROLL_MARGIN
    const freshRects = getVisualLineRectsOfEl(el)
    if (targetLine < freshRects.length) return freshRects[targetLine].top
  }
  return targetLineTop
}

/** caretRangeFromPoint 落点校验（容器内/非同位/行归属）+ 应用选区；任一校验失败回 at-edge noop */
function validateAndApplyCaretTarget(ctx: CaretTargetContext, targetX: number, targetY: number): VerticalMoveResult {
  const { sel, el, before, lineRects, currentLine, targetLine, activePreferredX, preferredX } = ctx
  const target = document.caretRangeFromPoint(targetX, targetY)
  if (!target || !el.contains(target.startContainer)) return { result: 'at-edge', preferredX }

  if (target.startContainer === before.startContainer && target.startOffset === before.startOffset) {
    return { result: 'at-edge', preferredX }
  }

  const targetRect = target.getBoundingClientRect()
  if (targetRect.top !== 0 || targetRect.bottom !== 0) {
    const onTargetLine = Math.abs(targetRect.top - lineRects[targetLine].top) <= 1
    const onCurrentLine = Math.abs(targetRect.top - lineRects[currentLine].top) <= 1
    if (!onTargetLine && onCurrentLine) return { result: 'at-edge', preferredX }
  }

  sel.removeAllRanges()
  sel.addRange(target)
  return { result: 'moved', preferredX: activePreferredX }
}

/** 目标行落点解析：滚动校正 → targetY/targetX 合成 → caretRangeFromPoint 校验应用 */
function moveCaretToLinePoint(ctx: CaretTargetContext): VerticalMoveResult {
  const { el, lineRects, targetLine, activePreferredX } = ctx
  const elRect = el.getBoundingClientRect()
  const cs = getComputedStyle(el)
  const LINE_INTERIOR_OFFSET = 3
  const targetLineTop = scrollTargetLineIntoView(el, targetLine, lineRects[targetLine].top, elRect, cs)
  const targetY = targetLineTop + LINE_INTERIOR_OFFSET
  const BOUNDARY_QUIRK_OFFSET = 20
  const targetX = activePreferredX ?? (elRect.left + parseFloat(cs.paddingLeft) + BOUNDARY_QUIRK_OFFSET)
  return validateAndApplyCaretTarget(ctx, targetX, targetY)
}

/**
 * 视觉行上/下移动（模块级纯函数，preferred X 由调用方传入/写回）。
 *
 * getClientRects + caretRangeFromPoint 坐标方案（sel.modify 对软换行 contenteditable 失效）——内联权威描述。
 *
 * 注意：document.caretRangeFromPoint 在 jsdom 未实现，多行分支由 renderer 行为测试覆盖。
 */
export function moveCaretVerticalOf(
  el: HTMLElement,
  dir: 'up' | 'down',
  preferredX: number | null,
): VerticalMoveResult {
  const noop: VerticalMoveResult = { result: 'at-edge', preferredX }
  const initial = getInitialSelection(window.getSelection(), el)
  if (initial === null) return noop
  const { sel, before } = initial

  const lineRects = getVisualLineRectsOfEl(el)
  if (lineRects.length <= 1) return noop

  const caret = resolveCaretRect(before, sel, dir, preferredX)
  if (caret.kind === 'modify') return caret.outcome
  const caretRect = caret.rect

  const activePreferredX = preferredX ?? caretRect.left

  const currentLine = resolveCurrentLineIndex(lineRects, caretRect)
  if (currentLine === -1) return noop

  const targetLine = dir === 'up' ? currentLine - 1 : currentLine + 1
  if (targetLine >= lineRects.length) return noop
  if (targetLine < 0) {
    const movedToStart = moveCaretToFirstTextStart(sel, before, el, activePreferredX)
    if (movedToStart === null) return noop
    return movedToStart
  }

  return moveCaretToLinePoint({
    sel,
    el,
    before,
    lineRects,
    currentLine,
    targetLine,
    activePreferredX,
    preferredX,
  })
}

// ── 来自 useContenteditableInput：粘贴 ──

/** Cmd/Ctrl+V 富呈现通路：从剪贴板取出第一个 image item，无则返回 null。 */
export function pickClipboardImageItem(e: ClipboardEvent): DataTransferItem | null {
  const items = e.clipboardData?.items
  if (!items) return null
  for (let i = 0; i < items.length; i++) {
    const it = items[i]
    if (it.kind === 'file' && it.type.startsWith('image/')) return it
  }
  return null
}

// ── 来自 useComposerChipCommands：chip DOM 辅助 ──

/**
 * 在容器内按 chipPath 查找 image-chip 元素（dataset 遍历，路径含 CSS 特殊字符也安全）。
 *
 * [HISTORICAL] 曾用 el.querySelector(`.image-chip[data-chip-path="${path}"]`)，
 * 但 path 含 `"` / `]` 等 CSS 特殊字符时选择器解析失败。改为遍历比对 dataset.chipPath。
 */
export function findImageChipEl(el: HTMLElement, chipPath: string): HTMLElement | null {
  const chips = el.querySelectorAll<HTMLElement>('.image-chip')
  for (const chip of chips) {
    if (chip.dataset.chipPath === chipPath) return chip
  }
  return null
}

/**
 * 在容器内按 chipId 查找 image-chip 元素（C3：ContextChipsBar 删除回调用稳定唯一 id 定位）。
 */
export function findImageChipElById(el: HTMLElement, chipId: string): HTMLElement | null {
  const chips = el.querySelectorAll<HTMLElement>('.image-chip')
  for (const chip of chips) {
    if (chip.dataset.chipId === chipId) return chip
  }
  return null
}

/** 判断节点是否是纯空白 spacer（nbsp/零宽空格/空文本节点） */
export function isSpacerNode(node: Node | null): boolean {
  if (!node || node.nodeType !== Node.TEXT_NODE) return false
  const t = node.textContent ?? ''
  return t === '\u00A0' || t === '\u200B' || t === ''
}

/** 把光标定位到指定节点之后（Selection.collapse 单次写入——removeAllRanges+addRange 的
 *  「先清空再重建」两段式会重置 macOS IME 组字上下文（chip 插入后首中文字符裸插问题的
 *  成因之一，用户报告 2026-10-13），单次 collapse 无空档通知） */
export function placeCursorAfter(node: Node): void {
  const sel = window.getSelection()
  if (!sel) return
  const parent = node.parentNode
  if (!parent) return
  const idx = Array.prototype.indexOf.call(parent.childNodes, node)
  // 塌陷到「父节点 + node 后一个索引位」（与旧 setStartAfter 边界语义逐点一致）：
  // 勿塌进文本节点内部（node, length）——后续 insertNode 在该边界上会分裂文本节点、
  // 留下空文本残余（DOM 结构漂移，TreeWalker/getSegments 与测试 lastChild 假设双输）
  sel.collapse(parent, idx + 1)
}

/**
 * 移除 chip + 相邻的 spacer（nbsp/零宽空格/空文本节点）。
 *
 * [W2 重构] 原为 useComposerChipCommands 闭包内函数（直接调 onChanged）。
 * 迁入 input-dom 改为接收 onChanged 参数的纯函数，chip-commands 调用时传入。
 */
export function removeChipNode(chip: Node, onChanged: () => void): void {
  const next = chip.nextSibling as Node | null
  if (isSpacerNode(next)) {
    next?.parentNode?.removeChild(next)
  }
  chip.parentNode?.removeChild(chip)
  onChanged()
}

/**
 * 图片持久化占位 badge 的异步回填/降级 —— paste 与 drop 共享编排。
 * result.kind='badge'：占位存在则回填 dataset + 更新 label，不存在则 fallback 重建 badge。
 * result.kind='text'：移除占位（含相邻 ZWSP spacer）+ insertText 降级。
 */
export function applyImagePersistResult(opts: {
  placeholderEl: HTMLElement | null
  result: HandleImagePasteResult
  insertImageBadge: (path: string, fileName: string, displayName: string, needsMigrate?: boolean) => void
}): void {
  const { placeholderEl: placeholder, result, insertImageBadge } = opts
  if (result.kind === 'badge') {
    if (placeholder) {
      placeholder.dataset.chipPath = result.path
      placeholder.dataset.chipFileName = result.fileName
      placeholder.dataset.chipDisplayName = result.displayName
      placeholder.dataset.chipNeedsMigrate = result.needsMigrate ? 'true' : 'false'
      const label = placeholder.querySelector('.chip-label')
      if (label) label.textContent = result.displayName
    } else {
      insertImageBadge(result.path, result.fileName, result.displayName, result.needsMigrate)
    }
  } else if (result.kind === 'text') {
    if (placeholder) {
      const next = placeholder.nextSibling
      if (next && next.nodeType === Node.TEXT_NODE && next.textContent === CHIP_SPACER_ZWSP) {
        next.remove()
      }
      placeholder.remove()
    }
    document.execCommand('insertText', false, result.text)
  }
}
