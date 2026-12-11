/**
 * T3 pinst-identity-settings —— 设置页实例行身份可辨（枝 settings-identity；G3 / G6 浏览通道）。
 *
 * 场景：faux（零 token）装配后，运行中预置 provider-instances.json 三条 anthropic 存量实例
 * （id anthropic / anthropic-2 / anthropic-3，name 全部 = "Anthropic"——T2 同款存量形态，
 * 各自独立哨兵 key）+ models.json 手工 custom provider（id pinst-id-custom、name "Anthropic"
 * 撞名、不可达哨兵 baseUrl、api openai-completions、哨兵 key）+ settings.json enabledModels
 * 四个 id 的 pattern，并记实例文件字节快照与 scopedModels 基线。K3 标签原语 + K4① 行名消费
 * + K7 data-provider-id 的真机面：
 *   - B（首段）：config.getProviders 四行——实例三行 name 编号派生（Anthropic / Anthropic-2 /
 *     Anthropic-3，K2 兼容读），custom 行 name = 原始别名 Anthropic（custom 无派生）；
 *   - A（重启段 r2——预置发生在首段启动后，renderer providers 列表只在 WS 初始状态推送时
 *     装配，先例 pinst-collision / pinst-identity-legacy 同编排）：
 *     provider-card[data-provider-id=anthropic] 文本含「Anthropic (anthropic)」、
 *     [data-provider-id=pinst-id-custom] 含「Anthropic (pinst-id-custom)」（同名消歧）、
 *     [data-provider-id=anthropic-2] 含「Anthropic-2」且不含「(anthropic-2)」（唯一名无后缀）、
 *     [data-provider-id=anthropic-3] 含「Anthropic-3」；provider-instance-badge 计数 = 2
 *     （非首实例 anthropic-2/-3 各一；首实例行与 custom 行无徽章）；
 *     展开 custom 行（点击行名）→ provider-edit-name 输入框 value = "Anthropic"（原始别名，
 *     消歧标签不泄漏进表单）；
 *   - C：provider-instances.json 读取与浏览前后字节相等（读路径零改写）；providers.json
 *     scopedModels 浏览前后逐项相等（零自动写入）。
 */
import {
  addEnabledPatterns,
  extrasFilePath,
  getProviders,
  instancesFilePath,
  makeUIFor,
  modelsFilePath,
  openSettingsProviderPage,
  providerRow,
  readJsonIfExists,
  readRaw,
  restartInstance,
  seedInstancesFile,
  writeJson,
} from '../lib/pinst-common.mjs'

const BASE = 'anthropic'
const IDS = [BASE, `${BASE}-2`, `${BASE}-3`]
const KEYS = {
  [BASE]: 'pinst-t3-key-first',
  [`${BASE}-2`]: 'pinst-t3-key-second',
  [`${BASE}-3`]: 'pinst-t3-key-third',
}
const LEGACY_NAME = 'Anthropic'
const CUSTOM_ID = 'pinst-id-custom'
const CUSTOM_KEY = 'pinst-t3-custom-key'
const CUSTOM_MODEL = 'pinst-id-custom-model'
/** 不可达哨兵端点（.invalid TLD——标签消歧断言零真实网络请求）。 */
const CUSTOM_BASE_URL = 'https://pinst-t3-custom.invalid/v1'

export const meta = {
  id: 'pinst-identity-settings',
  priority: 'P0',
  title: 'T3 设置页同名消歧：首实例行「Anthropic (anthropic)」与同名 custom 行「Anthropic (pinst-id-custom)」可辨、唯一名无后缀、徽章计数 2、编辑体原始别名、文件与 scopedModels 零改写',
  covers: ['settings.provider'],
  requires: ['faux'],
  estimateSec: 300,
  faux: {
    responses: [{ text: 'pinst-t3-identity-settings-ok', stopReason: 'stop' }],
  },
  provable: [
    'B：config.getProviders 四行——anthropic/-2/-3 行 kind=instance 且 name = Anthropic / Anthropic-2 / Anthropic-3（K2 兼容读派生）；pinst-id-custom 行 kind=custom 且 name = Anthropic（custom 无派生，原始别名）',
    'A：provider-card[data-provider-id=anthropic] 文本含「Anthropic (anthropic)」（同名消歧）',
    'A：provider-card[data-provider-id=pinst-id-custom] 文本含「Anthropic (pinst-id-custom)」（同名消歧）',
    'A：provider-card[data-provider-id=anthropic-2] 文本含「Anthropic-2」且不含「(anthropic-2)」（唯一名无后缀）；[data-provider-id=anthropic-3] 含「Anthropic-3」',
    'A：provider-instance-badge 全页计数 = 2（非首实例各一；首实例行与 custom 行无徽章）',
    'A：展开 custom 行（点击行名）→ provider-edit-name 输入框 value = "Anthropic"（原始别名，标签不泄漏进表单）',
    'C：读取与设置页浏览后 provider-instances.json 字节与快照相等（读路径零改写）',
    'C：设置页浏览后 providers.json scopedModels 与基线逐项相等（零自动写入）',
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

/** 预置同名撞名态：三条存量实例 + models.json 手工 custom + 白名单 pattern；返回实例文件字节快照。 */
function seedSettingsState(dataDir, ev) {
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
        name: 'pinst t3 custom model',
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
  const snapshot = readRaw(instancesFilePath(dataDir))
  ev.step({ step: 'seed-settings', channel: 'C', exitCode: 0, stats: { ids: [...IDS, CUSTOM_ID].join(','), name: LEGACY_NAME } })
  return snapshot
}

/** B：目录四行形状（读路径每次现读盘，运行中预置即生效；首段与重启段共用）。 */
async function assertDirectoryRows(protocol, ev, label = '首段') {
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
    ev.assert(`B(${label}): ${id} 行 kind=instance 且 name=${name}（别名 = base 模板名视同缺省，编号派生）`,
      row?.kind === 'instance' && row?.name === name, {
        channel: 'B',
        expected: `kind='instance' name='${name}'`,
        actual: `kind=${String(row?.kind)} name=${JSON.stringify(row?.name)}`,
      })
  }
  const custom = providerRow(reply, CUSTOM_ID)
  ev.assert(`B(${label}): pinst-id-custom 行 kind=custom 且 name = Anthropic（custom 无派生，原始别名在场——撞名的另一侧）`,
    custom?.kind === 'custom' && custom?.name === LEGACY_NAME, {
      channel: 'B',
      expected: `kind='custom' name='${LEGACY_NAME}'`,
      actual: `kind=${String(custom?.kind)} name=${JSON.stringify(custom?.name)} baseUrl=${JSON.stringify(custom?.baseUrl)}`,
    })
}

/**
 * A：设置页标签断言（重启段执行——见文件头编排说明）+ C：浏览后零改写。
 * K7 data-provider-id 按 id 定位「这一行」：同名行无法按文本区分，属性定位是本 case 的前提。
 */
async function assertSettingsCards(r2, ctx, ev, dataDir, snapshot, scopedBaseline) {
  const { page, ui: ui2 } = await makeUIFor(r2.instance, ev, ctx.repo)
  const opened = await openSettingsProviderPage(ui2, 'testid=provider-list-header')
  ev.assert('A: 设置页 provider 页打开（条件重试导航）', opened, {
    channel: 'A',
    expected: 'settings-nav-provider + provider-list-header 可见',
    actual: opened ? '可见' : '导航失败（3 次重试后）',
  })

  const cardSel = (id) => page.locator(`[data-testid="provider-card"][data-provider-id="${id}"]`)
  const cardTextOf = async (id) => (await cardSel(id).first().innerText()).replace(/\s+/g, ' ')

  // ── 同名消歧：两行各带自己的 id 后缀 ──
  await cardSel(BASE).first().waitFor({ state: 'visible', timeout: 30_000 })
  const firstText = await cardTextOf(BASE)
  ev.assert('A: provider-card[data-provider-id=anthropic] 文本含「Anthropic (anthropic)」（同名消歧）',
    firstText.includes('Anthropic (anthropic)'), {
      channel: 'A',
      expected: "contains 'Anthropic (anthropic)'",
      actual: JSON.stringify(firstText).slice(0, 200),
    })
  const customText = await cardTextOf(CUSTOM_ID)
  ev.assert('A: provider-card[data-provider-id=pinst-id-custom] 文本含「Anthropic (pinst-id-custom)」（同名消歧）',
    customText.includes('Anthropic (pinst-id-custom)'), {
      channel: 'A',
      expected: "contains 'Anthropic (pinst-id-custom)'",
      actual: JSON.stringify(customText).slice(0, 200),
    })

  // ── 唯一名不加后缀 ──
  const secondText = await cardTextOf(`${BASE}-2`)
  ev.assert('A: provider-card[data-provider-id=anthropic-2] 文本含「Anthropic-2」且不含「(anthropic-2)」（唯一名无后缀）',
    secondText.includes('Anthropic-2') && !secondText.includes('(anthropic-2)'), {
      channel: 'A',
      expected: "contains 'Anthropic-2' without '(anthropic-2)'",
      actual: JSON.stringify(secondText).slice(0, 200),
    })
  const thirdText = await cardTextOf(`${BASE}-3`)
  ev.assert('A: provider-card[data-provider-id=anthropic-3] 文本含「Anthropic-3」（编号派生行名）',
    thirdText.includes('Anthropic-3'), {
      channel: 'A',
      expected: "contains 'Anthropic-3'",
      actual: JSON.stringify(thirdText).slice(0, 200),
    })

  // ── 徽章计数 = 2（anthropic-2/-3 各一；首实例行与 custom 行无徽章） ──
  const badgeCount = await page.locator('[data-testid="provider-instance-badge"]').count()
  ev.assert('A: provider-instance-badge 全页计数 = 2（非首实例各一；首实例行与 custom 行无徽章）', badgeCount === 2, {
    channel: 'A',
    expected: 'count=2',
    actual: `count=${badgeCount} firstCard=${(await cardSel(BASE).first().locator('[data-testid="provider-instance-badge"]').count())} customCard=${(await cardSel(CUSTOM_ID).first().locator('[data-testid="provider-instance-badge"]').count())}`,
  })

  // ── 原始别名不泄漏进表单：展开 custom 行（点击行名）→ provider-edit-name value ──
  await cardSel(CUSTOM_ID).first().locator('[role="button"]').first().click()
  const nameInput = page.locator('[data-testid="provider-edit-name"]')
  await nameInput.waitFor({ state: 'visible', timeout: 15_000 })
  const nameValue = await nameInput.inputValue()
  ev.assert('A: 展开 custom 行 → provider-edit-name 输入框 value = "Anthropic"（原始别名，消歧标签不进表单）',
    nameValue === LEGACY_NAME, {
      channel: 'A',
      expected: `value='${LEGACY_NAME}'`,
      actual: `value=${JSON.stringify(nameValue)}`,
    })
  await ui2.screenshot('t3-identity-settings-cards')

  // ── C：浏览零改写 ──
  ev.assert('C: 设置页浏览后实例文件字节与快照相等（读路径零改写）', readRaw(instancesFilePath(dataDir)) === snapshot, {
    channel: 'C',
    expected: '与预置快照字节相同',
    actual: readRaw(instancesFilePath(dataDir)) === snapshot ? '相同' : '已变化',
  })
  ev.assert('C: 设置页浏览后 providers.json scopedModels 与基线逐项相等（零自动写入）',
    scopedEqual(scopedBaseline, scopedOf(dataDir)), {
      channel: 'C',
      expected: `与基线相等（${scopedBaseline === null ? '文件不存在' : `${scopedBaseline.length} 条`}）`,
      actual: `前=${scopedBaseline === null ? 'absent' : JSON.stringify(scopedBaseline)} 后=${scopedOf(dataDir) === null ? 'absent' : JSON.stringify(scopedOf(dataDir))}`,
    })
}

export async function run(ctx) {
  const { protocol, ev, dataDir, log } = ctx
  const gotchas = [
    '预置发生在首段启动后：实例文件读路径每次现读盘（listSync 无缓存），首段 RPC 读即生效；renderer providers 列表只在 WS 初始状态装配，UI 断言放重启段（先例 pinst-collision / pinst-identity-legacy）',
    '重启段不带 faux env（restartInstance 不注入 TAIJI_EXTENSION_PATHS）——只做设置页浏览与断言，不发对话',
    '同名消歧断言按 data-provider-id 定位行（K7）：同名两行无法按文本区分，文本定位会撞行',
    'custom 行展开走 setProvider 编辑链（非实例 RPC）：名称框绑定原始 provider.name，与行名标签互不相干（K4 不消费位）',
  ]

  const snapshot = seedSettingsState(dataDir, ev)
  const scopedBaseline = scopedOf(dataDir)

  // ── 首段：B（目录派生 + custom 原始别名） + C（读路径零改写） ──
  await assertDirectoryRows(protocol, ev)
  ev.assert('C: 首段读取后实例文件字节与快照相等（读路径零改写）', readRaw(instancesFilePath(dataDir)) === snapshot, {
    channel: 'C',
    expected: '与预置快照字节相同',
    actual: readRaw(instancesFilePath(dataDir)) === snapshot ? '相同' : '已变化',
  })

  // ── 重启段：同数据目录起新进程（r2）——UI 断言 + 浏览零改写 ──
  const r2 = await restartInstance(ctx)
  const { protocol: protocol2 } = r2
  ev.assert('C: 重启后 doctor GREEN', r2.doctor.ok, {
    channel: 'C',
    expected: 'GREEN',
    actual: (r2.doctor.checks ?? []).map((c) => `${c.name}:${c.status}`).join(' | '),
  })
  try {
    await assertDirectoryRows(protocol2, ev, '重启段')
    ev.assert('C: 重启段读取后实例文件字节仍与快照相等（跨会话零改写）', readRaw(instancesFilePath(dataDir)) === snapshot, {
      channel: 'C',
      expected: '与预置快照字节相同',
      actual: readRaw(instancesFilePath(dataDir)) === snapshot ? '相同' : '已变化',
    })
    await assertSettingsCards(r2, ctx, ev, dataDir, snapshot, scopedBaseline)
  } finally {
    await r2.instance.dispose()
  }

  log('T3 完成：同名消歧标签 + 唯一名无后缀 + 徽章计数 2 + 编辑体原始别名 + 文件与 scopedModels 零改写断言全过')
  return { gotchas }
}
