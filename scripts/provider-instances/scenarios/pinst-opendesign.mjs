/**
 * B1 pinst-opendesign —— 附加段（taijiExtra）provider 的实例支持（acceptance B1 行）。
 *
 * 对象 = opendesign：taiji 编译期快照的附加段成员，pi 内置 catalog 里没有它。实例的模型
 * 清单走不了 pi catalog getBuiltinModels 路，只能来自「taiji 模板快照 ⊕ 远程元数据」，由
 * provider-live-sync 扩展在 pi 进程工厂期显式注册——本 case 在真机上把这条链走通。
 *
 * 装配：faux（零 token；默认模型 faux/faux-1 是「无塌陷」判据的基线）。实例 = 纯凭据身份
 * （2026-12-04 设计修订）：create 只带 instanceOf + apiKey，端点永远随 provider 定义
 * （= 模板编译期端点，非场景可控；凭据注入 wire 级证据登记在单元层 G1 用例
 * instances-bridge-pi-runtime.test.ts），故本 case 不起网关替身、不发真实推理请求。
 *
 * 断言：
 *   B：create ×2 → providerId = opendesign / opendesign-2；config.providers 两行
 *      kind=instance、instanceOf=opendesign、apiKeySet=true（实例行无端点键）
 *   B：model.list 含 opendesign-2，两实例模型集 = opendesign 编译期快照集
 *   B：凭据级双 key——明文回显通道逐实例回显各自哨兵 key（source=instances，互不串）；
 *      以 opendesign-2/<模板模型> 与 opendesign/<模板模型> 建会话，生效模型 = 实例模型
 *      （pi 侧注册面接受实例模型，零网络）
 *   C：provider-instances.json 落两条定义（各带各的 key）；models.json / auth.json 无
 *      opendesign 条目（auth.json 零写入）
 *   删除链（同 trunk T4）：删 opendesign-2 → 实例文件 / providers 行 / model.list /
 *      enabledModels pattern 同步清理，兄弟实例 opendesign 保留，被删 id 回显无凭据；
 *      再删 opendesign（首实例）→ 用户侧状态清空，faux 演员仍在，session.create 不塌陷
 */
import { createRequire } from 'node:module'

import { getBuiltinModels, getBuiltinProviders } from '@earendil-works/pi-ai/providers/all'

import {
  authFilePath,
  getProviders,
  instancesFilePath,
  modelIdsByProvider,
  modelsFilePath,
  pollModelList,
  providerRow,
  readJsonIfExists,
  remoteMetadataFilePath,
  sameSet,
  settingsFilePath,
} from '../lib/pinst-common.mjs'

const require = createRequire(import.meta.url)
/** opendesign 编译期快照：模型集（runtime 聚合帧与扩展侧模板镜像的共同源头）+ 附加段标记。 */
const SNAPSHOT = (() => {
  const data = require('../../../packages/runtime/src/generated/builtin-providers.json')
  const provider = (data.providers ?? []).find((p) => p.id === 'opendesign')
  return { models: provider?.models?.map((m) => m.id) ?? [], taijiExtra: provider?.taijiExtra === true }
})()

const BASE = 'opendesign'
const SUFFIX_ID = 'opendesign-2'
const KEY_FIRST = 'pinst-b1-key-opendesign-first'
const KEY_SUFFIX = 'pinst-b1-key-opendesign-suffix'
/** 探针模型取自快照本身（不手抄 id）：两实例各用一条，请求体 model 回证「清单来自模板」。 */
const PROBE_FIRST = SNAPSHOT.models[0]
const PROBE_SUFFIX = SNAPSHOT.models[1]

export const meta = {
  id: 'pinst-opendesign',
  priority: 'P0',
  title: 'B1 OpenDesign 附加段实例化：模型清单 = taiji 模板快照 + 逐实例凭据隔离（明文回显取证）+ 删除链',
  covers: ['settings.provider', 'model.list'],
  requires: ['faux'],
  estimateSec: 240,
  faux: {
    responses: [{ text: 'pinst-b1-faux-ok', stopReason: 'stop' }],
  },
  provable: [
    'opendesign 不在 pi 内置 catalog；create ×2 得 opendesign / opendesign-2 两实例行（kind=instance, instanceOf=opendesign, apiKeySet）',
    'model.list 含 opendesign-2 且两实例模型集 = opendesign 编译期快照集（远程元数据无补丁时 = 纯快照）',
    '凭据级双 key：明文回显逐实例回显各自哨兵 key（source=instances，互不串）；两实例各自的模型可建会话且生效模型绑定正确（pi 注册面接受，零网络）',
    'C：provider-instances.json 落两条定义（各带各的 key）；models.json / auth.json 无 opendesign 条目（auth.json 零写入）',
    '删除链：删 opendesign-2 → 文件 / providers 行 / model.list / enabledModels pattern 同步清理、兄弟实例保留、被删 id 回显无凭据；删 opendesign → 用户侧状态清空、faux 演员仍在、session.create 不塌陷',
  ],
  notProvable: [
    '凭据注入的 wire 级取证（端点 = 模板编译期定义端点，非场景可控；请求出线各带各的 key 的证据在单元层 G1 用例 instances-bridge-pi-runtime.test.ts，真桥读盘 × 真 ModelRuntime）',
    '远程元数据补丁生效（远程配置当前对 opendesign 无条目；合并语义的单元层证据在 provider-live-sync 单测与 runtime 对拍用例）',
  ],
}

/** kind=instance 的行（同 id 实例 + base 凭据并存时同 id 有 catalog / instance 两行）。 */
const instanceRow = (reply, id) => (reply.providers ?? []).find((p) => p.id === id && p.kind === 'instance')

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

/** 明文回显（config.revealProviderApiKey，ADR-0144 通道）：凭据级断言的取数面。 */
async function revealKey(protocol, providerId) {
  return protocol.call('config.revealProviderApiKey', { providerId }, { timeoutMs: 60_000 })
}

/** 以实例模型建会话（不发送 turn）：pi 侧注册面的零网络证据——模型可绑定即注册被接受。 */
async function probeInstanceBinding(ctx, { instanceId, modelId }) {
  const { protocol, ev } = ctx
  const modelRef = `${instanceId}/${modelId}`
  const created = await protocol.call(
    'session.create',
    { cwd: ctx.repo, label: `pinst-b1-${instanceId}`, modelOverride: modelRef },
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
  ev.assert(`B: 会话生效模型 = ${modelRef}（pi 进程认得该实例模型；端点 = 模板定义端点，零网络取证）`, bound === modelRef, {
    channel: 'B',
    expected: modelRef,
    actual: String(bound),
  })
}

/** 前置：非 pi catalog 路 + taiji 附加段成员 + 远程元数据无补丁 + 基线只有附加段定义行。 */
async function assertPreconditions({ protocol, ev, dataDir }) {
  const inPiCatalog = getBuiltinProviders().includes(BASE)
  ev.assert('前置：opendesign 不在 pi 内置 catalog（非 getBuiltinModels 路的成立条件）', !inPiCatalog && getBuiltinModels(BASE).length === 0, {
    channel: 'B',
    expected: 'getBuiltinProviders 不含 opendesign 且 getBuiltinModels(opendesign) 为空',
    actual: `inCatalog=${inPiCatalog} models=${getBuiltinModels(BASE).length}`,
  })
  ev.assert('前置：opendesign 是 taiji 编译期快照的附加段成员', SNAPSHOT.taijiExtra && SNAPSHOT.models.length > 0, {
    channel: 'B',
    expected: 'taijiExtra=true 且模型集非空',
    actual: `taijiExtra=${SNAPSHOT.taijiExtra} models=${SNAPSHOT.models.length}`,
  })
  const remoteEntry = readJsonIfExists(remoteMetadataFilePath(dataDir))?.data?.providers?.find((p) => p.id === BASE)
  ev.assert('前置：远程元数据缓存对 opendesign 无补丁（「模型清单 = 纯快照」判据的成立条件）', remoteEntry === undefined, {
    channel: 'C',
    expected: '无 opendesign entry',
    actual: remoteEntry ? JSON.stringify(remoteEntry).slice(0, 300) : '无',
  })
  const baseline = await getProviders(protocol)
  // 基线 = taijiExtra 渠道定义行在场且未配置（provider-instance-identity K8/G7：内建行常驻，
  // 不等用户首实例来建立）。没有它时本场景的「实例接管同 id 行」判据不成立（无效对照）。
  const definitionRow = providerRow(baseline, BASE)
  ev.assert('基线：opendesign 仅有定义行（kind=catalog、未配置、禁用）——内建渠道常驻，无实例',
    definitionRow?.kind === 'catalog' && definitionRow?.apiKeySet === false && definitionRow?.enabled === false
      && !(baseline.providers ?? []).some((p) => p.id === BASE && p.kind === 'instance'), {
      channel: 'B',
      expected: `kind='catalog' apiKeySet=false enabled=false，无 instance 行`,
      actual: `kind=${String(definitionRow?.kind)} apiKeySet=${String(definitionRow?.apiKeySet)} enabled=${String(definitionRow?.enabled)}`,
    })
}

/** 添加两实例（设置页写侧通道；实例只带 key，端点随 provider 定义）。 */
async function createTwoInstances({ protocol, ev }) {
  const first = await protocol.call(
    'config.providerInstances.create',
    { instanceOf: BASE, apiKey: KEY_FIRST },
    { timeoutMs: 60_000 },
  )
  ev.assert('B: 第一次 create 的 providerId = opendesign（三源未占用沿用 base id）', first.providerId === BASE, {
    channel: 'B',
    expected: `providerId='${BASE}'`,
    actual: String(first.providerId),
  })
  const second = await protocol.call(
    'config.providerInstances.create',
    { instanceOf: BASE, apiKey: KEY_SUFFIX },
    { timeoutMs: 60_000 },
  )
  ev.assert('B: 第二次 create 的 providerId = opendesign-2', second.providerId === SUFFIX_ID, {
    channel: 'B',
    expected: `providerId='${SUFFIX_ID}'`,
    actual: String(second.providerId),
  })
  ev.step({ step: 'create', channel: 'B', exitCode: 0, stats: { ids: [first.providerId, second.providerId] } })
}

/** B：config.providers 两实例行形状（kind / instanceOf / apiKeySet / 零端点键 / 未损坏）。 */
async function assertInstanceRows({ protocol, ev }) {
  const reply = await getProviders(protocol)
  const rowFirst = instanceRow(reply, BASE)
  const rowSuffix = instanceRow(reply, SUFFIX_ID)
  ev.assert('B: config.providers 含 opendesign / opendesign-2 两实例行', Boolean(rowFirst) && Boolean(rowSuffix), {
    channel: 'B',
    expected: `kind=instance 行：${BASE} + ${SUFFIX_ID}`,
    actual: `${BASE}=${rowFirst ? rowFirst.kind : '缺'} ${SUFFIX_ID}=${rowSuffix ? rowSuffix.kind : '缺'}`,
  })
  ev.assert('B: 两实例行 instanceOf=opendesign 且 apiKeySet=true', [rowFirst, rowSuffix].every((r) => r?.instanceOf === BASE && r?.apiKeySet === true), {
    channel: 'B',
    expected: `instanceOf='${BASE}' apiKeySet=true`,
    actual: [rowFirst, rowSuffix]
      .map((r) => `instanceOf=${String(r?.instanceOf)} apiKeySet=${String(r?.apiKeySet)}`)
      .join(' / '),
  })
  ev.assert('B: 实例行无端点键（端点随 provider 定义，实例面零端点——2026-12-04 设计修订）', rowFirst?.baseUrl === undefined && rowSuffix?.baseUrl === undefined, {
    channel: 'B',
    expected: '两实例行 baseUrl 均缺省',
    actual: `${String(rowFirst?.baseUrl)} / ${String(rowSuffix?.baseUrl)}`,
  })
  ev.assert('B: instancesCorrupted=false', reply.instancesCorrupted === false, {
    channel: 'B',
    expected: 'false',
    actual: String(reply.instancesCorrupted),
  })
}

/** B：model.list = taiji 模板快照（两实例模型集 = 编译期快照集）。 */
async function assertModelSnapshot({ protocol, ev }) {
  const ml = await pollModelList(protocol, (m) => {
    const by = modelIdsByProvider(m)
    return (by.get(SUFFIX_ID) ?? []).length > 0 && (by.get(BASE) ?? []).length > 0
  })
  const by = modelIdsByProvider(ml ?? { models: [] })
  const suffixModels = by.get(SUFFIX_ID) ?? []
  const firstModels = by.get(BASE) ?? []
  ev.assert('B: model.list 含 opendesign-2 模型', suffixModels.length > 0, {
    channel: 'B',
    expected: `providerId='${SUFFIX_ID}' 模型集非空`,
    actual: suffixModels.length > 0 ? `[${suffixModels.slice(0, 6).join(',')}${suffixModels.length > 6 ? '…' : ''}]` : '轮询 20s 未出现',
  })
  ev.assert('B: opendesign-2 模型集 = opendesign 编译期快照集（taiji 模板快照，非 pi catalog）', sameSet(suffixModels, SNAPSHOT.models), {
    channel: 'B',
    expected: `集合 = 快照 ${SNAPSHOT.models.length} 条`,
    actual: `suffix=${suffixModels.length} snapshot=${SNAPSHOT.models.length} 相等=${sameSet(suffixModels, SNAPSHOT.models)}`,
  })
  ev.assert('B: opendesign（首实例）模型集 = 快照集', sameSet(firstModels, SNAPSHOT.models), {
    channel: 'B',
    expected: `集合 = 快照 ${SNAPSHOT.models.length} 条`,
    actual: `first=${firstModels.length} 相等=${sameSet(firstModels, SNAPSHOT.models)}`,
  })
}

/** C：实例文件条目集断言（两定义 + 哨兵 key 互不串）。 */
function assertInstanceEntries({ ev, dataDir }) {
  const file = readJsonIfExists(instancesFilePath(dataDir))
  const ids = (file?.instances ?? []).map((i) => i.id)
  ev.assert('C: provider-instances.json 落两条实例定义（instanceOf=opendesign，各带各的 apiKey）', ids.join(',') === `${BASE},${SUFFIX_ID}` && (file?.instances ?? []).every((i) => i.instanceOf === BASE && typeof i.apiKey === 'string'), {
    channel: 'C',
    expected: `[${BASE}, ${SUFFIX_ID}]`,
    actual: `ids=[${ids.join(',')}]`,
  })
  ev.assert('C: 两实例凭据互不串（逐条比对哨兵值）', (file?.instances ?? []).some((i) => i.id === BASE && i.apiKey === KEY_FIRST)
    && (file?.instances ?? []).some((i) => i.id === SUFFIX_ID && i.apiKey === KEY_SUFFIX), {
    channel: 'C',
    expected: `opendesign=${KEY_FIRST} / opendesign-2=${KEY_SUFFIX}`,
    actual: (file?.instances ?? []).map((i) => `${i.id}=${String(i.apiKey)}`).join(' | '),
  })
}

/** C：实例条目零端点键断言（存量端点键随重写剥除）。 */
function assertInstanceNoEndpointKeys({ ev, dataDir }) {
  const instances = readJsonIfExists(instancesFilePath(dataDir))?.instances ?? []
  ev.assert('C: 实例条目无端点键（存量端点键随重写剥除，创建流不产生——2026-12-04 设计修订）', instances.every((i) => i.baseUrl === undefined && i.headers === undefined && i.authHeader === undefined), {
    channel: 'C',
    expected: '两实例条目均无 baseUrl / headers / authHeader 键',
    actual: instances.map((i) => `${i.id}:baseUrl=${String(i.baseUrl)} headers=${String(i.headers)} authHeader=${String(i.authHeader)}`).join(' | '),
  })
}

/** C：实例文件落盘形态（条目集 + 零端点键两段）。 */
function assertInstancesFileState(ctx) {
  assertInstanceEntries(ctx)
  assertInstanceNoEndpointKeys(ctx)
}

/** C：外围文件零污染（models.json / auth.json 无条目 + enabledModels 白名单 pattern）。 */
function assertPeripheralFilesState({ ev, dataDir }) {
  const modelKeys = Object.keys(readJsonIfExists(modelsFilePath(dataDir))?.providers ?? {})
  const authKeys = Object.keys(readJsonIfExists(authFilePath(dataDir)) ?? {})
  ev.assert('C: models.json / auth.json 无 opendesign 条目（实例凭据零落盘，auth.json 零写入）', ![BASE, SUFFIX_ID].some((id) => modelKeys.includes(id) || authKeys.includes(id)), {
    channel: 'C',
    expected: `两文件均无 ${BASE} / ${SUFFIX_ID} 键`,
    actual: `models=[${modelKeys.join(',')}] auth=[${authKeys.join(',')}]`,
  })
  const enabled = readJsonIfExists(settingsFilePath(dataDir))?.enabledModels ?? []
  ev.assert('C: enabledModels 含两实例 pattern（create 的白名单维护）', enabled.includes(`${BASE}/*`) && enabled.includes(`${SUFFIX_ID}/*`), {
    channel: 'C',
    expected: `含 '${BASE}/*' 与 '${SUFFIX_ID}/*'`,
    actual: `[${enabled.join(',')}]`,
  })
}

/** C：落盘形态（实例文件 + 外围文件两段）。 */
function assertFileState(ctx) {
  assertInstancesFileState(ctx)
  assertPeripheralFilesState(ctx)
}

/** B：凭据级双 key 回显 + pi 侧注册面（零网络绑定探针）。 */
async function assertRevealAndBinding(ctx) {
  const { protocol, ev } = ctx
  const revealFirst = await revealKey(protocol, BASE)
  ev.assert('B: 明文回显 opendesign = 第一实例哨兵 key（source=instances）', revealFirst?.available === true && revealFirst.apiKey === KEY_FIRST && revealFirst.source === 'instances', {
    channel: 'B',
    expected: `available=true apiKey=${KEY_FIRST} source='instances'`,
    actual: `available=${String(revealFirst?.available)} apiKey=${String(revealFirst?.apiKey)} source=${String(revealFirst?.source)}`,
  })
  const revealSuffix = await revealKey(protocol, SUFFIX_ID)
  ev.assert('B: 明文回显 opendesign-2 = 第二实例哨兵 key（互不串，无交叉回落）', revealSuffix?.available === true && revealSuffix.apiKey === KEY_SUFFIX && revealSuffix.source === 'instances', {
    channel: 'B',
    expected: `available=true apiKey=${KEY_SUFFIX} source='instances'`,
    actual: `available=${String(revealSuffix?.available)} apiKey=${String(revealSuffix?.apiKey)} source=${String(revealSuffix?.source)}`,
  })
  await probeInstanceBinding(ctx, { instanceId: SUFFIX_ID, modelId: PROBE_SUFFIX })
  await probeInstanceBinding(ctx, { instanceId: BASE, modelId: PROBE_FIRST })
  ev.step({ step: 'probe', channel: 'B', exitCode: 0, stats: { mode: 'binding-only（零网络）' } })
}

/** 删除链 ① 上半：执行删除 + reply / 实例文件 / 被删 id 回显取证。 */
async function deleteSuffixAndAssertFiles(ctx) {
  const { protocol, ev, dataDir } = ctx
  const del = await protocol.call('config.providerInstances.delete', { providerId: SUFFIX_ID }, { timeoutMs: 60_000 })
  ev.step({ step: 'delete-suffix', channel: 'B', exitCode: 0, stats: { providerId: del.providerId, deleted: del.deleted } })
  ev.assert('B: 删除 opendesign-2 的 reply = { providerId, deleted:true }', del.providerId === SUFFIX_ID && del.deleted === true, {
    channel: 'B',
    expected: `providerId='${SUFFIX_ID}' deleted=true`,
    actual: `providerId=${String(del.providerId)} deleted=${String(del.deleted)}`,
  })
  const afterSuffix = readJsonIfExists(instancesFilePath(dataDir))?.instances ?? []
  ev.assert('C: provider-instances.json 只剩 opendesign', afterSuffix.length === 1 && afterSuffix[0]?.id === BASE, {
    channel: 'C',
    expected: `[${BASE}]`,
    actual: `[${afterSuffix.map((i) => i.id).join(',')}]`,
  })
  const revealSuffixAfterDelete = await revealKey(protocol, SUFFIX_ID)
  ev.assert('B: 被删 opendesign-2 回显无凭据（实例凭据只存实例文件，零残留零回落）', revealSuffixAfterDelete?.available === false, {
    channel: 'B',
    expected: 'available=false',
    actual: `available=${String(revealSuffixAfterDelete?.available)} source=${String(revealSuffixAfterDelete?.source)}`,
  })
}

/** 删除链 ① 下半：providers 行 / model.list / 白名单 pattern 同步清理。 */
async function assertSuffixCleanupSurfaces(ctx) {
  const { protocol, ev, dataDir } = ctx
  const reply2 = await getProviders(protocol)
  ev.assert('B: config.providers 无 opendesign-2 行，opendesign 实例行保留', !providerRow(reply2, SUFFIX_ID) && Boolean(instanceRow(reply2, BASE)), {
    channel: 'B',
    expected: `无 '${SUFFIX_ID}'，'${BASE}' kind=instance 行在`,
    actual: `ids=${(reply2.providers ?? []).map((p) => `${p.id}:${p.kind}`).join(',')}`,
  })
  const ml2 = await pollModelList(protocol, (m) => {
    const by = modelIdsByProvider(m)
    return (by.get(SUFFIX_ID) ?? []).length === 0 && (by.get(BASE) ?? []).length > 0 && (by.get('faux') ?? []).includes('faux-1')
  })
  ev.assert('B: model.list 无 opendesign-2 模型；opendesign 模型集不变，faux 演员仍在（无塌陷）', Boolean(ml2) && sameSet(modelIdsByProvider(ml2).get(BASE) ?? [], SNAPSHOT.models), {
    channel: 'B',
    expected: 'suffix 空 + opendesign = 快照集 + faux-1 在',
    actual: ml2
      ? `suffix=${(modelIdsByProvider(ml2).get(SUFFIX_ID) ?? []).length} first=${(modelIdsByProvider(ml2).get(BASE) ?? []).length}`
      : '轮询 20s 未收敛',
  })
  const enabled1 = readJsonIfExists(settingsFilePath(dataDir))?.enabledModels ?? []
  ev.assert(
    'C: enabledModels 无 opendesign-2 pattern，opendesign pattern 保留',
    !enabled1.some((p) => p === `${SUFFIX_ID}/*` || p.startsWith(`${SUFFIX_ID}/`)) && enabled1.includes(`${BASE}/*`),
    {
      channel: 'C',
      expected: `无 '${SUFFIX_ID}/*'，含 '${BASE}/*'`,
      actual: `[${enabled1.join(',')}]`,
    },
  )
}

/** 删除链 ①：后缀实例（同 trunk T4 形态）——文件 / providers 行 / model.list / 白名单清理。 */
async function deleteSuffixChain(ctx) {
  await deleteSuffixAndAssertFiles(ctx)
  await assertSuffixCleanupSurfaces(ctx)
}

/** 首实例删除后的收敛判据（条件轮询谓词）：两实例模型集清空、faux 演员仍在（无塌陷）。 */
function instanceModelsClearedWithFauxIntact(m) {
  const by = modelIdsByProvider(m)
  return (by.get(BASE) ?? []).length === 0 && (by.get(SUFFIX_ID) ?? []).length === 0 && (by.get('faux') ?? []).includes('faux-1')
}

/** 删除链 C 通道残留扫描：enabledModels pattern 与 models.json / auth.json 键均无两实例条目。 */
function assertNoResidualEntries(ctx) {
  const { ev, dataDir } = ctx
  const enabled2 = readJsonIfExists(settingsFilePath(dataDir))?.enabledModels ?? []
  ev.assert('C: enabledModels 无 opendesign pattern', !enabled2.some((p) => p.startsWith(`${BASE}/`)), {
    channel: 'C',
    expected: `无 '${BASE}/…'`,
    actual: `[${enabled2.join(',')}]`,
  })
  const modelKeys2 = Object.keys(readJsonIfExists(modelsFilePath(dataDir))?.providers ?? {})
  const authKeys2 = Object.keys(readJsonIfExists(authFilePath(dataDir)) ?? {})
  ev.assert('C: 删除链全程 models.json / auth.json 无 opendesign 条目', ![BASE, SUFFIX_ID].some((id) => modelKeys2.includes(id) || authKeys2.includes(id)), {
    channel: 'C',
    expected: '两文件均无 opendesign 键',
    actual: `models=[${modelKeys2.join(',')}] auth=[${authKeys2.join(',')}]`,
  })
}

/** 删除链 ②：首实例（id = base id，与移除 catalog provider 同构）——用户侧状态清空。 */
async function deleteFirstChain(ctx) {
  const { protocol, ev, dataDir } = ctx
  const del2 = await protocol.call('config.providerInstances.delete', { providerId: BASE }, { timeoutMs: 60_000 })
  ev.step({ step: 'delete-first', channel: 'B', exitCode: 0, stats: { providerId: del2.providerId, deleted: del2.deleted } })
  ev.assert('B: 删除 opendesign 的 reply = { providerId, deleted:true }', del2.providerId === BASE && del2.deleted === true, {
    channel: 'B',
    expected: `providerId='${BASE}' deleted=true`,
    actual: `providerId=${String(del2.providerId)} deleted=${String(del2.deleted)}`,
  })
  const afterFirst = readJsonIfExists(instancesFilePath(dataDir))?.instances ?? []
  ev.assert('C: provider-instances.json 实例清空', afterFirst.length === 0, {
    channel: 'C',
    expected: '0 条',
    actual: `[${afterFirst.map((i) => i.id).join(',')}]`,
  })
  const reply3 = await getProviders(protocol)
  // 两实例删尽后只剩内建定义行（K8/G7：定义行不随首实例生死抖动——首实例删除后回归未配置态）
  const definitionAfterDelete = providerRow(reply3, BASE)
  ev.assert('B: config.providers 无实例行、opendesign 定义行回归（kind=catalog、未配置）——用户侧状态已清',
    definitionAfterDelete?.kind === 'catalog' && definitionAfterDelete?.apiKeySet === false
      && !(reply3.providers ?? []).some((p) => p.id === SUFFIX_ID || (p.id === BASE && p.kind === 'instance')), {
      channel: 'B',
      expected: `无 '${SUFFIX_ID}' 行与任何 instance 行；'${BASE}' kind='catalog' apiKeySet=false`,
      actual: `ids=${(reply3.providers ?? []).map((p) => `${p.id}:${p.kind}`).join(',')}`,
    })
  const ml3 = await pollModelList(protocol, instanceModelsClearedWithFauxIntact)
  ev.assert('B: model.list 无 opendesign 模型，faux 演员仍在（无塌陷）', Boolean(ml3), {
    channel: 'B',
    expected: 'opendesign 两 id 均空 + faux-1 在',
    actual: ml3 ? '已收敛' : '轮询 20s 未收敛',
  })
  assertNoResidualEntries(ctx)
}

/** 行为面：删除后默认模型不塌陷（session.create 仍成功，faux/faux-1 生效）。 */
async function assertNoCollapseAfterDelete(ctx) {
  const { protocol, ev } = ctx
  const created = await protocol.call('session.create', { cwd: ctx.repo, label: 'pinst-b1-after-delete' }, { timeoutMs: 120_000 })
  const modelId = await waitSessionModel(protocol, created.session?.id, 'faux/faux-1')
  ev.assert('B: session.create 仍成功且默认模型 = faux/faux-1', modelId === 'faux/faux-1', {
    channel: 'B',
    expected: 'modelId=faux/faux-1',
    actual: `model=${String(modelId)}`,
  })
}

export async function run(ctx) {
  const { log } = ctx
  const gotchas = [
    '实例 = 纯凭据身份（2026-12-04 设计修订）：create 只带 instanceOf + apiKey，端点永远随 provider 定义（= 模板编译期端点，非场景可控）——本 case 不起网关替身、不发真实推理请求',
    '凭据注入的 wire 级证据在单元层 G1 用例（instances-bridge-pi-runtime.test.ts）；真机面用明文回显通道逐实例取证（source=instances）',
    'model.list 是 runtime 按快照聚合的清单；pi 侧注册的证据是「以实例模型建会话 → 生效模型绑定正确」（零网络）',
    'enabledModels 白名单是 faux 装配的副作用：create 自带白名单 pattern 维护，删除链负责清理（两处都断言）',
  ]

  await assertPreconditions(ctx)
  await createTwoInstances(ctx)
  await assertInstanceRows(ctx)
  await assertModelSnapshot(ctx)
  assertFileState(ctx)
  await assertRevealAndBinding(ctx)
  await deleteSuffixChain(ctx)
  await deleteFirstChain(ctx)
  await assertNoCollapseAfterDelete(ctx)

  log('B1 完成：附加段实例注册 + 模板快照清单 + 逐实例凭据隔离（回显取证）+ 删除链断言全过')
  return { gotchas }
}
