/**
 * chat-log 记录补登（R1 export(log) ≡ 文件重放）：model_select 信号 → model_change entry 记录。
 *
 * 背景：host-internals 在 pi `setModel` 后发隐藏 custom message（customType
 * `taiji:model-select`），runtime 分诊后广播 `message.modelSwitch` 帧，core 侧**合成**
 * model_change entry 喂同一 reducer 出模型切换行；而 pi 同刻已 `appendModelChange` 把
 * model_change entry 写进会话文件。日志侧此前只落这条 custom_message 的 message_end 记录、
 * 零 model_change 记录——切快照（switch-back / 断连重连 / 重开 session）后模型切换行从投影
 * 消失，live ≡ reload 破绽。
 *
 * 本模块把「按信号补登两条 model_change entry」收成单点：先切换前基线、后切换后值。两条都
 * 必须早于同条 custom_message 的 message_end 记录（消息序判据，文件侧 pi 的 appendModelChange
 * 先于 appendCustomMessageEntry）——故调用点在 interpreter 的 message_end **发送前**。
 *
 * 放独立模块而非 interpreter 方法：interpreter 已近行数上限，且这段是「帧载荷 → entry 记录」
 * 的纯变换（无 IO、无状态、零 pi 词汇持有点要求之外的类型依赖），独立可测。
 */
import type { ServerMessage } from '@taiji/shared'
import { MODEL_SELECT_CUSTOM_TYPE } from '@zhushanwen/extension-protocol'

/** entry 记录追加回调（组合根形态：bus.appendChatLogRecord(sid, {kind:'entry', ...})）。 */
export type AppendChatLogEntryFn = (entry: unknown, key?: string) => void

/**
 * 补登两条 model_change entry 记录（次序固定）：
 *   ① 切换前模型（基线）——reducer 的 dispatchModelChangeEntry 对**首个** model_change 只记
 *      lastModel 不出行，缺它则切换后那条也因 `previous` 为空而被跳过（行永不出现）；
 *   ② 切换后模型——与上一生效值不同才出模型切换 system 行。
 *
 * 为什么在 message_end（而非 customStart）补：custom_message 的 message_end 记录由 bus 在帧
 * 发布时分配 seq，补登必须早于它才能保证「model_change 在 custom_message 之前」的文件序；
 * customStart 只有 live 帧、无记录，且其 details 与 message_end 的 entry.message.details 同源。
 *
 * 已知取舍：基线记录的 seq 位置晚于会话创建时 pi 落盘的首条 model_change（那时日志尚未种子化、
 * 亦无事件可依托）；该条不出消息（首条只作基线），位置对消息序无影响。
 */
export function appendModelChangeRecords(msg: ServerMessage, append: AppendChatLogEntryFn | undefined): void {
  if (append === undefined) return
  const entry = (msg.payload as { entry?: { type?: unknown; message?: { customType?: unknown; details?: unknown } } } | undefined)?.entry
  if (entry?.type !== 'message' || entry.message?.customType !== MODEL_SELECT_CUSTOM_TYPE) return
  const details = entry.message.details
  if (details === null || typeof details !== 'object' || Array.isArray(details)) return
  const d = details as Record<string, unknown>
  const modelId = typeof d.modelId === 'string' ? d.modelId : ''
  if (modelId === '') return
  const provider = typeof d.provider === 'string' ? d.provider : ''
  const previousModelId = typeof d.previousModelId === 'string' ? d.previousModelId : ''
  const previousProvider = typeof d.previousProvider === 'string' ? d.previousProvider : ''
  const timestamp = new Date().toISOString()
  if (previousModelId !== '') {
    append({ type: 'model_change', parentId: null, timestamp, provider: previousProvider, modelId: previousModelId })
  }
  append({ type: 'model_change', parentId: null, timestamp, provider, modelId })
}

/**
 * 模型切换信号分诊（chat-flow-v2 msw-live，自 event-interpreter.ts 迁入）：host-internals 在 pi
 * `model_select` 后发隐藏 custom message（customType `taiji:model-select`），本函数按 customType
 * 命中后广播 message.modelSwitch 帧——带切换后的 provider/modelId 与切换前的 previous*。前端合成
 * model_change entry 喂与重开回放同一个 reducer：有会话基线时按基线派生，没有时（pi 新建会话落盘的
 * 初始记录不经事件送达）用 previous* 补基线。信号本身照常转发前端（display:false 消息由分组层透明
 * 跳过，不渲染）。
 */
export function dispatchModelSelectSignal(
  msg: ServerMessage,
  sessionId: string,
  send: (m: ServerMessage) => void,
): void {
  const payload = msg.payload as { customType?: string; details?: Record<string, unknown> } | undefined
  if (payload?.customType !== MODEL_SELECT_CUSTOM_TYPE) return
  const details = payload.details
  if (details === undefined) return
  const provider = typeof details.provider === 'string' ? details.provider : ''
  const modelId = typeof details.modelId === 'string' ? details.modelId : ''
  if (modelId === '') return
  const previousProvider = typeof details.previousProvider === 'string' ? details.previousProvider : ''
  const previousModelId = typeof details.previousModelId === 'string' ? details.previousModelId : ''
  send({
    type: 'message.modelSwitch',
    payload: {
      sessionId,
      ...(provider !== '' && { provider }),
      modelId,
      ...(previousModelId !== '' ? { previousProvider: previousProvider, previousModelId } : {}),
      timestamp: Date.now(),
    },
  })
}