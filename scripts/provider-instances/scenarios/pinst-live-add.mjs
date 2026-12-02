/**
 * T6 pinst-live-add —— 生效时机（acceptance trunk T6；R-c / K1 语义）。
 *
 * 装配：faux（零 token）。运行中经设置页写侧通道（config.providerInstances.create RPC——
 * 与设置页同一 handler）新增实例 → 新建 session 后 model.list 含新实例模型（pi 工厂期
 * 注册在新 pi 进程生效；runtime 聚合读每次读盘即时）。
 * K1 语义：旧会话保持工厂期快照（不要求可见，不做改写断言——gotchas 登记）。
 */
import {
  authFilePath,
  getProviders,
  instancesFilePath,
  modelIdsByProvider,
  modelsFilePath,
  pollModelList,
  providerRow,
  readJsonIfExists,
} from '../lib/pinst-common.mjs'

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
    '新建 session 后 model.list 含实例模型集（条件轮询）',
    '旧 session 仍可发消息（工厂期快照不塌陷——K1 语义的行为面）',
    'C：实例定义只落 provider-instances.json，零 pi 文件写入',
  ],
  notProvable: ['旧会话模型弹层立即出现新实例（K1 裁决：旧会话保持工厂期快照，不要求）'],
}

export async function run(ctx) {
  const { protocol, ev, log, dataDir } = ctx
  const gotchas = [
    '「经设置页新增」= 设置页写侧通道（config.providerInstances.create 与设置页同一 runtime handler）；设置页渲染面归 T2',
    'K1 语义（已裁决）：运行中新增实例对旧 session 不要求可见——本剧本不断言旧会话弹层内容',
  ]

  // ── 基线：旧会话（实例不在场时创建） ─────────────────────
  const baseline = await getProviders(protocol)
  ev.assert('基线：无 anthropic 实例行', !providerRow(baseline, BASE), {
    channel: 'B',
    expected: '无',
    actual: `ids=${(baseline.providers ?? []).map((p) => p.id).join(',')}`,
  })
  const old = await protocol.call('session.create', { cwd: ctx.repo, label: 'pinst-live-add-old' }, { timeoutMs: 120_000 })
  const oldState = await protocol.call('session.getState', { sessionId: old.session?.id }, { timeoutMs: 60_000 })
  ev.assert('B: 旧 session 创建成功（faux/faux-1）', oldState.modelId === 'faux/faux-1', {
    channel: 'B',
    expected: 'modelId=faux/faux-1',
    actual: `model=${oldState.modelId}`,
  })
  const mlBefore = await protocol.call('model.list', {}, { timeoutMs: 60_000 })
  ev.assert('B: 新增前 model.list 无 anthropic 模型', (modelIdsByProvider(mlBefore).get(BASE) ?? []).length === 0, {
    channel: 'B',
    expected: 'anthropic 模型集为空',
    actual: `count=${(modelIdsByProvider(mlBefore).get(BASE) ?? []).length}`,
  })

  // ── 运行中新增实例（设置页写侧通道） ──────────────────────
  const reply = await protocol.call('config.providerInstances.create', { instanceOf: BASE, apiKey: KEY }, { timeoutMs: 60_000 })
  ev.assert('B: 运行中 create 成功且 id 沿用 base id', reply.providerId === BASE, {
    channel: 'B',
    expected: `providerId='${BASE}'`,
    actual: String(reply.providerId),
  })
  ev.step({ step: 'live-create', channel: 'B', exitCode: 0, stats: { providerId: reply.providerId } })

  // ── 新建 session → model.list 含实例模型 ──────────────────
  const fresh = await protocol.call('session.create', { cwd: ctx.repo, label: 'pinst-live-add-new' }, { timeoutMs: 120_000 })
  const freshState = await protocol.call('session.getState', { sessionId: fresh.session?.id }, { timeoutMs: 60_000 })
  ev.assert('B: 新建 session 成功（faux 默认不塌陷）', freshState.modelId === 'faux/faux-1', {
    channel: 'B',
    expected: 'modelId=faux/faux-1',
    actual: `model=${freshState.modelId}`,
  })
  const ml = await pollModelList(protocol, (m) => (modelIdsByProvider(m).get(BASE) ?? []).includes('claude-sonnet-4-5'))
  const liveModels = modelIdsByProvider(ml ?? { models: [] }).get(BASE) ?? []
  ev.assert('B: 新建 session 后 model.list 含实例模型（工厂期注册生效）', liveModels.includes('claude-sonnet-4-5'), {
    channel: 'B',
    expected: "claude-sonnet-4-5 ∈ model.list(providerId='anthropic')",
    actual: liveModels.length > 0 ? `[${liveModels.slice(0, 6).join(',')}…]` : '轮询 20s 未出现',
  })

  // ── 旧会话行为面：仍可发消息（工厂期快照不塌陷） ────────────
  const sid = old.session?.id
  await protocol.send(sid, '旧会话存活探针')
  const endEvt = await protocol.waitTurnEnd(sid, { timeoutMs: 90_000 })
  ev.assert('B: 旧 session 仍可完成一轮回复（K1 快照行为面）', endEvt?.type === 'message.complete', {
    channel: 'B',
    expected: 'message.complete',
    actual: `type=${endEvt?.type}`,
  })

  // ── C：零 pi 文件写入 ────────────────────────────────────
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

  log('T6 完成：运行中新增 → 新会话可见断言全过')
  return { gotchas }
}
