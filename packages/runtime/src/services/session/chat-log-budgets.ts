/**
 * chat-log filelog 域容量上界（prune 修复引入：A2-4 快照预算 / B6-3 segments 写入上界）。
 *
 * 落位说明：消费方全部在 runtime session 域（file-log-service 快照裁剪、attachment-store
 * segments 写入口），而 packages/shared/src/constants.ts 是 chat-log-filelog 任务根的禁改
 * 文件（ENV_WHITELIST_PREFIXES SSOT，static-scan F-S1 锁定）——常量随消费方落位，不进
 * shared barrel。出站告警档（OUTBOUND_FRAME_WARN_BYTES）仍以 shared 为单一来源，仅 import。
 */
import { OUTBOUND_FRAME_WARN_BYTES } from '@taiji/shared'

/**
 * chat-log 快照 fileChanges 段累计预算（[prune A2-4] 对齐 notice 段形态）：变更集记录随
 * 会话龄只增，无预算的快照 reply 体积线性增长。复用出站告警档；被裁记录保留在尾读器
 * 内存（确认前沿之外的后续快照仍可送达），与 notice 段同一「裁剪 + 诊断」语义。
 */
export const CHAT_LOG_SNAPSHOT_FILE_CHANGES_BUDGET_BYTES: number = OUTBOUND_FRAME_WARN_BYTES

/**
 * session.writeSegments 写入上界（[prune B6-3]，对齐 notice.append 预算形态）：
 * sidecar 是渲染端可控输入——单条超限在写入口显式拒绝（不截断）；累计条数 / 累计
 * 字节超限 drop-oldest 淘汰最旧条目（[prune RV-10]，RPC 回执带 evicted 条数）。
 * 快照装配读侧同受此约束（sidecar 解析体积有界 + 按 mtime+size 缓存）。
 */
/** 单条 segments 条目序列化上限（64KB，与 notice.append text 同档）。 */
// eslint-disable-next-line no-magic-numbers -- 写入口容量上限，校准依据见上方 JSDoc
export const SEGMENTS_WRITE_ENTRY_MAX_BYTES: number = 64 * 1024
/** sidecar 累计条目上限（512 条：每条结构化消息一条，超出 drop-oldest 淘汰最旧）。 */
export const SEGMENTS_SIDECAR_MAX_ENTRIES: number = 512
/** sidecar 累计字节上限（4MB：与快照 fileChanges 段预算同量级）。 */
// eslint-disable-next-line no-magic-numbers -- 写入口容量上限，校准依据见上方 JSDoc
export const SEGMENTS_SIDECAR_MAX_BYTES: number = 4 * 1024 * 1024
