/**
 * PlanDocsPanel 支撑层（L2 文档 tab 渲染模型 + 正文加载域 composable）。
 *
 * 从 PlanDocsPanel.vue 抽出（复杂度门禁单函数阈值 + <script setup> ≤300 行）：
 * - 纯函数（docItemsOf / docKeyOf / basename）：D4 渲染决策链与条目 key 口径；
 * - usePlanDocsBody：file.read / artifact 快照双源正文加载编排 + 静默失效重读
 *   （realtime-file-refresh E9 / F16）。竞态防护 CommandDocPanel 同款：loadingPath
 *   标记 + 加载序号，异步期间选中项切走则丢弃旧结果（后发者胜）。
 *
 * 状态为组件实例级「当前选中文档」加载态（非 per-session 分区）：切换 session 由
 * 刷新键 watch（absPath + version + 生命周期状态）驱动整体重载，行为与抽出的
 * SFC 原实现逐字等价。
 */
import { ref, type ComputedRef, type Ref } from 'vue'
import * as fileApi from '@taiji/core/transport/api/domains/file'
import { decodeArtifactBase64Text } from '@taiji/core/domain/chat'
import type { PlanStateView } from '@taiji/shared'
import { getDataDir } from '@/lib/ipc'
import { artifactEntryAbsPath } from '@/boot/artifact-renderer-ports'
import { createInflightDedup } from '@taiji/core/foundation/create-inflight-dedup'

/** tab 条目（docItems 归一后的渲染模型；degraded = D4 降级条目） */
export type DocTabItem = {
  fileName: string
  absPath: string
  sourceSkill: string
  version: number
  degraded: boolean
  /** 已发布产物 id（有则读 Artifact 快照：file.readBinary 经产物树绝对路径） */
  artifactId?: string
}
/** 条目稳定 key：已发布产物用 artifactId（重登同路径不变），旧/降级条目回落 absPath */
export function docKeyOf(doc: DocTabItem): string {
  return doc.artifactId ?? doc.absPath
}

/** 路径末段（降级条目 fileName；兼容 / 与 \ 分隔） */
export function basename(p: string): string {
  const last = p.split(/[\\/]/).pop()
  return last !== undefined && last.length > 0 ? last : p
}

/**
 * 渲染决策链（D4 + §3.2 态矩阵）：docs 非空 → 正常条目；docs 空且 !isActive 且有
 * planFilePath → D4 降级单文件（legacy 回看，isActive 门见 PlanDocsPanel 头注释）；其余 → 空数组
 * （pending #1/#2 或空态 #4，由 pending 计算属性分流）。
 */
export function docItemsOf(view: PlanStateView | null): DocTabItem[] {
  if (!view) return []
  const docs = view.docs
  if (docs && docs.length > 0) {
    return docs.map((d) => ({
      fileName: d.fileName,
      absPath: d.absPath,
      sourceSkill: d.sourceSkill,
      version: d.version,
      degraded: false,
      ...(d.artifactId !== undefined ? { artifactId: d.artifactId } : {}),
    }))
  }
  if (!view.isActive && view.planFilePath) {
    return [
      { fileName: basename(view.planFilePath), absPath: view.planFilePath, sourceSkill: '', version: 0, degraded: true },
    ]
  }
  return []
}

/** file.read 回执形状（加载落位函数参数面）。 */
type FileReadResult = Awaited<ReturnType<typeof fileApi.read>>

/**
 * 正文加载域（组件实例级「当前选中文档」加载态 + 编排）。
 *
 * 双源：已发布产物读 Artifact 快照（artifactId → 产物树绝对路径 → file.readBinary 字节 →
 * UTF-8 文本）；其余走 file.read 带 sessionId 走 cwd 守门，失败按 E2 落占位错误态——
 * 不做无 sessionId 白名单降级（.tmp 不在白名单内，二次必失败）。
 */
export function usePlanDocsBody(options: {
  sessionId: () => string | null
  selectedDoc: ComputedRef<DocTabItem | null>
  docItems: ComputedRef<DocTabItem[]>
}): {
  content: Ref<string | null>
  loadFailed: Ref<boolean>
  isLoading: Ref<boolean>
  loadSelected(): Promise<void>
  reloadPlanDoc(key: string): Promise<void>
} {
  const { sessionId, selectedDoc, docItems } = options

  const content = ref<string | null>(null)
  const loadFailed = ref(false)
  /** [RD-2#4] 请求在途标记：切换/修订刷新即清正文进 loading 态（正文区渲染加载行，不残留旧文档） */
  const isLoading = ref(false)
  /** 防竞态标记：异步期间选中项已切走则丢弃本次结果（CommandDocPanel 同款） */
  let loadingPath: string | null = null
  /** 当前文档的 etag 记账（E5）：path 绑定——切文档后旧 etag 不参与新路径的 ifNoneMatch */
  let docEtag: { path: string; etag: string } | null = null
  /** 加载序号（L3 并发检查，useDetailPane.loadTokens 同形态）：切换加载 vs 失效重读后发者胜 */
  let planDocLoadSeq = 0
  /** 失效重读队列（E7：1 跑 + 1 排零 timer，path key，C-data-18） */
  const docReload = createInflightDedup<void>({ trailing: true })

  /** 清正文/错误态与 etag 记账（P2-4：正文清空后旧 etag 不得再参与 ifNoneMatch 短路） */
  function clearDocBody(): void {
    content.value = null
    loadFailed.value = false
    docEtag = null
  }

  /** 已发布产物快照读（artifactId → 产物树绝对路径 → file.readBinary 字节 → UTF-8 文本）。 */
  async function readArtifactDocText(artifactId: string): Promise<string> {
    const sid = sessionId()
    if (sid === null) throw new Error('artifact doc read requires sessionId')
    const dataDir = await getDataDir()
    if (dataDir === undefined) throw new Error('artifact doc read requires dataDir')
    const absPath = artifactEntryAbsPath(dataDir, sid, artifactId)
    const res = await fileApi.readBinary(sid, absPath)
    return decodeArtifactBase64Text(res.base64)
  }

  /** 选择加载失配判定：异步期间已切走（loadingPath 变化或序号推进）→ 丢弃本次结果。 */
  function selectLoadStale(key: string, seq: number): boolean {
    return loadingPath !== key || seq !== planDocLoadSeq
  }

  /** artifact 快照读落位（切换加载：正文替换 + 清错误态 + 退出加载态）。 */
  function applyArtifactBody(text: string): void {
    content.value = text
    loadFailed.value = false
    isLoading.value = false
  }

  /** file.read 落位（notModified 不动正文；etag 记账；退出加载态）。 */
  function applyPathBody(result: FileReadResult, key: string): void {
    if (!result.notModified) {
      content.value = result.content
      loadFailed.value = false
    }
    if (result.etag) docEtag = { path: key, etag: result.etag }
    isLoading.value = false
  }

  async function loadSelected(): Promise<void> {
    const doc = selectedDoc.value
    if (!doc) {
      // 无选中：正文复位 + 序号推进丢弃迟回包
      clearDocBody()
      isLoading.value = false
      loadingPath = null
      planDocLoadSeq += 1
      return
    }
    const key = docKeyOf(doc)
    if (loadingPath === key) return
    loadingPath = key
    // [RD-2#4/P2-4] 切换清正文同清 etag（防 notModified 短路留白）
    clearDocBody()
    isLoading.value = true
    const seq = ++planDocLoadSeq
    try {
      if (doc.artifactId !== undefined) {
        const text = await readArtifactDocText(doc.artifactId)
        if (selectLoadStale(key, seq)) return
        applyArtifactBody(text)
      } else {
        const etag = docEtag?.path === key ? docEtag.etag : undefined
        const result = await fileApi.read(doc.absPath, sessionId() ?? undefined, etag)
        if (selectLoadStale(key, seq)) return
        applyPathBody(result, key)
      }
    } catch {
      // E2：文件不存在 / cwd 守门拒绝 → 占位错误态（条目不清，docs 保留）
      if (selectLoadStale(key, seq)) return
      content.value = null
      loadFailed.value = true
      isLoading.value = false
    } finally {
      if (loadingPath === key) loadingPath = null
    }
  }

  /** 静默重读：notModified → 不动正文（零成本）；全量 → 就地替换不进 loading；失败 → plan-docs-error 失败态。 */
  async function reloadPlanDoc(key: string): Promise<void> {
    await docReload.run(`plan-doc\u0000${key}`, () => reloadPlanDocNow(key))
  }

  /** 重读请求头：本地正文存在且命中文档 etag 才带 ifNoneMatch（正文缺失时带 etag 会因 notModified 留白）。 */
  function reloadEtag(path: string): string | undefined {
    return content.value !== null && docEtag?.path === path ? docEtag.etag : undefined
  }

  /** artifact 快照静默落位（就地替换，不动 loading——静默重读不闪加载态）。 */
  function applySilentArtifactBody(text: string): void {
    content.value = text
    loadFailed.value = false
  }

  /** 静默重读落位（全量回执就地替换正文；notModified 零成本短路不动正文）。 */
  function applySilentReloadBody(result: FileReadResult, key: string): void {
    if (!result.notModified) {
      content.value = result.content
      loadFailed.value = false
    }
    // etag 刷新在 notModified 检查之外：notModified 回执也携带最新 etag（同 useDetailPane.runLoad E5）
    if (result.etag) docEtag = { path: key, etag: result.etag }
  }

  /** 重读执行体（docReload.run 回调抽出命名函数）：失效重读不动 loadingPath（静默路径），
   * 以序号 + 选中项双判据丢弃失配回包。 */
  async function reloadPlanDocNow(key: string): Promise<void> {
    const doc = docItems.value.find((d) => docKeyOf(d) === key) ?? null
    const seq = ++planDocLoadSeq
    const stale = (): boolean => seq !== planDocLoadSeq
    const invalid = (): boolean => selectedDoc.value === null || docKeyOf(selectedDoc.value) !== key || stale()
    try {
      if (doc?.artifactId !== undefined) {
        const text = await readArtifactDocText(doc.artifactId)
        if (invalid()) return
        applySilentArtifactBody(text)
      } else {
        await readFileBranchBody(doc, key, invalid)
      }
    } catch {
      if (invalid()) return
      content.value = null
      loadFailed.value = true
    } finally {
      // [wave2 P1-3] 最新重读接替加载态收敛（初始加载 stale 提前 return 不复位）
      if (seq === planDocLoadSeq) isLoading.value = false
    }
  }

  /** 文件路径分支执行体（artifactId 缺席面）：notModified 回执在本地正文缺失时不采信，
   * 无 etag 全量重读一次（独立函数拆分满足圈复杂度门槛，语义不变）。 */
  async function readFileBranchBody(
    doc: DocTabItem | null,
    key: string,
    invalid: () => boolean,
  ): Promise<void> {
    const path = doc?.absPath ?? key
    let result = await fileApi.read(path, sessionId() ?? undefined, reloadEtag(key))
    if (invalid()) return
    if (result.notModified && content.value === null) {
      // 防御：本地正文缺失时不采信 notModified，无 etag 全量重读一次
      result = await fileApi.read(path, sessionId() ?? undefined, undefined)
      if (invalid()) return
    }
    applySilentReloadBody(result, key)
  }

  return { content, loadFailed, isLoading, loadSelected, reloadPlanDoc }
}
