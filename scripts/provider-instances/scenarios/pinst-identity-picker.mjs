/**
 * T5 pinst-identity-picker —— 模型选择器同名分组不撞 key、全渲染、标题可辨（枝 picker-key；G5 / G6 选择器浏览与 RPC 解除通道）。
 *
 * 场景：faux（零 token）装配后，运行中预置 T3 同款同名撞名态（三条 anthropic 存量实例
 * name 全部 = "Anthropic" + models.json 手工 custom pinst-id-custom 撞名 + enabledModels
 * pattern），另整文件预置 extras providers.json（F-22/F-23 硬约束守约：version:1 +
 * providers 对象 + routes[].specials 数组 + member.type 枚举值）：一条 advanced 路由
 *（members 序 = [anthropic-3, anthropic]，type none——首个无条件端点 anthropic-3 即命中），
 * scopedModels 不预置（空 = 选择器全量）。K6 分组 key + K4 ⑩ 分组标题标签 + K4 ⑪ 路由行尾
 * 徽标 + K7 model-picker-group-title testid 的真机面，三段步进：
 *   - 段 1（scopedModels 空）：model-picker-group-title[data-provider-id=anthropic] 文本 =
 *     「Anthropic (anthropic)」、[pinst-id-custom] = 「Anthropic (pinst-id-custom)」（同名两
 *     组都渲染、key 不撞）、[anthropic-2] / [anthropic-3] 含编号名；四个 providerId 各恰 1 个
 *     标题元素。C：浏览前后 scopedModels 相等（选择器浏览零写入）；
 *   - 段 2 正向（零自动加入）：config.setScopedModels [faux/faux-1] → 重开选择器 → 白名单外
 *     的实例 / custom 组标题全部不出现（anthropic-2 在场性即 acceptance 判据）；
 *   - 段 3 反向（RPC 显式添加生效）：scopedModels 加 anthropic-3/<快照首模型> → 重开 →
 *     anthropic-3 组标题出现，anthropic-2 仍不出现；
 *   - 段 4 第三段（K4 ⑪）：scopedModels 加 aggregation/<预置路由 id> → 重开 → 路由组行尾
 *     model-picker-route-badge 文本含「条件命中」且含「Anthropic-3」（命中端点名 = 标签投影）。
 *     C：scopedModels 与第三段预置逐项相等（三段全程无自动写入）。
 *
 * 编排注记：不用 restartInstance——裸重启段不带 faux env（TAIJI_EXTENSION_PATHS），faux
 * 条目（seed-faux 落盘形态无 baseUrl，靠 faux 扩展在 spawn 期补齐）会被 pi 的 models.json
 * 装载器拒载，r2 内 session.create 必挂（2026-12-07 探针实测）。拒载锚点（pi 1.8.0 实装 =
 * node_modules/@earendil-works/pi-coding-agent）：providers.faux 的 baseUrl 三级皆空
 *（model 条目 / provider 条目 / 内置 catalog defaults，faux 非 builtin 故 defaults 恒空），
 * dist/core/provider-composer.js:84-91 modelFromJson 即 throw「"baseUrl" is required when
 * defining custom models.」→ dist/core/model-runtime.js:170 记 compositionErrors、:152
 * deleteProvider 整组拒载。pi 升级重验 = 重跑本场景脚本，行为漂移即红。renderer 重装配改走
 * page.reload()（WS 重连 → sendInitialState 现读盘），同实例内 faux 通道保持存活。
 */
import { createRequire } from 'node:module'
import {
  addEnabledPatterns,
  extrasFilePath,
  getProviders,
  instancesFilePath,
  modelIdsByProvider,
  modelsFilePath,
  providerRow,
  readJsonIfExists,
  readRaw,
  seedInstancesFile,
  writeJson,
} from '../lib/pinst-common.mjs'

const require = createRequire(import.meta.url)
/** anthropic 编译期定义集：后缀实例行模型集 = 本快照（永不并入 overlay），同 id 实例行 = 本快照 ⊕ pi store overlay；反向步模型 id 源。 */
const SNAPSHOT = (() => {
  const data = require('../../../packages/runtime/src/generated/builtin-providers.json')
  const provider = (data.providers ?? []).find((p) => p.id === 'anthropic')
  return (provider?.models ?? []).map((m) => ({ id: m.id, name: m.name }))
})()

const BASE = 'anthropic'
const IDS = [BASE, `${BASE}-2`, `${BASE}-3`]
const KEYS = {
  [BASE]: 'pinst-t5-key-first',
  [`${BASE}-2`]: 'pinst-t5-key-second',
  [`${BASE}-3`]: 'pinst-t5-key-third',
}
const LEGACY_NAME = 'Anthropic'
const CUSTOM_ID = 'pinst-id-custom'
const CUSTOM_KEY = 'pinst-t5-custom-key'
const CUSTOM_MODEL = 'pinst-id-custom-model'
/** 不可达哨兵端点（.invalid TLD——标签消歧断言零真实网络请求）。 */
const CUSTOM_BASE_URL = 'https://pinst-t5-custom.invalid/v1'

const SESSION_LABEL = 'pinst-identity-picker'
const ROUTE_ID = 'pinst-t5-route'
const FIRST_MODEL = SNAPSHOT[0]?.id ?? 'claude-fable-5'
/** 段 2 正向：白名单只含 faux 种子默认（首项 = 当前 default，default 同步零改写）。 */
const SCOPED_POSITIVE = ['faux/faux-1']
/** 段 3 反向：用户显式添加实例模型（RPC 命令通道）。 */
const SCOPED_RELEASE = ['faux/faux-1', `${BASE}-3/${FIRST_MODEL}`]
/** 段 4 第三段：用户显式添加聚合路由（K4 ⑪ 徽标载体）。 */
const SCOPED_AGGREGATION = ['faux/faux-1', `aggregation/${ROUTE_ID}`]

/** 预置 advanced 路由（members 序 = [anthropic-3, anthropic]：首个无条件端点即命中）。 */
const PRESET_ROUTE = {
  id: ROUTE_ID,
  name: ROUTE_ID,
  modelId: ROUTE_ID,
  enabled: true,
  mode: 'advanced',
  members: [
    { id: 'm-inst3', providerId: `${BASE}-3`, modelId: FIRST_MODEL, type: 'none' },
    { id: 'm-first', providerId: BASE, modelId: FIRST_MODEL, type: 'none' },
  ],
  specials: [],
}

/** 分组标题按 id 定位（K7 testid + data-provider-id——同名组文本定位会撞）。 */
const titleSel = (id) => `[data-testid="model-picker-group-title"][data-provider-id="${id}"]`

export const meta = {
  id: 'pinst-identity-picker',
  priority: 'P0',
  title: 'T5 模型选择器：同名分组全渲染（key 不撞）+ 标题带身份（同名 (id) 消歧）+ scopedModels 三段步进（浏览零写入 / RPC 显式添加生效 / 路由行尾徽标带命中端点标签）',
  covers: ['settings.provider'],
  requires: ['faux'],
  estimateSec: 360,
  faux: {
    responses: [{ text: 'pinst-t5-identity-picker-ok', stopReason: 'stop' }],
  },
  provable: [
    'B(首段): config.getProviders 四行撞名态在场——anthropic/-2/-3 行 name = Anthropic / Anthropic-2 / Anthropic-3（编号派生），pinst-id-custom 行 name = Anthropic（原始别名）',
    'B(首段): model.list 含 anthropic / anthropic-2 / anthropic-3 / pinst-id-custom / faux / aggregation 六组（enabledModels pattern 预置生效，聚合条目在注）',
    'A(段 1): model-picker-group-title[data-provider-id=anthropic] 文本 =「Anthropic (anthropic)」、[pinst-id-custom] =「Anthropic (pinst-id-custom)」（同名两组都渲染、key 不撞）',
    'A(段 1): [anthropic-2] 含「Anthropic-2」、[anthropic-3] 含「Anthropic-3」；四个 providerId 各恰 1 个标题元素',
    'C(段 1): 首次浏览前后 providers.json scopedModels 相等（选择器浏览零自动写入）',
    'B(段 2 正向): config.setScopedModels [faux/faux-1] 后重开选择器——anthropic / anthropic-2 / anthropic-3 / pinst-id-custom 四组标题全部不出现（白名单外实例组不出现），faux 组在场',
    'B(段 3 反向): scopedModels 加 anthropic-3/<快照首模型> 后重开——[anthropic-3] 组标题出现且含「Anthropic-3」，[anthropic-2] 仍不存在（显式添加生效）',
    'B(段 4): scopedModels 加 aggregation/<路由 id> 后重开——路由组行尾 model-picker-route-badge 文本含「条件命中」且含「Anthropic-3」（命中端点名 = 标签投影，K4 ⑪）',
    'C(段 4): scopedModels 与第三段预置逐项相等（三段全程无自动写入）；provider-instances.json 字节与快照相等（读路径零改写）',
  ],
  notProvable: [],
}

/** extras providers.json 顶层 scopedModels 投影（文件不存在或键缺失 = null）。 */
function scopedOf(dataDir) {
  const file = readJsonIfExists(extrasFilePath(dataDir))
  return Array.isArray(file?.scopedModels) ? file.scopedModels : null
}

const scopedEqual = (a, b) => JSON.stringify(a) === JSON.stringify(b)

/** 条件轮询磁盘投影直到 predicate 命中（判定每轮重算；超时返回 null 由断言承载）。 */
async function pollDisk(getter, predicate, { timeoutMs = 20_000, intervalMs = 500 } = {}) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = getter()
    if (predicate(value)) return value
    if (Date.now() >= deadline) return null
    await new Promise((r) => setTimeout(r, intervalMs))
  }
}

/** 条件轮询 model-picker-panel 消失（Escape 关闭弹层的判定每轮重算）。 */
async function waitPanelGone(page, { timeoutMs = 10_000 } = {}) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if ((await page.locator('[data-testid="model-picker-panel"]').count()) === 0) return true
    if (Date.now() >= deadline) return false
    await page.waitForTimeout(200)
  }
}

/** 预置同名撞名 + 路由态（scopedModels 不预置 = 空）；返回实例文件字节快照。 */
function seedPickerState(dataDir, ev) {
  seedInstancesFile(dataDir, IDS.map((id) => ({ id, instanceOf: BASE, apiKey: KEYS[id], name: LEGACY_NAME })))
  // 手工 custom provider（撞名的另一侧）：合并进 faux 装配已预置的 models.json（不整文件覆盖）
  const modelsFile = readJsonIfExists(modelsFilePath(dataDir)) ?? {}
  if (!modelsFile.providers || typeof modelsFile.providers !== 'object') modelsFile.providers = {}
  modelsFile.providers[CUSTOM_ID] = {
    name: LEGACY_NAME,
    baseUrl: CUSTOM_BASE_URL,
    api: 'openai-completions',
    apiKey: CUSTOM_KEY,
    models: [
      {
        id: CUSTOM_MODEL,
        name: 'pinst t5 custom model',
        api: 'openai-completions',
        baseUrl: CUSTOM_BASE_URL,
        input: ['text'],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        reasoning: false,
        contextWindow: 4096,
        maxTokens: 256,
      },
    ],
  }
  writeJson(modelsFilePath(dataDir), modelsFile)
  addEnabledPatterns(dataDir, [...IDS.map((id) => `${id}/*`), `${CUSTOM_ID}/*`, 'faux/*'])
  // extras providers.json 整文件域预置（F-22/F-23 守约）；scopedModels 不预置（空 = 全量，
  // 段 1 的「浏览零写入」基线 = 键缺失 null）
  const extras = readJsonIfExists(extrasFilePath(dataDir)) ?? {}
  extras.version = 1
  if (!extras.providers || typeof extras.providers !== 'object' || Array.isArray(extras.providers)) extras.providers = {}
  extras.routes = { version: 1, routes: [PRESET_ROUTE] }
  delete extras.scopedModels
  writeJson(extrasFilePath(dataDir), extras)
  const snapshot = readRaw(instancesFilePath(dataDir))
  ev.step({
    step: 'seed-picker-state',
    channel: 'C',
    exitCode: 0,
    stats: { ids: [...IDS, CUSTOM_ID].join(','), routeId: ROUTE_ID, snapshotModels: SNAPSHOT.length },
  })
  return snapshot
}

/** B：撞名态四行形状（读路径每次现读盘，运行中预置即生效）。 */
async function assertCollisionRows(protocol, ev) {
  const reply = await getProviders(protocol)
  const rows = reply.providers ?? []
  ev.step({ step: 'config.getProviders', channel: 'B', exitCode: 0, stats: { count: rows.length } })
  const derived = [
    [BASE, 'Anthropic'],
    [`${BASE}-2`, 'Anthropic-2'],
    [`${BASE}-3`, 'Anthropic-3'],
  ]
  for (const [id, name] of derived) {
    const row = providerRow(reply, id)
    ev.assert(`B(首段): ${id} 行 kind=instance 且 name=${name}（编号派生——撞名态在场前提）`,
      row?.kind === 'instance' && row?.name === name, {
        channel: 'B',
        expected: `kind='instance' name='${name}'`,
        actual: `kind=${String(row?.kind)} name=${JSON.stringify(row?.name)}`,
      })
  }
  const custom = providerRow(reply, CUSTOM_ID)
  ev.assert('B(首段): pinst-id-custom 行 kind=custom 且 name = Anthropic（原始别名在场——撞名的另一侧）',
    custom?.kind === 'custom' && custom?.name === LEGACY_NAME, {
      channel: 'B',
      expected: `kind='custom' name='${LEGACY_NAME}'`,
      actual: `kind=${String(custom?.kind)} name=${JSON.stringify(custom?.name)}`,
    })
}

/** B：model.list 分组前提（白名单 pattern 生效 + 聚合条目在注——选择器分组的直接数据源）。 */
async function assertModelGroups(protocol, ev) {
  const ml = await protocol.call('model.list', {}, { timeoutMs: 60_000 })
  const byProvider = modelIdsByProvider(ml)
  for (const id of [...IDS, CUSTOM_ID, 'faux', 'aggregation']) {
    const count = (byProvider.get(id) ?? []).length
    ev.assert(`B(首段): model.list 含 ${id} 组（enabledModels pattern 预置生效${id === 'aggregation' ? '，预置路由聚合条目在注' : ''}）`,
      count > 0, {
        channel: 'B',
        expected: '模型数 > 0',
        actual: `count=${count}`,
      })
  }
}

/** 打开模型选择器（composer 触发钮——聚合态走聚合钮，展开态按当前模型名文本），等面板可见。 */
async function openModelPicker(page) {
  // 已开（Escape 关闭失效时防 toggle 反关）：直接复用当前弹层
  if ((await page.locator('[data-testid="model-picker-panel"]').count()) > 0) return
  const aggregateBtn = page.locator('[data-testid="composer-model-thinking-aggregate"]')
  try {
    await aggregateBtn.waitFor({ state: 'visible', timeout: 5_000 })
    await aggregateBtn.click()
  } catch {
    await page.locator('[data-testid="composer-bar"] button', { hasText: 'Faux 1' }).first().click()
  }
  await page.locator('[data-testid="model-picker-panel"]').waitFor({ state: 'visible', timeout: 15_000 })
}

/** Escape 关闭弹层并等面板消失（重试 ≤3 次——判定每轮重算，下一段「重开」的前提）。 */
async function closeModelPicker(page, ev, label) {
  let gone = false
  for (let i = 0; i < 3 && !gone; i++) {
    await page.keyboard.press('Escape')
    gone = await waitPanelGone(page)
  }
  ev.step({ step: `close-picker(${label})`, channel: 'A', exitCode: gone ? 0 : 1, stats: {} })
  return gone
}

/**
 * 条件轮询路由徽标文本直到含「条件命中」+「Anthropic-3」（判定每轮重算）：徽标首帧渲染
 * '路由'（routeBadge）——命中端点标注经 getRouteView 懒拉后重算注入（withHitEndpoints），
 * 单次读文本会撞在拉取落地前。
 */
async function pollBadgeText(page, { timeoutMs = 15_000, intervalMs = 300 } = {}) {
  const deadline = Date.now() + timeoutMs
  let text = ''
  for (;;) {
    const locator = page.locator('[data-testid="model-picker-route-badge"]').first()
    if ((await locator.count()) > 0) {
      text = ((await locator.textContent()) ?? '').trim()
      if (text.includes('条件命中') && text.includes('Anthropic-3')) return text
    }
    if (Date.now() >= deadline) return text
    await new Promise((r) => setTimeout(r, intervalMs))
  }
}

/**
 * 段 1：scopedModels 空（全量）——四组全渲染 + 同名消歧 + 各恰 1 个标题元素 + 浏览零写入。
 * 标题文本读 textContent（标题样式带 uppercase 的 CSS text-transform，innerText 会被改写）。
 */
async function assertAllGroupsRendered(page, ev, ui, dataDir, scopedBaseline) {
  const expectations = [
    [BASE, 'Anthropic (anthropic)', 'exact'],
    [CUSTOM_ID, 'Anthropic (pinst-id-custom)', 'exact'],
    [`${BASE}-2`, 'Anthropic-2', 'contains'],
    [`${BASE}-3`, 'Anthropic-3', 'contains'],
  ]
  for (const [id, expected, mode] of expectations) {
    const locator = page.locator(titleSel(id))
    await locator.first().waitFor({ state: 'visible', timeout: 15_000 })
    const count = await locator.count()
    ev.assert(`A(段 1): model-picker-group-title[data-provider-id=${id}] 恰 1 个标题元素（同名组 key 不撞、不吞组）`,
      count === 1, {
        channel: 'A',
        expected: 'count=1',
        actual: `count=${count}`,
      })
    const text = ((await locator.first().textContent()) ?? '').trim()
    const ok = mode === 'exact' ? text === expected : text.includes(expected)
    ev.assert(`A(段 1): ${id} 组标题文本${mode === 'exact' ? ' =' : ' 含'}「${expected}」（${mode === 'exact' ? '同名消歧标签投影' : '编号派生名'}）`,
      ok, {
        channel: 'A',
        expected: mode === 'exact' ? `'${expected}'` : `contains '${expected}'`,
        actual: JSON.stringify(text).slice(0, 200),
      })
  }
  await ui.screenshot('t5-picker-all-groups')
  ev.assert('C(段 1): 首次浏览（打开/关闭选择器）后 providers.json scopedModels 与基线相等（选择器浏览零自动写入）',
    scopedEqual(scopedBaseline, scopedOf(dataDir)), {
      channel: 'C',
      expected: `与基线相等（${scopedBaseline === null ? '键缺失' : `${scopedBaseline.length} 条`}）`,
      actual: `前=${scopedBaseline === null ? 'absent' : JSON.stringify(scopedBaseline)} 后=${scopedOf(dataDir) === null ? 'absent' : JSON.stringify(scopedOf(dataDir))}`,
    })
}

/**
 * 段 2–4 步进：RPC 写 scopedModels → 磁盘投影命中 → 重开选择器 → 组标题 / 徽标断言。
 * 每段写后先轮询磁盘（写侧落盘证据），再驱 UI（判定每轮重算，无固定 sleep 等待）。
 */
async function stepScopedAndAssert(ev, protocol, page, ui, dataDir, snapshot) {
  // ── 段 2 正向：scopedModels = [faux/faux-1]（白名单外的实例组全部不出现） ──
  const set1 = await protocol.call('config.setScopedModels', { models: SCOPED_POSITIVE }, { timeoutMs: 60_000 })
  ev.assert('B(段 2): config.setScopedModels reply 回写规范化结果 = [faux/faux-1]',
    scopedEqual(set1?.scopedModels, SCOPED_POSITIVE), {
      channel: 'B',
      expected: JSON.stringify(SCOPED_POSITIVE),
      actual: JSON.stringify(set1?.scopedModels),
    })
  const onDisk1 = await pollDisk(() => scopedOf(dataDir), (v) => scopedEqual(v, SCOPED_POSITIVE))
  ev.assert('C(段 2): 磁盘 scopedModels = [faux/faux-1]（RPC 写入口落盘）',
    scopedEqual(onDisk1, SCOPED_POSITIVE), {
      channel: 'C',
      expected: JSON.stringify(SCOPED_POSITIVE),
      actual: JSON.stringify(scopedOf(dataDir)),
    })
  await closeModelPicker(page, ev, '段1')
  await openModelPicker(page)
  for (const id of [...IDS, CUSTOM_ID]) {
    const count = await page.locator(titleSel(id)).count()
    ev.assert(`B(段 2): scopedModels=[faux/faux-1] 后 ${id} 组标题不出现（白名单外实例组不出现——零自动加入）`,
      count === 0, {
        channel: 'B',
        expected: 'count=0',
        actual: `count=${count}`,
      })
  }
  const fauxCount = await page.locator(titleSel('faux')).count()
  ev.assert('B(段 2): faux 组标题在场（白名单内条目正常渲染——选择器非空态）', fauxCount === 1, {
    channel: 'B',
    expected: 'count=1',
    actual: `count=${fauxCount}`,
  })

  // ── 段 3 反向：显式添加 anthropic-3/<首模型>（RPC 命令通道解除） ──
  const set2 = await protocol.call('config.setScopedModels', { models: SCOPED_RELEASE }, { timeoutMs: 60_000 })
  ev.assert('B(段 3): config.setScopedModels reply = faux/faux-1 + anthropic-3/<首模型>',
    scopedEqual(set2?.scopedModels, SCOPED_RELEASE), {
      channel: 'B',
      expected: JSON.stringify(SCOPED_RELEASE),
      actual: JSON.stringify(set2?.scopedModels),
    })
  await pollDisk(() => scopedOf(dataDir), (v) => scopedEqual(v, SCOPED_RELEASE))
  await closeModelPicker(page, ev, '段2')
  await openModelPicker(page)
  const thirdLocator = page.locator(titleSel(`${BASE}-3`))
  await thirdLocator.first().waitFor({ state: 'visible', timeout: 15_000 })
  const thirdText = ((await thirdLocator.first().textContent()) ?? '').trim()
  ev.assert('B(段 3): [anthropic-3] 组标题出现且含「Anthropic-3」（用户显式添加生效）',
    thirdText.includes('Anthropic-3'), {
      channel: 'B',
      expected: "contains 'Anthropic-3'",
      actual: JSON.stringify(thirdText).slice(0, 200),
    })
  const secondGone = await page.locator(titleSel(`${BASE}-2`)).count()
  ev.assert('B(段 3): [anthropic-2] 组标题仍不出现（未添加实例不出现）', secondGone === 0, {
    channel: 'B',
    expected: 'count=0',
    actual: `count=${secondGone}`,
  })

  // ── 段 4 第三段：显式添加聚合路由（K4 ⑪ 路由行尾徽标） ──
  const set3 = await protocol.call('config.setScopedModels', { models: SCOPED_AGGREGATION }, { timeoutMs: 60_000 })
  ev.assert('B(段 4): config.setScopedModels reply = faux/faux-1 + aggregation/<路由 id>',
    scopedEqual(set3?.scopedModels, SCOPED_AGGREGATION), {
      channel: 'B',
      expected: JSON.stringify(SCOPED_AGGREGATION),
      actual: JSON.stringify(set3?.scopedModels),
    })
  await pollDisk(() => scopedOf(dataDir), (v) => scopedEqual(v, SCOPED_AGGREGATION))
  await closeModelPicker(page, ev, '段3')
  await openModelPicker(page)
  const aggTitle = page.locator(titleSel('aggregation'))
  await aggTitle.first().waitFor({ state: 'visible', timeout: 15_000 })
  const badgeText = await pollBadgeText(page)
  ev.assert('B(段 4): 路由组行尾 model-picker-route-badge 文本含「条件命中」且含「Anthropic-3」（命中端点名 = 标签投影，K4 ⑪）',
    badgeText.includes('条件命中') && badgeText.includes('Anthropic-3'), {
      channel: 'B',
      expected: "contains '条件命中' and 'Anthropic-3'",
      actual: JSON.stringify(badgeText).slice(0, 200),
    })
  await ui.screenshot('t5-picker-route-badge')

  // ── C：三段全程零自动写入（scopedModels 与第三段预置逐项相等）+ 实例文件字节不变 ──
  const scopedFinal = scopedOf(dataDir)
  ev.assert('C(段 4): scopedModels 与第三段预置逐项相等（三段全程无自动写入）',
    scopedEqual(scopedFinal, SCOPED_AGGREGATION), {
      channel: 'C',
      expected: JSON.stringify(SCOPED_AGGREGATION),
      actual: JSON.stringify(scopedFinal),
    })
  ev.assert('C(段 4): provider-instances.json 字节与预置快照相等（读路径零改写）',
    readRaw(instancesFilePath(dataDir)) === snapshot, {
      channel: 'C',
      expected: '与预置快照字节相同',
      actual: readRaw(instancesFilePath(dataDir)) === snapshot ? '相同' : '已变化',
    })
}

export async function run(ctx) {
  const { protocol, ev, dataDir, log, ui } = ctx
  const gotchas = [
    '预置发生在启动后：runtime 读路径每次读盘即时生效；renderer providers/models 列表只在 WS 初始状态装配——用 page.reload() 重装配（免实例重启：裸重启段不带 faux env，faux 条目落盘无 baseUrl 会被 pi 拒载，r2 内 session.create 必挂，2026-12-07 探针实测；拒载锚点 = pi 1.8.0 实装 node_modules/@earendil-works/pi-coding-agent dist/core/provider-composer.js:84-91 modelFromJson 对 baseUrl 三级皆空即 throw → dist/core/model-runtime.js:170 compositionErrors、:152 deleteProvider 整组拒载；pi 升级重验 = 重跑本场景，漂移即红）',
    'scopedModels 不预置（键缺失 = 空 = 全量）：段 1「浏览零写入」基线 = null；三段 setScopedModels 首项恒 faux/faux-1（= 当前 default，default 同步零改写 settings.json）',
    '分组标题断言读 textContent 而非 innerText：标题样式带 uppercase 的 CSS text-transform，innerText 会返回大写化文本',
    '段 4 徽标命中端点名经 evaluateRouteAt 现算（members 首个 type none = anthropic-3）；getRouteView 懒拉落地前徽标渲染「路由」原样——文本走条件轮询',
  ]

  const snapshot = seedPickerState(dataDir, ev)

  // ── 首段 B：撞名态 + model.list 分组前提（runtime 读路径现读盘，预置即生效） ──
  await assertCollisionRows(protocol, ev)
  await assertModelGroups(protocol, ev)
  const scopedBaseline = scopedOf(dataDir)

  // ── renderer 重装配（page.reload → WS 重连 sendInitialState 现读盘）+ 建会话 → composer ──
  const page = await ctx.instance.page()
  await page.reload()
  await ui.expectVisible('testid=sidebar-settings', { timeoutMs: 30_000 })
  const created = await protocol.call('session.create', { cwd: ctx.repo, label: SESSION_LABEL }, { timeoutMs: 120_000 })
  ev.step({ step: 'session.create', channel: 'B', exitCode: created.session?.id ? 0 : 1, stats: { sessionId: created.session?.id ?? '' } })
  const rowSel = `text=${SESSION_LABEL}`
  try {
    await ui.expectVisible(rowSel, { timeoutMs: 3_000 })
  } catch {
    await ui.click('text=默认项目') // 分组折叠时先展开
    await ui.expectVisible(rowSel, { timeoutMs: 5_000 })
  }
  await ui.click(rowSel)
  await ui.expectVisible('testid=composer-box', { timeoutMs: 20_000 })

  // ── 段 1：scopedModels 空 = 全量（四组全渲染 + 同名消歧 + 浏览零写入） ──
  await openModelPicker(page)
  await assertAllGroupsRendered(page, ev, ui, dataDir, scopedBaseline)

  // ── 段 2–4：RPC 步进（正向 / 反向 / 聚合路由徽标） ──
  await stepScopedAndAssert(ev, protocol, page, ui, dataDir, snapshot)

  log('T5 完成：同名分组全渲染 + 标题消歧 + scopedModels 三段步进（浏览零写入 / RPC 显式添加生效 / 路由徽标标签）断言全过')
  return { gotchas }
}
