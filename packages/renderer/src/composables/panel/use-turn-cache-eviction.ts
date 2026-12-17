/**
 * TurnRenderCache 的 LRU 驱逐释放挂接（frontend-incremental E5/缺陷 D）。
 *
 * 主会话被 chat LRU 驱逐时释放可重建的 TurnRenderCache——纯派生缓存重算即可，但持有旧
 * 分区全部 Message 引用，驱逐不释放则驻留不降。先 hasPartition 命中再 updateFor 换新空
 * 缓存——不调 cleanup(sid)：cleanup 会把 sid 标进 deletedSids 拦截后续 updateFor（驱逐 ≠
 * 销毁，切回时分区必须可继续写入）。
 *
 * onBeforeUnmount 反注册：组件实例级注册，卸载即撤离（split 多 panel 各自注册各自实例的
 * 分区，互不干扰；census 口径 useSessionScopedState 调用点留在组件内不变）。
 */
import { onBeforeUnmount } from 'vue'
import { registerSessionEviction } from '@taiji/core'
import { createTurnRenderCache, type TurnRenderCache } from '@/composables/logic/messageTurns'

type TurnCachePartitionLike = {
  hasPartition(sid: string): boolean
  updateFor(sid: string, updater: (box: { value: TurnRenderCache }) => void): void
}

export function bindTurnCacheEviction(turnCacheState: TurnCachePartitionLike): void {
  const unregister = registerSessionEviction((sid) => {
    if (!turnCacheState.hasPartition(sid)) return
    turnCacheState.updateFor(sid, (box) => {
      box.value = createTurnRenderCache()
    })
  })
  onBeforeUnmount(unregister)
}
