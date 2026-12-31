// src/__tests__/commands.test.ts
//
// 命令帧组装测试：prompt（streamingBehavior 语义 + images 映射）/ steer / followUp /
// switch_session（仅主 agent 消费）/ get_state / extension_ui_response 两侧形态。

import { describe, expect, it, vi } from 'vitest'

import {
  buildPromptParams,
  buildInternalCustomMessageParams,
  buildSteerParams,
  buildFollowUpParams,
  buildSwitchSessionParams,
  buildPromptCommandFrame,
  buildGetStateCommandFrame,
  buildGetCommandsCommandFrame,
  buildSetModelCommandFrame,
  buildUiResponseFrame,
  buildExtensionUiResponsePayload,
  serializeCommandFrame,
} from '../commands.ts'

describe('buildPromptParams', () => {
  it('最小形态：{message}（pi 用 message 字段非 content）；省略键不出现', () => {
    const params = buildPromptParams({ message: 'hi' })
    expect(params).toEqual({ message: 'hi' })
    expect('images' in params).toBe(false)
    expect('streamingBehavior' in params).toBe(false)
  })

  it('images：shared {data,mimeType} → pi {type:"image",data,mimeType}（唯一组装点补 type）', () => {
    const params = buildPromptParams({ message: 'm', images: [{ data: 'b64', mimeType: 'image/png' }] })
    expect(params.images).toEqual([{ type: 'image', data: 'b64', mimeType: 'image/png' }])
  })

  it('images 空数组 → 归一化不传键（避免 pi 收到空数组）', () => {
    const params = buildPromptParams({ message: 'm', images: [] })
    expect('images' in params).toBe(false)
  })

  it('streamingBehavior：steer / followUp 透传；省略不传键', () => {
    expect(buildPromptParams({ message: 'm', streamingBehavior: 'steer' }).streamingBehavior).toBe('steer')
    expect(buildPromptParams({ message: 'm', streamingBehavior: 'followUp' }).streamingBehavior).toBe('followUp')
    expect('streamingBehavior' in buildPromptParams({ message: 'm' })).toBe(false)
  })
})

describe('buildInternalCustomMessageParams（card-09-2 跨会话 custom_message 桥）', () => {
  const payload = {
    content: '首行\nsecond line "quoted" 中文',
    details: {
      schemaVersion: 1,
      kind: 'agent-cross-session-send',
      sourceSessionId: 'src-session',
      sourceLabel: 'label A',
      sourceKind: 'agent',
      targetSessionId: 'tgt-session',
      deliveryId: 'delivery-1',
      sentAt: '2026-12-08T00:00:00.000Z',
    },
    deliverAs: 'steer' as const,
  }
  const prefix = '/__taiji_cross_session_send__ '

  it('帧形状：仅 {message:"/__taiji_cross_session_send__ <base64>"}，无 streamingBehavior/images', () => {
    const params = buildInternalCustomMessageParams(payload)
    expect(Object.keys(params)).toEqual(['message'])
    const message = params.message as string
    expect(message.startsWith(prefix)).toBe(true)
    expect('streamingBehavior' in params).toBe(false)
    expect('images' in params).toBe(false)
    expect(message.includes('\n')).toBe(false)
  })

  it('base64 往返：换行 / 引号 / 中文 / details 原样还原，deliverAs 透传', () => {
    const message = buildInternalCustomMessageParams(payload).message as string
    const encoded = message.slice(prefix.length)
    expect(encoded).not.toMatch(/[\r\n]/)
    expect(JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'))).toEqual(payload)
  })

  it('省略 deliverAs：载荷不带该键（idle 分支交给 pi sendCustomMessage）', () => {
    const simple = { content: 'x', details: { kind: 'agent-cross-session-send' } }
    const message = buildInternalCustomMessageParams(simple).message as string
    expect(JSON.parse(Buffer.from(message.slice(prefix.length), 'base64').toString('utf8'))).toEqual(simple)
  })

  it('完整 prompt 帧：{id,type:"prompt",message}，仍是单行', () => {
    const params = buildInternalCustomMessageParams(payload)
    const frame = serializeCommandFrame('cs-1', 'prompt', params)
    expect(JSON.parse(frame)).toEqual({ id: 'cs-1', type: 'prompt', message: params.message })
    expect(frame.includes('\n')).toBe(false)
  })
})

describe('steer / followUp / switch_session params', () => {
  it('steer / followUp：{message}（pi 命令名 steer / follow_up 由调用方 sendCommand 定）', () => {
    expect(buildSteerParams('interrupt')).toEqual({ message: 'interrupt' })
    expect(buildFollowUpParams('queue')).toEqual({ message: 'queue' })
  })

  it('switch_session：{sessionPath}（仅主 agent 消费——subagent 续聊走 spawn --session 直续）', () => {
    expect(buildSwitchSessionParams('/a/b.jsonl')).toEqual({ sessionPath: '/a/b.jsonl' })
  })
})

describe('完整命令帧（fire-and-forget 形态，pi-subagent-cli 消费）', () => {
  it('buildPromptCommandFrame：{id,type:"prompt",message[,streamingBehavior]}，不含换行', () => {
    const frame = buildPromptCommandFrame('req-1', { message: 'task text' })
    expect(frame).toBe('{"id":"req-1","type":"prompt","message":"task text"}')
    expect(frame.endsWith('\n')).toBe(false)

    const withBehavior = buildPromptCommandFrame('req-2', { message: 'm', streamingBehavior: 'followUp' })
    expect(JSON.parse(withBehavior)).toEqual({ id: 'req-2', type: 'prompt', message: 'm', streamingBehavior: 'followUp' })
  })

  it('buildGetStateCommandFrame：仅 id + type 两键', () => {
    const frame = buildGetStateCommandFrame('gs-1')
    expect(JSON.parse(frame)).toEqual({ id: 'gs-1', type: 'get_state' })
    expect(Object.keys(JSON.parse(frame)).sort()).toEqual(['id', 'type'])
  })

  it('buildGetCommandsCommandFrame：仅 id + type 两键（孙 pi bootstrap 前置校验同族）', () => {
    const frame = buildGetCommandsCommandFrame('gc-1')
    expect(JSON.parse(frame)).toEqual({ id: 'gc-1', type: 'get_commands' })
    expect(Object.keys(JSON.parse(frame)).sort()).toEqual(['id', 'type'])
    expect(frame.endsWith('\n')).toBe(false)
  })

  it('buildSetModelCommandFrame：{id,type:"set_model",provider,modelId}（[subagent-model-switch §7.3] 与既有命令帧同型：单行 JSON、LF 分界、无换行；载荷对齐 pi rpc-types.d.ts RpcCommand 联合的 set_model 成员）', () => {
    const frame = buildSetModelCommandFrame('sm-1', { provider: 'zai-coding-cn', modelId: 'glm-5.3-flash' })
    // 字段侧快照：与 buildPromptCommandFrame 同族——{id,type,...params} 键序 + 单行无换行
    expect(frame).toBe('{"id":"sm-1","type":"set_model","provider":"zai-coding-cn","modelId":"glm-5.3-flash"}')
    expect(frame.endsWith('\n')).toBe(false)
    expect(frame.includes('\n')).toBe(false)
    const parsed = JSON.parse(frame) as Record<string, unknown>
    expect(Object.keys(parsed)).toEqual(['id', 'type', 'provider', 'modelId'])
  })

  it('serializeCommandFrame：{id,type,...params} 键序', () => {
    expect(serializeCommandFrame('i', 'abort', {})).toBe('{"id":"i","type":"abort"}')
  })
})

describe('buildUiResponseFrame（subagent 形态：UiResponse tag 判别）', () => {
  it('value / confirmed / cancelled 三分支形状', () => {
    expect(JSON.parse(buildUiResponseFrame('r1', { value: 'hello' })!)).toEqual({
      type: 'extension_ui_response', id: 'r1', value: 'hello',
    })
    expect(JSON.parse(buildUiResponseFrame('r2', { confirmed: false })!)).toEqual({
      type: 'extension_ui_response', id: 'r2', confirmed: false,
    })
    expect(JSON.parse(buildUiResponseFrame('r3', { cancelled: true })!)).toEqual({
      type: 'extension_ui_response', id: 'r3', cancelled: true,
    })
  })

  it('ack（fire-and-forget method，SR-5）→ undefined（不写 stdin）', () => {
    expect(buildUiResponseFrame('r4', { ack: true })).toBeUndefined()
  })

  it('判别优先级：value > confirmed > cancelled（复合形状按 value 取）', () => {
    const frame = buildUiResponseFrame('r5', { value: 'v', confirmed: true })
    expect(JSON.parse(frame!)).toEqual({ type: 'extension_ui_response', id: 'r5', value: 'v' })
  })

  it('序列化失败（循环引用/BigInt）→ onSerializeError 出声 + 降级 cancelled', () => {
    const onSerializeError = vi.fn()
    const circular: Record<string, unknown> = { a: 1 }
    circular.self = circular
    const frame = buildUiResponseFrame('r6', { value: circular }, { onSerializeError })
    expect(JSON.parse(frame!)).toEqual({ type: 'extension_ui_response', id: 'r6', cancelled: true })
    expect(onSerializeError).toHaveBeenCalledTimes(1)
    // 降级路径自身不受坏值影响（catch 后构造纯数据帧）
    expect(() => JSON.parse(frame!)).not.toThrow()
  })

  it('value 为合法 JSON 字符串 → 原样透传不二次转义', () => {
    const payload = JSON.stringify({ q: 'ans' })
    const frame = buildUiResponseFrame('r7', { value: payload })
    expect(JSON.parse(frame!).value).toBe(payload)
  })
})

describe('buildExtensionUiResponsePayload（主 agent / bridge 形态：raw + method 判别）', () => {
  it('response === null → cancelled:true（取消/超时，无论 method）', () => {
    expect(buildExtensionUiResponsePayload('r1', null)).toEqual({
      type: 'extension_ui_response', id: 'r1', cancelled: true,
    })
    expect(buildExtensionUiResponsePayload('r2', null, 'confirm')).toEqual({
      type: 'extension_ui_response', id: 'r2', cancelled: true,
    })
  })

  it("method === 'confirm' → confirmed:boolean（原值透传）", () => {
    expect(buildExtensionUiResponsePayload('r3', true, 'confirm')).toEqual({
      type: 'extension_ui_response', id: 'r3', confirmed: true,
    })
    expect(buildExtensionUiResponsePayload('r4', false, 'confirm').confirmed).toBe(false)
  })

  it('其余（select/input/editor）→ value:String(response)（对象 String 化为 [object Object] 是调用方序列化责任）', () => {
    expect(buildExtensionUiResponsePayload('r5', 'option-a')).toEqual({
      type: 'extension_ui_response', id: 'r5', value: 'option-a',
    })
    const objValue = buildExtensionUiResponsePayload('r6', { a: 1 }, 'select').value
    expect(objValue).toBe('[object Object]')
  })
})
