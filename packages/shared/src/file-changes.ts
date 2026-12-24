/**
 * Flow-2 代码变更审查数据契约（FileChanges 通道）——自 message.ts 拆出（max-lines 纪律），
 * 经 message.ts 转发导出保持全部既有 import 路径不变。
 *
 * 依据：docs/architecture/v3-specs/flow-2-code-review/spec.md（§S3 变更集聚合 + §状态机·变更集卡）
 *      （v3 重建审计档案 wave-W11/W14 已随 .v3-audit/ 清理，需求追溯见 git 历史）
 * 本契约只定义类型，runtime 解析方案见 ADR-0024，chat store 数据流由 flow-2 完整实施落地。

// 依据：docs/architecture/v3-specs/flow-2-code-review/spec.md（§S3 变更集聚合 + §状态机·变更集卡）
//      （v3 重建审计档案 wave-W11/W14 已随 .v3-audit/ 清理，需求追溯见 git 历史）
// 本契约只定义类型，runtime 解析方案见 ADR-0024，chat store 数据流由 flow-2 完整实施落地。

/**
 * 单个文件的变更状态。映射 pi 工具语义 + git A/M/D/U：
 * - write 新建文件 → added；覆盖既有文件 → modified
 * - edit 永远 → modified
 * - bash 驱动的删除/移动 → deleted（需 git 对账判定，见 ADR-0024）
 * - unmerged → git 冲突态
 *
 * 与 git.ts GitFileStatus 是两个词表、不共用：后者面向 git.status 全量派生视图，多
 * renamed/untracked 两值——file_changes 通道只消费 pi 工具语义面，不收 renamed/untracked。
 */
export type FileChangeStatus = 'added' | 'modified' | 'deleted' | 'unmerged'

/**
 * 单个文件的变更记录。挂在 assistant message 上（见 Message.fileChanges）。
 * filePath 为相对工作根的路径（pi write/edit 工具 args.path 已 resolveToCwd 归一）。
 * addLines/delLines 为可选：edit 工具可从 details.patch 解析；write 新文件无基线 diff，
 * bash 改动需 git 对账才有，故非必填。
 */
export interface FileChange { // oe-exempt:20261224:framework:SDK 契约接口——跨包协议载体（变更集卡通道），接口先立、单实现常态
  filePath: string
  status: FileChangeStatus
  addLines?: number
  delLines?: number
}

/**
 * 变更集卡 5 态状态机（flow-2 spec §状态机·变更集卡）。
 * accumulating：agent 仍在改，文件数实时增长（带 loading 指示）
 * ready：agent 完成回合，等待用户审查
 * partially-reviewed：部分文件已 accept/reject
 * resolved：全部处理完，变更集卡折叠
 * superseded：agent 又改了一轮，旧变更集折叠归档
 */
export type ChangeSetStatus = 'accumulating' | 'ready' | 'partially-reviewed' | 'resolved' | 'superseded'
