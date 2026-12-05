/**
 * T3 pinst-add-flow —— 添加流 id 判定（acceptance trunk T3；D-3 三源占用判定 + 强制递增序号）。
 *
 * 装配：faux（零 token）。无独立新建实例入口（创建时自动判定——已裁决）：
 *   第 1 次对同一内置 provider 触发创建（此时 anthropic 在三源 = 实例清单 ∪ auth.json keys
 *   ∪ models.json providers keys 中未占用）→ id 沿用 base id 'anthropic'；
 *   第 2 次 → id = 'anthropic-2'（强制递增序号形态，不允许自定义后缀——已裁决）。
 * C：provider-instances.json 记录两实例且凭据字段各自独立。
 */
import fs from 'node:fs'

import {
  authFilePath,
  getProviders,
  instancesFilePath,
  modelIdsByProvider,
  modelsFilePath,
  pollModelList,
  providerRow,
  readJsonIfExists,
  settingsFilePath,
} from '../lib/pinst-common.mjs'

const BASE = 'anthropic'
const KEY_1 = 'pinst-t3-key-first'
const KEY_2 = 'pinst-t3-key-second'

export const meta = {
  id: 'pinst-add-flow',
  priority: 'P0',
  title: 'T3 添加流 id 判定：未占用沿用 base id，重复添加生成 anthropic-2 强制递增',
  covers: ['settings.provider', 'model.list'],
  requires: ['faux'],
  estimateSec: 120,
  faux: {
    responses: [{ text: 'pinst-t3-add-flow-ok', stopReason: 'stop' }],
  },
  provable: [
    '首次创建：anthropic 未被三源占用 → id 沿用 base id（reply providerId=anthropic）',
    '第二次创建：id = anthropic-2（baseId-<n> 强制递增序号形态）',
    'C：provider-instances.json 记录两实例且凭据字段各自独立',
    'config.providers 含两实例行；model.list 条件轮询出现实例模型（创建流端到端可见）',
    '创建流顺带维护 enabledModels 白名单 pattern（白名单模式下新实例默认启用）',
  ],
  notProvable: [],
}

async function createInstance(protocol, ev, stepName, payload) {
  const reply = await protocol.call('config.providerInstances.create', payload, { timeoutMs: 60_000 })
  ev.step({ step: stepName, channel: 'B', exitCode: 0, stats: { providerId: reply.providerId } })
  return reply
}

/** 基线：anthropic 三源未占用（providers / auth.json / models.json / 实例文件）。 */
async function assertBaseline({ protocol, ev, dataDir }) {
  const baseline = await getProviders(protocol)
  ev.assert('基线：config.providers 无 anthropic 实例行', !providerRow(baseline, BASE), {
    channel: 'B',
    expected: '无 anthropic 行',
    actual: `ids=${(baseline.providers ?? []).map((p) => p.id).join(',')}`,
  })
  const authKeys = Object.keys(readJsonIfExists(authFilePath(dataDir)) ?? {})
  const modelKeys = Object.keys(readJsonIfExists(modelsFilePath(dataDir))?.providers ?? {})
  ev.assert('基线：anthropic 不在 auth.json / models.json（三源未占用）', !authKeys.includes(BASE) && !modelKeys.includes(BASE), {
    channel: 'C',
    expected: 'auth/models 均无 anthropic',
    actual: `auth=[${authKeys.join(',')}] models=[${modelKeys.join(',')}]`,
  })
  ev.assert('基线：provider-instances.json 不在场', !fs.existsSync(instancesFilePath(dataDir)), {
    channel: 'C',
    expected: '文件不存在',
    actual: fs.existsSync(instancesFilePath(dataDir)) ? '存在' : '不存在',
  })
}

/** 第 1 次创建：id 沿用 base id + 实例文件恰 1 条（id/instanceOf/apiKey 正确）。 */
async function createFirst({ protocol, ev, dataDir }) {
  const r1 = await createInstance(protocol, ev, 'create.first', { instanceOf: BASE, apiKey: KEY_1, name: 'pinst-t3 first' })
  ev.assert('B: 第 1 次创建 id 沿用 base id（reply providerId=anthropic）', r1.providerId === BASE, {
    channel: 'B',
    expected: `providerId='${BASE}'（未占用沿用）`,
    actual: String(r1.providerId),
  })
  const file1 = readJsonIfExists(instancesFilePath(dataDir))
  ev.assert('C: provider-instances.json 恰 1 条实例', Array.isArray(file1?.instances) && file1.instances.length === 1, {
    channel: 'C',
    expected: 'instances.length=1',
    actual: `length=${file1?.instances?.length}`,
  })
  const e1 = file1?.instances?.[0] ?? {}
  ev.assert('C: 首实例字段 = { id=anthropic, instanceOf=anthropic, apiKey, name }', e1.id === BASE && e1.instanceOf === BASE && e1.apiKey === KEY_1, {
    channel: 'C',
    expected: `id/instanceOf='${BASE}' apiKey='${KEY_1}'`,
    actual: JSON.stringify({ id: e1.id, instanceOf: e1.instanceOf, apiKey: e1.apiKey }),
  })
}

/** 第 2 次创建：id = anthropic-2 强制递增 + 两实例凭据各自独立。 */
async function createSecond({ protocol, ev, dataDir }) {
  const r2 = await createInstance(protocol, ev, 'create.second', { instanceOf: BASE, apiKey: KEY_2 })
  ev.assert('B: 第 2 次创建 id = anthropic-2（强制递增序号形态）', r2.providerId === `${BASE}-2`, {
    channel: 'B',
    expected: `providerId='${BASE}-2'`,
    actual: String(r2.providerId),
  })
  const file2 = readJsonIfExists(instancesFilePath(dataDir))
  const two = file2?.instances ?? []
  const k1 = two.find((i) => i.id === BASE)?.apiKey
  const k2 = two.find((i) => i.id === `${BASE}-2`)?.apiKey
  ev.assert('C: 记录两实例且凭据字段各自独立', two.length === 2 && k1 === KEY_1 && k2 === KEY_2 && KEY_1 !== KEY_2, {
    channel: 'C',
    expected: `2 条实例，apiKey 分别为 '${KEY_1}'/'${KEY_2}'`,
    actual: `length=${two.length} k1=${k1} k2=${k2}`,
  })
}

/** B：列表可见 + 白名单 pattern 维护 + model.list 可见。 */
async function assertVisibility({ protocol, ev, dataDir }) {
  const after = await getProviders(protocol)
  const row1 = providerRow(after, BASE)
  const row2 = providerRow(after, `${BASE}-2`)
  ev.assert('B: config.providers 含两实例行（kind=instance）', row1?.kind === 'instance' && row2?.kind === 'instance', {
    channel: 'B',
    expected: "两行 kind='instance'",
    actual: `anthropic=${row1?.kind} anthropic-2=${row2?.kind}`,
  })
  const settings = readJsonIfExists(settingsFilePath(dataDir)) ?? {}
  const enabled = settings.enabledModels ?? []
  ev.assert('C: enabledModels 白名单 pattern 已维护（创建流顺带）', enabled.includes(`${BASE}/*`) && enabled.includes(`${BASE}-2/*`), {
    channel: 'C',
    expected: `enabledModels 含 '${BASE}/*' 与 '${BASE}-2/*'`,
    actual: `enabledModels=[${enabled.join(',')}]`,
  })
  const ml = await pollModelList(protocol, (m) => (modelIdsByProvider(m).get(`${BASE}-2`) ?? []).length > 0)
  ev.assert('B: model.list 条件轮询出现 anthropic-2 模型（创建即端到端可见）', Boolean(ml), {
    channel: 'B',
    expected: 'anthropic-2 模型集非空',
    actual: ml ? `count=${(modelIdsByProvider(ml).get(`${BASE}-2`) ?? []).length}` : '轮询 20s 未出现',
  })
}

export async function run(ctx) {
  const { log } = ctx
  const gotchas = [
    '创建时自动判定 id（无自定义 id 入参——协议无 id 字段，已裁决不允许自定义后缀）',
    '三源占用判定含模板种子的 xiaomi-token-plan-cn（auth.json/models.json 在场）——不影响 anthropic 的占用态',
  ]

  await assertBaseline(ctx)
  await createFirst(ctx)
  await createSecond(ctx)
  await assertVisibility(ctx)

  log('T3 完成：id 判定 + 凭据独立 + 可见性断言全过')
  return { gotchas }
}
