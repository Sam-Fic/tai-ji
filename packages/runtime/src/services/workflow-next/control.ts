/**
 * workflow-next 控制面（B6 切流终态 + P1-1 结果回执）：session.workflowAction 四动词
 * stop / discard / resume / setModel——经 client.prompt("/workflows <verb> ... --__req <id>")
 * 薄转发到该会话 pi 的扩展 slash command（命令轮无模型调用），并等扩展原子写入
 * `<sessionDir>/workflow/action-replies/<requestId>.json` 的执行结果回执。
 *
 * 为什么必须等文件回执：pi 对扩展 slash command 的 prompt 在 handler 返回后即以
 * preflight handled 成功 resolve，而 handler 内部 catch 业务拒绝（WorkflowOpError）后只
 * notify——不看文件回执会把拒绝当成 RPC 成功。回执契约（与扩展包 B 固定）：
 * - 成功 `{ ok: true }`（可附带 view）→ resolve `{ ok: true }`；
 * - 失败 `{ ok: false, error: { code, message } }` → throw `errorWithCode(message, code)`
 *   → server.ts 中央 catch 转 WS error envelope（code/message 透传）→ core API reject。
 *
 * 等待纪律（ADR-0190 / ADR-0122：零墙钟超时、零轮询、零盲等）：
 * - mkdir repliesDir 后先 `fs.watch` 目录，再立即同步检查一次回执文件是否已存在（防漏
 *   watcher 建立与检查之间的落盘窗口）；watch 回调按文件名过滤 + readFileSync，遇 ENOENT
 *   （tmp+rename 竞态 / 非本请求文件）忽略等下一事件。
 * - 收终全部事件驱动：回执到达 / client.prompt reject / pi 进程退出（client.onExit）/
 *   外部断连通知（deps.onSessionExit，如 session 销毁或切换）。任一发生即幂等关 watcher、
 *   退订监听、best-effort 清理本请求回执文件与 `.tmp` 后结算 Promise。
 *
 * 准入与非活跃口径：先校验 runId 与 model，再查 `getClient(sessionId)`（undefined 即抛
 * `Session <sid> not active` 硬拒），不 ensureActive 拉起冷/归档会话进程。
 */
import { mkdirSync, readFileSync, unlinkSync, watch, type FSWatcher } from 'node:fs'
import { randomUUID } from 'node:crypto'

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
/** pi 进程退出 / 会话断连导致命令结果不可确认的错误码。 */
const WORKFLOW_ACTION_SESSION_EXIT_CODE = 'session_exited'

/** 会话 pi 客户端窄口（prompt 命令通道 + 可选进程退出订阅；RpcClient 天然结构满足）。 */
export interface WorkflowNextPromptClient { // oe-exempt:20261222:framework:客户端 prompt 窄口契约（DI 缝，单实现常态）
  prompt(text: string): Promise<unknown>
  /** 进程退出订阅（可选——测试替身可不实现）；返回退订函数。 */
  onExit?(callback: () => void): () => void
  /** 进程是否已退出（可选；在场且 true 时立即拒发/拒等）。 */
  readonly exited?: boolean
}

/** 目录 watcher 窄句柄（node:fs FSWatcher 子集）。 */
interface ReplyWatcher { // oe-exempt:20261222:framework:目录监听句柄窄口（node:fs.watch 返回值窄化）
  close(): void
}

/** 控制面装配依赖。 */
export interface WorkflowNextControlDeps { // oe-exempt:20261222:framework:控制面装配依赖端口（组合根注入面，单实现常态）
  getClient(sessionId: string): WorkflowNextPromptClient | undefined
  /** session 存储树数据根（组合根显式传 getDataDir()；缺省回落 getDataDir()）。 */
  dataDir?: string
  /**
   * 会话级断连/销毁/进程退出补充通知（组合根注入 pm.onSessionExit / 会话销毁事件过滤）。
   * 与 client.onExit 并用——覆盖 intentional destroy / 会话切换等 clientToId 先删路径。
   * 返回退订函数。
   */
  onSessionExit?(sessionId: string, listener: () => void): () => void
  /** 目录监听缝（缺省 = node:fs.watch；测试注入可控替身做确定性事件驱动断言）。 */
  watchDir?(dir: string, listener: (filename: string | null) => void): ReplyWatcher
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

/** 单请求回执等待句柄（内部）：promise 恒已挂 catch 分支防 unhandled rejection。 */
interface ReplyWaiter { // oe-exempt:20261222:framework:回执等待内部状态形状
  promise: Promise<WorkflowRunActionReply>
  fail(err: unknown): void
  isSettled(): boolean
}

export class WorkflowNextControl {
  private readonly dataDir: string
  private readonly watchDir: (dir: string, listener: (filename: string | null) => void) => ReplyWatcher
  private readonly createRequestId: () => string

  constructor(private readonly deps: WorkflowNextControlDeps) {
    this.dataDir = deps.dataDir ?? getDataDir()
    this.watchDir =
      deps.watchDir ??
      ((dir, listener) => {
        const watcher: FSWatcher = watch(dir, (_eventType, filename) => {
          listener(filename === null ? null : filename.toString())
        })
        return watcher
      })
    this.createRequestId = deps.createRequestId ?? (() => randomUUID())
  }

  /**
   * 四动词薄转发 + 执行结果回执等待。
   *
   * @returns 成功回执 `{ ok: true }`
   * @throws 会话不活跃 / runId 非法 / setModel 缺 model / 扩展回执 `{ ok:false }`（Error 带
   * 回执 code）/ prompt reject 原错 / 会话断连退出（WS error envelope 通道由 transport 转换）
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
    mkdirSync(repliesDir, { recursive: true })

    const waiter = this.createReplyWaiter(sessionId, client, repliesDir, replyPath, requestId)
    if (!waiter.isSettled()) {
      // 并发等回执而非串行 await prompt：pi 进程退出/会话销毁时 prompt 可能悬挂不返回，
      // 必须能由退出事件独立收终；prompt reject 则经 fail 抛原 Error 对象（不改写 code/message）。
      void Promise.resolve()
        .then(() => client.prompt(`${commandText} --__req ${requestId}`))
        .catch((err: unknown) => {
          waiter.fail(err)
        })
    }
    return waiter.promise
  }

  // ── 内部 ────────────────────────────────────────────────────────────────────

  private createReplyWaiter(
    sessionId: string,
    client: WorkflowNextPromptClient,
    repliesDir: string,
    replyPath: string,
    requestId: string,
  ): ReplyWaiter {
    let settled = false
    let watcher: ReplyWatcher | undefined
    const unsubscribers: Array<() => void> = []

    let resolvePromise!: (value: WorkflowRunActionReply) => void
    let rejectPromise!: (reason: unknown) => void
    const promise = new Promise<WorkflowRunActionReply>((resolve, reject) => {
      resolvePromise = resolve
      rejectPromise = reject
    })
    // 预挂 rejection 分支：prompt 在途期间回执拒绝/断连 reject 不触发 unhandledRejection，
    // 调用方随后 await 原 promise 仍正常收到拒绝。
    void promise.catch(() => {})

    const cleanupFile = (): void => {
      for (const target of [replyPath, `${replyPath}.tmp`]) {
        try {
          unlinkSync(target)
        } catch (err) {
          if (!isEnoent(err)) {
            logger.warn('[workflow-next-control] reply file cleanup failed (best-effort)', {
              sessionId,
              path: target,
              error: toErrorMessage(err),
            })
          }
        }
      }
    }

    const cleanupSubscriptions = (): void => {
      try {
        watcher?.close()
      } catch (err) {
        logger.warn('[workflow-next-control] reply watcher close failed', { sessionId, error: toErrorMessage(err) })
      }
      watcher = undefined
      for (const unsub of unsubscribers.splice(0)) {
        try {
          unsub()
        } catch (err) {
          logger.warn('[workflow-next-control] unsubscribe failed (best-effort)', { sessionId, error: toErrorMessage(err) })
        }
      }
    }

    const settleOk = (): void => {
      if (settled) return
      settled = true
      cleanupSubscriptions()
      cleanupFile()
      resolvePromise({ ok: true })
    }

    const settleErr = (err: unknown, removeFile: boolean): void => {
      if (settled) return
      settled = true
      cleanupSubscriptions()
      if (removeFile) cleanupFile()
      rejectPromise(err)
    }

    const readIfPresent = (): void => {
      if (settled) return
      let raw: string
      try {
        raw = readFileSync(replyPath, 'utf8')
      } catch (err) {
        if (isEnoent(err)) return // 文件未写 / rename 窗口竞态：等下一次事件
        settleErr(errorWithCode(`workflow action reply read failed: ${toErrorMessage(err)}`, WORKFLOW_ACTION_REPLY_INVALID_CODE), true)
        return
      }
      let parsed: unknown
      try {
        parsed = JSON.parse(raw)
      } catch (err) {
        settleErr(
          errorWithCode(`workflow action reply is not valid JSON: ${toErrorMessage(err)}`, WORKFLOW_ACTION_REPLY_INVALID_CODE),
          true,
        )
        return
      }
      if (typeof parsed !== 'object' || parsed === null) {
        settleErr(errorWithCode('workflow action reply must be a JSON object', WORKFLOW_ACTION_REPLY_INVALID_CODE), true)
        return
      }
      const record = parsed as { ok?: unknown; error?: { code?: unknown; message?: unknown } }
      if (record.ok === true) {
        settleOk()
        return
      }
      if (
        record.ok === false
        && record.error !== undefined
        && typeof record.error.code === 'string'
        && typeof record.error.message === 'string'
      ) {
        settleErr(errorWithCode(record.error.message, record.error.code), true)
        return
      }
      settleErr(errorWithCode('workflow action reply has neither ok:true nor {ok:false,error:{code,message}}', WORKFLOW_ACTION_REPLY_INVALID_CODE), true)
    }

    const onExit = (): void => {
      settleErr(
        errorWithCode(`Session ${sessionId} pi process exited before workflow action reply`, WORKFLOW_ACTION_SESSION_EXIT_CODE),
        true,
      )
    }

    try {
      const createdWatcher = this.watchDir(repliesDir, (filename) => {
        if (settled) return
        if (filename !== null && filename !== `${requestId}.json`) return
        readIfPresent()
      })
      if (settled) {
        // watchDir 内同步触发回调已完成收终：补关刚返回的 watcher 句柄，防句柄泄漏。
        try {
          createdWatcher.close()
        } catch (err) {
          logger.warn('[workflow-next-control] sync-settled watcher close failed', { sessionId, error: toErrorMessage(err) })
        }
      } else {
        watcher = createdWatcher
        if (client.onExit !== undefined) {
          const unsub = client.onExit(onExit)
          if (typeof unsub === 'function') {
            if (settled) unsub()
            else unsubscribers.push(unsub)
          }
        }
        if (!settled && this.deps.onSessionExit !== undefined) {
          const unsub = this.deps.onSessionExit(sessionId, onExit)
          if (typeof unsub === 'function') {
            if (settled) unsub()
            else unsubscribers.push(unsub)
          }
        }
        if (!settled) {
          if (client.exited === true) {
            onExit()
          } else {
            // 建立 watcher 后立刻同步查一次：防「检查 → watch」窗口漏掉已落盘回执。
            readIfPresent()
          }
        }
      }
    } catch (err) {
      settleErr(err, false)
    }

    return {
      promise,
      fail: (err) => settleErr(err, true),
      isSettled: () => settled,
    }
  }
}
