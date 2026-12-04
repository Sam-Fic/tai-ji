/**
 * T4 pinst-delete —— 删除链与隔离（acceptance trunk T4；R-a 防遮蔽 + 无塌陷）。
 *
 * 装配：faux。预置三实例（anthropic / anthropic-2 / anthropic-3）+ auth.json 的 anthropic
 * base 条目与 anthropic-2 残留哨兵（不变量上创建流不写 auth.json，残留 = 手工编辑形态，
 * 验证删除链步骤②「防御性残留清理」）+ extras providers.json 的 anthropic-2 条目
 * （验证步骤③ extras 清理）+ enabledModels 三条 pattern（验证步骤④）。
 *
 * 断言：删 anthropic-2 → 实例文件移除该条；auth.json 无 anthropic-2 残留（R-a）；
 * extras 无该 id；enabledModels pattern 清理；anthropic base 与兄弟实例保留、
 * model.list 目录无塌陷（faux 演员仍在）。
 */
import {
  addAuthEntry,
  addEnabledPatterns,
  addExtrasEntry,
  authFilePath,
  extrasFilePath,
  getProviders,
  instancesFilePath,
  modelIdsByProvider,
  modelsFilePath,
  pollModelList,
  providerRow,
  readJsonIfExists,
  seedInstancesFile,
  settingsFilePath,
} from '../lib/pinst-common.mjs'

const BASE = 'anthropic'
const VICTIM = 'anthropic-2'
const SIBLING = 'anthropic-3'

export const meta = {
  id: 'pinst-delete',
  priority: 'P0',
  title: 'T4 删除链：auth 残留清理 + extras 清理 + base/兄弟实例保留 + 目录无塌陷',
  covers: ['settings.provider', 'model.list'],
  requires: ['faux'],
  estimateSec: 150,
  faux: {
    responses: [{ text: 'pinst-t4-delete-ok', stopReason: 'stop' }],
  },
  provable: [
    '删除 anthropic-2 后 provider-instances.json 只剩 anthropic / anthropic-3',
    'R-a：auth.json 无 anthropic-2 残留条目（预置哨兵残留被防御性清理），anthropic base 条目保留',
    'extras providers.json 的 anthropic-2 条目被清理（删除链步骤③）',
    'enabledModels 白名单 pattern <id>/* 清理（步骤④），兄弟 pattern 保留',
    'config.providers / model.list：无 anthropic-2，anthropic 与 anthropic-3 保留，faux 演员仍在（无塌陷）',
    'session.create 仍成功（行为面无塌陷）',
  ],
  notProvable: [],
}

/** 装配预置：三实例 + base/残留哨兵 auth + extras 条目 + 白名单 pattern。 */
function seedPreset({ ev, dataDir }) {
  seedInstancesFile(dataDir, [
    { id: BASE, instanceOf: BASE, apiKey: 'pinst-t4-key-base' },
    { id: VICTIM, instanceOf: BASE, apiKey: 'pinst-t4-key-victim' },
    { id: SIBLING, instanceOf: BASE, apiKey: 'pinst-t4-key-sibling' },
  ])
  addAuthEntry(dataDir, BASE, 'pinst-t4-base-key')
  addAuthEntry(dataDir, VICTIM, 'pinst-t4-residue-sentinel') // R-a 残留哨兵
  addExtrasEntry(dataDir, VICTIM, { authMethod: 'api_key' })
  addEnabledPatterns(dataDir, [`${BASE}/*`, `${VICTIM}/*`, `${SIBLING}/*`])
  ev.step({ step: 'seed', channel: 'C', exitCode: 0, stats: { instances: 3, victim: VICTIM } })
}

/** 基线：model.list 含 victim 模型（预置生效），auth.json 残留哨兵在位。 */
async function assertBaseline({ protocol, ev, dataDir }) {
  const ml0 = await pollModelList(protocol, (m) => (modelIdsByProvider(m).get(VICTIM) ?? []).length > 0)
  ev.assert('基线：model.list 含 anthropic-2 模型（预置生效）', Boolean(ml0), {
    channel: 'B',
    expected: 'anthropic-2 模型集非空',
    actual: ml0 ? `count=${(modelIdsByProvider(ml0).get(VICTIM) ?? []).length}` : '轮询 20s 未出现',
  })
  const authBefore = readJsonIfExists(authFilePath(dataDir)) ?? {}
  ev.assert('基线：auth.json 有 anthropic-2 残留哨兵（预置在位）', authBefore[VICTIM]?.key === 'pinst-t4-residue-sentinel', {
    channel: 'C',
    expected: '残留哨兵在',
    actual: String(authBefore[VICTIM]?.key ?? '缺'),
  })
}

/** 删除 + 步骤①②③④：实例文件 / auth 残留 / extras / enabledModels pattern 同步清理。 */
async function deleteAndAssertFileChain({ protocol, ev, dataDir }) {
  const del = await protocol.call('config.providerInstances.delete', { providerId: VICTIM }, { timeoutMs: 60_000 })
  ev.step({ step: 'delete', channel: 'B', exitCode: 0, stats: { providerId: del.providerId, deleted: del.deleted } })

  // ① provider-instances.json
  const after = readJsonIfExists(instancesFilePath(dataDir))?.instances ?? []
  ev.assert('C: provider-instances.json 只剩 anthropic 与 anthropic-3', after.length === 2 && after.every((i) => i.id === BASE || i.id === SIBLING), {
    channel: 'C',
    expected: `[${BASE}, ${SIBLING}]`,
    actual: `[${after.map((i) => i.id).join(',')}]`,
  })

  // ② R-a：auth 残留清理 + base 保留
  const authAfter = readJsonIfExists(authFilePath(dataDir)) ?? {}
  ev.assert('C: auth.json 无 anthropic-2 残留条目（R-a 防遮蔽）', !(VICTIM in authAfter), {
    channel: 'C',
    expected: `无 '${VICTIM}' 键`,
    actual: `keys=[${Object.keys(authAfter).join(',')}]`,
  })
  ev.assert('C: anthropic base 凭据条目保留（删除不误伤 base）', authAfter[BASE]?.key === 'pinst-t4-base-key', {
    channel: 'C',
    expected: `anthropic 键保留`,
    actual: String(authAfter[BASE]?.key ?? '缺'),
  })

  // ③ extras 清理
  const extras = readJsonIfExists(extrasFilePath(dataDir)) ?? {}
  ev.assert('C: extras providers.json 无 anthropic-2 条目', !(VICTIM in (extras.providers ?? {})), {
    channel: 'C',
    expected: `providers 无 '${VICTIM}' 键`,
    actual: `keys=[${Object.keys(extras.providers ?? {}).join(',')}]`,
  })

  // ④ enabledModels pattern 清理
  const settings = readJsonIfExists(settingsFilePath(dataDir)) ?? {}
  const enabled = settings.enabledModels ?? []
  ev.assert(
    'C: enabledModels 无 anthropic-2 pattern，兄弟 pattern 保留',
    !enabled.some((p) => p === `${VICTIM}/*` || p.startsWith(`${VICTIM}/`)) && enabled.includes(`${SIBLING}/*`),
    {
      channel: 'C',
      expected: `无 '${VICTIM}/*'，含 '${SIBLING}/*'`,
      actual: `[${enabled.join(',')}]`,
    },
  )
}

/** ⑤ 列表 + model.list 无塌陷（victim 消失，base / 兄弟 / faux 保留）。 */
async function assertListNoCollapse({ protocol, ev }) {
  const reply = await getProviders(protocol)
  ev.assert('B: config.providers 无 anthropic-2 行', !providerRow(reply, VICTIM), {
    channel: 'B',
    expected: '无',
    actual: `ids=${(reply.providers ?? []).map((p) => p.id).join(',')}`,
  })
  // 同 id 实例 + base 凭据并存时聚合出 catalog 与 instance 两行同 id（providerRow 取首条 = catalog 行）
  // ——实例保留断言按 kind='instance' 过滤取行。
  const rowBase = (reply.providers ?? []).find((p) => p.id === BASE && p.kind === 'instance')
  const rowSibling = (reply.providers ?? []).find((p) => p.id === SIBLING && p.kind === 'instance')
  ev.assert('B: anthropic base 与兄弟实例行保留（kind=instance 行各一）', Boolean(rowBase) && Boolean(rowSibling), {
    channel: 'B',
    expected: 'anthropic / anthropic-3 各有 kind=instance 行',
    actual: `anthropic=${rowBase ? 'instance' : '缺'} anthropic-3=${rowSibling ? 'instance' : '缺'}`,
  })
  ev.assert('B: faux 演员行仍在（无塌陷）', Boolean(providerRow(reply, 'faux')), {
    channel: 'B',
    expected: 'faux 行在',
    actual: String(Boolean(providerRow(reply, 'faux'))),
  })
  const ml1 = await pollModelList(protocol, (m) => {
    const by = modelIdsByProvider(m)
    return (by.get(VICTIM) ?? []).length === 0 && (by.get(SIBLING) ?? []).length > 0 && (by.get('faux') ?? []).includes('faux-1')
  })
  const byAfter = modelIdsByProvider(ml1 ?? { models: [] })
  ev.assert('B: model.list 无 anthropic-2、兄弟与 faux 演员仍在（目录无塌陷）', Boolean(ml1), {
    channel: 'B',
    expected: 'victim 空 + sibling 非空 + faux-1 在',
    actual: ml1
      ? `victim=${(byAfter.get(VICTIM) ?? []).length} sibling=${(byAfter.get(SIBLING) ?? []).length} faux=${(byAfter.get('faux') ?? []).length}`
      : '轮询 20s 未收敛',
  })
}

/** ⑥⑦ 行为面 + models.json 零污染复核。 */
async function assertBehaviorAndModelsClean(ctx) {
  const { protocol, ev, dataDir } = ctx
  const created = await protocol.call('session.create', { cwd: ctx.repo, label: 'pinst-delete' }, { timeoutMs: 120_000 })
  const state = await protocol.call('session.getState', { sessionId: created.session?.id }, { timeoutMs: 60_000 })
  ev.assert('B: session.create 仍成功（删除后行为面无塌陷）', state.modelId === 'faux/faux-1', {
    channel: 'B',
    expected: 'modelId=faux/faux-1',
    actual: `model=${state.modelId}`,
  })
  const modelKeys = Object.keys(readJsonIfExists(modelsFilePath(dataDir))?.providers ?? {})
  ev.assert('C: 删除链后 models.json 仍无实例条目', !modelKeys.includes(VICTIM) && !modelKeys.includes(BASE), {
    channel: 'C',
    expected: '无实例键',
    actual: `[${modelKeys.join(',')}]`,
  })
}

export async function run(ctx) {
  const { log } = ctx
  const gotchas = [
    'auth.json 的 anthropic-2 残留是刻意预置（模拟手工编辑残留）——不变量上创建流不会写 auth.json，删除链步骤②是纵深防御',
    'anthropic base 的 auth.json 条目同时是 catalog 候选集预置与「base 凭据不误删」的对照面',
  ]

  seedPreset(ctx)
  await assertBaseline(ctx)
  await deleteAndAssertFileChain(ctx)
  await assertListNoCollapse(ctx)
  await assertBehaviorAndModelsClean(ctx)

  log(`T4 完成：${VICTIM} 删除链全步断言通过`)
  return { gotchas }
}
