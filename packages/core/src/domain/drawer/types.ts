/**
 * drawer 域类型 —— @taiji/core 平台无关内核（headless）的 drawer 域类型归位。
 *
 * 定位：p3-strangler-domains::drawer 的 W1 类型迁移，承接架构文档 §10.2
 * （旧层 → core/domain/* 映射：renderer composables/features/useSideDrawer.ts 的
 * 抽屉 tab 枚举 / OpenDrawerOptions / DrawerControlState 迁移至此）。
 *
 * 迁移过渡期（旧 SideDrawer 未删）：renderer 侧 useSideDrawer.ts 改为 re-export 兼容层，
 * 本文件为 SSOT；旧调用方（SideDrawer.vue / useDrawerWidgetBuffers 等）经兼容层 import
 * 类型，零改动。
 *
 * 零 DOM 约束：core tsconfig 未配置 DOM lib，本文件为纯类型定义，不引入 DOM/浏览器 API 类型。
 */

/** 右抽屉 tab 位（容器扩展点统一设计 §7.2「容器类型去枚举」）：从编译期联合降为开放字符串。
 * 去枚举原因：tab 位是 ContentSlotRegistry 的开放容器位（插件声明 drawer.tab 后派生出新成员，
 * 封闭联合无法表达）；终态成员集合由运行时已知值常量 + 注册表派生视图承接，内置 8 员 =
 * RIGHT_DRAWER_TAB_IDS（git 变更集 / files 文件 / subagent 子代理只读对话流 / bashTask 后台命令详情
 * / plan 计划文档 / btw 旁路线 / trace session-trace 条目详情 / toolCall 工具调用）。
 * 旧 doc/detail 入口与 activeTab 由 coordination / content-slots 归一为 files（不保留独立 tab 位）。
 * workflow 不入右抽屉（[2026-10-19 用户裁决] drawer workflow tab 删除，workflow 唯一入口 =
 * 浮层，见 OVERLAY_REGISTRY）；terminal 迁底抽屉、browser 走浮层（§7.6）。
 * 打开参数（OpenDrawerOptions）= 定位参数三键（commandName / filePath / recordId，均为可选，
 * 与内容 tab 先例同构扩展）；自动打开经 ADR-0053 per-session pendingOpen
 * 语义（renderer 接线，core 只持 tab 位标识）。 */
export type RightDrawerTab = string

/** 右抽屉内置 tab 已知值（§7.2「保留一组已知值常量供校验与内置项使用」；成员序 =
 * RIGHT_DRAWER_REGISTRY 声明序，插入位 tab 的运行时校验以本表为准）。 */
export const RIGHT_DRAWER_TAB_IDS = [
  'git',
  'files',
  'subagent',
  'bashTask',
  'plan',
  'btw',
  'trace',
  'toolCall',
] as const

/** tab 位是否为右抽屉内置已知值（去枚举后的成员校验入口：terminal/browser/workflow 等
 * 非内置位返回 false——编译期联合负向锚的运行时承接）。 */
export function isKnownRightDrawerTab(tab: string): tab is RightDrawerTab {
  return (RIGHT_DRAWER_TAB_IDS as readonly string[]).includes(tab)
}

/** drawer open 的可选参数：打开时指定要展示的 slash 命令名（files tab 文档条目）/ 文件路径（files tab 文件条目）/
 *  subagent 记录 id（subagent tab 定位键，D3——与 commandName/filePath 同构的定位参数） */
export interface OpenDrawerOptions { // oe-exempt:20261003:framework:类型契约先行——容器契约层声明，D1 下游单元即为消费方
  /** files tab 当前展示的命令名（如 '/commit'），CommandDocPanel 据此 + commandStore/skills 解析文档 */
  commandName?: string
  /** files tab 打开后立即展示的文件路径（变更集卡点击文件行时传入，强制 diff 模式） */
  filePath?: string
  /** subagent tab 定位键（D3）：打开时经 openSubagent 编排选中该 record 的对话流
   *  （virtualId = subagent:<mainSid>:<recordId>，mainSid = drawer 域绑定的焦点会话）；
   *  无对应记录时落 subagent 默认标签页 + 一行 warning（不弹错不打断） */
  recordId?: string
  /** toolCall tab 定位键（2026-11-28 过程卡单步详情进右抽屉）：打开时经 selectToolCall 编排写
   *  选中态（面板按 id 从 chat store 现查）；缺省 = 仅切 tab（未选中走空态） */
  toolCallId?: string
  /** toolCall tab：打开时刻过程卡窗口内的工具步 id 序（面板头行 ‹ › 步进依据；缺省保留已有快照） */
  toolCallSiblingIds?: readonly string[]
}

/** per-session 控制态（ADR-0053 Map 分区）。
 * [display-containers §6.6①/③ W0 还债] 收窄为容器控制态两字段：选中态字段
 * （selectedSubagentId/selectedBackgroundTaskId/selectedBtwSessionId）
 * 迁出至 selection/ 各内容域分区（各回各的内容域）；死状态 docked 全链删除（§7.6）。 */
export interface DrawerControlState { // oe-exempt:20261003:framework:类型契约先行——容器契约层声明，D1 下游单元即为消费方
  isOpen: boolean
  activeTab: RightDrawerTab
}

/** openSubagent 的参数（D3/D4：drawer SubagentTab 复用 MessageStream，virtualId 由调用方算好传入） */
export interface OpenSubagentOptions { // oe-exempt:20261003:framework:类型契约先行——容器契约层声明，D1 下游单元即为消费方
  /** subagent 虚拟 id（subagentVirtualId/agentCallVirtualId 算好的字符串），core 不感知 id 结构，原样存为 selectedSubagentId */
  virtualId: string
}
