/**
 * 链接语义层类型契约（SSOT）。
 *
 * 为什么单独建模链接语义：旧管线把 href 字符串在渲染期与点击期各猜一次（linkify + DOM closest
 * 路由），裸 URL 的 CJK 边界规则与显式 destination 共用同一套判定，导致 `**url**（说明）` 把全角
 * 标点吞进 href、显式 destination 被二次改写。链接语义在分类期一次判定（LinkTarget 判别联合），
 * 渲染与点击只消费语义，不再重解析字符串。
 *
 * 文件存在性是异步事实，不进入 markdown 解析：FileRef 只携带路径与行列后缀，存在性由
 * FileReferenceService 单独缓存——文件列表变化只失效存在性缓存，不触发整篇重解析。
 */

/** 行列区间：由文件路径后缀解析而来（`:24` / `#L24` / `#L24-L30` / `:24:5`） */
export interface LineRange { // oe-exempt:20261221:framework:类型契约先行——文档树/链接语义层节点接口，VNode 渲染与点击路由的唯一消费契约（单实现常态）
  startLine: number
  endLine?: number
  startColumn?: number
  endColumn?: number
}

/** 外部链接协议白名单：白名单外的 scheme 归 UnknownLink，不产出可点击链接 */
export type ExternalProtocol = 'http:' | 'https:' | 'mailto:'

/** 识别来源：显式 markdown destination / 正文裸文本扫描 / 行内代码扫描 */
export type LinkOrigin = 'explicit' | 'bare' | 'inline-code'

export interface ExternalLink { // oe-exempt:20261221:framework:类型契约先行——文档树/链接语义层节点接口，VNode 渲染与点击路由的唯一消费契约（单实现常态）
  kind: 'external'
  /** 作者书写的原始 destination（显式链接不被裸 URL 裁剪规则改写） */
  destination: string
  protocol: ExternalProtocol
  /** http(s) 的 host；mailto 缺省 */
  host?: string
  /** 白名单主机（localhost / 127.0.0.1）：点击走浮层浏览器而非系统浏览器 */
  overlayBrowser: boolean
}

export type FilePathKind = 'relative' | 'absolute' | 'home' | 'windows-absolute'

export interface FileRef { // oe-exempt:20261221:framework:类型契约先行——文档树/链接语义层节点接口，VNode 渲染与点击路由的唯一消费契约（单实现常态）
  kind: 'file'
  /** 归一化路径文本（去引号/尖括号、百分号解码、反斜杠转正斜杠），不含行号后缀 */
  path: string
  /** 作者书写的原始路径文本（去掉行号后缀、未归一化；展示回退用） */
  rawPath: string
  pathKind: FilePathKind
  /** 行号/列号后缀（无则缺省） */
  range?: LineRange
  origin: LinkOrigin
}

export interface ArtifactRef { // oe-exempt:20261221:framework:类型契约先行——文档树/链接语义层节点接口，VNode 渲染与点击路由的唯一消费契约（单实现常态）
  kind: 'artifact'
  /** 产物文件路径载荷（html-preview fence 的路径行；解析基准由消费方决定） */
  path: string
}

export interface AnchorLink { // oe-exempt:20261221:framework:类型契约先行——文档树/链接语义层节点接口，VNode 渲染与点击路由的唯一消费契约（单实现常态）
  kind: 'anchor'
  /** 去掉前导 '#' 的锚点文本 */
  anchor: string
}

export interface UnknownLink { // oe-exempt:20261221:framework:类型契约先行——文档树/链接语义层节点接口，VNode 渲染与点击路由的唯一消费契约（单实现常态）
  kind: 'unknown'
  destination: string
  /** 被拒绝的 scheme（无 scheme 形态缺省） */
  scheme?: string
  /** 拒绝原因（非白名单协议 / 空 destination 等），供测试与排障读取 */
  reason: string
}

/** 链接目标判别联合：一次分类，渲染期与点击期只读它，不再回看 href 字符串 */
export type LinkTarget = ExternalLink | FileRef | ArtifactRef | AnchorLink | UnknownLink

/** 解析基准：markdown 解析与存在性校验共享的只读上下文（唯一事实输入） */
export interface LinkResolutionBase { // oe-exempt:20261221:framework:类型契约先行——文档树/链接语义层节点接口，VNode 渲染与点击路由的唯一消费契约（单实现常态）
  /** 相对路径解析基准目录（绝对路径）：对话流 = session cwd，drawer = 打开文件所在目录 */
  baseDir?: string
  /** 所属 session id（存在性/歧义查询的命名空间；不参与路径解析） */
  sessionId?: string
  /** 已知文件路径白名单（相对 baseDir、正斜杠）：裸路径自动链接门禁；缺省 = 该通道关闭 */
  filePaths?: ReadonlySet<string>
  /** 已知 basename 白名单：裸 basename 自动链接门禁；缺省 = 该通道关闭 */
  localBasenames?: ReadonlySet<string>
}

export type InlineLinkSpanKind = 'url' | 'file-path' | 'basename'

/**
 * 文本 token 扫描命中：只描述位置与候选文本，语义判定归 classifyLinkTarget。
 * 扫描与分类分层的原因是裸 URL 的边界规则（CJK 标点/括号/尾标点）与协议分类正交，
 * 分开后两者可各自用单元测试锁定。
 */
export interface InlineLinkSpan { // oe-exempt:20261221:framework:类型契约先行——文档树/链接语义层节点接口，VNode 渲染与点击路由的唯一消费契约（单实现常态）
  /** 文本内起点（含） */
  start: number
  /** 文本内终点（不含）——尾部裁剪掉的标点不在区间内 */
  end: number
  /** 命中的原文，恒等于 text.slice(start, end) */
  raw: string
  kind: InlineLinkSpanKind
  /** 候选 destination：URL 为裁剪后的 URL 原文；文件路径为去行号后缀前的路径文本 */
  destination: string
  /** 文件路径的行号/列号后缀（kind 为 url 时缺省） */
  range?: LineRange
}

export interface ScanInlineLinksOptions { // oe-exempt:20261221:framework:类型契约先行——文档树/链接语义层节点接口，VNode 渲染与点击路由的唯一消费契约（单实现常态）
  /** 裸路径候选命中门禁（缺失/空集 = 关闭裸路径通道） */
  filePaths?: ReadonlySet<string>
  /** 裸 basename 候选命中门禁（缺失/空集 = 关闭 basename 通道） */
  localBasenames?: ReadonlySet<string>
  /** 是否识别裸 URL（缺省 true） */
  recognizeUrls?: boolean
}

export interface ClassifyLinkContext { // oe-exempt:20261221:framework:类型契约先行——文档树/链接语义层节点接口，VNode 渲染与点击路由的唯一消费契约（单实现常态）
  /** 识别来源（缺省 'explicit'） */
  origin?: LinkOrigin
  /** true = destination 来自 html-preview fence 载荷（产物引用，不走协议/路径白名单） */
  artifact?: boolean
}

export interface ResolvedFileReference { // oe-exempt:20261221:framework:类型契约先行——文档树/链接语义层节点接口，VNode 渲染与点击路由的唯一消费契约（单实现常态）
  path: string
  rawPath: string
  pathKind: FilePathKind
  /** 基准目录已给时的绝对路径（POSIX 语义归一化）；无 baseDir 且非绝对路径时缺省 */
  absolutePath?: string
  range?: LineRange
}

export type FileResolutionStatus = 'unknown' | 'exists' | 'missing' | 'ambiguous' | 'unavailable'

/** 文件存在性解析结果（异步事实；解析产物不回写文档树） */
export interface FileResolutionState { // oe-exempt:20261221:framework:类型契约先行——文档树/链接语义层节点接口，VNode 渲染与点击路由的唯一消费契约（单实现常态）
  status: FileResolutionStatus
  /** 解析后的绝对路径（ambiguous / unavailable 可缺省） */
  absolutePath?: string
  /** 相对 baseDir 的归一化路径（可点击/展示用）；绝对/drive 路径原样缺省 */
  resolvedPath?: string
  /** 歧义候选（status === 'ambiguous' 时的完整路径列表） */
  candidates?: readonly string[]
  /** 不可用原因（无 baseDir / 无服务宿主等） */
  reason?: string
  /** 从 FileRef 携带的行列区间（存在性解析不丢定位） */
  range?: LineRange
}

/** 异步存在性宿主端口：只回答「文件是否在 / basename 有哪些候选」，UI 与渲染管线不直接碰 fs/RPC */
export interface FileReferenceHost { // oe-exempt:20261221:framework:类型契约先行——文档树/链接语义层节点接口，VNode 渲染与点击路由的唯一消费契约（单实现常态）
  exists(absolutePath: string): Promise<boolean>
  candidatesOf(basename: string): Promise<readonly string[]>
}

/** 文件引用异步存在性服务：按绝对路径缓存结果；文件列表变化只失效本缓存 */
export interface FileReferenceService { // oe-exempt:20261221:framework:类型契约先行——文档树/链接语义层节点接口，VNode 渲染与点击路由的唯一消费契约（单实现常态）
  /** 同步读缓存（渲染路径只读缓存，绝不在渲染中发起 I/O）：undefined = 尚未解析 */
  peek(ref: FileRef, base: LinkResolutionBase): FileResolutionState | undefined
  /** 解析单个引用（缓存命中即返回；否则向宿主查询并回填缓存） */
  resolve(ref: FileRef, base: LinkResolutionBase): Promise<FileResolutionState>
  /** 批量解析（同一批链接合并查询，避免逐链接串行往返） */
  resolveMany(
    refs: readonly FileRef[],
    base: LinkResolutionBase,
  ): Promise<readonly FileResolutionState[]>
  /** 文件列表变化时失效存在性缓存（不触碰文档树与解析结果） */
  invalidate(): void
}
