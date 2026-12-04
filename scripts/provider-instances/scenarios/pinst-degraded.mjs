/**
 * T7 pinst-degraded —— 损坏 fail-visible（acceptance trunk T7；R-b）。
 *
 * 装配：faux（第一段）。手工写坏 provider-instances.json（截断非法 JSON，字节留样）：
 *   第一段（faux 实例在跑）：instancesCorrupted 置位（config.providers 帧）；实例不出现；
 *   base provider 与 faux 演员正常可用（session.create 成功）；runtime 日志有损坏告警；
 *   UI 设置页呈现 provider-instances-corrupted 提示；原文件字节逐字保留（不清空不隔离）。
 *   第二段：修复文件（合法实例定义）→ 重启 → instancesCorrupted=false、实例行与模型恢复。
 */
import fs from 'node:fs'

import {
  addEnabledPatterns,
  getProviders,
  instancesFilePath,
  modelIdsByProvider,
  pollModelList,
  providerRow,
  readRaw,
  restartInstance,
  runtimeLogs,
  seedInstancesFile,
} from '../lib/pinst-common.mjs'

const BASE = 'anthropic'
const SUFFIX_ID = 'anthropic-2'
/** 截断形态：合法 JSON 的前缀切断（非法 JSON——不是空、不是别的 schema，就是写坏了）。 */
const CORRUPT_BYTES = `{
  "version": 1,
  "instances": [
    { "id": "${SUFFIX_ID}", "instanceOf": "${BASE}", "apiKey": "pinst-t7-sentin`

export const meta = {
  id: 'pinst-degraded',
  priority: 'P0',
  title: 'T7 损坏 fail-visible：instancesCorrupted 置位呈现 + 原文件字节保留 + 修复重启恢复',
  covers: ['settings.provider', 'model.list'],
  requires: ['faux'],
  estimateSec: 240,
  faux: {
    responses: [{ text: 'pinst-t7-degraded-ok', stopReason: 'stop' }],
  },
  provable: [
    '写坏 provider-instances.json 后 config.providers 帧 instancesCorrupted=true（corrupted=false——models.json 未坏）',
    '实例不出现（无实例行），base provider 与 faux 演员正常可用（session.create 成功）',
    'C：原文件字节逐字保留（不清空不 rename 不隔离——含明文凭据文件的原位修复入口）',
    'runtime 日志有损坏告警行（fail-visible）',
    'A：设置页呈现 instancesCorrupted 提示（provider-instances-corrupted）',
    '修复文件 + 重启后 instancesCorrupted=false、实例行与 model.list 模型恢复',
  ],
  notProvable: [],
}

export async function run(ctx) {
  const { protocol, ev, log, dataDir, ui } = ctx
  const gotchas = [
    '损坏写入发生在运行中（等价「手工写坏」）：runtime 读路径每次读盘现查，置位即时；pi 侧工厂期 fail-safe 在重启段覆盖',
    '为什么不隔离副本：本文件含明文凭据，rename 会让用户失去原位修复入口（与 extras-store 隔离先例的刻意差异）',
  ]
  const filePath = instancesFilePath(dataDir)

  // ── 第一段：写坏文件（fail-visible 置位） ──────────────────
  fs.mkdirSync(dataDir, { recursive: true })
  fs.writeFileSync(filePath, CORRUPT_BYTES, 'utf8')
  ev.step({ step: 'corrupt', channel: 'C', exitCode: 0, stats: { bytes: CORRUPT_BYTES.length } })

  const reply = await getProviders(protocol)
  ev.assert('B: instancesCorrupted=true（损坏置位）', reply.instancesCorrupted === true, {
    channel: 'B',
    expected: 'true',
    actual: String(reply.instancesCorrupted),
  })
  ev.assert('B: corrupted=false（models.json 未坏，语义分界）', reply.corrupted === false, {
    channel: 'B',
    expected: 'false',
    actual: String(reply.corrupted),
  })
  ev.assert('B: 实例不出现（损坏按无实例处理）', !providerRow(reply, SUFFIX_ID) && !providerRow(reply, BASE), {
    channel: 'B',
    expected: '无实例行',
    actual: `ids=${(reply.providers ?? []).map((p) => p.id).join(',')}`,
  })
  const fauxRow = providerRow(reply, 'faux')
  ev.assert('B: faux 演员 provider 行仍在（base 面正常）', Boolean(fauxRow), {
    channel: 'B',
    expected: 'faux 行在',
    actual: String(Boolean(fauxRow)),
  })

  // faux 演员正常可用（行为面）
  const created = await protocol.call('session.create', { cwd: ctx.repo, label: 'pinst-degraded' }, { timeoutMs: 120_000 })
  const state = await protocol.call('session.getState', { sessionId: created.session?.id }, { timeoutMs: 60_000 })
  ev.assert('B: 损坏态 session.create 成功（faux/faux-1 默认不塌陷）', state.modelId === 'faux/faux-1', {
    channel: 'B',
    expected: 'modelId=faux/faux-1',
    actual: `model=${state.modelId}`,
  })

  // C：原文件字节保留
  const rawNow = readRaw(filePath) ?? ''
  ev.assert('C: 原文件字节逐字保留（不清空不隔离）', rawNow === CORRUPT_BYTES, {
    channel: 'C',
    expected: `${CORRUPT_BYTES.length} 字节原样`,
    actual: `${rawNow.length} 字节，相等=${rawNow === CORRUPT_BYTES}`,
  })
  ev.assert('C: 无隔离副本产生（.corrupt-* / .bak 不存在）', !fs.readdirSync(dataDir).some((f) => f.startsWith('provider-instances.json.') || f.includes('corrupt')), {
    channel: 'C',
    expected: 'dataDir 根无副本文件',
    actual: `[${fs.readdirSync(dataDir).join(',')}]`,
  })

  // 日志告警（fail-visible）
  const logs = runtimeLogs(dataDir)
  ev.assert('C: runtime 日志有损坏告警行', logs.includes('provider-instances.json 损坏'), {
    channel: 'C',
    expected: "含「provider-instances.json 损坏」",
    actual: logs.includes('provider-instances.json 损坏') ? '有' : '无',
  })

  // A：设置页提示（导航触发 refresh → broadcast → instancesCorrupted 进前端 store）
  const page = await ctx.instance.page()
  await ui.click('testid=sidebar-settings')
  await ui.click('testid=settings-nav-provider')
  await ui.expectVisible('testid=provider-instances-corrupted', { timeoutMs: 30_000 })
  ev.assert('A: 设置页呈现损坏提示（provider-instances-corrupted）', true, {
    channel: 'A',
    expected: '提示条可见',
    actual: '可见',
  })
  await ui.screenshot('t7-corrupted-banner')
  // 关闭设置弹层（Escape），后续重启段不被弹层干扰
  await page.keyboard.press('Escape')

  // ── 第二段：修复 + 重启恢复 ───────────────────────────────
  seedInstancesFile(dataDir, [
    { id: SUFFIX_ID, instanceOf: BASE, apiKey: 'pinst-t7-key-fixed' },
  ])
  addEnabledPatterns(dataDir, [`${SUFFIX_ID}/*`])
  ev.step({ step: 'repair', channel: 'C', exitCode: 0, stats: {} })

  const r2 = await restartInstance(ctx)
  ev.assert('C: 重启后 doctor GREEN', r2.doctor.ok, {
    channel: 'C',
    expected: 'GREEN',
    actual: (r2.doctor.checks ?? []).map((c) => `${c.name}:${c.status}`).join(' | '),
  })
  try {
    const reply2 = await getProviders(r2.protocol)
    ev.assert('B: 修复重启后 instancesCorrupted=false', reply2.instancesCorrupted === false, {
      channel: 'B',
      expected: 'false',
      actual: String(reply2.instancesCorrupted),
    })
    ev.assert('B: 修复重启后实例行恢复', providerRow(reply2, SUFFIX_ID)?.kind === 'instance', {
      channel: 'B',
      expected: "kind='instance'",
      actual: String(providerRow(reply2, SUFFIX_ID)?.kind),
    })
    const ml = await pollModelList(r2.protocol, (m) => (modelIdsByProvider(m).get(SUFFIX_ID) ?? []).length > 0)
    ev.assert('B: 修复重启后 model.list 实例模型恢复', Boolean(ml), {
      channel: 'B',
      expected: 'anthropic-2 模型集非空',
      actual: ml ? `count=${(modelIdsByProvider(ml).get(SUFFIX_ID) ?? []).length}` : '轮询 20s 未出现',
    })
    await r2.instance.dispose()
  } catch (e) {
    await r2.instance.dispose().catch(() => {})
    throw e
  }

  log('T7 完成：fail-visible + 修复恢复断言全过')
  return { gotchas }
}
