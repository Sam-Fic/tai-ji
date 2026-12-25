/**
 * WorkflowNextActionReplyIo port —— workflow-next 控制面回执文件 IO 缝（C-comm-03：services 层
 * IO 须经 port）。
 *
 * infra 实装 = infra/workflow-next/action-reply-io.ts（回执目录预建 / 读回执全文 / 删回执文件）。
 * 实现必须原样抛出 fs 错误（services 侧按 ENOENT 分形：缺失回执 → workflow_action_reply_missing；
 * 清理 best-effort 忽略 ENOENT）。生产绑定在组合根 index.ts 构造控制面时注入本工厂返回值。
 */
export interface WorkflowNextActionReplyIo { // oe-exempt:20261222:framework:回执文件 IO 端口（DI 缝；infra 实装 + 组合根注入）
  /** 回执目录幂等预建（mkdir -p）。 */
  ensureRepliesDir(repliesDir: string): void
  /** 读回执文件全文（不存在/IO 失败抛原生 fs 错误，由调用方分形）。 */
  readReplyText(replyPath: string): string
  /** 删单个回执文件（不存在抛 ENOENT，由调用方 best-effort 忽略）。 */
  unlinkReply(replyPath: string): void
}
