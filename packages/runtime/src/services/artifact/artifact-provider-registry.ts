/**
 * 产物 provider 注册表（runtime 侧）：registerProvider / list 聚合 / invalidation 订阅转广播。
 *
 * artifact.list 以 Promise.allSettled 聚合全部已注册 provider；某 provider 失败 →
 * diagnostics 带错（不冒充空清单）。领域订阅各 provider 的 invalidation 转 artifact.updated。
 */
import type {
  ArtifactInvalidation,
  ArtifactKey,
  ArtifactProvider,
  ArtifactRef,
  ProviderId,
  ReconcileError,
} from '@zhushanwen/extension-protocol'
import { logger } from '../../infra/logger.js'

export type ArtifactListDiagnostic = {
  providerId: string
  reconcileError?: ReconcileError
}

export type ArtifactListResult = {
  artifacts: ArtifactRef[]
  diagnostics: ArtifactListDiagnostic[]
  failedProviderIds: Set<string>
}

export class ArtifactProviderRegistry {
  private readonly providers = new Map<ProviderId, ArtifactProvider>()
  private readonly invalidators = new Map<ProviderId, () => void>()
  private readonly listeners = new Set<(inv: ArtifactInvalidation) => void>()

  registerProvider(provider: ArtifactProvider): void {
    if (this.providers.has(provider.id)) {
      logger.warn('[artifact] provider already registered (replaced)', { providerId: provider.id })
      this.invalidators.get(provider.id)?.()
    }
    this.providers.set(provider.id, provider)
    const unsub = provider.invalidation.subscribe((inv) => {
      for (const listener of this.listeners) {
        try {
          listener(inv)
        } catch (e) {
          // 订阅者隔离：单个监听方抛错不阻断其余广播
          logger.warn('[artifact] invalidation listener failed', { error: e instanceof Error ? e.message : String(e) })
        }
      }
    })
    this.invalidators.set(provider.id, unsub)
  }

  getProvider(id: ProviderId): ArtifactProvider | undefined {
    return this.providers.get(id)
  }

  /** 订阅全局失效提示（组合根经此转 artifact.updated 广播）。 */
  onInvalidation(listener: (inv: ArtifactInvalidation) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  async listAll(sessionId: string): Promise<ArtifactListResult> {
    const entries = [...this.providers.values()]
    const settled = await Promise.allSettled(entries.map((p) => p.list(sessionId)))
    const artifacts: ArtifactRef[] = []
    const diagnostics: ArtifactListDiagnostic[] = []
    const failedProviderIds = new Set<string>()
    entries.forEach((provider, i) => {
      const res = settled[i]
      if (res !== undefined && res.status === 'fulfilled') {
        artifacts.push(...res.value)
      } else {
        failedProviderIds.add(provider.id)
        diagnostics.push({
          providerId: provider.id,
          reconcileError: {
            code: 'artifact_list_failed',
            message: res !== undefined && res.status === 'rejected' ? String((res.reason as Error)?.message ?? res.reason) : 'unknown',
            recover: `检查 provider ${provider.id} 的数据源后重试 artifact.list`,
          },
        })
      }
      const diag = provider as ArtifactProvider & { getReconcileError?: (sessionId?: string) => ReconcileError | undefined }
      const rec = diag.getReconcileError?.(sessionId)
      if (rec !== undefined && !diagnostics.some((d) => d.providerId === provider.id && d.reconcileError?.code === rec.code)) {
        diagnostics.push({ providerId: provider.id, reconcileError: rec })
      }
    })
    return { artifacts, diagnostics, failedProviderIds }
  }

  async read(key: ArtifactKey): Promise<{ bytes: Uint8Array; contentType: string } | null> {
    return this.providers.get(key.providerId)?.read(key) ?? null
  }

  async revisionOf(key: ArtifactKey): Promise<string> {
    return this.providers.get(key.providerId)?.revisionOf(key) ?? ''
  }

  dispose(): void {
    for (const unsub of this.invalidators.values()) unsub()
    this.invalidators.clear()
    this.providers.clear()
  }
}
