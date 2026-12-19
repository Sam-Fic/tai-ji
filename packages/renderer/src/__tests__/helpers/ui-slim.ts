/**
 * @taiji/ui 瘦入口 shim（仅测试侧 alias；生产构建与 typecheck 不经此文件）。
 *
 * 为什么：ui 顶层 barrel（ui/src/index.ts）`export *` 链 = primitives + features/chat +
 * features/new-task + overlays + lib，~200+ 模块闭包（含几十个 SFC）。渲染器 60+ 文件
 * 只为个别小符号（`{ Turn }` / `{ Button }` / `{ bytesToBase64 }`）import 裸 '@taiji/ui'，
 * 每个测试文件装载整棵 barrel——vitest 单 vite server 串行服务模块请求，barrel 是
 * renderer 全量轮墙钟的最大单点请求源（A/B 数据见 .tmp 与本文件 git 历史）。
 *
 * 机制（对齐 reka-ui-slim.ts 先例）：本文件逐符号从具体源文件 re-export；vitest.config.ts
 * 用正则精确命中裸 '@taiji/ui'（子路径 '@taiji/ui/features/settings' 等维持目录前缀改写，
 * 不经本文件）。模块身份与直连一致（同一源文件 = 同一模块 id），instance 单例语义不变。
 *
 * **维护契约（fail-fast）**：renderer / ui 源码或测试新增从 '@taiji/ui' 裸入口 import 的符号而
 * 本文件未导出时，import 期即报错（不存在静默降级）——按报错补一行同形 re-export 即可。
 * 符号面单源 = renderer/src ∪ ui/src（ui 组件自引 barrel 的符号同样经本 alias 解析）∪
 * renderer 测试裸入口 import。删除 ui 导出时对应行随之失效（tsc/vitest 红），顺手清理。
 * 不要把整棵域 index 拉进来（如 `export * from '../../ui/src/features/chat'`）——那等于恢复 barrel。
 */

// ── primitives（reka 原语封装，re-export 自各自子目录 index）──
export {
  ConfirmDialog,
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '../../../../ui/src/primitives/dialog'
export { HoverCopy, HoverCard, HoverCardContent, HoverCardTrigger } from '../../../../ui/src/primitives/hover-card'
export { default as InlineNotice } from '../../../../ui/src/primitives/inline-notice/InlineNotice.vue'
export { Input } from '../../../../ui/src/primitives/input'
export {
  Popover,
  PopoverActionItem,
  PopoverAnchor,
  PopoverClose,
  PopoverContent,
  PopoverTrigger,
  PopoverTriggerButton,
} from '../../../../ui/src/primitives/popover'
export {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from '../../../../ui/src/primitives/select'
export { Textarea } from '../../../../ui/src/primitives/textarea'
export { Checkbox } from '../../../../ui/src/primitives/checkbox'
export { Label } from '../../../../ui/src/primitives/label'
export { Switch } from '../../../../ui/src/primitives/switch'
export { Tooltip, TooltipContent, TooltipTrigger } from '../../../../ui/src/primitives/tooltip'
export { Button, buttonVariants, type ButtonVariants } from '../../../../ui/src/primitives/button'

// ── primitives（overlay-drawer 方案 C 新增消费面：段控 / 状态体 / 头行 / 布局原语）──
export { SegmentedControl, type SegmentedOption } from '../../../../ui/src/primitives/segmented-control'
export { EmptyState } from '../../../../ui/src/primitives/empty-state'
export { StatusDot, type StatusDotStatus } from '../../../../ui/src/primitives/status-dot'
export { StatusPill, type StatusPillTone } from '../../../../ui/src/primitives/status-pill'
export { PaneHead } from '../../../../ui/src/primitives/pane-head'
export { InspectorHead } from '../../../../ui/src/primitives/inspector-head'
export { DetailSurface } from '../../../../ui/src/primitives/detail-surface'

// ── features/chat（chat 域展示组件 + deps token + 纯工具）──
export { default as Turn } from '../../../../ui/src/features/chat/Turn.vue'
export { default as TurnRail } from '../../../../ui/src/features/chat/TurnRail.vue'
export { default as SystemNotice } from '../../../../ui/src/features/chat/SystemNotice.vue'
export { default as MarkdownRenderer } from '../../../../ui/src/features/chat/MarkdownRenderer.vue'
export { default as MermaidRenderer } from '../../../../ui/src/features/chat/MermaidRenderer.vue'
export { default as BashOutputBlock } from '../../../../ui/src/features/chat/BashOutputBlock.vue'
export { default as TruncatedHistoryBar } from '../../../../ui/src/features/chat/TruncatedHistoryBar.vue'
export { default as AmbiguousFilePopover } from '../../../../ui/src/features/chat/AmbiguousFilePopover.vue'
export { ChatViewDepsKey, type ChatViewDeps } from '../../../../ui/src/features/chat/chat-view-deps'
export {
  BLOCK_ICON_CLASS,
  BLOCK_ICON_LUCIDE,
  getBlockIcon,
  type BlockIconKind,
} from '../../../../ui/src/features/chat/block-icon'
export { formatDuration, formatDurationHms } from '../../../../ui/src/features/chat/format-utils'
export { type IncrementalMarkdownCache, type IncrementalMarkdownResult, type MarkdownSegment } from '../../../../ui/src/features/chat/markdown-types'
export { railMemoFor, resetRailFreezeSlot } from '../../../../ui/src/features/chat/rail-turn-memo'
export { toolArgFieldText } from '../../../../ui/src/features/chat/process-aggregate/tool-arg-summary'
export { SLASH_ICON_COMPONENTS } from '../../../../ui/src/features/chat/slash-icons'

// ── features/new-task（跨端共享组件 + deps token + 纯逻辑）──
export { NewTaskDepsKey, type NewTaskDeps } from '../../../../ui/src/features/new-task/new-task-deps'
export { BranchSelectPopover, CreateBranchModal, CreateWorktreeModal, DirSelectPopover, PresetSelectChip, ProjectSelectChip } from '../../../../ui/src/features/new-task'
export { dirNameOf } from '../../../../ui/src/features/new-task/logic/path'
export { useFlatListNav } from '../../../../ui/src/features/new-task/composables/useFlatListNav'

// ── overlays / lib / 模态表面注册桥 ──
export { default as SearchModal } from '../../../../ui/src/overlays/SearchModal.vue'
export { bytesToBase64 } from '../../../../ui/src/lib/base64'
export { findByBasename, collectBasenames, collectFilePaths } from '../../../../ui/src/lib/file-basename'
export { cn } from '../../../../ui/src/lib/utils'
export { contributionIconComponent, contributionIconComponentByKey } from '../../../../ui/src/lib/contribution-icons'
export { MODAL_SURFACE_REGISTRAR_KEY, type UiModalSurfaceRegistration } from '../../../../ui/src/modal-surface-registrar'

// UI_PACKAGE_NAME（barrel 唯一无源依赖导出，原样字面量）
export const UI_PACKAGE_NAME = '@taiji/ui'
