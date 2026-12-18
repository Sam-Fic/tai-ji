/**
 * artifact store（renderer）—— per-session Map 分区的薄包装（状态实体在 core domain/artifact，
 * ArtifactPane / WorkflowVizOverlay 经 core 子路径直接消费；本文件供 renderer 侧装配面使用）。
 */
import type { Ref } from 'vue'
import { computed } from 'vue'
import {
  readArtifactPartition,
  refreshArtifactsFor,
  refreshCommentsFor,
  executeComment,
  getViewState,
  setViewState,
  shouldAutoOpenArtifact,
  isArtifactClosedByUser,
  markArtifactClosedByUser,
  markArtifactLayerClosedByUser,
  isArtifactLayerClosedByUser,
  type ArtifactOverlaySnapshot,
  type ArtifactSessionPartition,
} from '@taiji/core/domain/artifact'

export type { ArtifactOverlaySnapshot, ArtifactSessionPartition }
export {
  refreshArtifactsFor,
  refreshCommentsFor,
  executeComment,
  getViewState,
  setViewState,
  shouldAutoOpenArtifact,
  isArtifactClosedByUser,
  markArtifactClosedByUser,
  markArtifactLayerClosedByUser,
  isArtifactLayerClosedByUser,
}

export function useArtifactStore(sidRef: Ref<string | null | undefined>) { // oe-exempt:20261219:framework:renderer 侧 store 入口（任务约定消费面）
  const partition = computed<ArtifactSessionPartition | null>(() => readArtifactPartition(sidRef.value ?? null))
  const artifacts = computed(() => partition.value?.artifacts ?? [])
  const threads = computed(() => partition.value?.threads ?? [])
  const views = computed(() => partition.value?.views ?? {})
  const refreshArtifacts = (): Promise<void> => {
    const sid = sidRef.value
    return sid ? refreshArtifactsFor(sid) : Promise.resolve()
  }
  const refreshComments = (key?: Parameters<typeof refreshCommentsFor>[1]): Promise<void> => {
    const sid = sidRef.value
    return sid ? refreshCommentsFor(sid, key) : Promise.resolve()
  }
  return { partition, artifacts, threads, views, refreshArtifacts, refreshComments }
}
