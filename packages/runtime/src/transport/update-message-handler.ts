import type { WebSocket as WsType } from 'ws'
import type { ClientMessage, ClientMessageType, UpdateActionReceipt, UpdateStatusSnapshot } from '@taiji/shared'
import { applyUpdatePhaseTransition } from '@taiji/shared'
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

  /**
   * orchestrator 绑定 + install 收终回执广播出口（server 侧 broker 封装）：install RPC
   * 受理即回 accepted（长任务不占往返），piOnly 等收终信号经收终时点的广播回执补达
   * —— renderer 据此收敛（pi-only → idle；否则 restarting）。
   */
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

  async handleUpdateMessage(msg: ClientMessage, ws: WsType): Promise<void> {
    switch (msg.type) {
      case 'update.status': {
        if (!this.facility) {
          this.sendUnwired(ws, msg.id)
          return
        }
        this.ctx.reply(ws, msg.id, 'update.status', this.facility.getSnapshot())
        return
      }
      case 'update.check': {
        if (!this.facility) {
          this.sendUnwired(ws, msg.id)
          return
        }
        try {
          await this.facility.check()
          this.ctx.reply(ws, msg.id, 'update.check', this.facility.getSnapshot())
        } catch (err) {
          this.ctx.sendError(ws, errorCodeOf(err), toErrorMessage(err), msg.id)
        }
        return
      }
      case 'update.download': {
        if (!this.facility) {
          this.sendUnwired(ws, msg.id)
          return
        }
        const snapshot = this.facility.getSnapshot()
        const target = requireActionTarget(snapshot)
        if (!target.ok) {
          this.ctx.sendError(ws, target.code, target.message, msg.id)
          return
        }
        if (applyUpdatePhaseTransition(snapshot.phase, 'downloadStart') === null) {
          this.ctx.sendError(ws, 'UPDATE_DOWNLOAD_BUSY', `download not allowed from phase ${snapshot.phase}`, msg.id)
          return
        }
        const pending = this.facility.download()
        pending.catch((err: unknown) => {
          this.ctx.sendError(ws, errorCodeOf(err), toErrorMessage(err), msg.id)
        })
        this.ctx.reply(ws, msg.id, 'update.download', { accepted: true, version: target.version })
        return
      }
      case 'update.install': {
        if (!this.facility) {
          this.sendUnwired(ws, msg.id)
          return
        }
        const snapshot = this.facility.getSnapshot()
        const target = requireActionTarget(snapshot)
        if (!target.ok) {
          this.ctx.sendError(ws, target.code, target.message, msg.id)
          return
        }
        if (applyUpdatePhaseTransition(snapshot.phase, 'installStart') === null) {
          this.ctx.sendError(ws, 'UPDATE_INSTALL_BUSY', `install not allowed from phase ${snapshot.phase}`, msg.id)
          return
        }
        const pending = this.facility.install()
        pending.catch((err: unknown) => {
          this.ctx.sendError(ws, errorCodeOf(err), toErrorMessage(err), msg.id)
        })
        void pending.then(
          (settlement) => {
            this.broadcastInstallReceipt(settlement, target.version)
          },
          () => undefined,
        )
        this.ctx.reply(ws, msg.id, 'update.install', { accepted: true, version: target.version })
        return
      }
    }
  }

  private sendUnwired(ws: WsType, id: string | undefined): void {
    this.ctx.sendError(ws, UPDATE_UNWIRED_CODE, 'update orchestrator not attached yet (runtime startup window or test assembly)', id)
  }
}
