/**
 * Comment 域 —— comment.list / comment.execute WS 封装。
 */
import type {
  ArtifactKey,
  CommentCommand,
  CommentCommandResult,
  CommentThread,
  ThreadView,
} from '@zhushanwen/extension-protocol'
import { command } from '../request'

export type CommentListReply = {
  threads: Array<CommentThread & { orphan: boolean | 'unknown' }>
  views: Record<string, ThreadView>
  error?: { code: string; recover: string }
}

export async function list(sessionId: string, key?: ArtifactKey): Promise<CommentListReply> {
  return command('comment.list', { sessionId, ...(key !== undefined ? { key } : {}) })
}

export async function execute(sessionId: string, commandInput: CommentCommand): Promise<CommentCommandResult> {
  return command('comment.execute', { sessionId, command: commandInput })
}
