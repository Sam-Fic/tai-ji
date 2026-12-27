/**
 * GUI 渲染协议核心类型定义。
 *
 * GuiComponent 是 pi Component { render(width): string[] } 的可序列化镜像。
 * extension 按 ctx.mode 分支：TUI 走原生 Component，RPC 走 GuiComponent（放进 details.__gui__）。
 *
 * GuiComponentProps 是类型路由的聚合点：通用布局原语 + extension 专属组件
 * 全部在此声明键值，子类型直接内联本文件（纯类型，无运行时逻辑）。
 *
 * @see docs/architecture/extension-gui-protocol.md
 */

// ── 协议版本 ──

export const PROTOCOL_VERSION = 1 as const

// ── 核心：GuiComponent ──

/**
 * GUI 渲染组件——pi Component 的可序列化镜像。
 *
 * pi:  Component { render(width): string[] }   ← ANSI 文本行
 * gui: GuiComponent = { type, props }           ← 结构化数据
 */
export interface GuiComponent<T extends GuiComponentType = GuiComponentType> {
  /** 组件类型，前端按此路由到 Vue 组件 */
  type: T
  /** 组件 props，类型由 type 决定 */
  props: GuiComponentProps[T]
}

export type GuiComponentType = keyof GuiComponentProps

// ── 组件 props 映射（聚合点：通用原语 + extension 专属）──

export interface GuiComponentProps {
  /** ANSI 文本兜底——保留原始 ANSI 序列，前端用 ansi_up 渲染 */
  'ansi-text': {
    lines: string[]
  }

  // ── 布局原语（替代 TUI ASCII 布局）──

  /** 卡片容器——替代 TUI 的 ┌─┐││└─┘ box 边框 */
  'card': {
    variant?: 'default' | 'elevated' | 'danger' | 'success'
    header?: GuiComponent | string
    body: GuiComponent[]
  }

  /** 统计行——替代 TUI 的 "N turns · Nk · Ns" */
  'stats-line': {
    items: StatItem[]
  }

  /** 进度条——替代 TUI 的 ████░░░░ */
  'progress-bar': {
    label?: string
    current: number
    total: number
    unit?: string
    severity?: 'ok' | 'warn' | 'danger'
  }

  /** 列表树——替代 TUI 的 ⎿ ├─ └─ 缩进 */
  'list-tree': {
    items: TreeItem[]
    /** 行首显示弱化序号（1/2/3…，mono tabular-nums）。扁平有序清单用（todo）；
     *  自带编号的文本（goal criteria "1. xxx"）不要开，避免双重编号 */
    numbered?: boolean
  }

  /** 垂直组合容器——无视觉样式的透明分组。宿主壳层（托盘 widget 面板）承担卡壳/head/折叠
   *  后，widget 内容需要多组件组合时的组合根（替代「无头 card」的语义滥用） */
  'group': {
    children: GuiComponent[]
  }

  /** 双列网格——替代 TUI 的 │ 列分隔 */
  'columns': {
    children: GuiComponent[]
    ratios?: number[]
  }

  /** 标签栏——替代 TUI 的 tab │ 分隔 */
  'tab-bar': {
    tabs: { label: string; active?: boolean; status?: 'done' | 'pending' }[]
    /**
     * 容器化分段（可选）：第 i 段 = tabs[i] 激活时渲染的子树，与 tabs 等长。
     * 缺省维持「纯展示 tab-bar」现状（旧 extension 一行不改）；宿主本地持有
     * active（首挂载取 tabs[i].active，点击只切本地索引，后续推送不重置用户
     * 选择）；与 tabs 长度不等时忽略 sections 退化为纯展示（见协议文档）。
     */
    sections?: GuiComponent[][]
  }

  /**
   * 操作按钮栏——GuiComponent 协议首个交互原语（设计 AP-3）。
   * 点击经宿主壳 provide 的执行器走既有命令链（commandRegistry.execute → WS
   * plugin.executeCommand），协议不新增回调通道（设计 §3.3 D2）。
   * 未含此 type 的旧宿主自动降级 ansi-text 可读文本，PROTOCOL_VERSION 不 bump
   * （降级契约权威描述见 docs/architecture/extension-gui-protocol.md「降级行为」节：
   * 降级判定单点在 core resolveComponent）。
   */
  'action-bar': {
    items: ActionBarItem[]
  }

  /**
   * 文本输入——GuiComponent 协议输入原语（provider-plugin-access D8：粘贴 PAT、
   * 填回调地址）。值变更即经 plugin.uiEvent 回传（{ viewId, componentId: id,
   * event, value }，插件侧始终持有最新值）；确认动作复用 action-bar 按钮点击——
   * 「输入 + 确认」两者组合完成，无表单聚合原语（single-select / form 砍除）。
   * 宿主只做形状校验（value 标量、深度 ≤ 2），业务校验归插件。渲染端缺
   * uiEvent 出口时输入框禁用 + warn（TabBar 降级出声范式）。
   */
  'text-input': {
    /** 组件 id（uiEvent 回传的 componentId，插件定位输入项的键） */
    id: string
    label?: string
    placeholder?: string
    /** 当前值（插件推树携带，宿主受控渲染——单值权威在插件侧） */
    value?: string
    multiline?: boolean
  }

  /** 自定义组件——逃生口（仅限内置 extension 编译期注册） */
  'custom': {
    component: string
    props: Record<string, unknown>
  }
}

// ── tool result / message details 中 __gui__ 字段的完整类型 ──

export interface GuiRenderResult {
  /** 版本协商，前端检测，不认识降级 ansi-text */
  v: typeof PROTOCOL_VERSION
  component: GuiComponent
  /**
   * widget 宿主元数据（composer 任务托盘的协议 widget 区消费）：标题/状态点/进度计数由
   * 宿主壳层统一渲染成单一 head（含折叠交互），extension 不再用 card 原语
   * 的 header 表达这些（壳层 head 与 payload card header 双头重复的根因修复）。
   * 可选：不发时宿主 fallback 到 viewId 标题、无状态点/进度。
   */
  meta?: WidgetMeta
}

// ── WidgetMeta 枚举运行时词表（单点常量 + 编译期穷尽锚定）──

/**
 * head 状态点语义枚举（running=accent / done=success / failed=danger / idle=neutral 弱点）。
 */
export type WidgetMetaStatus = 'running' | 'done' | 'failed' | 'idle'

/**
 * 进度填充语义色枚举（预算阈值映射；progress-bar 原语的 severity 同值族）。
 */
export type WidgetMetaSeverity = 'ok' | 'warn' | 'danger'

/**
 * status 运行时词表（唯一权威单点）：键集被 `satisfies Record<WidgetMetaStatus, true>`
 * 锚定为枚举全体成员——协议新增枚举值而漏登记本对象即编译红（反向：对象里的键漂离
 * 枚举同样编译红）。此前 status/severity 运行时词表三处手抄（本文件内联字面量 /
 * core view-host-store narrowMeta 内联比较 / runtime views-api 私有 Set），协议新增
 * 枚举值漏改任一处即静默不一致（漏 runtime = 插件推新值被 INVALID_VIEW_META 误拒，
 * 漏 core = 扩展推新值整条 meta 被窄化丢弃）；core 与 runtime 现经 barrel 消费本常量。
 */
const WIDGET_META_STATUS_VOCAB = {
  running: true,
  done: true,
  failed: true,
  idle: true,
} satisfies Record<WidgetMetaStatus, true>

/** severity 运行时词表（唯一权威单点，锚定机制同 WIDGET_META_STATUS_VOCAB）。 */
const WIDGET_META_SEVERITY_VOCAB = {
  ok: true,
  warn: true,
  danger: true,
} satisfies Record<WidgetMetaSeverity, true>

/** status 运行时词表视图（core narrowMeta / runtime assertValidViewMeta 的枚举校验消费）。 */
export const WIDGET_META_STATUS_VALUES: readonly WidgetMetaStatus[] =
  Object.keys(WIDGET_META_STATUS_VOCAB) as WidgetMetaStatus[]

/** severity 运行时词表视图（消费方同上）。 */
export const WIDGET_META_SEVERITY_VALUES: readonly WidgetMetaSeverity[] =
  Object.keys(WIDGET_META_SEVERITY_VOCAB) as WidgetMetaSeverity[]

/** widget 宿主元数据——head 渲染契约（title + 状态点 + 进度 + 折叠 chevron）。 */
export interface WidgetMeta {
  /** head 标题（todo → "Todo"；goal → slug） */
  title: string
  /** head 状态点语义：running=accent / done=success / failed=danger / idle=neutral 弱点 */
  status?: WidgetMetaStatus
  /** head 进度（mini bar + 计数文本）；progress-bar 原语从 body 移入 head 的承载 */
  progress?: {
    /** fill 比例 = current/total */
    current: number
    total: number
    /** 计数显示文本（head 空间有限，extension 全权格式化：todo "2/5"、goal "42%"）。
     *  缺省 `${current}/${total}` */
    label?: string
    /** fill 语义色（预算阈值映射）；缺省按 meta.status（done→success，否则 accent） */
    severity?: WidgetMetaSeverity
  }
  /**
   * 托盘 icon：icon key 字符串（宿主按 lucide 名解析）或自定义形状 `{ paths }`。
   * **形状归 extension、风格归宿主锁死**——extension 只给 path d 数组，线宽/颜色/
   * 尺寸由宿主固定（与 @lucide 细线 icon 同构），故不会出现风格失控。
   * 自定义形状经 `validateWidgetIconPaths` 白名单校验（字符集/条数/长度上限），
   * 超限落兜底 icon + warn。缺省 → 宿主按 widgetKey 内置映射 → 通用 widget icon。
   */
  icon?: string | { paths: string[] }
  /**
   * 托盘 badge：extension 全权格式化的短文本（'2' / '42%' / '!'），建议 ≤6 字符
   * （宿主超长 truncate 至 6，全文进 title）。缺省 → 宿主按 progress 派生 → 无 badge。
   */
  badge?: string
}

// ── 布局原语子类型 ──

export interface StatItem {
  label?: string
  value: string
  severity?: 'ok' | 'warn' | 'danger'
  icon?: string
}

/**
 * 操作按钮条目（action-bar items 与 TreeItem.actions 行内操作槽共用的单一形状
 * ——composer-tray-protocol D2：行内操作槽条目与既有 action-bar items 同构，
 * 同构由类型引用构造性保证，禁双轨副本）。字段语义与降级契约见 'action-bar'
 * props 内的历史定义（confirm 两段式确认 / hostAction 容器导航 / args 限标量）。
 */
export interface ActionBarItem {
  id: string
  label: string
  /** 视觉档位：只保留当前唯一实际消费的 danger（删除按钮）；更多档位有真实消费方时再加 */
  kind?: 'danger'
  disabled?: boolean
  /** 缺省 = 纯展示项（不可点、弱化样式） */
  commandId?: string
  /** 只许标量：args 原样传给插件 handler，禁嵌套对象防无 schema 结构化旁路（设计 AP-3 校验） */
  args?: Record<string, string | number | boolean>
  /**
   * 宿主容器导航（容器扩展点统一 §6.4 导航原语）：声明后点击请求宿主打开
   * 对应容器（浮层/抽屉）的 tabId 标签页，不经命令链；与 commandId 互为两条
   * 执行路径（commandId 优先走既有命令链，宿主执行器裁决）。
   */
  hostAction?: HostContainerAction
  /**
   * 两段式确认提示文案（tray-panel-interact 设计 §3.3 D5）：声明后宿主渲染两段式——
   * 首击翻确认态（danger 色 + 本文案），再击才执行（在途态禁用防重复 RPC），
   * 超时或指针离开复位确认态。确认闸是插件侧产品判断、宿主按声明渲染
   * （2026-10-19「宿主不擅自加闸」裁决的声明式落地），不声明 = 点击即执行（旧行为）。
   *
   * **降级契约**：不认识本字段的旧宿主忽略字段、按钮照常渲染、点击即执行——
   * 与 action-bar type 本身的降级先例同款（新增可选字段不 bump PROTOCOL_VERSION，
   * types.ts 上方头注）。危险操作（abort 不可恢复）靠 confirm 声明与按钮同波交付
   * 消除「有按钮无确认」的独立暴露窗口；扩展侧无宿主能力探测通道，残余降级暴露
   * 窗口 = dev 混跑环境，登记为部署纪律约束。
   */
  confirm?: string
}

export interface TreeItem {
  icon?: TreeItemIcon
  label: string
  status?: 'running' | 'done' | 'failed'
  depth?: number
  children?: TreeItem[]
  /**
   * 行点击动作（容器扩展点统一 §6.4 导航原语；此前 TreeItem 完全不可点）。
   * commandId 走既有命令链，hostAction 走宿主容器导航执行器——两条路径汇入
   * 同一个执行器，缺省 = 纯展示行（维持旧行为）。
   */
  action?: {
    /** 命令链命令 id（无参形态执行；带参命令用 hostAction.params 语义或后续按需扩展） */
    commandId?: string
    /** 宿主容器导航（打开浮层/抽屉的某个标签页） */
    hostAction?: HostContainerAction
  }
  /**
   * 副文本（composer-tray-protocol D2 富行三字段之一）：主名下方的弱化小字
   * （如 subagent 行的 slug / 失败分类），宿主单行截断渲染。缺省 = 无副文本
   * （旧行为）。
   *
   * **降级契约**：不认识本字段的旧宿主按字段忽略，退回单行 label 渲染，非
   * 错误状态——confirm 字段同款先例（可选字段新增不 bump PROTOCOL_VERSION）；
   * ansi-text 序列化降级只适用于未知组件 type，不适用本字段族。
   */
  subLabel?: string
  /**
   * 完整文本（用于悬停展示与复制；显示值仍走 label）：label 常是截断后的短名
   * （如 subagent 行的 `coder`——数据层 record.agent 是 `/abs/.../coder.md` 绝对路径），
   * 悬停浮层与复制按钮需要未经压缩的原文。缺省 = 该行不可悬停/不可复制（旧行为）。
   *
   * **降级契约**：同 subLabel——不认识本字段的旧宿主按字段忽略，行只显示 label，
   * 非错误状态（可选字段新增不 bump PROTOCOL_VERSION）。
   */
  fullLabel?: string
  /**
   * 状态文字覆盖（D2/D3 渲染序第一档）：推送方自带的状态标签文字（如
   * 「已中断（可续跑）」），优先于宿主按 status 封闭枚举的 i18n 映射（第二档）；
   * 两档皆无的行不渲染状态标签（维持纯文本行）。
   *
   * **降级契约**：同 subLabel——旧宿主按字段忽略，不渲染状态标签，非错误状态。
   */
  statusLabel?: string
  /**
   * 行内操作槽（D2/D4）：行尾内联按钮，条目形状与 action-bar items 同构
   * （ActionBarItem 类型引用）——取消/重试等操作从兄弟 action-bar 块收进行尾，
   * 复用既有两段式确认状态机与 pin 门控语义（D4）。缺省 = 无行内操作（旧行为）。
   *
   * **降级契约**：同 subLabel——旧宿主按字段忽略，行内操作不显示，行浏览与
   * 行点击导航不受影响，非错误状态。
   */
  actions?: ActionBarItem[]
}
export type TreeItemIcon = 'arrow' | 'check' | 'cross' | 'circle' | 'dot' | 'pause' | 'branch'

/**
 * 宿主容器导航声明（§6.4 导航原语的公共形状）：请求宿主打开某个容器的某个标签页。
 * 插件不接触宿主内部状态，只表达「打开哪个容器的哪个 tab、带什么参数」。
 */
export interface HostContainerAction {
  /** 容器位置族：overlay = workflow-viz 浮层，drawer = 右抽屉 */
  kind: 'overlay' | 'drawer'
  /** 目标标签页 id（全局 id 空间解析，须带插件命名空间前缀）；目标不存在时点击无动作 + 一行 warning */
  tabId: string
  /**
   * 透传给目标容器选项字段的参数：键 = 目标容器选项的字段名（显式登记为对外契约），
   * 值只许标量——禁嵌套对象防无 schema 结构化旁路（与 action-bar args 同一校验口径）；
   * 未知键被忽略 + 一行 warning，不阻断动作。会话上下文由宿主注入（插件不传）。
   */
  params?: Record<string, string | number | boolean>
}

// ── plan 审阅协议（submit-review select 通道；marker 常量见 core/markers.ts）──
//
// 与 ask-user 家族同构的「marker select + JSON payload」跨层契约：
// extension 序列化 payload 进 select options，runtime event-adapter 按 marker 分流，
// 前端审批条渲染并经 respond 回传 PlanReviewResponse。
// shared 侧 PlanStateView.docs 与 PlanDocMeta 同形（PlanDocMeta 保持同形镜像——
// 值形状惯例；PlanLifecycleState 已 type-only 直引本包，D2 裁决：plan 状态机处
// 同形惯例不适用）。形状漂移由双端注释互指 + 派生视图链契约测试检查。

/**
 * 计划产物文档元数据——agent 调 register-doc 登记的一份产物。
 * version 由 extension 侧维护：修订后重写文档须重调 register-doc（version+1），
 * 前端凭 version 变化重新拉取 file.read 刷新渲染。
 */
export interface PlanDocMeta {
  /** 文件名（drawer L2 文档 tab 标题，不含目录） */
  fileName: string
  /** 文件绝对路径（前端 file.read RPC 带 sessionId 读取） */
  absPath: string
  /** 来源技能名（挂载 --skills 时产出该文档的技能；模板流程产出时为空串） */
  sourceSkill: string
  /** 修订版本，从 1 起，每次修订重登记 +1 */
  version: number
  /** 发布到会话 artifacts 树后的产物 id（`<sid>/plan/<slugDir>/<fileName>`，providerId 恒 'file'）。
   * 旧 entry 无该字段走 absPath 本地草稿回看；wire 四必填不变（additive optional）。 */
  artifactId?: string
}

/**
 * submit-review 挂起审批时的 select payload（序列化为 options[0] JSON）。
 * extension 侧解析失败走 E5（logger.warn + tool result 报错提示重挂，垃圾数据不进对话流）。
 *
 * selfReview（自审结论，D9①③）：agent 提交审批前的自审摘要，派生范围到审批请求帧为止
 * （不进 PlanStateView / session.planState 帧）；有界性由写侧 4KB 单点截断保证
 * （canonical 上限与截断 = src/extensions/plan/review-contract.ts，R3）。**optional 是兼容契约**：
 * 旧扩展不携带 → 宿主自审行不渲染的降级形态；submit-review 的必填硬门在 tool 层执行
 * （缺失/空 → tool result 错误纠偏，不 throw），wire 帧不设必填。
 */
export interface PlanReviewRequest {
  docs: PlanDocMeta[]
  selfReview?: string
}

/**
 * 审批三键裁决（D3）：approve 确认执行 / revise 提交修订（必带评论）/ dismiss 搁置
 * （非破坏：不杀 turn、不丢状态，计划进度保留）。revise 携带评论、approve/dismiss
 * 不携带（结构上不可混带）。值域检查 canonical 版 = src/extensions/plan/review-contract.ts
 * （运行时判别 TS 穷尽性管不到——未知值域降级语义见该模块「降级双分源」）。
 */
export type PlanReviewDecision = 'approve' | 'revise' | 'dismiss'

/** 用户对某文档划选段落的一条评论：quote 是划选引文（agent 定位段落用），comment 是评语。 */
export interface PlanReviewComment {
  quote: string
  comment: string
}

/**
 * 审批条 respond 回传（判别联合：approve/dismiss 无评论字段，revise 必带评论数组）。
 * extension 消费：approve → 走 complete 执行方式 select（transfer：reviewing→dispatching）；
 * revise → 评论清单以显式 deliverAs:'steer' 注入 + 转移 reviewing→revising；
 * dismiss（D3 搁置）→ 转移 reviewing→planning 落盘，tool result 告知 agent「用户搁置了
 * 本次审阅：plan 模式保持、文档与进度不变；简短告知用户已搁置并询问下一步，不要实施改动」。
 * 未知 decision 值域降级 = 版本错配信号：与 malformed 同款 bad-response 出口引导重挂，
 * 消费方额外 logger.warn 留痕（D3①）——判别与降级枚举见 src/extensions/plan/review-contract.ts。
 */
export type PlanReviewResponse =
  | { decision: 'approve' }
  | { decision: 'revise'; comments: PlanReviewComment[] }
  | { decision: 'dismiss' }
