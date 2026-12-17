import { ref, watch, type ComputedRef, type Ref } from 'vue'
import type { ChatViewDeps } from '@taiji/ui'

/**
 * DetailPane 图片分支的解析器接线（remote-host-parity E15/F20，从 DetailPane 抽出的
 * 独立单点——宿主 SFC 已近 max-lines 上限，解析编排不进模板组件）。
 *
 * 语义：
 * - 路径/会话变化 → resolveImageSrc（本地模式直通同值 / 远程拉取缓存副本），成功落位
 *   并清降级标志（远程解析完成前模板暂走宿主侧直拼回退，403 由 onImageError 承接）。
 * - onImageError → 先降级占位，再 repull 一次（F20 显示失败重拉：哈希短路/全量重读），
 *   成功恢复显示；仍失败保持占位。
 * 解析器未装配（deps 缺字段 / 测试 mock 壳）→ resolvedUrl 恒 null，宿主保持既有直拼
 * 回退形态（零回归）。
 */
export function useDetailImageSrc(
  deps: ChatViewDeps,
  sessionId: Ref<string | null>,
  absolutePath: ComputedRef<string>,
  imageLoadFailed: Ref<boolean>,
) {
  /** 解析器产出的显示 URL（本地直通同值 / 远程缓存副本 local-file:// URL）。 */
  const resolvedUrl = ref<string | null>(null)

  function settle(url: string): void {
    resolvedUrl.value = url
    imageLoadFailed.value = false
  }

  watch(
    [absolutePath, sessionId],
    async ([abs, sid]) => {
      resolvedUrl.value = null
      const url = sid && abs ? await deps.resolveImageSrc?.(sid, abs) : undefined
      if (url) settle(url)
    },
    { immediate: true },
  )

  /** img onerror：降级占位 + F20 重拉一次（成功恢复显示，仍失败保持占位）。 */
  async function onImageError(): Promise<void> {
    imageLoadFailed.value = true
    const sid = sessionId.value
    const abs = absolutePath.value
    const url = sid && abs ? await deps.resolveImageSrc?.(sid, abs, { repull: true }) : undefined
    if (url) settle(url)
  }

  return { resolvedUrl, onImageError }
}
