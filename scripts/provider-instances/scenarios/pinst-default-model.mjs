/**
 * T5 pinst-default-model —— 默认模型持久（acceptance trunk T5；F7 auto-fix 防回归）。
 *
 * 装配：普通实例（不带 faux/llm——重启段不能重跑 seed-faux；模板种子自带有效默认
 * xiaomi-token-plan-cn/mimo-v2.6-flash 作 fallback 对照基线）。预置 = 运行中写
 * provider-instances.json（anthropic 实例带哨兵 key——adjudicateInstanceDefault 要求
 * apiKey 非空）+ enabledModels pattern。
 *
 * 断言：config.setDefaultModel 设实例模型为默认 → 重启隔离实例 → settings.json
 * defaultProvider/defaultModel 仍指向实例模型（findValidDefaultModel 实例副路径
 * wasFixed:false 不改写——命中实例判定即 return，不会落到 pickFirstModelProvider
 * 的 auto-fix 改写）；runtime 日志无 auto-fixed 记录；重启后 session.create 以实例
 * 模型创建成功。
 */
import {
  addEnabledPatterns,
  extrasFilePath,
  getProviders,
  modelIdsByProvider,
  pollModelList,
  providerRow,
  readJsonIfExists,
  makeUIFor,
  restartInstance,
  runtimeLogs,
  seedInstancesFile,
  settingsFilePath,
  writeJson,
} from '../lib/pinst-common.mjs'

const BASE = 'anthropic'

export const meta = {
  id: 'pinst-default-model',
  priority: 'P0',
  title: 'T5 默认模型持久：实例模型作默认，重启后 settings 不被 auto-fix 改写',
  covers: ['settings.provider'],
  requires: [],
  estimateSec: 240,
  provable: [
    'config.setDefaultModel(anthropic/<base 首模型>) 后 settings.json 落盘指向实例模型（<base 首模型> = 启动时 model.list(anthropic) 模型集排序首个，运行时推导、对目录改名免疫）',
    '重启隔离实例后 settings.json defaultProvider/defaultModel 仍指向实例模型（未 auto-fix）',
    'runtime 日志无「auto-fixed defaultModel」记录（对照 auto-fix 先例形态）',
    '重启后 session.create 以实例模型成功（默认解析走实例判定路径）',
  ],
  notProvable: [],
}

/** 装配预置（运行中写盘）：实例 + 白名单 + 清空模板种子的 scopedModels 白名单。 */
function seedPreset({ ev, dataDir }) {
  seedInstancesFile(dataDir, [{ id: BASE, instanceOf: BASE, apiKey: 'pinst-t5-key' }])
  addEnabledPatterns(dataDir, [`${BASE}/*`])
  // 模板种子自带 providers.json scopedModels 白名单（钉住 zai/xiaomi 两条——faux 场景由
  // seed-faux 先建目录而跳过模板复制，本场景无 faux 拿到全量模板）。model.list 聚合在
  // scopedModels 非空时按白名单精确过滤，anthropic 实例模型整组不可见，默认模型推导失去
  // 取数面。清空恢复「不限制」基线（[] = 无白名单）；本场景不测 scoped 语义。
  const extrasPath = extrasFilePath(dataDir)
  const extras = readJsonIfExists(extrasPath) ?? {}
  extras.scopedModels = []
  writeJson(extrasPath, extras)
  ev.step({ step: 'seed', channel: 'C', exitCode: 0, stats: { instances: 1 } })
}

/** 设实例模型为默认：实例行在 + 推导默认模型（同 id 实例行模型集排序首个）+ 落盘指向。 */
async function setInstanceDefault({ protocol, ev, dataDir }) {
  const reply = await getProviders(protocol)
  ev.assert('B: config.providers 含 anthropic 实例行（预置生效）', providerRow(reply, BASE)?.kind === 'instance', {
    channel: 'B',
    expected: "kind='instance'",
    actual: String(providerRow(reply, BASE)?.kind),
  })
  // ── 推导默认模型（同 id 实例行模型集 = 快照 ⊕ pi store overlay，运行时排序首个——对目录改名免疫） ──
  const mlBase = await pollModelList(protocol, (m) => (modelIdsByProvider(m).get(BASE) ?? []).length > 0)
  const baseModelIds = (modelIdsByProvider(mlBase ?? { models: [] }).get(BASE) ?? []).sort()
  ev.attach('t5-base-model-set', { count: baseModelIds.length, ids: baseModelIds })
  if (baseModelIds.length === 0) {
    throw new Error(
      `blocker: 场景前置失败——model.list(${BASE}) 条件轮询 20s 无任何模型（预置实例未进 runtime 聚合），无法推导默认模型。` +
      `检查 provider-instances.json 预置与 enabledModels pattern（${BASE}/*）是否生效`,
    )
  }
  const DEFAULT_MODEL = baseModelIds[0]

  await protocol.call('config.setDefaultModel', { provider: BASE, modelId: DEFAULT_MODEL }, { timeoutMs: 60_000 })
  const settings1 = readJsonIfExists(settingsFilePath(dataDir)) ?? {}
  ev.assert('C: 设默认后 settings.json 落盘指向实例模型', settings1.defaultProvider === BASE && settings1.defaultModel === DEFAULT_MODEL, {
    channel: 'C',
    expected: `${BASE}/${DEFAULT_MODEL}`,
    actual: `${settings1.defaultProvider}/${settings1.defaultModel}`,
  })
  ev.step({ step: 'set-default', channel: 'B', exitCode: 0, stats: { default: `${BASE}/${DEFAULT_MODEL}` } })
  return DEFAULT_MODEL
}

/** 重启（同数据目录裸起新实例），返回重启段句柄。 */
async function restartForAssertion(ctx, ev) {
  ev.step({ step: 'restart.begin', channel: 'C', exitCode: 0, stats: {} })
  const r2 = await restartInstance(ctx)
  ev.assert('C: 重启后 doctor GREEN', r2.doctor.ok, {
    channel: 'C',
    expected: 'GREEN',
    actual: (r2.doctor.checks ?? []).map((c) => `${c.name}:${c.status}`).join(' | '),
  })
  return r2
}

/** 重启后断言：默认未被改写（settings / 日志 / 实例行 / session 解析）。 */
async function assertDefaultPreserved(ctx, ev, dataDir, r2, defaultModel) {
  const settings2 = readJsonIfExists(settingsFilePath(dataDir)) ?? {}
  ev.assert('C: 重启后 settings.json 仍指向实例模型（auto-fix 未改写）', settings2.defaultProvider === BASE && settings2.defaultModel === defaultModel, {
    channel: 'C',
    expected: `${BASE}/${defaultModel}（未改写）`,
    actual: `${settings2.defaultProvider}/${settings2.defaultModel}`,
  })
  const logs = runtimeLogs(dataDir)
  ev.assert('C: runtime 日志无 auto-fixed defaultModel 记录', !logs.includes('auto-fixed defaultModel'), {
    channel: 'C',
    expected: '无 auto-fix 行',
    actual: logs.includes('auto-fixed defaultModel') ? '发现 auto-fix 行（回归！）' : '无',
  })
  const reply2 = await getProviders(r2.protocol)
  ev.assert('B: 重启后实例行仍在', providerRow(reply2, BASE)?.kind === 'instance', {
    channel: 'B',
    expected: "kind='instance'",
    actual: String(providerRow(reply2, BASE)?.kind),
  })
  const created = await r2.protocol.call('session.create', { cwd: ctx.repo, label: 'pinst-default-model' }, { timeoutMs: 120_000 })
  const state = await r2.protocol.call('session.getState', { sessionId: created.session?.id }, { timeoutMs: 60_000 })
  ev.assert('B: 重启后 session.create 以实例模型成功（默认解析未回退）', state.modelId === `${BASE}/${defaultModel}`, {
    channel: 'B',
    expected: `modelId=${BASE}/${defaultModel}`,
    actual: `model=${state.modelId}`,
  })
}

/** UI 正常：设置页可打开且实例行渲染（第二段自己的 page + UI）。 */
async function assertSettingsRendered(ctx, ev, r2) {
  // UI 正常：设置页可打开且实例行渲染。ctx.ui 绑定 runner 第一段实例（已 stop）——
  // 重启段用 makeUIFor 造第二段自己的 page + UI（懒连接打第一段 CDP 会 ECONNREFUSED）。
  const { page, ui: ui2 } = await makeUIFor(r2.instance, ev, ctx.repo)
  await ui2.click('testid=sidebar-settings')
  await ui2.click('testid=settings-nav-provider')
  const row = page.locator('[data-testid="provider-card"]', { hasText: 'Anthropic' }).first()
  await row.waitFor({ state: 'visible', timeout: 30_000 })
  ev.assert('A: 重启后设置页 provider 列表正常渲染（实例行可见）', true, {
    channel: 'A',
    expected: 'provider-card(Anthropic) 可见',
    actual: '可见',
  })
  await ui2.screenshot('t5-default-model-after-restart')
}

export async function run(ctx) {
  const { ev, log, dataDir } = ctx
  const gotchas = [
    '本剧本不用 faux：重启段会重跑 seed-faux 遇已存在 settings.json 拒绝；模板种子的有效默认（xiaomi）是 auto-fix 对照基线',
    '实例判定要求 apiKey 非空（adjudicateInstanceDefault 的启用条件）——预置实例必须带哨兵 key',
    '模板种子的 scopedModels 白名单在 seed 段清空（[] = 不限制）——否则 model.list 聚合只透出白名单内两条模型，anthropic 推导取数面为空',
  ]

  seedPreset(ctx)
  const defaultModel = await setInstanceDefault(ctx)

  // ── 重启（同数据目录裸起新实例） ──────────────────────────
  const r2 = await restartForAssertion(ctx, ev)
  try {
    await assertDefaultPreserved(ctx, ev, dataDir, r2, defaultModel)
    await assertSettingsRendered(ctx, ev, r2)
  } finally {
    await r2.instance.dispose()
  }

  log('T5 完成：默认模型持久断言全过')
  return { gotchas }
}
