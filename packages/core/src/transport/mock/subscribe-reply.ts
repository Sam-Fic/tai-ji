/**
 * session.subscribe 空快照回包工厂 —— mock/index.ts 域桩与 mock-ws.ts 线路应答的共享字面量。
 *
 * [E7 轻量订阅] mock 轨道缺口（2026-12-17）：renderer 的 message.* 帧门控以 subscribe
 * reply 到达为放行条件（session.subscribe RPC 成功回包后条目才升出 light 档），而 mock
 * WS 桩此前只应答 ping，订阅请求永无回包 → 会话永久 light 档 → 已打开会话的全部
 * message.* 帧被门控静默丢弃（发送后 pendingSend 不清、stop-btn 恒在、回复不渲染）。
 * mock-ws 在 send() 线路上按此工厂应答（带请求 id 回声），域桩（mock/index.ts）与
 * 线路桩共用同一字面量防两处漂移。
 *
 * 零依赖（只 import type）：mock-ws 不可经 mock/index.ts 间接引到 ws-client（循环依赖，
 * 见 mock-ws.ts 文件头依赖方向说明），故独立成模块。
 */
import type { ServerMessageMap } from '@taiji/shared'

/** mock 模式无真实 bus ring：空 snapshot + stateSnapshot + lastSeq=0（无历史可回放）。 */
export function emptySubscribeReply(): ServerMessageMap['session.subscribe'] {
  return {
    snapshot: [],
    stateSnapshot: [],
    lastSeq: 0,
    entries: [],
    watermark: 0,
    inflight: { state: 'known-empty', openMessages: [], blocks: [], tools: [] },
    pending: [],
    notices: [],
    fileChanges: [],
  }
}
