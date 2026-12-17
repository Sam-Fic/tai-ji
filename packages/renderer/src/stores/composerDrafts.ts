/**
 * composerDrafts store —— 桌面 Composer per-session 草稿分区（ADR-0049）。
 *
 * 草稿必须跨 Composer 实例重挂/切二级 tab 保真（SubagentTab 等宿主复用同一 drafts 分区）：
 * 状态挂 Pinia store（组件实例之外、createPinia 测试隔离天然复位），分区容器仍走
 * useSessionScopedState（session 删除 cleanup 与迟到写拦截同源）。
 * 空草稿归一单点在 saveDraft（空数组或只含空 text 段 → 存空数组 = 未保存语义）。
 * deleteDraft（发送后清草稿）是清空分区而非销毁会话分区：分区生命周期归 session 删除
 * 的工厂 cleanup，清空后同 sid 仍可继续保存草稿。
 */
import { defineStore } from 'pinia'
import { reactive, ref } from 'vue'
import type { Segment } from '@taiji/shared'
import { useSessionScopedState } from '@taiji/core/foundation/use-session-scoped-state'
import type { DraftStore } from '@taiji/dom-core/composer/input'

/** 单个 session 的草稿分区值（segments 全量：text + 全类 chip 段） */
interface DraftPartition { // oe-exempt:20261217:framework:composer 草稿分区状态形状（Pinia store 单实现契约）
  segments: Segment[]
}

/** 空草稿判定：空数组或只含空 text 段 = 无草稿 */
function isEmptyDraftSegments(segments: Segment[]): boolean {
  return segments.every((s) => s.type === 'text' && s.text === '')
}

export const useComposerDraftsStore = defineStore('composerDrafts', () => {
  const sidRef = ref<string | null>(null)
  const draftsState = useSessionScopedState<DraftPartition>(sidRef, () =>
    reactive<DraftPartition>({ segments: [] }),
  )

  const getDraft = (sid: string): Segment[] => {
    let segments: Segment[] = []
    draftsState.updateFor(sid, (s) => { segments = s.segments })
    return segments
  }

  const saveDraft = (sid: string, segments: Segment[]): void => {
    const normalized = isEmptyDraftSegments(segments) ? [] : segments
    draftsState.updateFor(sid, (s) => { s.segments = normalized })
  }

  const deleteDraft = (sid: string): void => {
    // 清空 = 写空分区（不调工厂 cleanup：cleanup 记入 deletedSids 拦截该 sid 的后续
    // updateFor——发送 clearInput 清草稿后，同会话的新草稿保存 / 失败回滚写分区会被
    // 静默丢弃。session 删除的分区释放由工厂自动注册的 cleanup 承接）
    draftsState.updateFor(sid, (s) => { s.segments = [] })
  }

  return { getDraft, saveDraft, deleteDraft }
})

/** 创建 DraftStore 窄接口（消费方只关心 get/save/delete，不持有分区容器引用）。 */
export function createComposerDraftsFromStore(): DraftStore {
  const store = useComposerDraftsStore()
  return {
    getDraft: store.getDraft,
    saveDraft: store.saveDraft,
    deleteDraft: store.deleteDraft,
  }
}
