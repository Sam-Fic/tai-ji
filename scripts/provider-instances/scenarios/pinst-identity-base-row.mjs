/**
 * T6 pinst-identity-base-row —— taijiExtra 内置渠道定义行常驻 / 首实例抑制 / 删除后现身
 *（枝 builtin-base-row；G7 = K8）。
 *
 * 对象 = opendesign：taiji 编译期快照的附加段成员（快照 name = "OpenDesign"，模型集非空），
 * pi 内置 catalog 里没有它。K8 后它的渠道定义行由 taiji 内建常驻——不等用户首实例来建立，
 * 与 pi 内置渠道等价（用户裁决 taiji:msg:86509469）。
 *
 * 场景（faux 全新装配，不预置任何实例文件）：
 *   段 1（常驻）：B config.getProviders 含 opendesign 行 kind=catalog、apiKeySet=false、
 *     enabled=false；model.list 无任何 opendesign/<model>（未配置门控——两条派生链
 *     都判 enabled !== false）；A 设置页引导卡计数只含已接入渠道（F1：定义行模板模型
 *     不计入）；C providers.json scopedModels 基线记账。
 *   段 2（抑制）：写 provider-instances.json（首实例 id=opendesign + 后缀 -2/-3，各自
 *     哨兵 key，name 全空 = 让 K2 派生生效）→ page.reload() 重装配 → B kind=catalog 的
 *     opendesign 行消失（既有同 id 守卫，零新守卫代码），三行 kind=instance。
 *   段 3（现身）：RPC config.providerInstances.delete 首实例 → B opendesign 行回归
 *     kind=catalog、apiKeySet=false、enabled=false；-2 行仍在且 instanceOf=opendesign、
 *     name=OpenDesign-2；A 设置页 -2 卡内徽章 = 「OpenDesign 实例」（模板名解析，不是
 *     小写 id 兜底），opendesign 行名 = OpenDesign 且无徽章；C scopedModels 三段全程
 *     前后相等（G6 交叉验证）。
 *
 * 编排注记：
 * - 段间不裸重启实例（picker-key 枝教训 2026-12-07）：faux 装配的 models.json 条目无
 *   baseUrl，裸重启段不带 faux env 时 pi 拒载该条目，r2 内 session.create 必挂。
 *   拒载锚点（pi 1.8.0 实装 = node_modules/@earendil-works/pi-coding-agent）：
 *   providers.faux 的 baseUrl 三级皆空（model 条目 / provider 条目 / 内置 catalog
 *   defaults，faux 非 builtin 故 defaults 恒空），dist/core/provider-composer.js:84-91
 *   modelFromJson 即 throw「"baseUrl" is required when defining custom models.」→
 *   dist/core/model-runtime.js:170 记 compositionErrors、:152 deleteProvider 整组拒载。
 *   pi 升级重验 = 重跑本场景脚本，行为漂移即红。段 2/3
 *   的 renderer 重装配一律 page.reload()（WS 重连 → sendInitialState 现读盘），同实例内
 *   faux 通道保持存活。
 * - 首实例删除走 RPC（非 UI）：删除链的 UI 分支是 catalog 型确认弹窗，本 case 判据是
 *   删除后的读侧三态，走 RPC 免掉弹窗编排噪音。
 * - 段 3 的徽章断言依赖「-2 的徽章 base 名解析」：底座 = tt 侧 instanceBaseNameOf
 *   （instanceOf → 列表内 base 行名优先）。base 行此刻在场（定义行现身），故解析到模板名
 *   OpenDesign —— 这正是 G7「徽章不随首实例生死抖动」的验收面。
 */
import { createRequire } from 'node:module'

import {
  addEnabledPatterns,
  extrasFilePath,
  getProviders,
  instancesFilePath,
  modelIdsByProvider,
  openSettingsProviderPage,
  providerRow,
  readJsonIfExists,
  readRaw,
  seedInstancesFile,
  waitForVisible,
} from '../lib/pinst-common.mjs'

const require = createRequire(import.meta.url)
/** opendesign 编译期快照：模板名（徽章/行名解析的期望值）+ 附加段标记 + 模型集。 */
const SNAPSHOT = (() => {
  const data = require('../../../packages/runtime/src/generated/builtin-providers.json')
  const provider = (data.providers ?? []).find((p) => p.id === 'opendesign')
  return {
    name: provider?.name,
    taijiExtra: provider?.taijiExtra === true,
    models: (provider?.models ?? []).map((m) => m.id),
  }
})()

const BASE = 'opendesign'
const SUFFIX_2 = `${BASE}-2`
const SUFFIX_3 = `${BASE}-3`
const KEYS = {
  [BASE]: 'pinst-t6-key-first',
  [SUFFIX_2]: 'pinst-t6-key-second',
  [SUFFIX_3]: 'pinst-t6-key-third',
}
const TEMPLATE_NAME = SNAPSHOT.name

export const meta = {
  id: 'pinst-identity-base-row',
  priority: 'P0',
  title:
    'T6 taijiExtra 内置渠道定义行：零实例常驻（catalog/未配置/禁用）；首实例在位被同 id 守卫抑制；删除首实例后定义行现身、兄弟实例徽章解析模板名、scopedModels 全程不变',
  covers: ['settings.provider', 'model.list'],
  requires: ['faux'],
  estimateSec: 300,
  faux: {
    responses: [{ text: 'pinst-t6-identity-base-row-ok', stopReason: 'stop' }],
  },
  provable: [
    `段 1：config.getProviders 含 ${BASE} 行 kind=catalog、apiKeySet=false、enabled=false（内建常驻，不依赖用户首实例）`,
    `段 1：model.list 无任何 ${BASE}/* 模型（未配置门控——模型不进选择器）`,
    `段 2：写入首实例 + 后缀实例后，kind=catalog 的 ${BASE} 行消失（既有同 id 守卫），三行 kind=instance`,
    `段 3：删除首实例后 ${BASE} 行回归 kind=catalog、apiKeySet=false、enabled=false`,
    `段 3：${SUFFIX_2} 行仍在且 instanceOf=${BASE}、name=${TEMPLATE_NAME}-2（兄弟实例与 base 关系不变）`,
    `段 3：设置页 [data-provider-id=${SUFFIX_2}] 内 provider-instance-badge 文本含「${TEMPLATE_NAME} 实例」（模板名解析，非小写 id 兜底）`,
    `段 3：设置页 [data-provider-id=${BASE}] 行名含 ${TEMPLATE_NAME} 且无 provider-instance-badge（首实例位已空，定义行本身不是实例）`,
    'A(段 1)：设置页引导卡计数只含已接入渠道（faux 模型数），定义行模板模型集不计入（enabled=false 不算已接入，F1 实机锚）',
    'C：providers.json scopedModels 三段全程前后相等（G6 交叉验证：定义行与实例增删都不写白名单）',
  ],
  notProvable: [
    '定义行「添加 key 后同一行变已配置启用」的 UI 形态（T1/T2 已覆盖同一行变实例行；本 case 只验定义行三态）',
  ],
}

/** extras providers.json 顶层 scopedModels 投影（文件不存在 = null）。 */
function scopedOf(dataDir) {
  const file = readJsonIfExists(extrasFilePath(dataDir))
  return Array.isArray(file?.scopedModels) ? file.scopedModels : null
}

function scopedEqual(before, after) {
  if (before === null || after === null) return before === null && after === null
  return JSON.stringify(before) === JSON.stringify(after)
}

function setMessage(reply, ev, step) {
  const rows = reply.providers ?? []
  ev.step({ step, channel: 'B', exitCode: 0, stats: { count: rows.length } })
  return rows
}

/**
 * 段 1 / 段 3 共用的定义行断言拆成两块：三态态（kind/apiKeySet/enabled）与模板投影（名 + 模型集）。
 * 原单函数两块合写圈复杂度超门禁（17>15），判据一字不变，只拆函数。
 * `label` 用于区分两个段位的断言文本（同一判据，两处执行）。
 */
function assertDefinitionRowState(reply, ev, label) {
  const row = providerRow(reply, BASE)
  ev.assert(
    `B(${label}): ${BASE} 行 kind=catalog、apiKeySet=false、enabled=false（定义行常驻未配置态）`,
    row?.kind === 'catalog' && row?.apiKeySet === false && row?.enabled === false,
    {
      channel: 'B',
      expected: `kind='catalog' apiKeySet=false enabled=false`,
      actual: `kind=${String(row?.kind)} apiKeySet=${String(row?.apiKeySet)} enabled=${String(row?.enabled)} status=${String(row?.status)}`,
    },
  )
}

function assertDefinitionRowTemplate(reply, ev, label) {
  const row = providerRow(reply, BASE)
  ev.assert(
    `B(${label}): ${BASE} 定义行携带快照模板名与模板模型集（行可预览，只是未配置不可选）`,
    row?.name === TEMPLATE_NAME && Array.isArray(row?.models) && row.models.length === SNAPSHOT.models.length,
    {
      channel: 'B',
      expected: `name='${TEMPLATE_NAME}' models=${SNAPSHOT.models.length}`,
      actual: `name=${JSON.stringify(row?.name)} models=${Array.isArray(row?.models) ? row.models.length : 'missing'}`,
    },
  )
}

function assertDefinitionRow(reply, ev, label) {
  assertDefinitionRowState(reply, ev, label)
  assertDefinitionRowTemplate(reply, ev, label)
  return providerRow(reply, BASE)
}

/** model.list 中某 provider 的模型集（判定每轮现查，无固定 sleep）。 */
async function modelIdsOf(protocol, providerId) {
  const ml = await protocol.call('model.list', {}, { timeoutMs: 60_000 })
  return { reply: ml, ids: modelIdsByProvider(ml).get(providerId) ?? [] }
}

/** 前置断言：快照确实含 opendesign 且标记为附加段 + 全新装配基线（case 成立条件）。 */
function assertPrelude(ev, dataDir) {
  ev.assert(
    `前置：快照含 ${BASE} 且 taijiExtra=true（定义行判据的成立条件）`,
    SNAPSHOT.taijiExtra && SNAPSHOT.models.length > 0,
    {
      channel: 'C',
      expected: `taijiExtra=true models>0`,
      actual: `name=${JSON.stringify(TEMPLATE_NAME)} taijiExtra=${SNAPSHOT.taijiExtra} models=${SNAPSHOT.models.length}`,
    },
  )
  // 全新装配：实例文件不在场（本 case 不预置）
  ev.assert('C: 基线 provider-instances.json 不在场（全新装配，本 case 不预置实例）', readRaw(instancesFilePath(dataDir)) === null, {
    channel: 'C',
    expected: '文件不存在',
    actual: readRaw(instancesFilePath(dataDir)) === null ? '不存在' : '存在',
  })
}

/** A(段 1)：引导卡计数不把定义行模板模型算「已接入」（F1 实机锚：faux 演员渠道是
 *  已接入渠道，引导卡渲染且计数 = faux 模型数；定义行 enabled=false 的 14 个模板
 *  模型不计入。组件单测同族判据在 ProviderPage.test 引导卡 F1 用例）。 */
async function assertGuideCardCounts(ctx) {
  const { protocol, ev, ui, instance } = ctx
  const fauxModelCount = (await modelIdsOf(protocol, 'faux')).ids.length
  const opened1 = await openSettingsProviderPage(ui, 'testid=provider-list-header')
  ev.assert('A(段 1): 设置页 provider 页打开（引导卡断言前置）', opened1, {
    channel: 'A',
    expected: 'settings-nav-provider + provider-list-header 可见',
    actual: opened1 ? '可见' : '导航失败（3 次重试后）',
  })
  const guideShown = await waitForVisible(ui, 'testid=provider-route-guide', { timeoutMs: 5_000 })
  const pageA1 = await instance.page()
  const guideText = guideShown
    ? (await pageA1.locator('[data-testid="provider-route-guide"]').innerText()).replace(/\s+/g, ' ')
    : ''
  ev.assert(
    `A(段 1): 引导卡计数只含已接入渠道（faux ${fauxModelCount} 个；定义行 ${SNAPSHOT.models.length} 个模板模型不算，F1）`,
    guideShown && guideText.includes(`${fauxModelCount} 个模型已接入`) && !guideText.includes(`${fauxModelCount + SNAPSHOT.models.length} 个模型已接入`),
    {
      channel: 'A',
      expected: `contains '${fauxModelCount} 个模型已接入' and not '${fauxModelCount + SNAPSHOT.models.length} 个模型已接入'`,
      actual: guideShown ? JSON.stringify(guideText).slice(0, 200) : '引导卡未渲染',
    },
  )
}

/** 段 1（常驻）：定义行在、模型不在；返回 scopedModels 基线（G6 三段记账的对照起点）。 */
async function seg1ResidentDefinition(ctx) {
  const { protocol, ev, dataDir } = ctx
  const reply1 = await getProviders(protocol)
  setMessage(reply1, ev, 'config.getProviders.seg1')
  assertDefinitionRow(reply1, ev, '段 1')

  const ml1 = await modelIdsOf(protocol, BASE)
  ev.step({ step: 'model.list.seg1', channel: 'B', exitCode: 0, stats: { count: ml1.ids.length } })
  ev.assert(
    `B(段 1): model.list 无任何 ${BASE}/* 模型（未配置门控：定义行不进模型选择器）`,
    ml1.ids.length === 0,
    {
      channel: 'B',
      expected: 'modelIds 为空',
      actual: `ids=[${ml1.ids.slice(0, 6).join(',')}${ml1.ids.length > 6 ? ',…' : ''}] count=${ml1.ids.length}`,
    },
  )

  await assertGuideCardCounts(ctx)
  return scopedOf(dataDir)
}

/** 段 2（抑制）：预置首实例 + 后缀实例 → page.reload() 重装配 → 定义行消失、三行 kind=instance。
 *  返回页面句柄（段 3 设置页断言复用同一页面，页内数据已由 reload 后的初始状态推送更新）。 */
async function seg2SuppressCatalog(ctx) {
  const { protocol, ev, dataDir, ui, instance } = ctx
  seedInstancesFile(
    dataDir,
    [BASE, SUFFIX_2, SUFFIX_3].map((id) => ({ id, instanceOf: BASE, apiKey: KEYS[id], name: '' })),
  )
  // enabledModels 白名单同步补 pattern（与 create RPC 的 ensureProviderInWhitelist 同形）：
  // faux 装配已写入非空白名单（faux/*），非空白名单下没有 pattern 的 provider 派生为禁用——
  // 不补 pattern 会让段 2/3 的 model.list 断言测到「白名单未包含」而不是本 case 的门控语义。
  addEnabledPatterns(dataDir, [BASE, SUFFIX_2, SUFFIX_3].map((id) => `${id}/*`))
  ev.step({ step: 'seed.instances', channel: 'C', exitCode: 0, stats: { ids: [BASE, SUFFIX_2, SUFFIX_3].join(',') } })

  const page = await instance.page()
  await page.reload()
  await ui.expectVisible('testid=sidebar-settings', { timeoutMs: 30_000 })

  const reply2 = await getProviders(protocol)
  const rows2 = setMessage(reply2, ev, 'config.getProviders.seg2')
  ev.assert(
    `B(段 2): kind=catalog 的 ${BASE} 行消失（首实例同 id 守卫抑制，零新守卫代码）`,
    rows2.every((p) => !(p.id === BASE && p.kind === 'catalog')),
    {
      channel: 'B',
      expected: `无 (id='${BASE}' && kind='catalog') 行`,
      actual: `rows=${rows2.filter((p) => p.id === BASE).map((p) => p.kind).join(',') || '缺'}`,
    },
  )
  for (const id of [BASE, SUFFIX_2, SUFFIX_3]) {
    const row = providerRow(reply2, id)
    ev.assert(`B(段 2): ${id} 行 kind=instance（实例接管同 id 定义行）`, row?.kind === 'instance' && row?.instanceOf === BASE, {
      channel: 'B',
      expected: `kind='instance' instanceOf='${BASE}'`,
      actual: `kind=${String(row?.kind)} instanceOf=${String(row?.instanceOf)} name=${JSON.stringify(row?.name)}`,
    })
  }
  // 首实例在位时 opendesign 是实例行 → 模型进 model.list（与段 1 的空集构成门控对照）。
  // 模型集 = 模板 ⊕ 远程元数据补丁（getBaseDefinitionModels 单点），故只断言非空且含快照模板
  // 首个模型 id——不锁全集条数，避免远程元数据缓存有无造成环境相关假红。
  const ml2 = await modelIdsOf(protocol, BASE)
  ev.assert(
    `B(段 2): 首实例在位 → model.list 出现 ${BASE}/* 模型（同 id 从定义行转为实例行，模型集可见）`,
    ml2.ids.length > 0 && ml2.ids.includes(SNAPSHOT.models[0]),
    {
      channel: 'B',
      expected: `含模板首个模型 ${SNAPSHOT.models[0]}`,
      actual: `count=${ml2.ids.length} ids=[${ml2.ids.slice(0, 5).join(',')}…]`,
    },
  )
  return page
}

/** 段 3（现身）B 通道：RPC 删首实例 → 定义行回归、兄弟实例不受影响。 */
async function seg3RevealChannelB(ctx) {
  const { protocol, ev } = ctx
  const del = await protocol.call('config.providerInstances.delete', { providerId: BASE }, { timeoutMs: 60_000 })
  ev.assert('B(段 3): 删除首实例的 reply = { providerId, deleted:true }', del?.providerId === BASE && del?.deleted === true, {
    channel: 'B',
    expected: `{ providerId:'${BASE}', deleted:true }`,
    actual: JSON.stringify(del),
  })

  const reply3 = await getProviders(protocol)
  setMessage(reply3, ev, 'config.getProviders.seg3')
  assertDefinitionRow(reply3, ev, '段 3')
  const suffixRow = providerRow(reply3, SUFFIX_2)
  ev.assert(
    `B(段 3): ${SUFFIX_2} 行仍在且 instanceOf=${BASE}、name=${TEMPLATE_NAME}-2（兄弟实例不受首实例删除影响）`,
    suffixRow?.kind === 'instance' && suffixRow?.instanceOf === BASE && suffixRow?.name === `${TEMPLATE_NAME}-2`,
    {
      channel: 'B',
      expected: `kind='instance' instanceOf='${BASE}' name='${TEMPLATE_NAME}-2'`,
      actual: `kind=${String(suffixRow?.kind)} instanceOf=${String(suffixRow?.instanceOf)} name=${JSON.stringify(suffixRow?.name)}`,
    },
  )
  ev.assert(
    `B(段 3): ${SUFFIX_3} 行仍在（删除只作用于目标 id）`,
    providerRow(reply3, SUFFIX_3)?.kind === 'instance',
    {
      channel: 'B',
      expected: "kind='instance'",
      actual: `kind=${String(providerRow(reply3, SUFFIX_3)?.kind)}`,
    },
  )
}

/** 段 3（现身）B 通道模型面：定义行回归未配置 → 模型集再次为空；后缀实例模型仍在。 */
async function assertModelsAfterFirstDelete(ctx) {
  const { protocol, ev } = ctx
  const ml3 = await modelIdsOf(protocol, BASE)
  const suffixModelIds = (await modelIdsOf(protocol, SUFFIX_2)).ids
  ev.assert(
    `B(段 3): 定义行回归未配置 → model.list 再次无 ${BASE}/* 模型（门控三态闭环）；后缀实例模型仍在`,
    ml3.ids.length === 0 && suffixModelIds.length > 0 && suffixModelIds.includes(SNAPSHOT.models[0]),
    {
      channel: 'B',
      expected: `${BASE} 空集 + ${SUFFIX_2} 非空且含模板模型`,
      actual: `${BASE}=${ml3.ids.length} ${SUFFIX_2}=${suffixModelIds.length}`,
    },
  )
}

/** 段 3（现身）A 通道：设置页三态呈现（页内数据已由 reload + 广播更新，导航到 provider 页读 DOM）——
 *  定义行按模板名呈现且无徽章；兄弟实例徽章解析模板名（G7）。 */
async function seg3SettingsUi(ctx, page) {
  const { ev, ui } = ctx
  const opened = await openSettingsProviderPage(ui, 'testid=provider-list-header')
  ev.assert('A: 设置页 provider 页打开（条件重试导航）', opened, {
    channel: 'A',
    expected: 'settings-nav-provider + provider-list-header 可见',
    actual: opened ? '可见' : '导航失败（3 次重试后）',
  })

  const cardSel = (id) => page.locator(`[data-testid="provider-card"][data-provider-id="${id}"]`)
  await cardSel(BASE).first().waitFor({ state: 'visible', timeout: 30_000 })

  const definitionText = (await cardSel(BASE).first().innerText()).replace(/\s+/g, ' ')
  ev.assert(
    `A(段 3): provider-card[data-provider-id=${BASE}] 行名含「${TEMPLATE_NAME}」（定义行按模板名呈现）`,
    definitionText.includes(TEMPLATE_NAME),
    {
      channel: 'A',
      expected: `contains '${TEMPLATE_NAME}'`,
      actual: JSON.stringify(definitionText).slice(0, 200),
    },
  )
  const definitionBadges = await cardSel(BASE).first().locator('[data-testid="provider-instance-badge"]').count()
  ev.assert(
    `A(段 3): 定义行无 provider-instance-badge（kind=catalog 不是实例行；徽章只表 instanceOf 关系）`,
    definitionBadges === 0,
    {
      channel: 'A',
      expected: 'badge count=0',
      actual: `count=${definitionBadges}`,
    },
  )

  const badge2 = cardSel(SUFFIX_2).first().locator('[data-testid="provider-instance-badge"]')
  await badge2.first().waitFor({ state: 'visible', timeout: 30_000 })
  const badgeText = (await badge2.first().innerText()).trim()
  ev.assert(
    `A(段 3): ${SUFFIX_2} 卡内徽章文本含「${TEMPLATE_NAME} 实例」（模板名解析，不是小写 id 兜底）`,
    badgeText.includes(`${TEMPLATE_NAME} 实例`) && !badgeText.includes(`${BASE} 实例`),
    {
      channel: 'A',
      expected: `contains '${TEMPLATE_NAME} 实例'`,
      actual: JSON.stringify(badgeText),
    },
  )
  await ctx.ui.screenshot('t6-identity-base-row')
}

/** C：scopedModels 三段全程前后相等（定义行/实例增删都不写白名单，G6 交叉验证）。 */
function assertScopedUnchanged(ev, dataDir, scopedBaseline) {
  const scopedFinal = scopedOf(dataDir)
  ev.assert(
    'C: providers.json scopedModels 三段全程前后相等（G6 交叉验证：零自动写入）',
    scopedEqual(scopedBaseline, scopedFinal),
    {
      channel: 'C',
      expected: `与基线相等（${scopedBaseline === null ? '文件不存在' : `${scopedBaseline.length} 条`}）`,
      actual: `前=${scopedBaseline === null ? 'absent' : JSON.stringify(scopedBaseline)} 后=${scopedFinal === null ? 'absent' : JSON.stringify(scopedFinal)}`,
    },
  )
}

export async function run(ctx) {
  const { ev, dataDir, log } = ctx
  const gotchas = [
    '段间重装配用 page.reload()（WS 重连 → sendInitialState 现读盘），不裸重启实例：faux 装配的 models.json 条目无 baseUrl，裸重启不带 faux env 时 pi 拒载，r2 内 session.create 必挂（picker-key 枝 2026-12-07 实测；拒载锚点 = pi 1.8.0 实装 node_modules/@earendil-works/pi-coding-agent dist/core/provider-composer.js:84-91 modelFromJson 对 baseUrl 三级皆空即 throw → dist/core/model-runtime.js:170 compositionErrors、:152 deleteProvider 整组拒载；pi 升级重验 = 重跑本场景，漂移即红）',
    '首实例删除走 RPC（删除链 UI 分支是 catalog 型确认弹窗，本 case 判据在读侧三态，免弹窗编排）',
    '附加段判据取快照 taijiExtra 标记（前置断言）：快照若不含该 provider，本 case 前提不成立（应改用快照内实际附加段 id）',
    'prelude 的 hasCredential / apiKeySet 判定看 auth.json ∪ models.json ∪ 实例三源：全新数据目录三源皆空 → false',
  ]

  await assertPrelude(ev, dataDir)

  // ══ 段 1（常驻）：定义行在、模型不在 ══
  const scopedBaseline = await seg1ResidentDefinition(ctx)

  // ══ 段 2（抑制）：预置首实例 + 后缀实例 → 重装配 → 定义行消失 ══
  const page = await seg2SuppressCatalog(ctx)

  // ══ 段 3（现身）：删除首实例 → 定义行回归 ══
  await seg3RevealChannelB(ctx)
  await assertModelsAfterFirstDelete(ctx)

  await seg3SettingsUi(ctx, page)
  assertScopedUnchanged(ev, dataDir, scopedBaseline)

  log('T6 完成：定义行常驻 / 首实例抑制 / 删除后现身 + 徽章模板名解析 + scopedModels 零写入断言全过')
  return { gotchas }
}
