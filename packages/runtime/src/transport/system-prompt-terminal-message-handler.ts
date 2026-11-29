/**
 * System prompt / Terminal / 调用计数刷新阈值 配置域 config.* message handler
 * （get/set 三对，6 条 case）。
 *
 * Extracted from settings-message-handler.ts to reduce file size（该文件同类先例：
 * config-preferences-message-handler.ts 同款 class + handle() switch 形态；case 体自
 * 原文件逐一原样迁移，行为保持）。各族同一写读范式：读取 corrupted 透传（提示用户
 * 文件已损坏并重置）；写入失败按 D10 错误信封回复不广播，成功 reply + 广播让所有
 * panel 同步。
 */
import type { WebSocket as WsType } from 'ws'
import type { ClientMessage } from '@taiji/shared'
import type { SettingsHandlerContext } from './settings-message-handler.js'

export class SystemPromptTerminalMessageHandler {
  constructor(private ctx: SettingsHandlerContext) {}

  /** 处理 system prompt / terminal / 调用计数刷新阈值 配置域消息；不匹配返回 false（由 SettingsMessageHandler 继续路由）。 */
  async handle(msg: ClientMessage, ws: WsType): Promise<boolean> {
    switch (msg.type) {
      case 'config.getSystemPrompt': {
        // FR-6：读取 system-prompt 配置。corrupted 透传给前端（提示用户文件已损坏并重置）。
        const result = this.ctx.configService.getSystemPromptConfig()
        this.ctx.reply(ws, msg.id, 'config.systemPrompt', {
          config: result.config,
          corrupted: result.corrupted,
        })
        return true
      }
      case 'config.setSystemPrompt': {
        // FR-6：写入 system-prompt 配置。失败（超长等）按 D10 错误信封回复，不广播；
        // 成功 reply + 广播 config.systemPrompt（corrupted=false）让所有 panel 同步。
        const { config } = msg.payload
        const result = this.ctx.configService.setSystemPromptConfig(config)
        if (!result.ok) {
          this.ctx.sendError(ws, 'set_system_prompt_failed', result.error ?? 'unknown error', msg.id)
          return true
        }
        this.ctx.reply(ws, msg.id, 'config.systemPrompt', { config, corrupted: false })
        this.ctx.broadcast({
          type: 'config.systemPrompt',
          id: this.ctx.nextPushId(),
          payload: { config, corrupted: false },
        })
        return true
      }
      case 'config.getTerminalConfig': {
        // Phase 6：读取 terminal 配置。corrupted 透传给前端（提示用户文件已损坏并重置）。
        const result = this.ctx.configService.getTerminalConfig()
        this.ctx.reply(ws, msg.id, 'config.terminalConfig', {
          config: result.config,
          corrupted: result.corrupted,
        })
        return true
      }
      case 'config.setTerminalConfig': {
        // Phase 6：写入 terminal 配置。失败（超范围等）按 D10 错误信封回复，不广播；
        // 成功 reply + 广播 config.terminalConfig（corrupted=false）让所有 panel 同步。
        const { config } = msg.payload
        const result = this.ctx.configService.setTerminalConfig(config)
        if (!result.ok) {
          this.ctx.sendError(ws, 'set_terminal_config_failed', result.error ?? 'unknown error', msg.id)
          return true
        }
        this.ctx.reply(ws, msg.id, 'config.terminalConfig', { config, corrupted: false })
        this.ctx.broadcast({
          type: 'config.terminalConfig',
          id: this.ctx.nextPushId(),
          payload: { config, corrupted: false },
        })
        return true
      }
      case 'config.getQuotaCallRefresh': {
        // quota-call-refresh §G4：读取调用计数刷新阈值。corrupted 透传给前端
        // （文件损坏/越界已回落缺省 50，提示用户重置）。
        const result = this.ctx.configService.getQuotaCallRefreshConfig()
        this.ctx.reply(ws, msg.id, 'config.quotaCallRefresh', {
          config: result.config,
          corrupted: result.corrupted,
        })
        return true
      }
      case 'config.setQuotaCallRefresh': {
        // quota-call-refresh §G4：写入阈值。失败（非正整数/越界）按 D10 错误信封回复，
        // 不广播；成功 reply + 广播 config.quotaCallRefresh（corrupted=false）让所有 panel 同步。
        const { config } = msg.payload
        const result = this.ctx.configService.setQuotaCallRefreshConfig(config)
        if (!result.ok) {
          this.ctx.sendError(ws, 'set_quota_call_refresh_failed', result.error ?? 'unknown error', msg.id)
          return true
        }
        // 回写落盘的规范化值（{threshold} 单字段）而非客户端原样回显：客户端夹带额外
        // 字段时，原样回显会让广播消费者拿到与磁盘不一致的形状（F04-3）。
        const persisted = { threshold: config.threshold }
        this.ctx.reply(ws, msg.id, 'config.quotaCallRefresh', { config: persisted, corrupted: false })
        this.ctx.broadcast({
          type: 'config.quotaCallRefresh',
          id: this.ctx.nextPushId(),
          payload: { config: persisted, corrupted: false },
        })
        return true
      }
      default:
        return false
    }
  }
}
