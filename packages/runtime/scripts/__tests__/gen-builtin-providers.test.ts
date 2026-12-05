// vitest 测试：校验 generateBuiltinProviders 提取的内置 provider 元数据结构 + 磁盘快照自包含指纹。
// 测试框架 vitest（禁 node:test / tsx --test）。
import { describe, it, expect } from 'vitest'
import { generateBuiltinProviders, readPiAiVersion } from '../gen-builtin-providers.mjs'
import { builtinProviders } from '@earendil-works/pi-ai/providers/all'
import snapshot from '../../src/generated/builtin-providers.json'

describe('gen-builtin-providers', () => {
  const providers = generateBuiltinProviders()

  // pi-ai 1.0.0 实装形态：typesafe 的 chat model 目录为空（typesafe.json 仅 classifier 目录，
  // models: Object.values(TYPESAFE_CLASSIFIER_MODELS) 拍平为空数组），modelCount === 0 是实装事实。
  const ZERO_MODEL_PROVIDERS = new Set(['typesafe'])

  // taiji 附加段（gen 脚本 TAIJI_EXTRA_PROVIDERS，当前仅 opendesign）
  const EXTRA_PROVIDER_IDS = ['opendesign']
  // catalog 数量从 pi-ai **实装**读取而非写死：provider 集合随 pi-ai 升级而变
  //（1.0.0 = 42 / 1.8.0 = 43：azure-openai-responses 并入 azure、新增
  // qwen-token-plan-individual-cn 等）。写死会把「升级 pi」与「改测试常量」绑成一次
  // 手工操作，且漏改时红在数字上而非真实形态差异。t1 真正断言的是
  //「生成输出 = 实装 catalog ∪ 附加段」，不是某个固定数字。
  const CATALOG_PROVIDER_COUNT = builtinProviders().length

  it('t1: 生成 N 个内置 provider（pi-ai catalog + taiji 附加段）', () => {
    expect(providers).toHaveLength(CATALOG_PROVIDER_COUNT + EXTRA_PROVIDER_IDS.length)
  })

  it('t1b: taiji 附加段 provider 在册且不在 pi-ai catalog（id 唯一性由 t6 覆盖）', () => {
    for (const id of EXTRA_PROVIDER_IDS) {
      const p = providers.find((e) => e.id === id)
      expect(p, `taiji 附加 provider ${id} 应在生成输出中`).toBeDefined()
      expect(p.models.length, `${id} 模板模型应非空`).toBeGreaterThan(0)
      // 附加段与 pi catalog 的分界：不在 pi-ai 原始 catalog 里（镜像表孤儿检查不适用）
      expect(p.authMode).toBe('api_key')
    }
    const opendesign = providers.find((e) => e.id === 'opendesign')
    // 2026-11-22 全量实测重核实：14 个模型 × 7 档逐格探针，除两处端点显式拒绝外全档可用。
    // 旧断言（「只登记 deepseek-v4.1-flash 一个，其余必须 reasoning:false」）是核实前的
    // 保守形态，已随实测数据落地退役——现行约定：全部模型 reasoning:true + 统一 deepseek
    // compat（网关只认 deepseek 线格式；openai 格式的 off 对多个模型直接 400）。
    expect(opendesign.models).toHaveLength(14)
    for (const m of opendesign.models) {
      expect(m.reasoning, `${m.id} 已实测支持 thinking`).toBe(true)
      expect(m.compat, `${m.id} 必须带 compat`).not.toBeNull()
      expect(m.compat.thinkingFormat, `${m.id} 网关统一走 deepseek 线格式`).toBe('deepseek')
      expect(m.thinkingLevelMap, `${m.id} 必须有档位 map`).not.toBeNull()
      // cost 四字段齐全（pi ModelCostSchema 缺字段会拒载整个 models.json）
      expect(m.cost).toMatchObject({
        input: expect.any(Number),
        output: expect.any(Number),
        cacheRead: expect.any(Number),
        cacheWrite: expect.any(Number),
      })
      expect(m.maxTokens).toBeGreaterThan(0)
      expect(m.contextWindow).toBeGreaterThan(0)
    }
    // 端点显式拒绝的两档：必须在 map 里写 null（不写 = pi 默认保留 = UI 会给出会 400 的档）
    const flashx = opendesign.models.find((m) => m.id === 'glm-5.3-flashx')
    expect(flashx.thinkingLevelMap.medium, 'glm-5.3-flashx 拒 medium（实测 400）').toBeNull()
    const kimi = opendesign.models.find((m) => m.id === 'kimi-k2.7-code')
    expect(kimi.thinkingLevelMap.max, 'kimi-k2.7-code 拒 max（实测 400）').toBeNull()
    // 这两个模型在端点 output_budget 上分别是 32000 / 32000，context_limit 分别 1000000 / 262000
    expect(flashx.maxTokens).toBe(32000)
    expect(kimi.contextWindow).toBe(262000)
  })

  it('t2: openai envVars 含 OPENAI_API_KEY 且 authMode===both（1.0.0 起新增 oauth）', () => {
    const openai = providers.find((p) => p.id === 'openai')
    expect(openai).toBeDefined()
    expect(openai.envVars).toContain('OPENAI_API_KEY')
    expect(openai.authMode).toBe('both')
  })

  it('t2b: google-vertex envVars 含 GOOGLE_CLOUD_API_KEY（镜像表漏配回归，M-1）', () => {
    const gv = providers.find((p) => p.id === 'google-vertex')
    expect(gv).toBeDefined()
    expect(gv.envVars).toContain('GOOGLE_CLOUD_API_KEY')
    // 显式 key 路径与 ambient 主凭证并存：authMode 仍为 ambient
    expect(gv.authMode).toBe('ambient')
  })

  it('t3: anthropic authMode===both 且 envVars 含 ANTHROPIC_API_KEY', () => {
    const anthropic = providers.find((p) => p.id === 'anthropic')
    expect(anthropic).toBeDefined()
    expect(anthropic.authMode).toBe('both')
    expect(anthropic.envVars).toContain('ANTHROPIC_API_KEY')
  })

  it('t4: openai-codex authMode===oauth 且 oauthSupported===true', () => {
    const codex = providers.find((p) => p.id === 'openai-codex')
    expect(codex).toBeDefined()
    expect(codex.authMode).toBe('oauth')
    expect(codex.oauthSupported).toBe(true)
  })

  it('t5: radius 在册（1.0.0 起进静态 catalog）且 authMode 推导为 both', () => {
    // 提取细节（clientId/flow/endpoints{}/scopes/callbackPort）归 scripts/gen-builtin-providers.test.ts
    // 的 radius 专测所有，此处只钉 authMode 推导在本层的独立信号
    const radius = providers.find((p) => p.id === 'radius')
    expect(radius).toBeDefined()
    expect(radius.authMode).toBe('both')
  })

  it('t6: provider id 唯一（无重复）', () => {
    const ids = providers.map((p) => p.id)
    expect(new Set(ids).size).toBe(ids.length)
  })

  it('t7: 非 ambient provider 中 models 非空（排除 google-vertex/amazon-bedrock，typesafe 豁免）', () => {
    const ambient = new Set(['google-vertex', 'amazon-bedrock'])
    const nonAmbient = providers.filter((p) => !ambient.has(p.id))
    // catalog - 2 ambient + 1 taiji 附加（opendesign），除实装空目录的 typesafe 外每个 modelCount > 0
    expect(nonAmbient).toHaveLength(CATALOG_PROVIDER_COUNT - ambient.size + EXTRA_PROVIDER_IDS.length)
    for (const p of nonAmbient) {
      if (ZERO_MODEL_PROVIDERS.has(p.id)) {
        expect(p.modelCount, `${p.id} modelCount 应为 0（实装空目录）`).toBe(0)
        continue
      }
      expect(p.modelCount, `${p.id} modelCount 应 > 0`).toBeGreaterThan(0)
      expect(p.models.length, `${p.id} models 数组应非空`).toBeGreaterThan(0)
    }
  })

  it('t8: 镜像表与 pi-ai 全量一致（verifyEnvVars 全量双向校验 + 孤儿条目检查）', async () => {
    // 名实相符改造（审查 2026-10-03）：旧写法是 5 个抽样 provider 的 findEnvKeys 直调
    //（测第三方库本身 + 名为全量实为抽样），全量一致性的真实防线本就是 verifyEnvVars()
    // 的全量双向校验（含镜像表孤儿条目检查）；此处作为 test 期通道真实调用它——
    // 不一致时它 console.error + process.exit(1)（worker 退出 = 本文件红）
    const { verifyEnvVars } = await import('../gen-builtin-providers.mjs')
    expect(() => verifyEnvVars()).not.toThrow()
  })

  it('t9: model 摘要含全部 11 字段（id/name/api/baseUrl/reasoning/input/cost/contextWindow/maxTokens/thinkingLevelMap/compat）', () => {
    const ALL_11 = ['id', 'name', 'api', 'baseUrl', 'reasoning', 'input', 'cost', 'contextWindow', 'maxTokens', 'thinkingLevelMap', 'compat']
    for (const p of providers) {
      if (ZERO_MODEL_PROVIDERS.has(p.id)) continue
      expect(p.models.length).toBeGreaterThan(0)
      for (const m of p.models) {
        for (const key of ALL_11) {
          expect(m, `${p.id} model ${m.id} 应含字段 ${key}`).toHaveProperty(key)
        }
      }
    }
    // 抽查：anthropic 首个 model 有真实 thinkingLevelMap/compat（非 null 值）
    const anthropic = providers.find((p) => p.id === 'anthropic')
    const claude = anthropic.models.find((m) => m.id === 'claude-fable-5')
    expect(claude).toBeDefined()
    expect(claude.thinkingLevelMap).not.toBeNull()
    expect(claude.compat).not.toBeNull()
    expect(claude.cost).toBeTypeOf('object')
    expect(claude.cost).not.toBeNull()
    expect(typeof claude.maxTokens).toBe('number')
  })

  it('t10: 快照自包含指纹（D3）——header 指纹 == providers 内容 + piAiVersion == 实装 + 快照 == 提取函数输出', () => {
    // 自包含断言替代手写基线数字（旧基线 1220 在 pi 0.84.1→0.84.4 升级时失守，检查自身成为
    // 需要人工同步的第三份数据）。pi 升级后只需重跑 gen 重生成快照即自洽；model 级内容漂移的
    // 人工核对面（升级 PR 的快照 diff）归 check-pi-sync 检查的快照新鲜度检查。
    // ① header 指纹 == 快照 providers 实际内容（生成端与产物端的自洽契约）
    expect(snapshot.providerCount).toBe(snapshot.providers.length)
    const totalModels = snapshot.providers.reduce((s, p) => s + p.models.length, 0)
    expect(snapshot.totalModels).toBe(totalModels)
    // ② 磁盘快照 == 当前代码 + 当前实装 pi-ai 的提取输出：快照过期（pi 升级未重生成）
    //    或 gen 脚本提取逻辑变更未重生成时在此暴露
    expect(snapshot.providers).toEqual(providers)
    // ③ 快照 piAiVersion == node_modules 实装版本——与 check-pi-sync 检查矩阵第 3 项构成
    //    刻意双通道：本条在测试期跑（CI test 路径），检查在提交期跑（pre-commit + CI invariants）
    expect(snapshot.piAiVersion).toBe(readPiAiVersion())
  })
})
