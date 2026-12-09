/**
 * grouping —— 会话列表三模式聚合（spec §9.1.2-3/§9.1.4，r2-s3 G1-G3）。
 *
 * groupMode = 模块级 ref（跨挂载存活——sessionsQuery 同款先例；切换只改聚合方式，
 * 不改会话身份、排序来源或任何动作，spec §9.1.6）。默认按时间。
 *
 * 三模式：
 * - time：今天 / 昨天 / 更早（lastActiveAt 按日界；spec §9.1.4 列举今天/昨天两组命名，
 *   「更早」为不丢会话的必要延伸组）。
 * - project：按归属项目聚合（D6：键 = SessionSummary.projectId，无值归默认项目组且
 *   恒殿后——projectId 是创建时归属语义，与 cwd 无关，同项目跨目录聚合正确；cwd 尾段
 *   不再作分组键，仅作回退显示文案：组头显示名 = 组内首行尾段（不引入 projectId→名
 *   新解析通路，与现项目组显示形态一致），行内 projectLine 与搜索字段保持尾段口径）。
 * - status：运行中 > 待回答 > 已结束（D7 边界；空组不渲染——渲染侧 length 过滤）。
 *
 * 运行中 / 待回答的会话在同组内置顶（spec §9.1.4-4；stable——其余保持 runtime 组序，
 * A13 客户端不重排）。组内过滤（搜索）在聚合后的组内应用，不跨组重排（spec §9.1.6）。
 */
import { ref, type Ref } from 'vue'
import { DEFAULT_PROJECT_ID } from '@taiji/shared'
import { mobileRowStatusOf, type MobileGroupingDeps, type MobileSessionRowModel } from './sessions-runtime'

export type SessionGroupMode = 'time' | 'project' | 'status'

export interface SessionGroup { // oe-exempt:20261207:wip:三模式聚合返回形态（唯一实现场景；第 2 变体出现即内联）
  key: string
  rows: MobileSessionRowModel[]
}

/** 模块级分组模式（跨挂载存活；重启回默认按时间——spec 未要求持久化，会话级 UI 偏好） */
// @data-owner #121 —— 分组模式分区（主表 #121；三段按钮单点写）
const groupMode = ref<SessionGroupMode>('time')

export function useSessionGroupMode(): { mode: Ref<SessionGroupMode>; setMode: (m: SessionGroupMode) => void } {
  return { mode: groupMode, setMode: (m) => { groupMode.value = m } }
}

// ── 日界单一事实源（S3-B14）─────────────────────────────────────────────────────
// 此前 time 分桶与 SessionRow 行内时钟各自 new Date() 取「今天」，跨零点瞬间两处判定
// 漂移（行显 HH:MM 却落「昨天」组）。现收敛为模块级 todayStart 单值：分桶 computed 读
// 它建响应式依赖，行内时钟同读；推进通道 = refreshTodayStart 单点写。

/** 一天毫秒数（昨日界推算 + 零点闹钟定时间隔共用；导出供测试同源引用——禁 magic number。
 *  纯函数注入形态的显示分桶换实现的取舍——DST 边界日与「本地昨日零点」可差 ±1h，
 *  本地无 DST 场景精确，不作跨 DST 承诺） */
export const MS_PER_DAY = 86_400_000

/** 本地时区零点（ms；纯派生无状态） */
function localMidnightOf(ts: number): number {
  const d = new Date(ts)
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
}

/** 当日零点（模块级跨挂载存活——groupMode 同款先例；唯一写通道 = refreshTodayStart）。
 *  导出供 SessionRow formatClock 同源消费（行内时钟与分桶同读一值，零点推进同步重算）。 */
// @data-owner #114 —— 日界事实源（主表 #114；零点闹钟/可见性两触发单点写）
export const todayStart = ref(localMidnightOf(Date.now()))

/** 刷新当日零点（幂等；跨零点调用值推进触发派生重算，同日调用值不变零扰动） */
export function refreshTodayStart(): void {
  todayStart.value = localMidnightOf(Date.now())
}

/** 日界分组键（纯函数，注入 start 而非读钟——响应式依赖建在调用方 computed；
 *  today/yesterday/earlier 本地时区口径不变）。 */
export function dayBucketOf(ts: number, start: number): string {
  if (ts >= start) return 'today'
  if (ts >= start - MS_PER_DAY) return 'yesterday'
  return 'earlier'
}

let midnightTimer: ReturnType<typeof setTimeout> | null = null

/** 零点闹钟（S3-B14 用户裁决方案）：单次 setTimeout 到次日零点 → refreshTodayStart → 重排下一次。
 *  ADR-0190 白名单口径：产品显示计时语义的单次闹钟（与 SessionRow 1s tick 同性质），
 *  非轮询 / 非判死 / 不终止任何任务——到点只推进显示用的日界值。 */
export function armMidnightRollover(): void {
  if (midnightTimer !== null) clearTimeout(midnightTimer)
  const delay = Math.max(0, todayStart.value + MS_PER_DAY - Date.now())
  midnightTimer = setTimeout(() => {
    midnightTimer = null
    refreshTodayStart()
    armMidnightRollover()
  }, delay)
}

// 模块加载即武装零点闹钟（组件外常驻——SessionsScreen 随路由卸载不失效；
// 后台节流场景由 App.vue 的 visibilitychange 刷新对冲）
armMidnightRollover()

/** 项目组头标签（S3-F4：spec §9.1.2-4 要求「组头显示完整项目 / 分支」——此前只出项目名。
 *  分支取组内首个带分支的行（同项目多分支时并集展示，与行内 projectLine 同规则不重复词）。
 *  P2-9 起第一参数是显示名（projectGroupDisplayName 派生 / 默认组 i18n 文案），不再是分组键
 *  ——分支与「显示名」不同词才并排，避免与组头项目名重复。 */
/** 组头最多并集展示的分支数（超出以省略号收尾——组头是单行 truncate） */
const GROUP_LABEL_MAX_BRANCHES = 2

export function projectGroupLabel(displayName: string, rows: readonly MobileSessionRowModel[]): string {
  const branches = [...new Set(rows.map((r) => r.summary.gitBranch).filter((b): b is string => !!b && b !== displayName))]
  if (branches.length === 0) return displayName
  const shown = branches.slice(0, GROUP_LABEL_MAX_BRANCHES).join(' / ')
  return branches.length > GROUP_LABEL_MAX_BRANCHES ? `${displayName} · ${shown} …` : `${displayName} · ${shown}`
}

/** 项目组头显示名（P2-9：分组键换 projectId 后组头仍须人读——不引入 projectId→名解析
 *  通路的既有取舍保持，显示名 = 组内首行 cwd 尾段（与现项目组显示形态一致；跨目录同
 *  项目显示 prioritize 后首行（运行/待回答优先）的尾段）；默认项目组显示名由调用方传 i18n 文案，本函数不感知文案）。 */
export function projectGroupDisplayName(rows: readonly MobileSessionRowModel[]): string {
  const first = rows[0]
  return first ? projectKeyOf(first.summary.cwd) : ''
}

/** 项目键（cwd 尾段；行内 projectLineOf 与项目模式分组同源） */
export function projectKeyOf(cwd: string): string {
  const parts = cwd.split('/').filter((p) => p !== '')
  return parts[parts.length - 1] ?? cwd
}

/** 行内项目/分支行文本（S3-A8 自 SessionRow projectLine 抽取——消两份同逻辑；
 *  与组头 projectGroupLabel 同规则：分支与项目名不同词时并排，否则只显其一） */
export function projectLineOf(summary: MobileSessionRowModel['summary']): string {
  const cwdTail = projectKeyOf(summary.cwd)
  const branch = summary.gitBranch
  if (branch && branch !== cwdTail) return `${cwdTail} · ${branch}`
  return branch ?? cwdTail
}

/** 运行族（与 SessionRow 的 pill 判定、sessions-runtime 的 IN_PROGRESS_DERIVED 同集合——
 *  S3-A2/B03：三处词表此前各自手写，working/retrying/pending 行显「运行中」却落「已结束」组。 */
const RUNNING_DERIVED: ReadonlySet<string> = new Set([
  'streaming',
  'working',
  'compacting',
  'retrying',
  'pending',
  'active',
])

/** 状态模式三桶判定（单一来源 = mobileRowStatusOf 的 9 态归一，D7：运行中 > 待回答 > 其余） */
function statusBucketOf(model: MobileSessionRowModel, deps: MobileGroupingDeps): 'running' | 'waiting' | 'settled' {
  const status = mobileRowStatusOf(model.summary, deps)
  if (RUNNING_DERIVED.has(status)) return 'running'
  if (status === 'waiting') return 'waiting'
  return 'settled'
}

/** 运行/待回答置顶排序（stable：同优先级保持 runtime 组序） */
const RUN_PRIORITY = new Set(['running', 'waiting'])
function prioritize(rows: MobileSessionRowModel[], bucketOf: (m: MobileSessionRowModel) => string): MobileSessionRowModel[] {
  const head: MobileSessionRowModel[] = []
  const tail: MobileSessionRowModel[] = []
  for (const m of rows) (RUN_PRIORITY.has(bucketOf(m)) ? head : tail).push(m)
  return [...head, ...tail]
}

const TIME_ORDER = ['today', 'yesterday', 'earlier'] as const
const TIME_I18N: Record<string, string> = { today: 'today', yesterday: 'yesterday', earlier: 'earlier' }
const STATUS_ORDER = ['running', 'waiting', 'settled'] as const

/**
 * 三模式聚合（组内保持 runtime 组序 + 运行/待回答置顶；空组不产出——渲染侧 length 过滤
 * 即空组不渲染，spec §9.1.6）。
 */
export function groupedList(
  rows: readonly MobileSessionRowModel[],
  mode: SessionGroupMode,
  deps: MobileGroupingDeps,
): SessionGroup[] {
  if (mode === 'time') {
    const start = todayStart.value // 响应式依赖：零点推进（闹钟/visibilitychange）触发分组重算
    const buckets = new Map<string, MobileSessionRowModel[]>()
    for (const m of rows) {
      const key = dayBucketOf(m.summary.lastActiveAt, start)
      const list = buckets.get(key) ?? []
      list.push(m)
      buckets.set(key, list)
    }
    return TIME_ORDER.filter((k) => (buckets.get(k)?.length ?? 0) > 0).map((k) => ({
      key: TIME_I18N[k] ?? k,
      rows: prioritize(buckets.get(k) ?? [], (m) => statusBucketOf(m, deps)),
    }))
  }
  if (mode === 'project') {
    // D6 分组键：归属 projectId 优先；无值（未归类）归默认项目组（shared DEFAULT_PROJECT_ID
    // 锚定——跨包禁止手抄字面量），显式归属默认项目的行与之同组（同一聚合语义）。
    const buckets = new Map<string, MobileSessionRowModel[]>()
    for (const m of rows) {
      const key = m.summary.projectId ?? DEFAULT_PROJECT_ID
      const list = buckets.get(key) ?? []
      list.push(m)
      buckets.set(key, list)
    }
    const groups = [...buckets.entries()]
      .filter(([, list]) => list.length > 0)
      .map(([key, list]) => ({ key, rows: prioritize(list, (m) => statusBucketOf(m, deps)) }))
    // 组序规则（D6 具名）：归属组保持 runtime 组序（A13 客户端不重排），默认项目组恒殿后。
    const defaultGroup = groups.find((g) => g.key === DEFAULT_PROJECT_ID)
    const ownedGroups = groups.filter((g) => g.key !== DEFAULT_PROJECT_ID)
    return defaultGroup ? [...ownedGroups, defaultGroup] : ownedGroups
  }
  // status
  const buckets = new Map<string, MobileSessionRowModel[]>()
  for (const m of rows) {
    const key = statusBucketOf(m, deps)
    const list = buckets.get(key) ?? []
    list.push(m)
    buckets.set(key, list)
  }
  return STATUS_ORDER.filter((k) => (buckets.get(k)?.length ?? 0) > 0).map((key) => ({ key, rows: buckets.get(key) ?? [] }))
}

/**
 * 四字段搜索（spec §9.1.2-2 标题/摘要/项目名 + S3-A8 增补 gitBranch；当前分组模式内过滤）。
 * 摘要字段 = 行摘要文本（已订阅末条摘录 / 未订阅 cwd 尾段——与行显示同源，由调用方传入
 * excerpt 回调避免本模块反向依赖 chat 分区）。
 */
export function matchesQuery(model: MobileSessionRowModel, q: string, excerpt: string): boolean {
  const needle = q.trim().toLowerCase()
  if (needle === '') return true
  return (
    model.summary.label.toLowerCase().includes(needle) ||
    excerpt.toLowerCase().includes(needle) ||
    projectKeyOf(model.summary.cwd).toLowerCase().includes(needle) ||
    (model.summary.gitBranch ?? '').toLowerCase().includes(needle)
  )
}
