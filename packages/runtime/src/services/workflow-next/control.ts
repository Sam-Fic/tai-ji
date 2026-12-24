/**
 * workflow-next 控制面（B6 切流终态 + 同步结果回执）：session.workflowAction 四动词
 * stop / discard / resume / setModel——经 client.prompt("/workflows <verb> ... --__req <id>")
 * 薄转发到该会话 pi 的扩展 slash command（命令轮无模型调用），prompt resolve 后同步读一次
 * `<sessionDir>/workflow/action-replies/<requestId>.json` 执行结果回执并删除（对齐
 * SessionRecords.subagentAction 的同步读回执先例，零 fs.watch 永久挂死面）。
 *
 * 为什么必须看文件回执而不能只看 prompt resolve（pi 1.8.0 实装 dist 证据）：
 * - `node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js:1728-1733`：
 *   slash 命令 `await this._tryExecuteExtensionCommand(text)` 完成后才调
 *   `preflightResult?.("handled")`；`rpc-mode.js:326-334` 在该回调里发出 RPC success
 *   response。故 `await client.prompt` resolve 时 handler 已执行完毕，同步读回执文件
 *   不存在「handler 还在写」窗口。
 * - 同文件 `agent-session.js:1831-1842`：`_tryExecuteExtensionCommand` 的 catch 捕获
 *   handler 异常后只 `emitError` 并 `return true`——handler 抛错（含写回执失败）时 pi 的
 *   prompt RPC 仍成功 resolve。回执契约：
 *   - 成功 `{ ok: true }` → 返回 `{ ok: true }`；
 *   - 失败 `{ ok: false, error: { code, message } }` → throw `errorWithCode(message, code)`
 *     → server.ts 中央 catch 转 WS error envelope（code/message 透传）→ core API reject；
 *   - 回执缺失（ENOENT）→ throw code `workflow_action_reply_missing`；
 *   - 非合法 JSON / 非上述形状 → throw code `workflow_action_reply_invalid`。
 *
 * 为什么 `await client.prompt` 不需要 fs.watch 或额外 onExit 等待器也能由进程生死二态收终
 * （ADR-0190 / ADR-0122：零墙钟超时、零轮询、零文件监听）——runtime RpcClient 事实链：
 * - `packages/runtime/src/infra/pi/rpc-client.ts:1026-1031`：`prompt()` 走 `sendCommand`
 *   → `sendCommandInternal`（`:802-859`）。进程不在场或已终态立即 reject（`:805-807`），
 *   pending 注册（`:822-845`）无墙钟 timer，stdin 写失败同步 cancel + reject（`:851-855`）。
 * - 进程退出/断连/杀链全部汇聚 `rejectAll`（实现 `:714-717` → `pendingRegistry.rejectAll`）
 *   reject 全部 pending prompt：非计划退出 `proc.on('exit')` `:501-514`（reject 点 `:511`）、
 *   stdout/stdin/stderr stream error `handleStreamError` `:576-587`（reject 点 `:586`）、
 *   进程 error `terminateFromError` `:612-625`（reject 点 `:622`）、主动 `kill()` 的 onExit
 *   安全网与 kill-failed 分支 `:1260-1275`（reject 点 `:1263` / `:1274`）。
 * - 本机故障模型 = 进程生死二态：pi 活着则 handler 必已执行完（含落盘回执或抛错）才有 RPC
 *   response；pi 死了则 RPC pending 必被 rejectAll 拒绝。故只需 `await client.prompt` 后
 *   同步读一次，无需也不得有 watcher/定时器兜底。
 *
 * 准入与非活跃口径：先校验 runId 与 model，再查 `getClient(sessionId)`（undefined 或
 * `exited === true` 即抛 `Session <sid> not active` 硬拒），不 ensureActive 拉起冷/归档会话进程。
 */
import { readFileSync, unlinkSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { ensureDir } from '../../utils/fs-utils.js'

import { getDataDir } from '@taiji/shared/paths'
import type { ModelSelection, WorkflowRunActionReply } from '@taiji/shared/workflow-next'
import {
  isWorkflowRunId,
  workflowActionRepliesDir,
  workflowActionReplyPath,
} from '@zhushanwen/subagent-core/workflow'

import { logger } from '../../infra/logger.js'
import { errorWithCode, isEnoent, toErrorMessage } from '../../utils/errors.js'

/** 回执非法/通道异常兜底错误码（回执自带 error.code 时优先用回执 code）。 */
const WORKFLOW_ACTION_REPLY_INVALID_CODE = 'workflow_action_reply_invalid'
/** prompt 已 resolve 但回执文件不存在（handler 未写 / 写失败被 pi 吞成 resolve）的错误码。 */
const WORKFLOW_ACTION_REPLY_MISSING_CODE = 'workflow_action_reply_missing'

/** 会话 pi 客户端窄口（prompt 命令通道 + 可选 exited 标记；RpcClient 天然结构满足）。 */
export interface WorkflowNextPromptClient { // oe-exempt:20261222:framework:客户端 prompt 窄口契约（DI 缝，单实现常态）
  prompt(text: string): Promise<unknown>
  /** 进程是否已退出（可选；在场且 true 时立即拒发）。 */
  readonly exited?: boolean
}

/** 控制面装配依赖。 */
export interface WorkflowNextControlDeps { // oe-exempt:20261222:framework:控制面装配依赖端口（组合根注入面，单实现常态）
  getClient(sessionId: string): WorkflowNextPromptClient | undefined
  /** session 存储树数据根（组合根显式传 getDataDir()；缺省回落 getDataDir()）。 */
  dataDir?: string
  /** requestId 生成缝（缺省 = crypto.randomUUID）。 */
  createRequestId?(): string
}

/** ModelSelection → /workflows model 命令的 canonical ref 单 token（无空白；单行命令约束）。 */
export function modelSelectionToRef(model: ModelSelection): string {
  const base = `${model.provider}/${model.modelId}`
  return model.thinkingLevel === undefined ? base : `${base}:${model.thinkingLevel}`
}

/** next 域四动词词表（stop / discard / resume / setModel，值域单源 shared WORKFLOW_RUN_ACTIONS）。 */
export const WORKFLOW_NEXT_CONTROL_ACTIONS = ['stop', 'discard', 'resume', 'setModel'] as const
export type WorkflowNextControlAction = (typeof WORKFLOW_NEXT_CONTROL_ACTIONS)[number]

/** best-effort 删文件（ENOENT 忽略；其余 IO 失败 warn 留痕不遮蔽主结果/主错误）。 */
function unlinkQuietly(sessionId: string, path: string): void {
  try {
    unlinkSync(path)
  } catch (err) {
    if (!isEnoent(err)) {
      logger.warn('[workflow-next-control] reply file cleanup failed (best-effort)', {
        sessionId,
        path,
        error: toErrorMessage(err),
      })
    }
  }
}

export class WorkflowNextControl {
  private readonly dataDir: string
  private readonly createRequestId: () => string

  constructor(private readonly deps: WorkflowNextControlDeps) {
    this.dataDir = deps.dataDir ?? getDataDir()
    this.createRequestId = deps.createRequestId ?? (() => randomUUID())
  }

  /**
   * 四动词薄转发 + 同步读一次结果回执。
   *
   * @returns 成功回执 `{ ok: true }`
   * @throws 会话不活跃 / runId 非法 / setModel 缺 model / 扩展回执 `{ ok:false }`（Error 带
   * 回执 code）/ 回执缺失（`workflow_action_reply_missing`）/ 回执畸形
   * （`workflow_action_reply_invalid`）/ prompt reject 原错原样上抛
   */
  async action(
    sessionId: string,
    action: WorkflowNextControlAction,
    runId: string,
    model?: ModelSelection,
  ): Promise<WorkflowRunActionReply> {
    if (!isWorkflowRunId(runId)) {
      // 提前拒发：非法 runId（含 wf2- 旧格式）拼进命令串只会换来扩展侧 usage 提示。
      throw new Error(
        `invalid workflow runId ${JSON.stringify(runId)}: expected wf-<uuid v4> (legacy ids are not part of the workflow-next domain)`,
      )
    }
    let commandText: string
    if (action === 'stop') {
      commandText = `/workflows stop ${runId}`
    } else if (action === 'discard') {
      commandText = `/workflows discard ${runId}`
    } else if (action === 'resume') {
      commandText = `/workflows resume ${runId}`
    } else if (action === 'setModel') {
      if (model === undefined) {
        throw new Error(`[workflow-next-control] setModel: model is required (ModelSelection { provider, modelId, thinkingLevel? })`)
      }
      commandText = `/workflows model ${runId} ${modelSelectionToRef(model)}`
    } else {
      throw errorWithCode(`unknown workflow action ${JSON.stringify(action)}`, 'invalid_params')
    }
    const client = this.deps.getClient(sessionId)
    if (!client || client.exited === true) throw new Error(`Session ${sessionId} not active`)

    const requestId = this.createRequestId()
    const repliesDir = workflowActionRepliesDir(sessionId, this.dataDir)
    const replyPath = workflowActionReplyPath(sessionId, requestId, this.dataDir)
    ensureDir(repliesDir)

    try {
      await client.prompt(`${commandText} --__req ${requestId}`)
    } catch (err) {
      // prompt 失败原错原样上抛（不改写 code/message）；尽力清理本次可能已落盘的残留回执。
      unlinkQuietly(sessionId, replyPath)
      unlinkQuietly(sessionId, `${replyPath}.tmp`)
      throw err
    }

    // prompt resolve ⇒ slash handler 已执行完（pi 吞 handler 异常也 resolve）：同步读一次并即删。
    let raw: string
    try {
      raw = readFileSync(replyPath, 'utf8')
    } catch (err) {
      if (isEnoent(err)) {
        throw errorWithCode(
          `workflow action reply missing for request ${requestId}: extension handler resolved without writing a receipt; Recovery: retry the action or check pi extension logs`,
          WORKFLOW_ACTION_REPLY_MISSING_CODE,
        )
      }
      throw errorWithCode(`workflow action reply read failed: ${toErrorMessage(err)}`, WORKFLOW_ACTION_REPLY_INVALID_CODE)
    } finally {
      unlinkQuietly(sessionId, replyPath)
    }

    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch (err) {
      throw errorWithCode(`workflow action reply is not valid JSON: ${toErrorMessage(err)}`, WORKFLOW_ACTION_REPLY_INVALID_CODE)
    }
    if (typeof parsed !== 'object' || parsed === null) {
      throw errorWithCode('workflow action reply must be a JSON object', WORKFLOW_ACTION_REPLY_INVALID_CODE)
    }
    const record = parsed as { ok?: unknown; error?: unknown }
    if (record.ok === true) return { ok: true }
    if (
      record.ok === false
      && typeof record.error === 'object'
      && record.error !== null
    ) {
      const error = record.error as { code?: unknown; message?: unknown }
      if (typeof error.code === 'string' && typeof error.message === 'string') {
        throw errorWithCode(error.message, error.code)
      }
    }
    throw errorWithCode('workflow action reply has neither ok:true nor {ok:false,error:{code,message}}', WORKFLOW_ACTION_REPLY_INVALID_CODE)
  }
}
