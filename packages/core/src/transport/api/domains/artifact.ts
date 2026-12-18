/**
 * Artifact 域 —— artifact.ticket / artifact.list WS 封装。
 */
import type { ArtifactRef } from '@zhushanwen/extension-protocol'
import { command } from '../request'

/**
 * 签发产物端点票据。
 */
export async function ticket(sessionId: string): Promise<{ ticket: string; expiresAt: number }> {
  return command('artifact.ticket', { sessionId })
}

export type ArtifactListReply = {
  artifacts: ArtifactRef[]
  diagnostics: Array<{
    providerId: string
    reconcileError?: { code: string; message: string; recover: string }
  }>
}

export async function list(sessionId: string): Promise<ArtifactListReply> {
  return command('artifact.list', { sessionId })
}
