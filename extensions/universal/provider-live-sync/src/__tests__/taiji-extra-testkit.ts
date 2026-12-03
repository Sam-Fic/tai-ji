/**
 * taijiExtra 测试夹具：内存模型源（零 IO、零 pi runtime import）。
 *
 * 注册期与 refreshModels 钩子共用一份可变状态，模拟「域缓存两次读之间被重写」；
 * degraded 时回纯模板——与真实读侧（src/taiji-extra-model-source.ts）同契约。
 * 真读域缓存文件的用例在 instances-bridge.test.ts（集成门控组）。
 */
import { resolveTaijiExtraModels, type ProviderModelMetadataEntry } from '../taiji-extra-models.ts'
import type { TaijiExtraModelRead, TaijiExtraModelSource } from '../taiji-extra-model-source.ts'

export type MemoryTaijiExtraSource = {
  source: TaijiExtraModelSource
  /** 可变状态：改 entry 模拟域缓存重写；改 status 模拟读失败。 */
  state: { entry: ProviderModelMetadataEntry | undefined; status: TaijiExtraModelRead['status'] }
  /** 每次 currentModels 的入参投影（模板 id + 实例网关）。 */
  calls: Array<{ templateId: string; gateway: string | undefined }>
}

export function memoryTaijiExtraSource(
  initial: { entry?: ProviderModelMetadataEntry; status?: TaijiExtraModelRead['status'] } = {},
): MemoryTaijiExtraSource {
  const state: MemoryTaijiExtraSource['state'] = { entry: initial.entry, status: initial.status ?? 'ok' }
  const calls: MemoryTaijiExtraSource['calls'] = []
  const source: TaijiExtraModelSource = {
    currentModels: (template, gatewayBaseUrl) => {
      calls.push({ templateId: template.id, gateway: gatewayBaseUrl })
      return {
        status: state.status,
        models: resolveTaijiExtraModels(template, state.status === 'degraded' ? undefined : state.entry, gatewayBaseUrl),
      }
    },
  }
  return { source, state, calls }
}
