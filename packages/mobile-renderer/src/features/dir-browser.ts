// dir-browser —— 移动目录浏览器导航状态机（remote-host-parity F3/F2，MD1–MD3）。
//
// 数据面 = core api `file.listDir`（F4 契约面单源，本模块零文件系统重实现——MD4
// 「不重复实现目录列举逻辑」锚点）；快捷源 = `workspace.defaultSessionDir` /
// `workspace.listRecent`（协议已在，移动壳首次消费）。
//
// 导航契约（事件顺序驱动，零时间窗）：
// - navSeq 单调递增守卫：每次 navigate 自增，旧 RPC 迟到回包按序号丢弃——并发导航
//   以后发为准，不建宽限窗/防抖（事实驱动：回包带序号对账）；
// - 相位四值 idle/loading/ready/error：error 携带 runtime 结构化错误 code
//   （invalid_path/not_found/permission_denied/not_a_directory/read_failed，FileError
//   五码 SSOT = runtime file-error.ts）映射可读文案；selected 恒 = 当前所在目录
//   （F1「选中=当前所在目录」），仅 ready 相位可确认——失败/加载态不产出 cwd。
//
// `~` 语义：运行时展开（file-service expandHome），reply.path 回传归一绝对路径供
// 续传——客户端不持有 $HOME 知识（主目录 chip 直发 '~' 即可，无需本地展开）。
import { computed, ref, type Ref } from 'vue'
import type { DirListEntry, DirListResult } from '@taiji/shared'
import { listDir } from '@taiji/core/transport/api/domains/file'
import { defaultSessionDir, listRecent } from '@taiji/core/transport/api/domains/workspace'

/** listDir 契约五码（runtime FileError SSOT 的客户端镜像，handler 原样透传 envelope.code） */
export type DirBrowserErrorCode =
  | 'invalid_path'
  | 'not_found'
  | 'permission_denied'
  | 'not_a_directory'
  | 'read_failed'

/** 浏览器相位（idle=未首发；loading=在途；ready=可确认；error=错误块态） */
export type DirBrowserPhase = 'idle' | 'loading' | 'ready' | 'error'

/** 快捷 chip（主目录 '~' 直发运行时展开；默认会话目录/最近 = workspace 域回传绝对路径） */
export interface DirQuickEntry { // oe-exempt:20261216:framework:DTO 字面契约（loader 装配 × 模板渲染两侧消费的单形状数据）
  readonly kind: 'home' | 'defaultDir' | 'recent'
  /** chip 文案：home/defaultDir 用 i18n 固定词（label 恒空占位）；recent = basename（demo「最近 tai-ji」形态） */
  readonly label: string
  readonly path: string
}

// ── 纯路径工具（demo normalize/parentOf 同语义，单测直测）────────────────

/** 归一：去空段/`.`、`..` 弹栈、恒以 / 开头（客户端仅用于相对输入解析与面包屑） */
export function normalizePath(input: string): string {
  const out: string[] = []
  for (const seg of input.split('/')) {
    if (seg === '' || seg === '.') continue
    if (seg === '..') out.pop()
    else out.push(seg)
  }
  return `/${out.join('/')}`
}

/** 父目录；根 '/' 的父 = 自身（向上按钮根禁用双保险，状态机不再依赖此值发请求） */
export function parentOf(path: string): string {
  if (path === '/') return '/'
  return normalizePath(path.replace(/\/+$/, '').replace(/\/[^/]+$/, '')) || '/'
}

/** 面包屑段（root 一段 + 逐级累积绝对路径；current = 末段） */
export function crumbsOf(path: string): Array<{ name: string; path: string; current: boolean }> {
  const segments: Array<{ name: string; path: string; current: boolean }> = [{ name: '/', path: '/', current: path === '/' }]
  let acc = ''
  const parts = path.split('/').filter(Boolean)
  parts.forEach((seg, i) => {
    acc += `/${seg}`
    segments.push({ name: seg, path: acc, current: i === parts.length - 1 })
  })
  return segments
}

/** basename（面包屑 title / recent chip 文案）；根目录名 = '/' */
export function baseNameOf(path: string): string {
  if (path === '/' || path === '') return '/'
  return path.replace(/\/+$/, '').split('/').pop() || '/'
}

/**
 * 路径输入展开（demo expandInput 同语义）：trim → `~`/`~/x` 原样放行（运行时展开，
 * 客户端无 $HOME 知识，禁本地伪展开成绝对路径）→ 绝对路径归一 → 相对输入按当前目录解析。
 * 空串返回 null（不发请求）。
 */
export function expandInputPath(raw: string, currentPath: string): string | null {
  const s = raw.trim()
  if (s.length === 0) return null
  if (s === '~' || s.startsWith('~/')) return s
  if (s.startsWith('/')) return normalizePath(s)
  const base = currentPath === '/' ? '' : currentPath
  return normalizePath(`${base}/${s}`)
}

// ── 条目排序（demo 同语义：目录在前；隐藏（.开头）沉底；同组内 localeCompare）──

/** 排序权重：非隐藏目录 0 / 隐藏目录 1 / 文件 2（隐藏目录排在非隐藏目录后、文件前） */
const SORT_RANK_DIR = 0
const SORT_RANK_HIDDEN_DIR = 1
const SORT_RANK_FILE = 2

export function sortEntries(entries: readonly DirListEntry[]): DirListEntry[] {
  const rank = (e: DirListEntry): number => {
    if (e.type !== 'dir') return SORT_RANK_FILE
    return e.name.startsWith('.') ? SORT_RANK_HIDDEN_DIR : SORT_RANK_DIR
  }
  return [...entries].sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name))
}

/** 错误码 → i18n key 后缀（mobile.dirBrowser.error.<code>；未知码兜底 read_failed 文案） */
export function errorCodeOf(e: unknown): DirBrowserErrorCode {
  const code = (e as { code?: unknown } | null)?.code
  if (
    code === 'invalid_path' ||
    code === 'not_found' ||
    code === 'permission_denied' ||
    code === 'not_a_directory' ||
    code === 'read_failed'
  ) {
    return code
  }
  return 'read_failed'
}

// ── 导航状态机（DirectoryBrowserSheet 单实例持有；open 边沿首发导航）────────

/** RPC 依赖注入面（测试以 mock 域替换，生产 = core api 直连；ports 注入面先立，单 prod 实现即设计形态） */
export interface DirBrowserDeps { // oe-exempt:20261216:framework:ports 注入面先立（测试 mock 替换 + 单 prod 实现）
  readonly listDir: (path: string) => Promise<DirListResult>
  readonly defaultSessionDir: () => Promise<string>
  readonly listRecent: () => Promise<{ cwd: string }[]>
}

const defaultDirBrowserDeps: DirBrowserDeps = {
  listDir: (path) => listDir(path),
  defaultSessionDir: () => defaultSessionDir(),
  listRecent: async () => {
    const records = await listRecent()
    return records.map((r) => ({ cwd: r.cwd }))
  },
}

/** 最近 chip 上限（demo 两枚 + 主目录/默认 = 快捷行视觉容量；超出丢弃，非截断语义） */
const RECENT_LIMIT = 2

/** allSettled fulfilled 回包 → 默认目录 chip（rejected / 空串 = 该源降级，无 defaultDir chip）。 */
function defaultDirChipOf(res: PromiseSettledResult<string>): DirQuickEntry | null {
  return res.status === 'fulfilled' && res.value !== ''
    ? { kind: 'defaultDir', label: '', path: res.value }
    : null
}

/** allSettled fulfilled 回包取值（rejected → 空数组 = recent 源降级，无 recent chip）。 */
function recentRecordsOf(res: PromiseSettledResult<{ cwd: string }[]>): { cwd: string }[] {
  return res.status === 'fulfilled' ? res.value : []
}

/** recent 跳过判据：空路径 / 与 defaultDir 或已收集 recent 重复 / 上限已满。 */
function isSkippableRecent(cwd: string, seen: Set<string>, collected: number): boolean {
  return cwd === '' || seen.has(cwd) || collected >= RECENT_LIMIT
}

/**
 * recent 去重收集（seen 由调用方预置 defaultDir 路径入列）。纯函数。
 * 上限在去重后计数——先截断后去重会让重复路径吞名额。
 */
function collectRecentRows(records: { cwd: string }[], seen: Set<string>): DirQuickEntry[] {
  const recents: DirQuickEntry[] = []
  for (const r of records) {
    if (isSkippableRecent(r.cwd, seen, recents.length)) continue
    seen.add(r.cwd)
    recents.push({ kind: 'recent', label: baseNameOf(r.cwd), path: r.cwd })
  }
  return recents
}

/** 两源结果 → quickRows（home 恒首）：defaultDir 与 recent 互斥去重 + recent 集内自去重。纯函数。 */
function mergeQuickRows(defaultDir: DirQuickEntry | null, records: { cwd: string }[]): DirQuickEntry[] {
  // 去重两步：① 默认会话目录路径的 recent 不重复入列；② recent 集内自去重。
  const seen = new Set<string>(defaultDir !== null ? [defaultDir.path] : [])
  const recents = collectRecentRows(records, seen)
  const extras = defaultDir === null ? recents : [defaultDir, ...recents]
  return [{ kind: 'home', label: '', path: '~' }, ...extras]
}

/** 导航状态机公开契约（createDirBrowserNav 工厂返回，组件消费；单实现工厂即设计形态） */
export interface DirBrowserNav { // oe-exempt:20261216:framework:工厂返回契约，单实现工厂
  readonly phase: Ref<DirBrowserPhase>
  readonly currentPath: Ref<string>
  readonly entries: Ref<DirListEntry[]>
  readonly truncated: Ref<boolean>
  readonly errorCode: Ref<DirBrowserErrorCode>
  readonly errorPath: Ref<string>
  /** 可确认路径（ready 相位 = 当前目录；其余恒 ''——footer 禁用判据单点） */
  readonly selectedPath: Ref<string>
  readonly crumbs: Ref<Array<{ name: string; path: string; current: boolean }>>
  readonly upDisabled: Ref<boolean>
  readonly quickRows: Ref<DirQuickEntry[]>
  /** 导航（loading/error/ready 任意相位可发起；seq 守卫丢弃迟到旧回包） */
  navigate(path: string): void
  /** 错误块「重试」（原路径重发） */
  retry(): void
  /** 错误块「返回上级」/面包屑祖先回跳/向上按钮共用 */
  goUp(): void
  /** open 边沿首发（idle 才发；重开保持位置——demo browserOpened 语义） */
  ensureStarted(): void
  /** 快捷源装载（首发后异步补齐 defaultDir/recent；失败静默隐藏对应 chip——辅助流降级） */
  loadQuickSources(): void
  /** 复位（newTask 整体关闭时调用；下次打开重新首发 '~'） */
  reset(): void
}

export function createDirBrowserNav(deps: DirBrowserDeps = defaultDirBrowserDeps): DirBrowserNav {
  const phase = ref<DirBrowserPhase>('idle')
  const currentPath = ref('')
  const entries = ref<DirListEntry[]>([])
  const truncated = ref(false)
  const errorCode = ref<DirBrowserErrorCode>('read_failed')
  const errorPath = ref('')
  const quickRows = ref<DirQuickEntry[]>([{ kind: 'home', label: '', path: '~' }])
  let navSeq = 0
  let quickLoaded = false

  const selectedPath = computed(() => (phase.value === 'ready' ? currentPath.value : ''))
  const crumbs = computed(() => crumbsOf(currentPath.value))
  const upDisabled = computed(() => currentPath.value === '/' || phase.value === 'loading')

  function navigate(path: string): void {
    const seq = ++navSeq
    // 原样持有（'~' 形态合法，归一在 expandInputPath 已做；currentPath 最终以回包
    // result.path 为准——运行时归一绝对路径才是续传权威值）
    currentPath.value = path
    phase.value = 'loading'
    deps
      .listDir(currentPath.value)
      .then((result) => {
        if (seq !== navSeq) return
        // reply.path = 运行时归一绝对路径（~ 已展开）——currentPath 以回包为准续传
        currentPath.value = result.path
        entries.value = sortEntries(result.entries)
        truncated.value = result.truncated
        phase.value = 'ready'
      })
      .catch((e: unknown) => {
        if (seq !== navSeq) return
        errorCode.value = errorCodeOf(e)
        errorPath.value = currentPath.value
        entries.value = []
        truncated.value = false
        phase.value = 'error'
      })
  }

  function ensureStarted(): void {
    if (phase.value !== 'idle') return
    navigate('~')
    loadQuickSources()
  }

  /** 快捷源（一次性；失败不重试不占错误条——新建任务辅助流的 §7.4 降级链语义） */
  function loadQuickSources(): void {
    if (quickLoaded) return
    quickLoaded = true
    // 两源是独立数据源（runtime 两 RPC）：allSettled 允许部分降级——任一失败 = 对应
    // chip 静默隐藏，不拖累另一源；完成后一次替换 quickRows（避免中间态两次重排）。
    Promise.allSettled([deps.defaultSessionDir(), deps.listRecent()]).then(applyQuickRows)
  }

  /** allSettled 回包 → quickRows 替换（部分降级：defaultDir/recent 任一 rejected = 对应 chip 静默隐藏）。 */
  function applyQuickRows([
    ddRes,
    recRes,
  ]: [PromiseSettledResult<string>, PromiseSettledResult<{ cwd: string }[]>]): void {
    quickRows.value = mergeQuickRows(defaultDirChipOf(ddRes), recentRecordsOf(recRes))
  }

  function reset(): void {
    navSeq += 1 // 在途回包作废
    phase.value = 'idle'
    currentPath.value = ''
    entries.value = []
    truncated.value = false
    errorPath.value = ''
    quickLoaded = false
    quickRows.value = [{ kind: 'home', label: '', path: '~' }]
  }

  return {
    phase,
    currentPath,
    entries,
    truncated,
    errorCode,
    errorPath,
    selectedPath,
    crumbs,
    upDisabled,
    quickRows,
    navigate,
    retry: () => navigate(errorPath.value || currentPath.value),
    goUp: () => navigate(parentOf(currentPath.value)),
    ensureStarted,
    loadQuickSources,
    reset,
  }
}
