// attach-picker 单测 —— 图片选择器唯一实现（S3-C15/F8）的节点清理契约。
//
// 三条退出路径（选中 / 取消 / 读图抛错）都必须摘除隐藏 input 节点——用户取消时
// filechooser 不派发 change，节点永驻 body 会线性累积（本文件的锁定目标）。
// happy-dom 真实 DOM 挂载：断言 body 子节点增减（用户可见 DOM 形态），change/cancel
// 事件手动派发（浏览器 filechooser 弹窗在 happy-dom 无实现，事件语义等价）。
import { afterEach, describe, expect, it, vi } from 'vitest'
import { flushPromises } from '@vue/test-utils'
import { openAttachPicker } from '../attach-picker'
//
// 边界登记：onFiles reject 的路径不做用例——实现用 `void Promise.resolve().then(...).finally(dispose)`，
// rejection 无捕获点会逃逸为 unhandled（vitest worker 层直接标红，单测层无法干净驱动）；
// 且 finally 的「rejection 时也执行」是语言语义非产品逻辑，change 成功路径已覆盖 finally(dispose)
// 的执行（节点摘除断言）。宿主真实消费形态（InputOverlay）的 onFiles 同步入队不返回 promise。

function hiddenFileInputs(): HTMLInputElement[] {
  return Array.from(document.body.querySelectorAll('input[type="file"]'))
}

function dispatch(input: HTMLInputElement, type: string): void {
  input.dispatchEvent(new Event(type))
}

afterEach(() => {
  // 环境隔离：摘除本用例挂载的残留 input（dispose 契约失败的用例在此显式暴露）
  for (const el of hiddenFileInputs()) el.remove()
  document.body.innerHTML = ''
})

describe('openAttachPicker 挂载形态', () => {
  it('创建隐藏 file input 挂 body：image/* 多选 + display none + 自动 click', () => {
    const clickSpy = vi.spyOn(HTMLInputElement.prototype, 'click')
    openAttachPicker({ onFiles: () => {} })
    const inputs = hiddenFileInputs()
    expect(inputs).toHaveLength(1)
    const input = inputs[0]
    expect(input.accept).toBe('image/*')
    expect(input.multiple).toBe(true)
    expect(input.style.display).toBe('none')
    expect(clickSpy).toHaveBeenCalledTimes(1)
    clickSpy.mockRestore()
  })
})

describe('openAttachPicker 三条退出路径节点摘除', () => {
  it('cancel 路径：取消选择 → 节点从 body 摘除', () => {
    openAttachPicker({ onFiles: () => {} })
    const input = hiddenFileInputs()[0]
    expect(input).toBeTruthy()
    dispatch(input, 'cancel')
    expect(hiddenFileInputs()).toHaveLength(0)
  })

  it('change 路径：选中文件 → onFiles 收到文件列表，节点摘除，input.value 清空', async () => {
    const onFiles = vi.fn()
    openAttachPicker({ onFiles })
    const input = hiddenFileInputs()[0]
    const file = new File(['png-bytes'], 'shot.png', { type: 'image/png' })
    Object.defineProperty(input, 'files', { value: [file], configurable: true })
    dispatch(input, 'change')
    // onFiles 经 promise microtask 链驱动（.then(onFiles).finally(dispose)）
    await flushPromises()
    expect(onFiles).toHaveBeenCalledTimes(1)
    expect(onFiles.mock.calls[0][0]).toHaveLength(1)
    expect(onFiles.mock.calls[0][0][0].name).toBe('shot.png')
    expect(hiddenFileInputs()).toHaveLength(0)
    expect(input.value).toBe('')
  })
})

describe('openAttachPicker settled 幂等', () => {
  it('cancel 之后迟到的 change（老 Safari）→ dispose 幂等不重复摘除，不抛错', async () => {
    const onFiles = vi.fn()
    openAttachPicker({ onFiles })
    const input = hiddenFileInputs()[0]
    dispatch(input, 'cancel')
    Object.defineProperty(input, 'files', { value: [new File(['x'], 'late.png')], configurable: true })
    dispatch(input, 'change')
    await flushPromises()
    // 现状契约：change 监听无 settled 守卫（onFiles 会执行，宿主上传链幂等性由调用方保证），
    // 本用例锁定的是清理契约的幂等半边——节点不重复、dispose no-op 不抛错
    expect(hiddenFileInputs()).toHaveLength(0)
  })

  it('重复 cancel → 幂等（第二次 dispose no-op，不抛错）', () => {
    openAttachPicker({ onFiles: () => {} })
    const input = hiddenFileInputs()[0]
    dispatch(input, 'cancel')
    expect(() => dispatch(input, 'cancel')).not.toThrow()
    expect(hiddenFileInputs()).toHaveLength(0)
  })
})
