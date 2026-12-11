/**
 * attach-picker —— 图片选择器的唯一实现（S3-C15/F8：此前 Composer 与 InputOverlay 各有一份
 * 同构副本，且都只在 change 回调里 remove —— 用户点「取消」时 filechooser 不派发 change，
 * 隐藏 input 永驻 body，重复取消线性累积）。
 *
 * 清理契约：三条退出路径（选中 / 取消 / 读图抛错）都必须摘除节点。cancel 事件足以覆盖
 * 取消路径（Chromium/Safari 均派发）；`cancel` 之后仍可能收到迟到的 change（老 Safari），
 * 故 change 里再做一次 removeAttachment 式的幂等摘除。
 */
const PICKER_CANCEL_EVENT = 'cancel'

/** onFiles = 宿主上传链（抛错由宿主处理，此处只保证节点摘除）。
 *  形参内联类型而非导出接口：当前只有两个同形调用点，立接口属过早抽象。 */
export function openAttachPicker(options: {
  onFiles: (files: File[]) => Promise<void> | void
}): void {
  const { onFiles } = options
  const input = document.createElement('input')
  input.type = 'file'
  input.accept = 'image/*'
  input.multiple = true
  input.style.display = 'none'

  let settled = false
  const dispose = (): void => {
    if (settled) return
    settled = true
    input.remove()
  }

  input.addEventListener(PICKER_CANCEL_EVENT, dispose)
  input.addEventListener('change', () => {
    const files = Array.from(input.files ?? [])
    input.value = ''
    void Promise.resolve()
      .then(() => onFiles(files))
      .finally(dispose)
  })

  document.body.appendChild(input)
  input.click()
}
