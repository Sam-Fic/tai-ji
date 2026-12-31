import type { WebSocket as WsType } from 'ws'
import type { ClientMessage, ClientMessageType, UpdateActionReceipt, UpdateStatusSnapshot } from '@taiji/shared'
import { applyUpdatePhaseTransition, isUpdateCheckRequestPayload } from '@taiji/shared'
import { toErrorMessage } from '../utils/errors.js'
import type { MessageHandlerContext } from './message-context.js'
import type { InstallSettlement, UpdateOrchestratorApi } from '../services/update/orchestrator.js'

const UPDATE_UNWIRED_CODE = 'UPDATE_UNWIRED'

function errorCodeOf(err: unknown): string {
  if (typeof err === 'object' && err !== null && 'errorCode' in err) {
    const code = (err as { errorCode?: unknown }).errorCode
    if (typeof code === 'string' && code.length > 0) return code
  }
  return 'update_failed'
}

function requireActionTarget(snapshot: UpdateStatusSnapshot): { ok: true; version: string } | { ok: false; code: string; message: string } {
  if (!snapshot.latestRelease) {
    return { ok: false, code: 'UPDATE_CHECK_REQUIRED', message: 'no checked release available, run update check first' }
  }
  return { ok: true, version: snapshot.latestRelease.version }
}

export class UpdateMessageHandler {
  private facility: UpdateOrchestratorApi | null = null
  private broadcastReceipt: ((payload: UpdateActionReceipt) => void) | null = null

  constructor(private ctx: MessageHandlerContext) {}

  readonly handles: ClientMessageType[] = ['update.status', 'update.check', 'update.download', 'update.install']

  attachOrchestrator(api: UpdateOrchestratorApi, broadcastReceipt?: (payload: UpdateActionReceipt) => void): void {
    this.facility = api
    this.broadcastReceipt = broadcastReceipt ?? null
  }

  private broadcastInstallReceipt(settlement: InstallSettlement, version: string): void {
    if (!this.broadcastReceipt) return
    if (settlement.kind !== 'receipt' || settlement.outcome !== 'success') return
    const payload: UpdateActionReceipt = { accepted: true, version, ...(settlement.piOnly === true ? { piOnly: true } : {}) }
    this.broadcastReceipt(payload)
  }

  /**
   * download/install 共同前置门（target 解析 + 相态门禁）：失败已回错误帧并返回 null，
   * 调用方直接收束。label 同时派生相态事件 / busy 错误码 / 提示文案。
   */
  private resolveActionGate(
    ws: WsType,
    id: string | undefined,
    facility: UpdateOrchestratorApi,
    label: 'download' | 'install',
  ): { version: string } | null {
    const snapshot = facility.getSnapshot()
    const target = requireActionTarget(snapshot)
    if (!target.ok) {
      this.ctx.sendError(ws, target.code, target.message, id)
      return null
    }
    const event = label === 'download' ? 'downloadStart' : 'installStart'
    if (applyUpdatePhaseTransition(snapshot.phase, event) === null) {
      const busyCode = label === 'download' ? 'UPDATE_DOWNLOAD_BUSY' : 'UPDATE_INSTALL_BUSY'
      this.ctx.sendError(ws, busyCode, `${label} not allowed from phase ${snapshot.phase}`, id)
      return null
    }
    return { version: target.version }
  }

  /** 异步受理的后台失败上报（受理帧已回，后续失败走 sendError 通道）。 */
  private reportPendingFailure(pending: Promise<unknown>, ws: WsType, id: string | undefined): void {
    pending.catch((err: unknown) => {
      this.ctx.sendError(ws, errorCodeOf(err), toErrorMessage(err), id)
    })
  }

  async handleUpdateMessage(msg: ClientMessage, ws: WsType): Promise<void> {
    const facility = this.facility
    if (facility === null) {
      // 未装配仅对本 handler 名下四类消息回 unwired；其余类型静默（外层路由不达）
      if ((this.handles as readonly string[]).includes(msg.type)) this.sendUnwired(ws, msg.id)
      return
    }
    switch (msg.type) {
      case 'update.status': {
        this.ctx.reply(ws, msg.id, 'update.status', facility.getSnapshot())
        return
      }
      case 'update.check': {
        try {
          const force = isUpdateCheckRequestPayload(msg.payload) ? msg.payload.force : undefined
          await facility.check(force !== undefined ? { force } : undefined)
          this.ctx.reply(ws, msg.id, 'update.check', facility.getSnapshot())
        } catch (err) {
          this.ctx.sendError(ws, errorCodeOf(err), toErrorMessage(err), msg.id)
        }
        return
      }
      case 'update.download': {
        const gate = this.resolveActionGate(ws, msg.id, facility, 'download')
        if (!gate) return
        this.reportPendingFailure(facility.download(), ws, msg.id)
        this.ctx.reply(ws, msg.id, 'update.download', { accepted: true, version: gate.version })
        return
      }
      case 'update.install': {
        const gate = this.resolveActionGate(ws, msg.id, facility, 'install')
        if (!gate) return
        const pending = facility.install()
        this.reportPendingFailure(pending, ws, msg.id)
        void pending.then(
          (settlement) => {
            this.broadcastInstallReceipt(settlement, gate.version)
          },
          () => undefined,
        )
        this.ctx.reply(ws, msg.id, 'update.install', { accepted: true, version: gate.version })
        return
      }
    }
  }

  private sendUnwired(ws: WsType, id: string | undefined): void {
    this.ctx.sendError(ws, UPDATE_UNWIRED_CODE, 'update orchestrator not attached yet (runtime startup window or test assembly)', id)
  }
}
