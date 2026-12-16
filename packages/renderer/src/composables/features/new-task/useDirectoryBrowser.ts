/**
 * useDirectoryBrowser —— 远程目录浏览器状态机（remote-host-parity F1/F2，桌面 Dialog）。
 *
 * 职责：当前路径 / 条目 / 加载·错误·空态 / 向上·面包屑·路径直跳·快捷行的编排；数据源 =
 * core 既有域 RPC（file.listDir + workspace.defaultSessionDir + workspace.listRecent），
 * 经 renderer api 门面（mock 构建自动切 mock 层）。选中语义 = 当前所在目录（VS Code
 * 「打开文件夹」同款，demo 基准），确认出口返回 currentPath 由父组件接 flow。
 *
 * 路径归一：runtime listDir 返回归一后绝对路径（~ 已展开），浏览器导航一律续传该值，
 * 前端不再做 realpath/symlink 推测（事实源在 runtime）。路径输入支持 `~` 直传（runtime
 * expandHome）与相对当前目录的补全（runtime 拒相对路径 invalid_path，前端先归一）。
 *
 * 快捷行数据打开时现拉（拉为主：远程态数据源必须是远程 runtime 当前值，不用客户端
 * store 残留值）；失败静默降级（defaultSessionDir 失败 → 隐藏入口，与既有 store.load 语义一致）。
 */
import { computed, ref } from 'vue'
import type { DirListEntry, RecentWorkspaceRecord } from '@taiji/shared'
import { file, workspace } from '@/api'
import { useRemoteLinkStore } from '@/stores/remote-link'

/** 字节单位换算基准（KB/MB 进位，no-magic-numbers 具名常量；1048576 = 1024²） */
const KB_BYTES = 1024
const MB_BYTES = 1048576

/** 大小列（runtime 只采 size，mtimeMs 预留未采）：目录不显示，文件按人类可读单位 */
export function sizeLabel(entry: { type: string; size?: number }): string {
  if (entry.type !== 'dir' && typeof entry.size === 'number') {
    if (entry.size < KB_BYTES) return `${entry.size} B`
    if (entry.size < MB_BYTES) return `${(entry.size / KB_BYTES).toFixed(1)} KB`
    return `${(entry.size / MB_BYTES).toFixed(1)} MB`
  }
  return ''
}

/** 快捷行最近工作区 chips 数量上限（demo 快捷行形态，超出经 recents 全量在 popover 可见） */
const RECENT_CHIPS_LIMIT = 3

/** 错误对象最小读侧（不用 any：code/message 均做类型检查） */
/** 列表错误态（runtime FileError 结构化错误信封展开；path = 本次失败的目标路径，供返回上级回退） */
function readError(e: unknown, path: string): { code: string; message: string; path: string } {
  const code =
    typeof e === 'object' && e !== null && typeof (e as { code?: unknown }).code === 'string'
      ? (e as { code: string }).code
      : 'read_failed'
  const message =
    typeof e === 'object' && e !== null && typeof (e as { message?: unknown }).message === 'string'
      ? (e as { message: string }).message
      : String(e)
  return { code, message, path }
}

/** 父目录（词法；runtime resolve 归一尾段）。根/空原样返回（向上按钮据此禁用）。 */
function parentOf(p: string): string {
  if (p === '/' || p === '') return p
  const parts = p.split('/').filter(Boolean)
  parts.pop()
  return '/' + parts.join('/')
}

/**
 * @param initialPath 打开时的初始目录（flow 当前 cwd——上次选定/已建 session 目录，远程态
 *   为远程路径）；空取 `~`（远程主目录，runtime expandHome）。
 */
export function useDirectoryBrowser(initialPath?: string) {
  const remoteLink = useRemoteLinkStore()

  const currentPath = ref('')
  const entries = ref<DirListEntry[]>([])
  const truncated = ref(false)
  const loading = ref(false)
  const error = ref<{ code: string; message: string; path: string } | null>(null)
  const pathInput = ref('')
  const defaultDir = ref('')
  const recents = ref<RecentWorkspaceRecord[]>([])

  /** 主机徽标（快照 hostInfo 由 main 经握手学得；本地态打开本对话框属非法装配，徽标退化横线） */
  const hostname = computed(() => remoteLink.status.hostInfo?.hostname ?? '')

  /** 面包屑分段（demo .crumbs 形态：/ 根段 + 逐级段，末段 current 高亮） */
  const crumbs = computed(() => {
    const parts = currentPath.value.split('/').filter(Boolean)
    const accs: string[] = []
    let acc = ''
    for (const seg of parts) {
      acc += '/' + seg
      accs.push(acc)
    }
    return accs
  })

  /** 隐藏目录淡显（demo .hidden-item 形态：. 开头条目 dim + 等宽字号） */
  function isHidden(entry: DirListEntry): boolean {
    return entry.name.startsWith('.')
  }

  /** 排序：隐藏目录置末（demo 同款），其余按名字本地化序；目录/文件混排保持文件系统序 */
  const sortedEntries = computed(() => {
    const list = [...entries.value]
    list.sort((a, b) => {
      const hiddenDiff = Number(isHidden(a)) - Number(isHidden(b))
      if (hiddenDiff !== 0) return hiddenDiff
      return a.name.localeCompare(b.name)
    })
    return list
  })

  function joinPath(base: string, seg: string): string {
    return base === '/' ? '/' + seg : base + '/' + seg
  }

  /** 导航序号：runtime 同连接消息 fire-and-forget 并发处理，回包完成顺序不确定——
   *  迟到旧回包（大目录慢回包落后于后发快回包）不得覆写 currentPath/entries/pathInput，
   *  也不得关闭后发导航的 loading（对齐移动端 dir-browser navSeq 守卫形态） */
  let navSeq = 0

  async function navigate(path: string): Promise<void> {
    const seq = ++navSeq
    loading.value = true
    error.value = null
    try {
      const result = await file.listDir(path)
      if (seq !== navSeq) return // 迟到旧回包：判活失败整包丢弃
      // currentPath 取 runtime 归一后绝对路径（~ 展开 / 尾斜杠归一），后续导航续传该值
      currentPath.value = result.path
      entries.value = result.entries
      truncated.value = result.truncated
      pathInput.value = result.path
    } catch (e) {
      if (seq !== navSeq) return // 迟到旧回包失败也不落错误条（错误条只反映最新导航）
      // 错误条承载（DB2）：currentPath 保持最后成功目录（selected-path 不回退），重试/返回上级可解
      error.value = readError(e, path)
    } finally {
      if (seq === navSeq) loading.value = false
    }
  }

  /** 路径输入回车：`~`/绝对路径直传；相对输入先按当前目录归一（runtime 拒相对路径） */
  function submitPath(): void {
    const raw = pathInput.value.trim()
    if (raw.length === 0) return
    if (raw.startsWith('~') || raw.startsWith('/')) {
      void navigate(raw)
      return
    }
    void navigate(joinPath(currentPath.value || '/', raw))
  }

  function goUp(): void {
    void navigate(parentOf(currentPath.value))
  }

  function enterEntry(entry: DirListEntry): void {
    if (entry.type !== 'dir') return
    void navigate(joinPath(currentPath.value || '/', entry.name))
  }

  /** 重试当前目录（错误条出口）；错误态下 currentPath 未变（仍是目标目录），直接重导航 */
  function retry(): void {
    const target = error.value?.path || pathInput.value.trim()
    if (target.length > 0) void navigate(target)
  }

  /** 错误条「返回上级」出口：回退到失败目标的父目录（demo errBack 语义，非当前目录的父） */
  function errorUp(): void {
    const failed = error.value?.path
    if (!failed) return
    void navigate(parentOf(failed))
  }

  /** 打开编排：初始导航 + 快捷行数据现拉（拉为主，远程态数据源 = 远程 runtime） */
  function open(): void {
    void navigate(initialPath && initialPath.length > 0 ? initialPath : '~')
    void Promise.allSettled([
      workspace.defaultSessionDir().then((d) => {
        defaultDir.value = d
      }),
      workspace.listRecent().then((rs) => {
        recents.value = rs.slice(0, RECENT_CHIPS_LIMIT)
      }),
    ])
  }

  return {
    hostname,
    currentPath,
    sortedEntries,
    truncated,
    loading,
    error,
    pathInput,
    defaultDir,
    recents,
    crumbs,
    isHidden,
    navigate,
    submitPath,
    goUp,
    enterEntry,
    retry,
    errorUp,
    open,
  }
}
