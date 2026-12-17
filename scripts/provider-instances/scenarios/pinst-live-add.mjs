/**
 * T6 pinst-live-add —— 生效时机（acceptance trunk T6；R-c / K1 语义）。
 *
 * 装配：faux（零 token）。运行中经设置页写侧通道（config.providerInstances.create RPC——
 * 与设置页同一 handler）新增实例 → 新建 session 后 model.list ⊇ 编译期快照基线（同 id
 * 实例行模型集 = 快照 ⊕ pi store overlay——G8；pi 工厂期注册在新 pi 进程生效；runtime
 * 聚合读每次读盘即时）。
 * K1 语义：旧会话保持工厂期快照（不要求可见，不做改写断言——gotchas 登记）。
 */
import { createRequire } from 'node:module'

import {
  authFilePath,
  getProviders,
  instancesFilePath,
  modelIdsByProvider,
  modelsFilePath,
  pollModelList,
  providerRow,
  readJsonIfExists,
  INSTANCE_LIB_URL,
} from '../lib/pinst-common.mjs'

const require = createRequire(import.meta.url)
/** anthropic 编译期快照模型集——定义集与 pi 可执行集的共同地板（getBaseDefinitionModels / getPiExecutableCatalogModels 同源；快照 ⊆ 快照 ⊕ pi store overlay）。 */
const ANTHROPIC_SNAPSHOT_MODELS = (() => {
  const data = require('../../../packages/runtime/src/generated/builtin-providers.json')
  return (data.providers ?? []).find((p) => p.id === 'anthropic')?.models?.map((m) => m.id) ?? []
})()

const BASE = 'anthropic'
const KEY = 'pinst-t6-key-live'

export const meta = {
  id: 'pinst-live-add',
  priority: 'P0',
  title: 'T6 生效时机：运行中新增实例 → 新建 session 的 model.list 可见（K1：旧会话不要求）',
  covers: ['settings.provider', 'model.list', 'model.live-sync'],
  requires: ['faux'],
  estimateSec: 150,
  faux: {
    responses: [{ text: 'pinst-t6-live-add-ok', stopReason: 'stop' }],
  },
  provable: [
    '运行中 create 成功（reply providerId=anthropic——三源未占用沿用 base id）',
    '新建 session 后 model.list(anthropic) ⊇ 编译期快照基线（条件轮询；同 id 实例行 = 快照 ⊕ pi store overlay，对目录改名与 overlay 注入双重免疫）',
    '旧 session 仍可发消息（工厂期快照不塌陷——K1 语义的行为面）',
    'C：实例定义只落 provider-instances.json，零 pi 文件写入',
  ],
  notProvable: ['旧会话模型弹层立即出现新实例（K1 裁决：旧会话保持工厂期快照，不要求）'],
}

/** 默认模型绑定读用条件轮询（pi spawn 需要时间——单次读会拿到 undefined，agg-neighbor 先例同款坑）。 */
async function bindModel(protocol, ev, sid, expected, label) {
  const deadline = Date.now() + 20_000
  let modelId = null
  for (;;) {
    modelId = (await protocol.call('session.getState', { sessionId: sid }, { timeoutMs: 60_000 }))?.modelId ?? null
    if (modelId === expected) break
    if (Date.now() >= deadline) break
    await new Promise((r) => setTimeout(r, 500))
  }
  ev.assert(`B: ${label} 默认模型绑定 ${expected}`, modelId === expected, {
    channel: 'B',
    expected,
    actual: String(modelId),
  })
  return modelId
}

/** 基线：无实例行 + 旧会话（实例不在场时创建，faux 绑定）+ model.list 无 anthropic。 */
async function assertBaseline(ctx) {
  const { protocol, ev } = ctx
  const baseline = await getProviders(protocol)
  ev.assert('基线：无 anthropic 实例行', !providerRow(baseline, BASE), {
    channel: 'B',
    expected: '无',
    actual: `ids=${(baseline.providers ?? []).map((p) => p.id).join(',')}`,
  })
  const old = await protocol.call('session.create', { cwd: ctx.repo, label: 'pinst-live-add-old' }, { timeoutMs: 120_000 })
  await bindModel(protocol, ev, old.session?.id, 'faux/faux-1', '旧 session')
  const mlBefore = await protocol.call('model.list', {}, { timeoutMs: 60_000 })
  ev.assert('B: 新增前 model.list 无 anthropic 模型', (modelIdsByProvider(mlBefore).get(BASE) ?? []).length === 0, {
    channel: 'B',
    expected: 'anthropic 模型集为空',
    actual: `count=${(modelIdsByProvider(mlBefore).get(BASE) ?? []).length}`,
  })
  return old
}

/** 运行中新增实例（设置页写侧通道）。 */
async function createLiveInstance({ protocol, ev }) {
  const reply = await protocol.call('config.providerInstances.create', { instanceOf: BASE, apiKey: KEY }, { timeoutMs: 60_000 })
  ev.assert('B: 运行中 create 成功且 id 沿用 base id', reply.providerId === BASE, {
    channel: 'B',
    expected: `providerId='${BASE}'`,
    actual: String(reply.providerId),
  })
  ev.step({ step: 'live-create', channel: 'B', exitCode: 0, stats: { providerId: reply.providerId } })
}

/** 新建 session → model.list ⊇ base 模型集基线。 */
async function assertFreshSessionSuperset(ctx) {
  const { protocol, ev } = ctx
  // 本装配 base 无凭据，创建前 model.list(anthropic) 为空（上行断言面）——基线取 runtime
  // 同源的编译期快照集（定义集地板，T2/B3 同源文件）：create 沿用 base id = 同 id 实例，
  // 实例行模型集 = 快照 ⊕ pi store overlay ⊇ 快照，超集判定对目录改名与 overlay 注入双重免疫。
  const baseModelIds = ANTHROPIC_SNAPSHOT_MODELS
  const fresh = await protocol.call('session.create', { cwd: ctx.repo, label: 'pinst-live-add-new' }, { timeoutMs: 120_000 })
  await bindModel(protocol, ev, fresh.session?.id, 'faux/faux-1', '新建 session')
  const ml = await pollModelList(protocol, (m) => {
    const live = modelIdsByProvider(m).get(BASE) ?? []
    return baseModelIds.every((id) => live.includes(id))
  })
  const liveModels = modelIdsByProvider(ml ?? { models: [] }).get(BASE) ?? []
  const supersetOk = baseModelIds.every((id) => liveModels.includes(id))
  ev.assert('B: 新建 session 后 model.list(anthropic) ⊇ 编译期快照基线（同 id 实例行 = 快照 ⊕ pi store overlay，工厂期注册生效）', supersetOk, {
    channel: 'B',
    expected: `⊇ 基线 ${baseModelIds.length} 条（编译期快照）`,
    actual: `live=${liveModels.length} 基线=${baseModelIds.length} 超集=${supersetOk}${liveModels.length > 0 ? `；[${liveModels.slice(0, 6).join(',')}…]` : '；轮询 20s 未出现'}`,
  })
}

/** 旧会话行为面：仍可发消息（工厂期快照不塌陷）。 */
async function assertOldSessionAlive(ctx, old) {
  const { protocol, ev, dataDir } = ctx
  const sid = old.session?.id
  // session 级帧只推给订阅者（runtime 订阅模型）——发消息前先 subscribe，否则 message.complete 永远进不了事件队列
  await protocol.subscribe(sid, { timeoutMs: 30_000 })
  await protocol.send(sid, '旧会话存活探针')
  let endEvt = null
  try {
    endEvt = await protocol.waitTurnEnd(sid, { timeoutMs: 60_000 })
  } catch (e) {
    // 失败取证：pi 日志尾（数据目录随 runner 清理，先抢救到证据再判失败）
    const { readPiLogs } = await import(INSTANCE_LIB_URL)
    const piLogs = readPiLogs(dataDir)
    ev.attach('pi-logs-on-waittimeout', String(piLogs).slice(-3000))
    throw e
  }
  ev.assert('B: 旧 session 仍可完成一轮回复（K1 快照行为面）', endEvt?.type === 'message.complete', {
    channel: 'B',
    expected: 'message.complete',
    actual: `type=${endEvt?.type}`,
  })
}

/** C：零 pi 文件写入（实例定义只落 provider-instances.json）。 */
function assertZeroPiWrites({ ev, dataDir }) {
  const file = readJsonIfExists(instancesFilePath(dataDir))
  ev.assert('C: 实例定义落 provider-instances.json（恰 1 条）', Array.isArray(file?.instances) && file.instances.length === 1, {
    channel: 'C',
    expected: '1 条',
    actual: `${file?.instances?.length} 条`,
  })
  const modelKeys = Object.keys(readJsonIfExists(modelsFilePath(dataDir))?.providers ?? {})
  const authKeys = Object.keys(readJsonIfExists(authFilePath(dataDir)) ?? {})
  ev.assert('C: models.json/auth.json 无实例条目', !modelKeys.includes(BASE) && !authKeys.includes(BASE), {
    channel: 'C',
    expected: '无 anthropic 键',
    actual: `models=[${modelKeys.join(',')}] auth=[${authKeys.join(',')}]`,
  })
}

export async function run(ctx) {
  const { log } = ctx
  const gotchas = [
    '「经设置页新增」= 设置页写侧通道（config.providerInstances.create 与设置页同一 runtime handler）；设置页渲染面归 T2',
    'K1 语义（已裁决）：运行中新增实例对旧 session 不要求可见——本剧本不断言旧会话弹层内容',
  ]

  const old = await assertBaseline(ctx)
  await createLiveInstance(ctx)
  await assertFreshSessionSuperset(ctx)
  await assertOldSessionAlive(ctx, old)
  assertZeroPiWrites(ctx)

  log('T6 完成：运行中新增 → 新会话可见断言全过')
  return { gotchas }
}
