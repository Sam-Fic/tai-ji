/**
 * B4 pinst-oauth-guard —— OAuth-only provider 守卫（acceptance B4 行；G9 / R10，oauth-boundary 枝）。
 *
 * 已裁决一期不支持 OAuth 多实例（OAuth 凭据刷新必须写回 auth.json，与实例凭据零落盘
 * 不变量冲突）。本场景验证三件事：
 *   - 结构化拒绝：config.providerInstances.create 对 openai-codex（快照唯一 authMode=oauth
 *     成员）返回 error envelope，code = instance_oauth_unsupported，message 含「暂不支持多实例」
 *     的可操作提示（非静默失败 / 非超时）；
 *   - 无半成品：拒绝发生在落盘前——provider-instances.json 字节不变、无 openai-codex 条目，
 *     auth.json / models.json 无该 id 的写入残留；
 *   - 明示提示（A 设置页）：oauth-only 模板的 QuickSetup 呈现「不支持多实例」提示，且不
 *     提供明文 / env 这两种实例凭据形态（入口不给出可被实例流接住的凭据通道）。
 * 反向对照：同一编排入口对非 oauth-only base（anthropic）正常创建实例——拒绝面只作用于
 * oauth-only，不是入口整体失效。
 *
 * 装配：faux（零 token）。UI 段只打开 QuickSetup 读取提示，不点保存（不产生任何写入）；
 * 拒绝面证据全部落 err payload 附件。
 */
import {
  authFilePath,
  getProviders,
  instancesFilePath,
  makeUIFor,
  modelsFilePath,
  openSettingsProviderPage,
  providerRow,
  readJsonIfExists,
  readRaw,
} from '../lib/pinst-common.mjs'

const OAUTH_ONLY = 'openai-codex'
const CONTROL_BASE = 'anthropic'
const CONTROL_KEY = 'pinst-b4-control-key'
const OAUTH_KEY = 'pinst-b4-oauth-key'

export const meta = {
  id: 'pinst-oauth-guard',
  priority: 'P0',
  title: 'B4 OAuth-only 守卫：create 结构化拒绝 + 设置页不支持提示 + 零半成品',
  covers: ['settings.provider'],
  requires: ['faux'],
  estimateSec: 120,
  faux: {
    responses: [{ text: 'pinst-b4-oauth-guard-ok', stopReason: 'stop' }],
  },
  provable: [
    'B：对 openai-codex 调 config.providerInstances.create → error envelope code=instance_oauth_unsupported，message 含「暂不支持多实例」提示',
    'C：拒绝后 provider-instances.json 字节不变、无 openai-codex 半成品条目；auth.json / models.json 无 openai-codex 写入残留',
    'B：反向对照 anthropic 实例创建成功（同一入口对非 oauth-only 可用），config.providers 含 anthropic 实例行且无 openai-codex 实例行',
    'A：设置页 oauth-only 模板 QuickSetup 呈现 oauth-instance-unsupported 提示（不支持第二账号 + 重新登录替换凭据语义）',
    'A：oauth-only 模板不提供明文 / env 凭据形态（实例流无可接住的入口）',
    'A：读取提示与检查 OAuth presence 不产生 provider-instances.json 写入（字节仍不变）',
  ],
  notProvable: ['真实 OAuth 登录流本身（一期不做；提示文案与 RPC 拒绝面不依赖真实授权）'],
}

/** 捕获一次预期失败的 RPC，返回 ProtocolError（带 code 与 errorPayload）。 */
async function expectRejected(protocol, type, payload, { timeoutMs = 60_000 } = {}) {
  try {
    await protocol.call(type, payload, { timeoutMs })
    return null
  } catch (e) {
    return e
  }
}

/** 反向对照先建：anthropic 实例（同一编排入口可用），返回拒绝前的实例文件字节基线。 */
async function createControlInstance({ protocol, ev, dataDir }) {
  const control = await protocol.call(
    'config.providerInstances.create',
    { instanceOf: CONTROL_BASE, apiKey: CONTROL_KEY, name: 'pinst-b4 control' },
    { timeoutMs: 60_000 },
  )
  ev.step({ step: 'create.control', channel: 'B', stats: { providerId: control.providerId } })
  ev.assert('B: 反向对照 anthropic 实例创建成功（入口对非 oauth-only 可用）', control.providerId === CONTROL_BASE, {
    channel: 'B',
    expected: `providerId='${CONTROL_BASE}'`,
    actual: String(control.providerId),
  })
  const fileBefore = readRaw(instancesFilePath(dataDir))
  const fileBeforeJson = readJsonIfExists(instancesFilePath(dataDir)) ?? {}
  ev.assert('C: 对照实例落盘（provider-instances.json 恰 1 条，apiKey 独立）',
    fileBeforeJson.instances?.length === 1 && fileBeforeJson.instances[0]?.apiKey === CONTROL_KEY, {
      channel: 'C',
      expected: `instances.length=1 apiKey='${CONTROL_KEY}'`,
      actual: `length=${fileBeforeJson.instances?.length} apiKey=${fileBeforeJson.instances?.[0]?.apiKey}`,
    })
  return fileBefore
}

/** B：oauth-only 创建被结构化拒绝（拒绝码 + 可操作提示 + 冲突原因点名）。 */
async function assertStructuredRejection(protocol, ev) {
  const rejection = await expectRejected(protocol, 'config.providerInstances.create', {
    instanceOf: OAUTH_ONLY,
    apiKey: OAUTH_KEY,
    name: 'pinst-b4 oauth',
  })
  ev.attach('b4-create-rejection', rejection?.evidence?.errorPayload ?? { message: String(rejection?.message ?? 'no error thrown') })
  ev.assert('B: oauth-only create 被拒绝（RPC error，不是超时/断连）', rejection !== null && typeof rejection.code === 'string', {
    channel: 'B',
    expected: 'ProtocolError with payload.code',
    actual: rejection === null ? '未被拒绝（调用成功）' : `code=${String(rejection.code)}`,
  })
  const payload = rejection?.evidence?.errorPayload ?? {}
  ev.assert('B: 拒绝码 = instance_oauth_unsupported（结构化可见）', payload.code === 'instance_oauth_unsupported', {
    channel: 'B',
    expected: 'instance_oauth_unsupported',
    actual: String(payload.code),
  })
  const message = typeof payload.message === 'string' ? payload.message : ''
  ev.assert('B: 拒绝提示含「暂不支持多实例」（可操作提示）', message.includes('暂不支持多实例'), {
    channel: 'B',
    expected: 'message 含「暂不支持多实例」',
    actual: message,
  })
  ev.assert('B: 拒绝提示点名 OAuth 凭据与 auth.json 的冲突原因', message.includes('auth.json') && message.includes(OAUTH_ONLY), {
    channel: 'B',
    expected: 'message 含 auth.json 与 openai-codex',
    actual: message,
  })
}

/** C：零半成品（字节不变 + 实例/auth/models 三文件无 openai-codex 残留）。 */
function assertNoHalfWritten({ ev, dataDir }, fileBefore) {
  const fileAfter = readRaw(instancesFilePath(dataDir))
  ev.assert('C: provider-instances.json 字节不变（拒绝发生在落盘前）', fileAfter === fileBefore, {
    channel: 'C',
    expected: '与拒绝前字节相同',
    actual: fileAfter === fileBefore ? '相同' : '已变化',
  })
  const stored = (readJsonIfExists(instancesFilePath(dataDir)) ?? {}).instances ?? []
  ev.assert('C: 无 openai-codex 半成品条目（含 instanceOf 变体）',
    stored.length === 1 && stored.every((i) => i.id !== OAUTH_ONLY && i.instanceOf !== OAUTH_ONLY), {
      channel: 'C',
      expected: `仅 ${CONTROL_BASE} 一条，无 id/instanceOf=${OAUTH_ONLY}`,
      actual: JSON.stringify(stored.map((i) => ({ id: i.id, instanceOf: i.instanceOf }))),
    })
  const authKeys = Object.keys(readJsonIfExists(authFilePath(dataDir)) ?? {})
  const modelKeys = Object.keys(readJsonIfExists(modelsFilePath(dataDir))?.providers ?? {})
  ev.assert('C: auth.json 无 openai-codex 条目（拒绝未写凭据）', !authKeys.includes(OAUTH_ONLY), {
    channel: 'C',
    expected: `auth.json keys 不含 ${OAUTH_ONLY}`,
    actual: `auth=[${authKeys.join(',')}]`,
  })
  ev.assert('C: models.json 无 openai-codex 条目（拒绝未触 pi 文件）', !modelKeys.includes(OAUTH_ONLY), {
    channel: 'C',
    expected: `models.json providers 不含 ${OAUTH_ONLY}`,
    actual: `models=[${modelKeys.join(',')}]`,
  })
}

/** B：目录面无双条目 / 无幽灵实例行。 */
async function assertDirectoryNoGhost(protocol, ev) {
  const providersReply = await getProviders(protocol)
  const rows = providersReply.providers ?? []
  ev.step({ step: 'config.getProviders', channel: 'B', stats: { count: rows.length } })
  ev.assert('B: config.providers 含 anthropic 实例行（kind=instance）', providerRow(providersReply, CONTROL_BASE)?.kind === 'instance', {
    channel: 'B',
    expected: `id='${CONTROL_BASE}' kind='instance'`,
    actual: `kind=${String(providerRow(providersReply, CONTROL_BASE)?.kind)}`,
  })
  const ghostInstances = rows.filter((p) => p.kind === 'instance' && (p.id === OAUTH_ONLY || p.instanceOf === OAUTH_ONLY))
  ev.assert('B: 目录无 openai-codex 实例行（拒绝未注册半成品）', ghostInstances.length === 0, {
    channel: 'B',
    expected: `0 行 kind=instance 且 id/instanceOf=${OAUTH_ONLY}`,
    actual: `count=${ghostInstances.length}`,
  })
}

/** A：设置页 oauth-only 模板的 QuickSetup 提示（只读，不保存）。 */
async function assertQuickSetupHint(ctx, ev, dataDir, fileBefore) {
  const { page, ui } = await makeUIFor(ctx.instance, ev, ctx.repo)
  const opened = await openSettingsProviderPage(ui, 'testid=provider-list-header')
  ev.assert('A: 设置页 provider 页打开（条件重试导航）', opened, {
    channel: 'A',
    expected: 'provider-list-header 可见',
    actual: opened ? '可见' : '导航失败（3 次重试后）',
  })

  await ui.click('testid=provider-template-picker')
  await ui.click('testid=add-menu-builtin')
  await ui.click(`testid=provider-template-${OAUTH_ONLY}`)
  await ui.expectVisible('testid=provider-quick-setup', { timeoutMs: 30_000 })

  let hintText = ''
  let hintVisible = false
  try {
    hintText = await ui.text('testid=oauth-instance-unsupported')
    hintVisible = hintText.length > 0
  } catch {
    hintVisible = false
  }
  ev.assert('A: oauth-only 模板呈现「不支持多实例」提示', hintVisible && hintText.includes('暂不支持多实例'), {
    channel: 'A',
    expected: 'oauth-instance-unsupported 可见且含「暂不支持多实例」',
    actual: hintVisible ? hintText : '提示元素不可见',
  })
  ev.assert('A: 提示说明重新登录只替换当前账号凭据（防误用通道）', hintText.includes('重新登录会替换当前账号凭据'), {
    channel: 'A',
    expected: '提示含「重新登录会替换当前账号凭据」',
    actual: hintText,
  })
  const plaintextCount = await page.locator('[data-testid="auth-option-plaintext"]').count()
  const envCount = await page.locator('[data-testid="auth-option-env"]').count()
  ev.assert('A: oauth-only 模板不提供明文 / env 凭据形态（实例流无入口）', plaintextCount === 0 && envCount === 0, {
    channel: 'A',
    expected: 'auth-option-plaintext / auth-option-env 均不存在',
    actual: `plaintext=${plaintextCount} env=${envCount}`,
  })
  await ui.screenshot('b4-oauth-guard')

  const fileAfterUi = readRaw(instancesFilePath(dataDir))
  ev.assert('A/C: 打开提示与 OAuth presence 检查未写实例存储（字节仍不变）', fileAfterUi === fileBefore, {
    channel: 'C',
    expected: '与对照创建后字节相同',
    actual: fileAfterUi === fileBefore ? '相同' : '已变化',
  })
}

export async function run(ctx) {
  const { protocol, ev, log } = ctx
  const gotchas = [
    'openai-codex 是编译期快照唯一 authMode=oauth 成员；anthropic 是 authMode=both（支持 api_key），作反向对照',
    'UI 段只打开 QuickSetup 不点保存——提示读取本身不得触达实例存储（字节比对）',
  ]

  const fileBefore = await createControlInstance(ctx)
  await assertStructuredRejection(protocol, ev)
  assertNoHalfWritten(ctx, fileBefore)
  await assertDirectoryNoGhost(protocol, ev)
  await assertQuickSetupHint(ctx, ev, ctx.dataDir, fileBefore)

  log('B4 完成：oauth-only 结构化拒绝 + 零半成品 + 设置页不支持提示断言全过')
  return { gotchas }
}
