/**
 * 模态表面聚合登记表（§6.7 登记表 + z 基线对账锚）——「基线内每个表面在登记表有一行、
 * 新增表面不登记即测试红」的单一事实源。
 *
 * 两层结构：
 * - **家族旗标组**（MODAL_SURFACE_FAMILY_FLAGS）：§6.7 登记表每行的双键让位族（yieldsEsc /
 *   yieldsCmdW，R4 拆分）与 view 遮蔽族（shieldsView，§5.1 规则 6② 读同一旗标）；
 * - **表面条目**（MODAL_SURFACE_MANIFEST）：每个表面一行（§6.7 完备性判据），携带
 *   z 基线锚（file + 字面形态 + 字面量 + 出现次数）供 z-surface-baseline.test.ts 与
 *   全仓扫描**全等**对账；无 z≥1000 字面量的成员（FormOverlay 面板内覆盖 / SessionList
 *   删除确认态本体）zAnchors 为空数组。
 *
 * z 基线口径（§6.7 完备性判据）：全仓 z 值 ≥ 1000 的表面清单，三类字面形态都枚举——
 * ① class-token：`z-[var(--z-modal)]` 形（token 值按 packages/renderer/src/style.css 的
 *    `--z-*` 表解析，--z-modal:1000 / --z-dialog:1100 入基线，--z-overlay:20 不入）；
 * ② class-raw：裸数字 class 形（z-[1000] / z-[1100] / z-[9999] / z-[10000]）；
 * ③ inline-style：inline `zIndex:` 形（CompanionBand expanded 分支 var(--z-dialog)）；
 * ④ css-decl：样式表 `z-index:` 声明形（现存 0 处，防新增漏登记）。
 * 指针驱动瞬态面（HoverCard z-[90]）< 1000 结构性不入基线（§6.7 R4 carve-out 豁免双旗标）。
 *
 * kind 语义：'member' = 入聚合让位族（编排器/⌘W 检查与 view 遮蔽读此表）；'excluded' =
 * 仅入 z 基线登记、**不入聚合**——浮层壳是容器不是模态（§6.7 末段：Esc 由编排器层级序管理，
 * view 可见性受浮层内容切换/错误态支配，见 §7.4）。
 *
 * 运行时开合态注册见 registry.ts（各表面挂载点 registerModalSurface）。本文件纯声明、
 * 零运行时状态，禁止在此写任何行为逻辑。
 */
import type { ModalSurfaceFlags } from '@taiji/core/domain/overlay'

// ── 家族旗标组（§6.7 登记表逐行，行序与设计表一致）──────────────────────────────

/** §6.7 登记表家族行（同家族多表面共用旗标组） */
export type ModalSurfaceFamily =
  /** 全屏阻塞模态族（token z 形）：SettingsModal / AsyncErrorFallback overlay 态 */
  | 'modal-token-z'
  /** 全屏阻塞模态族（token z 形）：SearchModal / DialogContent 确认框族（遮罩+面板） */
  | 'modal-dialog'
  /** CompanionBand expanded 待决确认（inline z 高于 modal，阻塞交互） */
  | 'companion-band'
  /** FormOverlay（插件表单 Panel 内覆盖，可能带未提交输入） */
  | 'form-overlay'
  /** 弹出层族（PopoverContent / SelectContent / SessionItemContextMenu） */
  | 'popover-layer'
  /** ToastContainer（非阻塞通知，不消费 Esc） */
  | 'toast'
  /** 可编程横幅（memory pressure bar，显示到 dismiss 或 level 变化） */
  | 'program-banner'
  /** SessionList 删除确认态本体（§6.7 局部表面后行档入聚合，确认态聚合谓词开合） */
  | 'session-delete-confirm'
  /** workflow 浮层 agent 钻取抽屉（浮层子交互层——只在浮层开时存在，非阻塞、Esc 归编排器） */
  | 'agent-stream-drawer'
  /** 用量热力图 hover 提示层（teleport to body 的指针跟随提示，非阻塞、不消费 Esc） */
  | 'usage-heat-tooltip'
  /** 浮层壳（容器非模态，不入聚合——kind='excluded' 专用，旗标恒不参与） */
  | 'overlay-shell'

/**
 * 家族旗标组（§6.7 登记表「yieldsEsc / yields⌘W / shieldsView」三列）。
 * 命名注记：§6.7 原记 'yields⌘W'——⌘ 非 JS 标识符合法字符，字段名 ASCII 化 yieldsCmdW
 * （u-foundation 裁决，类型契约在 @taiji/core/domain/overlay）。
 */
export const MODAL_SURFACE_FAMILY_FLAGS: Record<ModalSurfaceFamily, ModalSurfaceFlags> = {
  // 全屏阻塞遮罩（遮罩盖满视口）：双键均让位（有未提交输入/阻塞交互）、无条件遮蔽 view
  'modal-token-z': { yieldsEsc: true, yieldsCmdW: true, shieldsView: 'unconditional' },
  'modal-dialog': { yieldsEsc: true, yieldsCmdW: true, shieldsView: 'unconditional' },
  'companion-band': { yieldsEsc: true, yieldsCmdW: true, shieldsView: 'unconditional' },
  'form-overlay': { yieldsEsc: true, yieldsCmdW: true, shieldsView: 'unconditional' },
  // 弹出层族：Esc 让位（reka 自行 dismiss，视觉最外层有递进）；⌘W 不让位（R4 双键拆分——
  // 弹层瞬态、reka 不以 ⌘W dismiss，让位即死键）；锚定弹出层按几何相交遮蔽 view
  'popover-layer': { yieldsEsc: true, yieldsCmdW: false, shieldsView: 'intersecting' },
  // 非阻塞横幅/通知：不消费 Esc（显示期 Esc 照常走层级序），仅几何相交时遮蔽 view
  'toast': { yieldsEsc: false, yieldsCmdW: false, shieldsView: 'intersecting' },
  'program-banner': { yieldsEsc: false, yieldsCmdW: false, shieldsView: 'intersecting' },
  // 行内两段确认态（§6.7 局部表面后行档）：Esc 让位（escCount 消费方在编排器后注册，
  // preventDefault 不可达，只能靠让位达成「Esc 只清确认态不动容器」）；⌘W 不让位
  // （无未提交输入、行内瞬态，让位即死键）；行内小面积不覆盖 view 显示矩形（'none'）
  'session-delete-confirm': { yieldsEsc: true, yieldsCmdW: false, shieldsView: 'none' },
  // workflow 浮层 agent 钻取抽屉：非阻塞子交互层（挂载随浮层开合，Esc 归编排器关浮层整体、
  // 抽屉随之消亡，无独立 Esc 消费）；右侧 452px 面板按几何相交遮蔽 view
  'agent-stream-drawer': { yieldsEsc: false, yieldsCmdW: false, shieldsView: 'intersecting' },
  // 指针跟随提示层：非阻塞、不消费 Esc（显示期 Esc 照常走层级序），pointer-events-none
  // 无几何遮蔽需求（'none'）
  'usage-heat-tooltip': { yieldsEsc: false, yieldsCmdW: false, shieldsView: 'none' },
  'overlay-shell': { yieldsEsc: false, yieldsCmdW: false, shieldsView: 'none' },
}

// ── 表面条目（§6.7 完备性判据：每个表面一行）────────────────────────────────────

/** z 基线锚：登记表 ↔ 全仓扫描的对账键（多重集按 (file, form, literal) → count 全等） */
export interface ModalSurfaceZAnchor { // oe-exempt:20261003:framework:类型契约先行——容器/编排/注册表契约层，D1 下游单元即为消费方 // oe-exempt:20261003:framework:聚合注册表契约——modal surface registry 数据契约，消费方为编排器与各表面单元
  /** 仓库根相对路径 */
  file: string
  /** z 字面形态（§6.7 三类字面形态 + CSS 声明形） */
  form: 'class-token' | 'class-token-calc' | 'class-raw' | 'inline-style' | 'css-decl'
  /** 字面量：token 名（'var(--z-modal)'）或裸数字（'1000'） */
  literal: string
  /** 同文件同字面量出现次数（AsyncErrorFallback overlay 态两分支同 class = 2） */
  count: number
}

export interface ModalSurfaceManifestEntry { // oe-exempt:20261003:framework:类型契约先行——容器/编排/注册表契约层，D1 下游单元即为消费方
  /** 表面 id（运行时注册键，registry.ts 校验） */
  id: string
  /** §6.7 登记表家族行（旗标组由此取，注册方不得自带旗标） */
  family: ModalSurfaceFamily
  /** 'member' 入聚合；'excluded' 仅登记不入聚合 */
  kind: 'member' | 'excluded'
  /** z 基线锚（无 z≥1000 字面量 = 空数组） */
  zAnchors: readonly ModalSurfaceZAnchor[]
  /** §6.7 登记依据（人读） */
  basis: string
}

export const MODAL_SURFACE_MANIFEST = [
  {
    id: 'settings-modal',
    family: 'modal-token-z',
    kind: 'member',
    zAnchors: [
      { file: 'packages/renderer/src/components/settings/SettingsModal.vue', form: 'class-token', literal: 'var(--z-modal)', count: 1 },
    ],
    basis: '§6.7 表：全屏阻塞遮罩；既有 window 级 Esc 兜底（defaultPrevented 先检后 preventDefault）',
  },
  {
    id: 'async-error-fallback-overlay',
    family: 'modal-token-z',
    kind: 'member',
    zAnchors: [
      { file: 'packages/renderer/src/components/ui/AsyncErrorFallback.vue', form: 'class-token', literal: 'var(--z-modal)', count: 2 },
    ],
    basis: '§6.7 表：AsyncErrorFallback overlay 态（两分支同 class 字面量，count=2）',
  },
  {
    id: 'search-modal',
    family: 'modal-dialog',
    kind: 'member',
    zAnchors: [
      { file: 'packages/ui/src/overlays/SearchModal.vue', form: 'class-token', literal: 'var(--z-modal)', count: 1 },
    ],
    basis: '§6.7 表：SearchModal（遮罩+面板全屏阻塞遮罩；z 已令牌化 --z-modal）',
  },
  {
    id: 'dialog-confirm',
    family: 'modal-dialog',
    kind: 'member',
    zAnchors: [
      { file: 'packages/ui/src/primitives/dialog/DialogContent.vue', form: 'class-token', literal: 'var(--z-modal)', count: 2 },
      { file: 'packages/ui/src/primitives/dialog/DialogContent.vue', form: 'class-token-calc', literal: 'calc(var(--z-modal)+1)', count: 2 },
      // mobile ShellToast（成功确认行压过 Sheet 面——层级裁决 2026-12-07，parity P2-A）
      { file: 'packages/mobile-renderer/src/views/ShellToast.vue', form: 'class-token-calc', literal: 'calc(var(--z-modal)+1)', count: 1 },
    ],
    basis: '§6.7 表：DialogContent 确认框族（遮罩 + 面板共享一组 z 三元，两种形态 variant 各取其一 = 每字面量 2 次）。elevated 档（calc(var(--z-modal)+1)）= 系统级提示弹窗压过同层 modal：同层平局 DOM 后序者胜，先挂载的审批弹窗会被后开的宿主弹窗整块遮盖——2026-11-10 插件权限批准弹窗被 provider 安装确认弹窗遮盖、审批门无时限致安装死锁后增设；+1 只压 modal 层，不进 --z-dialog(1100) 档（嵌套浮层 / ui-request band 语义不动）',
  },
  {
    id: 'companion-band',
    family: 'companion-band',
    kind: 'member',
    zAnchors: [
      { file: 'packages/ui/src/extension-host/CompanionBand.vue', form: 'inline-style', literal: 'calc(var(--z-dialog)+1)', count: 1 },
    ],
    basis: '§6.7 表：CompanionBand expanded 待决确认（inline zIndex calc(var(--z-dialog)+1) 高于 modal 与浮层壳——壳同用 z-dialog，同值平局 DOM 后序者胜会盖住本带，+1 消除平局）',
  },
  {
    id: 'form-overlay',
    family: 'form-overlay',
    kind: 'member',
    zAnchors: [],
    basis: '§6.7 表：FormOverlay（插件表单 Panel 内覆盖，无 z≥1000 字面量，可能带未提交输入）',
  },
  {
    id: 'popover-content',
    family: 'popover-layer',
    kind: 'member',
    zAnchors: [
      { file: 'packages/ui/src/primitives/popover/PopoverContent.vue', form: 'class-token', literal: 'var(--z-dialog)', count: 1 },
    ],
    basis: '§6.7 表：弹出层族（reka DismissableLayer——Esc 让位、⌘W 不让位；已收敛至 ui 包单一实现并令牌化 --z-dialog）',
  },
  {
    id: 'select-content',
    family: 'popover-layer',
    kind: 'member',
    zAnchors: [
      { file: 'packages/ui/src/primitives/select/SelectContent.vue', form: 'class-token', literal: 'var(--z-dialog)', count: 1 },
    ],
    basis: '§6.7 表：弹出层族（Select 下拉；已收敛至 ui 包单一实现并令牌化 --z-dialog）',
  },
  {
    id: 'session-item-context-menu',
    family: 'popover-layer',
    kind: 'member',
    zAnchors: [],
    basis: '§6.7 表：弹出层族（右键菜单；z 已降到 --z-popover:10，低于基线阈值 1000，不再持 ≥1000 锚）',
  },
  {
    id: 'toast-container',
    family: 'toast',
    kind: 'member',
    zAnchors: [
      { file: 'packages/renderer/src/components/ui/ToastContainer.vue', form: 'class-token', literal: 'var(--z-toast)', count: 1 },
    ],
    basis: '§6.7 表：ToastContainer（非阻塞通知，不入让位族、只入 view 遮蔽族；M7b 令牌化 --z-toast=2000）',
  },
  {
    id: 'overlay-shell',
    family: 'overlay-shell',
    kind: 'excluded',
    zAnchors: [
      { file: 'packages/renderer/src/components/panel/workflow-viz/overlay/OverlayShell.vue', form: 'class-token', literal: 'var(--z-dialog)', count: 1 },
      { file: 'packages/renderer/src/components/panel/workflow-viz/overlay/WorkflowVizOverlay.vue', form: 'class-token', literal: 'var(--z-dialog)', count: 1 },
    ],
    basis: '§6.7 末段：浮层壳自身不入聚合——它是容器不是模态，Esc 由编排器层级序管理，view 可见性受浮层内容切换/错误态支配（§7.4）。workspace 壳（WorkflowVizOverlay，testid overlay-root）与 plugin 内容载体壳（OverlayShell）同档 --z-dialog，内容 kind 互斥不叠显',
  },
  {
    id: 'agent-stream-drawer',
    family: 'agent-stream-drawer',
    kind: 'member',
    zAnchors: [],
    basis: '抽屉族已退役（overlay 重构：agent 对话改挂实例页右栏 AgentPane，clamp(400px,40%,640px) 列推开 DAG；AgentStreamDrawer/Guard 文件已删除）；壳内局部层叠不进 z 锚对账基线，无 z ≥1000 字面量',
  },
  {
    id: 'usage-heat-tooltip',
    family: 'usage-heat-tooltip',
    kind: 'member',
    zAnchors: [
      { file: 'packages/renderer/src/components/settings/usage/UsageHeatCalendar.vue', form: 'class-token', literal: 'var(--z-dialog)', count: 1 },
    ],
    basis: '指针跟随提示层：用量热力图 hover tooltip（teleport to body、pointer-events-none）；唯一宿主是设置弹窗（z-modal 1000 不透明全屏），原 z-40 恒被宿主盖死（提示层从未可见），提档 z-dialog 后浮于宿主之上、低于 toast',
  },
  {
    id: 'session-delete-confirm',
    family: 'session-delete-confirm',
    kind: 'member',
    zAnchors: [],
    basis: '§6.7 局部表面后行档：SessionList 删除确认态本体（N 个 SessionItem 后代确认态 / folderConfirmingCwd 聚合谓词）入聚合让位；禁绑 escCount 广播计数器',
  },
] as const satisfies readonly ModalSurfaceManifestEntry[]

/** 表面 id 联合类型（登记表即词表——新增表面先在本表登记再写注册代码） */
export type ModalSurfaceId = (typeof MODAL_SURFACE_MANIFEST)[number]['id']

const MANIFEST_BY_ID = new Map<string, ModalSurfaceManifestEntry>(
  MODAL_SURFACE_MANIFEST.map((entry) => [entry.id, entry as ModalSurfaceManifestEntry]),
)

/** 按 id 取旗标组（运行时注册校验与编排器查询共用；未登记 id 抛错——新增表面必须先入登记表） */
export function modalSurfaceFlags(id: ModalSurfaceId): ModalSurfaceFlags {
  const entry = MANIFEST_BY_ID.get(id)
  if (!entry) throw new Error(`modal-surface-registry: 未登记的表面 id '${id}'——先在 manifest.ts 登记（§6.7 完备性判据）`)
  return MODAL_SURFACE_FAMILY_FLAGS[entry.family]
}

/** 按 id 取登记条目（z 基线对账与编排器诊断共用） */
export function modalSurfaceEntry(id: ModalSurfaceId): ModalSurfaceManifestEntry {
  const entry = MANIFEST_BY_ID.get(id)
  if (!entry) throw new Error(`modal-surface-registry: 未登记的表面 id '${id}'——先在 manifest.ts 登记（§6.7 完备性判据）`)
  return entry as ModalSurfaceManifestEntry
}

/** 登记表是否收录该 id（运行时注册用布尔形态，抛错语义由 modalSurfaceFlags/Entry 承担） */
export function isModalSurfaceId(id: string): id is ModalSurfaceId {
  return MANIFEST_BY_ID.has(id)
}
