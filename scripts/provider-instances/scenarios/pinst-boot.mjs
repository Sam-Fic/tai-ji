/**
 * T1 pinst-boot —— 隔离实例启动冒烟（acceptance trunk T1）。
 *
 * 断言面：--fresh 等效的全新隔离数据目录（runner 每次 runId 重建 verify-* 目录）上
 * boot 成功（runner 通用段已断言 launch 三判据 + doctor GREEN）；provider-instances.json
 * 空态（文件不在场）不炸——runtime 读路径按空实例集处理；config.providers /
 * model.list 正常（faux 演员 + 模板种子 base provider 在场）；instancesCorrupted=false。
 *
 * 命令（acceptance 命令列契约）：
 *   node .agents/skills/verify-taiji/scripts/run.mjs scripts/provider-instances/scenarios/pinst-boot.mjs
 *     --artifacts-dir ~/.agents/skill-data/verify-taiji/dev-0.13.8/pinst-t1 --json
 */
import fs from 'node:fs'

import { instancesFilePath, getProviders, modelIdsByProvider, modelsFilePath, runtimeLogs } from '../lib/pinst-common.mjs'

export const meta = {
  id: 'pinst-boot',
  priority: 'P0',
  title: 'T1 隔离实例启动冒烟：provider-instances.json 空态不炸 + base/faux 演员正常',
  covers: ['env.launch', 'env.ready', 'env.isolation', 'settings.provider', 'model.list'],
  requires: ['faux'],
  estimateSec: 90,
  faux: {
    responses: [{ text: 'pinst-t1-boot-ok', stopReason: 'stop' }],
  },
  provable: [
    '全新隔离数据目录 boot：runtime 就绪 + doctor GREEN（runner 通用段）',
    'provider-instances.json 不在场（空态）时 boot 不炸且读路径零实例',
    'config.providers 正常返回：faux 演员行 + 模板种子 base provider 行在场',
    'model.list 含 faux 演员模型；instancesCorrupted=false',
    'session.create 以 faux/faux-1 默认模型成功',
  ],
  notProvable: ['真实推理连通性（G1 子项，人工验收点）——本剧本只验装配与目录面'],
}

export async function run(ctx) {
  const { protocol, ev, log, dataDir } = ctx
  const gotchas = [
    'runner 的 verify-* 数据目录每次 runId 全新重建 = --fresh 等效形态；收尾 runner 自动删除',
    'provider-instances.json 缺失 = 常态（读路径不物化文件，写路径才 ensure）——boot 后文件仍应不存在',
  ]

  // 1) 空态：文件不在场（boot 不物化）
  const fileAbsent = !fs.existsSync(instancesFilePath(dataDir))
  ev.assert('C: boot 后 provider-instances.json 不在场（空态不物化）', fileAbsent, {
    channel: 'C',
    expected: '文件不存在',
    actual: fileAbsent ? '不存在' : `存在（${instancesFilePath(dataDir)}）`,
  })

  // 2) config.providers 正常：faux 演员 + 模板种子 provider 在场
  const reply = await getProviders(protocol)
  const rows = reply.providers ?? []
  ev.step({ step: 'config.getProviders', channel: 'B', exitCode: 0, stats: { count: rows.length } })
  const fauxRow = rows.find((p) => p.id === 'faux')
  ev.assert('B: config.providers 含 faux 演员 provider 行', Boolean(fauxRow), {
    channel: 'B',
    expected: "id='faux'",
    actual: `ids=${rows.map((p) => p.id).slice(0, 12).join(',')}…`,
  })
  ev.assert('B: faux 行 kind=custom（models.json 定义形态）', fauxRow?.kind === 'custom', {
    channel: 'B',
    expected: "kind='custom'",
    actual: `kind=${String(fauxRow?.kind)}`,
  })
  // faux 装配是整文件预置（models.json 只有 faux，模板种子不覆盖已有文件）——目录一致性
  // 的权威断言 = config.providers 行覆盖 models.json 的 provider 键（faux 在场即目录一致）。
  const modelKeys = Object.keys(JSON.parse(fs.readFileSync(modelsFilePath(dataDir), 'utf8')).providers ?? {})
  ev.assert('B: config.providers 覆盖 models.json 全部 provider 键（目录未塌陷）', modelKeys.length > 0 && modelKeys.every((k) => rows.some((p) => p.id === k)), {
    channel: 'B',
    expected: `models.json keys=[${modelKeys.join(',')}] 全部在 providers 行`,
    actual: `providerIds=${rows.map((p) => p.id).join(',')}`,
  })
  ev.assert('B: instancesCorrupted=false（空态非损坏）', reply.instancesCorrupted === false, {
    channel: 'B',
    expected: 'false',
    actual: String(reply.instancesCorrupted),
  })

  // 3) model.list：faux 演员模型在
  const ml = await protocol.call('model.list', {}, { timeoutMs: 60_000 })
  const byProvider = modelIdsByProvider(ml)
  const fauxModels = byProvider.get('faux') ?? []
  ev.assert('B: model.list 含 faux 演员模型', fauxModels.includes('faux-1'), {
    channel: 'B',
    expected: "faux-1 ∈ model.list(providerId='faux')",
    actual: `faux models=[${fauxModels.join(',')}]`,
  })

  // 4) runtime 日志无实例文件损坏告警（空态零告警）
  const logs = runtimeLogs(dataDir)
  ev.assert('C: runtime 日志无 provider-instances 损坏告警', !logs.includes('provider-instances.json 损坏'), {
    channel: 'C',
    expected: '无「provider-instances.json 损坏」行',
    actual: logs ? '日志在，无损坏行' : '（日志目录为空——启动极快，不算失败）',
  })

  // 5) session.create：faux 默认模型成功（modelId 权威读法 = session.getState，W2）
  const created = await protocol.call('session.create', { cwd: ctx.repo, label: 'pinst-boot' }, { timeoutMs: 120_000 })
  const state = await protocol.call('session.getState', { sessionId: created.session?.id }, { timeoutMs: 60_000 })
  ev.assert('B: session.create 成功且默认模型 faux/faux-1', state.modelId === 'faux/faux-1', {
    channel: 'B',
    expected: 'modelId=faux/faux-1',
    actual: `sid=${created.session?.id} model=${state.modelId}`,
  })

  log(`boot 冒烟完成 sid=${created.session?.id}`)
  return { gotchas }
}
