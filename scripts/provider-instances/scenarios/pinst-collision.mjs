/**
 * B2 pinst-collision —— 同 id 撞名守卫（acceptance B2 行；R3 / R-e，failure-guards 枝）。
 *
 * 场景：手工编辑态下 models.json 里有一个与实例同 id 的条目（groq-2），
 * provider-instances.json 同时有同 id 实例（instanceOf=groq）。启动后：
 *   - 目录单一行：config.providers 的 groq-2 恰一行且 kind='instance'（无双条目）；
 *   - 凭据合成优先级（凭据级逐层取证，2026-12-04 设计修订后真机取证面 = 明文回显通道）：
 *     resolver 链 auth.json（stored）→ instances → models.json——回显 groq-2 得实例哨兵
 *     key（instances 覆盖 models.json 手工 key），写入 auth.json stored 后回显得 stored
 *     哨兵 key（stored 覆盖两者）；pi 侧请求时优先级（extension apiKey / stored 胜出）的
 *     wire 级证据在单元层 instances-bridge-pi-runtime.test.ts；
 *   - 模型集：extension 显式清单覆盖 models.json 手工条目（手工模型不出现在任何分组），
 *     端点 = provider 定义端点（实例不带端点改写——2026-12-04 设计修订撤除实例网关面）；
 *   - base（groq）不受影响：catalog 行与模型集照常；
 *   - 保护点：两侧文件内容不静默删改（models.json 手工条目与 auth.json 条目原样）。
 *
 * 装配：faux（零 token，默认模型基线）。实例 = 纯凭据身份：seed 只带 id/instanceOf/apiKey，
 * 端点随 provider 定义（pi 内置 groq 定义端点）；models.json 手工条目是自建定义
 * （provider 级 baseUrl 合法保留），其 baseUrl 为不可达哨兵 URL——撞名态零真实网络请求。
 *
 * 注入顺序（「启动后」语义）：运行中把两文件预置成撞名态 → 重启整个隔离实例 → 断言
 * 新进程工厂期注册与 runtime 目录读取都只呈现单一定义。重启段用 makeUIFor 造第二段
 * 自己的 page + UI（ctx.ui 绑定第一段已 stop 的实例）。
 */
import { createRequire } from 'node:module'

import {
  addAuthEntry,
  addEnabledPatterns,
  authFilePath,
  getProviders,
  instancesFilePath,
  makeUIFor,
  modelIdsByProvider,
  modelsFilePath,
  openSettingsProviderPage,
  pollModelList,
  readJsonIfExists,
  restartInstance,
  sameSet,
  seedInstancesFile,
  writeJson,
} from '../lib/pinst-common.mjs'

const require = createRequire(import.meta.url)
/** groq 编译期定义集：后缀实例注册时桥显式携带的模型集（= getBaseDefinitionModels，永不并入 overlay）。 */
const SNAPSHOT = (() => {
  const data = require('../../../packages/runtime/src/generated/builtin-providers.json')
  const provider = (data.providers ?? []).find((p) => p.id === 'groq')
  return { ids: (provider?.models ?? []).map((m) => m.id), models: provider?.models ?? [] }
})()

const BASE = 'groq'
const COLLIDE_ID = `${BASE}-2`
/** models.json 手工条目（撞名双定义的另一侧）：模型与凭据都是哨兵值，用于区分生效来源。 */
const MANUAL_MODEL = 'pinst-b2-manual-only'
const MODELS_JSON_KEY = 'pinst-b2-models-json-key'
const INSTANCE_KEY = 'pinst-b2-instance-key'
const STORED_KEY = 'pinst-b2-stored-key'
/** 手工条目的自建定义端点（不可达哨兵 URL——撞名态零真实网络请求，端点断言不逐条发请求）。 */
const MANUAL_BASE_URL = 'https://pinst-b2-manual.invalid/v1'
/** 探针模型：快照里的真实模型（不经 models.json 定义，证明 extension 模型集生效）。 */
const PROBE_MODEL = SNAPSHOT.ids[0]

export const meta = {
  id: 'pinst-collision',
  priority: 'P0',
  title: 'B2 同 id 撞名守卫：目录单一行 + stored > instances > models.json 凭据链 + 文件不被删改',
  covers: ['settings.provider', 'model.list'],
  requires: ['faux'],
  estimateSec: 300,
  faux: {
    responses: [{ text: 'pinst-b2-faux-ok', stopReason: 'stop' }],
  },
  provable: [
    'B：config.providers 的 groq-2 恰一行且 kind=instance/instanceOf=groq（无双条目）；base groq 行与模型集不受影响',
    'B：model.list 的 groq-2 模型集 = groq 编译期快照；models.json 手工条目模型 pinst-b2-manual-only 不出现在任何分组（端点 = provider 定义端点，实例不带端点改写）',
    'B：以 groq-2 模型建会话且生效模型绑定正确（extension 注册面接受撞名实例，零网络）',
    'B：明文回显 groq-2 = 实例哨兵 key（source=instances，instances 覆盖 models.json 手工 key）；写入 auth.json stored 后回显 = stored 哨兵 key（source=auth.json，stored 覆盖两者）',
    'C：models.json 手工条目与 auth.json 条目原样保留（不静默删改任一侧）',
    'A：设置页只渲染一个撞名实例行（手工条目名不出现为第二张卡）',
  ],
  notProvable: [
    'pi 侧请求时凭据优先级的 wire 级取证（端点 = pi 内置 groq 定义端点，非场景可控；extension apiKey / stored 胜出的证据在单元层 instances-bridge-pi-runtime.test.ts，真桥读盘 × 真 ModelRuntime）',
  ],
}

/** session 生效模型条件轮询读回（pi spawn 需要时间——单次读可能拿到 undefined）。 */
async function waitSessionModel(protocol, sessionId, expected, { timeoutMs = 30_000, intervalMs = 500 } = {}) {
  const deadline = Date.now() + timeoutMs
  let modelId = null
  for (;;) {
    modelId = (await protocol.call('session.getState', { sessionId }, { timeoutMs: 60_000 }))?.modelId ?? null
    if (modelId === expected || Date.now() >= deadline) return modelId
    await new Promise((r) => setTimeout(r, intervalMs))
  }
}

/** 明文回显（config.revealProviderApiKey，ADR-0144 通道）：凭据优先级链的真机取证面。 */
async function revealKey(protocol, providerId) {
  return protocol.call('config.revealProviderApiKey', { providerId }, { timeoutMs: 60_000 })
}

/**
 * 以 groq-2/PROBE_MODEL 建会话（不发送 turn——撞名实例端点 = pi 内置 groq 定义端点，
 * 零真实网络），断言生效模型绑定。pi 注册面接受撞名实例 = 「目录来源单一」的进程内证据。
 */
async function probeInstanceBinding({ protocol, ev, repo }) {
  const modelRef = `${COLLIDE_ID}/${PROBE_MODEL}`
  const created = await protocol.call(
    'session.create',
    { cwd: repo, label: 'pinst-b2-binding', modelOverride: modelRef },
    { timeoutMs: 120_000 },
  )
  const sessionId = created.session?.id
  ev.assert(`B: 以 ${modelRef} 建会话成功`, typeof sessionId === 'string' && sessionId.length > 0, {
    channel: 'B',
    expected: 'session.id 非空',
    actual: JSON.stringify(created.session ?? created).slice(0, 300),
  })
  await protocol.subscribe(sessionId, { timeoutMs: 30_000 })
  const bound = await waitSessionModel(protocol, sessionId, modelRef)
  ev.assert(`B: 会话生效模型 = ${modelRef}（pi 进程认得撞名实例；端点 = provider 定义端点，零网络取证）`, bound === modelRef, {
    channel: 'B',
    expected: modelRef,
    actual: String(bound),
  })
}

/** 预置撞名态（运行中写盘）：models.json 手工条目 + 实例文件 + base 候选 + 白名单。 */
function seedCollisionState({ ev, dataDir }) {
  // 保护点基线：手工条目对象留样，重启后逐字段比对「不静默删改」。
  const manualEntry = {
    name: 'pinst-b2 manual collision',
    baseUrl: MANUAL_BASE_URL,
    api: 'openai-completions',
    apiKey: MODELS_JSON_KEY,
    models: [
      {
        id: MANUAL_MODEL,
        name: 'pinst-b2 manual only',
        api: 'openai-completions',
        baseUrl: MANUAL_BASE_URL,
        input: ['text'],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        reasoning: false,
        contextWindow: 4096,
        maxTokens: 256,
      },
    ],
  }
  const modelsFile = readJsonIfExists(modelsFilePath(dataDir)) ?? {}
  if (!modelsFile.providers || typeof modelsFile.providers !== 'object') modelsFile.providers = {}
  modelsFile.providers[COLLIDE_ID] = manualEntry
  writeJson(modelsFilePath(dataDir), modelsFile)
  // 实例条目 = 纯凭据身份（端点/端点改写键不出实例面；后缀实例的模型集由桥显式携带
  // 编译期定义集，清单 id 集合 = base 快照，不改变「撞名合成」断言的对象）。
  seedInstancesFile(dataDir, [
    { id: COLLIDE_ID, instanceOf: BASE, apiKey: INSTANCE_KEY, name: 'Collision Instance' },
  ])
  addAuthEntry(dataDir, BASE, 'pinst-b2-base-key') // base 入 catalog 候选集（base 行不受影响的对照）
  addEnabledPatterns(dataDir, [`${BASE}/*`, `${COLLIDE_ID}/*`])
  ev.step({ step: 'seed-collision', channel: 'C', exitCode: 0, stats: { collideId: COLLIDE_ID, manualModel: MANUAL_MODEL } })
}

/** B：撞名行形状（恰一行 + 来源单一 + 凭据/显示名 + 零端点键）。 */
async function assertCollideRowShape(protocol2, ev) {
  const reply = await getProviders(protocol2)
  const collideRows = (reply.providers ?? []).filter((p) => p.id === COLLIDE_ID)
  ev.assert('B: groq-2 恰一行（无双条目）', collideRows.length === 1, {
    channel: 'B',
    expected: 'count=1',
    actual: `count=${collideRows.length} ids=[${(reply.providers ?? []).map((p) => p.id).join(',')}]`,
  })
  const row = collideRows[0]
  ev.assert('B: 撞名行来源单一 = instance（extension 生效定义），instanceOf=groq', row?.kind === 'instance' && row?.instanceOf === BASE, {
    channel: 'B',
    expected: `kind='instance' instanceOf='${BASE}'`,
    actual: `kind=${String(row?.kind)} instanceOf=${String(row?.instanceOf)}`,
  })
  ev.assert('B: 撞名行 apiKeySet=true；显示名取实例定义（手工条目名不呈现）', row?.apiKeySet === true && row?.name === 'Collision Instance', {
    channel: 'B',
    expected: "apiKeySet=true name='Collision Instance'",
    actual: `apiKeySet=${String(row?.apiKeySet)} name=${String(row?.name)}`,
  })
  ev.assert('B: 撞名实例行无端点键（端点随 provider 定义，实例面零端点——2026-12-04 设计修订）', row?.baseUrl === undefined, {
    channel: 'B',
    expected: 'baseUrl 缺省',
    actual: String(row?.baseUrl),
  })
  return reply
}

/** B：base 行不受影响 + 目录未损坏。 */
function assertBaseRowIntact(reply, ev) {
  const baseRows = (reply.providers ?? []).filter((p) => p.id === BASE)
  ev.assert('B: base groq 行不受影响（恰一行 catalog）', baseRows.length === 1 && baseRows[0]?.kind === 'catalog', {
    channel: 'B',
    expected: "count=1 kind='catalog'",
    actual: `count=${baseRows.length} kind=${String(baseRows[0]?.kind)}`,
  })
  ev.assert('B: instancesCorrupted=false（撞名不是损坏）', reply.instancesCorrupted === false, {
    channel: 'B',
    expected: 'false',
    actual: String(reply.instancesCorrupted),
  })
}

/** B：目录单一行 + base 不受影响。 */
async function assertDirectorySingleRow(protocol2, ev) {
  const reply = await assertCollideRowShape(protocol2, ev)
  assertBaseRowIntact(reply, ev)
}

/** B：模型集来源 = extension（models.json 手工模型被替换，base 集不受影响）。 */
async function assertModelSetSource(protocol2, ev) {
  const ml = await pollModelList(protocol2, (m) => (modelIdsByProvider(m).get(COLLIDE_ID) ?? []).length > 0)
  const by = modelIdsByProvider(ml ?? { models: [] })
  const collideModels = by.get(COLLIDE_ID) ?? []
  ev.assert('B: groq-2 模型集 = groq 编译期快照（extension 显式清单覆盖 models.json）', sameSet(collideModels, SNAPSHOT.ids), {
    channel: 'B',
    expected: `集合 = 快照 ${SNAPSHOT.ids.length} 条`,
    actual: `count=${collideModels.length} 相等=${sameSet(collideModels, SNAPSHOT.ids)}`,
  })
  ev.assert('B: models.json 手工模型 pinst-b2-manual-only 不出现在 model.list（任何分组）', (ml?.models ?? []).every((m) => m.id !== MANUAL_MODEL), {
    channel: 'B',
    expected: `无 '${MANUAL_MODEL}'`,
    actual: (ml?.models ?? []).some((m) => m.id === MANUAL_MODEL) ? '出现（撞名守卫失效！）' : '未出现',
  })
  ev.assert('B: base groq 模型集仍含快照全部模型（base 不受影响）', SNAPSHOT.ids.every((id) => (by.get(BASE) ?? []).includes(id)), {
    channel: 'B',
    expected: `base 集 ⊇ 快照 ${SNAPSHOT.ids.length} 条`,
    actual: `base=${(by.get(BASE) ?? []).length} 子集=${SNAPSHOT.ids.every((id) => (by.get(BASE) ?? []).includes(id))}`,
  })
}

/** B：凭据优先级链取证——instances > models.json，写入 stored 后 stored 覆盖两者。 */
async function assertCredentialPriority(ctx, protocol2, ev) {
  const { dataDir } = ctx
  await probeInstanceBinding({ protocol: protocol2, ev, repo: ctx.repo })
  const revealInstance = await revealKey(protocol2, COLLIDE_ID)
  ev.assert('B: 明文回显 groq-2 = 实例哨兵 key（source=instances，instances 覆盖 models.json 手工 key）', revealInstance?.available === true && revealInstance.apiKey === INSTANCE_KEY && revealInstance.source === 'instances', {
    channel: 'B',
    expected: `available=true apiKey=${INSTANCE_KEY} source='instances'`,
    actual: `available=${String(revealInstance?.available)} apiKey=${String(revealInstance?.apiKey)} source=${String(revealInstance?.source)}`,
  })
  addAuthEntry(dataDir, COLLIDE_ID, STORED_KEY)
  const revealStored = await revealKey(protocol2, COLLIDE_ID)
  ev.assert('B: 写入 auth.json stored 后回显 = stored 哨兵 key（source=auth.json，stored 覆盖两者）', revealStored?.available === true && revealStored.apiKey === STORED_KEY && revealStored.source === 'auth.json', {
    channel: 'B',
    expected: `available=true apiKey=${STORED_KEY} source='auth.json'`,
    actual: `available=${String(revealStored?.available)} apiKey=${String(revealStored?.apiKey)} source=${String(revealStored?.source)}`,
  })
}

/** C：models.json / auth.json 两侧不被静默删改（保护点）。 */
function assertConfigFilesUntouched({ ev, dataDir }) {
  const modelsAfter = readJsonIfExists(modelsFilePath(dataDir)) ?? {}
  const manualAfter = modelsAfter.providers?.[COLLIDE_ID]
  ev.assert('C: models.json 手工条目原样保留（id/apiKey/模型清单均在）', manualAfter?.apiKey === MODELS_JSON_KEY
    && Array.isArray(manualAfter?.models)
    && manualAfter.models.some((m) => m.id === MANUAL_MODEL), {
    channel: 'C',
    expected: `providers['${COLLIDE_ID}'] 原样（apiKey=${MODELS_JSON_KEY}，含 ${MANUAL_MODEL}）`,
    actual: JSON.stringify(manualAfter ?? null).slice(0, 300),
  })
  const authAfter = readJsonIfExists(authFilePath(dataDir)) ?? {}
  ev.assert('C: auth.json base 与 stored 条目均在（无删除链误触）', Boolean(authAfter[BASE]) && authAfter[COLLIDE_ID]?.key === STORED_KEY, {
    channel: 'C',
    expected: `含 '${BASE}' 与 '${COLLIDE_ID}'=stored key`,
    actual: `keys=[${Object.keys(authAfter).join(',')}]`,
  })
}

/** C：provider-instances.json 单条实例且凭据未被改写（无端点键）。 */
function assertInstancesFileUntouched({ ev, dataDir }) {
  const instancesAfter = readJsonIfExists(instancesFilePath(dataDir)) ?? {}
  ev.assert('C: provider-instances.json 单条实例且凭据未被改写（无端点键）', instancesAfter.instances?.length === 1
    && instancesAfter.instances[0]?.id === COLLIDE_ID
    && instancesAfter.instances[0]?.apiKey === INSTANCE_KEY
    && instancesAfter.instances[0]?.baseUrl === undefined, {
    channel: 'C',
    expected: `1 条实例，apiKey=${INSTANCE_KEY}，无 baseUrl 键`,
    actual: `count=${instancesAfter.instances?.length} id=${instancesAfter.instances?.[0]?.id} apiKey=${instancesAfter.instances?.[0]?.apiKey} baseUrl=${String(instancesAfter.instances?.[0]?.baseUrl)}`,
  })
}

/** C：两侧文件不被静默删改（保护点）。 */
function assertFilesUntouched(ctx) {
  assertConfigFilesUntouched(ctx)
  assertInstancesFileUntouched(ctx)
}

/** B：base 面行为不塌陷（重启段只认 base 模型绑定，不发请求）。 */
async function assertBaseBehavior(ctx, protocol2, ev) {
  // 重启段不带 faux 预置（restartInstance 不注入 TAIJI_EXTENSION_PATHS），默认模型
  // 断言归第一段/其他 case；这里证 pi 仍认得 base provider 的模型集（撞名不影响 base）。
  const baseCreated = await protocol2.call(
    'session.create',
    { cwd: ctx.repo, label: 'pinst-b2-base', modelOverride: `${BASE}/${PROBE_MODEL}` },
    { timeoutMs: 120_000 },
  )
  const baseBound = await waitSessionModel(protocol2, baseCreated.session?.id, `${BASE}/${PROBE_MODEL}`)
  ev.assert('B: base groq 模型可建会话（撞名不影响 base 注册面）', baseBound === `${BASE}/${PROBE_MODEL}`, {
    channel: 'B',
    expected: `${BASE}/${PROBE_MODEL}`,
    actual: String(baseBound),
  })
}

/** A：设置页单卡呈现（撞名不产生第二张卡）。 */
async function assertSettingsSingleCard(ctx, r2, ev) {
  const { page, ui: ui2 } = await makeUIFor(r2.instance, ev, ctx.repo)
  const opened = await openSettingsProviderPage(ui2, 'testid=provider-list-header')
  ev.assert('A: 设置页 provider 页打开（条件重试导航）', opened, {
    channel: 'A',
    expected: 'settings-nav-provider + provider-list-header 可见',
    actual: opened ? '可见' : '导航失败（3 次重试后）',
  })
  const card = page.locator('[data-testid="provider-card"]', { hasText: 'Collision Instance' }).first()
  await card.waitFor({ state: 'visible', timeout: 30_000 })
  ev.assert('A: 设置页渲染撞名实例行（kind=instance 徽标）', await card.locator('[data-testid="provider-instance-badge"]').count() === 1, {
    channel: 'A',
    expected: 'provider-card(Collision Instance) 含 instance badge',
    actual: '可见',
  })
  ev.assert('A: 设置页不存在手工条目的第二张卡（目录来源单一）', await page.locator('[data-testid="provider-card"]', { hasText: 'pinst-b2 manual collision' }).count() === 0, {
    channel: 'A',
    expected: '0 张 pinst-b2 manual collision 卡',
    actual: `count=${await page.locator('[data-testid="provider-card"]', { hasText: 'pinst-b2 manual collision' }).count()}`,
  })
  await ui2.screenshot('b2-collision-single-card')
}

export async function run(ctx) {
  const { ev, log } = ctx
  const gotchas = [
    '撞名双定义是手工编辑态（R-e）：创建流的三源占用判定正常不会生成已占用 id，本 case 直接写盘构造',
    '实例 = 纯凭据身份（2026-12-04 设计修订）：seed 只带 id/instanceOf/apiKey/name，端点随 pi 内置 groq 定义（非场景可控）——凭据优先级的 wire 级证据在单元层，真机面用明文回显通道逐层取证（source 标注）',
    'models.json 手工条目是自建定义（provider 级 baseUrl 合法保留），端点为不可达哨兵 URL——撞名态零真实网络请求',
    '重启段是「启动后」语义的唯一可靠形态：pi 工厂期注册发生在进程启动，运行中写盘只对 runtime 读路径即时',
  ]

  // ── 第一段：预置撞名态（运行中写盘） ─────────────────────
  seedCollisionState(ctx)

  // ── 重启：新进程工厂期读撞名文件 ──────────────────────────
  const r2 = await restartInstance(ctx)
  const { protocol: protocol2 } = r2
  ev.assert('C: 重启后 doctor GREEN', r2.doctor.ok, {
    channel: 'C',
    expected: 'GREEN',
    actual: (r2.doctor.checks ?? []).map((c) => `${c.name}:${c.status}`).join(' | '),
  })
  try {
    await assertDirectorySingleRow(protocol2, ev)
    await assertModelSetSource(protocol2, ev)
    await assertCredentialPriority(ctx, protocol2, ev)
    assertFilesUntouched(ctx)
    await assertBaseBehavior(ctx, protocol2, ev)
    await assertSettingsSingleCard(ctx, r2, ev)
  } finally {
    await r2.instance.dispose()
  }

  log('B2 完成：撞名单行 + 凭据优先级链（stored > instances > models.json）+ 文件保护断言全过')
  return { gotchas }
}
