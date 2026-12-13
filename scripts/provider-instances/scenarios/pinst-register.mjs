/**
 * T2 pinst-register —— 实例注册可见性 + 磁盘零污染（acceptance trunk T2；G2/G3/G8 真机面）。
 *
 * 装配：faux（零 token）。预置 = 运行中写盘进隔离数据目录（runtime 读路径每次读盘，
 * 写入即时对 RPC 生效；新 pi 进程工厂期经 instances-bridge 注册）：
 *   - provider-instances.json：anthropic（同 id 首实例）+ anthropic-2（后缀实例），哨兵 key
 *   - auth.json：anthropic base 条目（base 入 catalog 候选集；实例键不得出现——本 case 核心断言）
 *   - settings.json enabledModels：anthropic/* + anthropic-2/*（白名单模式下实例可见）
 *
 * 断言：B：model.list 含 anthropic-2 模型且后缀实例模型集 = anthropic 编译期定义集（G8 分型）；
 * A：设置页 provider 列表含实例行（provider-card + instance-badge）、模型弹层含实例组；
 * C：models.json 无实例条目、auth.json 无实例凭据条目（磁盘零污染 = 本方案核心断言）。
 */
import fs from 'node:fs'

import {
  authFilePath,
  addAuthEntry,
  addEnabledPatterns,
  getProviders,
  modelIdsByProvider,
  modelsFilePath,
  openSettingsProviderPage,
  pollModelList,
  providerRow,
  sameSet,
  seedInstancesFile,
} from '../lib/pinst-common.mjs'

import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
/** anthropic 编译期定义集（builtin-providers.json）：后缀实例行 = getBaseDefinitionModels 同一份，永不并入 overlay。 */
const ANTHROPIC_SNAPSHOT_MODELS = (() => {
  const data = require('../../../packages/runtime/src/generated/builtin-providers.json')
  return (data.providers ?? []).find((p) => p.id === 'anthropic')?.models?.map((m) => m.id) ?? []
})()

const BASE = 'anthropic'
const SUFFIX_ID = 'anthropic-2'
const KEY_BASE_INSTANCE = 'pinst-t2-key-base-instance'
const KEY_SUFFIX_INSTANCE = 'pinst-t2-key-suffix-instance'

export const meta = {
  id: 'pinst-register',
  priority: 'P0',
  title: 'T2 实例注册可见性 + 磁盘零污染（models.json/auth.json 无实例条目）',
  covers: ['settings.provider', 'model.list', 'model.live-sync'],
  requires: ['faux'],
  estimateSec: 150,
  faux: {
    responses: [{ text: 'pinst-t2-register-ok', stopReason: 'stop' }],
  },
  provable: [
    '预置实例（同 id + 后缀两形态）启动后 config.providers 含实例行（kind=instance, instanceOf, apiKeySet）',
    'model.list 条件轮询出现 anthropic-2 模型且模型集 = anthropic 编译期定义集（G8 后缀形态）',
    'C：models.json 无实例 provider 条目；auth.json 无实例凭据条目（磁盘零污染）',
    'A：设置页 provider 列表渲染实例行与实例徽标；模型弹层出现实例组',
  ],
  notProvable: ['实例凭据真实推理连通性（哨兵 key 不发真实请求，人工验收点）'],
}

/** 装配预置（隔离实例目录内写盘）：同 id + 后缀两实例 + base 候选 + 白名单。 */
function seedPreset({ ev, dataDir }) {
  seedInstancesFile(dataDir, [
    { id: BASE, instanceOf: BASE, apiKey: KEY_BASE_INSTANCE, name: 'Anthropic (pinst-t2 same-id)' },
    { id: SUFFIX_ID, instanceOf: BASE, apiKey: KEY_SUFFIX_INSTANCE },
  ])
  addAuthEntry(dataDir, BASE, 'pinst-t2-base-key') // base 入 catalog 候选集（auth.json keys ∪ models.json ∩ 快照）
  addEnabledPatterns(dataDir, [`${BASE}/*`, `${SUFFIX_ID}/*`])
  ev.step({ step: 'seed', channel: 'C', exitCode: 0, stats: { instances: 2, base: BASE } })
}

/** B：config.providers 实例行形状（kind / instanceOf / apiKeySet / 展示名 / 未损坏）。 */
async function assertProviderRows({ protocol, ev }) {
  const reply = await getProviders(protocol)
  const instanceRow = providerRow(reply, SUFFIX_ID)
  ev.assert('B: config.providers 含 anthropic-2 实例行', Boolean(instanceRow), {
    channel: 'B',
    expected: `id='${SUFFIX_ID}'`,
    actual: `ids=${(reply.providers ?? []).map((p) => p.id).join(',')}`,
  })
  ev.assert('B: 实例行 kind=instance 且 instanceOf=anthropic', instanceRow?.kind === 'instance' && instanceRow?.instanceOf === BASE, {
    channel: 'B',
    expected: `kind='instance' instanceOf='${BASE}'`,
    actual: `kind=${String(instanceRow?.kind)} instanceOf=${String(instanceRow?.instanceOf)}`,
  })
  ev.assert('B: 实例行 apiKeySet=true（哨兵 key 被识别）', instanceRow?.apiKeySet === true, {
    channel: 'B',
    expected: 'true',
    actual: String(instanceRow?.apiKeySet),
  })
  ev.assert('B: 实例行展示名含 -2 后缀（base 模板名派生）', typeof instanceRow?.name === 'string' && instanceRow.name.includes('-2'), {
    channel: 'B',
    expected: "name 含 '-2'",
    actual: String(instanceRow?.name),
  })
  ev.assert('B: instancesCorrupted=false', reply.instancesCorrupted === false, {
    channel: 'B',
    expected: 'false',
    actual: String(reply.instancesCorrupted),
  })
}

/** B：model.list 实例模型 + 后缀实例模型集 = 编译期定义集（G8）。 */
async function assertModelList({ protocol, ev }) {
  const ml = await pollModelList(protocol, (m) => {
    const by = modelIdsByProvider(m)
    return (by.get(SUFFIX_ID) ?? []).length > 0 && (by.get(BASE) ?? []).length > 0
  })
  const by = modelIdsByProvider(ml ?? { models: [] })
  const suffixModels = by.get(SUFFIX_ID) ?? []
  const baseModels = by.get(BASE) ?? []
  ev.assert('B: model.list 条件轮询出现 anthropic-2 模型', suffixModels.length > 0, {
    channel: 'B',
    expected: `providerId='${SUFFIX_ID}' 模型集非空（快照 ${ANTHROPIC_SNAPSHOT_MODELS.length} 条）`,
    actual: suffixModels.length > 0 ? `[${suffixModels.slice(0, 6).join(',')}${suffixModels.length > 6 ? '…' : ''}]` : '轮询 20s 未出现',
  })
  // G8 断言对齐 K2 两路力学（设计 D5 定稿）：同 id 实例在 pi 里结构继承 base 组合定义，
  // runtime 按 pi 可执行集取数（快照 ⊕ pi store overlay）；后缀实例在 pi 里没有同 id base
  // 定义可继承，桥注册时显式携带内置快照 → runtime 后缀分支取 getBaseDefinitionModels
  // （编译期定义集），永不并入任何 overlay。故 suffix 模型集 = 编译期快照集，且快照集
  // ⊆ base 同 id 实例行模型集。
  ev.assert('B: 实例模型集 = anthropic 编译期快照集（G8 后缀形态：定义集不并入 overlay）', sameSet(suffixModels, ANTHROPIC_SNAPSHOT_MODELS), {
    channel: 'B',
    expected: `suffix 集合 = 快照 ${ANTHROPIC_SNAPSHOT_MODELS.length} 条`,
    actual: `suffix=${suffixModels.length} snapshot=${ANTHROPIC_SNAPSHOT_MODELS.length} 相等=${sameSet(suffixModels, ANTHROPIC_SNAPSHOT_MODELS)}`,
  })
  const subsetOk = suffixModels.every((id) => baseModels.includes(id))
  ev.assert('B: 实例模型集 ⊆ anthropic 同 id 实例行模型集（快照 ⊆ 快照 ⊕ pi store overlay）', subsetOk, {
    channel: 'B',
    expected: 'suffix 每条模型都在 base 集内',
    actual: `suffix=${suffixModels.length} base=${baseModels.length} 子集=${subsetOk}`,
  })
}

/** C：磁盘零污染（models.json / auth.json 无实例条目）。 */
function assertDiskUnpolluted({ ev, dataDir }) {
  const modelsJson = JSON.parse(fs.readFileSync(modelsFilePath(dataDir), 'utf8'))
  const modelKeys = Object.keys(modelsJson.providers ?? {})
  ev.assert('C: models.json 无实例 provider 条目', !modelKeys.includes(BASE) && !modelKeys.includes(SUFFIX_ID), {
    channel: 'C',
    expected: `providers keys 无 ${BASE}/${SUFFIX_ID}`,
    actual: `keys=[${modelKeys.join(',')}]`,
  })
  const authJson = JSON.parse(fs.readFileSync(authFilePath(dataDir), 'utf8'))
  const authKeys = Object.keys(authJson)
  ev.assert('C: auth.json 无实例凭据条目（base 条目是预置面，不属实例）', !authKeys.includes(SUFFIX_ID), {
    channel: 'C',
    expected: `无 '${SUFFIX_ID}' 键`,
    actual: `keys=[${authKeys.join(',')}]`,
  })
}

/** A：设置页 provider 列表实例行（导航 + 实例徽标可见），返回 page 供弹层段续用。 */
async function assertSettingsInstanceRow(ctx, ev) {
  const { ui } = ctx
  const page = await ctx.instance.page()
  // 导航触发 config.refreshProviderCatalogs → broadcast（含新实例行）→ 列表渲染
  const opened = await openSettingsProviderPage(ui, 'testid=provider-list-header')
  ev.assert('A: 设置页 provider 页打开（条件重试导航）', opened, {
    channel: 'A',
    expected: 'settings-nav-provider + provider-list-header 可见',
    actual: opened ? '可见' : '导航失败（3 次重试后）',
  })
  const badge = page.locator(`[data-testid="provider-card"]`, { hasText: 'Anthropic-2' }).locator(`[data-testid="provider-instance-badge"]`)
  await badge.first().waitFor({ state: 'visible', timeout: 20_000 })
  ev.assert('A: 设置页 provider 列表渲染实例行 + 实例徽标', true, {
    channel: 'A',
    expected: 'provider-card(Anthropic-2) 内 provider-instance-badge 可见',
    actual: '可见',
  })
  await ui.screenshot('t2-provider-list-instance-row')
  return page
}

/** 打开模型选择器：聚合态走聚合钮，展开态按演员名文本点触发钮。 */
async function openModelPicker(page) {
  // 聚合态触发钮（composer-model-thinking-aggregate）；展开态（fit 未聚合）按模型名文本定位触发钮。
  const aggregateBtn = page.locator('[data-testid="composer-model-thinking-aggregate"]')
  try {
    await aggregateBtn.waitFor({ state: 'visible', timeout: 5_000 })
    await aggregateBtn.click()
  } catch {
    // 展开态触发钮文本 = currentName = model.name（seed 演员名 'Faux 1 (reasoning off)'），非裸 id
    await page.locator('[data-testid="composer-bar"] button', { hasText: 'Faux 1' }).first().click()
  }
}

/** A：模型弹层实例组（关设置 → 进会话 → 开模型选择器 → Anthropic-2 组可见）。 */
async function assertModelPickerGroup(ctx, ev, page) {
  const { ui } = ctx
  // 关设置弹层（RPC 建会话不切 UI 激活——agg-neighbor-surfaces 同款坑：侧栏点会话行进聊天视图）
  await ui.click('testid=settings-close-btn')
  await ui.expectGone('testid=settings-nav-provider', { timeoutMs: 20_000 })
  const rowSel = 'text=pinst-register'
  try {
    await ui.expectVisible(rowSel, { timeoutMs: 3_000 })
  } catch {
    await ui.click('text=默认项目') // 分组折叠时先展开
    await ui.expectVisible(rowSel, { timeoutMs: 5_000 })
  }
  await ui.click(rowSel)
  await ui.expectVisible('testid=composer-box', { timeoutMs: 20_000 })
  await openModelPicker(page)
  const pickerPanel = page.locator('[data-testid="model-picker-panel"]')
  await pickerPanel.waitFor({ state: 'visible', timeout: 15_000 })
  // 组标题文本 = provider 展示名（Anthropic-2，deriveInstanceDisplayName 派生），非裸 id
  const groupTitle = pickerPanel.getByText('Anthropic-2', { exact: true })
  await groupTitle.first().waitFor({ state: 'visible', timeout: 10_000 })
  ev.assert('A: 模型弹层含 anthropic-2 实例组', true, {
    channel: 'A',
    expected: `model-picker-panel 内 '${SUFFIX_ID}' 组标题可见`,
    actual: '可见',
  })
  await ui.screenshot('t2-model-picker-instance-group')
  await page.keyboard.press('Escape')
}

export async function run(ctx) {
  const { protocol, ev, log } = ctx
  const gotchas = [
    '预置发生在实例运行中：runtime 读路径每次读盘所以即时生效；pi 侧注册在新 pi 进程工厂期（新建 session）生效',
    'enabledModels 白名单是 faux 装配的副作用——不追加 pattern 时实例会被白名单整组过滤（deriveEnabled）',
  ]

  seedPreset(ctx)
  await assertProviderRows(ctx)
  await assertModelList(ctx)
  assertDiskUnpolluted(ctx)

  // ── session（faux 默认模型不塌陷） ─────────────────────────
  const created = await protocol.call('session.create', { cwd: ctx.repo, label: 'pinst-register' }, { timeoutMs: 120_000 })
  const state = await protocol.call('session.getState', { sessionId: created.session?.id }, { timeoutMs: 60_000 })
  ev.assert('B: session.create 成功（默认 faux/faux-1 未受实例注入影响）', state.modelId === 'faux/faux-1', {
    channel: 'B',
    expected: 'modelId=faux/faux-1',
    actual: `model=${state.modelId}`,
  })

  const page = await assertSettingsInstanceRow(ctx, ev)
  await assertModelPickerGroup(ctx, ev, page)

  log(`T2 完成：实例行 + 模型集跟随 + 磁盘零污染断言全过`)
  return { gotchas }
}
