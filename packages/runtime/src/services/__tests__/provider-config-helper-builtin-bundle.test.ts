/**
 * provider-config-helper builtin 列表族测试机械合并产物（同目录合并）。
 *
 * 成员节（外层 describe = 源文件基名，横幅标原路径）：
 * - provider-config-helper-builtin-malformed：listBuiltinProviders 畸形快照降级（S-15 补口）
 * - provider-config-helper-remote-dedupe：listBuiltinProviders 双源拼接 id 去重（dmg-r3-4）
 *
 * 被测对象同为 provider-config-helper.ts 的 listBuiltinProviders；两源文件对
 * generated/builtin-providers.json 的 vi.mock 工厂同形（vi.hoisted 可变对象，各用例
 * 先赋值后断言），产物收敛为单一共享 builtinMock + 单一 vi.mock 注册（同路径双工厂
 * 互相覆盖禁用）。remote-provider-templates.js mock 为 remote-dedupe 节所需，文件级
 * 生效对 malformed 节无影响（templates 缺省空数组 = 不拼远程段，warn 断言不变）。
 *
 * 运行：cd packages/runtime && npx vitest run src/services/__tests__/provider-config-helper-builtin-bundle.test.ts
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { listBuiltinProviders } from '../provider-config-helper.js'

const builtinMock = vi.hoisted(() => ({
  providers: [] as unknown,
}))
vi.mock('../../generated/builtin-providers.json', () => ({ default: builtinMock }))

const remoteMock = vi.hoisted(() => ({
  templates: [] as Array<{ id: string; name: string; remoteSource?: string }>,
}))
vi.mock('../remote-config/remote-provider-templates.js', () => ({
  listRemoteProviderTemplates: () => remoteMock.templates,
}))

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})

afterEach(() => {
  vi.restoreAllMocks()
})

// ======================================================================
// ← provider-config-helper-builtin-malformed.test.ts
// ======================================================================

describe('provider-config-helper-builtin-malformed', () => {
  /**
   * listBuiltinProviders 畸形快照降级分支测试（S-15 补口）。
   *
   * builtin-providers.json 是生成物（gen-builtin-providers.mjs），畸形（非数组 / 条目缺
   * id/name）= 全部内置 provider 静默消失的降级面——guard 必须返回空列表而非 throw
   * （内置模板是增强能力，坏了不能拖垮 Settings），且降级必须带 console.warn（静默消失
   * 不可排查）。
   */

  describe('listBuiltinProviders 畸形快照降级（浅校验 guard）', () => {
    it('providers 非数组 → 返回空列表不抛 + warn 指明形态', () => {
      builtinMock.providers = { length: 3 } // 形似数组的对象（生成物损坏形态）
      expect(listBuiltinProviders()).toEqual([])
      expect(console.warn).toHaveBeenCalledWith(
        '[config-service] builtin-providers.json malformed (providers is not an array), falling back to empty list',
      )
    })

    it('条目缺 id/name → 返回空列表不抛 + warn 指明缺字段', () => {
      builtinMock.providers = [
        { id: 'ok-provider', name: 'OK' },
        { id: 'broken' }, // 缺 name
      ]
      expect(listBuiltinProviders()).toEqual([])
      expect(console.warn).toHaveBeenCalledWith(
        '[config-service] builtin-providers.json malformed (provider missing id/name), falling back to empty list',
      )
    })

    it('条目为 null（JSON 显式 null 元素）→ 同样降级空列表', () => {
      builtinMock.providers = [null]
      expect(listBuiltinProviders()).toEqual([])
      expect(console.warn).toHaveBeenCalledWith(
        '[config-service] builtin-providers.json malformed (provider missing id/name), falling back to empty list',
      )
    })

    it('正常数组 → 原样返回（对照：guard 不误伤合法快照）', () => {
      const valid = [
        { id: 'opencode-go', name: 'OpenCode Go', api: 'opencode' },
      ]
      builtinMock.providers = valid
      expect(listBuiltinProviders()).toEqual(valid)
      expect(console.warn).not.toHaveBeenCalled()
    })
  })
})

// ======================================================================
// ← provider-config-helper-remote-dedupe.test.ts
// ======================================================================

describe('provider-config-helper-remote-dedupe', () => {
  /**
   * listBuiltinProviders 双源拼接的 id 去重判据测试（dmg-r3-4）。
   *
   * 返回列表 = pi catalog 快照段 ∪ taiji 远程清单段，判据 = id 唯一。远程条目带
   * remoteSource 标记（「参与远程模型热更新」的唯一判据），复用 pi catalog id 会让该
   * catalog provider 被误标 remoteSource、模型被远程清单覆盖，且模板选择器渲染出同 id
   * 两张卡片（data-testid 撞名）——属配置错误，必须跳过并 warn 留痕而非静默重复。
   */

  describe('listBuiltinProviders 远程段拼接 id 去重', () => {
    it('远程条目复用 pi catalog id → 该 id 只出现一次（保留 catalog 段条目）+ warn 留痕', () => {
      builtinMock.providers = [
        { id: 'opencode-go', name: 'OpenCode Go', api: 'opencode' },
        { id: 'zhipu', name: 'Zhipu' },
      ]
      remoteMock.templates = [
        { id: 'opencode-go', name: 'Remote Hijack', remoteSource: 'opencode-go' },
        { id: 'taiji-relay', name: 'Relay', remoteSource: 'taiji-relay' },
      ]

      const list = listBuiltinProviders()

      expect(list.map((p) => p.id)).toEqual(['opencode-go', 'zhipu', 'taiji-relay'])
      // 保留的是 catalog 段条目：不带 remoteSource 标记，不参与热更新
      expect(list.find((p) => p.id === 'opencode-go')).toMatchObject({ name: 'OpenCode Go' })
      expect(list.find((p) => p.id === 'opencode-go')).not.toHaveProperty('remoteSource')
      expect(console.warn).toHaveBeenCalledWith(
        '[config-service] remote provider template id "opencode-go" collides with an already-listed builtin provider id, skipping the remote entry',
      )
    })

    it('远程清单内部自重复 id → 只保留首条 + warn 留痕', () => {
      builtinMock.providers = [{ id: 'zhipu', name: 'Zhipu' }]
      remoteMock.templates = [
        { id: 'taiji-relay', name: 'Relay A', remoteSource: 'taiji-relay' },
        { id: 'taiji-relay', name: 'Relay B', remoteSource: 'taiji-relay' },
      ]

      const list = listBuiltinProviders()

      expect(list.map((p) => p.id)).toEqual(['zhipu', 'taiji-relay'])
      expect(list.find((p) => p.id === 'taiji-relay')).toMatchObject({ name: 'Relay A' })
      expect(console.warn).toHaveBeenCalledWith(
        '[config-service] remote provider template id "taiji-relay" collides with an already-listed builtin provider id, skipping the remote entry',
      )
    })

    it('远程条目 id 全部不冲突 → 原样追加且不 warn（对照：判据不误伤合法远程清单）', () => {
      const valid = [{ id: 'zhipu', name: 'Zhipu' }]
      builtinMock.providers = valid
      remoteMock.templates = [{ id: 'taiji-relay', name: 'Relay', remoteSource: 'taiji-relay' }]

      const list = listBuiltinProviders()

      expect(list.map((p) => p.id)).toEqual(['zhipu', 'taiji-relay'])
      expect(list[1]).toMatchObject({ id: 'taiji-relay', remoteSource: 'taiji-relay' })
      expect(console.warn).not.toHaveBeenCalled()
    })

    it('远程清单为空 → 原样返回 catalog 段（对照：空段不改变既有行为）', () => {
      const valid = [{ id: 'zhipu', name: 'Zhipu' }]
      builtinMock.providers = valid
      remoteMock.templates = []

      expect(listBuiltinProviders()).toEqual(valid)
      expect(console.warn).not.toHaveBeenCalled()
    })
  })
})
