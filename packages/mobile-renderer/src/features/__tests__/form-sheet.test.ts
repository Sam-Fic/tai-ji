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
import { nextTick } from 'vue'
import FormSheet from '../FormSheet.vue'
import FormRequestSection from '../FormRequestSection.vue'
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

// ── FormRequestSection C0 塔陷修复（选项行 label/说明布局形态锁定）─────────────
//
// 塌陷根因（C0）：选项卡内 label（flex-1 min-w-0）与 description（无 flex 约束）原为
// 同一 flex 行的两个并列 span——说明文字基准宽 = 整句不换行先把行占满，label 只分到
// 剩余 0-42px 被挤成一字一行并与说明重叠。修复形态 = 两段文字进同一纵向容器
// （label 一行、说明排下方），说明不参与横向分配。本组用例锁定修复后的 DOM 形态，
// 防回归到「同行并列」结构。
describe('FormRequestSection C0 选项行塔陷修复（label/说明同纵向容器）', () => {
  function mountSection(request: Record<string, unknown>) {
    // 文案语言随测试环境 navigator.language（happy-dom 默认 en-US），断言中文键须显式钉 zh-CN
    i18n.global.locale.value = 'zh-CN'
    return mount(FormRequestSection, {
      global: { plugins: [i18n] },
      props: { request } as never,
      attachTo: document.body,
    })
  }

  it('选项卡直接子元素 = 指示器 + 纵向文本容器；label 与 description 不同一 flex 行', () => {
    const wrapper = mountSection({
      form: true,
      formQuestions: [
        {
          type: 'choice',
          header: 'db',
          question: '用哪个数据库？',
          options: [
            { label: 'PostgreSQL', description: '默认推荐，事务与 JSON 支持完整' },
            { label: 'MySQL' },
          ],
        },
      ],
    })
    const card = wrapper.find('[data-testid="form-sheet-option-PostgreSQL"]')
    expect(card.exists()).toBe(true)
    const textCol = card.element.children[1] as HTMLElement
    expect(textCol).toBeDefined()
    // 纵向容器形态（flex-col）——label 与说明排下方，说明不参与横向分配
    expect(textCol.className).toContain('flex-col')
    const [label, desc] = Array.from(textCol.children) as HTMLElement[]
    expect(label.textContent).toBe('PostgreSQL')
    expect(desc.textContent).toBe('默认推荐，事务与 JSON 支持完整')
    // 无 description 的选项：文本容器只含 label，不留空说明占位
    const plainCard = wrapper.find('[data-testid="form-sheet-option-MySQL"]')
    const plainCol = plainCard.element.children[1] as HTMLElement
    expect(plainCol.children).toHaveLength(1)
    expect(plainCol.children[0]!.textContent).toBe('MySQL')
    wrapper.unmount()
  })

  it('Other 选中后输入框在该卡内部展开（col-span-2 卡内形态）并自动聚焦', async () => {
    const wrapper = mountSection({
      form: true,
      formQuestions: [
        { type: 'choice', header: 'db', question: '用哪个数据库？', options: [{ label: 'pg' }] },
      ],
    })
    ;(wrapper.find('[data-testid="form-sheet-option-__other__"]').element as HTMLElement).click()
    await flushPromises()
    const otherInput = wrapper.find('[data-testid="form-sheet-other-input"]')
    expect(otherInput.exists()).toBe(true)
    // 卡内展开形态：输入框父元素 = Other 选项卡（占满第二行 col-span-2，与选项列同缘）
    const card = wrapper.find('[data-testid="form-sheet-option-__other__"]').element
    expect(otherInput.element.parentElement).toBe(card)
    expect(otherInput.element.className).toContain('col-span-2')
    // 选中后自动聚焦（桌面 ChoiceQuestion 同形态）
    expect(document.activeElement).toBe(otherInput.element)
    wrapper.unmount()
  })
})

// ── FormRequestSection C1 一题一屏 stepper（重设计形态锁定）─────────────────
//
// 语义对齐桌面 FormOverlay：states 壳持编辑态 + activeIdx 导航；呈现按
// mobile-redesign-demo §1 方案侧（分段进度条 + kicker + 题型标签 + 底部常驻操作条）。
describe('FormRequestSection 一题一屏 stepper（C1 重设计）', () => {
  const multiQuestionRequest = {
    form: true,
    formQuestions: [
      { type: 'choice', header: 'db', question: '用哪个数据库？', options: [{ label: 'pg' }, { label: 'mysql' }] },
      { type: 'choice', header: 'feat', question: '要哪些功能？', multi: true, options: [{ label: 'cache' }, { label: 'auth' }] },
      { type: 'text', header: 'note', question: '补充说明？' },
    ],
  }

  function mountSection(request: Record<string, unknown>, props: Record<string, unknown> = {}) {
    // 文案语言随测试环境 navigator.language（happy-dom 默认 en-US），断言中文键须显式钉 zh-CN
    i18n.global.locale.value = 'zh-CN'
    return mount(FormRequestSection, {
      global: { plugins: [i18n] },
      props: { request, ...props } as never,
      attachTo: document.body,
    })
  }

  function kicker(wrapper: ReturnType<typeof mount>): string {
    return (wrapper.find('[data-testid="form-sheet-kicker"]').element as HTMLElement).textContent ?? ''
  }

  function typeLabel(wrapper: ReturnType<typeof mount>): string {
    return (wrapper.find('[data-testid="form-sheet-question-type"]').element as HTMLElement).textContent ?? ''
  }

  it('一次只渲染一道题：进度条段数 = 题数；kicker 问题 n / N + 题型标签随导航更新', () => {
    const wrapper = mountSection(multiQuestionRequest)
    // 分段进度条（段数 = 题数；当前段 on 实心 accent）
    expect(wrapper.findAll('[data-testid="form-sheet-progress-seg-0"]')).toHaveLength(1)
    expect(wrapper.find('[data-testid="form-sheet-progress-seg-1"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="form-sheet-progress-seg-2"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="form-sheet-progress-seg-3"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="form-sheet-progress-seg-0"]').classes()).toContain('bg-accent')
    // kicker + 题型标签
    expect(kicker(wrapper)).toContain('问题 1 / 3')
    expect(typeLabel(wrapper)).toBe('单选')
    // 只渲染首题
    expect(wrapper.find('[data-testid="form-sheet-question-0"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="form-sheet-question-1"]').exists()).toBe(false)
    expect((wrapper.find('[data-testid="form-sheet-question-text"]').element as HTMLElement).textContent).toBe('用哪个数据库？')
    wrapper.unmount()
  })

  it('单选点选普通选项即自动前进下一题（无人工延迟；题型标签随题切换）', async () => {
    const wrapper = mountSection(multiQuestionRequest)
    ;(wrapper.find('[data-testid="form-sheet-option-pg"]').element as HTMLElement).click()
    await nextTick()
    // 无人工延迟：点选后立即前进到第二题（多选）
    expect(wrapper.find('[data-testid="form-sheet-question-1"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="form-sheet-question-0"]').exists()).toBe(false)
    expect(kicker(wrapper)).toContain('问题 2 / 3')
    expect(typeLabel(wrapper)).toBe('多选')
    // 已答段 done / 当前段 on
    expect(wrapper.find('[data-testid="form-sheet-progress-seg-0"]').classes()).not.toContain('bg-accent')
    expect(wrapper.find('[data-testid="form-sheet-progress-seg-1"]').classes()).toContain('bg-accent')
    wrapper.unmount()
  })

  it('上一题/下一题导航；往返后答案保留（多问编辑态不丢）', async () => {
    const wrapper = mountSection(multiQuestionRequest)
    // q0 单选：点选自动前进
    ;(wrapper.find('[data-testid="form-sheet-option-pg"]').element as HTMLElement).click()
    await nextTick()
    // q1 多选：点选不前进，手动下一题
    ;(wrapper.find('[data-testid="form-sheet-option-cache"]').element as HTMLElement).click()
    await nextTick()
    expect(wrapper.find('[data-testid="form-sheet-question-1"]').exists()).toBe(true)
    ;(wrapper.find('[data-testid="form-sheet-next"]').element as HTMLElement).click()
    await nextTick()
    // q2 文本题
    expect(kicker(wrapper)).toContain('问题 3 / 3')
    expect(typeLabel(wrapper)).toBe('文本')
    expect(wrapper.find('[data-testid="form-sheet-text-input-2"]').exists()).toBe(true)
    // 往返：上一题回 q1，多选答案保留；再回 q0，单选答案保留
    ;(wrapper.find('[data-testid="form-sheet-prev"]').element as HTMLElement).click()
    await nextTick()
    expect((wrapper.find('[data-testid="form-sheet-option-cache"]').element as HTMLElement).getAttribute('aria-checked')).toBe('true')
    ;(wrapper.find('[data-testid="form-sheet-prev"]').element as HTMLElement).click()
    await nextTick()
    expect((wrapper.find('[data-testid="form-sheet-option-pg"]').element as HTMLElement).getAttribute('aria-checked')).toBe('true')
    // 首题无上一题钮
    expect(wrapper.find('[data-testid="form-sheet-prev"]').exists()).toBe(false)
    wrapper.unmount()
  })

  it('未答满主按钮禁用并显示「还有 n 题未答」caption；答满切换「全部已答」', async () => {
    const wrapper = mountSection(multiQuestionRequest)
    const status = (): string => (wrapper.find('[data-testid="form-sheet-answer-status"]').element as HTMLElement).textContent ?? ''
    expect(status()).toContain('3 题未答')
    // q0 单选点选自动前进 → q1 多选选一项 → 下一题 → q2 文本（未答）
    ;(wrapper.find('[data-testid="form-sheet-option-pg"]').element as HTMLElement).click()
    await nextTick()
    expect(status()).toContain('2 题未答')
    ;(wrapper.find('[data-testid="form-sheet-option-cache"]').element as HTMLElement).click()
    await nextTick()
    ;(wrapper.find('[data-testid="form-sheet-next"]').element as HTMLElement).click()
    await nextTick()
    expect(status()).toContain('1 题未答')
    // 末题主按钮 = 提交回答，未答满禁用；填入文本后启用 + caption 翻转
    const submit = wrapper.find('[data-testid="form-sheet-form-submit"]')
    expect((submit.element as HTMLButtonElement).disabled).toBe(true)
    const ta = wrapper.find('[data-testid="form-sheet-text-input-2"]')
    ;(ta.element as HTMLTextAreaElement).value = '补充内容'
    ;(ta.element as HTMLTextAreaElement).dispatchEvent(new Event('input'))
    await nextTick()
    expect((wrapper.find('[data-testid="form-sheet-form-submit"]').element as HTMLButtonElement).disabled).toBe(false)
    expect(status()).toContain('全部已答')
    wrapper.unmount()
  })

  it('Other 选中不自动前进；Other 文本在导航往返后保留', async () => {
    const wrapper = mountSection(multiQuestionRequest)
    ;(wrapper.find('[data-testid="form-sheet-option-__other__"]').element as HTMLElement).click()
    await nextTick()
    // 选 Other 不前进（用户要输入文本）
    expect(wrapper.find('[data-testid="form-sheet-question-0"]').exists()).toBe(true)
    const input = wrapper.find('[data-testid="form-sheet-other-input"]')
    ;(input.element as HTMLInputElement).value = '自选的 TiDB'
    ;(input.element as HTMLInputElement).dispatchEvent(new Event('input'))
    await nextTick()
    // Other 选中 + 有文本 = 已答，下一题可前进；往返后 Other 文本保留且输入框仍在卡内展开
    ;(wrapper.find('[data-testid="form-sheet-next"]').element as HTMLElement).click()
    await nextTick()
    expect(wrapper.find('[data-testid="form-sheet-question-1"]').exists()).toBe(true)
    ;(wrapper.find('[data-testid="form-sheet-prev"]').element as HTMLElement).click()
    await nextTick()
    const inputAgain = wrapper.find('[data-testid="form-sheet-other-input"]')
    expect(inputAgain.exists()).toBe(true)
    expect((inputAgain.element as HTMLInputElement).value).toBe('自选的 TiDB')
    wrapper.unmount()
  })

  it('选项卡 Enter / Space 切换（IME 组合输入中的 Enter 不触发）', async () => {
    const wrapper = mountSection(multiQuestionRequest)
    const card = wrapper.find('[data-testid="form-sheet-option-pg"]')
    // IME 组合中：Enter 是候选词确认，不切换
    card.element.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, isComposing: true }))
    await nextTick()
    expect(card.element.getAttribute('aria-checked')).toBe('false')
    // 组合结束后 Enter 切换 → 单选自动前进
    card.element.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await nextTick()
    expect(wrapper.find('[data-testid="form-sheet-question-1"]').exists()).toBe(true)
    wrapper.unmount()
  })

  it('Tab 在问题间循环导航（多问时；题型标签跟随）', async () => {
    const wrapper = mountSection(multiQuestionRequest)
    // Vue invoker 防重放守卫（runtime-dom createInvoker）：事件 _vts（Date.now 毫秒）≤
    // 注册时刻 attached 时静默丢弃。mount 与 dispatch 同步相邻（同毫秒概率高）会让
    // invoker 被跳过，与浏览器真实时序（注册与派发必跨毫秒）不符——预置 _vts（当前
    // 毫秒 + 1，必大于注册时刻）确定性绕开毫秒撞车。
    const mkTabEvent = (): KeyboardEvent => {
      const e = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }) as KeyboardEvent & { _vts?: number }
      e._vts = Date.now() + 1
      return e
    }
    wrapper.find('[data-testid="form-sheet-option-pg"]').element.dispatchEvent(mkTabEvent())
    await flushPromises()
    expect(kicker(wrapper)).toContain('问题 2 / 3')
    // 末题前先到末题：Tab 循环到第 3 题（文本），再 Tab 循环回首题（同样预置 _vts）
    ;(wrapper.find('[data-testid="form-sheet-option-cache"]').element as HTMLElement).dispatchEvent(mkTabEvent())
    await flushPromises()
    expect(kicker(wrapper)).toContain('问题 3 / 3')
    ;(wrapper.find('[data-testid="form-sheet-text-input-2"]').element as HTMLElement).dispatchEvent(mkTabEvent())
    await flushPromises()
    expect(kicker(wrapper)).toContain('问题 1 / 3')
    wrapper.unmount()
  })

  it('单问表单：无进度条；kicker 问题 1 / 1 + 题型标签；无上一题/下一题（直接呈现题目 + 提交钮）；新请求归位首题', async () => {
    const wrapper = mountSection({
      form: true,
      formQuestions: [{ type: 'choice', header: 'db', question: '用哪个数据库？', options: [{ label: 'pg' }] }],
    })
    // 进度条仅多问渲染（单问无导航语义）；kicker 恒渲染（题型标签单问仍有效）
    expect(wrapper.find('[data-testid="form-sheet-progress"]').exists()).toBe(false)
    expect(kicker(wrapper)).toContain('问题 1 / 1')
    expect(wrapper.find('[data-testid="form-sheet-next"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="form-sheet-form-submit"]').exists()).toBe(true)
    // 新请求（requestId 变化）→ 回到首题（单问 → 多问切换后 activeIdx 归零）
    await wrapper.setProps({ request: multiQuestionRequest } as never)
    await nextTick()
    expect(kicker(wrapper)).toContain('问题 1 / 3')
    expect(wrapper.find('[data-testid="form-sheet-progress"]').exists()).toBe(true)
    wrapper.unmount()
  })

  it('同 questionKey 二连请求：新请求到达清空残留答案（UI-S1 对齐桌面每请求新实例语义）', async () => {
    // 同 header（questionKey 同源）同题干、不同 requestId 的两请求——模拟 agent 重发修正版表单
    const makeRequest = (id: string) => ({
      requestId: id,
      form: true,
      formQuestions: [{ type: 'choice', header: 'db', question: '用哪个数据库？', options: [{ label: 'pg' }, { label: 'mysql' }] }],
    })
    const wrapper = mountSection(makeRequest('req-ui-s1-a'))
    // 请求 A 答一半（选中 pg）
    ;(wrapper.find('[data-testid="form-sheet-option-pg"]').element as HTMLElement).click()
    await nextTick()
    expect((wrapper.find('[data-testid="form-sheet-option-pg"]').element as HTMLElement).getAttribute('aria-checked')).toBe('true')
    expect((wrapper.find('[data-testid="form-sheet-form-submit"]').element as HTMLButtonElement).disabled).toBe(false)
    // 同 key 新请求 B 到达：残留答案必须清（否则用户直接提交非预期答案）
    await wrapper.setProps({ request: makeRequest('req-ui-s1-b') } as never)
    await nextTick()
    expect((wrapper.find('[data-testid="form-sheet-option-pg"]').element as HTMLElement).getAttribute('aria-checked')).not.toBe('true')
    expect((wrapper.find('[data-testid="form-sheet-form-submit"]').element as HTMLButtonElement).disabled).toBe(true)
    // 重建后作答链路完好：重新选中 + 提交回传 requestId B（payload 不含 A 的残留）
    ;(wrapper.find('[data-testid="form-sheet-option-mysql"]').element as HTMLElement).click()
    await nextTick()
    ;(wrapper.find('[data-testid="form-sheet-form-submit"]').element as HTMLElement).click()
    await nextTick()
    expect(wrapper.emitted('submit')).toEqual([[{ requestId: 'req-ui-s1-b', result: JSON.stringify({ db: 'mysql' }) }]])
    wrapper.unmount()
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
