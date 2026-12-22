/**
 * 攻击组 A 共享装配：真实 createSessionDeliveryRegistry + 真实 MessageDispatcher + 真实
 * EditResendOrchestrator / RevokeOrchestrator，pi 用「会落树」的脚本替身（非 nav 的 prompt
 * 追加 user entry 到当前 leaf；nav prompt 追加 label 锚并切 leaf）。零仓库源码改动。
 */
import { pathToFileURL } from 'node:url'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
export const repoRoot = resolve(here, '..', '..', '..')
const runtimeSrc = join(repoRoot, 'packages', 'runtime', 'src')

export const { EditResendOrchestrator } = await import(
  pathToFileURL(join(runtimeSrc, 'services', 'session', 'edit-resend-orchestrator.ts')).href
)
export const { RevokeOrchestrator } = await import(
  pathToFileURL(join(runtimeSrc, 'services', 'session', 'revoke-orchestrator.ts')).href
)
export const { createSessionDeliveryRegistry } = await import(
  pathToFileURL(join(runtimeSrc, 'services', 'session', 'session-delivery-registry.ts')).href
)
export const { MessageDispatcher } = await import(
  pathToFileURL(join(runtimeSrc, 'services', 'session', 'message-dispatcher.ts')).href
)

export function mkResults() {
  const results = []
  return {
    check(id, ok, detail) {
      results.push({ id, ok: !!ok })
      process.stdout.write(`${ok ? 'PASS' : 'FAIL'} ${id} ${typeof detail === 'string' ? detail : JSON.stringify(detail)}\n`)
    },
    info(id, detail) {
      process.stdout.write(`INFO ${id} ${typeof detail === 'string' ? detail : JSON.stringify(detail)}\n`)
    },
    finish(label) {
      const failed = results.filter((r) => !r.ok)
      process.stdout.write(`SUMMARY ${label} ${results.length - failed.length}/${results.length}\n`)
      return failed.length > 0 ? 1 : 0
    },
  }
}

/** 事件驱动有界等待（测试断言语义等待，产品路径零定时器不受 ADR-0190 约束）。 */
export async function waitFor(fn, { tries = 600, intervalMs = 5 } = {}) {
  for (let i = 0; i < tries; i += 1) {
    if (fn()) return true
    await new Promise((r) => setTimeout(r, intervalMs))
  }
  return false
}
export const ticks = async (n = 12) => {
  for (let i = 0; i < n; i += 1) await new Promise((r) => setTimeout(r, 2))
}

export function deferred() {
  const d = { promise: null, resolve: null, reject: null, resolved: false }
  d.promise = new Promise((res, rej) => {
    d.resolve = (v) => { d.resolved = true; res(v) }
    d.reject = rej
  })
  return d
}

export function msgEntry(id, parentId, role, text) {
  return { type: 'message', id, parentId, message: { role, content: text } }
}
export function customMapEntry(id, parentId, clientUuid, userEntryId) {
  return { type: 'custom', id, parentId, customType: 'taiji.client-msg-id', data: { clientUuid, userEntryId } }
}

/** 标准树：sys → e1(user) → e2(user，编辑目标) → e3(assistant)，leaf=e3。 */
export function standardTree(targetUuid) {
  return {
    entries: [
      { type: 'model_change', id: 'e0', parentId: null },
      msgEntry('e1', 'e0', 'user', '第一轮消息'),
      msgEntry('e2', 'e1', 'user', `第二轮被编辑的消息\n<!--taiji:msg:${targetUuid.slice(2)}-->`),
      msgEntry('e3', 'e2', 'assistant', '第二轮的回复'),
    ],
    leafId: 'e3',
    seq: 10,
  }
}

export function applyRewind(tree, targetEntryId, expectedParentId, label = 'taiji:edited') {
  const anchor = { type: 'label', id: `L${++tree.seq}`, parentId: expectedParentId, label, targetId: targetEntryId }
  tree.entries = [...tree.entries, anchor]
  tree.leafId = anchor.id
  return anchor
}

export function activeChainOf(tree) {
  const byId = new Map(tree.entries.map((e) => [e.id, e]))
  const ids = []
  let cur = tree.leafId
  while (cur !== null && cur !== undefined) {
    if (!byId.has(cur)) { ids.push(`<missing:${cur}>`); break }
    ids.push(cur)
    cur = byId.get(cur).parentId
  }
  return ids.reverse()
}

/**
 * 装配。opts：
 *  tree / hook (fn) / hookNever / promptImpl(text, kind) 自定义 prompt 行为（返回 true 表示已接管）/
 *  navPromptGate（deferred：nav prompt 挂起直到 resolve）/ registryEnsureActiveGate（deferred：内核 ensureActive 首次挂起）/
 *  orchestratorEnsureActiveGate（deferred：编排 ensureActive 挂起）/ workflowGate
 */
export function buildHarness(opts = {}) {
  const SID = opts.sid ?? 'probe-attack-a'
  const tree = opts.tree ?? standardTree(opts.targetUuid)
  const stepLog = []
  const promptCalls = []
  const published = []
  const occupancyAtPrompt = []
  let navRewindTarget = opts.navRewindTarget // {target,parent} 缺省 = 目标 e2 → e1

  const client = {
    // 内核 prompt(text, images, behavior) 三参形态：本 mock 只消费 text，images/behavior
    // 不进签名（JS 多余实参安全忽略——探针面无 images/behavior 消费点）
    prompt: async (text) => {
      const isNav = typeof text === 'string' && text.startsWith('/__taiji_nav__')
      const kind = isNav ? 'nav' : 'outbound'
      stepLog.push(isNav ? 'nav-signal' : 'outbound-prompt')
      promptCalls.push(text)
      occupancyAtPrompt.push({ kind, turn: view.occupancy.turn })
      if (opts.promptImpl && (await opts.promptImpl(text, kind, { tree, stepLog }))) return {}
      if (isNav && opts.navPromptGate) await opts.navPromptGate.promise
      if (isNav && opts.rewindOnNav !== false) {
        // pi navigateTree 语义：解析 <entryId> <label>；目标不存在抛错；目标 === 当前 leaf → no-op
        const [, idRaw, labelRaw] = String(text).trim().split(/\s+/)
        if (navRewindTarget) {
          applyRewind(tree, navRewindTarget.target, navRewindTarget.parent)
        } else {
          const target = tree.entries.find((e) => e.id === idRaw)
          if (!target) throw new Error(`Entry ${idRaw} not found`)
          if (idRaw !== tree.leafId) applyRewind(tree, idRaw, target.parentId, labelRaw ?? 'taiji:revoked')
        }
      }
      if (!isNav) {
        tree.entries = [...tree.entries, msgEntry(`u${++tree.seq}`, tree.leafId, 'user', text)]
        tree.leafId = tree.entries[tree.entries.length - 1].id
      }
      return {}
    },
    getEntries: async () => ({ data: { entries: [...tree.entries], leafId: tree.leafId } }),
    touchActivity: () => {},
    getCommands: async () => [{ name: '__taiji_nav__', source: 'extension' }],
    onEvent: () => () => {},
    clearQueue: async () => ({ steering: [], followUp: [] }),
    abort: async () => {},
  }

  const view = {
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

  let registryEnsureCalls = 0
  const registryEnsureActive = async () => {
    registryEnsureCalls += 1
    if (opts.registryEnsureActiveGate && registryEnsureCalls === 1) {
      stepLog.push('registry-ensure-gated')
      await opts.registryEnsureActiveGate.promise
    }
    return client
  }
  let orchEnsureCalls = 0
  const orchEnsureActive = async () => {
    orchEnsureCalls += 1
    stepLog.push('orch-ensure')
    if (opts.orchestratorEnsureActiveGate && orchEnsureCalls === 1) await opts.orchestratorEnsureActiveGate.promise
    return client
  }

  const messageBus = { publish: (_sid, msg) => published.push(msg) }
  const outboxMem = new Map()
  const outboxStore = {
    load: (sid) => outboxMem.get(sid) ?? { pending: [], lastDelivered: null },
    save: (sid, state) => { outboxMem.set(sid, state) },
  }
  const svc = {
    ensureActive: async () => client,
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
      ensureActive: registryEnsureActive,
      subscribeAgentSettled: () => () => {},
      recordWorkspace: () => {},
      getMessageBus: () => messageBus,
      outboxStore,
    },
    { inject: async (_client, text) => ({ text, notices: [] }) },
  )
  const realEndRevokeHold = registry.endRevokeHold.bind(registry)
  registry.endRevokeHold = (sid) => {
    stepLog.push('hold-release')
    realEndRevokeHold(sid)
  }
  const realBeginRevokeHold = registry.beginRevokeHold.bind(registry)
  registry.beginRevokeHold = (sid) => {
    const ok = realBeginRevokeHold(sid)
    stepLog.push(`hold-begin:${ok}`)
    return ok
  }

  const dispatcher = new MessageDispatcher(svc, pm, { record: () => {} }, messageBus)
  dispatcher.setDeliveryRegistry(registry)
  if (opts.hook) dispatcher.setSendMessageHook(opts.hook)

  const workflowGate = opts.workflowGate ?? null
  let workflowCalls = 0
  const hasRunningWorkflow = async () => {
    workflowCalls += 1
    const gate = opts.workflowGateMap?.get(workflowCalls) ?? (workflowGate && workflowCalls === (opts.workflowGateCall ?? 1) ? workflowGate : null)
    if (gate) { stepLog.push(`workflow-gated#${workflowCalls}`); await gate.promise }
    return opts.workflowRunning === true
  }

  const depsCommon = {
    getSession: (sid) => (sid === SID ? view : undefined),
    ensureActive: orchEnsureActive,
    hasRunningWorkflow,
    invalidateDerivedState: () => {
      stepLog.push('invalidate-records')
      if (opts.invalidateDerivedImpl) return opts.invalidateDerivedImpl()
    },
    notifyEntryInvalidation: () => { stepLog.push('invalidate-signal') },
    registry: () => registry,
    sendSystemCommand: (sid, commandLine, requireCommand) => dispatcher.sendSystemCommand(sid, commandLine, requireCommand),
  }
  const orchestrator = new EditResendOrchestrator({
    ...depsCommon,
    sendMessage: (sid, content, images, clientUuid) => {
      stepLog.push('submit')
      if (opts.sendMessageImpl) return opts.sendMessageImpl(sid, content, images, clientUuid, { dispatcher, stepLog })
      return dispatcher.sendMessage(sid, content, images, clientUuid)
    },
  })
  const revokeOrchestrator = new RevokeOrchestrator(depsCommon)

  // 两态内核（outbox pending + 内核 active）：终态无 tombstone 分区，absent = 两处均无条目
  const stateOf = (rawId) => {
    const id = rawId.startsWith('u-') ? rawId.slice(2) : rawId
    const full = registry.entries(SID)
    const active = full?.active.find((e) => e.id === id)?.state
    if (active) return `active:${active}`
    const pending = outboxMem.get(SID)?.pending?.find((m) => m.messageId === id)
    if (pending !== undefined) return pending.lastError !== undefined ? 'outbox:failed' : 'outbox:pending'
    return 'final:absent'
  }

  return {
    SID, tree, view, stepLog, promptCalls, published, occupancyAtPrompt, registry, dispatcher, orchestrator, revokeOrchestrator, workflowCalls: () => workflowCalls,
    client, messageBus, outboxMem, stateOf,
    submit: (content, clientUuid) => registry.submit(SID, { content, clientUuid }),
    submitViaDispatcher: (content, clientUuid) => dispatcher.sendMessage(SID, content, undefined, clientUuid),
  }
}
