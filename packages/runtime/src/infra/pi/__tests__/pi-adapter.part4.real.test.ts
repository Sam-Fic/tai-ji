import { describe, expect, it, vi } from 'vitest'
import { translate } from '../event-adapter.js'
import type { ServerMessage } from '@taiji/shared'
import { SESSION_MANAGER_MARKER, UI_FORM_MARKER } from '@zhushanwen/extension-protocol'

type PiTestEvent_m5 = Record<string, unknown>

const SID_m2 = 'sess-d6'

// 来源：test/domains-bundle.test.ts（event-adapter-dialog-kind 节）
describe('event-adapter-bundle', () => {
describe('event-adapter-dialog-kind', () => {
// ── D6 映射表全覆盖（translate 纯函数层）────────────────────────

describe('D6 mapping table: dialog family → extension.dialog', () => {
  const dialogCases = [
    { method: 'select', extras: { options: ['a', 'b'] } },
    { method: 'confirm', extras: { message: 'sure?' } },
    { method: 'input', extras: { placeholder: 'type here' } },
    { method: 'editor', extras: { prefill: 'draft' } },
  ] as const

  for (const { method, extras } of dialogCases) {
    it(`${method} → extension.dialog with dialogKind='${method}' (no pi method name in frame)`, () => {
      const events = translate({ type: 'extension_ui_request', method, id: 'req-1', title: 'T', ...extras } as PiTestEvent_m5 as never, SID_m2)
      const frames = events.filter((e) => e.kind === 'message')
      expect(frames).toHaveLength(1)
      const msg = (frames[0] as { message: ServerMessage }).message
      expect(msg.type).toBe('extension.dialog')
      const payload = msg.payload as Record<string, unknown>
      expect(payload.dialogKind).toBe(method)
      // pi 词汇止点：帧载荷不携带 method 字段
      expect(payload).not.toHaveProperty('method')
      expect(payload.sessionId).toBe(SID_m2)
      expect(payload.requestId).toBe('req-1')
      // title 随帧透传（纯展示；marker 约定串不落在本用例——普通对话框 title 无路由职责）
      expect(payload.title).toBe('T')
    })
  }

  it('dialog frame pairs with the internal extension-ui routing event (dialogKind + method in sync)', () => {
    const events = translate({ type: 'extension_ui_request', method: 'confirm', id: 'req-2' } as PiTestEvent_m5 as never, SID_m2)
    const internal = events.find((e) => e.kind === 'extension-ui') as { method: string; payload: Record<string, unknown> }
    expect(internal).toBeTruthy()
    expect(internal.method).toBe('confirm') // runtime 内部回调参数（通用词）
    expect(internal.payload.dialogKind).toBe('confirm') // wire 帧字段（taiji 词表）
  })

  it('select + UI_FORM_MARKER → extension.dialog + form:true + dialogKind=select', () => {
    const formPayload = JSON.stringify({ formQuestions: [{ type: 'text', question: 'q1' }], allowCancel: false })
    const events = translate({ type: 'extension_ui_request', method: 'select', id: 'req-3', title: UI_FORM_MARKER, options: [formPayload] } as PiTestEvent_m5 as never, SID_m2)
    const frames = events.filter((e) => e.kind === 'message')
    expect(frames).toHaveLength(1)
    const msg = (frames[0] as { message: ServerMessage }).message
    expect(msg.type).toBe('extension.dialog')
    const payload = msg.payload as Record<string, unknown>
    expect(payload.form).toBe(true)
    expect(payload.dialogKind).toBe('select')
    expect(payload).not.toHaveProperty('method')
    expect(Array.isArray(payload.formQuestions)).toBe(true)
  })
})
describe('D6 mapping table: notify / setWidget / setStatus / set_editor_text / setTitle', () => {
  it('notify → extension:notify（出口与载荷零变化：sessionId/message/level，无 kind/dialogKind）', () => {
    const events = translate({ type: 'extension_ui_request', method: 'notify', id: 'req-n', message: 'hello', notifyType: 'warning' } as PiTestEvent_m5 as never, SID_m2)
    const frames = events.filter((e) => e.kind === 'message')
    expect(frames).toHaveLength(1)
    const msg = (frames[0] as { message: ServerMessage }).message
    expect(msg.type).toBe('extension:notify')
    expect(msg.payload).toEqual({ sessionId: SID_m2, message: 'hello', level: 'warn' })
  })

  it('setWidget（纯文本）→ extension:widget（载荷零变化：sessionId/widgetKey/lines，无 kind）', () => {
    const events = translate({ type: 'extension_ui_request', method: 'setWidget', id: 'req-w', widgetKey: 'k', widgetLines: ['l1'] } as PiTestEvent_m5 as never, SID_m2)
    const frames = events.filter((e) => e.kind === 'message')
    expect(frames).toHaveLength(1)
    const msg = (frames[0] as { message: ServerMessage }).message
    expect(msg.type).toBe('extension:widget')
    expect(msg.payload).toEqual({ sessionId: SID_m2, widgetKey: 'k', lines: ['l1'] })
  })

  it('setStatus → noop（状态栏退役，静默忽略不产帧）', () => {
    const events = translate({ type: 'extension_ui_request', method: 'setStatus', id: 'req-s', statusKey: 'model', statusText: 'gpt-x' } as PiTestEvent_m5 as never, SID_m2)
    expect(events).toEqual([{ kind: 'noop' }])
  })

  it('set_editor_text → extension:setEditorText（载荷零变化，无 kind）', () => {
    const events = translate({ type: 'extension_ui_request', method: 'set_editor_text', id: 'req-e', text: 'body' } as PiTestEvent_m5 as never, SID_m2)
    const frames = events.filter((e) => e.kind === 'message')
    expect(frames).toHaveLength(1)
    const msg = (frames[0] as { message: ServerMessage }).message
    expect(msg.type).toBe('extension:setEditorText')
    expect(msg.payload).toEqual({ sessionId: SID_m2, text: 'body' })
  })

  it('setTitle → warn + noop（宿主不实现，无出口）', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const events = translate({ type: 'extension_ui_request', method: 'setTitle', id: 'req-t', title: 'win title' } as PiTestEvent_m5 as never, SID_m2)
      expect(events).toEqual([{ kind: 'noop' }])
      expect(warnSpy).toHaveBeenCalledTimes(1)
      // warn 形态：前缀串 + method 值两参（保留 pi 升级语义可诊断）
      expect(warnSpy.mock.calls[0]?.slice(0, 2).join(' ')).toContain('setTitle')
    } finally {
      warnSpy.mockRestore()
    }
  })

  it('未知 method → warn + noop（兜底保持）', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const events = translate({ type: 'extension_ui_request', method: 'future_method', id: 'req-u' } as PiTestEvent_m5 as never, SID_m2)
      expect(events).toEqual([{ kind: 'noop' }])
      expect(warnSpy).toHaveBeenCalledTimes(1)
    } finally {
      warnSpy.mockRestore()
    }
  })
})
describe('D6 mapping table: runtime-internal marker channels (no frontend broadcast)', () => {
  it('select + SESSION_MANAGER_MARKER → session-manager-ui 内部 kind，零 WS 帧', () => {
    const payload = JSON.stringify({ action: 'list', params: {} })
    const events = translate({ type: 'extension_ui_request', method: 'select', id: 'req-sm', title: SESSION_MANAGER_MARKER, options: [payload] } as PiTestEvent_m5 as never, SID_m2)
    expect(events).toHaveLength(1)
    expect(events[0]?.kind).toBe('session-manager-ui')
    expect(events.filter((e) => e.kind === 'message')).toHaveLength(0)
  })
})
});
});
