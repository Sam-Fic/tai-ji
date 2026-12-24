/** @real-impl src/infra/pi/pi-config-store.ts, src/infra/pi/pi-provider-store.ts, src/infra/pi/pi-settings-store.ts, src/services/migration/provider-extras-migration.ts, src/services/model-capability.ts, src/services/ports/config.ts, src/services/ports/provider-credential-resolver.ts, src/services/provider-config-helper.ts, src/services/provider-extras-store.ts */
/**
 * provider-config-helper 读视图/注入派生族测试机械合并产物（同目录合并，零 vi.mock）。
 *
 * 成员节（外层 describe = 源文件基名，横幅标原路径）：
 * - aggregation-catalog-consistency：listProviders 注入 ⇔ 扩展注册条目对账（A9/RL1）
 * - aggregation-supported-levels：聚合注入档位派生 + 显示侧标注链（A2/RL2）
 * - provider-config-helper-route-view：buildValidModelIndex / readAggregationRoutes 读侧
 *
 * 三节被测对象同为 provider-config-helper.ts 的读侧导出（listProviders /
 * buildAggregationProviderInfo / buildRouteThinkingLevelMap / deriveRouteContextWindow /
 * buildValidModelIndex / readAggregationRoutes），无文件级 mock，同文件合并无工厂互斥。
 * 节序把 route-view 排尾：其 describe 级 hook 注入 process.env.TAIJI_AGENT_DATA_DIR 并
 * setModelsPath/setSettingsPath（模块级全局态），排尾不外溢到前两节纯 fixture 用例。
 *
 * 运行：cd packages/runtime && npx vitest run src/services/__tests__/provider-config.part3.real.test.ts
 *
 * provider-config 合并目标 part 3（源：provider-config-helper-view-bundle.test.ts 三节全量迁入）。
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PiConfigStore } from '../../infra/pi/pi-config-store.js';
import { setModelsPath } from '../../infra/pi/pi-provider-store.js';
import { invalidateSettingsCache, setSettingsPath } from '../../infra/pi/pi-settings-store.js';
import type { AggregationMember, AggregationRoute, ProviderInfo } from '@taiji/shared';
import { AGGREGATION_PROVIDER_ID, buildAggregationModelRef } from '@taiji/shared';
import { supportedLevelsOf } from '@taiji/core/domain/new-task-search';
import {
  buildAggregationProviderInfo,
  buildRouteThinkingLevelMap,
  buildValidModelIndex,
  deriveRouteContextWindow,
  listProviders,
  readAggregationRoutes,
} from '../provider-config-helper.js';
import { attachSupportedLevels } from '../model-capability.js';
import { TaijiProviderStore } from '../provider-extras-store.js';
import type { IConfigStore } from '../ports/config.js';
import type { IProviderCredentialResolver } from '../ports/provider-credential-resolver.js';
import type { ProviderExtrasReader } from '../migration/provider-extras-migration.js';
import {
  buildVirtualModelDefinitions,
  resolveContextWindowFromDirectory,
} from '../../../../../extensions/universal/provider-aggregation/src/virtual-model-definitions.ts'

// ======================================================================
// ← src/services/__tests__/aggregation-catalog-consistency.test.ts
// ======================================================================

describe('aggregation-catalog-consistency', () => {
  /**
   * aggregation-catalog-consistency.test（provider-aggregation A9/RL1 目录一致性对账）。
   *
   * RL1 形态：同一配置 fixture 喂注入器与扩展注册器，断言两侧条目集相等（同一加载时点）。
   * 注入器半边：runtime listProviders 注入条目集 ⇔ routes 配置 fixture 的确定性对账
   * （id 集相等、启停一致、复合串对齐键与 shared 单点一致、隐式排除前提成立）。
   * 扩展注册器半边：extensions/universal/provider-aggregation 导出的注册条目集纯函数
   * buildVirtualModelDefinitions（派生规则单源——扩展工厂工厂期 / session_start 对账 /
   * route 求值前重读三处注册时点与本对账同函数）以同一 fixture（FIXTURE_ROUTES +
   * ENDPOINT_PROVIDERS 目录快照）派生注册条目集，与注入器条目集相等对账：id 集 /
   * enabled 投影 / thinkingLevels 并集键集 / contextWindow 最小值——扩展工厂派生规则
   * 漂移时本对账必变红。contextWindow 解析规则同样单源（resolveContextWindowFromDirectory），
   * 本文件只构造 fixture 形态的目录快照，不复制最小值/省略规则。
   */

  /** 目录一致性 fixture：双端点路由（A 启用 / B 停用）+ 物理端点 provider。端点 levels
   * 声明不齐（ep-1 多 minimal、ep-2 仅 off/high，xhigh 显式 null）——档位并集派生两侧
   * 同源对账的实质输入（空 levels 会让并集断言退化为恒空）。 */
  function routeOf(id: string, enabled: boolean): AggregationRoute {
    return {
      id,
      name: `路由 ${id}`,
      modelId: id,
      enabled,
      mode: 'advanced',
      specials: [],
      members: [
        { id: 'ep-1', providerId: 'zhipu', modelId: 'glm-5.3-flash', type: 'window', levels: { off: 'off', minimal: 'minimal', high: 'high', xhigh: null } },
        { id: 'ep-2', providerId: 'opencode-go', modelId: 'zai-glm-5.3-flash', type: 'none', levels: { off: 'off', high: 'high' } },
      ],
    }
  }

  const FIXTURE_ROUTES = [routeOf('route-a', true), routeOf('route-b', false)]

  const ENDPOINT_PROVIDERS: ProviderInfo[] = [
    {
      id: 'zhipu' as ProviderInfo['id'],
      name: 'zhipu',
      apiKeySet: true,
      status: 'connected',
      kind: 'custom',
      models: [{ id: 'glm-5.3-flash', contextWindow: 200000, reasoning: true, thinkingLevelMap: { off: 'off', minimal: 'minimal', high: 'high' } }],
    },
    {
      id: 'opencode-go' as ProviderInfo['id'],
      name: 'opencode-go',
      apiKeySet: true,
      status: 'connected',
      kind: 'custom',
      models: [{ id: 'zai-glm-5.3-flash', contextWindow: 128000, reasoning: true, thinkingLevelMap: { off: 'off', minimal: 'minimal', high: 'high' } }],
    },
  ]

  function makeConfigStore(): IConfigStore {
    return {
      // models.json 条目形态与 custom 聚合读源一致（contextWindow 经 pickModelCapabilityFields
      // 透传——缺它注入条目的端点最小值派生会落空）
      readModels: () => ({
        providers: Object.fromEntries(ENDPOINT_PROVIDERS.map(p => [p.id, {
          name: p.name, apiKey: 'k',
          models: p.models.map(m => ({ id: m.id, contextWindow: m.contextWindow, reasoning: m.reasoning, thinkingLevelMap: m.thinkingLevelMap })),
        }])),
      }),
      getEnabledModels: () => [],
    } as unknown as IConfigStore
  }

  type RoutesStoreStub = ProviderExtrasReader & { getAggregationRoutesWithDiagnosticsSync(): { routes: AggregationRoute[] } }

  function makeExtrasStore(routes: AggregationRoute[]): RoutesStoreStub {
    return {
      getExtrasSync: () => undefined,
      readAllSync: () => ({}),
      getAggregationRoutesWithDiagnosticsSync: () => ({ routes }),
    } as RoutesStoreStub
  }

  const credentialResolver = {
    listCredentialBackedProviderIds: () => new Set<string>(['zhipu', 'opencode-go']),
  } as unknown as IProviderCredentialResolver

  function injectFixture(routes: AggregationRoute[]): ProviderInfo[] {
    return listProviders(makeConfigStore(), undefined, makeExtrasStore(routes), credentialResolver)
  }

  describe('aggregation-catalog-consistency（A9/RL1 目录一致性对账，注入器半边）', () => {
    const providers = injectFixture(FIXTURE_ROUTES)
    const aggregation = providers.find(p => p.id === AGGREGATION_PROVIDER_ID)

    it('注入条目集 = enabled 路由集（id 与顺序一致；停用路由不进目录）', () => {
      expect(aggregation).toBeDefined()
      const enabledFixtureIds = FIXTURE_ROUTES.filter(r => r.enabled).map(r => r.id)
      expect(aggregation!.models.map(m => m.id)).toEqual(enabledFixtureIds)
      // 停用路由（route-b）不注入（D9 停用侧：选择器不出现）
      expect(aggregation!.models.map(m => m.id)).not.toContain('route-b')
    })

    it('对齐键一致：注入条目复合串 = shared buildAggregationModelRef 单点产出', () => {
      for (const m of aggregation!.models) {
        expect(buildAggregationModelRef(m.id)).toBe(`${AGGREGATION_PROVIDER_ID}/${m.id}`)
      }
    })

    it('注入器条目启停恒 enabled（只有启用的路由进目录）与端点元数据派生自同一 fixture', () => {
      expect(aggregation!.models.every(m => m.enabled === true)).toBe(true)
      // contextWindow = 端点最小值（fixture 端点 200000/128000 → 128000）
      expect(aggregation!.models[0]!.contextWindow).toBe(128000)
    })

    it('隐式排除前提成立：聚合条目 apiKeySet=false 且无 quota 声明（D4 ① (c)/quota 系过滤条件）', () => {
      expect(aggregation!.apiKeySet).toBe(false)
      expect(aggregation!.quota).toBeUndefined()
      expect(aggregation!.baseUrl).toBeUndefined()
      expect(aggregation!.kind).toBe('aggregation')
      // 物理端点 provider 不受注入影响（同帧双源输出集合不变；序 = 既有聚合规则——
      // opencode-go 是真实 catalog 快照条目走 catalog 段在前，zhipu 走 custom 段在后）。
      // 第三项 opendesign = K8 常驻的附加段渠道定义行（恒并入候选集，与路由注入无关）
      const physical = providers.filter(p => p.kind !== 'aggregation').map(p => p.id)
      expect(physical).toHaveLength(3)
      expect(physical).toEqual(expect.arrayContaining(['zhipu', 'opencode-go', 'opendesign']))
    })

    it('零路由 / 全停用环境不注入聚合壳条目（V8 零配置回归：无路由分组残留）', () => {
      expect(injectFixture([]).some(p => p.id === AGGREGATION_PROVIDER_ID)).toBe(false)
      expect(injectFixture([routeOf('route-off', false)]).some(p => p.id === AGGREGATION_PROVIDER_ID)).toBe(false)
    })
  })

  // ── 扩展注册器半边（A9/RL1 联合对账） ────────────────────────────────────────────────
  // 同一 fixture（上方 FIXTURE_ROUTES + ENDPOINT_PROVIDERS）喂扩展注册条目派生纯函数，
  // 与注入器输出逐项相等。目录快照按 fixture 物理端点构造；最小值/省略规则不在此复制
  // （resolveContextWindowFromDirectory 单源）。端点悬空时两侧省略形态按各自登记分流
  // （注入器 deriveRouteContextWindow 跳过悬空端点取已知最小值 / 注册器
  // resolveContextWindowFromDirectory 任一端点不可解析即省略 = pi 合成 0，两侧各按
  // 其代码单源注释登记）——RL1 对账
  // 前提是同一加载时点的目录一致 fixture，悬空场景不入本对账。
  const fixtureDirectory = {
    find: (providerId: string, modelId: string) =>
      ENDPOINT_PROVIDERS.find(p => p.id === providerId)?.models.find(m => m.id === modelId),
  }

  describe('aggregation-catalog-consistency（A9/RL1 联合对账：扩展注册器半边同 fixture 相等）', () => {
    const registered = buildVirtualModelDefinitions(FIXTURE_ROUTES, route => resolveContextWindowFromDirectory(fixtureDirectory, route))
    const injected = injectFixture(FIXTURE_ROUTES).find(p => p.id === AGGREGATION_PROVIDER_ID)
    const enabledOf = (id: string): boolean => FIXTURE_ROUTES.find(r => r.id === id)!.enabled

    it('注册条目集 = fixture 全集（含停用路由——注册侧停用 = 保持注册，AS22/D9；provider/id/name 承载一致）', () => {
      expect(registered.map(d => d.id)).toEqual(FIXTURE_ROUTES.map(r => r.id))
      expect(registered.every(d => d.provider === AGGREGATION_PROVIDER_ID)).toBe(true)
      expect(registered.every(d => d.name === `路由 ${d.id}`)).toBe(true)
    })

    it('enabled 投影相等：注册条目按 fixture enabled 投影 = 注入条目集（RL1「条目集合、id、启停一致」）', () => {
      expect(injected).toBeDefined()
      const enabledRegisteredIds = registered.filter(d => enabledOf(d.id)).map(d => d.id)
      expect(enabledRegisteredIds).toEqual(injected!.models.map(m => m.id))
      // 停用条目只在注册侧存在（route-b：注册保持、注入不出现——两侧分工的负向锁定）
      expect(registered.map(d => d.id)).toContain('route-b')
      expect(injected!.models.map(m => m.id)).not.toContain('route-b')
    })

    it('thinkingLevels 并集相等：注册条目 thinkingLevels = 注入条目 thinkingLevelMap 非 null 键（端点档位不齐 + null 键不支持语义两侧一致，D4 ⑤/D7）', () => {
      for (const d of registered) {
        const entry = injected!.models.find(m => m.id === d.id)
        if (!entry) continue // 停用条目注入侧不出现（enabled 投影断言已核对）
        const nonNullLevels = Object.entries(entry.thinkingLevelMap ?? {}).filter(([, v]) => v !== null).map(([k]) => k)
        expect(nonNullLevels).toEqual(d.thinkingLevels)
        // fixture 端点档位不齐（ep-1 独有 minimal、xhigh 显式 null）→ 并集恰为三档，防恒真
        expect(d.thinkingLevels).toEqual(['off', 'minimal', 'high'])
      }
    })

    it('contextWindow 相等：两侧同为端点最小值 128000（解析与省略规则单源 resolveContextWindowFromDirectory）', () => {
      for (const d of registered) {
        const entry = injected!.models.find(m => m.id === d.id)
        if (!entry) continue
        expect(d.contextWindow).toBe(entry.contextWindow)
        expect(d.contextWindow).toBe(128000)
      }
    })
  })
})

// ======================================================================
// ← src/services/__tests__/aggregation-supported-levels.test.ts
// ======================================================================

describe('aggregation-supported-levels', () => {
  /**
   * aggregation-supported-levels.test（provider-aggregation A2/RL2 显示侧档位单测）。
   *
   * 断言链（D4 ⑤「显示 ≡ 生效」）：注入器只填 reasoning + thinkingLevelMap（不手填
   * supportedLevels）→ attachSupportedLevels 经 computeSupportedLevels（pi-ai 同源门控）
   * 自动标注 → supportedLevelsOf('<聚合providerId>/<routeId>') 返回值 = D7 端点档位并集。
   *
   * 键集定形（D4 ⑤ 修订）：注入条目 thinkingLevelMap 键集 = 端点档位并集 ∪ 并集外档位的
   * null 键——pi 门控对并集外普通档（off/minimal/low/medium/high）缺键默认保留
   * （models.js:690 return true 兜底），只有显式 null 才排除；端点档位不齐 fixture
   * （两端点键集均缺 low/medium）必须被正确排除。
   */

  /** 端点 levels 声明构造（仅档位面参与本文件断言；条件字段留空）。 */
  function member(id: string, providerId: string, modelId: string, levels?: Record<string, string | null>): AggregationMember {
    return { id, providerId, modelId, type: 'none', ...(levels !== undefined ? { levels } : {}) }
  }

  function route(id: string, members: AggregationMember[]): AggregationRoute {
    return { id, name: `路由 ${id}`, modelId: id, enabled: true, mode: 'advanced', members, specials: [] }
  }

  /** 物理端点 provider（contextWindow 查询源；listProviders 双源聚合的最小形态）。
   * 物理模型带 reasoning/thinkingLevelMap（端点 levels 声明的生产回填源，显示链同一函数）。 */
  function endpointProvider(id: string, models: Array<{ id: string; contextWindow?: number; reasoning?: boolean; thinkingLevelMap?: Record<string, string | null> }>): ProviderInfo {
    return {
      id: id as ProviderInfo['id'],
      name: id,
      apiKeySet: true,
      status: 'connected',
      models,
      kind: 'custom',
    }
  }

  const GLM_LEVELS = { off: 'off', minimal: 'minimal', high: 'high' }

  describe('aggregation-supported-levels（A2/RL2 显示侧档位）', () => {
    it('supportedLevelsOf(路由复合串) = 端点档位并集（标注链自算，注入器不手填 supportedLevels）', () => {
      const routes = [
        route('glm-route', [
          member('ep-1', 'zhipu', 'glm-5.3-flash', { off: 'off', minimal: 'minimal', high: 'high' }),
          member('ep-2', 'opencode-go', 'zai-glm-5.3-flash', { low: 'low', high: 'high', max: 'max' }),
        ]),
      ]
      const providers: ProviderInfo[] = [
        endpointProvider('zhipu', [{ id: 'glm-5.3-flash', contextWindow: 200000, reasoning: true, thinkingLevelMap: GLM_LEVELS }]),
        endpointProvider('opencode-go', [{ id: 'zai-glm-5.3-flash', contextWindow: 128000, reasoning: true, thinkingLevelMap: { low: 'low', high: 'high', max: 'max' } }]),
      ]
      const aggregation = buildAggregationProviderInfo(routes, providers)!
      expect(aggregation).toBeDefined()
      // 注入器只填 reasoning + thinkingLevelMap，supportedLevels 不由注入器手填（字段缺省）
      expect(aggregation.models[0]!.supportedLevels).toBeUndefined()
      const annotated = attachSupportedLevels([aggregation, ...providers])
      // supportedLevelsOf 唯一解析实现（core）：路由复合串命中聚合条目 → 端点并集
      const ref = buildAggregationModelRef('glm-route')
      expect(ref).toBe(`${AGGREGATION_PROVIDER_ID}/glm-route`)
      expect(supportedLevelsOf(ref, annotated)).toEqual(['off', 'minimal', 'low', 'high', 'max'])
      // 物理端点同函数同链：普通档缺键默认保留（pi 门控对 undefined 键不排除——
      // 这正是 D4 ⑤ 要求注入条目对并集外普通档显式置 null 的存在依据，两形态对照）
      expect(supportedLevelsOf('zhipu/glm-5.3-flash', annotated))
        .toEqual(['off', 'minimal', 'low', 'medium', 'high'])
    })

    it('键集形态 = 端点档位并集 ∪ 并集外档位的 null 键（七档全集逐键断言）', () => {
      // 端点声明只覆盖 off/high/xhigh → 并集 = {off, high, xhigh}；并集外四档必须显式 null
      // （普通档缺键会被 pi 门控默认保留 → 显示与生效发散；xhigh/max 置 null 形态确定）
      const map = buildRouteThinkingLevelMap([
        member('ep', 'p', 'm', { off: 'off', high: 'high', xhigh: 'xhigh' }),
      ])
      expect(Object.keys(map).sort()).toEqual(['high', 'low', 'max', 'medium', 'minimal', 'off', 'xhigh'])
      expect(map.off).toBe('off')
      expect(map.high).toBe('high')
      expect(map.xhigh).toBe('xhigh')
      expect(map.minimal).toBeNull()
      expect(map.low).toBeNull()
      expect(map.medium).toBeNull()
      expect(map.max).toBeNull()
    })

    it('端点档位不齐 fixture：两端点键集均缺 low/medium → 并集正确排除（null 键生效）', () => {
      const routes = [
        route('ragged-route', [
          member('ep-1', 'p1', 'm1', { off: 'off', minimal: 'minimal', high: 'high' }),
          member('ep-2', 'p2', 'm2', { off: 'off', minimal: 'minimal', high: 'high', xhigh: 'xhigh' }),
        ]),
      ]
      const providers: ProviderInfo[] = [
        endpointProvider('p1', [{ id: 'm1' }]),
        endpointProvider('p2', [{ id: 'm2' }]),
      ]
      const annotated = attachSupportedLevels([buildAggregationProviderInfo(routes, providers)!])
      const levels = supportedLevelsOf(`${AGGREGATION_PROVIDER_ID}/ragged-route`, annotated)
      // 并集 = off/minimal/high/xhigh；low/medium 两端点均未声明 → null 键排除
      expect(levels).toEqual(['off', 'minimal', 'high', 'xhigh'])
      expect(levels).not.toContain('low')
      expect(levels).not.toContain('medium')
    })

    it('端点 levels 缺省 = 档位未知（shared 语义）→ 并集空集 → supportedLevels 空（七档全 null）', () => {
      const routes = [route('no-levels', [member('ep', 'p', 'm')])]
      const providers: ProviderInfo[] = [endpointProvider('p', [{ id: 'm' }])]
      const aggregation = buildAggregationProviderInfo(routes, providers)!
      expect(aggregation.models[0]!.thinkingLevelMap).toEqual({
        off: null, minimal: null, low: null, medium: null, high: null, xhigh: null, max: null,
      })
      const annotated = attachSupportedLevels([aggregation])
      expect(supportedLevelsOf(`${AGGREGATION_PROVIDER_ID}/no-levels`, annotated)).toEqual([])
    })

    it('注入条目 contextWindow = 端点最小值（D4 ⑤/D7 取端点最小落位）；全部端点缺省 → 不写键', () => {
      const routes = [route('cw-route', [
        member('ep-1', 'p1', 'm1'),
        member('ep-2', 'p2', 'm2'),
      ])]
      const providers: ProviderInfo[] = [
        endpointProvider('p1', [{ id: 'm1', contextWindow: 200000 }]),
        endpointProvider('p2', [{ id: 'm2', contextWindow: 128000 }]),
      ]
      const aggregation = buildAggregationProviderInfo(routes, providers)!
      expect(aggregation.models[0]!.contextWindow).toBe(128000)
      expect(deriveRouteContextWindow(routes[0]!.members, providers)).toBe(128000)
      // 全缺省形态：contextWindow 键缺省（undefined 语义与 pi 缺省声明同形退化，保守成立）
      const bare = buildAggregationProviderInfo(routes, [endpointProvider('p1', [{ id: 'm1' }]), endpointProvider('p2', [{ id: 'm2' }])])!
      expect(bare.models[0]!.contextWindow).toBeUndefined()
    })

    it('注入条目元数据形态：kind/reasoning 恒定 + apiKeySet=false + 无 quota 声明（隐式排除前提）', () => {
      const routes = [route('meta-route', [member('ep', 'p', 'm')])]
      const aggregation = buildAggregationProviderInfo(routes, [endpointProvider('p', [{ id: 'm' }])])!
      expect(aggregation.kind).toBe('aggregation')
      expect(aggregation.id).toBe(AGGREGATION_PROVIDER_ID)
      expect(aggregation.apiKeySet).toBe(false)
      expect(aggregation.baseUrl).toBeUndefined()
      expect(aggregation.api).toBeUndefined()
      expect(aggregation.quota).toBeUndefined()
      // 不标 enabled 字段（缺省即启用——聚合条目不被 enabledModels 渠道白名单门控，D10）
      expect(aggregation.enabled).toBeUndefined()
      expect(aggregation.models[0]!.reasoning).toBe(true)
    })
  })
})

// ======================================================================
// ← src/services/__tests__/provider-config-helper-route-view.test.ts
// ======================================================================

describe('provider-config-helper-route-view', () => {
  /**
   * provider-config-helper 路由视图读取侧单测（provider-aggregation U1 读取半边）。
   *
   * 守护两个导出函数（本分支新增行的覆盖率缺口来源）：
   * - buildValidModelIndex：有效模型索引构建（catalog 候选 = authIds ∪ models.json catalog
   *   keys；custom 条目 = models.json 非 catalog 键，空 models 走 builtin 兜底分支）；
   * - readAggregationRoutes：routes 域读取入口（routes/scopedModels/orphanRefs/memberIssues/
   *   corrupted 一次带出；validModels 注入复用与现算双形态）。
   *
   * 装配同 provider-extras-store.test.ts 先例：真实文件型 store + mkdtemp 临时目录，
   * 零网络零进程。
   */

  let dir: string
  let agentDir: string
  let extrasPath: string
  let extrasStore: TaijiProviderStore
  let configStore: PiConfigStore

  const cleanupDirs: string[] = []

  function writeModelsJson(providers: Record<string, unknown>): void {
    writeFileSync(join(agentDir, 'models.json'), JSON.stringify({ providers }, null, 2))
  }

  /** 构造合法路由条目 fixture（形态同 shared aggregation.test.ts makeRoute）。 */
  function makeRoute(overrides: Partial<AggregationRoute> = {}): AggregationRoute {
    return {
      id: 'glm-flash',
      name: 'GLM Flash',
      modelId: 'glm-flash',
      enabled: true,
      mode: 'advanced',
      members: [
        { id: 'ep-1', providerId: 'deepseek', modelId: 'deepseek-chat', type: 'none' },
      ],
      specials: [],
      ...overrides,
    }
  }

  /** 凭据 id 列举桩（buildValidModelIndex 只消费 listCredentialIds 一个成员）。 */
  function authStorageStub(ids: string[]): { listCredentialIds: () => string[] } {
    return { listCredentialIds: () => ids }
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'provider-config-helper-route-view-'))
    cleanupDirs.push(dir)
    agentDir = join(dir, 'agent')
    mkdirSync(join(agentDir, 'config'), { recursive: true })
    process.env.TAIJI_AGENT_DATA_DIR = dir
    setModelsPath(join(agentDir, 'models.json'))
    setSettingsPath(join(agentDir, 'settings.json'))
    invalidateSettingsCache()
    extrasPath = join(agentDir, 'config', 'providers.json')
    extrasStore = new TaijiProviderStore(extrasPath)
    configStore = new PiConfigStore()
  })

  afterEach(() => {
    delete process.env.TAIJI_AGENT_DATA_DIR
    for (const d of cleanupDirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  describe('buildValidModelIndex', () => {
    it('catalog 候选：authIds 注入的 catalog id + models.json catalog 键都进索引', () => {
      writeModelsJson({
        // catalog 键（deepseek 在 builtin-providers.json，isCatalogProvider 命中）带 override 模型
        deepseek: { name: 'DeepSeek', models: [{ id: 'deepseek-chat' }] },
        // 非 catalog 键（custom）走第二循环
        'my-gateway': { name: 'My Gateway', models: [{ id: 'm1' }, { id: 'm2' }] },
      })
      const index = buildValidModelIndex(configStore, authStorageStub(['anthropic']))
      // authIds 侧候选（anthropic 为 builtin catalog id；测试环境无快照/overlay，模型集允许为空集）
      expect(index.get('anthropic')).toBeInstanceOf(Set)
      // models.json catalog 键候选：合并视图 + override 模型
      expect(index.get('deepseek')?.has('deepseek-chat')).toBe(true)
      // custom 条目：models.json 用户模型进集合
      expect(index.get('my-gateway')?.has('m1')).toBe(true)
      expect(index.get('my-gateway')?.has('m2')).toBe(true)
    })

    it('custom 条目 models 为空：builtin 兜底分支执行（非 builtin id 得空集，不抛错）', () => {
      writeModelsJson({ 'bare-gateway': { name: 'Bare' } })
      const index = buildValidModelIndex(configStore)
      expect(index.get('bare-gateway')).toBeInstanceOf(Set)
      expect(index.get('bare-gateway')?.size).toBe(0)
    })

    it('authStorage 未传：authIds 退化为空集（读路径不要求凭据通道）', () => {
      writeModelsJson({ 'solo-gateway': { name: 'Solo', models: [{ id: 'solo-m' }] } })
      const index = buildValidModelIndex(configStore)
      expect(index.get('solo-gateway')?.has('solo-m')).toBe(true)
      expect(index.has('anthropic')).toBe(false)
    })
  })

  describe('readAggregationRoutes', () => {
    it('正常路径：routes/scopedModels/orphanRefs/memberIssues 一次带出（悬空端点两类标记）', async () => {
      writeModelsJson({
        deepseek: { name: 'DeepSeek', models: [{ id: 'deepseek-chat' }] },
      })
      const validRoute = makeRoute()
      const danglingProviderRoute = makeRoute({
        id: 'ghost-provider-route',
        modelId: 'ghost-provider-route',
        members: [{ id: 'ep-2', providerId: 'deleted-provider', modelId: 'any-model', type: 'none' }],
      })
      const danglingModelRoute = makeRoute({
        id: 'ghost-model-route',
        modelId: 'ghost-model-route',
        members: [{ id: 'ep-3', providerId: 'deepseek', modelId: 'removed-model', type: 'none' }],
      })
      await extrasStore.modifyAggregationRoutes(() => [validRoute, danglingProviderRoute, danglingModelRoute])
      await extrasStore.modifyScopedModels((current) => [
        ...current,
        buildAggregationModelRef('glm-flash'),
        `${AGGREGATION_PROVIDER_ID}/ghost-route`,
      ])

      const result = readAggregationRoutes(configStore, extrasStore, { authStorage: authStorageStub([]) })
      expect(result.routes).toHaveLength(3)
      expect(result.scopedModels).toContain(buildAggregationModelRef('glm-flash'))
      // 失效引用：聚合保留 id 段但解析不到路由定义（有效引用不算 orphan）
      expect(result.orphanRefs).toEqual([`${AGGREGATION_PROVIDER_ID}/ghost-route`])
      // 悬空端点两类：provider 不在索引 / 模型不在其集合
      expect(result.memberIssues).toContainEqual({
        routeId: 'ghost-provider-route',
        memberIndex: 0,
        memberRef: 'deleted-provider/any-model',
        reason: 'provider-deleted',
      })
      expect(result.memberIssues).toContainEqual({
        routeId: 'ghost-model-route',
        memberIndex: 0,
        memberRef: 'deepseek/removed-model',
        reason: 'model-removed',
      })
      expect(result.corrupted).toBe(false)
      expect(result.corruptedFilePath).toBeUndefined()
    })

    it('validModels 注入复用：options.validModels 优先于现算（保存/读取同一索引防漂移形态）', async () => {
      await extrasStore.modifyAggregationRoutes(() => [makeRoute()])
      // 注入的索引不含 deepseek → 端点判悬空（证明用了注入索引而非现算）
      const injected = new Map<string, ReadonlySet<string>>([['only-injected', new Set(['x'])]])
      const result = readAggregationRoutes(configStore, extrasStore, { validModels: injected })
      expect(result.memberIssues).toContainEqual({
        routeId: 'glm-flash',
        memberIndex: 0,
        memberRef: 'deepseek/deepseek-chat',
        reason: 'provider-deleted',
      })
    })

    it('corrupted：extras 文件损坏被隔离 → corrupted=true + 隔离副本路径呈报', () => {
      writeFileSync(extrasPath, '{ not valid json', 'utf-8')
      const result = readAggregationRoutes(configStore, extrasStore)
      expect(result.corrupted).toBe(true)
      expect(result.corruptedFilePath).toBeDefined()
      expect(result.corruptedFilePath).toContain('.corrupt-')
      // 隔离后路由域按空继续（读路径不中断）
      expect(result.routes).toEqual([])
    })
  })
})
