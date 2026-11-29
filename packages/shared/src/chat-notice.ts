/**
 * 对话流提示行的共享契约（chat-log T-b2；runtime 生产点与 core 投影规则的同一份事实）。
 *
 * 存在理由：停止 / 截断提示行从 core 本地派生（complete-streaming 的 appendTurnNoticeLine）
 * 迁为 runtime 产 `notice` 记录（api.md 登记表 notice 行 / 对账表「停止 / 截断提示行」行）
 * ——runtime 是 stopReason 的唯一权威源（pi agent_end 帧直传），core 只按记录投影。两侧
 * 共用本词表，防「runtime 产得出、core 映射不到」或反之的漂移。
 *
 * 帧构造单点也落本模块（而非 runtime services 层）：notice 有 8 个生产点 + 1 个 C→R 入口，
 * 其中 4 个在 `infra/pi/event-adapter.ts`（infra 不得 value import services 层，
 * check_infra_services_import.py 机器拦截）；key 形态 / kind 值域 / variant·details 取舍
 * 若散在各生产点，漂移时无单点可修。
 */

/**
 * 截断提示的 stopReason 白名单（缺陷 7：正常业务终止 end_turn / tool_use 不含，零行为变化）。
 *
 * `max_tokens` = 输出达到长度上限（半截回复）；`content_filter` = 内容被安全过滤拒绝。
 * 两者按正常完成收尾但实为异常截断，对话流需一条提示行显形。
 */
export const TRUNCATED_STOP_REASONS: ReadonlySet<string> = new Set(['max_tokens', 'content_filter'])

import type { ServerMessage } from './protocol.js'

/**
 * notice 记录帧的载荷（protocol.ts 'message.notice' 的构造侧；seq / epoch 由 bus publish 补）。
 */
export interface ChatNoticeRecordPayload { // oe-exempt:20261129:framework:ports/DI 契约接口先立、单实现常态（oe-assert.sh 头部指引：本仓类型契约先行）
  kind:
    | 'pi-respawn'
    | 'stream-warn'
    | 'stream-error'
    | 'turn-stopped'
    | 'turn-truncated'
    | 'skill'
    | 'fork'
    | 'compacting-reason'
    | 'mobile-action'
  /** 提示行正文（可选：渲染方按 kind 派生文案，text 是覆盖 / 补充）。 */
  text?: string
  /** 呈现形态（当前只有 pi-respawn 的 'restored'——恢复成功；失败态无 runtime 生产点，A#4）。 */
  variant?: 'restored'
  /** 结构化补充（skill 的 reason/skills、turn-truncated 的 stopReason、mobile-action 的动作详情等）。 */
  details?: Record<string, unknown>
}

/**
 * 分配 notice key（`n-<uuid>`；api.md 帧表字段语义：投影按 seq 折叠、key 幂等）。
 *
 * uuid 经 globalThis.crypto（Web API，shared 禁 node 内置——check_shared_node_builtin.py）：
 * secure context 下 randomUUID 直接可用，非 secure context（LAN http）下 getRandomValues
 * 手拼 v4（与 core utils/random-uuid.ts 同取向，不在此复制第二套 fallback 的理由 =
 * shared 不得 import core，两侧各自最小实现）。
 */
export function nextNoticeKey(): string {
  const crypto = globalThis.crypto as Crypto | undefined
  const uuid = crypto?.randomUUID?.() ?? fallbackUuidV4()
  return `n-${uuid}`
}

/** RFC 4122 v4 fallback（crypto.randomUUID 缺失时；core utils/random-uuid.ts 同款最小形态）。 */
function fallbackUuidV4(): string {
  const bytes = new Uint8Array(16)
  globalThis.crypto.getRandomValues(bytes)
  bytes[6] = (bytes[6]! & 0x0f) | 0x40
  bytes[8] = (bytes[8]! & 0x3f) | 0x80
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
  return hex.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5')
}

/**
 * 构造一条 notice 记录帧（不含 seq / epoch——由 bus publish 的 record 类同步段补齐）。
 * 显式传入 key 供「同一事实重发需同 key」的形态（当前无此类生产点，参数为契约预留）。
 */
export function buildNoticeFrame(
  sessionId: string,
  payload: ChatNoticeRecordPayload,
  key: string = nextNoticeKey(),
): ServerMessage {
  return {
    type: 'message.notice',
    payload: {
      sessionId,
      key,
      kind: payload.kind,
      ...(payload.text !== undefined ? { text: payload.text } : {}),
      ...(payload.variant !== undefined ? { variant: payload.variant } : {}),
      ...(payload.details !== undefined ? { details: payload.details } : {}),
    },
  } as ServerMessage
}
