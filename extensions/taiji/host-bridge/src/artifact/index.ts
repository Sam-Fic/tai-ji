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
  ARTIFACT_FORMATS,
  ARTIFACT_KINDS,
  ARTIFACT_MARKER,
  ARTIFACT_TARGETS,
  PROVIDER_IDS,
  callMarkerRpc,
  formatChannelErrorText,
  isChannelErrorResult,
  isArtifactMarkerPayload,
  type GuiContext,
  type MarkerRpcResult,
} from '@zhushanwen/extension-protocol'
import { isTaijiGuiHost } from '@zhushanwen/pi-ext-kit/guards'
import { getLogger, setPiHandle } from '@zhushanwen/pi-ext-kit/logger'
import { ChannelRpcError, callHostBridgeOrFallback } from '@zhushanwen/extension-protocol/host-bridge'

const logger = getLogger('pi-artifact')

function toGuiCtx(ctx: ExtensionContext): GuiContext {
  return {
    mode: ctx.mode,
    hasUI: ctx.hasUI,
    ui: { select: ctx.ui.select as NonNullable<GuiContext['ui']>['select'] },
  }
}

async function callArtifactViaMarker(ctx: ExtensionContext, action: string, params: unknown): Promise<unknown> {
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

async function callArtifact(ctx: ExtensionContext, action: string, params: unknown): Promise<unknown> {
  if (!isArtifactMarkerPayload({ action, params })) {
    throw new Error(`artifact ${action}: params 不在契约形状内（核对 @zhushanwen/extension-protocol artifact marker 契约）`)
  }
  try {
    // 通道 READY 且声明 artifact 特性 → 直发 bridge 方法；否则旧 marker 通道（仅未发帧前的调用前选路）
    return await callHostBridgeOrFallback('artifact', `artifact.${action}`, params, () => callArtifactViaMarker(ctx, action, params))
  } catch (e) {
    if (e instanceof ChannelRpcError) {
      throw new Error(
        `artifact ${action} 被拒绝 [${e.code}] ${e.message}${e.hint !== undefined && e.hint !== '' ? ` 恢复动作：${e.hint}` : ''}`,
      )
    }
    throw e
  }
}

function toolReply(reply: unknown): { content: Array<{ type: 'text'; text: string }>; details: { reply: unknown } } {
  return { content: [{ type: 'text' as const, text: JSON.stringify(reply) }], details: { reply } }
}

const KeySchema = Type.Object({
  sessionId: Type.Optional(
    Type.String({
      description:
        'Session owning the artifact. Omit for the current session (the only safe value in normal use: another session id is rejected with ownership_mismatch).',
    }),
  ),
  providerId: Type.Union(PROVIDER_IDS.map((p) => Type.Literal(p)), {
    description:
      'Artifact provider id (closed set, same table as ArtifactKey): file for artifacts-tree files, canvas-graph for canvases, plan-document for plan documents.',
  }),
  artifactId: Type.String({
    description:
      'Provider-scoped artifact id. For the file provider this may be the entry path relative to the artifacts root (the runtime prefixes <sessionId>/ automatically).',
  }),
})

const kindSchema = Type.Union(ARTIFACT_KINDS.map((k) => Type.Literal(k)), {
  description:
    'Rendering/interaction semantic key (closed set). Determines which renderer the host uses; not the file format. Unknown values are rejected with manifest_invalid.',
})

const formatSchema = Type.Union(ARTIFACT_FORMATS.map((f) => Type.Literal(f)), {
  description:
    'Objective content format of the entry file (closed set). Omit to let the host infer it from the file extension.',
})

const targetSchema = Type.Union(ARTIFACT_TARGETS.map((t) => Type.Literal(t)), {
  description: 'Target device form factor the artifact is laid out for (closed set). Omit when the artifact is not device-specific.',
})

const DEFERRED_GUIDELINE = 'These four artifact_* tools are deferred: activate them via tool_search before calling.'

export default function artifactExtension(pi: ExtensionAPI): void {
  setPiHandle(pi)
  const tools = [
    {
      name: 'artifact_register',
      label: 'artifact_register',
      promptSnippet: "Register an artifact in this session's artifacts tree (path + kind) with its manifest sidecar",
      description:
        'Register an artifact living in the current session artifacts tree (path relative to the artifacts root, kind, optional format/target/title/supportingFiles). Validates the entry file exists in the tree, writes the manifest sidecar, and the artifact is then listed and rendered by its kind. Use it when a produced file under the session artifacts tree should be shown to the user as a typed artifact. Anti-patterns: never register a file outside the session artifacts tree (rejected with entry_out_of_scope — move it into the tree first); never hand-edit the manifest sidecar <entry>.artifact.json — change the manifest by re-calling artifact_register.',
      promptGuidelines: [
        DEFERRED_GUIDELINE,
        'Write the artifact file into the session artifacts tree first; registering a path that does not exist fails with not_found.',
        'kind/format/target come from their closed value tables — never invent a value, it is rejected with manifest_invalid.',
      ],
      parameters: Type.Object({
        path: Type.String({
          description:
            'Entry file path relative to the session artifacts root (POSIX; an absolute path inside the session artifacts tree is also accepted). Absolute paths outside the tree, `..` segments, backslashes and empty segments are rejected with entry_out_of_scope.',
        }),
        kind: kindSchema,
        format: Type.Optional(formatSchema),
        target: Type.Optional(targetSchema),
        title: Type.Optional(Type.String({ description: 'Human-readable title shown in the artifact list. Omit to use the file name.' })),
        supportingFiles: Type.Optional(
          Type.Array(Type.String(), {
            description:
              'Supporting files that belong to this artifact, each a path relative to the artifacts root (same path rules as path). Used for change attribution; any entry pointing outside the tree is rejected with supporting_file_out_of_scope.',
          }),
        ),
      }),
      action: 'register',
    },
    {
      name: 'artifact_present',
      label: 'artifact_present',
      promptSnippet: 'Present an artifact in the taiji review bench overlay',
      description:
        'Present an already-registered artifact in the taiji review bench overlay (ArtifactKey { providerId, artifactId }, key.sessionId omitted = current session; the file provider artifactId may be the entry path relative to the artifacts root). Best-effort broadcast (artifact.present); it does not write to disk. Anti-patterns: presenting an unregistered artifact fails with artifact_not_found — call artifact_register first; do not pass the artifact as a bare file path string, always use the ArtifactKey shape.',
      promptGuidelines: [
        DEFERRED_GUIDELINE,
        'Present only artifacts you already registered in this session (or that the session list already shows); otherwise call artifact_register first.',
      ],
      parameters: Type.Object({ key: KeySchema }),
      action: 'present',
    },
    {
      name: 'artifact_comments_list',
      label: 'artifact_comments_list',
      promptSnippet: "List pending-response comment threads on this session's artifacts",
      description:
        'List comment threads awaiting an agent response for this session (optionally filtered to one artifact by ArtifactKey). Returns only threads whose ThreadView.pendingResponse is true, with their thread_id. Call it when the user asks about artifact feedback or before responding to a thread. Anti-patterns: do not guess thread ids — read them from this list; do not pass a key with another session id (ownership_mismatch).',
      promptGuidelines: [
        DEFERRED_GUIDELINE,
        'Use this list to obtain thread_id before calling artifact_comment_respond when several applying threads may exist.',
      ],
      parameters: Type.Object({
        key: Type.Optional(
          Type.Object(
            {
              sessionId: Type.Optional(
                Type.String({ description: 'Session owning the artifact. Omit for the current session.' }),
              ),
              providerId: Type.Union(PROVIDER_IDS.map((p) => Type.Literal(p)), {
                description: 'Artifact provider id (closed set): file / canvas-graph / plan-document.',
              }),
              artifactId: Type.String({
                description: 'Provider-scoped artifact id; for the file provider the entry path relative to the artifacts root is accepted.',
              }),
            },
            {
              description:
                'Optional ArtifactKey filter: restrict the listing to one artifact. Omit to list pending threads across all artifacts in this session.',
            },
          ),
        ),
      }),
      action: 'comments_list',
    },
    {
      name: 'artifact_comment_respond',
      label: 'artifact_comment_respond',
      promptSnippet: 'Respond to a pending artifact comment thread (adopted | rejected) — the only exit from applying',
      description:
        'Respond to a pending comment thread (verdict adopted | rejected, optional note). thread_id omitted = the unique applying thread in the current session (0 -> thread_not_found, more than 1 -> ambiguous_thread, in which case call artifact_comments_list and pass thread_id explicitly). This is the only exit from the applying state. Anti-patterns: do not omit thread_id when several threads are applying; do not answer a thread that is not in the applying state (invalid_transition).',
      promptGuidelines: [
        DEFERRED_GUIDELINE,
        'This is the only exit from applying: every applying thread must be answered explicitly with adopted or rejected.',
        'Never guess thread_id: call artifact_comments_list first and use a thread_id it returned.',
      ],
      parameters: Type.Object({
        thread_id: Type.Optional(
          Type.String({
            description:
              'Thread to respond to, as returned by artifact_comments_list. Omit only when exactly one thread is applying in this session (0 -> thread_not_found, more than 1 -> ambiguous_thread).',
          }),
        ),
        verdict: Type.Union([Type.Literal('adopted'), Type.Literal('rejected')], {
          description: 'adopted accepts the comment and moves the thread out of applying; rejected declines it with the optional note as the reason.',
        }),
        note: Type.Optional(
          Type.String({ description: 'Free-text response to the reviewer; state the reason when verdict is rejected.' }),
        ),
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
      promptGuidelines: [...def.promptGuidelines],
      parameters: def.parameters,
      async execute(_id: string, params: Static<typeof def.parameters>, _signal, _onUpdate, ctx: ExtensionContext) {
        // 非 GUI 宿主显式 unsupported_capability（判据 9：与 session-core 端口错误同构形态
        // `[code] scope message 👉 recover`；工具报错通道只有 message，code 以文案前缀承载）
        if (!isTaijiGuiHost(ctx)) {
          throw new Error(
            `[unsupported_capability] ${def.name} requires the taiji GUI host (runtime marker channel unavailable) 👉 open this session in the taiji GUI app to use artifact tools`,
          )
        }
        const reply = await callArtifact(ctx, def.action, params)
        return toolReply(reply)
      },
    })
  }
}
