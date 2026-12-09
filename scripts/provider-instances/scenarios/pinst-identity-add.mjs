/**
 * T1 pinst-identity-add —— 新建实例展示名编号派生（trunk；G1 / G3 / G6 自动路径）。
 *
 * 场景：faux（零 token）装配后，设置页 UI 驱动 QuickSetup 对 anthropic 连续添加两次
 * （provider-template-picker → add-menu-builtin → provider-template-anthropic →
 * auth-option-plaintext（anthropic 默认 env，须显式点明文）→ credential-apikey-input
 * 填哨兵 key → provider-quick-setup-save，重复一次）。K1 写侧修复生效形态：
 *   - 第 1 次 → id 沿用 base id 'anthropic'，展示名 = base 模板名 'Anthropic'（首实例无后缀）；
 *   - 第 2 次 → id = 'anthropic-2'，展示名 = 'Anthropic-2'（编号派生，不是两行同名）。
 * 断言面（acceptance T1）：
 *   - B：config.getProviders 两行 kind=instance，name = Anthropic / Anthropic-2；
 *   - C：provider-instances.json 恰 2 条且两条均无 name 键（基线 = 文件首启不存在——
 *     UI 创建不再把模板名写成别名，编号派生由缺省触发）；
 *   - A：设置页 provider-card(hasText Anthropic-2) 恰 1 张且内含 provider-instance-badge；
 *   - C：providers.json 顶层 scopedModels 两次添加前后逐项相等（零自动写入，G6）。
 */
import {
  extrasFilePath,
  getProviders,
  instancesFilePath,
  modelIdsByProvider,
  openSettingsProviderPage,
  pollModelList,
  providerRow,
  readJsonIfExists,
  readRaw,
} from '../lib/pinst-common.mjs'

const BASE = 'anthropic'
const SUFFIX_ID = `${BASE}-2`
const KEY_1 = 'pinst-t1-key-first'
const KEY_2 = 'pinst-t1-key-second'

export const meta = {
  id: 'pinst-identity-add',
  priority: 'P0',
  title: 'T1 新建实例编号派生：UI 连续添加两次 → name = Anthropic / Anthropic-2，实例文件无 name 键，scopedModels 零写入',
  covers: ['settings.provider', 'model.list'],
  requires: ['faux'],
  estimateSec: 180,
  faux: {
    responses: [{ text: 'pinst-t1-identity-add-ok', stopReason: 'stop' }],
  },
  provable: [
    'B：config.getProviders 含 anthropic 与 anthropic-2 两行 kind=instance，name 分别 = Anthropic / Anthropic-2（编号派生生效，不是两行同名）',
    'C：provider-instances.json 恰 2 条且两条均无 name 键（基线 = 文件首启不存在；凭据哨兵独立）',
    'A：设置页 provider-card(hasText Anthropic-2) 恰 1 张、可见且内含 provider-instance-badge',
    'C：providers.json 顶层 scopedModels 两次添加前后逐项相等（零自动写入）',
    'B：model.list 条件轮询出现 anthropic-2 模型（创建流端到端可见）',
  ],
  notProvable: [],
}

/** extras providers.json 顶层 scopedModels 投影（文件不存在 = null，与在场空数组区分）。 */
function scopedOf(dataDir) {
  const file = readJsonIfExists(extrasFilePath(dataDir))
  return Array.isArray(file?.scopedModels) ? file.scopedModels : null
}

/** scopedModels 前后相等：双侧都不在场，或都在场且逐项相等（G6 断言口径）。 */
function scopedEqual(before, after) {
  if (before === null || after === null) return before === null && after === null
  return JSON.stringify(before) === JSON.stringify(after)
}

/** UI 驱动一次 QuickSetup 添加（明文形态；保存成功 = QuickSetup 弹层关闭）。 */
async function addViaQuickSetup(ui, ev, tag, apiKey) {
  await ui.click('testid=provider-template-picker')
  await ui.click('testid=add-menu-builtin')
  await ui.click(`testid=provider-template-${BASE}`)
  await ui.expectVisible('testid=provider-quick-setup', { timeoutMs: 30_000 })
  // anthropic 默认认证方式是 env（envVars 非空时推荐 env）——明文形态必须显式点选
  await ui.click('testid=auth-option-plaintext')
  await ui.fill('testid=credential-apikey-input', apiKey)
  await ui.click('testid=provider-quick-setup-save')
  // 弹层只在保存成功后关闭（失败保留弹窗可重试）——关闭即创建 RPC 成功的 UI 侧证据
  await ui.expectGone('testid=provider-quick-setup', { timeoutMs: 30_000 })
  ev.step({ step: `quick-setup.${tag}`, channel: 'A', exitCode: 0, stats: { base: BASE, apiKey } })
}

/** 基线断言：设置页可达 + 实例文件不在场；返回 scopedModels 基线（零自动写入的对照面）。 */
async function assertBaseline(ctx, dataDir) {
  const { ev, ui } = ctx
  const opened = await openSettingsProviderPage(ui, 'testid=provider-list-header')
  ev.assert('A: 设置页 provider 页打开（条件重试导航）', opened, {
    channel: 'A',
    expected: 'settings-nav-provider + provider-list-header 可见',
    actual: opened ? '可见' : '导航失败（3 次重试后）',
  })
  const instancesFile = instancesFilePath(dataDir)
  ev.assert('C: 基线 provider-instances.json 不在场（空态不物化）', !readRaw(instancesFile), {
    channel: 'C',
    expected: '文件不存在',
    actual: readRaw(instancesFile) === null ? '不存在' : '存在',
  })
  return scopedOf(dataDir)
}

/** B：目录两行 kind=instance，name 编号派生（首实例 = base 模板名，第二实例 = -2 后缀）。 */
async function assertDerivedRows(protocol, ev) {
  const reply = await getProviders(protocol)
  const row1 = providerRow(reply, BASE)
  const row2 = providerRow(reply, SUFFIX_ID)
  ev.step({ step: 'config.getProviders', channel: 'B', exitCode: 0, stats: { count: (reply.providers ?? []).length } })
  ev.assert('B: anthropic 行 kind=instance 且 name=Anthropic（首实例派生 = base 模板名，无后缀）',
    row1?.kind === 'instance' && row1?.name === 'Anthropic', {
      channel: 'B',
      expected: `kind='instance' name='Anthropic'`,
      actual: `kind=${String(row1?.kind)} name=${JSON.stringify(row1?.name)}`,
    })
  ev.assert('B: anthropic-2 行 kind=instance 且 name=Anthropic-2（编号派生生效，不是同名第二行）',
    row2?.kind === 'instance' && row2?.name === 'Anthropic-2', {
      channel: 'B',
      expected: `kind='instance' name='Anthropic-2'`,
      actual: `kind=${String(row2?.kind)} name=${JSON.stringify(row2?.name)}`,
    })
}

/** C：两条均无 name 键（UI 创建不转发别名——缺省触发 runtime 编号派生）。 */
function assertNoNameKeys(e1, e2, ev) {
  ev.assert('C: 两条均无 name 键（UI 创建不转发别名——缺省触发 runtime 编号派生）',
    Boolean(e1) && Boolean(e2) && !('name' in e1) && !('name' in e2), {
      channel: 'C',
      expected: "两实例条目均无 name 键",
      actual: `hasName(${BASE})=${e1 ? String('name' in e1) : 'missing'} hasName(${SUFFIX_ID})=${e2 ? String('name' in e2) : 'missing'}`,
    })
}

/** C：凭据哨兵各自独立落盘（两条实例互不串 key）。 */
function assertCredentialSentinels(e1, e2, ev) {
  ev.assert('C: 凭据哨兵各自独立落盘', e1?.apiKey === KEY_1 && e2?.apiKey === KEY_2 && KEY_1 !== KEY_2, {
    channel: 'C',
    expected: `apiKey '${KEY_1}' / '${KEY_2}'`,
    actual: `k1=${String(e1?.apiKey)} k2=${String(e2?.apiKey)}`,
  })
}

/** C：scopedModels 两次添加前后逐项相等（创建流不触 providers.json，G6）。 */
function assertScopedUnchanged(ev, dataDir, scopedBefore) {
  const scopedAfter = scopedOf(dataDir)
  ev.assert('C: providers.json scopedModels 两次添加前后逐项相等（零自动写入，G6）',
    scopedEqual(scopedBefore, scopedAfter), {
      channel: 'C',
      expected: `前后相等（基线 ${scopedBefore === null ? '文件不存在' : `${scopedBefore.length} 条`}）`,
      actual: `前=${scopedBefore === null ? 'absent' : JSON.stringify(scopedBefore)} 后=${scopedAfter === null ? 'absent' : JSON.stringify(scopedAfter)}`,
    })
}

/** B：创建流端到端可见（anthropic-2 模型进 model.list）。 */
async function assertModelVisible(protocol, ev) {
  const ml = await pollModelList(protocol, (m) => (modelIdsByProvider(m).get(SUFFIX_ID) ?? []).length > 0)
  ev.assert('B: model.list 条件轮询出现 anthropic-2 模型（创建即端到端可见）', Boolean(ml), {
    channel: 'B',
    expected: 'anthropic-2 模型集非空',
    actual: ml ? `count=${(modelIdsByProvider(ml).get(SUFFIX_ID) ?? []).length}` : '轮询 20s 未出现',
  })
}

/** A：设置页 Anthropic-2 卡恰 1 张且含实例徽章（关系徽章保留）。 */
async function assertSettingsCard(page, ev) {
  const card2 = page.locator('[data-testid="provider-card"]', { hasText: 'Anthropic-2' })
  await card2.first().waitFor({ state: 'visible', timeout: 30_000 })
  ev.assert('A: 设置页 provider-card(hasText Anthropic-2) 计数 = 1（无第二张同名卡）', (await card2.count()) === 1, {
    channel: 'A',
    expected: 'count=1',
    actual: `count=${await card2.count()}`,
  })
  const badge2 = card2.first().locator('[data-testid="provider-instance-badge"]')
  await badge2.first().waitFor({ state: 'visible', timeout: 30_000 })
  ev.assert('A: Anthropic-2 卡内 provider-instance-badge 可见（关系徽章保留）', (await badge2.count()) === 1, {
    channel: 'A',
    expected: 'badge count=1 且可见',
    actual: `count=${await badge2.count()} text=${JSON.stringify((await badge2.first().innerText()).trim())}`,
  })
}

export async function run(ctx) {
  const { protocol, ev, dataDir, log, ui } = ctx
  const page = await ctx.instance.page()
  const gotchas = [
    'anthropic 快照 authMode=both 且 envVars 非空 → QuickSetup 默认 env；实例凭据承载形态须显式切明文（auth-option-plaintext）',
    'provider-instances.json 首启不落盘（读路径不物化文件）——基线断言 = 文件不存在，创建后才恰 2 条',
  ]

  // ── 基线：实例文件不存在 + scopedModels 记账（零自动写入的对照面） ──
  const scopedBefore = await assertBaseline(ctx, dataDir)

  // ── UI 驱动连续添加两次 ──
  await addViaQuickSetup(ui, ev, 'first', KEY_1)
  await addViaQuickSetup(ui, ev, 'second', KEY_2)

  // ── B：目录两行 kind=instance，name 编号派生 ──
  await assertDerivedRows(protocol, ev)

  // ── C：实例文件恰 2 条、无 name 键、凭据独立 ──
  const stored = readJsonIfExists(instancesFilePath(dataDir))?.instances ?? []
  ev.assert('C: provider-instances.json 恰 2 条', stored.length === 2, {
    channel: 'C',
    expected: 'instances.length=2',
    actual: `length=${stored.length} ids=[${stored.map((i) => i.id).join(',')}]`,
  })
  const e1 = stored.find((i) => i.id === BASE)
  const e2 = stored.find((i) => i.id === SUFFIX_ID)
  assertNoNameKeys(e1, e2, ev)
  assertCredentialSentinels(e1, e2, ev)

  // ── C：scopedModels 零自动写入（创建流不触 providers.json） ──
  assertScopedUnchanged(ev, dataDir, scopedBefore)

  // ── B：创建流端到端可见（anthropic-2 模型进 model.list） ──
  await assertModelVisible(protocol, ev)

  // ── A：设置页 Anthropic-2 卡恰 1 张且含实例徽章 ──
  await assertSettingsCard(page, ev)
  await ui.screenshot('t1-identity-add-anthropic-2')

  log('T1 完成：编号派生 + 无 name 键落盘 + scopedModels 零写入断言全过')
  return { gotchas }
}
