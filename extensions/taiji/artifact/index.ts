/**
 * @zhushanwen/pi-artifact —— artifact 工具面（register / present / comments_list / comment_respond）。
 *
 * 四个工具全部 exposure:"deferred"，经 ARTIFACT_MARKER select 通道挂起，由 runtime
 * ArtifactFeatureMessageHandler 处理并回写 select value JSON。marker 不传 timeout
 * （ADR-0190：任务级无墙钟超时）。工具名全部 snake_case。
 */
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import { Type, type Static } from 'typebox'
import {
  ARTIFACT_MARKER,
  callMarkerRpc,
  formatChannelErrorText,
  isChannelErrorResult,
  isArtifactMarkerPayload,
  type GuiContext,
  type MarkerRpcResult,
} from '@zhushanwen/extension-protocol'
import { isTaijiGuiHost } from '@zhushanwen/pi-ext-guards'
import { getLogger, setPiHandle } from '@zhushanwen/pi-extension-logger'

const logger = getLogger('pi-artifact')

function toGuiCtx(ctx: ExtensionContext): GuiContext {
  return {
    mode: ctx.mode,
    hasUI: ctx.hasUI,
    ui: { select: ctx.ui.select as NonNullable<GuiContext['ui']>['select'] },
  }
}

async function callArtifact(ctx: ExtensionContext, action: string, params: unknown): Promise<unknown> {
  if (!isArtifactMarkerPayload({ action, params })) {
    throw new Error(`artifact ${action}: params 不在契约形状内（核对 @zhushanwen/extension-protocol artifact marker 契约）`)
  }
  const result: MarkerRpcResult = await callMarkerRpc(toGuiCtx(ctx), ARTIFACT_MARKER, JSON.stringify({ action, params }), {
    log: (msg, detail) => logger.error(`[artifact] ${msg}`, { ...detail, action }),
  })
  if (!result.ok) {
    throw new Error(
      result.reason === 'non-json'
        ? `artifact ${action}: non-JSON response from runtime (protocol mismatch — redeploy same-version runtime + extension).`
        : `artifact ${action}: cancelled or channel error.`,
    )
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(result.value)
  } catch (e) {
    throw new Error(`artifact ${action}: 应答不是合法 JSON — ${e instanceof Error ? e.message : String(e)}`)
  }
  if (isChannelErrorResult(parsed)) throw new Error(formatChannelErrorText(parsed))
  if (typeof parsed === 'object' && parsed !== null && (parsed as Record<string, unknown>).error !== undefined) {
    const err = (parsed as Record<string, unknown>).error as Record<string, unknown>
    const code = typeof err.code === 'string' ? err.code : 'artifact_error'
    const msg = typeof err.message === 'string' ? err.message : ''
    const recover = typeof err.recover === 'string' ? err.recover : ''
    throw new Error(`artifact ${action} 被拒绝 [${code}] ${msg}${recover !== '' ? ` 恢复动作：${recover}` : ''}`)
  }
  return parsed
}

function toolReply(reply: unknown): { content: Array<{ type: 'text'; text: string }>; details: { reply: unknown } } {
  return { content: [{ type: 'text' as const, text: JSON.stringify(reply) }], details: { reply } }
}

const KeySchema = Type.Object({
  sessionId: Type.Optional(Type.String()),
  providerId: Type.String(),
  artifactId: Type.String(),
})

export default function artifactExtension(pi: ExtensionAPI): void {
  setPiHandle(pi)
  const tools = [
    {
      name: 'artifact_register',
      label: 'artifact_register',
      promptSnippet: "Register an artifact in this session's artifacts tree (path + kind) with its manifest sidecar",
      description:
        'Register an artifact in the current session artifacts tree (path relative to artifacts root, kind, optional format/target/title/supportingFiles). Writes the manifest sidecar; the artifact is then listed and rendered by its kind.',
      parameters: Type.Object({
        path: Type.String(),
        kind: Type.String(),
        format: Type.Optional(Type.String()),
        target: Type.Optional(Type.String()),
        title: Type.Optional(Type.String()),
        supportingFiles: Type.Optional(Type.Array(Type.String())),
      }),
      action: 'register',
    },
    {
      name: 'artifact_present',
      label: 'artifact_present',
      promptSnippet: 'Present an artifact in the taiji review bench overlay',
      description:
        'Present an artifact in the taiji review bench overlay ({ key: { providerId, artifactId } }; key.sessionId omitted = current session; file provider artifactId may be the entry path relative to the artifacts root). Best-effort: emits artifact.present.',
      parameters: Type.Object({ key: KeySchema }),
      action: 'present',
    },
    {
      name: 'artifact_comments_list',
      label: 'artifact_comments_list',
      promptSnippet: "List pending-response comment threads on this session's artifacts",
      description:
        'List pending-response comment threads for this session (optionally filtered by ArtifactKey). Returns only threads whose ThreadView.pendingResponse is true.',
      parameters: Type.Object({ key: Type.Optional(KeySchema) }),
      action: 'comments_list',
    },
    {
      name: 'artifact_comment_respond',
      label: 'artifact_comment_respond',
      promptSnippet: 'Respond to a pending artifact comment thread (adopted | rejected) — the only exit from applying',
      description:
        'Respond to a pending comment thread (verdict adopted | rejected, optional note). thread_id omitted = the unique applying thread in the current session (0 -> thread_not_found, >1 -> ambiguous_thread). This is the only automatic exit from applying.',
      parameters: Type.Object({
        thread_id: Type.Optional(Type.String()),
        verdict: Type.Union([Type.Literal('adopted'), Type.Literal('rejected')]),
        note: Type.Optional(Type.String()),
      }),
      action: 'comment_respond',
    },
  ] as const

  for (const def of tools) {
    pi.registerTool({
      name: def.name,
      label: def.label,
      exposure: 'deferred',
      promptSnippet: def.promptSnippet,
      description: def.description,
      parameters: def.parameters,
      async execute(_id: string, params: Static<typeof def.parameters>, _signal, _onUpdate, ctx: ExtensionContext) {
        if (!isTaijiGuiHost(ctx)) throw new Error(`${def.name} requires the taiji GUI host (runtime marker channel unavailable)`)
        const reply = await callArtifact(ctx, def.action, params)
        return toolReply(reply)
      },
    })
  }
}
