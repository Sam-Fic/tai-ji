/**
 * useChatViewDeps —— 壳层 ChatViewDeps 装配器（w6 chat-ui-and-shell T6）。
 *
 * 职责：把 renderer 侧 store/composable/纯函数绑定到 ChatViewDeps inject token 的 ~20 个字段，
 * 供 ui 包 chat 展示组件（Turn/Block/MarkdownRenderer/TurnSummary/UserBubble/...）经
 * useChatViewDeps() inject 消费。ui 展示层不直接 import renderer store（反向依赖禁令），
 * 所有跨层数据/回调经此装配器单点注入。
 *
 * 设计依据：design-review TD3（inject token 装决，避免 Turn→Block→MarkdownRenderer 三层
 * prop-drilling）+ R4（TS interface 编译期保证字段完整 + useChatViewDeps() 抛错兜底）。
 *
 * 对应 plan T6 step 2 的「useChatNew 壳层 ChatViewDeps 装配器」角色（此处用具名 useChatViewDeps，
 * 与 ui 侧 useChatViewDeps() inject helper 语义对称、自文档化）。
 *
 * 字段绑定来源：
 * - chatStore（isActive/isHandingOff/getChangeSetStatus/isPendingSend）→ useChatStore
 * - useChat（abortBash/editAndResend/revokeMessage）→ createUseChat 薄包装
 * - useTurnExpansion（isExpanded/toggle）→ turn-expansion store per-session 分区
 *   （collapse 写口已随 [chat-flow-consistency C3] 会话结束 collapse 接线退役从包装层删除，装配链无消费）
 * - triggerEnterForkMode/triggerEnterHandoffMode → forkAsk/handoffAsk 回调
 * - useSideDrawer（open）→ openDrawer
 * - useFileTreeStore（selectFile）→ onFileClick
 * - useFileSearch（load）+ collectFilePaths/collectBasenames → loadFileCandidates + renderMarkdown env；
 *   虚拟 id（subagent:/agentcall:/btw:）先经 shared resolveVirtualSessionId 解析到真实 session id
 *   再发起 file.search（runtime 只登记真实 pi session，vid 直传必 session_not_found——fileSearch vid 修复）
 * - renderMarkdownSegments（@taiji/ui/features/chat/markdown，D10 渲染链下沉，含 shiki 高亮 +
 *   路径链接化 + copyLabel 文案注入）→ renderMarkdown
 * - renderMermaid（@taiji/ui/features/chat/mermaid）→ renderMermaid
 */
import { computed, onScopeDispose, ref, watch, type ComputedRef, type Ref } from 'vue'
import { useI18n } from 'vue-i18n'
import type { FileNode, Message, Segment } from '@taiji/shared'
import { normalizeContent } from '@taiji/shared'
import type { ChatViewDeps } from '@taiji/ui'
import { useChatStore } from '@/stores/chat'
import { useSessionStore } from '@/stores/session'
import { useChat } from '@/composables/features/chat/useChat'
import { useTtsPlayer } from '@/composables/features/chat/useTtsPlayer'
import { useTtsSpeechEnabled } from '@/components/settings/tts/use-tts-enabled'
import { useTurnExpansion } from '@/composables/panel/useTurnExpansion'
import { useSideDrawer, type RightDrawerTab } from '@/composables/features/drawer/useSideDrawer'
import { openBrowser } from '@taiji/core/domain/overlay'
import * as events from '@taiji/core/transport/api'
import { useFileTreeStore } from '@/stores/fileTree'
import { resolveVirtualSessionId } from '@taiji/shared'
import { useFileSearch } from '@/composables/features/search/useFileSearch'
import { useToast } from '@/composables/useToast'
import { triggerEnterForkMode } from '@/composables/panel/useForkModeChannel'
import ToolDetailRenderer from '@/components/panel/detail-renderers/ToolDetailRenderer.vue'
// [user-bubble-edit-composer] 用户气泡编辑态富编辑器（简化版 composer：ComposerInput +
// CommandPopover，无 +/左簇/右簇）——ui UserBubble 经 ChatViewDeps.editComposerRenderer 路由
import UserBubbleEditComposer from '@/components/panel/message-stream/UserBubbleEditComposer.vue'
import { triggerEnterHandoffMode } from '@/composables/panel/useHandoffModeChannel'
import { renderMarkdownSegments } from '@taiji/ui/features/chat/markdown'
import type { IncrementalMarkdownResult, MarkdownSegment } from '@taiji/ui'
import {
  createIncrementalRenderCache,
  renderIncremental,
} from '@taiji/ui/features/chat/markdown-incremental'
import { renderMermaid } from '@taiji/ui/features/chat/mermaid'
import { collectBasenames, collectFilePaths } from '@/lib/file-basename'
import {
  lookupImageSrc as coreLookupImageSrc,
  readArtifactSource,
  resolveArtifactPreviewUrl,
  resolveImageSrc as coreResolveImageSrc,
  type ArtifactPreviewFailureReason,
} from '@taiji/core/domain/chat'

/** Set 内容等价（大小 + 逐成员），白名单去重赋值的判等基础 */
function setsEqual(a: Set<string>, b: Set<string>): boolean {
  if (a.size !== b.size) return false
  for (const v of a) if (!b.has(v)) return false
  return true
}

/** 渲染产物 memo 条目 = IncrementalMarkdownResult 的可缓存子集（cache 句柄不缓存——
 *  命中时返回新建空柄；cancelled 结果不落此表，见 useChatViewDeps memo 段注释） */
interface MarkdownRenderMemoEntry {
  prefixSegments: MarkdownSegment[]
  tailSegments: MarkdownSegment[]
  stableBoundary: number
  mode: IncrementalMarkdownResult['mode']
}

/**
 * 装配 ChatViewDeps。
 *
 * @param sessionId 当前 panel 绑定的 session（Ref，驱动 turn-expansion 分区 + 文件白名单刷新）
 * @param override 基准目录覆盖（设计 markdown-html-sanitize-render D4 双通道矩阵）：传入
 *   `resourceBaseDir` 时 env 通道（sanitize hook img 相对 src 重写）改用该值而非 session
 *   cwd——drawer DetailPane 调用点传「打开文件所在目录」computed，使 env 与 MarkdownRenderer
 *   props 通道（④路点击）同值；主 provide（MessageStream/ChatView）与 CommandDocPanel 不传，
 *   env 保持 session cwd。
 */
export function useChatViewDeps(
  sessionId: Ref<string>,
  override?: {
    resourceBaseDir?: ComputedRef<string | undefined>
    /** 虚拟 id 归属真实 session（agentcall 两段式 vid 无 mainSid 命名空间，挂载链显式传入——
     *  MessageStream mainSessionId prop 一跳；subagent:/btw: vid 自带归属，不消费本字段）。
     *  缺失时 agentcall vid 无 cwd 数据源 → 白名单空集 + 不发起必失败的 file.search。 */
    mainSessionId?: ComputedRef<string | undefined>
  },
): ChatViewDeps {
  const { t } = useI18n()
  const { error: toastError } = useToast()
  const chat = useChatStore()
  const sessionStore = useSessionStore()
  const { abortBash, editAndResend, revokeMessage, subscribeBody } = useChat()
  const tts = useTtsPlayer()
  const { enabled: ttsSpeechEnabled } = useTtsSpeechEnabled()
  const turnExpansion = useTurnExpansion(sessionId)
  const drawer = useSideDrawer()
  const fileTreeStore = useFileTreeStore()
  const { load: loadFileCandidates } = useFileSearch()

  /** vid → 真实 session id（shared resolveVirtualSessionId，跨层 SSOT）：file.search 与
   *  cwd 查询只认真实 pi session，vid 直传必 session_not_found。ownerSid 是挂载链显式
   *  传入的归属 session（agentcall 专属；读 .value 保持响应式，owner 切换后解析跟随）。 */
  const ownerSid = override?.mainSessionId
  const realSidOf = (sid: string): string | undefined => resolveVirtualSessionId(sid, ownerSid?.value)

  /** 当前 session 的本地文件白名单（filePaths 含 / 路径 + localFiles 裸 basename）。
   *  对齐旧 MarkdownRenderer 的 refreshLocalFiles：sessionId 变化重新 load（无缓存，
   *  缓存治理 U1 1-3 退役——每次现拉 file.search），fire-and-forget RPC 完成后赋值触发重渲染；
   *  另有 agent turn settled 刷新（下方订阅，覆盖 turn 内新建文件）。renderMarkdown 消费
   *  这两个 Set 作 markdown 路径/basename 链接化白名单。 */
  const filePaths = ref<Set<string>>(new Set())
  const localFiles = ref<Set<string>>(new Set())
  async function refreshLocalFiles(sid: string | null): Promise<void> {
    if (!sid) {
      filePaths.value = new Set()
      localFiles.value = new Set()
      return
    }
    const realSid = realSidOf(sid)
    if (!realSid) {
      // 虚拟 id 无归属 session（agentcall 挂载链未传 mainSessionId 等未知形态）→ 无 cwd
      // 数据源，白名单空集（该视图 markdown 路径降级纯文本）。不发必失败的 file.search
      // （修复前每次挂载打一发 session_not_found 的 fileSearch warn——fileSearch vid 修复）。
      filePaths.value = new Set()
      localFiles.value = new Set()
      return
    }
    try {
      const nodes = await loadFileCandidates(realSid)
      // 代际检查（ADR-0049 updateFor(capturedSid) 同源思路）：await 期间 sessionId 可能已切到
      // 新 session——迟到的 file.search 结果属旧 session，写入会跨 session 串台（新 session 的
      // markdown 路径按旧文件集判定链接化）。不等则整体丢弃，由新 session 自己的加载负责落位。
      if (sid !== sessionId.value) return
      const nextPaths = collectFilePaths(nodes)
      const nextBasenames = collectBasenames(nodes)
      // 内容等价 → 不赋值：保持 Set 引用稳定（env 签名不变 → 增量渲染缓存不失效、已完成
      // 消息不重渲染）。turn-settle 每 turn 触发一次刷新，绝大多数 turn 文件集未变。
      if (setsEqual(filePaths.value, nextPaths) && setsEqual(localFiles.value, nextBasenames)) return
      filePaths.value = nextPaths
      localFiles.value = nextBasenames
    } catch (e) {
      // 降级：load 失败时白名单为空集，markdown 路径降级纯文本（与无 env 一致，无回归）。
      // 同样受代际检查约束：旧 session 的失败结果不得清空新 session 已加载的白名单。
      if (sid !== sessionId.value) return
      // [RD-1#8] 降级本身正确，但须留痕：否则「路径链接化能力消失」零日志零标记，
      // 排障时无法区分「session 无文件」与「file.search 失败」。
      console.warn(`[useChatViewDeps] file whitelist load failed for session ${sid}; markdown 路径链接化降级为纯文本:`, e)
      filePaths.value = new Set()
      localFiles.value = new Set()
    }
  }
  watch(sessionId, (sid) => { void refreshLocalFiles(sid) }, { immediate: true })

  /** agent turn settled → 白名单刷新（complete / error 收尾帧均触发；abort 经 complete{stopReason:'aborted'}）。
   *  动机（2026-10-03 display-containers 交付复盘缺陷）：白名单快照在会话视图挂载时拉取（上方
   *  watch 只随 sessionId 变化重新拉取），turn 内 agent 新建/删除的文件不进白名单 → 该 turn 回复里
   *  反引号引用的新落盘文件路径不链接化（纯文本死链）。turn 收尾帧是天然刷新锚点：此时本 turn
   *  的全部写盘已完成。内容等价检查保证无文件变化的 turn 零赋值零重渲染，常态成本 = 一次
   *  file.search RPC。
   *  订阅生命周期：裸 events.on（useSessionEvents 有 getCurrentInstance 检查，本装配器存在
   *  effectScope 直调形态不满足）+ watch(sessionId) 重订 + onScopeDispose 退订；切 sid 边界的
   *  迟到帧由 refreshLocalFiles 内代际检查兜底。 */
  let unsubTurnSettle: (() => void) | null = null
  watch(sessionId, (sid) => {
    unsubTurnSettle?.()
    unsubTurnSettle = null
    if (!sid) return
    unsubTurnSettle = events.on(sid, (msg) => {
      if (msg.type === 'message.complete' || msg.type === 'message.error') {
        void refreshLocalFiles(sid)
      }
    })
  }, { immediate: true })
  onScopeDispose(() => {
    unsubTurnSettle?.()
    unsubTurnSettle = null
  })

  /** 按 id 查 session cwd（sessionStore.list 线性查，与 useDetailPane.sessionCwd 同源同层）。
   *  虚拟 id 先解析到归属真实 session 再查（sessionCwdOf 的 deps 消费方传的是 vid——
   *  MarkdownRenderer ④路点击解析拿 cwd）。resourceBaseDir env 装配与 deps.sessionCwdOf
   *  （ui MarkdownRenderer ④路 props 缺省 fallback，设计 D4 双通道）共用此单一实现，
   *  避免双份查询逻辑漂移。 */
  function sessionCwdOf(sid: string): string | undefined {
    if (!sid) return undefined
    const real = realSidOf(sid)
    if (!real) return undefined
    return sessionStore.list.find((s) => s.id === real)?.cwd ?? undefined
  }

  /** 当前 session 的相对资源解析基准目录（resourceBaseDir，设计 markdown-html-sanitize-render
   *  D4）：默认 session cwd；调用点传 override 时直接沿用调用方的 computed（自带响应式，值 =
   *  打开文件所在目录），不再包一层 computed。无 session / 查不到 → undefined（该消息不做
   *  相对资源解析）。cwd 变化经 env 签名触发增量全量重建。 */
  const resourceBaseDir = override?.resourceBaseDir
    ?? computed<string | undefined>(() => sessionCwdOf(sessionId.value))

  // ── markdown 渲染产物 memo（打开大 session 抖动修复的渲染产物层）─────────────
  //
  // 问题（chat-stream-flicker 诊断，2026-12-06）：虚拟滚动 item 反复 mount/unmount 时，
  // 渲染缓存随组件卸载死亡 → 每次 remount 全量重渲染 + 重新高亮，且首帧 DOM 恒为空
  // （segments 异步产出）→「高度 ≈0 → 渲染完暴涨」跳变每轮重现 → virtua spacer 反复
  // 重写 → 视口窗口跨越新 item → 又一批 mount → 环不收敛（巨型会话 item 真实高度与估算
  // 差 1-2 个数量级，环肉眼可见：对话流持续抖动闪烁 + RO loop x491/60s + shiki job 风暴）。
  //
  // 架构修复：渲染产物提升为渲染服务的派生缓存（与 env 同生命周期、同地失效）——
  // 组件 mount 从「重算」变为「同步取现成产物」（命中路径同步 resolved Promise，
  // 微任务级填充 DOM，mount 绘制帧内完成，空态帧结构性消除）。与 renderer 既有
  // TurnRenderCache（turn 派生 per-session 分区复用）同范式：重计算产物不随视口挂载湮灭。
  //
  // 读写门（单一判据 = finalize）：仅 opts.finalizeOpenFence === true 的渲染帧查/写 memo
  // （streaming 帧内容未定形，产物不可复用；finalize 判定与 ui useMarkdownStreaming 的
  // props.streaming !== true 同源）。写入拒绝 cancelled 结果（组件卸载取消的产物含纯文本
  // 降级 fence，写入即永久污染缓存——标志链路见 IncrementalMarkdownCache.shikiCancelled）。
  //
  // 键 = sid | source 全量 | resourceBaseDir | copyLabel：全量 content 作键无哈希碰撞
  // （碰撞 = 渲染错内容，不可接受）；resourceBaseDir/copyLabel 入键使这两个 env 维度
  // 自动失效（值变 → 键变 → miss 重渲染）；filePaths/localFiles 是引用型 Set（链接化
  // 判据，无值可比）→ 引用变化清全 memo（下方 watch）。sid 入键隔离跨 session 同文。
  //
  // 生命周期：装配器实例级（函数作用域）——随 effectScope 释放（组件卸载即弃），内存面
  // 封闭在单个对话流宿主内；条数上限 LRU 兜底长会话常驻浏览的累积。
  const renderMemo = new Map<string, MarkdownRenderMemoEntry>()
  /** 条数上限：覆盖「一次会话浏览往返」的消息量级；单装配器实例生命周期内累积封顶 */
  const RENDER_MEMO_MAX_ENTRIES = 64

  watch(sessionId, () => {
    // 切 session：旧 session 条目按键隔离本不会命中，清空只为即时释放内存（长会话巨型段）
    renderMemo.clear()
  })
  watch([filePaths, localFiles], () => {
    // 白名单引用变化（refreshLocalFiles 的 setsEqual 检查通过后赋新引用）：链接化判据
    // 变化 ⟹ 旧产物段的路径链接可能过时，全清（重建成本 = 下次渲染各一次，白名单变化
    // 低频：session 切换 / turn 收尾且文件集实际变化）
    renderMemo.clear()
  })

  return {
    // ── 数据获取器（读 chatStore 派生状态）──
    isActive: (sid: string): boolean => chat.isActive(sid),
    isHandingOff: (sid: string): boolean => chat.isHandingOff(sid),
    getChangeSetStatus: (sid: string, messageId: string) => chat.getChangeSetStatus(sid, messageId),
    isExpanded: (turnKey: string): boolean => turnExpansion.isExpanded(turnKey),
    // [D3] pendingSend 派生视图桥接：UserBubble submitEdit 双发锁（「正在提交」最贴近的既有信号
    // ——send/editAndResend 提交前置位、message_start 清；语义窄于 isActive）
    isPendingSend: (sid: string): boolean => chat.isPendingSend(sid),
    // D4 双通道：ui MarkdownRenderer ④路相对链接点击的 props 缺省 fallback（与上方
    // resourceBaseDir env 装配共用 sessionCwdOf 单一实现；override 存在时 env 与 deps
    // 字段取值不同是有意的——override 只覆盖 env 通道，deps 恒按 id 查 session cwd）
    sessionCwdOf,
    /** 产物可加载 URL（remote-host-parity E12/F11）：HtmlPreviewInline 预览态唯一数据面。
     *  本地+远程统一链路 = core resolveArtifactPreviewUrl 单点（WS readBinary 拉产物 →
     *  artifact:cache-put 原子落盘 html-cache → artifact:loopback-url 取带票据 loopback
     *  URL；白名单制已退役，准入 = 票据 + 会话树归属）。electronAPI 消费收敛在 lib/ipc
     *  （唯一适配点）；无 IPC（web/mock）→ core 回 unavailable，本装配转 reject（容器显
     *  示不可预览错误态，不静默挂载空 iframe）。 */
    artifactUrlOf: async (sid: string, absPath: string, revision: number) => {
      const realSid = realSidOf(sid)
      if (realSid === undefined) {
        // vid 门未解析出真实会话（装配层直调防线）：归属通道不可用
        throw Object.assign(new Error('artifactUrlOf failed: invalid_session'), { reason: 'invalid_session' })
      }
      const result = await resolveArtifactPreviewUrl(realSid, absPath, revision)
      if (!result.ok) {
        throw Object.assign(new Error(`artifactUrlOf failed: ${result.reason}`), { reason: result.reason satisfies ArtifactPreviewFailureReason })
      }
      return result.url
    },
    /** 产物源码读取（chat-html-support v16 §6.3「源码态」；remote-host-parity F14/E24
     *  语义更新 = 票据通道）：HtmlPreviewInline 切「源码」后经 core readArtifactSource
     *  读产物文件全文（WS file.readBinary → UTF-8 解码；localFile:read 的 html 消费已退
     *  役——DetailPane 等非 html 消费保留既有通道）。core 的结构化失败原因（not_found /
     *  is_dir / out_of_scope / too_large / read_failed / unavailable）以 err.reason 结构化
     *  属性附于 reject 的 Error（message 保留供 console 诊断）——容器按原因显具体文案；
     *  无 IPC（web/mock）同样 reject（容器 fallback 固定占位文案）。 */
    readArtifact: async (sid: string, absPath: string) => {
      const realSid = realSidOf(sid)
      if (realSid === undefined) {
        throw Object.assign(new Error('readArtifact failed: invalid_session'), { reason: 'invalid_session' })
      }
      return readArtifactSource(realSid, absPath)
    },

    // [remote-host-parity E15] 图片源解析器接线：per-session 分区在 core 单点（ADR-0049 同
    // 族 Map 分区），本装配器只做 vid 归一 + 转发。lookupImageSrc 供 markdown env 桥
    // （sanitize 同步 hook）与 DetailPane 同步查询；resolveImageSrc 供 MarkdownRenderer
    // 异步 hydrate 与组件重拉（F20）。
    lookupImageSrc: (sid: string | undefined, absPath: string): string | undefined =>
      coreLookupImageSrc(sid === undefined ? undefined : realSidOf(sid), absPath),
    resolveImageSrc: async (sid: string, absPath: string, opts?: { repull?: boolean }) =>
      coreResolveImageSrc(realSidOf(sid), absPath, opts),

    // ── 操作回调 ──
    toggleExpand: (turnKey: string): void => turnExpansion.toggle(turnKey),
    abortBash: (sid: string): void => {
      // core abortBash 仅按 session 取消（api-port 单参），不区分消息
      void abortBash(sid)
    },
    editAndResend: (sid: string, messageId: string, segments: Segment[]): void => {
      void editAndResend(sid, messageId, segments)
    },
    // [U5 消息撤回 D6] 撤回统一单入口：UserBubble 透传 targetId，在途 cancel / 已送达
    // 树内回退的路由判定只在 core useChat.revokeMessage 单点（内核派生视图复核分派）。
    onRevokeMessage: (sid: string, targetId: string): void => {
      void revokeMessage(sid, targetId)
    },
    /** fork 提问：进 composer fork 模式（发 signal，由 Composer 监听完成 fork+发送） */
    onForkAsk: (sid: string, msg: Message): void => {
      if (!msg) return
      triggerEnterForkMode(sid, msg.id)
    },
    /** handoff 备注：进 composer handoff 模式（发 signal） */
    onHandoffAsk: (sid: string, msg: Message): void => {
      if (!msg) return
      triggerEnterHandoffMode(sid)
    },
    /** 朗读（ai-voice-tts §5.1）：点击动作分流收敛在装配侧——idle = 朗读（清洗由
     *  useTtsPlayer 内部承担，文本源 = 消息正文 normalizeContent）；loading/playing =
     *  取消/停止（stop 与「点击停止」同源复用，§5.1 状态机非 idle 态点击语义）。
     *  ui 包不 import renderer（反向依赖禁令），状态机数据范围经 speakStateOf 派生视图。
     *  朗读总开关（§5.2 通用配置）只在 idle 分支拦截：关闭时 toast「语音服务未配置」
     *  不发 RPC；非 idle 态点击 = 停止，不受开关约束（关掉开关也应能停掉在播的声音）。 */
    onSpeak: (sid: string, msg: Message): void => {
      if (!msg) return
      if (tts.speakStateOf(msg.id) === 'idle') {
        if (!ttsSpeechEnabled.value) {
          toastError(t('panel.message.speakNotConfigured'))
          return
        }
        tts.speak(sid, msg.id, normalizeContent(msg.content))
      } else {
        tts.stop()
      }
    },
    /** 朗读态查询：useTtsPlayer 全局单例（D11）按 messageId 派生，三态直通 */
    speakStateOf: (messageId: string) => tts.speakStateOf(messageId),
    openDrawer: (tab, opts?): void => {
      drawer.open(tab as RightDrawerTab, opts)
    },
    // [display-containers §7.4 URL 注入链] localhost 链接 → 浮层浏览器（core openBrowser：
    // 单例换内容 + BrowserPane 挂浮层壳）；发起会话 = 调用方（MarkdownRenderer）透传的 sessionId
    openBrowser: (url: string, sessionId: string): void => {
      openBrowser(url, sessionId)
    },
    onFileClick: (path: string): void => {
      // per-session：选中态落位 + 同步注入 detail tab（W3 注入语义；目标会话 = 本 deps 绑定会话）
      fileTreeStore.selectFile(sessionId.value, path)
    },
    // [chat-log perf-batch P4] 思考链按需拉正文：点开思考卡时经 useChat.subscribeBody 发
    // body.subscribe（runtime 回 from:0 全量体 + 把该连接的后续 delta_batch 标记为携带该块
    // delta），reply 的正文由 core 写进投影（applyBodySnapshot）。
    subscribeBody: (sid: string, key: string, contentIndex: number): void => {
      void subscribeBody(sid, key, contentIndex)
    },

    // ── 数据加载 ──
    loadFileCandidates: (sid: string): Promise<FileNode[]> => loadFileCandidates(sid),

    // ── 渲染桥接 ──
    /** 渲染 markdown 为 segments（含 shiki 高亮 + 路径/basename 链接化 + img 相对 src 重写，
     *  白名单与 resourceBaseDir 由上方 computed/watch 维护）。
     *  copyLabel 注入：ui 渲染模块不依赖壳 i18n 单例（D10 i18n 解耦），复制按钮 title 文案
     *  每次调用求值传入（locale 切换下一帧生效；迁移前由渲染模块 bake 的 t('composable.copyLabel')
     *  逐字等价——文案等价由 ui markdown.test.ts C1/C2 断言检查）。 */
    renderMarkdown: (source: string, sid?: string) => {
      void sid // sid 仅作 sessionId 派生提示，实际白名单/基准目录由 watch(sessionId) 统一刷新（单 session 壳）
      return renderMarkdownSegments(source, {
        filePaths: filePaths.value,
        localFiles: localFiles.value,
        resourceBaseDir: resourceBaseDir.value,
        copyLabel: t('composable.copyLabel'),
        // [remote-host-parity E15] 图片源同步查询桥（markdown-sanitize img 重写 hook 消费）：
        // 绑定本装配器 session（vid 归一后查 core 缓存表）；env 函数引用每次重建（env 是
        // 每次调用新建对象，无引用稳定性约束——增量签名只比较 filePaths/localFiles 引用与
        // resourceBaseDir/copyLabel 值，函数字段不参与签名）
        imageSrcLookup: (absPath: string) => coreLookupImageSrc(realSidOf(sessionId.value), absPath),
      })
    },
    /** D-5 增量渲染（W22 协议 / W23 消费）：前缀段引用恒等缓存 + tail 段每帧重建 + streaming-fence
     *  占位。cache 为 opaque 句柄（ui 组件 per-instance 持有）：首次 null 由本桥接创建，随返回值
     *  带回；env（filePaths/localFiles/resourceBaseDir）引用/值变化由 renderIncremental 内部
     *  全量重建处理。
     *  产物 memo：finalize 帧命中直接返回缓存产物（同步 resolved Promise——微任务级填充，
     *  mount 绘制帧内完成，空态帧结构性消除）；缺失渲染后写入（cancelled 拒写，见上方
     *  memo 段注释）。 */
    renderMarkdownIncremental: async (source, cache, sid, opts) => {
      const finalize = opts?.finalizeOpenFence === true
      const memoKey = finalize
        ? `${sid ?? ''}\u0000${source}\u0000${resourceBaseDir.value ?? ''}\u0000${t('composable.copyLabel')}`
        : null
      if (memoKey !== null) {
        const hit = renderMemo.get(memoKey)
        if (hit) {
          // LRU touch：delete+set 移到迭代序尾部
          renderMemo.delete(memoKey)
          renderMemo.set(memoKey, hit)
          // cache 句柄返回调用方传入值（保持 ui 侧 incrementalCache 引用连续）；未传则新建
          // 空白柄（命中路径无在途渲染，取消组 no-op）
          return { ...hit, cache: cache ?? createIncrementalRenderCache() }
        }
      }
      const c = cache ?? createIncrementalRenderCache()
      const result = await renderIncremental(
        source,
        c,
        {
          filePaths: filePaths.value,
          localFiles: localFiles.value,
          resourceBaseDir: resourceBaseDir.value,
          copyLabel: t('composable.copyLabel'),
          // [remote-host-parity E15] 与全量路径同款图片源同步查询桥（增量轴 env 同构）
          imageSrcLookup: (absPath: string) => coreLookupImageSrc(realSidOf(sessionId.value), absPath),
        },
        opts,
      )
      if (memoKey !== null && !result.cancelled) {
        renderMemo.set(memoKey, {
          prefixSegments: result.prefixSegments,
          tailSegments: result.tailSegments,
          stableBoundary: result.stableBoundary,
          mode: result.mode,
        })
        while (renderMemo.size > RENDER_MEMO_MAX_ENTRIES) {
          const oldest = renderMemo.keys().next().value
          if (oldest === undefined) break
          renderMemo.delete(oldest)
        }
      }
      return { ...result, cache: c }
    },
    renderMermaid: (source: string, theme: 'dark' | 'light') => renderMermaid(source, theme),

    // [tool-detail-rich] 工具展开细节富渲染（read 代码块 / write git diff / edit patch）：
    // renderer 实现（复用 DiffView/parseDiff/extToLang/gitApi），ui 只路由；optional 字段，
    // 测试 mock 壳不提供时 Block 回退纯文本输出。
    toolDetailRenderer: ToolDetailRenderer,
    // [user-bubble-edit-composer] 用户气泡编辑态 = 简化版 composer（富编辑器）。optional 字段：
    // 移动壳/测试 mock 壳不 provide 时 UserBubble 回退纯 Textarea 编辑器（存量行为）。
    editComposerRenderer: UserBubbleEditComposer,
  }
}
