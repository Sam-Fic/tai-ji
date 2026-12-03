/**
 * B2 pinst-collision —— 同 id 撞名守卫（acceptance B2 行；R3 / R-e，failure-guards 枝）。
 *
 * 场景：手工编辑态下 models.json 里有一个与实例同 id 的条目（groq-2），
 * provider-instances.json 同时有同 id 实例（instanceOf=groq）。启动后：
 *   - 目录单一行：config.providers 的 groq-2 恰一行且 kind='instance'（无双条目）；
 *   - 合成优先级按设计状态转移表 R3 的 pi 既有机制生效：extension 注册 config 覆盖
 *     models.json config（模型集整体替换 + 实例 apiKey 胜出），stored credential
 *     （auth.json）覆盖两者——真机证据 = 本机网关替身收到的 authorization 头；
 *   - base（groq）不受影响：catalog 行与模型集照常；
 *   - 保护点：两侧文件内容不静默删改（models.json 手工条目与 auth.json 条目原样）。
 *
 * 装配：faux（零 token，默认模型基线）+ 本机 OpenAI chat-completions 网关替身（复用
 * B1 的 opendesign-gateway，实现与 provider 无关：任意 /chat/completions 请求）。实例
 * baseUrl 指向替身，pi 进程推理请求不出本机；models.json 手工条目也指向替身。
 *
 * 注入顺序（「启动后」语义）：运行中把两文件预置成撞名态 → 重启整个隔离实例 → 断言
 * 新进程工厂期注册与 runtime 目录读取都只呈现单一定义。重启段用 makeUIFor 造第二段
 * 自己的 page + UI（ctx.ui 绑定第一段已 stop 的实例）。
 */
import { createRequire } from 'node:module'

import { GATEWAY_REPLY_TEXT, startOpendesignGateway } from '../lib/opendesign-gateway.mjs'
import {
  INSTANCE_LIB_URL,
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
  providerRow,
  readJsonIfExists,
  restartInstance,
  sameSet,
  seedInstancesFile,
  writeJson,
} from '../lib/pinst-common.mjs'

const require = createRequire(import.meta.url)
/** groq 编译期快照：实例注册面模型集（extension 显式携带 = base 可见集）。 */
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
/** 探针模型：快照里的真实模型（不经 models.json 定义，证明 extension 模型集生效）。 */
const PROBE_MODEL = SNAPSHOT.ids[0]

export const meta = {
  id: 'pinst-collision',
  priority: 'P0',
  title: 'B2 同 id 撞名守卫：目录单一行 + extension > models.json + stored > 两者 + 文件不被删改',
  covers: ['settings.provider', 'model.list'],
  requires: ['faux'],
  estimateSec: 300,
  faux: {
    responses: [{ text: 'pinst-b2-faux-ok', stopReason: 'stop' }],
  },
  provable: [
    'B：config.providers 的 groq-2 恰一行且 kind=instance/instanceOf=groq（无双条目）；base groq 行与模型集不受影响',
    'B：model.list 的 groq-2 模型集 = groq 编译期快照；models.json 手工条目模型 pinst-b2-manual-only 不出现在任何分组',
    'B：以 groq-2 模型发一轮——替身收到的 authorization = Bearer <实例哨兵 key>（extension apiKey 覆盖 models.json apiKey）',
    'B：写入 auth.json stored 凭据后新会话——替身收到的 authorization = Bearer <stored 哨兵 key>（stored 覆盖两者）',
    'C：models.json 手工条目与 auth.json 条目原样保留（不静默删改任一侧）',
    'A：设置页只渲染一个撞名实例行（手工条目名不出现为第二张卡）',
  ],
  notProvable: ['真实 provider 上游连通性（baseUrl 指向本机替身，哨兵 key 不出本机）'],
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

/** 发一轮并等 turn 结束；超时先抢救 pi 日志尾到证据（数据目录随 runner 清理）再抛。 */
async function sendTurn(protocol, ev, dataDir, sessionId, text) {
  const since = protocol.events.length
  await protocol.send(sessionId, text)
  try {
    return await protocol.waitTurnEnd(sessionId, { since, timeoutMs: 120_000 })
  } catch (e) {
    const { readPiLogs } = await import(INSTANCE_LIB_URL)
    ev.attach('pi-logs-on-waittimeout', String(readPiLogs(dataDir)).slice(-3000))
    throw e
  }
}

/**
 * 以 groq-2/PROBE_MODEL 建会话发一轮，返回后断言 pi 侧实际送出的 authorization。
 * 这是「显示 = 生效」链路的真机证据面：runtime 目录行、pi 注册面、凭据解析都要
 * 落在同一个生效定义上。
 */
async function probeAuthorization({ protocol, ev, dataDir, repo }, gateway, label, expectedKey) {
  const modelRef = `${COLLIDE_ID}/${PROBE_MODEL}`
  const created = await protocol.call(
    'session.create',
    { cwd: repo, label: `pinst-b2-${label}`, modelOverride: modelRef },
    { timeoutMs: 120_000 },
  )
  const sessionId = created.session?.id
  ev.assert(`B[${label}]: 以 ${modelRef} 建会话成功`, typeof sessionId === 'string' && sessionId.length > 0, {
    channel: 'B',
    expected: 'session.id 非空',
    actual: JSON.stringify(created.session ?? created).slice(0, 300),
  })
  await protocol.subscribe(sessionId, { timeoutMs: 30_000 })
  const bound = await waitSessionModel(protocol, sessionId, modelRef)
  ev.assert(`B[${label}]: 会话生效模型 = ${modelRef}（pi 进程认得撞名实例）`, bound === modelRef, {
    channel: 'B',
    expected: modelRef,
    actual: String(bound),
  })

  const end = await sendTurn(protocol, ev, dataDir, sessionId, `B2 probe ${label}`)
  ev.assert(`B[${label}]: 一轮回复完成（替身应答经实例模型回流）`, end.type === 'message.complete' && end.payload?.stopReason !== 'error', {
    channel: 'B',
    expected: 'message.complete 且 stopReason != error',
    actual: `${end.type} stopReason=${end.payload?.stopReason ?? '<none>'}`,
  })
  const history = await protocol.history(sessionId)
  ev.assert(`B[${label}]: history 含替身正文`, JSON.stringify(history).includes(GATEWAY_REPLY_TEXT), {
    channel: 'B',
    expected: `history 含 '${GATEWAY_REPLY_TEXT}'`,
    actual: `history 长度=${JSON.stringify(history).length}`,
  })

  const hit = gateway.requests.find((r) => r.model === PROBE_MODEL && r.authorization === `Bearer ${expectedKey}`)
  ev.assert(`B[${label}]: 替身收到 authorization = Bearer <${label} key>（合成优先级生效）`, Boolean(hit), {
    channel: 'B',
    expected: `model=${PROBE_MODEL} authorization=Bearer ${expectedKey}`,
    actual: gateway.requests.map((r) => `${r.model} / ${r.authorization ?? '无 authorization'}`).join(' | ') || '替身未收到任何请求',
  })
  return sessionId
}

export async function run(ctx) {
  const { protocol, ev, log, dataDir } = ctx
  const gotchas = [
    '撞名双定义是手工编辑态（R-e）：创建流的三源占用判定正常不会生成已占用 id，本 case 直接写盘构造',
    'models.json 手工条目与实例都指向本机网关替身：授权头是合成优先级的直接证据，哨兵 key 不出本机',
    '实例条目显式携带 models override（模型级 baseUrl = 替身端点）：pi 扩展注册路模型级端点优先，不显式携带时请求会打到真实上游；清单 id 集合仍是 base 快照，不改变撞名判定对象',
    '重启段是「启动后」语义的唯一可靠形态：pi 工厂期注册发生在进程启动，运行中写盘只对 runtime 读路径即时',
  ]

  const gateway = await startOpendesignGateway()
  try {
    // ── 第一段：预置撞名态（运行中写盘） ─────────────────────
    // 保护点基线：手工条目对象留样，重启后逐字段比对「不静默删改」。
    const manualEntry = {
      name: 'pinst-b2 manual collision',
      baseUrl: gateway.baseUrl,
      api: 'openai-completions',
      apiKey: MODELS_JSON_KEY,
      models: [
        {
          id: MANUAL_MODEL,
          name: 'pinst-b2 manual only',
          api: 'openai-completions',
          baseUrl: gateway.baseUrl,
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
    // 实例显式 models override（schema 预留位，读侧宽容支持）：逐条改写为网关端点——
    // pi 扩展注册路模型级 baseUrl 优先（extensionModelFromDefinition），不显式携带端点
    // 时请求会打到真实上游；本 case 零真实请求的隔离要求由替身端点承载。清单本身仍是
    // base 快照（id 集合与 runtime 聚合行一致），不改变「撞名合成」断言的对象。
    const instanceModels = SNAPSHOT.models.map((model) => ({ ...model, baseUrl: gateway.baseUrl }))
    seedInstancesFile(dataDir, [
      { id: COLLIDE_ID, instanceOf: BASE, apiKey: INSTANCE_KEY, baseUrl: gateway.baseUrl, models: instanceModels, name: 'Collision Instance' },
    ])
    addAuthEntry(dataDir, BASE, 'pinst-b2-base-key') // base 入 catalog 候选集（base 行不受影响的对照）
    addEnabledPatterns(dataDir, [`${BASE}/*`, `${COLLIDE_ID}/*`])
    ev.step({ step: 'seed-collision', channel: 'C', exitCode: 0, stats: { collideId: COLLIDE_ID, manualModel: MANUAL_MODEL } })

    // ── 重启：新进程工厂期读撞名文件 ──────────────────────────
    const r2 = await restartInstance(ctx)
    const { protocol: protocol2 } = r2
    ev.assert('C: 重启后 doctor GREEN', r2.doctor.ok, {
      channel: 'C',
      expected: 'GREEN',
      actual: (r2.doctor.checks ?? []).map((c) => `${c.name}:${c.status}`).join(' | '),
    })
    try {
      // ── B：目录单一行 + base 不受影响 ────────────────────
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

      // ── B：模型集来源 = extension（models.json 手工模型被替换） ──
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

      // ── B：pi 侧合成优先级第一层（extension > models.json） ──
      await probeAuthorization(
        { protocol: protocol2, ev, dataDir, repo: ctx.repo },
        gateway,
        'extension',
        INSTANCE_KEY,
      )
      ev.assert('B: models.json 手工 apiKey 从未被 pi 使用（合成优先级无回退）', !gateway.requests.some((r) => r.authorization === `Bearer ${MODELS_JSON_KEY}`), {
        channel: 'B',
        expected: `无 Bearer ${MODELS_JSON_KEY}`,
        actual: gateway.requests.map((r) => r.authorization ?? '无').join(' | '),
      })

      // ── B：第二层（stored credential 覆盖两者） ──────────────
      addAuthEntry(dataDir, COLLIDE_ID, STORED_KEY)
      await probeAuthorization(
        { protocol: protocol2, ev, dataDir, repo: ctx.repo },
        gateway,
        'stored',
        STORED_KEY,
      )

      // ── C：两侧文件不被静默删改（保护点） ────────────────────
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
      const instancesAfter = readJsonIfExists(instancesFilePath(dataDir)) ?? {}
      ev.assert('C: provider-instances.json 单条实例且凭据未被改写', instancesAfter.instances?.length === 1
        && instancesAfter.instances[0]?.id === COLLIDE_ID
        && instancesAfter.instances[0]?.apiKey === INSTANCE_KEY, {
        channel: 'C',
        expected: `1 条实例，apiKey=${INSTANCE_KEY}`,
        actual: `count=${instancesAfter.instances?.length} id=${instancesAfter.instances?.[0]?.id} apiKey=${instancesAfter.instances?.[0]?.apiKey}`,
      })

      // ── B：base 面行为不塌陷（重启段只认 base 模型绑定，不发请求） ──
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

      // ── A：设置页单卡呈现（撞名不产生第二张卡） ──────────────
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
    } finally {
      await r2.instance.dispose()
    }
  } finally {
    await gateway.close()
  }

  log('B2 完成：撞名单行 + 合成优先级三层 + 文件保护断言全过')
  return { gotchas }
}
