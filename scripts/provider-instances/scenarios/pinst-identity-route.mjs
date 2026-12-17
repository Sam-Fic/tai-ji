/**
 * T4 pinst-identity-route —— 路由页全部渠道标签携带身份（枝 route-labels；G4 / G6 浏览与保存通道 + 加直连解除）。
 *
 * 场景：faux（零 token）装配后，运行中预置 T3 同款同名撞名态（三条 anthropic 存量实例
 * name 全部 = "Anthropic" + models.json 手工 custom pinst-id-custom 撞名 + enabledModels
 * pattern），另整文件预置 extras providers.json（F-22/F-23 硬约束守约：version:1 +
 * providers 对象 + routes[].specials 数组 + member.type 枚举值——缺任一整文件被隔离）：
 * 一条 advanced 路由（两端点 providerId anthropic-3 与 anthropic、type none——兜底 =
 * 首个无条件端点 anthropic-3，兜底条标签可断言）+ scopedModels = [faux/faux-1,
 * anthropic-2/<anthropic 快照首个模型 id>]（首项 = faux 种子默认，避免 setScopedModels
 * default 同步改写 settings.json）。K4 ②–⑨ 标签消费面 + G6 双向：
 *   - A（重启段 r2——预置发生在首段启动后，renderer providers 列表只在 WS 初始状态推送时
 *     装配，先例 pinst-identity-settings / agg-view-orchestration 同编排）：
 *     收起 pill 两端点标签各带身份（Anthropic-3 / Anthropic (anthropic)）；兜底条含
 *     Anthropic-3；直连卡名含「Anthropic-2 /」；展开路由卡 → add-endpoint-select 选项含
 *     Anthropic-2 与 Anthropic (pinst-id-custom)；选 Anthropic-2 → add-endpoint-btn →
 *     新端点行渠道触发器文本 = Anthropic-2；该端点模型下拉选项 ⊇ anthropic 快照模型采样
 *     （模型选项随渠道切换为实例模型集——goal-attack F5）；快速创建分组行同构消歧；
 *   - C（保存载荷按 id）：保存路由后 routes 段该路由 members 长度 = 3、新增
 *     member.providerId = "anthropic-2"、任一 member.providerId 不含「(」；scopedModels
 *     浏览与保存前后逐项相等（零自动写入）；
 *   - 解除（G6 用户显式添加通道）：快速创建面板展开 anthropic-3 行 → 加直连 → 保存后
 *     scopedModels 恰新增 1 条 anthropic-3/<模型 id>、其余条目不变。
 */
import { createRequire } from 'node:module'
import {
  addEnabledPatterns,
  extrasFilePath,
  getProviders,
  instancesFilePath,
  makeUIFor,
  modelsFilePath,
  providerRow,
  readJsonIfExists,
  readRaw,
  restartInstance,
  seedInstancesFile,
  waitForVisible,
  writeJson,
} from '../lib/pinst-common.mjs'

const require = createRequire(import.meta.url)
/** anthropic 编译期定义集：后缀实例行模型集 = 本快照（永不并入 overlay），同 id 实例行 = 本快照 ⊕ pi store overlay；模型下拉采样源。 */
const SNAPSHOT = (() => {
  const data = require('../../../packages/runtime/src/generated/builtin-providers.json')
  const provider = (data.providers ?? []).find((p) => p.id === 'anthropic')
  return (provider?.models ?? []).map((m) => ({ id: m.id, name: m.name }))
})()

const BASE = 'anthropic'
const IDS = [BASE, `${BASE}-2`, `${BASE}-3`]
const KEYS = {
  [BASE]: 'pinst-t4-key-first',
  [`${BASE}-2`]: 'pinst-t4-key-second',
  [`${BASE}-3`]: 'pinst-t4-key-third',
}
const LEGACY_NAME = 'Anthropic'
const CUSTOM_ID = 'pinst-id-custom'
const CUSTOM_KEY = 'pinst-t4-custom-key'
const CUSTOM_MODEL = 'pinst-id-custom-model'
/** 不可达哨兵端点（.invalid TLD——标签消歧断言零真实网络请求）。 */
const CUSTOM_BASE_URL = 'https://pinst-t4-custom.invalid/v1'

const ROUTE_ID = 'pinst-t4-route'
const FIRST_MODEL = SNAPSHOT[0]?.id ?? 'claude-fable-5'
/** scopedModels 预置基线（首项 = faux/faux-1 与种子默认一致，D2 F-6 装配注记）。 */
const SCOPED_PRESET = ['faux/faux-1', `${BASE}-2/${FIRST_MODEL}`]
/** 解除步（快速创建加直连 anthropic-3 首模型）后的期望目标态：恰新增 1 条。 */
const SCOPED_AFTER_RELEASE = [...SCOPED_PRESET, `${BASE}-3/${FIRST_MODEL}`]

/** 预置 advanced 路由（members 序 = [anthropic-3, anthropic]：兜底 = 首个无条件端点）。 */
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

export const meta = {
  id: 'pinst-identity-route',
  priority: 'P0',
  title: 'T4 路由页渠道标签身份：收起 pill / 兜底条 / 直连卡 / 添加端点下拉 / 端点渠道触发器 / 模型下拉 / 快速创建分组行同名可辨；保存载荷按 id；scopedModels 零自动写入 + 加直连解除生效',
  covers: ['settings.provider'],
  requires: ['faux'],
  estimateSec: 360,
  faux: {
    responses: [{ text: 'pinst-t4-identity-route-ok', stopReason: 'stop' }],
  },
  provable: [
    'B：config.getProviders 四行——anthropic/-2/-3 行 name = Anthropic / Anthropic-2 / Anthropic-3（编号派生），pinst-id-custom 行 name = Anthropic（原始别名）——同名撞名态在场',
    'A：route-card-pill 两端点标签各带身份（含「Anthropic-3」与「Anthropic (anthropic)」，同名消歧）',
    'A：route-time-fallback-bar 文本含「Anthropic-3」（兜底 = 首个无条件端点，标签带身份）',
    'A：route-direct-name 文本含「Anthropic-2 /」（直连卡名走 core 标签投影，唯一名无后缀）',
    'A：展开路由卡 → add-endpoint-select 的 role=option 文本集合含「Anthropic-2」与「Anthropic (pinst-id-custom)」（同名 custom 消歧）',
    'A：选 Anthropic-2 → add-endpoint-btn → 新端点行 endpoint-provider-select 触发器文本 = Anthropic-2',
    'A：该端点 endpoint-model-select 的 role=option 文本集合 ⊇ anthropic 快照模型采样（模型选项随渠道切换为实例模型集）',
    'C：保存路由后 providers.json routes 段该路由 members 长度 = 3 且新增 member.providerId = "anthropic-2"；任一 member.providerId 不含「(」（载荷按 id，标签不进载荷）',
    'A：route-quick-create 展开态 [data-provider-id=anthropic] 行文本含「Anthropic (anthropic)」、[data-provider-id=anthropic-2] 行含「Anthropic-2」（data-provider-id 父行 + testid 后代定位）',
    'C：浏览与保存路由后 scopedModels 与预置逐项相等（零自动写入）',
    'C：解除——快速创建 anthropic-3 行加直连并保存后 scopedModels 恰新增 1 条 anthropic-3/<模型 id>、其余条目不变（用户显式添加生效）',
  ],
  notProvable: [],
}

/** extras providers.json 顶层 scopedModels 投影（文件不存在 = null）。 */
function scopedOf(dataDir) {
  const file = readJsonIfExists(extrasFilePath(dataDir))
  return Array.isArray(file?.scopedModels) ? file.scopedModels : null
}

/** extras providers.json routes 段投影（文件不存在或段缺失 = []）。 */
function routesOf(dataDir) {
  const file = readJsonIfExists(extrasFilePath(dataDir))
  return Array.isArray(file?.routes?.routes) ? file.routes.routes : []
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

/** 预置同名撞名 + 路由/白名单态；返回实例文件字节快照。 */
function seedRouteState(dataDir, ev) {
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
        name: 'pinst t4 custom model',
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
  // extras providers.json 整文件域预置（F-22：顶层形态不守约 = 整文件隔离含 scopedModels
  // 丢弃；F-23：routes 段 specials 必须数组、member.type 必须枚举值——全部守约写入）
  const extras = readJsonIfExists(extrasFilePath(dataDir)) ?? {}
  extras.version = 1
  if (!extras.providers || typeof extras.providers !== 'object' || Array.isArray(extras.providers)) extras.providers = {}
  extras.routes = { version: 1, routes: [PRESET_ROUTE] }
  extras.scopedModels = [...SCOPED_PRESET]
  writeJson(extrasFilePath(dataDir), extras)
  const snapshot = readRaw(instancesFilePath(dataDir))
  ev.step({
    step: 'seed-route-state',
    channel: 'C',
    exitCode: 0,
    stats: { ids: [...IDS, CUSTOM_ID].join(','), routeId: ROUTE_ID, scoped: SCOPED_PRESET.join(','), snapshotModels: SNAPSHOT.length },
  })
  return snapshot
}

/** B：目录四行形状（读路径每次现读盘；首段与重启段共用）。 */
async function assertDirectoryRows(protocol, ev, label = '首段') {
  const reply = await getProviders(protocol)
  const rows = reply.providers ?? []
  ev.step({ step: `config.getProviders(${label})`, channel: 'B', exitCode: 0, stats: { count: rows.length } })
  const derived = [
    [BASE, 'Anthropic'],
    [`${BASE}-2`, 'Anthropic-2'],
    [`${BASE}-3`, 'Anthropic-3'],
  ]
  for (const [id, name] of derived) {
    const row = providerRow(reply, id)
    ev.assert(`B(${label}): ${id} 行 kind=instance 且 name=${name}（编号派生——同名撞名态在场）`,
      row?.kind === 'instance' && row?.name === name, {
        channel: 'B',
        expected: `kind='instance' name='${name}'`,
        actual: `kind=${String(row?.kind)} name=${JSON.stringify(row?.name)}`,
      })
  }
  const custom = providerRow(reply, CUSTOM_ID)
  ev.assert(`B(${label}): pinst-id-custom 行 kind=custom 且 name = Anthropic（原始别名在场——撞名的另一侧）`,
    custom?.kind === 'custom' && custom?.name === LEGACY_NAME, {
      channel: 'B',
      expected: `kind='custom' name='${LEGACY_NAME}'`,
      actual: `kind=${String(custom?.kind)} name=${JSON.stringify(custom?.name)}`,
    })
}

/** 设置页 → 模型路由导航（条件重试，先例 openSettingsProviderPage 同式）。 */
async function openModelRoutePage(ui) {
  for (let i = 0; i < 3; i++) {
    await ui.click('testid=sidebar-settings').catch(() => {})
    if (!(await waitForVisible(ui, 'testid=settings-nav-model-route', { timeoutMs: 10_000 }))) continue
    await ui.click('testid=settings-nav-model-route').catch(() => {})
    if (await waitForVisible(ui, 'testid=model-route-page', { timeoutMs: 15_000 })) return true
    await ui.click('testid=settings-close-btn').catch(() => {})
  }
  return false
}

/** 打开 reka Select 触发器并读全局 role=option 文本集合（浮层经 portal 挂 body）。 */
async function readSelectOptions(page, triggerSel, ev, label) {
  await page.locator(triggerSel).first().click()
  await page.locator('[role="listbox"]').first().waitFor({ state: 'visible', timeout: 15_000 })
  const options = await page.$$eval('[role="listbox"] [role="option"]', (nodes) =>
    nodes.map((n) => (n.textContent ?? '').trim()),
  )
  ev.step({ step: label, channel: 'A', exitCode: 0, stats: { count: options.length, options: options.join(' | ').slice(0, 300) } })
  return options
}

/** 精确文本点选 role=option（子串匹配会撞同名前缀，getByRole exact）。 */
async function pickOptionExact(page, label) {
  await page.getByRole('option', { name: label, exact: true }).first().click()
  await page.locator('[role="listbox"]').first().waitFor({ state: 'hidden', timeout: 15_000 }).catch(() => {})
}

/** 保存编排完成双判定：route-unsaved-bar 不可见（v-show hidden）+ 磁盘投影命中（先例 agg-view-orchestration）。 */
async function waitSaveDone(page, diskGetter, diskPredicate, ev, label) {
  let barGone = false
  try {
    await page.waitForFunction(() => {
      const el = document.querySelector('[data-testid="route-unsaved-bar"]')
      return !el || el.offsetParent === null
    }, { timeout: 25_000 })
    barGone = true
  } catch {
    /* 超时由落盘轮询的断言承载 */
  }
  const onDisk = await pollDisk(diskGetter, diskPredicate, { timeoutMs: 20_000 })
  ev.assert(`A: ${label} 未保存条已消失（dirty=false，v-show hidden）`, barGone, {
    channel: 'A',
    expected: 'route-unsaved-bar 不可见',
    actual: barGone ? '已隐藏' : '25s 仍可见（保存编排未完成或 dirty 未复位）',
  })
  return { barGone, onDisk }
}

export async function run(ctx) {
  const { protocol, ev, dataDir, log } = ctx
  const gotchas = [
    '预置发生在首段启动后：路由页 UI 断言放重启段 r2（renderer providers 列表只在 WS 初始状态装配，先例 pinst-identity-settings 同编排）',
    '预置路由 members 序 = [anthropic-3, anthropic]（均 type none）：兜底 = 首个无条件端点 → 兜底条标签 = Anthropic-3 可断言；添加端点（none）插到首无条件端点之前 → 新端点行 data-index=0',
    '模型下拉选项断言的是快照模型的显示名（选项 label = model.name ?? id），采样 id → name 映射后断言',
    '快速创建面板默认展开（open ref true）：toggle 按 aria-expanded 判态，收起才点开；data-provider-id 在父行 div、testid 在 Button——后代选择器定位（D2 F-4）',
    '保存编排 routes 先、scoped 后；scopedRefs = 全量目标态整表覆写——内容与预置相同时 scopedModels 字段值不变（零自动写入的断言形态）',
  ]

  const snapshot = seedRouteState(dataDir, ev)
  const scopedBaseline = scopedOf(dataDir)

  // ── 首段：B（目录派生 + 撞名态在场） ──
  await assertDirectoryRows(protocol, ev)
  ev.assert('C: 首段 extras scopedModels 与预置相等（预置落地）', scopedEqual(scopedBaseline, SCOPED_PRESET), {
    channel: 'C',
    expected: JSON.stringify(SCOPED_PRESET),
    actual: JSON.stringify(scopedBaseline),
  })

  // ── 重启段：同数据目录起新进程（r2）——路由页 UI 断言 + 保存 + 解除 ──
  const r2 = await restartInstance(ctx)
  const { protocol: protocol2 } = r2
  ev.assert('C: 重启后 doctor GREEN', r2.doctor.ok, {
    channel: 'C',
    expected: 'GREEN',
    actual: (r2.doctor.checks ?? []).map((c) => `${c.name}:${c.status}`).join(' | '),
  })
  try {
    await assertDirectoryRows(protocol2, ev, '重启段')

    const { page, ui: ui2 } = await makeUIFor(r2.instance, ev, ctx.repo)
    const opened = await openModelRoutePage(ui2)
    ev.assert('A: 模型路由页打开（条件重试导航）', opened, {
      channel: 'A',
      expected: 'settings-nav-model-route + model-route-page 可见',
      actual: opened ? '可见' : '导航失败（3 次重试后）',
    })
    await ui2.screenshot('t4-route-page-initial')

    // ── A：收起 pill 两端点标签各带身份（K4 ⑤；members 序 = [anthropic-3, anthropic]） ──
    const pills = page.locator('[data-testid="route-card-pill"]')
    await pills.first().waitFor({ state: 'visible', timeout: 30_000 })
    const pillTexts = (await pills.allInnerTexts()).map((s) => s.replace(/\s+/g, ' ').trim())
    ev.assert('A: route-card-pill[0] 含「Anthropic-3」（唯一名编号派生，无 id 后缀）', pillTexts[0]?.includes('Anthropic-3'), {
      channel: 'A',
      expected: "contains 'Anthropic-3'",
      actual: JSON.stringify(pillTexts),
    })
    ev.assert('A: route-card-pill[1] 含「Anthropic (anthropic)」（同名消歧标签）', pillTexts[1]?.includes('Anthropic (anthropic)'), {
      channel: 'A',
      expected: "contains 'Anthropic (anthropic)'",
      actual: JSON.stringify(pillTexts),
    })

    // ── A：直连卡名（K4 ⑨ core 标签投影，唯一名无后缀） ──
    const directNames = (await page.locator('[data-testid="route-direct-name"]').allInnerTexts()).map((s) => s.replace(/\s+/g, ' ').trim())
    ev.assert('A: route-direct-name 含「Anthropic-2 /」（scopedModels 直连卡名带身份）',
      directNames.some((s) => s.includes('Anthropic-2 /')), {
        channel: 'A',
        expected: "some card contains 'Anthropic-2 /'",
        actual: JSON.stringify(directNames),
      })

    // ── A：展开路由卡 → 兜底条（K4 ⑥） ──
    await ui2.click('testid=route-card-toggle')
    const fallbackBar = page.locator('[data-testid="route-time-fallback-bar"]')
    await fallbackBar.waitFor({ state: 'visible', timeout: 15_000 })
    const fallbackText = (await fallbackBar.innerText()).replace(/\s+/g, ' ')
    ev.assert('A: route-time-fallback-bar 含「Anthropic-3」（兜底 = 首个无条件端点，标签带身份）', fallbackText.includes('Anthropic-3'), {
      channel: 'A',
      expected: "contains 'Anthropic-3'",
      actual: JSON.stringify(fallbackText).slice(0, 200),
    })

    // ── A：添加端点下拉选项同名消歧（K4 ③；候选 = 未占用的 anthropic-2 与 pinst-id-custom） ──
    const addOptions = await readSelectOptions(page, '[data-testid="add-endpoint-select"]', ev, 'add-endpoint-select options')
    ev.assert("A: add-endpoint-select 选项含「Anthropic-2」（实例编号派生名）", addOptions.includes('Anthropic-2'), {
      channel: 'A',
      expected: "contains 'Anthropic-2'",
      actual: JSON.stringify(addOptions).slice(0, 300),
    })
    ev.assert('A: add-endpoint-select 选项含「Anthropic (pinst-id-custom)」（同名 custom 消歧）', addOptions.includes('Anthropic (pinst-id-custom)'), {
      channel: 'A',
      expected: "contains 'Anthropic (pinst-id-custom)'",
      actual: JSON.stringify(addOptions).slice(0, 300),
    })

    // ── A：选 Anthropic-2 → add-endpoint-btn → 新端点行渠道触发器文本（K4 ② 触发器半边） ──
    await pickOptionExact(page, 'Anthropic-2')
    await ui2.click('testid=add-endpoint-btn')
    const newRowTrigger = page.locator('[data-testid="route-endpoint-row"][data-index="0"] [data-testid="endpoint-provider-select"]')
    await newRowTrigger.waitFor({ state: 'visible', timeout: 15_000 })
    const triggerText = (await newRowTrigger.innerText()).trim()
    ev.assert('A: 新端点行 endpoint-provider-select 触发器文本 = Anthropic-2（插入到首无条件端点之前 → data-index=0）', triggerText === 'Anthropic-2', {
      channel: 'A',
      expected: "'Anthropic-2'",
      actual: JSON.stringify(triggerText),
    })

    // ── A：该端点模型下拉选项 ⊇ anthropic 快照模型采样（F5：模型选项随渠道切换为实例模型集；
    //    选项 label = model.name ?? id——按快照 name 映射后断言） ──
    const sampleModels = [SNAPSHOT[0], SNAPSHOT[Math.floor(SNAPSHOT.length / 2)], SNAPSHOT[SNAPSHOT.length - 1]]
    const modelOptions = await readSelectOptions(
      page,
      '[data-testid="route-endpoint-row"][data-index="0"] [data-testid="endpoint-model-select"]',
      ev,
      'endpoint-model-select options',
    )
    for (const m of sampleModels) {
      const label = m.name ?? m.id
      ev.assert(`A: 新端点模型下拉含快照模型 ${m.id}（label = ${JSON.stringify(label)}——实例模型集在场）`, modelOptions.includes(label), {
        channel: 'A',
        expected: `contains ${JSON.stringify(label)}（snapshot ${m.id}）`,
        actual: JSON.stringify(modelOptions).slice(0, 300),
      })
    }
    await ui2.press('Escape')
    await ui2.screenshot('t4-route-endpoint-added')

    // ── 保存路由 → C：routes 段载荷按 id + scopedModels 零自动写入 ──
    await ui2.click('testid=unsaved-save')
    const savedRoute = await pollDisk(
      () => routesOf(dataDir).find((r) => r.id === ROUTE_ID),
      (r) => Array.isArray(r?.members) && r.members.length === 3,
      { timeoutMs: 20_000 },
    )
    const saveDone = await waitSaveDone(page, () => scopedOf(dataDir), (s) => scopedEqual(s, SCOPED_PRESET), ev, 'T4 路由保存')
    const members = savedRoute?.members ?? []
    ev.assert('C: 保存后 routes 段该路由 members 长度 = 3（新增端点落盘）', members.length === 3, {
      channel: 'C',
      expected: 'members length=3',
      actual: `length=${members.length} providers=${JSON.stringify(members.map((m) => m.providerId))}`,
    })
    ev.assert('C: 新增 member.providerId = "anthropic-2"（载荷按 id，非显示标签）', members.some((m) => m.providerId === `${BASE}-2`), {
      channel: 'C',
      expected: `some providerId='${BASE}-2'`,
      actual: JSON.stringify(members.map((m) => m.providerId)),
    })
    ev.assert("C: 任一 member.providerId 不含「（括号标签串不进载荷）", members.every((m) => !(m.providerId ?? '').includes('(')), {
      channel: 'C',
      expected: 'no providerId contains "("',
      actual: JSON.stringify(members.map((m) => m.providerId)),
    })
    ev.assert('C: 保存路由后 scopedModels 与预置逐项相等（零自动写入）', saveDone.onDisk !== null && scopedEqual(scopedOf(dataDir), SCOPED_PRESET), {
      channel: 'C',
      expected: JSON.stringify(SCOPED_PRESET),
      actual: JSON.stringify(scopedOf(dataDir)),
    })

    // ── A：快速创建分组行同名消歧（K4 ⑧；面板默认展开，aria-expanded 判态收起才点开） ──
    const quickToggle = page.locator('[data-testid="route-quick-create-toggle"]')
    const expandedAttr = await quickToggle.getAttribute('aria-expanded')
    if (expandedAttr !== 'true') await ui2.click('testid=route-quick-create-toggle')
    const firstRow = page.locator('[data-provider-id="anthropic"] [data-testid="route-quick-provider-row"]')
    await firstRow.waitFor({ state: 'visible', timeout: 15_000 })
    const firstRowText = (await firstRow.innerText()).replace(/\s+/g, ' ')
    ev.assert('A: 快速创建 [data-provider-id=anthropic] 行含「Anthropic (anthropic)」（同名消歧）', firstRowText.includes('Anthropic (anthropic)'), {
      channel: 'A',
      expected: "contains 'Anthropic (anthropic)'",
      actual: JSON.stringify(firstRowText).slice(0, 200),
    })
    const secondRow = page.locator(`[data-provider-id="${BASE}-2"] [data-testid="route-quick-provider-row"]`)
    const secondRowText = (await secondRow.innerText()).replace(/\s+/g, ' ')
    ev.assert(`A: 快速创建 [data-provider-id=${BASE}-2] 行含「Anthropic-2」（唯一名无后缀）`, secondRowText.includes('Anthropic-2') && !secondRowText.includes('(anthropic-2)'), {
      channel: 'A',
      expected: "contains 'Anthropic-2' without '(anthropic-2)'",
      actual: JSON.stringify(secondRowText).slice(0, 200),
    })
    await ui2.screenshot('t4-quick-create-rows')

    // ── 解除（G6 用户显式添加通道）：展开 anthropic-3 行 → 加直连 → 保存 → 恰新增 1 条 ──
    await page.locator(`[data-provider-id="${BASE}-3"] [data-testid="route-quick-provider-row"]`).first().click()
    const directBtn = page
      .locator(`[data-provider-id="${BASE}-3"] [data-testid="route-quick-model-row"]`)
      .first()
      .locator('[data-testid="route-quick-create-direct"]')
    await directBtn.waitFor({ state: 'visible', timeout: 15_000 })
    await directBtn.click()
    ev.step({ step: 'quick-create-direct', channel: 'A', exitCode: 0, stats: { providerId: `${BASE}-3`, modelId: FIRST_MODEL } })
    await ui2.click('testid=unsaved-save')
    const released = await waitSaveDone(page, () => scopedOf(dataDir), (s) => scopedEqual(s, SCOPED_AFTER_RELEASE), ev, 'T4 加直连保存')
    const scopedFinal = scopedOf(dataDir)
    ev.assert('C: 加直连保存后 scopedModels 恰新增 1 条 anthropic-3/<模型 id>、其余条目不变（用户显式添加生效）',
      released.onDisk !== null && scopedEqual(scopedFinal, SCOPED_AFTER_RELEASE), {
        channel: 'C',
        expected: JSON.stringify(SCOPED_AFTER_RELEASE),
        actual: JSON.stringify(scopedFinal),
      })

    // ── C：实例文件全程零改写（本 case 无实例写通道，浏览/路由保存不触实例文件） ──
    ev.assert('C: 实例文件字节与预置快照相等（读路径与路由保存零改写）', readRaw(instancesFilePath(dataDir)) === snapshot, {
      channel: 'C',
      expected: '与预置快照字节相同',
      actual: readRaw(instancesFilePath(dataDir)) === snapshot ? '相同' : '已变化',
    })
    await ui2.screenshot('t4-final-state')
  } finally {
    await r2.instance.dispose()
  }

  log('T4 完成：路由页全标签位身份可辨 + 保存载荷按 id + scopedModels 零自动写入 + 加直连解除生效断言全过')
  return { gotchas }
}
