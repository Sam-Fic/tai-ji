/**
 * candidate —— `/` 候选状态机（G5，spec §9.2.5/§10.11）。
 *
 * 触发判定（纯函数）：`/` 仅行首触发（空格后不触发——spec §21.2 本轮不实现）；
 * `#` `@` 在行首或空格后触发。
 * 状态机：closed → open（输入触发符）→ committed（选中回填 token）/ dismissed（Esc）
 * → closed。
 * token 形态（D2 修订）：选中命令/技能 → 输入框插入名称文字；发送时按首字符序列化
 * （`/name` 命令 / `taiji-skill:name` 技能）——badge 纯文字满足 spec 验收字面。
 * 候选数据 = runtime session.getCommands 真实清单 + 会话 + 子代理（动态来源，壳层零写死枚举）。
 */
import { computed, ref } from 'vue'

export type CandidateKind = 'command' | 'skill' | 'session' | 'subagent'

export interface CandidateItem { // oe-exempt:20261207:wip:数据形态接口（command/skill/session/subagent 四类字面量构造），非 ports 契约
  name: string
  kind: CandidateKind
  description?: string
  /** session/subagent 类的稳定 id（session chip 的 sessionId / subagent chip 的 subagentId） */
  id?: string
}

export type CandidateState = 'closed' | 'open' | 'committed' | 'dismissed'

/**
 * 触发判定：光标处文本是否开启候选、何种符号。
 * 返回 null = 不触发；否则返回触发符号（'/' | '#' | '@'）。
 * `/` 行首（query 起点 0）；`#` `@` 行首或空格后。
 */
export function detectTrigger(textUpToCursor: string): '/' | '#' | '@' | null {
  const lastSpace = Math.max(textUpToCursor.lastIndexOf(' '), textUpToCursor.lastIndexOf('\n'))
  const tokenStart = lastSpace + 1
  const first = textUpToCursor[tokenStart]
  if (first === '/') {
    // `/` 仅行首（tokenStart === 0）
    return tokenStart === 0 ? '/' : null
  }
  if (first === '#' || first === '@') return first
  return null
}

function matchesTrigger(kind: CandidateKind, trigger: string): boolean {
  if (trigger === '/') return kind === 'command' || kind === 'skill'
  if (trigger === '#') return kind === 'session'
  return kind === 'subagent'
}

/** 按触发符与输入过滤候选（前缀匹配；空 query = 全量） */
export function filterCandidates(items: CandidateItem[], trigger: string, query: string): CandidateItem[] {
  const q = query.toLowerCase()
  return items.filter((it) => {
    if (!matchesTrigger(it.kind, trigger)) return false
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
    const detected = detectTrigger(textUpToCursor)
    if (detected === null) {
      if (state.value === 'open') transitionTo('closed')
      return
    }
    const lastSpace = Math.max(textUpToCursor.lastIndexOf(' '), textUpToCursor.lastIndexOf('\n'))
    if (state.value !== 'open' || trigger.value !== detected) {
      transitionTo('open')
      trigger.value = detected
      query.value = ''
      highlighted.value = 0
    } else {
      // query 剥触发符（S2-A1）：编辑器文本里 token = 触发符 + 输入（'/co'）——过滤
      // 面向候选名（'compact' 前缀匹配），query 必须只含输入段；含触发符时 startsWith
      // 恒 miss → 输入第二字符起候选恒空（2026-12-07 s2 修剪 A1 实跑实证）。
      query.value = textUpToCursor.slice(lastSpace + 1 + detected.length)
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
