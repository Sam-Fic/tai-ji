/**
 * shared/file-changed.ts — `file:changed` 失效提示帧载荷 DTO（realtime-file-refresh 设计实体 E1）。
 *
 * Server→Client 广播帧：runtime CwdWatcher 观测 session cwd 的 fs 事件，按 IO 轮次合帧后
 * 经 messageBus.publish(sessionId, msg) 定向推给 observe 了该 cwd 的每个 session。
 *
 * 契约约束（字段即约束）：
 * - `sessionId` 必带（AGENTS.md 规则 7：缺失的消息应被前端忽略）；
 * - 只带 type / path，**不带文件内容**（ADR-0097 拉为主：推只是性能提示，允许丢失，
 *   内容由消费方重拉既有 RPC 取得——帧内塞内容即第二真值通道）；
 * - `type` 沿用 fs.watch 词汇但**仅作提示不作语义**：darwin 实测文件内容修改也报
 *   `rename`（fact-check I-01 ②），`rename` ≠ 「条目增删改名」。三类消费方（树 / 预览 /
 *   git 面）一律按 path 裁决，不得按 type 分支；
 * - `path` 相对 cwd（fs.watch recursive 的 filename 形态，与 FileNode.path 同基）；
 * - `all: true` = 本轮路径数超 FILE_CHANGED_PATH_LIMIT 折叠为全量失效提示，changes
 *   省略——消费方对全部可见面重拉（上限保证单帧体积有界，设计非功能项「合帧有界」）。
 *
 * 帧型名 'file:changed' 登记在 ./protocol.ts（ServerMessageType 联合 + ServerMessageMapBase 载荷，
 * 冒号 camelCase 与 `backgroundTask:updated` 同族命名规则）；本文件只放载荷形状与上限常量。
 *
 * 接线层级：[port] 类型定义（无方法体）。
 */

/** 事件类型词汇（fs.watch 的 eventType 取值；仅作提示）。 */
export type FileChangedType = 'rename' | 'change'

/** 单条失效路径。 */
export interface FileChangedChange { // oe-exempt:20261215:framework:WS 协议载荷 DTO（runtime 构造 / renderer 消费两侧契约）
  type: FileChangedType
  /** 相对 session cwd 的路径（'/' 分隔，无前导斜杠；目录项与文件项同形） */
  path: string
}

/** all:true 的原因词表（当前唯一值；留作扩展位，消费方不按值分支）。 */
export type FileChangedAllReason = 'overflow'

/** `file:changed` 帧载荷。 */
export interface FileChangedPayload { // oe-exempt:20261215:framework:WS 协议载荷 DTO（runtime 构造 / renderer 消费两侧契约）
  sessionId: string
  /** 本轮去重后的失效路径集；all=true 时为空数组 */
  changes: FileChangedChange[]
  /** true = 路径集超上限折叠，changes 为空数组（不省略），消费方对全部可见面重拉 */
  all?: boolean
  /** all:true 的原因 */
  reason?: FileChangedAllReason
}

/**
 * 单帧路径上限：超过即折叠为 all:true。fs.watch 递归在 monorepo 仓 install / checkout
 * 时单轮可达数百路径（fact-check I-02：checkout 200 文件首帧 120 路径），上限保证帧体积
 * 与 renderer 侧重拉裁决成本有界；折叠后消费方全量重拉可见面，正确性不受影响。
 */
export const FILE_CHANGED_PATH_LIMIT = 1000
