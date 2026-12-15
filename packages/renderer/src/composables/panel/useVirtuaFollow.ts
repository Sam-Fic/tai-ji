/**
 * useVirtuaFollow —— virtua-based message-stream follow 状态机（R2 effects 层）。
 *
 * 设计起源：follow 状态机迁移自早期 useChatScroll（手写 DOM scrollTop 方案），后收敛为单一
 * virtua 路径（cw wave w4 删除手写方案）；本版按 chat-pin-bottom-fix 设计 v7 重构坐标原语与
 * 脱离语义（D1/D2/D7，实施计划 U1）。
 *
 * v7 为何把触发从「信号 watch 枚举」换成结果导向的 RO 兜底网（根因 R1，触发编排实装见
 * useMessageStreamFollowTriggers）：信号枚举 + 单次滚动对「滚动目标算完之后发生的高度变化」
 * 结构性零补偿——同帧次序是 rAF 回调 → style/layout → RO 投递，scrollToIndex 拿到的恒是
 * 上一帧的实测高度缓存，流式结束后的最后一段增长（fence finalize / shiki 高亮 / 图片加载）
 * 之后没有任何触发源，最新消息恒差 1-2 行被裁在视口外。virtua 0.50.0 自身不兜底：其 jump
 * 补偿只对视口顶锚 item（防下拉跳动语义），对底部末项长高零补偿、无 bottom-sticky。补 N 个
 * watch 无解（永远有第 N+1 个盲区），故任何底部高度/视口变化统一进 follow 原语。新 item
 * 估算高度（ESTIMATED_TURN_HEIGHT=200，实际偏高/偏低不对称）的缺口是同一盲区的特例，RO 网
 * 实测收敛天然覆盖。RO 网把跟随触发频率放大到「每次内容高度变化」——这正是脱离判据必须
 * 同批从 wheel-only 扩为复合判据（下方 INVAR-M4-2′）的动机：否则滚动条/键盘上滑用户会被
 * 每次高度变化扯回一次。
 *
 * 核心不变量（INVAR-M4-2′，取代旧 INVAR-M4-2 的「wheel-only + onScroll 只单向翻真」）：
 * **stickToBottom = false（脱离锚定）只由用户输入信号驱动——① onWheel deltaY<0（滚轮上滑，
 * 恒即时生效，不受任何抑制窗约束）；② onTouchMove 上滑（[chat-flow-consistency F3] 触屏
 * 升格同 wheel 免抑制窗）；③ onScroll 复合判据（offset 递减 ∧ 距底 > BOTTOM_THRESHOLD，
 * 覆盖滚动条拖拽 / 键盘 PageUp·Home 等不产生 wheel 事件的上滑路径）。force 强滚 / session
 * 重建后的收敛抑制窗内暂停判据③的翻 false（lastOffset 快照照常维护、恢复分支照常生效）。
 * 「任何程序性跟随不得把用户扯回底部」的核心保护不变：跟随一律走 followIfStuck 的
 * rAF 内重读 stickToBottom guard；force 只有两个合法来源，均为用户显式意图——①点「回到最新」
 * 胶囊；②用户主动发送消息的重锚定（[chat-flow-consistency F1] 判据改为消费 chat store 的
 * per-session 提交序号（submitNewMessage 受理确认单点递增）——「尾部新增 user 消息」的
 * 数据变化推断 watch 已删除：morph 回执重建 / 外来直发复用 user 消息身份尾插但不动序号，
 * 不再误触发强拉回底；触发判定在 useMessageStreamFollowTriggers，force 不改本单元
 * 状态机语义）。**
 *
 * 「回到最新」胶囊浮现语义（ui-optimize-unified 决策 12，N11）：滚动离底超过一屏即浮现
 * （showJumpButton = 距底距离 > 视口可视高度；一屏度量 = 对话流卡容器可视高度 clientHeight，
 * 经 onScroll 时对 virtua viewportSize 的快照承载——viewportSize 与 clientHeight 仅差滚动
 * 容器上下 padding 28px，量级同为一屏，见 MessageStream D2 数学不变量注释）。旧
 * 未读标记（非贴底 ∧ 有未读新内容才浮现）状态链已随本决策退役：回看历史（无新内容）
 * 也恒有回底入口。点击 force 回底时同步清零距离快照 → 胶囊即时消失，不等 scroll 回声。
 * [chat-flow-consistency F2] 快照的时间性修复：用户脱离后静止时无 scroll 事件、快照冻结，
 * 流式增长再多屏胶囊也不浮现——refreshDistanceSnapshot 让脱离态快照随内容高度变化即时
 * 重算（contentWrap RO / messages.length watch 两个调用点喂入；贴底态 guard 防跟随增长拍
 * 胶囊闪烁）。
 *
 * 程序性写入回声的逐路径安全性（设计 D7② 推导）：
 * - follow 原语写入：目标恒为底部方向 → offset 递增 → 判据②第一合取不命中；
 * - clamp 回声（scrollHeight 收缩后浏览器把 offset 夹到新真实底部）：distance ≤ 0 → 第二合取不命中；
 * - virtua $fixScrollJump 负向补偿（offset 递减 ∧ distance 不变）：只在估算→实测收敛风暴期
 *   与「同窗未补偿的底部增长把 distance 顶到 >40」同窗密集出现，由收敛抑制窗罩住
 *   （RO 静默 ≥120ms 关窗 / 1500ms 硬上限，见 CONVERGENCE_* 常量）。
 * 历史反例的回归推演（设计 D7「反例重演」①-⑥）由 use-virtua-follow.test.ts 逐序列覆盖。
 *
 * virtua 路径实现要点：
 * - 滚动操作用 virtua VirtualizerHandle.scrollToIndex；
 * - 末项索引 = itemCount() - 1 **直取**（D1）——彻底删除旧的 findItemIndex(scrollSize) 反查。
 *   [R3 事故背景] virtua 的 findItemIndex 入参按绝对滚动坐标解释（内部再减 startMargin），而
 *   handle.scrollSize 不含 startMargin——load-more 显示时（startMargin=44）高度 <44px 的末项
 *   （SystemNotice / SkillNoticeInline 通知行约 24px）被反查到**倒数第二项**，且滚后距底为
 *   负值 ≤ 阈值 → stickToBottom 恒 true → 不浮「回到最新」胶囊 → 自我锁死的错钉（设计 §3.2 F3）。
 *   索引直取与 startMargin/scrollSize 坐标语义彻底解耦，末项定位与末项像素高度无关。
 * - scrollToIndex(末项, { align: 'end', offset: endOffset() })（D2）——endOffset = Virtualizer
 *   之后、仍在滚动容器文档流内的尾部块（ActivityStrip / ForkNotice）实测总高，
 *   由 U2 经 tailEl ResizeObserver 注入。virtua offset 语义 = 目标 scrollTop 正偏移
 *   （0.50.0 core $scrollToIndex 公式：`offset + startSpacerSize + itemOffset(last) +
 *   itemSize(last) - viewportSize`）。
 */
import { ref, computed, onScopeDispose } from 'vue'
import type { ComputedRef, Ref } from 'vue'
import type { VirtualizerHandle } from 'virtua/vue'

/** 距底小于该阈值（px）视为贴底（迁移自 useChatScroll 的 BOTTOM_THRESHOLD；D7 复合判据沿用） */
const BOTTOM_THRESHOLD = 40

/**
 * D7② 收敛抑制窗：contentWrap RO 静默 ≥120ms 视为测量收敛完成，关窗。
 * 不用「静默 ≥2 帧」：60Hz 下 2 帧 = 33ms，流式 md 渲染是 rAF 逐帧 trailing 节流，帧级增长
 * 间隙会误关窗；120ms ≈ 7 帧静默，远超帧级节流周期与 RO 投递延迟。token 节奏快于 120ms 时
 * 流式期间 RO 持续活跃、窗口由硬上限关闭；慢 token 节奏下经本分支提前关窗（安全性不变，
 * 设计 v7 条件限定）。
 */
const CONVERGENCE_RO_SILENCE_MS = 120
/** D7② 收敛抑制窗硬上限：防长会话测量收敛长尾；RO 持续活跃的流式场景窗口恒取本上限。
 * [时间平抑红线登记] 补偿根因见文件头「程序性写入回声的逐路径安全性」（D7② 推导节）：
 * virtua 程序性滚动回声与估算→实测收敛风暴的负向补偿无法与用户上滑按单一 scroll 事件
 * 区分。退役条件（重审触发）：virtua 提供程序性滚动标记（echo 可按事实区分）时，收敛
 * 抑制窗整体退役（含本常量与 CONVERGENCE_RO_SILENCE_MS）。 */
const CONVERGENCE_HARD_CAP_MS = 1500

/**
 * virtua-based follow 状态机。
 *
 * @param opts.vlistRef Virtualizer 组件的 handle ref（由消费方通过 template ref 绑定）
 * @param opts.itemCount D1 末项索引直取的数据条数源。U2 由 MessageStream 注入
 *   `() => streamItems.value.length`。[过渡缺省] 未注入时取 Number.MAX_SAFE_INTEGER，交由
 *   virtua scrollToIndex 内部 clamp 到 [0, itemsLength-1]（virtua 0.50.0 实装 $scrollToIndex
 *   首行 `t = r(t, 0, $getItemsLength() - 1)`，r 为 min/max clamp），语义等价末项直取——
 *   U1→U2 接线窗口的兼容层（MessageStream 消费方本单元不改）。
 * @param opts.endOffset D2 真实底部原语的滚动目标正偏移（尾部块实测总高）。U2 由 tailEl RO
 *   注入。[过渡缺省] 未注入时 = 0（无尾部高度补偿，落点 = 旧版 align-end 语义）。
 * @param opts.smoothAllowed smooth 通行门（fix-ro-follow-loop 缺陷①）。返回 false 时
 *   followToBottom(force=true, smooth=true) 降级为即时跳。MessageStream 注入
 *   `() => 无 streaming 回合`：流式增长期「回到最新」胶囊的 smooth 动画会被逐 delta 的
 *   follow 直写打断（CSSOM View：程序化 scrollTop 写取消进行中的 smooth 动画），而
 *   virtua 0.50.0 smooth 路径的 jump 相位（store case 8 置 w 目标窗 + case 7 置 $=1）会把
 *   动画扫过条目的「估算→实测」差记账进 h 坐标移位、经 getItemOffset 恒久折减后续全部
 *   scrollToIndex 目标——流式期 scroll 永不静默 150ms、case 2 冲销分支饿死，h 永不复位
 *   （真机插桩实证：点击后 ~50ms 内 h=+703/+770，停滞距离 ≈ h，跨采样拍恒定）。即时跳
 *   不进 jump 相位（A9 发送即回底深脱离精准收敛实证），无此缺陷。
 *   [S-residual 2026-12-15 处置登记] 该缺陷的持久形态（S/h 残留不复位）已两层根治：
 *   ① scrollToRealBottom 主路径改 DOM 真值 + 原生 behavior:'smooth'——不再进入 virtua
 *   jump 相位，S 的产生源消失；② onScroll 的事件驱动自愈（healSResidual）对历史残留
 *   一次 1px 真实位移触发 scroll-end 冲销。smoothAllowed 门保留承载流式期降级
 *   （原生平滑仍会被跟随直写打断，降级即时跳避免假动画）。
 */
export function useVirtuaFollow(opts: {
  vlistRef: Ref<VirtualizerHandle | null>
  itemCount?: () => number
  endOffset?: () => number
  smoothAllowed?: () => boolean
  /**
   * [S-residual 2026-12-15] 滚动容器 el getter（MessageStream 注入 scrollEl）。注入后回底
   * 走 DOM 真值路径（scrollToRealBottom），并启用 S 记账残留的事件驱动自愈（onScroll）。
   * 缺省 = 旧 virtua 缓存路径（测试宿主 / 未接线窗口期）。
   */
  scrollEl?: () => HTMLElement | null
}): {
  stickToBottom: Ref<boolean>
  showJumpButton: ComputedRef<boolean>
  onScroll: (offset: number) => void
  onWheel: (e: WheelEvent) => void
  /** [F3] 触屏信号入口：touchstart 记触点 Y（容器 @touchstart.passive 接线） */
  onTouchStart: (e: TouchEvent) => void
  /** [F3] 触屏信号入口：上滑 touchmove 立即脱离（容器 @touchmove.passive 接线） */
  onTouchMove: (e: TouchEvent) => void
  followIfStuck: () => void
  /** smooth 仅「回到最新」胶囊点击传递且经 smoothAllowed 通行门（流式增长期降级即时跳，见 opts 注释）；挂载首滚 / session 切换 / 自动跟随保持即时 */
  followToBottom: (force?: boolean, smooth?: boolean) => void
  /** D7 session 重建入口：置 NaN 快照 + 开收敛抑制窗（U2 在 sessionId watch 同步调用） */
  onSessionRebuild: () => void
  /** D7② RO 活动信号入口：U2 的 contentWrapEl ResizeObserver 回调喂入（重置 120ms 静默计时） */
  notifyRoActivity: () => void
  /** [F2] 脱离态几何快照刷新（RO / 条数 watch 调用点喂入；贴底态 guard 内聚） */
  refreshDistanceSnapshot: () => void
} {
  const { vlistRef } = opts

  /** 是否贴底（只由用户输入信号驱动翻 false，见文件头 INVAR-M4-2′）。初始贴底。 */
  const stickToBottom = ref(true)
  /**
   * 决策 12 距底距离快照（px）：onScroll 每事件更新；胶囊浮现判定的数据源。
   * 初始 0（贴底）——首个 scroll 事件前不浮现。scrollSize=0（空列表/重建期回声）时清零：
   * 无滚动空间即无「离底」状态，防 session 切换重建期残留旧距离误显示胶囊。
   */
  const distanceFromBottom = ref(0)
  /**
   * 视口可视高度快照（px）：onScroll 每事件更新（virtua viewportSize = 滚动容器
   * clientHeight - 上下 padding，量级同「一屏」）；0 = 尚无有效测量（不浮现）。
   */
  const viewportHeight = ref(0)
  /** 决策 12：滚动离底超过一屏 → 显示「回到最新」胶囊（未读标记条件已退役）。 */
  const showJumpButton: ComputedRef<boolean> = computed(
    () => viewportHeight.value > 0 && distanceFromBottom.value > viewportHeight.value,
  )

  /**
   * D7① lastOffset 快照：上一个 scroll 事件的 offset。NaN = 「无快照」哨兵——
   * - 初始即 NaN：composable 创建后的第一个 scroll 事件只建快照不判定；
   * - followToBottom(force=true) 与 onSessionRebuild() 同步置 NaN：下一事件只建快照不判定，
   *   消除「session 重建归零回声与 force 写入送达先后」两种时序的分叉（设计第 3 轮主审 S2）。
   */
  let lastOffset = Number.NaN

  /**
   * follow 原语的滚动目标（D1 + D2）：末项索引直取 + offset = endOffset()。
   * 边界4：itemCount() ≤ 0（空列表）→ 无末项可滚，跳过。
   */
  /**
   * [S-residual 2026-12-15] virtua smooth jump 相位的 S 记账残留读数。
   * core store 的 $getItemOffset = raw - S（case 3 的补偿量，`$getItemOffset: t => r(t) - S`），
   * 而 raw(0) = 0 恒成立 → handle.getItemOffset(0) === -S。|S| ≤ 1 视为无残留（亚像素/取整噪声）。
   * S 残留的效应：全部 item 上移 S、spacer 不变 → 底部 S 高空白带 + 一切 scrollToIndex 目标
   * 被折减 S（发送后回底停在偏上位置的直接成因）。冲销条件 = case 2 且滚动方向 I≠0——
   * jump 期（y=1）scroll 不置 I，动画结束即残留。
   */
  function jumpResidualS(v: VirtualizerHandle): number {
    const s = -v.getItemOffset(0)
    return Math.abs(s) <= 1 ? 0 : s
  }

  function scrollToRealBottom(v: VirtualizerHandle, smooth = false): void {
    const count = opts.itemCount?.() ?? Number.MAX_SAFE_INTEGER
    if (count <= 0) return
    // [S-residual 2026-12-15] 主路径 = DOM 真值：scrollHeight 天然全包含（virtua spacer +
    // 尾部块 + 前置 spacer），无需 endOffset 记账补偿，且免疫 virtua 测量缓存的三类失真
    // （S 记账残留折减 / itemSize 估算偏差 / CV 占位冻结）。外部 scrollTop 写入经 virtua 的
    // scroll 监听吸收（z() → $update(1)），单一 owner 契约不破坏（与用户滚动同型）。
    // 平滑走原生 behavior:'smooth'——不进 virtua 的 smooth jump 相位（case 8/9），S 记账残留
    // 的产生源随之消失（缺陷①：此前「回到最新」的 smooth 动画扫过未测项，估算→实测差永久
    // 记入 S 且 case 2 因 I=0 不冲销；见 opts.smoothAllowed 注释）。平滑动画仍会被流式期的
    // 跟随直写打断（CSSOM View 规范），smoothAllowed 门保留承载降级。
    // [batch6 R1] 已在底就不写的判据保留：gap ≤ 1px ⇒ 写入必被 clamp 成恒等，直接跳过
    // （流式窗插桩实测 85.7% 写属此类恒等写）；内容真增长时 gap 恢复 >1px，写入照常。
    const el = opts.scrollEl?.()
    if (el) {
      const gap = el.scrollHeight - el.scrollTop - el.clientHeight
      if (gap <= 1) return
      el.scrollTo({ top: el.scrollHeight, behavior: smooth ? 'smooth' : 'instant' })
      return
    }
    // 兜底路径（scrollEl 未注入 / 未挂载——测试宿主）：旧 virtua 缓存坐标 + S 补偿。
    // [batch6 R1] 判据只用 virtua 自身缓存（不读 DOM 几何，无强制布局）；endOffset 必须计入
    // （virtua scrollSize 只覆盖条目总高，真实底部还要加尾部块 + 头部 spacer），另加 S 补偿——
    // scrollToIndex 目标经 $getItemOffset 被残留 S 折减，offset 侧加回。
    const s = jumpResidualS(v)
    const endOffset = (opts.endOffset?.() ?? 0) + s
    const distance = v.scrollSize + endOffset - v.scrollOffset - v.viewportSize
    if (distance <= 1) return
    v.scrollToIndex(count - 1, { align: 'end', offset: endOffset, smooth })
  }

  // ── D7② force 后收敛抑制窗 ────────────────────────────────────────────────
  // [HISTORICAL] 与 D3 触发矩阵的 isPrepend 前插抑制窗曾是两个独立窗口；isPrepend 窗已随
  // 决策 12 unreadBelow 标记退役一并删除（useMessageStreamFollowTriggers 不再传入
  // isPrepend），本文件只剩本窗。本窗只抑制 onScroll 复合判据的翻 false。
  /** 抑制窗是否打开（窗内暂停脱离判定；快照维护 / 恢复分支 / wheel 均不受影响） */
  let convergenceWindowActive = false
  /** RO 静默关窗计时器（每次 RO 活动重置；触发即关窗） */
  let roQuietTimer: ReturnType<typeof setTimeout> | null = null
  /** 硬上限关窗计时器（开窗即设定；防 RO 持续活跃下窗口永不关） */
  let roHardCapTimer: ReturnType<typeof setTimeout> | null = null

  function closeConvergenceWindow(): void {
    convergenceWindowActive = false
    if (roQuietTimer !== null) {
      clearTimeout(roQuietTimer)
      roQuietTimer = null
    }
    if (roHardCapTimer !== null) {
      clearTimeout(roHardCapTimer)
      roHardCapTimer = null
    }
  }

  function armRoQuietTimer(): void {
    if (roQuietTimer !== null) clearTimeout(roQuietTimer)
    roQuietTimer = setTimeout(closeConvergenceWindow, CONVERGENCE_RO_SILENCE_MS)
  }

  /** 开窗（幂等：重复调用重置两个计时器）。调用点：followToBottom(force=true) 与 onSessionRebuild()。 */
  function openConvergenceWindow(): void {
    closeConvergenceWindow()
    convergenceWindowActive = true
    armRoQuietTimer()
    roHardCapTimer = setTimeout(closeConvergenceWindow, CONVERGENCE_HARD_CAP_MS)
  }

  /**
   * D7② RO 活动信号入口：U2 的 contentWrapEl ResizeObserver 回调喂入（任何 contentWrap
   * 尺寸变化都算活动，不区分 tailEl/spacer 分量——关窗信号只关心「测量是否还在持续」）。
   * 仅窗内有效（重置 120ms 静默计时）；窗口未开时 no-op。
   */
  function notifyRoActivity(): void {
    if (!convergenceWindowActive) return
    armRoQuietTimer()
  }

  /**
   * wheel 事件回调：滚轮 / 触控板上滑（deltaY < 0）→ 脱离锚定。
   * 只读 deltaY 不 preventDefault，消费点模板挂 @wheel.passive（非阻塞监听，
   * 滚动合成不被主线程卡；Element 级监听默认非 passive，须显式标注）。
   * wheel 是纯用户信号（程序性 scrollToIndex 不触发 wheel），**恒即时生效，不受收敛抑制窗
   * 约束**（D7②；抑制窗副作用⑥的恢复路径之一）。下滑（deltaY > 0）不改变 stickToBottom——
   * 回到底部由 onScroll 恢复分支处理。
   */
  function onWheel(e: WheelEvent): void {
    if (e.deltaY < 0) {
      stickToBottom.value = false
    }
  }

  // ── [chat-flow-consistency F3] touch 信号族（与 wheel 同类：纯用户输入信号）────────
  // 触屏上滑（touchmove 方向向上）立即脱离锚定：与 wheel 同款免抑制窗（收敛抑制窗补偿的
  // 对象是程序性滚动回声，用户手指事件结构性不属回声）。覆盖移动壳触屏滚动路径。
  // 滚动条拖拽路径的权衡登记维持设计报告 F3 原案：抑制窗 ≤1500ms 且路径窄（force 后 1.5s
  // 内用滚动条上滑且全程无 wheel/touch），探针 P-F3（滚动条 mousedown 是否派发 DOM 事件）
  // 需真机核实后才有升格依据，本版不引入 mousedown 信号。
  /** 最近一次 touchstart / touchmove 的触点 Y（touchmove 增量方向判定基准） */
  let lastTouchY = 0

  /** touchstart：记录触点 Y 起点（touchmove 的增量基准）。 */
  function onTouchStart(e: TouchEvent): void {
    const y = e.touches[0]?.clientY
    if (typeof y === 'number') lastTouchY = y
  }

  /**
   * touchmove：触点 Y 递减（手指上滑）→ 脱离锚定，恒即时生效（同 wheel 免抑制窗）。
   * 下滑不改 stickToBottom——回底由 onScroll 恢复分支处理（与 wheel 下行同语义）。
   */
  function onTouchMove(e: TouchEvent): void {
    const y = e.touches[0]?.clientY
    if (typeof y !== 'number') return
    const prev = lastTouchY
    lastTouchY = y
    if (y < prev) {
      stickToBottom.value = false
    }
  }

  /**
   * [chat-flow-consistency F2] 脱离态几何快照刷新：读当前 scrollSize/offset/viewportSize
   * 重算距底与视口两快照——不滚动、无定时（几何事实驱动的即时重算）。
   * 调用点 = contentWrap RO 回调与 messages.length watch（useMessageStreamFollowTriggers）：
   * 用户脱离后静止时无 scroll 事件，流式增长期快照原本冻结、「回到最新」胶囊不浮现；本方法
   * 让快照随内容高度变化即时更新（距底超一屏即现）。
   * 贴底态 guard（仅 !stickToBottom 刷新）：贴底期跟随 rAF 落地前距底瞬时增大，无 guard 会让
   * 胶囊在每次内容增长拍闪烁（跟随写入与 scroll 回声随后把快照拉回 0）。
   */
  function refreshDistanceSnapshot(): void {
    if (stickToBottom.value) return
    const v = vlistRef.value
    // vlistRef null（首帧未挂载 / session 切换 dispose）→ 无测量可读，跳过
    if (!v) return
    // scrollSize=0（空列表 / 重建期回声）：无滚动空间即无「离底」，快照清零（同 onScroll 边界2）
    if (v.scrollSize === 0) {
      distanceFromBottom.value = 0
      return
    }
    // [S-residual 2026-12-15] 与 onScroll 同口径补 endOffset（真实底部 = 条目总高 + 尾部块 +
    // 前置 spacer）：缺补偿时距底快照系统性偏小 60-90px，胶囊浮现阈值被抬高。
    distanceFromBottom.value = v.scrollSize + (opts.endOffset?.() ?? 0) - v.scrollOffset - v.viewportSize
    viewportHeight.value = v.viewportSize
  }

  /**
   * scroll 事件回调（virtua Virtualizer 的 onScroll(offset) 透传）——D7① 复合判据三分支：
   * - `offset < lastOffset ∧ distance > BOTTOM_THRESHOLD` → 翻 **false**（用户上滑：滚动条
   *   拖拽 / 键盘 PageUp·Home / 滚轮的 scroll 回声恒满足 offset 递减）；收敛抑制窗内暂停；
   * - `distance ≤ BOTTOM_THRESHOLD` → 翻 **true**（恢复分支，不受抑制窗影响）；
   * - 其余（含程序性写入回声：offset 递增）→ 不动。
   * lastOffset 快照每个事件照常维护（含抑制窗内）；NaN 哨兵（初始 / force / 重建置位）后的
   * 下一个事件只建快照不判定。
   * 两个早返回 guard：
   */
  function onScroll(offset: number): void {
    const v = vlistRef.value
    // 边界1: vlistRef null（首帧未挂载）→ 早返回
    if (!v) return
    // 边界2: scrollSize=0（空数据）→ distance 计算无意义，早返回（lastOffset 快照也不建——重建后
    // 空列表期的 scroll 回声不消费 NaN 哨兵，首个有效事件才建快照）；距底快照清零：无滚动空间
    // 即无「离底」，防 session 切换重建期残留旧距离误显示胶囊
    if (v.scrollSize === 0) {
      distanceFromBottom.value = 0
      return
    }

    // [S-residual 2026-12-15] 与 scrollToRealBottom 同口径补 endOffset：真实底部 = 条目总高 +
    // 尾部块 + 前置 spacer。缺补偿时脱离阈值实际 ≈110px 而非 40（差值 ≈ tail+padTop 60-90px），
    // 滚动条拖拽 / 键盘上滑的小距离上滑被误判贴底拉回。
    const distance = v.scrollSize + (opts.endOffset?.() ?? 0) - offset - v.viewportSize
    // 决策 12：距底/视口快照每事件照常维护（含 NaN 哨兵期与抑制窗内——胶囊浮现与
    // stickToBottom 判定是两条独立链，前者纯几何、无抑制窗概念）
    distanceFromBottom.value = distance
    viewportHeight.value = v.viewportSize
    const hadSnapshot = !Number.isNaN(lastOffset)
    const prevOffset = lastOffset
    lastOffset = offset

    // [S-residual] 自愈先于 NaN 哨兵早退：残留是几何事实（getItemOffset 读数），不依赖
    // 快照建立——force 后（lastOffset=NaN）的首个回声即可触发自愈。
    healSResidual(v)

    // D7① NaN 重置规则：无快照 → 本事件只建快照不判定
    if (!hadSnapshot) return

    if (distance <= BOTTOM_THRESHOLD) {
      // 恢复分支（不受抑制窗影响，D7②）；此时距底快照已 ≤ 阈值 < 一屏，胶囊自然消失
      if (!stickToBottom.value) {
        stickToBottom.value = true
      }
      return
    }
    if (offset < prevOffset && !convergenceWindowActive) {
      // 复合判据脱离分支（D7②：抑制窗内暂停翻 false）
      if (stickToBottom.value) {
        stickToBottom.value = false
      }
    }
    // 其余（程序性写入回声等）→ 不动
  }

  /** [S-residual] 自愈一次性门：触发后到检测到 S 清零前不再重复触发（scroll-end 冲销有
   *  150ms debounce，期间避免每 scroll 事件重复 1px 位移）。 */
  let sHealPending = false

  /**
   * [S-residual] S 记账残留的事件驱动自愈：贴底态检测到残留 → 一次 1px 真实位移产生
   * I≠0 的 scroll 事件 → scroll-end（150ms debounce 后 case 2）满足冲销条件 → S 搬入
   * spacer 侧 b、driver scrollBy(b) 保锚定，布局一致化（空白带消失、scrollToIndex 目标
   * 复真）。零 timer（ADR-0190：触发源 = scroll 事件 / 状态复位 = 残留清零事实）。
   * 主路径（scrollToRealBottom DOM 真值 + 原生平滑）已封死 S 的产生源，本自愈只防
   * 历史残留会话与上游未知路径。
   */
  function healSResidual(v: VirtualizerHandle): void {
    const residual = jumpResidualS(v)
    if (residual === 0) {
      sHealPending = false
      return
    }
    if (!stickToBottom.value || sHealPending) return
    const el = opts.scrollEl?.()
    if (!el) return
    sHealPending = true
    el.scrollTop += el.scrollTop > 0 ? -1 : 1
  }

  /**
   * 待执行 rAF 句柄（null = 无 pending）。连续 followIfStuck 会先 cancel 旧 rAF 再调度新 rAF，
   * 避免叠加多个 pending 回调；scope dispose 时（session 切换/组件卸载）取消 pending rAF 防泄漏。
   */
  let pendingRafId: number | null = null

  /**
   * 跟随到底部（仅在贴底时生效；D3 触发矩阵所有触发的统一原语）。
   *
   * INVAR-M4-2′【关键】：stickToBottom guard 在 rAF 执行时重新读取，而非调用时捕获。
   * 否则：调用时贴底→用户上滑翻 false→rAF 仍按调用时的 true 滚→把上滑用户扯回底部。
   *
   * [决策 12] 旧 markUnread 行为分档随未读标记状态链退役——胶囊浮现改由距底几何
   * 判定驱动（showJumpButton），触发源无需再向本原语传递「是否标记」语义，静默/标记两档
   * 合一（脱离态一律只守 guard 不滚屏）。
   */
  function followIfStuck(): void {
    const run = (): void => {
      pendingRafId = null
      // INVAR-M4-2′: rAF 内重读 stickToBottom，避免调用时贴底→用户上滑→仍被扯回
      if (!stickToBottom.value) return
      const v = vlistRef.value
      // 边界3: rAF 触发时 vlistRef 可能已 dispose（session 切换）→ null check
      if (!v) return
      scrollToRealBottom(v)
    }
    if (typeof requestAnimationFrame !== 'undefined') {
      // 连续 followIfStuck：先 cancel 旧 rAF，避免多个 pending 回调叠加
      if (pendingRafId !== null) cancelAnimationFrame(pendingRafId)
      pendingRafId = requestAnimationFrame(run)
    } else {
      // 测试 / SSR 环境兜底（无 rAF）：用 microtask 推进，保持「异步重读」语义。
      // microtask 无法取消，接受其执行（run 内 null check / stickToBottom 重读保证安全）。
      Promise.resolve().then(run)
    }
  }

  // scope dispose（session 切换/组件卸载）兜底取消 pending rAF 与抑制窗计时器，防泄漏。
  // composable 在 setup 同步调用 → scope 必然活跃（无 scope 时 onScopeDispose 不抛错，但 dev 下会触发 Vue warn；生产为 no-op）。
  onScopeDispose(() => {
    if (pendingRafId !== null) {
      cancelAnimationFrame(pendingRafId)
      pendingRafId = null
    }
    closeConvergenceWindow()
  })

  /**
   * D7 session 重建入口：Virtualizer 因 :key=session 重建时由 U2 在 sessionId watch 同步调用
   * （早于其 nextTick 的 followToBottom(true)）。
   * - lastOffset 置 NaN：重建的 scrollTop 归零回声与后续 force 写入无论谁先送达，首个 scroll
   *   事件都只建快照不判定（消除时序分叉，设计反例重演③）；
   * - 开收敛抑制窗：重建后全量估算→实测收敛风暴罩在窗内（U2 的 nextTick force 会再开一次，幂等）。
   * 不重置 stick 与距底快照——那是 force 写入（followToBottom(true)）的职责，保持单一语义源。
   */
  function onSessionRebuild(): void {
    lastOffset = Number.NaN
    openConvergenceWindow()
  }

  /**
   * 滚动到底部。
   * - force=true（用户「回到最新」胶囊点击 / U2 的挂载首滚与 session 切换强滚）：无视
   *   stickToBottom，**同步**强制滚到底并重置贴底态（同步不走 rAF，让用户点击的即时反馈最强）。
   *   同时置 lastOffset=NaN 并开收敛抑制窗（D7②——强滚后的估算收敛风暴期负补偿回声不误脱离）。
   *   距底快照同步清零 → 胶囊即时消失（不等 scroll 回声，决策 12「点击平滑回底后消失」——
   *   平滑由 smooth 参数承载，胶囊消失仍走同步清零，不等动画走完）。
   *   状态重置不受 vlistRef null 影响（强滚语义下贴底态为真，即使句柄尚未挂上无法执行滚动）。
   * - smooth=true：仅胶囊点击传递且经 opts.smoothAllowed 通行门（流式增长期降级即时跳），
   *   门开时 scrollToIndex 带平滑动画；动画期间的 scroll 回声在
   *   stickToBottom=true（offset 单调向底）与收敛抑制窗罩内，不触发脱离误判。
   * - force=false（默认）：同 followIfStuck（受 stickToBottom guard，非贴底时不滚）。
   */
  function followToBottom(force = false, smooth = false): void {
    if (!force) {
      followIfStuck()
      return
    }
    stickToBottom.value = true
    distanceFromBottom.value = 0
    lastOffset = Number.NaN
    openConvergenceWindow()
    const v = vlistRef.value
    if (v) {
      // 缺陷① smooth 通行门：门关（流式增长期）时 smooth 请求降级即时跳（opts 注释有根因链）
      const effectiveSmooth = smooth && (opts.smoothAllowed?.() ?? true)
      scrollToRealBottom(v, effectiveSmooth)
    }
  }

  return {
    stickToBottom,
    showJumpButton,
    onScroll,
    onWheel,
    onTouchStart,
    onTouchMove,
    followIfStuck,
    followToBottom,
    onSessionRebuild,
    notifyRoActivity,
    refreshDistanceSnapshot,
  }
}
