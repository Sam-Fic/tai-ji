// FormSheet dialog 四型作答组件级单测（remote-use-mobile-v2 §6.5 四型映射；验收条款 1）。
//
// 锁定（form 通道链路集成断言在 mobile-form.spec；本文件组件级补 dialog 分发面）：
// - confirm：确认回传 true / 取消上抛 cancel（App 编排转 respond null——回传 null 的
//   协议落点同源验证见 mobile-form.spec「取消 → respond null」用例，两通道同一编排函数）
// - select：未选确认禁用；选中回传 value 字符串
// - input：单行文本回传字符串
// - editor：多行 Textarea + prefill 预填 + 等宽字体（v1 CompanionBand editor 实装形态）
// - 未知 method：只读降级（ERR3——不白屏、无作答钮）
// - submitSuspended（§6.23）：form/planReview 节禁答 + description 提示在场；dialog 节
//   与 form 通道恢复事件解耦（不受挂起禁答——回传面独立，送达判定自带）
//
// 呈现查询 = Sheet portal 到 body（sheet.test.ts 同款）；回传断言走 emitted 事件
// （App 编排路由两通道的集成面在 mobile-form.spec / mobile-companion-band.spec）。
//
// 词表半（§6.5 放行词表单一来源约束）：dialog 型放行词表 = shared ExtensionInteractMethod
// 全集的双向对照——本文件把「无手写字面量漂移」扩展为运行时断言（词表键集 ≡ 类型全集），
// FormSheet 分发面只认这四型（纯函数段在文件末，无 DOM 依赖）。
import { describe, expect, it, afterEach } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import FormSheet from '../FormSheet.vue'
import { i18n } from '../../i18n'
import { DIALOG_METHODS, DIALOG_METHODS_COVERAGE_LOCK, isDialogMethod } from '../dialog-methods'
import type { DialogRequest } from '@taiji/ui/extension-host'

function bodyEl(testid: string): HTMLElement | null {
  return document.body.querySelector(`[data-testid="${testid}"]`)
}

function expectBodyEl(testid: string): HTMLElement {
  const el = bodyEl(testid)
  if (!el) throw new Error(`[data-testid="${testid}"] 未挂载（Sheet portal 内容缺失）`)
  return el
}

function dialogReq(overrides: Partial<DialogRequest>): DialogRequest {
  return {
    source: 'pi',
    sessionId: 'sid-fs',
    requestId: 'req-fs-1',
    method: 'confirm',
    message: '确认执行？',
    receivedAt: 0,
    ...overrides,
  }
}

function mountSheet(props: Record<string, unknown>) {
  return mount(FormSheet, {
    global: { plugins: [i18n] },
    props: { open: true, dialog: dialogReq({}), ...props },
    attachTo: document.body,
  })
}

function click(testid: string): void {
  ;(expectBodyEl(testid) as HTMLElement).click()
}

afterEach(() => {
  document.body.innerHTML = ''
})

describe('FormSheet dialog 四型（§6.5 泛化承接）', () => {
  it('confirm：确认回传 true；取消上抛 cancel（App 编排转 respond null，协议断言同源 mobile-form.spec）', async () => {
    const wrapper = mountSheet({})
    await flushPromises()
    click('form-sheet-dialog-ok')
    await flushPromises()
    expect(wrapper.emitted('submit')).toEqual([[{ requestId: 'req-fs-1', result: true }]])

    click('form-sheet-dialog-cancel')
    await flushPromises()
    expect(wrapper.emitted('cancel')).toEqual([[{ requestId: 'req-fs-1', source: 'dialog' }]])
    wrapper.unmount()
  })

  it('select：未选确认禁用；选中回传 value 字符串（clarify Q3 流式形态）', async () => {
    const wrapper = mountSheet({
      dialog: dialogReq({
        method: 'select',
        message: undefined,
        options: [
          { label: '方案 A', value: 'a', description: '描述 A' },
          { label: '方案 B', value: 'b' },
        ],
      }),
    })
    await flushPromises()
    expect((expectBodyEl('form-sheet-dialog-ok') as HTMLButtonElement).disabled).toBe(true)

    ;(expectBodyEl('form-sheet-dialog-option-a') as HTMLElement).click()
    await flushPromises()
    expect((expectBodyEl('form-sheet-dialog-ok') as HTMLButtonElement).disabled).toBe(false)
    click('form-sheet-dialog-ok')
    await flushPromises()
    expect(wrapper.emitted('submit')).toEqual([[{ requestId: 'req-fs-1', result: 'a' }]])
    wrapper.unmount()
  })

  it('input：单行文本回传字符串', async () => {
    const wrapper = mountSheet({ dialog: dialogReq({ method: 'input', message: undefined, default: '' }) })
    await flushPromises()
    const input = expectBodyEl('form-sheet-dialog-input') as HTMLInputElement
    input.value = '我的回答'
    input.dispatchEvent(new Event('input'))
    await flushPromises()
    click('form-sheet-dialog-ok')
    await flushPromises()
    expect(wrapper.emitted('submit')).toEqual([[{ requestId: 'req-fs-1', result: '我的回答' }]])
    wrapper.unmount()
  })

  it('editor：多行 Textarea + prefill 预填 + 等宽字体（v1 editor 实装形态对账）', async () => {
    const wrapper = mountSheet({
      dialog: dialogReq({ method: 'editor', message: undefined, prefill: '预填的多行\n草稿' }),
    })
    await flushPromises()
    const editor = expectBodyEl('form-sheet-dialog-editor') as HTMLTextAreaElement
    // 多行 Textarea + 等宽（font-mono 类，v1 CompanionBand 同款）
    expect(editor.tagName).toBe('TEXTAREA')
    expect(editor.className).toContain('font-mono')
    // prefill 预填（v1 语义：default ?? prefill）
    expect(editor.value).toBe('预填的多行\n草稿')

    editor.value = '改后的内容'
    editor.dispatchEvent(new Event('input'))
    await flushPromises()
    click('form-sheet-dialog-ok')
    await flushPromises()
    expect(wrapper.emitted('submit')).toEqual([[{ requestId: 'req-fs-1', result: '改后的内容' }]])
    wrapper.unmount()
  })

  it('未知 method：只读降级（ERR3）——method 原文展示、无作答/取消钮', async () => {
    const wrapper = mountSheet({ dialog: dialogReq({ method: 'wizard' as never }) })
    await flushPromises()
    expect(bodyEl('form-sheet-dialog-unknown')?.textContent).toBe('wizard')
    expect(bodyEl('form-sheet-dialog-ok')).toBeNull()
    expect(bodyEl('form-sheet-dialog-cancel')).toBeNull()
    expect(wrapper.emitted('submit')).toBeUndefined()
    wrapper.unmount()
  })

  it('submitSuspended（§6.23）：form/planReview 节禁答 + description 提示在场；dialog 节解耦不受禁（对账完成前 form 面不可作答，dialog 回传面独立）', async () => {
    // dialog 节：挂起不禁答（§6.23 恢复链去合取化——dialog 作答走 queue 回传面，
    // 未送达保留重试，不被 form 通道恢复事件连带锁死）
    const dialogSheet = mountSheet({ submitSuspended: true })
    await flushPromises()
    expect((expectBodyEl('form-sheet-dialog-ok') as HTMLButtonElement).disabled).toBe(false)
    expect((expectBodyEl('form-sheet-dialog-cancel') as HTMLButtonElement).disabled).toBe(false)
    click('form-sheet-dialog-ok')
    await flushPromises()
    expect(dialogSheet.emitted('submit')).toEqual([[{ requestId: 'req-fs-1', result: true }]])
    // dialog-only 呈现不显示「对账中」提示（被禁答面不存在）
    expect(bodyEl('sheet-description')?.textContent ?? '').toBe('')
    dialogSheet.unmount()

    // planReview 节：挂起禁答面保持（form 通道恢复事件驱动）+ description 提示在场
    const planSheet = mountSheet({
      dialog: undefined,
      planReview: { requestId: 'req-fs-2' },
      submitSuspended: true,
    })
    await flushPromises()
    expect((expectBodyEl('form-sheet-plan-review-approve') as HTMLButtonElement).disabled).toBe(true)
    expect((expectBodyEl('form-sheet-plan-review-dismiss') as HTMLButtonElement).disabled).toBe(true)
    const hint = bodyEl('sheet-description')?.textContent ?? ''
    expect(hint.length).toBeGreaterThan(0)
    expect(hint.includes('对账') || hint.toLowerCase().includes('reconcil')).toBe(true)
    planSheet.unmount()
  })

  it('allowCancel=false：取消钮隐藏（协议显式收窄，v1 band 同语义）', async () => {
    const wrapper = mountSheet({ dialog: dialogReq({ allowCancel: false }) })
    await flushPromises()
    expect(bodyEl('form-sheet-dialog-cancel')).toBeNull()
    wrapper.unmount()
  })
})

// ── dialog 放行词表（§6.5 单一来源；纯函数段）────────────────────────────────────

describe('dialog 放行词表（§6.5 单一来源）', () => {
  it('词表 = 四型全集（confirm/select/input/editor），顺序即分发呈现序', () => {
    expect([...DIALOG_METHODS]).toEqual(['confirm', 'select', 'input', 'editor'])
  })

  it('编译锁在位（shared 扩型时反向穷举检查编译红——运行时锚定其存在防误删）', () => {
    expect(DIALOG_METHODS_COVERAGE_LOCK).toBe(true)
  })

  it('isDialogMethod：四型放行、其余拒收（ERR3 只读降级分支判据）', () => {
    for (const m of DIALOG_METHODS) {
      expect(isDialogMethod(m)).toBe(true)
    }
    expect(isDialogMethod('wizard')).toBe(false)
    expect(isDialogMethod('')).toBe(false)
    expect(isDialogMethod(42)).toBe(false)
    expect(isDialogMethod(undefined)).toBe(false)
  })
})
