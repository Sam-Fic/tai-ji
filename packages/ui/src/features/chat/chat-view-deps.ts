/**
 * ChatViewDeps —— ui 包 chat 组件消费壳层依赖的唯一契约（w6 chat-ui-and-shell）。
 *
 * ui 包展示组件不直接 import renderer store/composable（反向依赖禁令），
 * 所有跨层依赖（store 数据 / RPC 回调 / DOM 副作用编排 / 重库渲染）经此 inject token 注入。
 * renderer 壳层（MessageStream.vue）provide 真 renderer 实现。
 *
 * 设计依据：clarify Q3 inject token 裁决（避免 Turn→Block→MarkdownRenderer 三层 prop-drilling）。
 *
 * 字段分四类：
 * - 数据获取器（读 store 派生状态）
 * - 操作回调（触发 RPC / store action，含 turn 展开/fork-ask/handoff-ask/撤回/编辑/中止）
 * - 数据加载（纯函数经壳桥接，文件候选加载）
 * - 渲染桥接（重库渲染经壳注入：markdown/mermaid/MD 转换，ui 不带 shiki/mermaid 依赖）
 */
import type { InjectionKey } from 'vue'
import { inject } from 'vue'
import type { Component } from 'vue'
import type { FileNode, Message, Segment, ChangeSetStatus, ToolCall } from '@taiji/shared'
import type { IncrementalMarkdownCache, IncrementalMarkdownResult, MarkdownSegment } from './markdown-types'

/** drawer 打开参数（按 tab 携带不同上下文；键集与 core OpenDrawerOptions 同构——renderer 壳原样转发） */
export interface DrawerOpenOptions {
  /** detail tab：指定文件路径（ChangeSetCard 点击文件行） */
  filePath?: string
  /** doc tab：指定命令名（UserBubble 点击 skill chip） */
  commandName?: string
  /** toolCall tab：过程卡成员行点击的工具调用 id（pi toolCallId；面板按 id 从 chat store 现查） */
  toolCallId?: string
  /** toolCall tab：打开时刻过程卡窗口内的工具步 id 序（面板头行 ‹ › 步进依据） */
  toolCallSiblingIds?: readonly string[]
}

/** 朗读按钮三态（ai-voice-tts 设计 §5.1 状态机数据范围；数据源 = renderer useTtsPlayer
 *  全局单例任务态，D11——同一时刻每窗口只有一条消息在朗读，状态窗口级唯一） */
export type SpeakState = 'idle' | 'loading' | 'playing'

/**
 * ChatView 密度档（remote-use-mobile-v2 §6.2）：desktop = 桌面既有形态（缺省值），
 * mobile = 移动档类名组合（正文 16px/1.62、用户气泡 82% 右下角 6px、思考块收起一行、
 * 工具行 13px、展开输出 220px 内滚）。
 *
 * additive-only 红线：缺省（不传 = desktop）时产出类名与既有桌面渲染逐字一致——
 * 桌面渲染路径零变化，机器证明 = chat-density-desktop-snapshot 快照用例 +
 * E2E-VISUAL-01 像素基线。
 */
export type ChatDensity = 'desktop' | 'mobile'

/**
 * ChatView 依赖端口（shell → ui 展示层注入）。
 */
export interface ChatViewDeps {
  // ── 数据获取器（读 chat/session store 派生状态）──
  /** session 是否活跃（有 pi 子进程，决定 user 气泡可编辑态） */
  isActive: (sessionId: string) => boolean
  /** session 是否正在 handoff 中（TurnSummary handoff 按钮防重复点击） */
  isHandingOff: (sessionId: string) => boolean
  /** 取 session 内某消息的 changeset 状态（Turn.vue ChangeSetCard 状态渲染，messageId 锁定具体消息） */
  getChangeSetStatus: (sessionId: string, messageId: string) => ChangeSetStatus | undefined
  /** turn 是否展开（useTurnExpansion store 派生，TurnMeta chevron / TurnRail 指示消费。
   *  key=turnStableId(turn) 首条消息 id，M5 stable-key——不随消息插删漂移） */
  isExpanded: (turnKey: string) => boolean
  /** session 是否有「正在提交直发」的 pendingSend 瞬时态（chat store 派生视图，UserBubble
   *  submitEdit 双发锁消费——D3：防 send 与 editAndResend 并发覆盖 pendingDirectSends） */
  isPendingSend: (sessionId: string) => boolean
  /**
   * session 是否处于自动重试中（chat store retryStates 派生视图；auto-retry-aggregate
   * 方案 A：过程卡卡头在 retryCount>0 段上的 warn「重试中」胶囊数据源）。optional，同
   * speakStateOf 族：未 provide（测试 mock 壳）时卡头不渲染重试中胶囊，其余不受影响。
   */
  isRetrying?: (sessionId: string) => boolean
  /** 取 session 的相对资源解析基准目录（session cwd，与工厂内 resourceBaseDir env 装配
   *  同源同层查询）。MarkdownRenderer ④路相对链接点击的 props 缺省 fallback——设计
   *  markdown-html-sanitize-render D4 双通道矩阵：props 覆盖优先（drawer 文件目录语义），

   *  props 缺省（对话流/命令文档零模板传 props 的消费方）经此拿 session cwd。
   *  optional，同 speakStateOf：未 provide（测试 mock 壳）时 MarkdownRenderer 可选链容错
   *  （fallback undefined → ④路 preventDefault 无动作），renderer useChatViewDeps 运行时
   *  总 provide 真实实现 */
  sessionCwdOf?: (sessionId: string) => string | undefined
  /**
   * 图片源同步查询（remote-host-parity E15）：解析后的绝对路径 → 显示用 URL。本地模式/
   * 缓存命中 → local-file:// URL；远程未缓存 → undefined（异步 hydrate 补齐）。消费方 =
   * markdown-sanitize env 桥（壳层 renderMarkdown 装配）+ DetailPane 图片分支；未 provide
   * （测试 mock 壳）→ 消费方回退既有直拼行为。
   */
  lookupImageSrc?: (sessionId: string | undefined, absPath: string) => string | undefined
  /**
   * 图片源解析（remote-host-parity E15/F18/F19）：远程路径 → file.readBinary/IfChanged →
   * 客户端 CAS 缓存 → local-file:// URL；本地模式直通。opts.repull = F20 显示失败重拉
   * （哈希短路/全量重读）。解析不可用（无 RPC/帽满/越界）→ undefined，消费方走降级形态。
   * optional，同 lookupImageSrc：未 provide（测试 mock 壳）→ 消费方保持既有行为。
   */
  resolveImageSrc?: (
    sessionId: string,
    absPath: string,
    opts?: { repull?: boolean },
  ) => Promise<string | undefined>
  /**
   * [remote-host-parity E12/F11] 产物的可加载 URL（HtmlPreviewInline 预览态唯一数据面）：
   * 桌面实现 = WS `file.readBinary` 拉产物 → IPC `artifact:cache-put` 原子落盘客户端
   * html-cache → IPC `artifact:loopback-url` 取带票据 loopback URL（本地+远程统一，
   * `local-file://` 已退出 html 预览链）；移动实现 = `artifact.ticket` + 同源 runtime 端点
   * URL。revision 拼进 URL `?r=` 作重导航 cache-buster（刷新语义）。解析失败 reject，
   * Error 携带结构化 reason 属性，容器按原因显可读错误态与重试。
   *  optional，同 sessionCwdOf：未 provide（测试 mock 壳）→ 容器显式不可预览错误态，
   *  不静默挂载空 iframe；renderer useChatViewDeps 运行时总 provide 真实实现。
   */
  artifactUrlOf?: (sessionId: string, absPath: string, revision: number) => Promise<string>
  /** 产物文件源码读取（chat-html-support v16 §6.3「源码态」；remote-host-parity F14/E24
   *  语义更新 = 票据通道读取）：入参 = (sessionId, 绝对路径)，出参 = 文件全文。消费方 =
   *  HtmlPreviewInline 源码态（容器头部切「源码」→ iframe 卸载、内容走 MarkdownRenderer
   *  的 shiki fence 高亮通道）；桌面实现 = WS `file.readBinary` → UTF-8 解码
   *  （`localFile:read` 的 html 消费已退役），移动实现 = 同源端点 fetch。读取失败 reject，
   *  Error 携带结构化 reason 属性（`err.reason` ∈ not_found / is_dir / out_of_scope /
   *  too_large / read_failed / unavailable）——容器按原因显具体文案，未携带（mock /
   *  非契约实现）→ 固定占位文案，均附重试。
   *  optional，同 artifactUrlOf：未 provide（测试 mock 壳）→「源码」按钮隐藏（容器只有
   *  预览态）；renderer useChatViewDeps 运行时总 provide 真实实现。 */
  readArtifact?: (sessionId: string, absPath: string) => Promise<{ content: string }>
  /** 查询某消息的朗读态（ai-voice-tts 设计 §5.1 按钮状态机数据范围，TurnSummary 朗读按钮消费；
   *  三态与 renderer useTtsPlayer 的 SpeakStatus 结构同形——ui 不 import renderer，形状各自声明）。
   *  optional，同 onSpeak：两字段成对 provide/缺席，未 provide 时朗读按钮不渲染 */
  speakStateOf?: (messageId: string) => SpeakState


  // ── 操作回调（触发 RPC / store action）──
  /** 切换 turn 展开/折叠（useTurnExpansion store action。key=turnStableId(turn)） */
  toggleExpand: (turnKey: string) => void
  /** 中止 bash 执行（useChat.abortBash 经壳桥接；按 session 全量取消——bash 取消无消息粒度） */
  abortBash: (sessionId: string) => void
  /** 编辑并重发 user message（useChat.editAndResend，segments 是重建后的 Segment[]） */
  editAndResend: (sessionId: string, messageId: string, segments: Segment[]) => void
  /**
   * [U5 消息撤回 D6] 撤回消息统一入口（session.revokeMessage / delivery.cancel 两段式
   * 收回，原文回草稿）。路由判定（在途 cancel / 已送达树内回退）只在 core useChat 单点
   * （revokeMessage 内按内核派生视图复核分派），UI 透传 targetId 不做路由。
   */
  onRevokeMessage: (sessionId: string, targetId: string) => void
  /** fork 并提问（useTurnActions.forkAsk） */
  onForkAsk: (sessionId: string, message: Message) => void
  /** handoff 并备注（useTurnActions.handoffAsk） */
  onHandoffAsk: (sessionId: string, message: Message) => void
  /** 朗读指定消息（ai-voice-tts 设计 §5.1：TurnSummary 朗读按钮操作回调，壳层装配绑
   *  renderer useTtsPlayer——文本清洗（cleanTextForSpeech）与错误 toast 由播放器内部承担；
   *  非 idle 态点击的取消/停止语义也在装配侧分流（stop 同源复用），ui 只管调用本回调）。
   *  optional，同 sessionCwdOf 族：与 speakStateOf 成对，未 provide（宿主未接语音能力/测试 mock
   *  壳）时朗读按钮不渲染，renderer useChatViewDeps 运行时总 provide 真实实现 */
  onSpeak?: (sessionId: string, message: Message) => void
  /** 打开 drawer tab（useSideDrawer.open 经壳桥接，opts 携带 filePath/commandName） */
  openDrawer: (tab: string, opts?: DrawerOpenOptions) => void
  /**
   * 过程卡单步详情能力（MF-12）：宿主是否提供 toolCall 详情载体（右抽屉「工具调用」tab）。
   *
   * `false` = 宿主没有该载体（移动壳无右抽屉，`openDrawer` 注入为 no-op）→ 过程卡成员行
   * 渲染显式禁用态（禁用光标 + title 提示），点击不再静默无反馈。
   *
   * 为什么是宿主的声明性能力标志而不是运行时检测 openDrawer 是否为 no-op：no-op 与真实现
   * 同为函数，运行时无法区分；能力是宿主对自己提供了什么的事实声明，与注入的实现解耦。
   * optional，缺省 = 有能力：桌面壳与既有测试 mock 壳零改动（桌面渲染路径字节不变）。
   */
  supportsToolDetail?: boolean
  /**
   * 打开浮层浏览器页（display-containers §7.4 URL 注入链）：MarkdownRenderer ⑤路判定
   * http(s) localhost/127.0.0.1 链接命中后调用（其余链接维持系统浏览器）。
   * 壳实现 = core openBrowser(url, sessionId)（浮层单例换内容 + BrowserPane 挂浮层壳）；
   * sessionId = 发起会话（props.sessionId，view 键 + 会话删除级联 + 显示谓词事实源）。
   */
  openBrowser: (url: string, sessionId: string) => void
  /** 点击文件路径（useFileTree.selectFile 经壳桥接） */
  onFileClick: (path: string) => void
  /**
   * [chat-log perf-batch P4] 按需拉取某块正文（思考链点开）。
   *
   * 流式期思考卡只显示 header + 进度 chip（正文不进 DOM）；用户点开时经本回调发
   * `body.subscribe`，runtime 回 from:0 全量体并把该连接的后续 `message.delta_batch`
   * 标记为携带该块 delta。optional：未 provide（测试 mock 壳）时点开只显示本地已有内容
   * （快照 / block_end 权威体），不收流式增量。
   */
  subscribeBody?: (sessionId: string, key: string, contentIndex: number) => void

  // ── 数据加载（纯函数经壳桥接）──
  /** 加载文件候选（MarkdownRenderer 路径识别白名单 + 歧义解析，useFileSearch 经壳桥接） */
  loadFileCandidates: (sessionId: string, basename?: string) => FileNode[] | Promise<FileNode[]>

  // ── 渲染桥接（重库渲染经壳注入，ui 不带 shiki/mermaid 依赖）──
  /** 渲染 markdown 为 segments（renderer 壳 renderMarkdownSegments，含 shiki 高亮 + 路径链接化；
   *  env 携带相对资源基准目录 resourceBaseDir——对话流 = session cwd，设计 markdown-html-sanitize-render D4） */
  renderMarkdown: (source: string, sessionId?: string) => MarkdownSegment[] | Promise<MarkdownSegment[]>
  /**
   * D-5 增量渲染（W22 协议 / W23 消费，renderer 壳 renderIncremental）：前缀段引用恒等缓存 +
   * tail 段每帧重建。cache 是 opaque 句柄——首次传 null 由壳创建（随返回值带回，组件持有后透传），
   * 壳内原地更新；env（filePaths/localFiles 引用恒等 + resourceBaseDir 值恒等，设计 D4 相对资源
   * 基准目录）变化由壳内全量重建处理。
   */
  renderMarkdownIncremental: (
    source: string,
    cache: IncrementalMarkdownCache | null,
    sessionId?: string,
    opts?: { finalizeOpenFence?: boolean },
  ) => Promise<IncrementalMarkdownResult & { cache: IncrementalMarkdownCache }>
  /** 渲染 mermaid 为 SVG（renderer 壳 renderMermaid，依赖 mermaid 库） */
  renderMermaid: (source: string, theme: 'dark' | 'light') => Promise<{ svg: string }>
  /**
   * [tool-detail-rich] 工具展开细节富渲染组件（renderer 提供，ui 只路由不实现）：
   * read → 行号 gutter 代码块（shiki）；write → 懒加载 git diff（新文件回退全增 diff）；
   * edit → details.diff unified patch 直嗂 DiffView。ui 侧仅对 read/write/edit 三类
   * 非失败且有内容的工具路由（ToolRow.vue:294 hasRichDetail），字段缺席（测试 mock 壳 /
   * 未接壳的宿主）→ 回退既有纯文本输出渲染。
   * optional，同 sessionCwdOf 族：缺席即回退，不阻断 ChatView 其余功能。
   */
  toolDetailRenderer?: Component<{ tool: ToolCall; sessionId?: string | null }>
  /**
   * [user-bubble-edit-composer] 用户气泡编辑态的富编辑器组件（renderer 提供，ui 只路由）。
   * 编辑态 = 简化版 composer：ComposerInput（contenteditable，slash chip + @/#/$ 引用 chip +
   * image chip）+ CommandPopover（四符号候选浮层），不渲染 + 按钮 / 底栏左簇 / 右簇。
   * 置于 renderer 的原因：CommandPopover 与 useCommandPopoverTrigger 深耦合 renderer stores
   * （command/session/subagent store、useFileSearch、pickFile IPC），ui 禁反向依赖 renderer。
   * optional，同 toolDetailRenderer：缺席（测试 mock 壳 / 移动壳未接）→ UserBubble 回退
   * 既有纯 Textarea 编辑器（移植债登记处），不阻断 ChatView 其余功能。
   */
  editComposerRenderer?: Component<EditComposerProps>

  /**
   * 密度档（remote-use-mobile-v2 §6.2，ChatView 移动 variant 注入维度）。
   * optional，缺省 desktop：未传时全部 chat 组件走既有桌面类名，渲染路径字节不变
   * （桌面 renderer 壳零改动即保持现状；移动壳 MobileMessageStream provide
   * density:'mobile' 换移动档类名组合）。机器证明 = chat-density-desktop-snapshot
   * 快照用例 + E2E-VISUAL-01 像素基线。
   */
  density?: ChatDensity
}

/**
 * 编辑态富编辑器组件契约（editComposerRenderer 的 props/emits 形状声明）。
 * 组件内部自行 provide ComposerInputDepsKey（与移动壳 Composer.vue 同契约），
 * 挂载即 setSegments(props.segments) 真 chip 还原；提交经 emit('submit', segments)
 * 交还 UserBubble（双发锁 + editAndResend 收尾链在 ui 侧单点）。
 */
export interface EditComposerProps {
  /** 目标会话 id（CommandPopover session 通道 + 图片持久化目录） */
  sessionId: string
  /** 被编辑的 user message id（提交时 editAndResend 的定位锚） */
  messageId: string
  /** 原消息 segments（挂载后整框回填为真 chip，非序列化标记文本） */
  segments: Segment[]
  /** 提交在途（isPendingSend）→ 输入区禁用 + 发送钮禁用（双发锁透传，语义同 Composer isSending） */
  disabled?: boolean
}

/** ChatViewDeps inject token（InjectionKey 保类型安全） */
export const ChatViewDepsKey: InjectionKey<ChatViewDeps> = Symbol('ChatViewDeps')

/**
 * inject ChatViewDeps helper。token 缺失时抛错（防运行时 undefined 调用崩溃）。
 * ui 组件 setup 顶部调 const deps = useChatViewDeps()。
 */
export function useChatViewDeps(): ChatViewDeps {
  const deps = inject(ChatViewDepsKey)
  if (!deps) {
    throw new Error(
      '[ChatViewDeps] inject 缺失：组件必须在 <ChatView>（或 provide ChatViewDepsKey 的容器）内渲染。' +
        'renderer 壳层 MessageStream.vue 应 provide(ChatViewDepsKey, realDeps)。',
    )
  }
  return deps
}

/**
 * inject 密度档 helper（remote-use-mobile-v2 §6.2）。与 useChatViewDeps 的差别 =
 * 容错：token 缺失（叶子组件脱离 ChatView 树的测试宿主）时回退 'desktop' 不抛错——
 * 密度是纯展示维度，缺失即桌面形态，不存在「undefined 调用崩溃」面。
 * 与 deps 同 key（ChatViewDepsKey）：单一 provide 树，移动壳只 provide 一次。
 */
export function useChatDensity(): ChatDensity {
  return inject(ChatViewDepsKey)?.density ?? 'desktop'
}
