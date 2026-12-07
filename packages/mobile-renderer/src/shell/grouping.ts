/**
 * grouping —— 会话列表三模式聚合（spec §9.1.2-3/§9.1.4，r2-s3 G1-G3）。
 *
 * groupMode = 模块级 ref（跨挂载存活——sessionsQuery 同款先例；切换只改聚合方式，
 * 不改会话身份、排序来源或任何动作，spec §9.1.6）。默认按时间。
 *
 * 三模式：
 * - time：今天 / 昨天 / 更早（lastActiveAt 按日界；spec §9.1.4 列举今天/昨天两组命名，
 *   「更早」为不丢会话的必要延伸组）。
 * - project：按项目名聚合（键 = cwd 尾段，与 SessionRow 项目显示同源——一致性优先，
 *   不引入 projectId→名新解析通路；D6 默认项目语义由 cwd 兜底承载）。
 * - status：运行中 > 待回答 > 已结束（D7 边界；空组不渲染——渲染侧 length 过滤）。
 *
 * 运行中 / 待回答的会话在同组内置顶（spec §9.1.4-4；stable——其余保持 runtime 组序，
 * A13 客户端不重排）。组内过滤（搜索）在聚合后的组内应用，不跨组重排（spec §9.1.6）。
 */
import { ref, type Ref } from 'vue'
import { mobileRowStatusOf, type MobileGroupingDeps, type MobileSessionRowModel } from './sessions-runtime'

export type SessionGroupMode = 'time' | 'project' | 'status'

export interface SessionGroup { // oe-exempt:20261207:wip:三模式聚合返回形态（唯一实现场景；第 2 变体出现即内联）
  key: string
  rows: MobileSessionRowModel[]
}

/** 模块级分组模式（跨挂载存活；重启回默认按时间——spec 未要求持久化，会话级 UI 偏好） */
// @data-owner #111 —— 分组模式分区（主表 #111；三段按钮单点写）
const groupMode = ref<SessionGroupMode>('time')

export function useSessionGroupMode(): { mode: Ref<SessionGroupMode>; setMode: (m: SessionGroupMode) => void } {
  return { mode: groupMode, setMode: (m) => { groupMode.value = m } }
}

/** 日界分组键（本地时区；today/yesterday/earlier） */
function dayBucketOf(lastActiveAt: number): string {
  const now = new Date()
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
  const startOfYesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1).getTime()
  if (lastActiveAt >= startOfToday) return 'today'
  if (lastActiveAt >= startOfYesterday) return 'yesterday'
  return 'earlier'
}

/** 项目组头标签（S3-F4：spec §9.1.2-4 要求「组头显示完整项目 / 分支」——此前只出项目名。
 *  分支取组内首个带分支的行（同项目多分支时并集展示，与行内 projectLine 同规则不重复词）。 */
/** 组头最多并集展示的分支数（超出以省略号收尾——组头是单行 truncate） */
const GROUP_LABEL_MAX_BRANCHES = 2

export function projectGroupLabel(key: string, rows: readonly MobileSessionRowModel[]): string {
  const branches = [...new Set(rows.map((r) => r.summary.gitBranch).filter((b): b is string => !!b && b !== key))]
  if (branches.length === 0) return key
  const shown = branches.slice(0, GROUP_LABEL_MAX_BRANCHES).join(' / ')
  return branches.length > GROUP_LABEL_MAX_BRANCHES ? `${key} · ${shown} …` : `${key} · ${shown}`
}

/** 项目键（cwd 尾段；与 SessionRow projectLine 同源） */
export function projectKeyOf(cwd: string): string {
  const parts = cwd.split('/').filter((p) => p !== '')
  return parts[parts.length - 1] ?? cwd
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
    const buckets = new Map<string, MobileSessionRowModel[]>()
    for (const m of rows) {
      const key = dayBucketOf(m.summary.lastActiveAt)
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
    const buckets = new Map<string, MobileSessionRowModel[]>()
    for (const m of rows) {
      const key = projectKeyOf(m.summary.cwd)
      const list = buckets.get(key) ?? []
      list.push(m)
      buckets.set(key, list)
    }
    return [...buckets.entries()]
      .filter(([, list]) => list.length > 0)
      .map(([key, list]) => ({ key, rows: prioritize(list, (m) => statusBucketOf(m, deps)) }))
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
 * 三字段搜索（spec §9.1.2-2 + D8：标题、摘要、项目名；当前分组模式内过滤）。
 * 摘要字段 = 行摘要文本（已订阅末条摘录 / 未订阅 cwd 尾段——与行显示同源，由调用方传入
 * excerpt 回调避免本模块反向依赖 chat 分区）。
 */
export function matchesQuery(model: MobileSessionRowModel, q: string, excerpt: string): boolean {
  const needle = q.trim().toLowerCase()
  if (needle === '') return true
  return (
    model.summary.label.toLowerCase().includes(needle) ||
    excerpt.toLowerCase().includes(needle) ||
    projectKeyOf(model.summary.cwd).toLowerCase().includes(needle)
  )
}
