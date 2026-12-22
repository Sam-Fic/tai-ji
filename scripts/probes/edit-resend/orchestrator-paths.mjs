#!/usr/bin/env node
/**
 * B3–B9 探针：EditResendOrchestrator 失败臂全闭集 + 快乐路径调用序
 * （edit-resend acceptance B3/B4/B5/B6/B7/B8/B9 行）。
 *
 * 轻量形态：脚本化 `IPiEngine` 替身替代 pi 子进程，其余依赖全部真实——
 * `createSessionDeliveryRegistry`（投递内核 + revoking hold）、`MessageDispatcher`
 * （BeforeSend hook + submitToKernel + sendSystemCommand）、`EditResendOrchestrator`
 * 均为 runtime TS 源码经 tsx 直 import（E-26）。判定读 reply 对象、替身收到的
 * prompt() 调用序、真实内核条目状态、hold 释放后的出站事实。
 *
 * 场景与哨兵（acceptance case 表为准；受理后置——受理是编排最后一步，在树回退确认与派生态失效之后）：
 *   read-failure      B3  NAV_FAILED_NO_SIGNAL / NO_SUBMIT / HOLD_RELEASED
 *   target-off-chain  B4  NO_MAPPING_NO_SIGNAL / NO_SUBMIT / HOLD_RELEASED
 *   verify-failed     B5  NAV_FAILED_NO_ACCEPT_ZERO_OUTBOUND / DERIVED_INVALIDATED_DEFENSIVELY / HOLD_RELEASED
 *   workflow-running  B6  WORKFLOW_RUNNING_NO_SIGNAL / NO_SUBMIT / HOLD_RELEASED
 *   hook-veto         B7  HOOK_VETO_AFTER_TREE_REWOUND / HOOK_VETO_NO_KERNEL_ENTRY / HOOK_VETO_DERIVED_INVALIDATED / HOLD_RELEASED
 *   concurrent-second B8  SECOND_REFUSED_BUSY / FIRST_COMPLETED / HOLD_RELEASED
 *   happy-order       B9  ORDER_LOCATE_NAV_VERIFY_SUBMIT / SUBMIT_HELD_UNTIL_HOLD_RELEASE /
 *                         DERIVED_INVALIDATED_AFTER_VERIFY / LABEL_EDIT_SENT / REPLY_CARRIES_SUBMIT_RECEIPT
 *
 * 运行（acceptance case 表命令，cwd = packages/runtime）：
 *   pnpm --filter @taiji/runtime exec tsx ../../scripts/probes/edit-resend/orchestrator-paths.mjs --scenario <name>
 *
 * 退出码契约：0 = 本场景哨兵全 PASS；1 = 任一 FAIL（逐条输出后统一退出）。
 */
import { pathToFileURL } from 'node:url'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const runtimeSrc = resolve(here, '..', '..', '..', 'packages', 'runtime', 'src')
const { EditResendOrchestrator } = await import(
  pathToFileURL(join(runtimeSrc, 'services', 'session', 'edit-resend-orchestrator.ts')).href
)
const { createSessionDeliveryRegistry } = await import(
  pathToFileURL(join(runtimeSrc, 'services', 'session', 'session-delivery-registry.ts')).href
)
const { MessageDispatcher } = await import(
  pathToFileURL(join(runtimeSrc, 'services', 'session', 'message-dispatcher.ts')).href
)

const SID = 'probe-edit-resend-s1'
const TARGET_UUID = 'u-22222222-2222-4222-8222-222222222222'
const EDIT_CLIENT_UUID = 'u-33333333-3333-4333-8333-333333333333'
const EDITED_TEXT = 'EDITED-MSG-9d2f 编辑后的文本'

const results = []
function check(id, ok, detail) {
  results.push({ id, ok: !!ok })
  process.stdout.write(`${ok ? 'PASS' : 'FAIL'} ${id} ${typeof detail === 'string' ? detail : JSON.stringify(detail)}\n`)
}
function info(id, detail) {
  process.stdout.write(`INFO ${id} ${typeof detail === 'string' ? detail : JSON.stringify(detail)}\n`)
}

/** 事件驱动有界等待（测试基建断言语义等待；产品路径零定时器不受 ADR-0190 约束）。 */
async function waitFor(fn, { tries = 400, intervalMs = 5 } = {}) {
  for (let i = 0; i < tries; i++) {
    if (fn()) return true
    await new Promise((r) => setTimeout(r, intervalMs))
  }
  return false
}

function sessionView() {
  return {
    id: SID,
    cwd: '/probe/workspace',
    label: 'probe',
    modelId: 'm1',
    createdAt: 1,
    lastActiveAt: 1,
    tokenCount: 0,
    bashRunToken: undefined,
    occupancy: { turn: 'idle', compacting: false, bash: false, handingOff: false },
  }
}

/** user message entry（content 字符串形态——locateTarget 通道 a/b 均可读）。 */
function msgEntry(id, parentId, role, text) {
  return { type: 'message', id, parentId, message: { role, content: text } }
}
/** msg-id-mapper custom entry（locateTarget 通道 a：clientUuid → userEntryId 映射）。 */
function customMapEntry(id, parentId, clientUuid, userEntryId) {
  return { type: 'custom', id, parentId, customType: 'taiji.client-msg-id', data: { clientUuid, userEntryId } }
}

/**
 * 标准树：e1(user) → e2(user，编辑目标，clientUuid 映射) → e3(assistant)，leaf=e3。
 * target 在活跃链（pre-signal 校验通过）。
 */
function standardTree() {
  return {
    entries: [
      msgEntry('e1', null, 'user', '第一轮消息'),
      msgEntry('e2', 'e1', 'user', `第二轮被编辑的消息\n<!--taiji:msg:${TARGET_UUID.slice(2)}-->`),
      msgEntry('e3', 'e2', 'assistant', '第二轮的回复'),
      customMapEntry('m1', 'e3', TARGET_UUID, 'e2'),
    ],
    leafId: 'e3',
  }
}

/** 目标已离活跃链的树（B4）：前序回退把 leaf 挪到 e1 之下的 label 锚，e2/e3 留在旧分支。 */
function targetOffChainTree() {
  return {
    entries: [
      msgEntry('e1', null, 'user', '第一轮消息'),
      msgEntry('e2', 'e1', 'user', `第二轮被编辑的消息\n<!--taiji:msg:${TARGET_UUID.slice(2)}-->`),
      msgEntry('e3', 'e2', 'assistant', '第二轮的回复'),
      customMapEntry('m1', 'e3', TARGET_UUID, 'e2'),
      { type: 'label', id: 'L-old', parentId: 'e1', label: 'taiji:revoked', targetId: 'e2' },
    ],
    leafId: 'L-old',
  }
}

/** nav 成功语义的树变更（label 锚挂 expectedParent、leaf 切换——E-01 形态）。 */
function applyRewind(tree, targetEntryId, expectedParentId) {
  const label = { type: 'label', id: `L-${targetEntryId}`, parentId: expectedParentId, label: 'taiji:edited', targetId: targetEntryId }
  tree.entries = [...tree.entries, label]
  tree.leafId = label.id
}

/**
 * 场景装配（每场景全新 harness，互不污染）。opts：
 * - tree / rewindOnNav {target,parent} / readFailure（get_entries 恒抛）/
 *   navPromptError / workflowRunning / hookBlocked / gateFirstWorkflow（手控 deferred 门）
 */
function buildHarness(opts = {}) {
  const tree = opts.tree ?? standardTree()
  const stepLog = []
  const promptCalls = []
  const published = []
  let readFailure = opts.readFailure === true

  const client = {
    prompt: async (text) => {
      const isNav = typeof text === 'string' && text.startsWith('/__taiji_nav__')
      stepLog.push(isNav ? 'nav-signal' : 'outbound-prompt')
      promptCalls.push(text)
      if (opts.navPromptError) throw opts.navPromptError
      if (isNav && opts.rewindOnNav) applyRewind(tree, opts.rewindOnNav.target, opts.rewindOnNav.parent)
      return {}
    },
    getEntries: async () => {
      if (readFailure) throw new Error('probe: get_entries read failure')
      stepLog.push('get_entries')
      return { data: { entries: tree.entries, leafId: tree.leafId } }
    },
    touchActivity: () => {},
    getCommands: async () => [{ name: '__taiji_nav__', source: 'extension' }],
    onEvent: () => () => {},
    clearQueue: async () => ({ steering: [], followUp: [] }),
    abort: async () => {},
  }

  const view = sessionView()
  const ensureActive = async () => {
    stepLog.push('ensure_active')
    return client
  }

  const messageBus = { publish: (sid, msg) => published.push(msg) }
  const outboxMem = new Map()
  const outboxStore = {
    load: (sid) => outboxMem.get(sid) ?? { pending: [], lastDelivered: null },
    save: (sid, state) => { outboxMem.set(sid, state) },
  }
  const svc = {
    ensureActive,
    getSessionByClient: () => view,
    persistSessionOutcome: () => {},
    clearSessionOutcome: () => {},
    getSession: () => view,
    removeSessionEntry: () => {},
    detachSession: () => {},
  }
  const pm = { getClient: () => client }

  const registry = createSessionDeliveryRegistry(
    {
      getSession: (sid) => (sid === SID ? view : undefined),
      ensureActive,
      subscribeAgentSettled: () => () => {},
      recordWorkspace: () => {},
      getMessageBus: () => messageBus,
      outboxStore,
    },
    { inject: async (_client, text) => ({ text, notices: [] }) },
  )
  // hold 释放边沿观测（实例级包装——内核源码零改动，编排 finally 的释放点仍走原实现）
  const realEndRevokeHold = registry.endRevokeHold.bind(registry)
  registry.endRevokeHold = (sid) => {
    stepLog.push('hold-release')
    realEndRevokeHold(sid)
  }
  // 受理条目撤销观测（c2：finally 撤销路径走真实内核 cancel——包装只记步，不改行为）
  const realCancel = registry.cancel.bind(registry)
  registry.cancel = async (sid, id) => {
    stepLog.push(`cancel:${id}`)
    return realCancel(sid, id)
  }

  const dispatcher = new MessageDispatcher(svc, pm, { record: () => {} }, messageBus)
  dispatcher.setDeliveryRegistry(registry)
  if (opts.hookBlocked) dispatcher.setSendMessageHook(async () => ({ blocked: true, reason: 'probe hook veto' }))

  const workflowGate = opts.gateFirstWorkflow ? { promise: null, release: () => {} } : null
  if (workflowGate) {
    workflowGate.promise = new Promise((res) => { workflowGate.release = res })
  }
  let workflowCalls = 0

  const orchestrator = new EditResendOrchestrator({
    getSession: (sid) => (sid === SID ? view : undefined),
    ensureActive,
    hasRunningWorkflow: async () => {
      workflowCalls += 1
      if (workflowGate && workflowCalls === 1) await workflowGate.promise
      return opts.workflowRunning === true
    },
    invalidateDerivedState: () => { stepLog.push('invalidate-records') },
    notifyEntryInvalidation: () => { stepLog.push('invalidate-signal') },
    registry: () => registry,
    sendSystemCommand: (sid, commandLine, requireCommand) =>
      // nav-signal 步标记由替身 client.prompt 记录（真信令抵达点——wrapper 不重复记）
      dispatcher.sendSystemCommand(sid, commandLine, requireCommand),
    sendMessage: async (sid, content, images, clientUuid) => {
      stepLog.push('submit')
      return dispatcher.sendMessage(sid, content, images, clientUuid)
    },
  })

  return {
    orchestrator, registry, stepLog, promptCalls, published, view, tree,
    submitEdit: () => orchestrator.editAndResend(SID, TARGET_UUID, EDITED_TEXT, EDIT_CLIENT_UUID),
    releaseWorkflowGate: () => workflowGate?.release(),
  }
}

/** hold 释放断言（B3/B4/B5/B6/B7/B8 共用）：编排收尾后互斥位已清（新置位成功）+ 出站通道可走。 */
function holdReleaseObservation(h) {
  // 互斥面：endRevokeHold 已执行（stepLog 含 hold-release）+ 新置位成功（内核 revoking 位已清）
  const releasedLogged = h.stepLog.includes('hold-release')
  let reacquireOk = false
  try {
    reacquireOk = h.registry.beginRevokeHold(SID) === true
    if (reacquireOk) h.registry.endRevokeHold(SID)
  } catch { reacquireOk = false }
  return releasedLogged && reacquireOk
}

/** 无投递断言：编排无 submit 步 + 内核零 active 条目 + 替身零出站 prompt。 */
function noSubmitObservation(h) {
  const noSubmitStep = !h.stepLog.includes('submit')
  const full = h.registry.entries(SID)
  const noKernelEntry = (full?.active ?? []).length === 0
  const noOutbound = h.promptCalls.every((t) => typeof t === 'string' && t.startsWith('/__taiji_nav__'))
  return { ok: noSubmitStep && noKernelEntry && noOutbound, detail: `submit=${!noSubmitStep} kernelActive=${full?.active?.length ?? 'n/a'} outbound=${!noOutbound}` }
}

/** B5 谓词一（cyc 拆分）：复核不过零受理面——未到受理步（受理后置）、active 归零、零出站（仅 nav 信令）。 */
function verifyFailedNoAccept(h) {
  const full = h.registry.entries(SID)
  return !h.stepLog.includes('submit')
    && (full?.active ?? []).length === 0
    && h.promptCalls.length === 1
    && String(h.promptCalls[0]).startsWith('/__taiji_nav__')
}

/** B5 谓词二（cyc 拆分）：防御性失效两路恒配对（invalidate-record 与 invalidate-signal 相邻）。 */
function verifyFailedInvalidationPaired(h) {
  const invIdx = h.stepLog.indexOf('invalidate-records')
  return h.stepLog.includes('invalidate-records') && h.stepLog.includes('invalidate-signal')
    && Math.abs(h.stepLog.indexOf('invalidate-signal') - invIdx) <= 1
}

/** B5 断言编排（cyc 拆分：判定表达式在 verifyFailedAcceptedCancelled / verifyFailedInvalidationPaired）。 */
function assertVerifyFailed(h, reply) {
  const navOk = reply && reply.ok === false && reply.error === 'nav-failed'
  // 受理后置：复核在受理之前，失败臂零受理零出站（promptCalls 只含 nav 信令）
  const full = h.registry.entries(SID)
  check('NAV_FAILED_NO_ACCEPT_ZERO_OUTBOUND', navOk && verifyFailedNoAccept(h), `reply=${JSON.stringify(reply)} active=${(full?.active ?? []).length} log=${JSON.stringify(h.stepLog)}`)
  // 防御性失效：两路恒配对且发生在 nav 信令之后（post-signal 不确定态防御）
  const navIdx = h.stepLog.indexOf('nav-signal')
  const invIdx = h.stepLog.indexOf('invalidate-records')
  check('DERIVED_INVALIDATED_DEFENSIVELY', verifyFailedInvalidationPaired(h) && navIdx !== -1 && invIdx > navIdx,
    `log=${JSON.stringify(h.stepLog)}`)
  check('HOLD_RELEASED', holdReleaseObservation(h))
}

/** 场景执行体：每场景独立 harness + 独立哨兵组。 */
const scenarios = {
  // ── B3：信令前 get_entries 读失败 → nav-failed、不发信令、不投递、hold 释放 ──
  async 'read-failure'() {
    const h = buildHarness({ readFailure: true })
    const reply = await h.submitEdit()
    check('NAV_FAILED_NO_SIGNAL', reply && reply.ok === false && reply.error === 'nav-failed'
      && h.promptCalls.length === 0, `reply=${JSON.stringify(reply)} prompts=${h.promptCalls.length}`)
    const ns = noSubmitObservation(h)
    check('NO_SUBMIT', ns.ok, ns.detail)
    check('HOLD_RELEASED', holdReleaseObservation(h))
  },

  // ── B4：目标不在活跃链（已被前序回退带走）→ no-mapping、不发信令、不投递 ──
  async 'target-off-chain'() {
    const h = buildHarness({ tree: targetOffChainTree() })
    const reply = await h.submitEdit()
    check('NO_MAPPING_NO_SIGNAL', reply && reply.ok === false && reply.error === 'no-mapping'
      && h.promptCalls.length === 0, `reply=${JSON.stringify(reply)} prompts=${h.promptCalls.length}`)
    const ns = noSubmitObservation(h)
    check('NO_SUBMIT', ns.ok, ns.detail)
    check('HOLD_RELEASED', holdReleaseObservation(h))
  },

  // ── B5：复核不过（信令 resolve 但目标仍在活跃链）→ nav-failed、零受理零出站（受理后置：
  // 复核在受理之前）、防御性派生态失效、hold 释放 ──
  async 'verify-failed'() {
    const h = buildHarness({ rewindOnNav: null }) // prompt resolve 但树不变 = navigateTree 静默无效
    const reply = await h.submitEdit()
    assertVerifyFailed(h, reply)
  },

  // ── B6：session 有 running workflow run → workflow-running、不发信令、不投递 ──
  async 'workflow-running'() {
    const h = buildHarness({ workflowRunning: true })
    const reply = await h.submitEdit()
    check('WORKFLOW_RUNNING_NO_SIGNAL', reply && reply.ok === false && reply.error === 'workflow-running'
      && h.promptCalls.length === 0, `reply=${JSON.stringify(reply)} prompts=${h.promptCalls.length}`)
    const ns = noSubmitObservation(h)
    check('NO_SUBMIT', ns.ok, ns.detail)
    check('HOLD_RELEASED', holdReleaseObservation(h))
  },

  // ── B7：BeforeSend hook 否决（受理后置：发生在树回退确认之后——树已回退、内核零条目、
  // 派生态已失效、错误气泡已广播）──
  async 'hook-veto'() {
    const h = buildHarness({ rewindOnNav: { target: 'e2', parent: 'e1' }, hookBlocked: true })
    const reply = await h.submitEdit()
    const navSent = h.promptCalls.some((t) => String(t).startsWith('/__taiji_nav__'))
    const vetoBubble = h.published.some((m) => m?.type === 'message.error')
    // 受理后置：hook 否决发生在回退确认后（树已回退、内核零条目、错误气泡已广播）
    check('HOOK_VETO_AFTER_TREE_REWOUND', reply && reply.ok === false && reply.error === 'blocked'
      && navSent && h.tree.leafId === 'L-e2' && vetoBubble, `reply=${JSON.stringify(reply)} navSent=${navSent} leaf=${h.tree.leafId} bubble=${vetoBubble}`)
    const full = h.registry.entries(SID)
    const noEntry = (full?.active ?? []).every((e) => e.id !== EDIT_CLIENT_UUID) && (full?.active ?? []).length === 0
    check('HOOK_VETO_NO_KERNEL_ENTRY', noEntry, `active=${JSON.stringify(full?.active ?? [])}`)
    // 树已回退（复核通过）→ 派生态失效已发生
    const invalidated = h.stepLog.includes('invalidate-records') && h.stepLog.includes('invalidate-signal')
    check('HOOK_VETO_DERIVED_INVALIDATED', invalidated, `log=${JSON.stringify(h.stepLog)}`)
    check('HOLD_RELEASED', holdReleaseObservation(h))
  },

  // ── B8：并发第二次编辑重发（第一次在途）→ 第二次 busy、第一次完整走完 ──
  async 'concurrent-second'() {
    const h = buildHarness({ rewindOnNav: { target: 'e2', parent: 'e1' }, gateFirstWorkflow: true })
    const p1 = h.submitEdit() // 第一次：hold 置位后停在 workflow 检查门（在途）
    await Promise.resolve()
    await Promise.resolve()
    const p2 = h.submitEdit() // 第二次：revoking 置位互斥 → busy
    const second = await p2
    check('SECOND_REFUSED_BUSY', second && second.ok === false && second.error === 'busy',
      `second=${JSON.stringify(second)}`)
    h.releaseWorkflowGate()
    const first = await p1
    await waitFor(() => h.promptCalls.length >= 2) // 等内核出站边沿（hold 释放后投递）
    check('FIRST_COMPLETED', first && first.ok === true
      && h.promptCalls.some((t) => typeof t === 'string' && !String(t).startsWith('/__taiji_nav__')),
      `first=${JSON.stringify(first)} prompts=${h.promptCalls.length}`)
    check('HOLD_RELEASED', holdReleaseObservation(h))
  },

  // ── B9：快乐路径调用序与契约（定位 → 信令 → 复核 + 失效时序 → 受理 → hold 释放 → 出站；受理后置）──
  async 'happy-order'() {
    const h = buildHarness({ rewindOnNav: { target: 'e2', parent: 'e1' } })
    const reply = await h.submitEdit()
    await waitFor(() => h.promptCalls.length >= 2) // 等内核出站（hold 释放边沿后）
    const steps = h.stepLog.filter((s) => ['get_entries', 'nav-signal', 'submit'].includes(s))
    // 受理后置调用序：定位（get_entries#1）→ 信令 → 复核（get_entries#2）→ 受理（submit，最后一步）
    check('ORDER_LOCATE_NAV_VERIFY_SUBMIT',
      JSON.stringify(steps) === JSON.stringify(['get_entries', 'nav-signal', 'get_entries', 'submit']),
      `steps=${JSON.stringify(steps)} full=${JSON.stringify(h.stepLog)}`)
    // 出站在 hold 释放边沿之前不出站：submit → hold-release → outbound-prompt 严格序
    const submitIdx = h.stepLog.indexOf('submit')
    const holdIdx = h.stepLog.indexOf('hold-release')
    const outboundIdx = h.stepLog.indexOf('outbound-prompt')
    check('SUBMIT_HELD_UNTIL_HOLD_RELEASE',
      submitIdx !== -1 && holdIdx > submitIdx && outboundIdx > holdIdx,
      `submit=${submitIdx} holdRelease=${holdIdx} outbound=${outboundIdx}`)
    // 派生态失效在复核（第二次 get_entries）之后、hold 释放（= 出站放行）之前
    const entriesIdx = h.stepLog.map((s, i) => (s === 'get_entries' ? i : -1)).filter((i) => i >= 0)
    const invIdx = h.stepLog.indexOf('invalidate-records')
    check('DERIVED_INVALIDATED_AFTER_VERIFY',
      entriesIdx.length === 2 && invIdx > entriesIdx[1] && invIdx < holdIdx,
      `entries=${JSON.stringify(entriesIdx)} invalidate=${invIdx}`)
    const navText = String(h.promptCalls.find((t) => String(t).startsWith('/__taiji_nav__')) ?? '')
    check('LABEL_EDIT_SENT', navText === '/__taiji_nav__ e2 taiji:edited', `nav=${navText}`)
    check('REPLY_CARRIES_SUBMIT_RECEIPT',
      reply && reply.ok === true && reply.receipt && reply.receipt.messageId === EDIT_CLIENT_UUID.slice(2)
      && typeof reply.receipt.state === 'string' && reply.receipt.lane === 'direct',
      `reply=${JSON.stringify(reply)}`)
    info('outbound-text', String(h.promptCalls[h.promptCalls.length - 1] ?? ''))
  },
}

const scenarioName = (() => {
  const i = process.argv.indexOf('--scenario')
  return i >= 0 ? process.argv[i + 1] : undefined
})()
const run = scenarioName ? scenarios[scenarioName] : undefined
if (!run) {
  process.stdout.write(`FAIL unknown-scenario ${scenarioName ?? '(missing)'} known=${Object.keys(scenarios).join(',')}\n`)
  process.exit(1)
}
info('scenario', scenarioName)
await run()
const failed = results.filter((r) => !r.ok)
process.stdout.write(`SUMMARY ${results.length - failed.length}/${results.length} sentinels pass (${scenarioName})\n`)
process.exit(failed.length > 0 ? 1 : 0)
