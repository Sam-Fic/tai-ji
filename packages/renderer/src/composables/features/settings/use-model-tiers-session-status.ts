/**
 * use-model-tiers-session-status —— 设置页「当前会话档位状态」消费面（F11 / E24）。
 *
 * 职责：跟随活跃会话读回会话生效档位表三态 view（session.getModelTiers），订阅
 * session.modelTiers 广播保持实时（composer 写路径 / 恢复继承后的读回终态都经同一
 * 广播），并暴露恢复继承动作（session.clearModelTiers = 删除会话覆盖文件，api.md
 * 契约的专用消息形态）。
 *
 * 范式（ADR-0049 变体：单活跃实体跟随态，非 Map 分区）：状态只承载「当前活跃会话」
 * 一份 view，切换会话 = 换订阅 + 重拉。竞态防护用 captured-sid 结构性消除——拉取回包
 * 与广播 handler 都按「发起/跟随时的 sid + payload.sessionId 等值」门禁写入，过期会话
 * 的迟到帧不改写当前态（与 WS handler updateFor(capturedSid) 同一语义，形态适配
 * 「单份当前值」的持有方式）。
 *
 * 为什么不经 SettingsTransport seam（[C3]）：SettingsTransport 是 settings 域 seam，
 * session 域档位 RPC 属 session 域消费面（与 composer 枝 E17 useModelTiers 同一通道
 * 形态：@/api session + core transport events.on(sid)）。
 */
import { onScopeDispose, ref, watch, type Ref } from 'vue'
import type { ServerMessage, ServerMessageMap } from '@taiji/shared'
import * as events from '@taiji/core/transport/api'
import { session as sessionApi } from '@/api'

/** 当前活跃会话的档位状态（view null = 拉取中 / 无活跃会话）。 */
export type ModelTiersSessionStatus = {
  /** 活跃会话 id（null = 无活跃会话，状态卡整体不渲染）。 */
  sessionId: string | null
  /** 会话生效表三态 view；status='invalid' 时带 path + error。 */
  view: ServerMessageMap['session.modelTiers']['view'] | null
  /** 首拉失败原因（null = 正常）；失败态显式标注不伪装（ADR-0122 ⑨）。 */
  loadError: string | null
}

export function useModelTiersSessionStatus(activeSessionId: Ref<string | null>): {
  status: Ref<ModelTiersSessionStatus>
  /** 恢复继承 = 删除会话覆盖文件（session.clearModelTiers）；reply 读回终态校准。 */
  resetOverride: () => Promise<void>
} {
  const status = ref<ModelTiersSessionStatus>({ sessionId: null, view: null, loadError: null })

  /** 当前跟随的 sid（订阅注销锚 + handler 写入门禁的捕获值）。 */
  let followedSid: string | null = null

  /** 稳定 handler（同一函数注册/注销配对——events.off 按引用精确删除）。 */
  function onTiersMessage(msg: ServerMessage): void {
    if (followedSid === null) return
    if (msg.type !== 'session.modelTiers') return
    const payload = (msg as ServerMessage<'session.modelTiers'>).payload
    if (payload.sessionId !== followedSid) return
    status.value = { sessionId: followedSid, view: payload.view, loadError: null }
  }

  async function loadFor(sid: string): Promise<void> {
    try {
      const reply = await sessionApi.getModelTiers(sid)
      // 回包门禁：拉取期间活跃会话已切换 → 本包过期，丢弃（结构防串台）
      if (activeSessionId.value !== sid) return
      status.value = { sessionId: sid, view: reply.view, loadError: null }
    } catch (e) {
      if (activeSessionId.value !== sid) return
      status.value = {
        sessionId: sid,
        view: null,
        loadError: e instanceof Error ? e.message : String(e),
      }
    }
  }

  function follow(sid: string | null): void {
    if (followedSid !== null) events.off(followedSid, onTiersMessage)
    followedSid = sid
    if (sid === null) {
      status.value = { sessionId: null, view: null, loadError: null }
      return
    }
    events.on(sid, onTiersMessage)
    status.value = { sessionId: sid, view: null, loadError: null }
    void loadFor(sid)
  }

  watch(activeSessionId, (sid) => follow(sid), { immediate: true })

  // 设置弹层随 AppShell v-if 挂卸——订阅不跨挂载周期存活（组件卸载即注销）
  onScopeDispose(() => {
    if (followedSid !== null) events.off(followedSid, onTiersMessage)
    followedSid = null
  })

  async function resetOverride(): Promise<void> {
    const sid = status.value.sessionId
    if (sid === null) return
    const reply = await sessionApi.clearModelTiers(sid)
    // reply 读回终态校准（无乐观回显）；期间已切会话则丢弃
    if (activeSessionId.value !== sid) return
    status.value = { sessionId: sid, view: reply.view, loadError: null }
  }

  return { status, resetOverride }
}
