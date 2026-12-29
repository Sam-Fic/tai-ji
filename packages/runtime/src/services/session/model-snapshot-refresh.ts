/**
 * 模型快照按需刷新的**命令投递编排**（从 session-service 抽出，防其超出 max-lines 上限——
 * 与 session-model-guards.ts 同款正面提取而非 disable）。
 *
 * 职责边界：本模块只负责「发内部命令 + 把四态判别映射成三态结果」，不决定**何时**刷新
 * （调用方 = SessionModelControl.switchModel 的失败自愈分支）。刷新本身执行在 pi 扩展侧
 * （@zhushanwen/pi-provider-live-sync 的 registerCommand handler）。
 *
 * 'sent' 的语义 = **扩展命令 handler 已返回**：pi 的 `prompt` RPC 响应由 `preflightResult`
 * 在 handler **返回之后**才发出（dist/modes/rpc/rpc-mode.js `case "prompt"` +
 * dist/core/agent-session.js `prompt()` 内 `await this._tryExecuteExtensionCommand(text)`），
 * 而该扩展的 handler 内部 `await` 完 refresh 才返回——故收到 'sent' 时刷新已落定（完成或
 * 已失败二选一，先后序确定），重试 `set_model` 即事后校验（不新增刷新后校验 RPC）。
 * handler 内部失败被扩展自身 try/catch 收容（pi 对 handler 抛错亦仅 emitError 后照发回执），
 * 失败只落 pi extension error 事件与扩展日志、不改变回执。全程零定时器、零轮询、零墙钟
 * （ADR-0122 / ADR-0190）。
 */
import {
  REFRESH_MODELS_COMMAND,
  REFRESH_MODELS_COMMAND_NAME,
} from '@zhushanwen/extension-protocol'

import type { SystemCommandOutcome } from './message-dispatcher.js'
import type { RefreshModelSnapshotOutcome } from './session-model-control.js'
import { toErrorMessage } from '../../utils/errors.js'

/** 命令投递函数（由组合根注入 = MessageDispatcher.sendSystemCommand 的绑定片）。 */
export type SystemCommandSender = (
  sessionId: string,
  commandLine: string,
  requireCommand?: string,
) => Promise<SystemCommandOutcome>

/**
 * Host Bridge 直发端口（C2 命令式控制；生产 = ProcessManager.callPiBridge）：通道
 * READY → {ok:true,value}（handler 已返回 = 刷新已落定，与旧链 'sent' 等价）；未 READY
 * → {ok:false}（走旧命令链，仅未发帧前）；已发帧后的失败 throw（明确失败，不回退重发
 * ——禁止双发）。
 */
export type HostBridgeCaller = (
  sessionId: string,
  method: string,
  params?: unknown,
) => Promise<{ ok: true; value: unknown } | { ok: false }>

/**
 * 发一次刷新命令并归一为三态结果。
 *
 * 映射语义（`channel-missing` 与 `failed` 刻意分开，见 RefreshModelSnapshotOutcome 注释）：
 * - `sent` → `refreshed`（handler 已返回，刷新已落定；handler 内部失败仅落扩展日志与
 *   pi error 事件、不改回执——重试切换即事后校验）
 * - `extension-missing` → `channel-missing`（命令未注册，扩展未启用 → 重试无意义）
 * - `pi-reclaimed` / `error` → `failed`（会话拉不起来 / 传输级错误）
 *
 * `sender` 为 undefined 表示组合根尚未接线（dispatcher 在 assembleSubmodules 中晚于
 * SessionModelControl 构造赋值）——显式返回 `failed` 而非静默成功：假装刷新成功会让
 * 调用方的重试变成空转，把「切不过去」伪装成「切了但没生效」。
 */
export async function refreshModelSnapshotViaCommand(
  sender: SystemCommandSender | undefined,
  sessionId: string,
  callPiBridge?: HostBridgeCaller,
): Promise<RefreshModelSnapshotOutcome> {
  if (!sender) return { kind: 'failed', message: 'message dispatcher not assembled' }
  // Host Bridge 直发（C2 命令式控制）：通道 READY → models.refresh 反向方法（pi 侧
  // handler 与 __taiji_refresh_models__ 命令同一执行体，桥接 RPC 等 handler 返回才回帧
  // ——'sent' 的「已返回 = 已落定」先后序在桥接通道等价成立）；未 READY（{ok:false}）→
  // 旧命令链（仅未发帧前回退）；已发帧后失败 throw = 明确失败不回退（禁止双发）。
  if (callPiBridge) {
    try {
      const bridged = await callPiBridge(sessionId, 'models.refresh', {})
      if (bridged.ok) return { kind: 'refreshed' }
    } catch (e) {
      return { kind: 'failed', message: `models refresh bridge call failed (post-send failure, no fallback): ${toErrorMessage(e)}` }
    }
  }
  const outcome = await sender(sessionId, `/${REFRESH_MODELS_COMMAND}`, REFRESH_MODELS_COMMAND_NAME)
  switch (outcome.kind) {
    case 'sent':
      return { kind: 'refreshed' }
    case 'extension-missing':
      return { kind: 'channel-missing' }
    case 'pi-reclaimed':
      return { kind: 'failed', message: 'session engine could not be activated' }
    case 'error':
      return { kind: 'failed', message: outcome.message ?? 'refresh command delivery failed' }
  }
}
