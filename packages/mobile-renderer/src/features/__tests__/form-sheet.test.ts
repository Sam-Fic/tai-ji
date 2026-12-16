import { describe, expect, it, afterEach } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import FormSheet from '../FormSheet.vue'
import { DIALOG_METHODS, DIALOG_METHODS_COVERAGE_LOCK, isDialogMethod } from '../dialog-methods'
import { i18n } from '../../i18n'
import type { DialogRequest } from '@taiji/ui/extension-host'
import PermissionSheet from '../PermissionSheet.vue'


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

// ======== 来源：dialog-methods.test.ts（§6.5 放行词表单一来源；纯词表断言随 FormSheet 分发面归并同文件）========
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

// ══════════════════════════════ permission-sheet.test.ts 并入区（2026-12-16 fold）══════════════════════════════
//
// PermissionSheet 呈现测试（§6.18 无归属一等分支 + F8 审批面）——sheet 呈现范式同族并入，用例逐字保留（bodyEl 复用宿主；mountSheet 改名 permMountSheet——两者挂载组件不同）。


function permMountSheet(props: Record<string, unknown>) {
  return mount(PermissionSheet, {
    global: { plugins: [i18n] },
    props: {
      open: true,
      pluginId: 'tasks',
      permissions: ['fs.read', 'net.fetch'],
      pending: true,
      ...props,
    },
    attachTo: document.body,
  })
}

afterEach(() => {
  document.body.innerHTML = ''
})

describe('PermissionSheet（§6.18 无归属一等分支 + F8 审批面）', () => {
  it('权限作用域逐条列出 + 全局呈现（无归属分支：不渲染会话归属锚点）', async () => {
    const wrapper = permMountSheet({})
    await flushPromises()
    // 逐条作用域（可作答面）
    expect(bodyEl('permission-sheet-perm-fs.read')?.textContent).toBe('fs.read')
    expect(bodyEl('permission-sheet-perm-net.fetch')?.textContent).toBe('net.fetch')
    // 全局呈现：作用域提示行标明进程级请求；渲染树内无会话归属锚点（无会话名/会话行
    // testid 域——V-6 不成立时归属位不存在即「一等分支」的呈现语义）
    const hint = bodyEl('permission-sheet-scope-hint')?.textContent ?? ''
    expect(hint.includes('进程级请求') || hint.includes('process-level')).toBe(true)
    expect(wrapper.find('[data-testid="permission-sheet-session"]').exists()).toBe(false)
    wrapper.unmount()
  })

  it('拒绝在左（安全侧；中性 ghost 档）+ 允许在右（次级强调档，非实心主按钮）', async () => {
    const wrapper = permMountSheet({})
    await flushPromises()
    const deny = bodyEl('permission-sheet-deny')
    const approve = bodyEl('permission-sheet-approve')
    expect(deny).not.toBeNull()
    expect(approve).not.toBeNull()
    // 左右序：footer 内 deny 在 approve 之前
    const footer = deny!.parentElement!
    const children = Array.from(footer.children)
    expect(children.indexOf(deny!)).toBeLessThan(children.indexOf(approve!))
    // §10.16 形态反转：拒绝 = 中性 ghost 档（无 destructive 软底，不做视觉劝导）
    expect(deny!.className).not.toContain('bg-danger-soft')
    expect(deny!.className).toContain('hover:bg-surface-hover')
    // 允许 = 次级强调档（非实心主按钮：default 档的 bg-accent 实底不在场）
    expect(approve!.className).not.toContain('bg-accent')
    expect(approve!.className).toContain('bg-transparent')
    wrapper.unmount()
  })

  it('作答上抛：approve 携带 pluginId+permissions、deny 携带 pluginId', async () => {
    // approve 与 deny 各用独立 wrapper：submitting 防重 guard（mobile-action-notice-correctness
    // 修复引入，§6.5 假成功窗口封堵同族）在提交后禁二次作答，同 wrapper 连点不再是合法用法
    const approveWrapper = permMountSheet({})
    await flushPromises()
    ;(bodyEl('permission-sheet-approve') as HTMLElement).click()
    await flushPromises()
    expect(approveWrapper.emitted('approve')).toEqual([[{ pluginId: 'tasks', permissions: ['fs.read', 'net.fetch'] }]])
    approveWrapper.unmount()

    const denyWrapper = permMountSheet({})
    await flushPromises()
    ;(bodyEl('permission-sheet-deny') as HTMLElement).click()
    await flushPromises()
    expect(denyWrapper.emitted('deny')).toEqual([[{ pluginId: 'tasks' }]])
    denyWrapper.unmount()
  })

  it('防重 guard：提交后 submitting 期内二次作答不再上抛', async () => {
    const wrapper = permMountSheet({})
    await flushPromises()
    ;(bodyEl('permission-sheet-approve') as HTMLElement).click()
    await flushPromises()
    ;(bodyEl('permission-sheet-deny') as HTMLElement).click()
    await flushPromises()
    expect(wrapper.emitted('approve')).toHaveLength(1)
    expect(wrapper.emitted('deny')).toBeUndefined()
    wrapper.unmount()
  })

  it('BM3 假成功红线呈现面：error=true 显形错误行（RPC 失败弹窗不关供重试）', async () => {
    const wrapper = permMountSheet({ error: true })
    await flushPromises()
    expect(bodyEl('permission-sheet-error')).not.toBeNull()
    // 错误在位时作答钮仍可用（重试面）
    expect(bodyEl('permission-sheet-approve')).not.toBeNull()
    wrapper.unmount()
  })

  it('pending=false 或 pluginId 空：Sheet 内容门关闭（已收尾/过期撤窗后不渲染浮层内容）', async () => {
    const wrapper = permMountSheet({ pending: false })
    await flushPromises()
    expect(bodyEl('sheet-content')).toBeNull()
    wrapper.unmount()

    const empty = permMountSheet({ pluginId: '' })
    await flushPromises()
    expect(bodyEl('sheet-content')).toBeNull()
    empty.unmount()
  })
})
