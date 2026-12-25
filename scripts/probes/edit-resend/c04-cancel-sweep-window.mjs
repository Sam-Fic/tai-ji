#!/usr/bin/env node
/**
 * 攻击探针 card-04/06 衍生——「编辑稿出站前被后继请求的 cancel 清扫作废」时序窗。
 *
 * 时序：r1 = editAndResend 成功（reply ok:true，内核受理 EDIT_UUID，出站挂在 revoking hold
 * 释放边沿之后）→ r1 finally 释放 hold → 内核唤醒出站（微任务级）→ 在出站抵达 pi、view 转
 * busy 之前，r2 = 第二个 editAndResend（或 revokeMessage）到达：
 *   beginRevokeHold 成功（r1 已释放）→ isOccupied 为 idle（turn 尚未开始）→
 *   cancelAllActiveEntries 把 r1 刚受理的编辑稿条目作废 → 定位失败 no-mapping → 释放。
 * 结果：r1 回执 ok:true 的编辑稿静默消失（无出站、无模型回合）。
 *
 * 运行：pnpm --filter @taiji/runtime exec tsx ../../scripts/probes/edit-resend/c04-cancel-sweep-window.mjs
 */
import { pathToFileURL } from 'node:url'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const repo = resolve(here, '..', '..', '..')
const runtimeSrc = join(repo, 'packages', 'runtime', 'src')
const { EditResendOrchestrator } = await import(pathToFileURL(join(runtimeSrc, 'services', 'session', 'edit-resend-orchestrator.ts')).href)
const { createSessionDeliveryRegistry } = await import(pathToFileURL(join(runtimeSrc, 'services', 'session', 'session-delivery-registry.ts')).href)
const { MessageDispatcher } = await import(pathToFileURL(join(runtimeSrc, 'services', 'session', 'message-dispatcher.ts')).href)

const SID = 'probe-c04-cancel'
const UUID_B = 'u-bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const EDIT_UUID = 'u-cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const marker = (u) => `<!--taiji:msg:${u.slice(2)}-->`

function obs(id, ok, detail) {
  process.stdout.write(`OBS ${id} ${ok ? 'ok' : 'VULN'} ${typeof detail === 'string' ? detail : JSON.stringify(detail)}\n`)
}
async function waitFor(fn, { tries = 400, intervalMs = 5 } = {}) {
  for (let i = 0; i < tries; i++) {
    if (fn()) return true
    await new Promise((r) => setTimeout(r, intervalMs))
  }
  return false
}

async function runScenario(label, second) {
  const prompts = []
  const tree = {
    entries: [
      { type: 'message', id: 'e1', parentId: null, message: { role: 'user', content: `first ${marker('u-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa')}` } },
      { type: 'message', id: 'e2', parentId: 'e1', message: { role: 'assistant', content: 'reply-1' } },
      { type: 'message', id: 'e3', parentId: 'e2', message: { role: 'user', content: `second ${marker(UUID_B)}` } },
      { type: 'message', id: 'e4', parentId: 'e3', message: { role: 'assistant', content: 'reply-2' } },
    ],
    leafId: 'e4',
  }
  const client = {
    async prompt(text) {
      prompts.push(text)
      if (typeof text === 'string' && text.startsWith('/__taiji_nav__')) {
        const [, target, lbl] = text.trim().split(/\s+/)
        const t = tree.entries.find((e) => e.id === target)
        const label = { type: 'label', id: `L${tree.entries.length}`, parentId: t.parentId, label: lbl, targetId: target }
        tree.entries.push(label)
        tree.leafId = label.id
        return { disposition: 'handled' }
      }
      // 出站抵达 pi 之后 view 才转 busy——本场景的竞态窗正是「出站前」
      return { disposition: 'started' }
    },
    async getEntries() { return { data: { entries: tree.entries, leafId: tree.leafId } } },
    async getCommands() { return [{ name: '__taiji_nav__', source: 'extension' }] },
    touchActivity: () => {},
    onEvent: () => () => {},
    clearQueue: async () => ({ steering: [], followUp: [] }),
    abort: async () => {},
  }
  const view = { id: SID, cwd: '/p', label: 'p', modelId: 'm', createdAt: 1, lastActiveAt: 1, tokenCount: 0, occupancy: { turn: 'idle', compacting: false, bash: false, handingOff: false } }
  const ensureActive = async () => client
  const messageBus = { publish: () => {} }
  const outboxMem = new Map()
  const outboxStore = {
    load: (sid) => outboxMem.get(sid) ?? { pending: [], lastDelivered: null },
    save: (sid, state) => { outboxMem.set(sid, state) },
  }
  const svc = { ensureActive, getSessionByClient: () => view, persistSessionOutcome: () => {}, clearSessionOutcome: () => {}, getSession: () => view, removeSessionEntry: () => {}, detachSession: () => {} }
  const registry = createSessionDeliveryRegistry(
    { getSession: () => view, ensureActive, subscribeAgentSettled: () => () => {}, recordWorkspace: () => {}, getMessageBus: () => messageBus, outboxStore },
    { inject: async (_c, text) => ({ text, notices: [] }) },
  )
  const dispatcher = new MessageDispatcher(svc, { getClient: () => client }, { record: () => {} }, messageBus)
  dispatcher.setDeliveryRegistry(registry)
  const orch = new EditResendOrchestrator({
    getSession: () => view, ensureActive, hasRunningWorkflow: async () => false,
    invalidateDerivedState: () => {}, notifyEntryInvalidation: () => {}, registry: () => registry,
    sendSystemCommand: (sid, cmd, req) => dispatcher.sendSystemCommand(sid, cmd, req),
    sendMessage: (sid, content, images, uuid) => dispatcher.sendMessage(sid, content, images, uuid),
  })
  const r1 = await orch.editAndResend(SID, UUID_B, 'EDITED-R1', EDIT_UUID)
  const activeAfterR1 = (registry.entries(SID)?.active ?? []).map((e) => `${e.id.slice(0, 10)}:${e.state}`)
  // 零延迟发起第二个请求（命令通道形态；UI 形态不可达——编辑态已清、气泡未定）
  const r2 = await second(orch, UUID_B)
  await waitFor(() => prompts.length >= 2)
  const activeAfterR2 = (registry.entries(SID)?.active ?? []).map((e) => `${e.id.slice(0, 10)}:${e.state}`)
  const full = registry.entries(SID)
  const editEntry = JSON.stringify(full ?? {}).includes(EDIT_UUID)
  obs(`${label}_R1_OK`, r1.ok === true, `r1=${JSON.stringify(r1)} activeAfterR1=${JSON.stringify(activeAfterR1)}`)
  obs(`${label}_R1_EDIT_DELIVERED`, prompts.length >= 2, `r2=${JSON.stringify(r2)} prompts=${JSON.stringify(prompts)} activeAfterR2=${JSON.stringify(activeAfterR2)} editEntryInRegistry=${editEntry}`)
}

await runScenario('A_second_edit', async (orch, target) => orch.editAndResend(SID, target, 'EDITED-R2', 'u-dddddddd-dddd-4ddd-8ddd-dddddddddddd'))

process.stdout.write('\nSUMMARY done\n')
process.exit(0)
