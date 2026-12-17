/**
 * candidate —— `/` 候选状态机（G5，spec §9.2.5/§10.11）。
 *
 * 触发判定（纯函数）：`/` 行首（任意行）触发；`#` `@` 行首或空白后触发。检测输入 =
 * 光标前文本（caret-based，ComposerInput getTextBeforeCursor → dom-core
 * textBeforeCursorFromEl；无光标程序化写入由宿主回退全文）——正则语义与桌面 dom-core
 * 四路触发检测同源，光标在文本中间时检测不再错位。
 * 状态机：closed → open（输入触发符）→ committed（选中回填 token）/ dismissed（Esc）
 * → closed。
 * token 形态（D2 修订）：选中命令/技能 → 输入框插入名称文字；发送时按首字符序列化
 * （`/name` 命令 / `taiji-skill:name` 技能）——badge 纯文字满足 spec 验收字面。
 * 候选数据 = runtime session.getCommands 真实清单 + registry 技能 + 会话 + 子代理全量
 * 记录 + 固定「新建子代理」项（动态来源，壳层零写死枚举）。
 */
import { computed, ref } from 'vue'

export type CandidateKind = 'command' | 'skill' | 'session' | 'subagent'

export interface CandidateItem { // oe-exempt:20261207:wip:数据形态接口（command/skill/session/subagent 四类字面量构造），非 ports 契约
  name: string
  kind: CandidateKind
  description?: string
  /** session/subagent 类的稳定 id（session chip 的 sessionId / subagent chip 的 subagentId） */
  id?: string
  /**
   * 合成固定项（如「新建子代理…」，桌面 CommandPopover 固定尾项同语义）：query 过滤免疫
   * （过滤后固定追加，桌面 buildSubagentCandidates 同口径）；行渲染走 pinned 分支
   * （accent 前景 + 上分隔线 + Plus 图标）。
   */
  pinned?: boolean
}

export type CandidateState = 'closed' | 'open' | 'committed' | 'dismissed'

/**
 * 触发判定（光标前片段 → 触发符 + query）：正则语义与桌面 dom-core 四路触发检测同源
 * （input-dom.ts）：`/` 行首（任意行：段首或 \n 后，桌面 detectSlashTriggerFromEl 的
 * (?:^|\n)\/ 同形）；`#` `@` 行首或空白后（桌面 (?:^|\s) 同形，含全角空格/NBSP）。
 * 触发符到光标必须非空白（\S*），自然文本中的 #/@ 不误触发。检测与 query 剥离同源
 * （同一 pattern 的捕获组即 query，S2-A1 剥符语义回归锚）。
 */
interface TriggerMatch {
  trigger: '/' | '#' | '@'
  query: string
}

/** 触发 pattern 表（序 = 桌面 onInput 五路检测 slash 先序同位；表即判定序） */
const TRIGGER_PATTERNS: ReadonlyArray<{ sym: '/' | '#' | '@'; re: RegExp }> = [
  { sym: '/', re: /(?:^|\n)\/(\S*)$/ },
  { sym: '#', re: /(?:^|\s)#(\S*)$/ },
  { sym: '@', re: /(?:^|\s)@(\S*)$/ },
]

function matchTrigger(textUpToCursor: string): TriggerMatch | null {
  for (const { sym, re } of TRIGGER_PATTERNS) {
    const m = re.exec(textUpToCursor)
    if (m) return { trigger: sym, query: m[1] ?? '' }
  }
  return null
}

/** 触发符号判定（纯函数入口；query 同源见 matchTrigger） */
export function detectTrigger(textUpToCursor: string): '/' | '#' | '@' | null {
  return matchTrigger(textUpToCursor)?.trigger ?? null
}

function matchesTrigger(kind: CandidateKind, trigger: string): boolean {
  if (trigger === '/') return kind === 'command' || kind === 'skill'
  if (trigger === '#') return kind === 'session'
  return kind === 'subagent'
}

/** 按触发符与输入过滤候选（前缀匹配；空 query = 全量；pinned 固定项免 query 过滤——
 *  kind 归属照常限定，桌面 buildSubagentCandidates「过滤后固定尾项」同口径） */
export function filterCandidates(items: CandidateItem[], trigger: string, query: string): CandidateItem[] {
  const q = query.toLowerCase()
  return items.filter((it) => {
    if (!matchesTrigger(it.kind, trigger)) return false
    if (it.pinned) return true
    return q === '' || it.name.toLowerCase().startsWith(q)
  })
}

/**
 * 候选状态机转移表（S2-F13：design「表外转移 throw」承诺兑现）。
 * 状态：closed（无候选）/ open（有触发符会话）。
 * 转移：closed→open（触发符检出）/ open→closed（触发符消失或显式关闭）/ open→open（同触发符刷新或换触发符）/
 * open→dismissed（Esc 收起）/ open→committed（选中）。
 * 表外组合（如 closed 态带触发符关闭）= 调用方 bug，fail-fast。
 */
const TRANSITIONS: Record<CandidateState, ReadonlySet<CandidateState>> = {
  closed: new Set<CandidateState>(['open', 'closed']),
  open: new Set<CandidateState>(['open', 'closed', 'committed', 'dismissed']),
  committed: new Set<CandidateState>(['open', 'closed', 'committed']),
  dismissed: new Set<CandidateState>(['open', 'closed']),
}

export function useCandidate(itemsRef: { value: CandidateItem[] }) {
  const state = ref<CandidateState>('closed')
  const trigger = ref<string | null>(null)
  const query = ref('')
  const highlighted = ref(0)

  /** 唯一转移入口：表外转移 throw（fail-fast，防静默状态腐化） */
  function transitionTo(next: CandidateState): void {
    if (!TRANSITIONS[state.value].has(next)) {
      throw new Error(`[candidate] illegal transition ${state.value} -> ${next}`)
    }
    state.value = next
  }

  const filtered = computed(() => {
    if (state.value !== 'open' || trigger.value === null) return []
    return filterCandidates(itemsRef.value, trigger.value, query.value)
  })

  /** 输入变化驱动（浮层 onInputChange 调用）：按光标前文本判定开/关/刷新 */
  function onInputChanged(textUpToCursor: string): void {
    const detected = matchTrigger(textUpToCursor)
    if (detected === null) {
      if (state.value === 'open') transitionTo('closed')
      return
    }
    if (state.value !== 'open' || trigger.value !== detected.trigger) {
      transitionTo('open')
      trigger.value = detected.trigger
      query.value = detected.query
      highlighted.value = 0
    } else {
      // query 与检测同源（同一 pattern 捕获组，S2-A1 剥符语义回归锚）：编辑器文本里
      // token = 触发符 + 输入（'/co'）——过滤面向候选名（'compact' 前缀匹配），query
      // 必须只含输入段；含触发符时 startsWith 恒 miss → 输入第二字符起候选恒空
      //（2026-12-07 s2 修剪 A1 实跑实证）。
      query.value = detected.query
      if (highlighted.value >= filtered.value.length) highlighted.value = 0
    }
  }

  /** 键盘导航（浮层 keydown 调用）：consumed = 已消费（调用方 preventDefault）；
   *  picked 非空 = 选中发生——宿主必须走 pickCandidate 完成「剥触发符 + chip 插入 + commit
   *  单点」（本函数不代 commit：先 commit 会丢 query，剥符 needle 算不全；且 commit 后
   *  再剥符的顺序由宿主统一维护，与点击路径同一条） */
  function onKeydown(e: KeyboardEvent): { consumed: boolean; picked?: CandidateItem } {
    if (state.value !== 'open') return { consumed: false }
    if (e.key === 'ArrowDown') {
      highlighted.value = Math.min(highlighted.value + 1, filtered.value.length - 1)
      return { consumed: true }
    }
    if (e.key === 'ArrowUp') {
      highlighted.value = Math.max(highlighted.value - 1, 0)
      return { consumed: true }
    }
    if (e.key === 'Enter') {
      const picked = filtered.value[highlighted.value]
      return picked ? { consumed: true, picked } : { consumed: true }
    }
    if (e.key === 'Escape') {
      transitionTo('dismissed')
      trigger.value = null
      return { consumed: true }
    }
    return { consumed: false }
  }

  /** 选中（点击与 Enter 同路径）：状态收口；token 替换由宿主（InputOverlay）经 chip 通路执行 */
  function commit(_item: CandidateItem): void {
    transitionTo('committed')
    trigger.value = null
    query.value = ''
  }

  function close(): void {
    transitionTo('closed')
    trigger.value = null
    query.value = ''
    highlighted.value = 0
  }

  return { state, trigger, query, highlighted, filtered, onInputChanged, onKeydown, commit, close }
}
