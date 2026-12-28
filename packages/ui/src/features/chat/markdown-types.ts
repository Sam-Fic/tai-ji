import type { MarkdownDocument } from './markdown-doc-types'

/**
 * markdown 渲染协议类型 —— ui 单一源（SSOT）。
 *
 * 渲染纯逻辑（markdown.ts / markdown-incremental.ts，依赖 markdown-it/shiki/katex，
 * 经 `@taiji/ui` 渲染 subpath 导出）产出/消费本文件类型，经 ChatViewDeps.renderMarkdown
 * 注入 ui 的 MarkdownRenderer。桌面壳与移动壳共用同一协议范围。
 *
 * - text 段：渲染后的 HTML 字符串（含代码块/链接等，走 v-html）
 * - mermaid 段：原始 mermaid 源码（走 MermaidRenderer 组件渲染）
 * - html-preview 段（chat-html-support §6.3 D3 / §7「fence 段」行，v16 内联容器）：content 为
 *   被预览 HTML 文件的路径字符串（fence info 首词 = 'html-preview'，单行路径；绝对路径直用、
 *   相对路径按 resourceBaseDir ?? sessionCwdOf(sessionId) 矩阵解析）。容器 DOM 由
 *   HtmlPreviewInline 组件产出，**不进 v-html / DOMPurify 净化通道**——纯路径载荷。
 * - streaming-fence 段（D-5 增量渲染，W22 协议 / W23 消费）：未结束 fence 的流式态
 *   ——content 为 fence 内已到达源码，lang 为语言名，mermaid 标记是否 mermaid fence；
 *   UI 由 MarkdownRenderer 分流：代码 fence → StreamingFenceBlock（已到达源码纯文本实时呈现 +
 *   语言名 + spinner，尾部视窗 MAX_STREAM_LINES 行；机制 1：此前只画 spinner，整块代码在闭合 /
 *   complete 才涌出），html-preview 未结束 fence → spinner 占位（半截路径无可读内容）
 *
 * segId 是 D-5 增量渲染的段稳定键（renderIncremental 首次产出时分配，前缀段跨帧不变），
 * 渲染树 v-for 按 segId 取 key（全量渲染路径不携带，undefined）。
 */
export interface MarkdownSegment {
  type: 'text' | 'mermaid' | 'html-preview' | 'streaming-fence'
  content: string
  /** 段稳定键（D-5 增量渲染）：单调递增、前缀段跨帧不变；全量路径不携带。
   *  例外：streaming-fence 占位段的 segId 每帧重分配（tail 段每帧重建），组件侧对该类型
   *  用固定哨兵 key 跨帧复用 DOM（spinner 不因重建重启），不依赖 segId。 */
  segId?: number
  /** streaming-fence 专属：fence 语言名（info 首词；空 info 归一为 'text'） */
  lang?: string
  /** streaming-fence 专属：是否 mermaid fence */
  mermaid?: boolean
  /** text 段专属：本段对应的文档树子树（markdown-doc-types SSOT）。渲染层（MarkdownRenderer）
   *  优先用它走 renderMarkdownDocTree 的 VNode 路径（结构化点击路由 + 用户 HTML 节点净化），
   *  缺省（旧产物 / 降级路径）回退 content HTML 字符串。mermaid / html-preview /
   *  streaming-fence 段不携带（各自是组件态）。 */
  doc?: MarkdownDocument
}

/**
 * renderMarkdown / renderIncremental 的 env 参数：贯穿 core rule（state.env）+ renderer
 * rule（markdown-it 渲染规则第 4 参），随渲染调用逐帧透传。
 *
 * - filePaths：当前 session 项目里文件的**完整路径**集合（如 {'src/index.ts', 'packages/x.ts'}）。
 *   含/路径识别的白名单——正文里的裸路径（如 src/foo.ts）必须命中此集合才链接化。
 *   数据源：useFileSearch.load 的全量递归 file.search 结果（FileNode[]，每次现拉），扁平化为 FileNode.path Set。
 * - localFiles：当前 session 项目里文件的 **basename** 集合（如 {'design.md', 'README.md'}）。
 *   裸 basename（无 / 前缀，如 design.md）识别的白名单。
 *   数据源：同上，扁平化为 FileNode.name Set。
 *
 * 两者首渲染时可能为空集（fileSearch 未加载）→ 路径降级纯文本，加载完成后响应式重渲染。
 *
 * - resourceBaseDir：本条消息/文档的相对资源解析基准目录（绝对路径；设计 markdown-html-sanitize-render
 *   D4）。无则该消费方不做相对资源解析——img 相对 src 不重写（原样输出）、正文相对链接点击
 *   preventDefault 无动作。来源：对话流 = session cwd（useChatViewDeps 工厂装配）、drawer =
 *   打开文件所在目录（DetailPane 传 dirname）、更新日志不传（undefined）。
 *
 * - copyLabel：代码块复制按钮的 i18n 文案（title 属性）。ui 渲染模块不 import 任何壳层
 *   i18n 单例（ui 无 `@/i18n` 可址），文案由宿主壳在渲染入口注入（ComposerInput 的
 *   t deps token 同族先例）；未注入时按钮省略 title 属性。每次渲染调用求值，locale
 *   切换后下一帧即生效（增量前缀缓存内已 bake 的段随前缀冻结，属既有机制语义）。
 *
 * 渲染管线内部键（Symbol，如 markdown.ts 的 fence 高亮缓存）挂 env 但不属于本公开类型
 * ——管线内部自产自销，不随 markdown-types 镜像/序列化泄漏、不参与增量轴 env 签名。
 */
export interface MarkdownEnv {
  /** 含/路径识别的白名单（FileNode.path 集合，相对 cwd，无前导 /） */
  filePaths?: Set<string>
  /** 裸 basename 识别的白名单（FileNode.name 集合） */
  localFiles?: Set<string>
  /** 相对资源（img src / 正文链接 href）解析基准目录（绝对路径）；无则不做相对资源解析 */
  resourceBaseDir?: string
  /**
   * 图片源同步查询（remote-host-parity E15，img 相对 src 重写 hook 消费）：传入解析后的
   * 绝对路径，返回显示用 URL。远程模式缓存命中 → 客户端缓存副本的 local-file:// URL；
   * 本地模式 → 直通同形态 URL；远程未缓存 → undefined（hook 回退直拼，异步 hydrate
   * 通道补齐——MarkdownRenderer 渲染后经 deps.resolveImageSrc 拉取并就地补 src）。
   * 壳层装配：renderer useChatViewDeps 绑定 core 图片源解析器（per-session 缓存表）。
   */
  imageSrcLookup?: (absPath: string) => string | undefined
  /** 代码块复制按钮 title 文案（宿主壳注入的 i18n 文案，如 zh「复制」/ en「Copy」） */
  copyLabel?: string
}

/** D-5 增量渲染结果（renderIncremental 输出，W22 协议 / W23 消费）。
 *  渲染树 = [...prefixSegments, ...tailSegments]；前缀段引用恒等（缓存命中帧零重渲染），
 *  tail 段每帧重建。 */
export interface IncrementalMarkdownResult {
  prefixSegments: MarkdownSegment[]
  tailSegments: MarkdownSegment[]
  stableBoundary: number
  mode: 'incremental' | 'fallback-full'
  /** 本渲染链曾遭组件卸载取消（cache.shikiCancelled，见 IncrementalMarkdownCache）：
   *  结果内被取消 fence 落纯文本降级，**不是完整渲染产物**——壳侧渲染产物 memo 据此拒写
   *  （写入会把「纯文本降级」污染成缓存命中产物，永久失去高亮）。组件自身消费不受影响
   *  （组件已卸载，结果被 disposed 短路丢弃）；仅跨 mount 复用层须检查本标志。 */
  cancelled?: boolean
}

/** D-5 增量渲染缓存句柄（renderIncremental 创建与原地更新）。
 *  ui 侧只持有/透传（opaque handle）：创建与原地更新都在渲染模块的 renderIncremental 内，
 *  ui 不读写其字段。结构化定义（而非 unknown）保证实现与协议同步。 */
export interface IncrementalMarkdownCache {
  boundary: number
  prefixText: string
  prefixSegments: MarkdownSegment[]
  nextSegId: number
  /** 文件列表白名单镜像（env 回填，不参与缓存失效判定）。[HISTORICAL] filePaths /
   *  localFiles 已退出缓存签名——文件列表变化只失效 FileReferenceService 存在性缓存
   *  （links 层），不触发整篇重解析；链接化产物随前缀缓存冻结（设计裁决：文件白名单不是
   *  解析结果的一部分）。字段保留为回填镜像（既有协议消费方与测试读它核对同步时机）。 */
  envFilePaths?: Set<string>
  envLocalFiles?: Set<string>
  /** 相对资源解析基准目录（设计 D4）：壳侧 env 签名项（值恒等），变化触发全量重建 */
  envResourceBaseDir?: string
  /** 取消组标志：shiki-highlight-client 的 cancelShikiHighlightGroup（组件卸载路径）置位。
   *  置位后本 cache 在途渲染 resolve 出的结果含纯文本降级 fence（取消哨兵 → 高亮留空），
   *  renderIncremental 据此在返回值携带 cancelled:true——跨 mount 渲染产物 memo 拒写。
   *  页面隐藏取消（cancelAllShikiHighlights → settle null → 主线程同步补高亮，产物完整）
   *  不置位本标志——两态取消语义（见 shiki-highlight-client 文件头）在标志上的分野。 */
  shikiCancelled?: boolean
}
