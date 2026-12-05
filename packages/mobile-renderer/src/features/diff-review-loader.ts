/**
 * diffReview Sheet 数据加载状态机（mobile-v3 P0 枝 3，design G8 /「开关与状态转移」
 * diff 数据态四行；acceptance R1 / R3-1）。
 *
 * 降级链（桌面 useDetailPane 的 git.diff catch 直接落 error 态 + error message；移动侧
 * 保留 preview 降级但诚实标注 git 错因——git-error 成因的 preview 携带 gitError 错因摘要，
 * Sheet 按 reason 单独出文案，不冒称「无差异」）：
 * - unmerged → 直接 file.read 预览（防御性死分支：runtime 把 unmerged 映射为 modified
 *   （A52，file-change-reconciler SIX_TO_FOUR），真机不可达——静态检 + 单测承载）；
 * - git.diff 相对路径调用（git-path.ts relativeToCwd——词法守门无 realpath 归一，macOS
 *   tmpdir symlink 形态绝对路径会误拒 path_not_allowed，R-03）：
 *   binary → binary 态；空 patch（untracked / 非 git 仓库 runtime 不抛）→ file.read
 *   预览（'empty-diff'）；非空 patch → diff 态；
 * - git.diff reject（越界 path_not_allowed / 会话不存在）→ file.read 兜底预览
 *   （'git-error'，canonicalize 守门可命中 symlink 物理形态，R-②-2）；file.read 也
 *   reject → error 态（双 reject 显式错误，不空白面板）。
 *
 * stale 守卫 = 请求序号：文件 A 加载中切到 B（或切会话重开），A 的回包后到一律丢弃——
 * 旧回包不回写新目标的 state（事件顺序契约，非时间推测；零定时器，ADR-0190 红线）。
 * 跨会话残留：loader 按会话各建实例（sheet 侧 sessionId 变化重建），seq 独立互不串扰。
 *
 * 只读承接物：本状态机零写 RPC——git 域仅 getDiff、file 域仅 read（R1 静态核对）。
 * RPC 经注入（单测桩替换；生产装配 = core transport git/file 域，见 DiffReviewSheet）。
 */
import { ref, type Ref } from 'vue'
import { relativeToCwd } from './git-path'

/** diff 行折叠阈值：patch 超该行数先折叠 +「展开全部」（spec §10.10 / AC-28） */
export const DIFF_FOLD_LINES = 400

/** 预览态成因（'unmerged' 为防御性死分支——真机不可达，A52） */
export type PreviewReason = 'empty-diff' | 'unmerged' | 'git-error'

/** 加载状态机（四数据态 + idle/loading；四态互斥——R1 / T2 ⑪） */
export type DiffLoaderState =
  | { kind: 'idle' }
  | { kind: 'loading'; path: string }
  | { kind: 'diff'; patch: string; path: string }
  | { kind: 'preview'; content: string; truncated: boolean; reason: PreviewReason; path: string; gitError?: string }
  | { kind: 'binary'; path: string }
  | { kind: 'error'; message: string; code?: DiffErrorKind; path: string }

/** FileChange.status 子集（loader 只关心是否走 unmerged 直读分支） */
export type LoadStatus = 'added' | 'modified' | 'deleted' | 'unmerged'

/**
 * 错误回执可辨识种类（card-05-3 三段化：组件按此映射 i18n 原因段；无映射透传原文）。
 * 来源两族：FileError.code（runtime 文件域联合字面量，file-error.ts）+ Node errno
 * 异常 code（libuv 直抛，如 EISDIR）。
 */
export type DiffErrorKind = 'is_directory' | 'not_found' | 'permission_denied' | 'out_of_cwd'

export interface DiffReviewLoaderDeps { // oe-exempt:20261205:framework:ports 契约——deps 注入接口，单测桩替换的生产/测试双实现形态（接口先立单实现常态）
  /** git.diff 查询（path = 相对 cwd 形态；注入以便单测桩替换） */
  getDiff(sessionId: string, path: string): Promise<{ patch: string; binary: boolean }>
  /** file.read 读取（path = 相对 cwd 形态，走 cwd 守门） */
  readFile(path: string, sessionId: string): Promise<{ content: string; truncated: boolean }>
  /** session cwd（相对化基准；未知会话返回空串——相对化退化为原样，交由守门 reject） */
  cwdOf(sessionId: string): string
}

export interface DiffReviewLoader { // oe-exempt:20261205:framework:ports 契约——loader 状态机对外出口，sheet 消费 + 单测断言双消费形态
  /** 唯一状态出口（sheet 渲染消费；load 前恒 idle） */
  state: Ref<DiffLoaderState>
  /** 加载指定文件（status 仅供 unmerged 直读分支判定；可重复调用，序号守卫裁决时序） */
  load(filePath: string, status?: LoadStatus): void
}

export function createDiffReviewLoader(deps: DiffReviewLoaderDeps, sessionId: string): DiffReviewLoader {
  const state = ref<DiffLoaderState>({ kind: 'idle' })
  /** 请求序号：load 递增；每次 await 回包先比对——过期即丢弃（stale 守卫） */
  let seq = 0

  function load(filePath: string, status?: LoadStatus): void {
    const current = ++seq
    // 打开即同步落 loading（同帧收敛——「session」用例判据：S1 完成后以 S2 打开，
    // 同一 flush 内 state 已是 loading 且不含 S1 内容）
    state.value = { kind: 'loading', path: filePath }

    void runLoad(current, filePath, status).catch(() => {
      // runLoad 内部已收敛终态；此 catch 只兜状态机自身意外（不允许 unhandled rejection）
      if (seq === current) state.value = { kind: 'error', message: '', path: filePath }
    })
  }

  async function runLoad(current: number, filePath: string, status?: LoadStatus): Promise<void> {
    // unmerged → 直读预览（防御性死分支，A52：真机不可达，单测 + 静态检承载）
    if (status === 'unmerged') {
      await readPreview(current, filePath, 'unmerged')
      return
    }

    const relPath = relativeToCwd(deps.cwdOf(sessionId), filePath)
    let diff: { patch: string; binary: boolean }
    try {
      diff = await deps.getDiff(sessionId, relPath)
    } catch (e) {
      // stale 先检查（card-01-2/08-2）：已切走的过期目标不再发起兜底 file.read——
      // 状态层零脏写同时调用层也不多一次无效 RPC（与成功分支同一序号检查）。
      // git 错因摘要随 preview 一并携带（诚实降级：不冒称「无差异」）；本文件无日志
      // 出口，不打日志只携带（错因呈现归 Sheet）
      if (seq !== current) return
      await readPreview(current, filePath, 'git-error', errorMessageOf(e))
      return
    }
    if (seq !== current) return // stale：目标已切换，丢弃
    if (diff.binary) {
      state.value = { kind: 'binary', path: filePath }
      return
    }
    if (diff.patch === '') {
      await readPreview(current, filePath, 'empty-diff')
      return
    }
    state.value = { kind: 'diff', patch: diff.patch, path: filePath }
  }

  /** 预览读取（empty-diff / unmerged / git-error 三成因共用；reject → error 态）；gitError 仅 git-error 成因携带 */
  async function readPreview(current: number, filePath: string, reason: PreviewReason, gitError?: string): Promise<void> {
    try {
      const read = await deps.readFile(relativeToCwd(deps.cwdOf(sessionId), filePath), sessionId)
      if (seq !== current) return // stale：丢弃
      state.value = { kind: 'preview', content: read.content, truncated: read.truncated, reason, path: filePath, gitError }
    } catch (e) {
      if (seq !== current) return
      state.value = { kind: 'error', message: errorMessageOf(e), code: errorKindOf(e), path: filePath }
    }
  }

  return { state, load }
}

function errorMessageOf(e: unknown): string {
  if (e instanceof Error) return e.message
  return String(e)
}

/**
 * 错误→可辨识种类（card-05-3 三段化：现象段前缀 / 原因段按 code 映射 i18n / 动作段指引）。
 * 优先 FileError.code（联合字面量），其次 Node errno 异常 code（EISDIR 等系统错误均携
 * code 属性）；白名单外返回 undefined——组件透传原始 message，不产假归类。
 */
function errorKindOf(e: unknown): DiffErrorKind | undefined {
  if (!(e instanceof Error)) return undefined
  const code = (e as { code?: unknown }).code
  if (typeof code !== 'string') return undefined
  if (code === 'permission_denied' || code === 'out_of_cwd' || code === 'not_found') return code
  if (code === 'EISDIR') return 'is_directory'
  if (code === 'ENOENT') return 'not_found'
  if (code === 'EACCES' || code === 'EPERM') return 'permission_denied'
  return undefined
}
