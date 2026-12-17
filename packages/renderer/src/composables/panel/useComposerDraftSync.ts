/**
 * useComposerDraftSync —— Composer 草稿与 per-session 分区同步（切 session / 卸载 / 挂载三边沿）。
 *
 * 草稿保存/回填不能只挂 watch(props.sessionId)：组件可能随外层 view 切换 / 二级 tab 重挂
 * 而销毁重建（仓内 <Composer> 挂载点均不传 :key——同实例切 props.sessionId 走 watch；
 * 实例真正重建时走 mounted/beforeUnmount），旧实例 watch 不触发保存、新实例也不加载分区
 * → 未发送草稿丢失。三边沿统一覆盖：
 * - sessionId 切换：先存旧 sid（browsing 态取历史快照）再回填新 sid；
 * - beforeUnmount：保存当前 sid（宿主销毁实例后重挂仍可恢复）；
 * - mounted：回填当前 sid（重挂恢复；首次挂载无分区时为清空语义）。
 * 草稿分区挂 Pinia store（composerDrafts）跨实例共享；发送在途态同族按会话身份分区
 * （composerSendInFlight）。退出 staging / 重置浏览态仍只随 sessionId 切换（与既有一致）。
 */
import { onBeforeUnmount, onMounted, watch, type Ref } from 'vue'
import type { Segment } from '@taiji/shared'
import type { DraftStore } from '@taiji/dom-core/composer/input'
import type { ShellInputInstance } from '@/composables/panel/composer-shell'

export interface ComposerDraftSyncDeps { // oe-exempt:20261218:framework:composer 草稿三边沿同步 DI 契约（单实现常态）
  sessionId: () => string | null
  drafts: DraftStore
  inputRef: Ref<ShellInputInstance | null>
  draft: Ref<string>
  isBrowsingFor: (sid: string) => boolean
  getSavedSegments: (sid: string) => Segment[]
  restoreSegments: (segments: Segment[]) => void
  exitStaging: () => void
  resetBrowsing: () => void
}

export function useComposerDraftSync(deps: ComposerDraftSyncDeps): void {
  function currentSegments(): Segment[] {
    const input = deps.inputRef.value
    return input && typeof input.getSegments === 'function' ? input.getSegments() : []
  }

  function clearInput(): void {
    const input = deps.inputRef.value
    if (input && typeof input.clear === 'function') input.clear()
  }

  function saveDraftFor(sid: string): void {
    deps.drafts.saveDraft(
      sid,
      deps.isBrowsingFor(sid) ? deps.getSavedSegments(sid) : currentSegments(),
    )
  }

  function restoreDraftFor(sid: string, clearWhenEmpty: boolean): void {
    const saved = deps.drafts.getDraft(sid)
    if (saved.length > 0) {
      deps.restoreSegments(saved)
    } else if (clearWhenEmpty) {
      // 切 session 到无草稿分区时清空输入区；首次/重挂载时输入区本就为空，不触 clear
      deps.draft.value = ''
      clearInput()
    }
  }

  watch(
    deps.sessionId,
    (newId, oldId) => {
      if (oldId) saveDraftFor(oldId)
      deps.exitStaging()
      deps.resetBrowsing()
      if (newId) restoreDraftFor(newId, true)
    },
  )

  onMounted(() => {
    const sid = deps.sessionId()
    if (sid) restoreDraftFor(sid, false)
  })

  onBeforeUnmount(() => {
    const sid = deps.sessionId()
    if (sid) saveDraftFor(sid)
  })
}
