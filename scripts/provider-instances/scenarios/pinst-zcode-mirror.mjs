/**
 * B3 pinst-zcode-mirror —— zcode 镜像包含实例（acceptance B3 行；G10，开放点 5 已裁决：包含实例；
 * zcode-mirror 枝）。
 *
 * 镜像架构（ADR-0142）：runtime 把 pi 侧 provider 配置映射为一份 zcode 校验源可读的副本
 * `<dataDir>/engines/zcode/pi-synced-provider-config.json`（唯一写方 = runtime
 * zcode-provider-sync；zcode 引擎读侧 = merge(真实 ~/.zcode/v2/provider_config.json, 副本)，
 * 真实条目同 id 优先）。本枝把 provider 实例（provider-instances.json）按 id 1:1 纳入该映射。
 *
 * 流程（真实宿主 + 真实引擎代码，零 mock）：
 *   1. 预置（C）：provider-instances.json 三条实例——anthropic-2（凭据 K2）、anthropic-3（凭据 K3，
 *      enabled:false）、anthropic-4（无凭据）；
 *   2. 触发（B）：实例变更 write-through（config.providerInstances.update → provider-message-handler
 *      mirrorAfterMutation，与启动同步同源同实现）重跑镜像；
 *   3. 断言副本（C）：含 anthropic-2 条目且 key = provider-instances.json 的 K2（本 case 核心断言）；
 *      模型清单 = anthropic 编译期快照集；停用实例（R1）与无凭据实例不产条目；
 *   4. 对账（B/C）：setEnabled(anthropic-3, true) → 副本新增该条目（key = K3）；delete(anthropic-2) →
 *      副本按 id 1:1 移除（api.md 删除链步骤 ⑦），其余条目不受影响；
 *   5. B：session.getSubagentEngineConfig 的 engineModels.zcode 含实例模型（zcode 会话可选实例模型）；
 *   6. zcode 侧（环境事实门控，决策 K3）：zcode 引擎校验链（packages/zcode-subagent-cli preparer，
 *      真实消费方代码）读 merge(真实, 副本) 视图——listZcodeModels 含实例模型、实例模型 ref 可解析、
 *      视图内实例条目 key 与 provider-instances.json 一致。
 *
 * degraded 收敛（K3）：验收环境无 zcode CLI（环境事实 = 引擎内建目录定位失败，与 preparer
 * locateZcodeBuiltinCatalog 同判据：ZCODE_BUILTIN_PROVIDER_CONFIG_FILE 与 runtime/provider 扫描
 * 均未命中）→ 步骤 1-5 照常断言（不依赖 zcode 在场），步骤 6 登记 uncovered → runner
 * verdict=degraded（exit 0；--strict 才非零）。CLI 在场但镜像缺实例条目 → 断言失败 → fail。
 *
 * 等待语义：镜像重跑是 reply 之后的 fire-and-forget，副本收敛以文件内容为事实信号做条件等待
 * （每轮重读副本重算判定，不做时间窗猜测——ADR-0190）；超时只是放弃等待的上界，不是判定依据。
 * 真实 ~/.zcode 文件只进 merge 计算，不进证据附件（含用户真实凭据）。
 */
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { addEnabledPatterns, instancesFilePath, readJsonIfExists, seedInstancesFile } from '../lib/pinst-common.mjs'

const require = createRequire(import.meta.url)
/** anthropic 编译期定义集（后缀实例模型清单 = getBaseDefinitionModels，G8）。 */
const ANTHROPIC_SNAPSHOT_MODELS = (() => {
  const data = require('../../../packages/runtime/src/generated/builtin-providers.json')
  return (data.providers ?? []).find((p) => p.id === 'anthropic')?.models?.map((m) => m.id) ?? []
})()

/**
 * zcode 引擎校验链模块（真实消费方代码）。workspace 形态源码经 Node 类型剥离原生加载
 * （包内 import 带 .ts 后缀；scripts/usage-ledger 探针同形态）——本 case 只取其读侧函数
 * （副本路径公式 / 内建目录定位 / merge 视图 / 清单与 ref 校验），不启动引擎进程。
 */
const ENGINE_PREPARER_URL = pathToFileURL(
  path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'packages', 'zcode-subagent-cli', 'src', 'preparer.ts'),
).href

const BASE = 'anthropic'
const SUFFIX_ID = 'anthropic-2'
const DISABLED_ID = 'anthropic-3'
const KEYLESS_ID = 'anthropic-4'
const KEY_SUFFIX = 'pinst-b3-key-suffix'
const KEY_DISABLED = 'pinst-b3-key-disabled'
const RENAMED = 'pinst-b3 工作号'
const PROBE_MODEL = [...ANTHROPIC_SNAPSHOT_MODELS].sort()[0] // 快照集确定性首模型（ref 解析探针，对目录改名免疫）
/** SDK 引擎数据目录 env（preparer 以它定位 taiji 同步副本；缺 env = 回落真实文件，读不到副本）。 */
const ENGINE_DATA_DIR_ENV = 'TAIJI_AGENT_DATA_DIR'

/** 副本 providerRules 条目查找。 */
const ruleOf = (rules, id) => rules.find((r) => r?.providerId === id)

/**
 * 条件等待副本满足 predicate（事实信号 = 文件内容；每轮重读重算）。
 * 返回最后一次读到的 rules；hit=false 表示到上界仍未满足（断言由调用方写）。
 */
async function pollCopyRules(copyPath, predicate, { timeoutMs = 20_000, intervalMs = 200 } = {}) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const copy = readJsonIfExists(copyPath)
    const rules = copy?.config?.providerConfigRules?.providerRules ?? []
    if (copy !== undefined && predicate(rules)) return { hit: true, rules }
    if (Date.now() >= deadline) return { hit: false, rules }
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
}

/** provider-instances.json 内某实例的凭据原值（「key 与 provider-instances.json 一致」的比对基准）。 */
const storedApiKeyOf = (dataDir, id) =>
  (readJsonIfExists(instancesFilePath(dataDir))?.instances ?? []).find((i) => i.id === id)?.apiKey

const idsBrief = (rules) => `[${rules.map((r) => r?.providerId).join(',')}]`

export const meta = {
  id: 'pinst-zcode-mirror',
  priority: 'P0',
  title: 'B3 zcode 镜像包含实例：预置实例 → 触发同步 → zcode 侧清单含实例条目且 key 与 provider-instances.json 一致',
  covers: ['settings.provider'],
  requires: ['faux'],
  estimateSec: 120,
  faux: {
    responses: [{ text: 'pinst-b3-zcode-mirror-ok', stopReason: 'stop' }],
  },
  provable: [
    'C：预置实例 + 触发同步后，镜像副本含 anthropic-2 条目，key = provider-instances.json 该实例凭据',
    'C：实例条目模型清单 = anthropic 编译期快照集；协议 / 端点 = base（anthropic-messages / api.anthropic.com）；展示名 = 实例 name',
    'C：停用实例（enabled:false，R1）与无凭据实例不产条目',
    'C：setEnabled(true) 后副本新增该实例条目；delete 后副本按 id 1:1 移除，其余条目不受影响（删除链步骤 ⑦）',
    'B：session.getSubagentEngineConfig 的 engineModels.zcode 含实例模型、不含已删实例模型',
    'zcode 侧：引擎校验链 merge(真实, 副本) 视图含实例模型、实例模型 ref 可解析、视图内条目 key 与 provider-instances.json 一致',
  ],
  notProvable: [
    'zcode CLI 进程内 Provider Registry 的实际装载（需真实 zcode app-server 会话；本 case 以引擎校验链的 merge 视图为 zcode 侧清单的可观察面——校验链与 CLI Registry 读同一视图，preparer readPersonalProviderView 头注释）',
  ],
}

/** 预置实例（隔离数据目录内写盘）+ 触发实例变更 write-through（顺带把 anthropic-2 改展示名）。 */
async function seedAndTrigger({ protocol, ev, dataDir }) {
  seedInstancesFile(dataDir, [
    { id: SUFFIX_ID, instanceOf: BASE, apiKey: KEY_SUFFIX },
    { id: DISABLED_ID, instanceOf: BASE, apiKey: KEY_DISABLED, enabled: false },
    { id: KEYLESS_ID, instanceOf: BASE },
  ])
  addEnabledPatterns(dataDir, [`${SUFFIX_ID}/*`, `${DISABLED_ID}/*`, `${KEYLESS_ID}/*`])
  ev.step({ step: 'seed', channel: 'C', exitCode: 0, stats: { instances: 3, base: BASE } })

  const update = await protocol.call(
    'config.providerInstances.update',
    { providerId: SUFFIX_ID, name: RENAMED },
    { timeoutMs: 60_000 },
  )
  ev.step({ step: 'trigger.update', channel: 'B', exitCode: 0, stats: { providerId: update?.providerId } })
}

/** 副本条目在场与凭据一致断言。 */
function assertSuffixRulePresence(ev, dataDir, first, suffixRule) {
  ev.assert('C: 触发同步后镜像副本含 anthropic-2 实例条目', first.hit, {
    channel: 'C',
    expected: `providerRules 含 providerId='${SUFFIX_ID}'`,
    actual: first.hit ? '含' : `条件等待 20s 未出现；副本条目 ${idsBrief(first.rules)}`,
  })
  const storedSuffixKey = storedApiKeyOf(dataDir, SUFFIX_ID)
  ev.assert('C: anthropic-2 条目 key 与 provider-instances.json 该实例凭据一致', suffixRule?.config?.access?.apiKey === storedSuffixKey, {
    channel: 'C',
    expected: `access.apiKey = provider-instances.json apiKey（${storedSuffixKey === undefined ? '缺失' : '已落盘'}）`,
    actual: suffixRule === undefined ? '条目不存在' : `一致=${suffixRule?.config?.access?.apiKey === storedSuffixKey}`,
  })
}

/** 副本条目形状断言（展示名 + 模型集 + 协议端点）。 */
function assertSuffixRuleShape(ev, suffixRule) {
  ev.assert('C: anthropic-2 展示名 = 实例 name（镜像 providerName）', suffixRule?.providerName === RENAMED, {
    channel: 'C',
    expected: RENAMED,
    actual: String(suffixRule?.providerName),
  })
  ev.assert('C: anthropic-2 模型清单 = anthropic 编译期定义集（G8：后缀实例模型集 = 定义集）',
    JSON.stringify(suffixRule?.config?.personalModelIds) === JSON.stringify(ANTHROPIC_SNAPSHOT_MODELS)
      && JSON.stringify(suffixRule?.config?.modelOrder) === JSON.stringify(ANTHROPIC_SNAPSHOT_MODELS), {
    channel: 'C',
    expected: `personalModelIds = modelOrder = 快照 ${ANTHROPIC_SNAPSHOT_MODELS.length} 条`,
    actual: `personalModelIds=${suffixRule?.config?.personalModelIds?.length ?? 0} modelOrder=${suffixRule?.config?.modelOrder?.length ?? 0} snapshot=${ANTHROPIC_SNAPSHOT_MODELS.length}`,
  })
  ev.assert('C: anthropic-2 协议 / 端点 = base（anthropic-messages / https://api.anthropic.com）',
    suffixRule?.config?.api?.type === 'anthropic-messages' && suffixRule?.config?.api?.baseUrl === 'https://api.anthropic.com', {
    channel: 'C',
    expected: 'anthropic-messages @ https://api.anthropic.com',
    actual: `${String(suffixRule?.config?.api?.type)} @ ${String(suffixRule?.config?.api?.baseUrl)}`,
  })
}

/** 副本排除面与权限断言（停用 / 无凭据不产条目 + 0600）。 */
function assertCopyExclusions(ev, first, copyPath) {
  ev.assert('C: 停用实例 anthropic-3 不产条目（R1：enabled:false = 注册层过滤的镜像面同款）', ruleOf(first.rules, DISABLED_ID) === undefined, {
    channel: 'C',
    expected: `副本不含 ${DISABLED_ID}`,
    actual: idsBrief(first.rules),
  })
  ev.assert('C: 无凭据实例 anthropic-4 不产条目', ruleOf(first.rules, KEYLESS_ID) === undefined, {
    channel: 'C',
    expected: `副本不含 ${KEYLESS_ID}`,
    actual: idsBrief(first.rules),
  })
  const copyMode = first.hit ? fs.statSync(copyPath).mode & 0o777 : null
  ev.assert('C: 副本权限 0600（含明文凭据）', copyMode === 0o600, {
    channel: 'C',
    expected: '0600',
    actual: copyMode === null ? '副本不存在' : copyMode.toString(8),
  })
}

/** 副本核心断言（实例条目 + key 一致 + 名字/模型集/端点 + 停用/无凭据不产条目 + 0600）。 */
async function assertCopyEntry({ ev, dataDir }, copyPath) {
  const first = await pollCopyRules(copyPath, (rules) => ruleOf(rules, SUFFIX_ID) !== undefined)
  const suffixRule = ruleOf(first.rules, SUFFIX_ID)
  ev.attach('b3-copy-after-trigger', { ids: first.rules.map((r) => r?.providerId), suffixRule })
  assertSuffixRulePresence(ev, dataDir, first, suffixRule)
  assertSuffixRuleShape(ev, suffixRule)
  assertCopyExclusions(ev, first, copyPath)
}

/** preparer env 窗口内读 zcode 引擎视图（list / resolve / merge key），返回取证数据。 */
function readZcodeEngineView(engine, copyPath, dataDir, presentId) {
  // preparer 以 env 定位 taiji 同步副本——窗口内指向本隔离数据目录，用完恢复
  const previous = process.env[ENGINE_DATA_DIR_ENV]
  process.env[ENGINE_DATA_DIR_ENV] = dataDir
  try {
    const listed = engine.listZcodeModels()
    let resolvedRef
    let resolveError
    try {
      resolvedRef = engine.resolveZcodeModelRef(`${presentId}/${PROBE_MODEL}`)
    } catch (e) {
      resolveError = e
    }
    const realJson = readJsonIfExists(engine.defaultPersonalProviderConfigPath())
    const merged = engine.mergePersonalProviderConfig(realJson, readJsonIfExists(copyPath))
    const mergedKey = (merged?.config?.providerConfigRules?.providerRules ?? []).find((r) => r?.providerId === presentId)?.config?.access?.apiKey
    return { listed, resolvedRef, resolveError, mergedKey }
  } finally {
    if (previous === undefined) delete process.env[ENGINE_DATA_DIR_ENV]
    else process.env[ENGINE_DATA_DIR_ENV] = previous
  }
}

/** zcode 侧断言（引擎校验链读 merge 视图）：presentId = 应在视图的实例（providerName = 其镜像展示名）；absentId = 应已移除的实例。 */
function assertZcodeSide(engine, copyPath, ctx, presentId, providerName, absentId) {
  const { ev, dataDir } = ctx
  const { listed, resolvedRef, resolveError, mergedKey } = readZcodeEngineView(engine, copyPath, dataDir, presentId)
  const presentModels = listed.filter((m) => m.id.startsWith(`${presentId}/`))
  const absentModels = listed.filter((m) => m.id.startsWith(`${absentId}/`))
  ev.step({ step: 'zcode.consumer', channel: 'B', exitCode: 0, stats: { listed: listed.length, presentId, presentModels: presentModels.length } })
  ev.assert(`zcode 侧：引擎校验链清单（merge(真实, 副本) 视图）含 ${presentId} 实例模型全集`,
    JSON.stringify(presentModels.map((m) => m.id.slice(presentId.length + 1))) === JSON.stringify(ANTHROPIC_SNAPSHOT_MODELS), {
    channel: 'B',
    expected: `${presentId}/<快照 ${ANTHROPIC_SNAPSHOT_MODELS.length} 条>`,
    actual: `${presentModels.length} 条`,
  })
  ev.assert(`zcode 侧：${presentId} 镜像展示名进清单（每条 name =「${providerName} · <模型>」）`,
    presentModels.length > 0 && presentModels.every((m) => m.name === `${providerName} · ${m.id.slice(presentId.length + 1)}`), {
    channel: 'B',
    expected: `name = ${providerName} · <model>`,
    actual: String(presentModels[0]?.name),
  })
  ev.assert(`zcode 侧：实例模型 ref 可解析（${presentId}/${PROBE_MODEL}，zcode 会话可选实例模型）`,
    resolvedRef === `${presentId}/${PROBE_MODEL}`, {
    channel: 'B',
    expected: `${presentId}/${PROBE_MODEL}`,
    actual: resolveError ? `ZcodePrepareError: ${resolveError.message.slice(0, 200)}` : String(resolvedRef),
  })
  ev.assert(`zcode 侧：视图内 ${presentId} 条目 key 与 provider-instances.json 一致`, mergedKey === storedApiKeyOf(dataDir, presentId), {
    channel: 'C',
    expected: 'merge 视图条目 apiKey = provider-instances.json apiKey',
    actual: `一致=${mergedKey === storedApiKeyOf(dataDir, presentId)}`,
  })
  ev.assert(`zcode 侧：${absentId} 不在视图（按 id 1:1 移除 / 未启用）`, absentModels.length === 0, {
    channel: 'B',
    expected: `0 条 ${absentId}/* 模型`,
    actual: `${absentModels.length} 条`,
  })
}

/** R1 启用：setEnabled(true) 后副本新增该实例条目（key 一致 + 缺省展示名派生）。 */
async function assertEnableFlow({ protocol, ev, dataDir }, copyPath) {
  const enable = await protocol.call(
    'config.providerInstances.setEnabled',
    { providerId: DISABLED_ID, enabled: true },
    { timeoutMs: 60_000 },
  )
  ev.step({ step: 'setEnabled', channel: 'B', exitCode: 0, stats: { providerId: enable?.providerId } })
  const enabled = await pollCopyRules(copyPath, (rules) => ruleOf(rules, DISABLED_ID) !== undefined)
  const enabledRule = ruleOf(enabled.rules, DISABLED_ID)
  ev.assert('C: setEnabled(true) 后副本新增 anthropic-3 实例条目，key 与 provider-instances.json 一致',
    enabled.hit && enabledRule?.config?.access?.apiKey === storedApiKeyOf(dataDir, DISABLED_ID), {
    channel: 'C',
    expected: `含 ${DISABLED_ID} 且 key 一致`,
    actual: enabled.hit ? `含；一致=${enabledRule?.config?.access?.apiKey === storedApiKeyOf(dataDir, DISABLED_ID)}` : `条件等待 20s 未出现；副本条目 ${idsBrief(enabled.rules)}`,
  })
  ev.assert('C: 启用后 anthropic-3 展示名缺省派生 = base 模板名 + 后缀', enabledRule?.providerName === 'Anthropic-3', {
    channel: 'C',
    expected: 'Anthropic-3',
    actual: String(enabledRule?.providerName),
  })
}

/** 删除链步骤 ⑦：副本按 id 1:1 移除，实例文件同步移除。 */
async function assertDeleteChain({ protocol, ev, dataDir }, copyPath) {
  const del = await protocol.call('config.providerInstances.delete', { providerId: SUFFIX_ID }, { timeoutMs: 60_000 })
  ev.step({ step: 'delete', channel: 'B', exitCode: 0, stats: { providerId: del?.providerId, deleted: del?.deleted } })
  const removed = await pollCopyRules(copyPath, (rules) => ruleOf(rules, SUFFIX_ID) === undefined)
  ev.attach('b3-copy-after-delete', { ids: removed.rules.map((r) => r?.providerId) })
  ev.assert('C: 删除后副本按 id 1:1 移除 anthropic-2（删除链步骤 ⑦），anthropic-3 保留', removed.hit && ruleOf(removed.rules, DISABLED_ID) !== undefined, {
    channel: 'C',
    expected: `不含 ${SUFFIX_ID}，仍含 ${DISABLED_ID}`,
    actual: `副本条目 ${idsBrief(removed.rules)}`,
  })
  const storedAfterDelete = (readJsonIfExists(instancesFilePath(dataDir))?.instances ?? []).map((i) => i.id)
  ev.assert('C: provider-instances.json 已无 anthropic-2（删除链步骤 ①）', !storedAfterDelete.includes(SUFFIX_ID), {
    channel: 'C',
    expected: `instances 不含 ${SUFFIX_ID}`,
    actual: `[${storedAfterDelete.join(',')}]`,
  })
}

/** B：引擎模型清单派生（engineModels.zcode 含启用实例全集、不含已删实例）。 */
async function assertEngineModels({ protocol, ev }) {
  const engineConfig = await protocol.call('session.getSubagentEngineConfig', {}, { timeoutMs: 60_000 })
  const zcodeModels = (engineConfig?.engineModels?.zcode ?? []).map((m) => m.id)
  const liveIds = zcodeModels.filter((id) => id.startsWith(`${DISABLED_ID}/`)).map((id) => id.slice(DISABLED_ID.length + 1))
  ev.step({ step: 'session.getSubagentEngineConfig', channel: 'B', exitCode: 0, stats: { zcodeModels: zcodeModels.length, instanceModels: liveIds.length } })
  ev.assert('B: engineModels.zcode 含 anthropic-3 实例模型全集（= 快照集）', JSON.stringify(liveIds) === JSON.stringify(ANTHROPIC_SNAPSHOT_MODELS), {
    channel: 'B',
    expected: `${DISABLED_ID}/<快照 ${ANTHROPIC_SNAPSHOT_MODELS.length} 条>`,
    actual: `${liveIds.length} 条`,
  })
  ev.assert('B: engineModels.zcode 不含已删实例 anthropic-2 模型', !zcodeModels.some((id) => id.startsWith(`${SUFFIX_ID}/`)), {
    channel: 'B',
    expected: `0 条 ${SUFFIX_ID}/*`,
    actual: `${zcodeModels.filter((id) => id.startsWith(`${SUFFIX_ID}/`)).length} 条`,
  })
}

export async function run(ctx) {
  const { ev, log, dataDir } = ctx
  const gotchas = [
    'enabledModels 白名单是 faux 装配的副作用——不追加 `<id>/*` pattern 时实例被白名单整组过滤（deriveEnabled），镜像按 provider-disabled 跳过',
    'zcode 侧同 id 让位：真实 ~/.zcode 配置已有同名条目时 pi 映射让位（⑥ yield-to-zcode），副本不含该 id——本 case 用递增序号形态 id，真实配置出现同名的概率可忽略',
  ]

  // 真实引擎读侧函数（内建目录定位同时是 K3 的环境事实门）
  const engine = await import(ENGINE_PREPARER_URL)
  const builtinCatalogPath = engine.locateZcodeBuiltinCatalog()
  const copyPath = engine.piSyncedProviderConfigPath(dataDir)
  ev.step({ step: 'zcode.env', channel: 'C', exitCode: 0, stats: { builtinCatalogPath: builtinCatalogPath ?? null, copyPath } })

  await seedAndTrigger(ctx)

  // ── 3. 副本断言（核心：实例条目 + key 一致） ──────────────────────
  await assertCopyEntry(ctx, copyPath)

  const uncovered = []
  if (builtinCatalogPath === undefined) {
    // K3：环境无 zcode CLI——zcode 侧消费面不可证，登记 uncovered（runner → degraded，exit 0）
    ev.attach('b3-zcode-cli-absent', {
      builtinCatalog: null,
      hint: 'ZCODE_BUILTIN_PROVIDER_CONFIG_FILE 与 ~/.zcode/v2/runtime/provider 扫描均未命中 zcode-builtin.json',
    })
    uncovered.push('zcode 侧消费面（引擎校验链 merge(真实, 副本) 视图含实例条目 / 实例模型 ref 可解析）：环境无 zcode CLI（内建目录定位失败）')
  }

  if (builtinCatalogPath !== undefined) assertZcodeSide(engine, copyPath, ctx, SUFFIX_ID, RENAMED, DISABLED_ID)

  await assertEnableFlow(ctx, copyPath)
  await assertDeleteChain(ctx, copyPath)
  await assertEngineModels(ctx)

  // ── 6. zcode 侧终态：启用后的实例在视图、已删实例不在 ─────────────
  if (builtinCatalogPath !== undefined) assertZcodeSide(engine, copyPath, ctx, DISABLED_ID, 'Anthropic-3', SUFFIX_ID)

  log(uncovered.length > 0
    ? `B3 完成（degraded）：runtime 侧镜像断言全过；zcode 侧消费面未覆盖——${uncovered.join('；')}`
    : 'B3 完成：实例条目进镜像副本 + key 一致 + 启停/删除对账 + zcode 侧消费面断言全过')
  return uncovered.length > 0 ? { uncovered, gotchas } : { gotchas }
}
