/**
 * T2 pinst-identity-legacy —— 存量实例兼容读派生（trunk；G2 / G6 命令通道）。
 *
 * 场景：faux（零 token）装配后，运行中预置 provider-instances.json 三条 anthropic 实例
 * （id anthropic / anthropic-2 / anthropic-3，name 全部 = "Anthropic"——旧版 QuickSetup
 * 把模板名原样写成别名的 bug 产物形态，各自独立哨兵 key）+ settings.json enabledModels
 * 预置四个 id 的 pattern（anthropic/-2/-3/faux），并记实例文件字节快照。K2 读侧兼容读：
 *   - B：config.getProviders 三行 name = Anthropic / Anthropic-2 / Anthropic-3（别名 = 模板名
 *     视同缺省走编号派生，不是三行同名 Anthropic）；
 *   - A：设置页 Anthropic-2 / Anthropic-3 卡可见且各含实例徽章（r2 段——预置发生在首段启动后，
 *     renderer providers 列表只在 WS 初始状态推送时装配，重启是新进程读预置文件的可靠形态，
 *     先例 pinst-collision 同编排）；
 *   - C：读取与浏览后实例文件字节与快照相等（读路径零改写）；scopedModels 前后相等；
 *   - 重启段（restartInstance 同数据目录）：三行 name 仍派生（跨会话成立，读侧每次现读盘）；
 *   - 命令通道：RPC create { instanceOf: anthropic, apiKey 哨兵, name: "Anthropic" }（旧客户端
 *     携带别名的载荷形态）→ reply providerId = anthropic-4，getProviders 该行 name =
 *     Anthropic-4（落盘别名 = 模板名 → 兼容读派生），scopedModels 仍相等。
 */
import {
  addEnabledPatterns,
  extrasFilePath,
  getProviders,
  instancesFilePath,
  makeUIFor,
  openSettingsProviderPage,
  providerRow,
  readJsonIfExists,
  readRaw,
  restartInstance,
  seedInstancesFile,
} from '../lib/pinst-common.mjs'

const BASE = 'anthropic'
const IDS = [BASE, `${BASE}-2`, `${BASE}-3`]
const KEYS = {
  [BASE]: 'pinst-t2-key-first',
  [`${BASE}-2`]: 'pinst-t2-key-second',
  [`${BASE}-3`]: 'pinst-t2-key-third',
}
const LEGACY_NAME = 'Anthropic'
const CREATE_KEY = 'pinst-t2-key-fourth'

export const meta = {
  id: 'pinst-identity-legacy',
  priority: 'P0',
  title: 'T2 存量兼容读：三条 name=Anthropic 的实例展示 Anthropic/-2/-3，文件零改写，跨会话成立，RPC 旧载荷创建 anthropic-4',
  covers: ['settings.provider'],
  requires: ['faux'],
  estimateSec: 300,
  faux: {
    responses: [{ text: 'pinst-t2-identity-legacy-ok', stopReason: 'stop' }],
  },
  provable: [
    'B：config.getProviders 三行 kind=instance，name = Anthropic / Anthropic-2 / Anthropic-3（别名 = base 模板名视同缺省，编号派生）',
    'A：设置页 provider-card(hasText Anthropic-2) 与 (hasText Anthropic-3) 可见且各含 provider-instance-badge',
    'C：读取与浏览后 provider-instances.json 字节与快照相等（读路径零改写）；scopedModels 前后相等',
    'B：重启段（同数据目录）三行 name 仍派生（跨会话成立）',
    'B：命令通道 create { instanceOf, apiKey, name: "Anthropic" } → reply providerId=anthropic-4，该行 name=Anthropic-4（落盘别名原样保留）',
    'C：创建后实例文件恰 4 条，前三条与预置逐字段相等；scopedModels 仍与基线相等',
  ],
  notProvable: [],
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

/** 预置存量态：三条 name = "Anthropic" 的实例 + 白名单 pattern；返回实例文件字节快照。 */
function seedLegacyState(dataDir, ev) {
  seedInstancesFile(dataDir, IDS.map((id) => ({ id, instanceOf: BASE, apiKey: KEYS[id], name: LEGACY_NAME })))
  addEnabledPatterns(dataDir, [...IDS.map((id) => `${id}/*`), 'faux/*'])
  const snapshot = readRaw(instancesFilePath(dataDir))
  ev.step({ step: 'seed-legacy', channel: 'C', exitCode: 0, stats: { ids: IDS.join(','), name: LEGACY_NAME } })
  return snapshot
}

/** B：三行 kind=instance 且 name 编号派生（首段与重启段共用断言体）。 */
async function assertDerivedNames(protocol, ev, label) {
  const reply = await getProviders(protocol)
  const rows = reply.providers ?? []
  ev.step({ step: `config.getProviders(${label})`, channel: 'B', exitCode: 0, stats: { count: rows.length } })
  const expected = ['Anthropic', 'Anthropic-2', 'Anthropic-3']
  for (let i = 0; i < IDS.length; i++) {
    const row = providerRow(reply, IDS[i])
    ev.assert(`B(${label}): ${IDS[i]} 行 kind=instance 且 name=${expected[i]}（兼容读派生，非同名撞行）`,
      row?.kind === 'instance' && row?.name === expected[i], {
        channel: 'B',
        expected: `kind='instance' name='${expected[i]}'`,
        actual: `kind=${String(row?.kind)} name=${JSON.stringify(row?.name)}`,
      })
  }
  return reply
}

/** A：设置页两张后缀实例卡可见且各含徽章（在 r2 段执行——见文件头编排说明）。 */
async function assertSettingsCards(r2, ctx, ev) {
  const { page, ui: ui2 } = await makeUIFor(r2.instance, ev, ctx.repo)
  const opened = await openSettingsProviderPage(ui2, 'testid=provider-list-header')
  ev.assert('A: 设置页 provider 页打开（条件重试导航）', opened, {
    channel: 'A',
    expected: 'settings-nav-provider + provider-list-header 可见',
    actual: opened ? '可见' : '导航失败（3 次重试后）',
  })
  for (const id of [`${BASE}-2`, `${BASE}-3`]) {
    const display = id === `${BASE}-2` ? 'Anthropic-2' : 'Anthropic-3'
    const card = page.locator('[data-testid="provider-card"]', { hasText: display })
    await card.first().waitFor({ state: 'visible', timeout: 30_000 })
    ev.assert(`A: 设置页 provider-card(hasText ${id}) 恰 1 张且可见`, (await card.count()) === 1, {
      channel: 'A',
      expected: 'count=1',
      actual: `count=${await card.count()}`,
    })
    const badge = card.first().locator('[data-testid="provider-instance-badge"]')
    await badge.first().waitFor({ state: 'visible', timeout: 30_000 })
    ev.assert(`A: ${id} 卡内 provider-instance-badge 可见（关系徽章保留）`, (await badge.count()) === 1, {
      channel: 'A',
      expected: 'badge count=1 且可见',
      actual: `count=${await badge.count()} text=${JSON.stringify((await badge.first().innerText()).trim())}`,
    })
  }
  await ui2.screenshot('t2-identity-legacy-cards')
}

/** 命令通道 create RPC：旧客户端载荷（携带 name 别名）直调，断言 reply 并返回。 */
async function createViaLegacyPayload(protocol, ev) {
  const created = await protocol.call(
    'config.providerInstances.create',
    { instanceOf: BASE, apiKey: CREATE_KEY, name: LEGACY_NAME },
    { timeoutMs: 60_000 },
  )
  ev.step({ step: 'create.rpc-legacy-payload', channel: 'B', exitCode: 0, stats: { providerId: created.providerId } })
  ev.assert('B(命令通道): reply providerId = anthropic-4（三源占用判定强制递增）', created.providerId === `${BASE}-4`, {
    channel: 'B',
    expected: `providerId='${BASE}-4'`,
    actual: String(created.providerId),
  })
  return created
}

/** B(命令通道)：anthropic-4 行 name 兼容读派生展示。 */
function assertRow4Derived(reply, ev) {
  const row4 = providerRow(reply, `${BASE}-4`)
  ev.assert('B(命令通道): anthropic-4 行 name = Anthropic-4（落盘别名 = 模板名 → 兼容读派生展示）',
    row4?.kind === 'instance' && row4?.name === 'Anthropic-4', {
      channel: 'B',
      expected: "kind='instance' name='Anthropic-4'",
      actual: `kind=${String(row4?.kind)} name=${JSON.stringify(row4?.name)}`,
    })
}

/** B(命令通道)：前三条 name 仍派生（别名读不影响新行判定）。 */
function assertPriorNamesStable(reply, ev) {
  ev.assert('B(命令通道): 前三条 name 仍派生（别名读不影响新行判定）',
    providerRow(reply, BASE)?.name === 'Anthropic'
      && providerRow(reply, `${BASE}-2`)?.name === 'Anthropic-2'
      && providerRow(reply, `${BASE}-3`)?.name === 'Anthropic-3', {
      channel: 'B',
      expected: "Anthropic / Anthropic-2 / Anthropic-3",
      actual: `${JSON.stringify(providerRow(reply, BASE)?.name)} / ${JSON.stringify(providerRow(reply, `${BASE}-2`)?.name)} / ${JSON.stringify(providerRow(reply, `${BASE}-3`)?.name)}`,
    })
}

/** C(命令通道)：实例文件恰 4 条，前三条与预置逐字段相等（读路径之外的唯一写 = 本次 create）；返回落盘全量。 */
function assertStoredAfterCreate(dataDir, ev, seededEntries) {
  const stored = readJsonIfExists(instancesFilePath(dataDir))?.instances ?? []
  const proj = (i) => JSON.stringify({ id: i?.id, instanceOf: i?.instanceOf, apiKey: i?.apiKey, name: i?.name })
  const prefixMatches = IDS.every((id, idx) => proj(stored[idx]) === proj(seededEntries[idx]))
  ev.assert('C(命令通道): 实例文件恰 4 条，前三条与预置逐字段相等（读路径之外的唯一写 = 本次 create）',
    stored.length === 4 && prefixMatches, {
      channel: 'C',
      expected: `4 条；前三条 = 预置（含 name='${LEGACY_NAME}' 原样）`,
      actual: `length=${stored.length} match=${prefixMatches}`,
    })
  return stored
}

/** C(命令通道)：anthropic-4 落盘条目 = RPC 携带载荷原样（别名保留，K2 在读侧接管）。 */
function assertCreatedEntry(stored, ev) {
  const e4 = stored.find((i) => i.id === `${BASE}-4`)
  ev.assert("C(命令通道): anthropic-4 落盘条目 name = 'Anthropic'（RPC 携带的别名原样保留——K2 在读侧接管）",
    e4?.instanceOf === BASE && e4?.apiKey === CREATE_KEY && e4?.name === LEGACY_NAME, {
      channel: 'C',
      expected: `instanceOf='${BASE}' apiKey='${CREATE_KEY}' name='${LEGACY_NAME}'`,
      actual: `instanceOf=${String(e4?.instanceOf)} apiKey=${String(e4?.apiKey)} name=${JSON.stringify(e4?.name)}`,
    })
}

/** C(命令通道)：scopedModels 与基线相等（实例创建链不触 providers.json，G6）。 */
function assertScopedUnchanged(dataDir, ev, scopedBefore) {
  const scopedAfter = scopedOf(dataDir)
  ev.assert('C(命令通道): scopedModels 与基线相等（实例创建链不触 providers.json，G6）',
    scopedEqual(scopedBefore, scopedAfter), {
      channel: 'C',
      expected: `与基线相等（${scopedBefore === null ? '文件不存在' : `${scopedBefore.length} 条`}）`,
      actual: `前=${scopedBefore === null ? 'absent' : JSON.stringify(scopedBefore)} 后=${scopedAfter === null ? 'absent' : JSON.stringify(scopedAfter)}`,
    })
}

/** 命令通道：旧客户端载荷（携带 name 别名）直调 create RPC，断言派生 / 落盘 / scoped 全链。 */
async function assertCommandChannel(protocol, ev, dataDir, scopedBefore, seededEntries) {
  await createViaLegacyPayload(protocol, ev)
  const reply = await getProviders(protocol)
  assertRow4Derived(reply, ev)
  assertPriorNamesStable(reply, ev)
  const stored = assertStoredAfterCreate(dataDir, ev, seededEntries)
  assertCreatedEntry(stored, ev)
  assertScopedUnchanged(dataDir, ev, scopedBefore)
}

export async function run(ctx) {
  const { protocol, ev, dataDir, log } = ctx
  const gotchas = [
    '预置发生在首段启动后：实例文件读路径每次现读盘（listSync 无缓存），首段 RPC 读即生效；renderer providers 列表只在 WS 初始状态装配，UI 断言放重启段（先例 pinst-collision）',
    '重启段不带 faux env（restartInstance 不注入 TAIJI_EXTENSION_PATHS）——只做 RPC 与设置页浏览，不发对话',
    '命令通道的 create 携带 name 别名 = 旧客户端载荷形态；别名 = 模板名落盘原样保留，展示名由 K2 兼容读派生（Anthropic-4）',
  ]

  const snapshot = seedLegacyState(dataDir, ev)
  const seededEntries = (readJsonIfExists(instancesFilePath(dataDir))?.instances ?? [])
  const scopedBaseline = scopedOf(dataDir)

  // ── 首段：B（兼容读派生）+ C（读路径零改写） ──
  await assertDerivedNames(protocol, ev, '首段')
  ev.assert('C: 首段读取后实例文件字节与快照相等（读路径零改写）', readRaw(instancesFilePath(dataDir)) === snapshot, {
    channel: 'C',
    expected: '与预置快照字节相同',
    actual: readRaw(instancesFilePath(dataDir)) === snapshot ? '相同' : '已变化',
  })

  // ── 重启段：同数据目录起新进程（r2） ──
  const r2 = await restartInstance(ctx)
  const { protocol: protocol2 } = r2
  ev.assert('C: 重启后 doctor GREEN', r2.doctor.ok, {
    channel: 'C',
    expected: 'GREEN',
    actual: (r2.doctor.checks ?? []).map((c) => `${c.name}:${c.status}`).join(' | '),
  })
  try {
    await assertDerivedNames(protocol2, ev, '重启段')
    ev.assert('C: 重启段读取后实例文件字节仍与快照相等（跨会话零改写）', readRaw(instancesFilePath(dataDir)) === snapshot, {
      channel: 'C',
      expected: '与预置快照字节相同',
      actual: readRaw(instancesFilePath(dataDir)) === snapshot ? '相同' : '已变化',
    })
    await assertSettingsCards(r2, ctx, ev)
    ev.assert('C: 设置页浏览后实例文件字节仍与快照相等（浏览零改写）', readRaw(instancesFilePath(dataDir)) === snapshot, {
      channel: 'C',
      expected: '与预置快照字节相同',
      actual: readRaw(instancesFilePath(dataDir)) === snapshot ? '相同' : '已变化',
    })
    ev.assert('C: 设置页浏览后 scopedModels 与基线相等', scopedEqual(scopedBaseline, scopedOf(dataDir)), {
      channel: 'C',
      expected: `与基线相等（${scopedBaseline === null ? '文件不存在' : `${scopedBaseline.length} 条`}）`,
      actual: scopedOf(dataDir) === null ? 'absent' : JSON.stringify(scopedOf(dataDir)),
    })
    // ── 命令通道：旧客户端载荷（携带 name 别名）直调 create RPC ──
    await assertCommandChannel(protocol2, ev, dataDir, scopedBaseline, seededEntries)
  } finally {
    await r2.instance.dispose()
  }

  log('T2 完成：存量兼容读派生 + 文件零改写 + 跨会话成立 + 命令通道派生断言全过')
  return { gotchas }
}
