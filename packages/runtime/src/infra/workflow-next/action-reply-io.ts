/**
 * workflow-next 控制面回执文件 IO 的 fs 实装（infra 层）：回执目录预建（mkdir -p）、读回执全文、
 * 删回执文件。回执契约见 services/workflow-next/control.ts 类头。services 侧只持
 * WorkflowNextActionReplyIo 接口、由组合根注入本工厂返回值（C-comm-03：services 层零 node:fs）。
 */
import { mkdirSync, readFileSync, unlinkSync } from 'node:fs'

import type { WorkflowNextActionReplyIo } from '../../services/ports/workflow-next-action-reply-io.js'

export function createWorkflowNextActionReplyIo(): WorkflowNextActionReplyIo {
  return {
    ensureRepliesDir: (repliesDir) => {
      mkdirSync(repliesDir, { recursive: true })
    },
    readReplyText: (replyPath) => readFileSync(replyPath, 'utf8'),
    unlinkReply: (replyPath) => {
      unlinkSync(replyPath)
    },
  }
}
