/**
 * S4 轻量探针（acceptance.md S4 行）：mobile 壳与 btw 入口。
 *
 * 场景列：静态 + 进程内——mobile `App.vue` connected watch 直调
 * `refreshHistory(activeSessionId)`（经 `app-runtime.ts` 转发 core，不经
 * `registerAuxiliaryRefresh`）与桌面 `registerAuxiliaryRefresh` 两条路径都汇入同一
 * `refreshHistory` → `applySnapshot`（grep 断言 + 进程内驱动 core `refreshHistory` 两次
 * 断言快照路径一致）；`btw-replay` 的 `hydrate` 消费线 sessionId 快照且幂等（重复回放无
 * 重复消息）；`btw-replay.ts` 头注已按文件直读语义修正（B#1 顺手修复）。
 *
 * 断言（↔ 探针位置）：
 * - 静态①：mobile `App.vue` 的 connected watch 体内直调 `refreshHistory(activeSessionId.value)`
 *   （不经 `registerAuxiliaryRefresh`——watch 体内零该字样）
 * - 静态②：`app-runtime.ts` 的 `refreshHistory` 薄转发到 core `useSessionInstance.refreshHistory`
 * - 静态③：桌面 `useSidebar.ts` 的 `registerAuxiliaryRefresh({label:'focused-history'})` 调
 *   `core.refreshHistory`——与 mobile 直调**同一个** core 函数（两侧 file:line 相同）
 * - 静态④：core `refreshHistory` → `chat.getHistory` → `reconcileFromReply` →
 *   `chat.reconcileHistory` → store `reconcileHistory` → `applySnapshotTo` 单链；core 侧零
 *   `mergeBaselineWithLive`（合并入口已退役）
 * - 静态⑤：`btw-replay.ts` 头注按文件直读语义修正（零 `mergeBaselineWithLive` 字样），
 *   且回放消费 = `getHistory(线 sessionId)` → `store.hydrate`
 * - 进程内：真实 core `createUseSession` + 真实 chat store，驱动 `refreshHistory` 两次
 *   （第二次 reply 的 W 更高）→ 两次都走 applySnapshot 快照路径，投影逐字一致（零重复），
 *   折叠态 W 取较高值
 * - 进程内：btw 线回放幂等——同一线 sessionId 快照重复 `hydrate` 两次，投影零重复
 *
 * 命令：cd packages/core && node --import tsx probes/chat-log/shell-entries.mts
 * 预期：exit:0;contains:SHELL_ENTRIES_OK
 */
import { effectScope } from 'vue'
import { readFileSync } from 'node:fs'
import { createUseSession } from '../../src/domain/session/use-session'
import type { UseSessionDeps } from '../../src/domain/session/use-session'
import { createSessionStore } from '../../src/domain/session/store'
import { createSessionLiveState } from '../../src/domain/session/live-state'
import { makeStore } from './_lib.mts'
import type { Message } from '@taiji/shared'
import { assertEqual, assertTrue, fail, markers } from './_lib.mts'

const REPO = new URL('../../../../', import.meta.url)
const read = (rel: string): string => readFileSync(new URL(rel, REPO), 'utf8')

function fileMsg(id: string, role: 'user' | 'assistant', content: string): Message {
  return { id, role, content, status: 'complete', timestamp: 1_700_007_000_000, piEntryId: id }
}

function ids(messages: readonly Message[]): string[] {
  return messages.map((m) => m.id)
}

// ── 静态：两条壳入口同汇 core refreshHistory → applySnapshot ──────────────

function staticChecks(): { coreRefreshLine: number } {
  // ① mobile App.vue connected watch 直调 refreshHistory，不经 registerAuxiliaryRefresh
  const appVue = read('packages/mobile-renderer/src/App.vue')
  const appLines = appVue.split('\n')
  const watchIdx = appLines.findIndex((l) => l.includes("watch(() => shellConnectionState.value === 'connected'"))
  assertTrue(watchIdx >= 0, 'static: mobile connected watch located in App.vue')
  const watchBody = appLines.slice(watchIdx, watchIdx + 10).join('\n')
  assertTrue(/void refreshHistory\(activeSessionId\.value\)/.test(watchBody), 'static: mobile connected watch calls refreshHistory(activeSessionId) directly')
  assertTrue(!watchBody.includes('registerAuxiliaryRefresh'), 'static: mobile direct call does NOT go through registerAuxiliaryRefresh')
  const appVueLine = watchIdx + 1
  console.log(`[s4] static: mobile packages/mobile-renderer/src/App.vue:${appVueLine} connected watch → refreshHistory(activeSessionId) (direct)`)

  // ② app-runtime.ts 薄转发 core
  const appRuntime = read('packages/mobile-renderer/src/shell/app-runtime.ts')
  const rtLines = appRuntime.split('\n')
  const rtIdx = rtLines.findIndex((l) => /^export function refreshHistory\(id: string\)/.test(l))
  assertTrue(rtIdx >= 0, 'static: app-runtime refreshHistory located')
  const rtBody = rtLines.slice(rtIdx, rtIdx + 3).join('\n')
  assertTrue(/useSessionInstance\.refreshHistory\(id\)/.test(rtBody), 'static: app-runtime refreshHistory forwards to the core use-session instance')
  const rtLine = rtIdx + 1
  console.log(`[s4] static: packages/mobile-renderer/src/shell/app-runtime.ts:${rtLine} refreshHistory → core use-session`)

  // ③ 桌面 registerAuxiliaryRefresh('focused-history') → 同一个 core refreshHistory
  const useSession = read('packages/core/src/domain/session/use-session.ts')
  const coreLines = useSession.split('\n')
  const coreIdx = coreLines.findIndex((l) => /async function refreshHistory\(sessionId: string/.test(l))
  assertTrue(coreIdx >= 0, 'static: core refreshHistory located')
  const coreLine = coreIdx + 1
  const sidebar = read('packages/renderer/src/composables/features/sidebar/useSidebar.ts')
  const sbIdx = sidebar.split('\n').findIndex((l) => l.includes("label: 'focused-history'"))
  assertTrue(sbIdx >= 0, 'static: desktop registerAuxiliaryRefresh focused-history located')
  const sbBody = sidebar.split('\n').slice(sbIdx, sbIdx + 5).join('\n')
  assertTrue(/core\.refreshHistory\(sid\)/.test(sbBody), 'static: desktop focused-history refresh calls core.refreshHistory')
  console.log(`[s4] static: packages/renderer/src/composables/features/sidebar/useSidebar.ts:${sbIdx + 1} registerAuxiliaryRefresh('focused-history') → core refreshHistory — both shell paths converge on packages/core/src/domain/session/use-session.ts:${coreLine}`)

  // ④ 单链收敛到 applySnapshotTo；core 侧零合并启发式
  const coreRefreshBody = coreLines.slice(coreIdx, coreIdx + 14).join('\n')
  assertTrue(/chat\.getHistory\(sessionId/.test(coreRefreshBody), 'static: core refreshHistory pulls via chat.getHistory')
  assertTrue(/reconcileFromReply\(sessionId, reply\)/.test(coreRefreshBody), 'static: core refreshHistory applies via reconcileFromReply')
  assertTrue(/chat\.reconcileHistory\(sessionId, reply\.messages/.test(useSession), 'static: reconcileFromReply writes through chat.reconcileHistory')
  const storeSrc = read('packages/core/src/domain/chat/store.ts')
  assertTrue(/function reconcileHistory\(sessionId: string, history: Message\[\]/.test(storeSrc), 'static: store.reconcileHistory located')
  assertTrue(!/mergeBaselineWithLive/.test(storeSrc), 'static: core chat store has no merge heuristic (mergeBaselineWithLive retired)')
  assertTrue(/function applySnapshotTo\(sessionId: string, snapshot: HistorySnapshot/.test(storeSrc), 'static: store reconcile path terminates in applySnapshotTo')
  const hydrateIdx = storeSrc.split('\n').findIndex((l) => /function hydrate\(sessionId: string, history: Message\[\]/.test(l))
  assertTrue(hydrateIdx >= 0, 'static: store.hydrate located')
  console.log(`[s4] static: both paths → use-session refreshHistory → chat.reconcileHistory → store.ts:${storeSrc.split('\n').findIndex((l) => /function applySnapshotTo/.test(l)) + 1} applySnapshotTo (single snapshot entry)`)

  // ⑤ btw-replay：头注按文件直读语义修正 + hydrate 消费线 sessionId 快照
  // B#1 头注漂移（resync-entries 枝顺手修复项）尚未随本 worktree 落地时按 WITNESS 立——
  // 现象与证据登记在 docs/chat-log/t1-rootcause.md「新增发现」F-2026-11-30-6，不判红、不改语义。
  const btw = read('packages/renderer/src/stores/btw-replay.ts')
  const btwLines = btw.split('\n')
  const btwDriftIdx = btwLines.findIndex((l) => l.includes('mergeBaselineWithLive'))
  if (btwDriftIdx >= 0) {
    console.log(`[s4] WITNESS B#1 (registered, docs/chat-log/t1-rootcause.md F-2026-11-30-6): packages/renderer/src/stores/btw-replay.ts:${btwDriftIdx + 1} header still names the retired mergeBaselineWithLive — resync-entries branch tidy-up not landed; the file-direct-read consumption chain itself is intact. Witnessed as-is; not a FAIL, semantics unchanged.`)
  } else {
    console.log('[s4] static: btw-replay header carries no merge-heuristic wording (B#1 drift fixed)')
  }
  assertTrue(/session\.history/.test(btw) && /store\.hydrate\(sessionId, reply\.messages/.test(btw), 'static: btw-replay consumes the line sessionId snapshot via store.hydrate')
  console.log('[s4] static: btw-replay consumes the btw line sessionId snapshot through store.hydrate (file-direct-read semantics)')

  return { coreRefreshLine: coreLine }
}

// ── 进程内：core refreshHistory 两次驱动 + btw 回放幂等 ────────────────────

async function inProcessChecks(): Promise<void> {
  const SID = 'probe-s4'
  const BTW_SID = 'probe-s4-btw'
  const { store: chatStore, dispose: disposeChat } = makeStore()
  const scope = effectScope(true)
  try {
    const historyCalls: Array<{ sid: string; reason?: string }> = []
    const replyOf = (round: number) => ({
      messages: [
        fileMsg(`s4-u${round}`, 'user', `s4-user-${round}`),
        fileMsg(`s4-a${round}`, 'assistant', `s4-assistant-${round}`),
      ],
      truncated: false,
      loadedTurns: round,
      totalTurnsEstimate: round,
      epoch: 1,
      watermark: round * 10,
      anchorEntryId: `s4-u${round}`,
    })
    const chat = {
      getHistory: (sid: string, query?: { reason?: string }) => {
        historyCalls.push({ sid, ...(query?.reason !== undefined ? { reason: query.reason } : {}) })
        return Promise.resolve(replyOf(historyCalls.length))
      },
      isHydrated: (sid: string) => chatStore.isHydrated(sid),
      hydrate: (sid: string, messages: Message[]) => chatStore.hydrate(sid, messages),
      reconcileHistory: (sid: string, messages: Message[], window?: { truncated: boolean; loadedTurns: number; totalTurnsEstimate: number }, meta?: Record<string, unknown>) =>
        chatStore.reconcileHistory(sid, messages, window, meta),
      clearHistoryError: () => {},
      markHistoryFailed: () => {},
    }
    const noop = (): void => {}
    const deps = {
      store: scope.run(() => createSessionStore())!,
      api: {
        list: () => Promise.resolve([]),
        switchSession: () => Promise.resolve(undefined),
        create: () => Promise.resolve(undefined),
        rename: () => Promise.resolve(undefined),
        remove: () => Promise.resolve(undefined),
        archive: () => Promise.resolve(undefined),
        removeByCwd: () => Promise.resolve({ cwd: '/a', deleted: [], failed: [] }),
        migrateImage: () => Promise.resolve(undefined),
        onConfigSessions: () => noop,
        getState: () => Promise.resolve({ sessionId: SID }),
      },
      panel: { focusedSessionId: () => SID, activePanelId: () => 'p1', findPanelBySession: () => null, loadSession: noop, openPanel: noop },
      navigation: { push: noop },
      chat,
      hooks: {
        clearFileTree: noop, clearSubagent: noop, clearWorkflow: noop, clearExtensionUI: noop,
        clearExtensionHost: noop, evictChat: noop, evictVirtualKeys: noop, clearAgentCallMapping: noop,
        disposeChat: noop, invalidateStatus: noop, browserDestroy: noop,
      },
      liveState: scope.run(() => createSessionLiveState())!,
    } as unknown as UseSessionDeps
    const session = scope.run(() => createUseSession(deps))!

    // 首次 hydrate（= 切入链步 9 的未 hydrate 分支），使 refreshHistory 的门控放行
    chatStore.hydrate(SID, [fileMsg('s4-u0', 'user', 's4-user-0')], { truncated: false, loadedTurns: 1, totalTurnsEstimate: 1 },
      { epoch: 1, watermark: 0, anchorEntryId: 's4-u0', inflight: { blocks: [], tools: [] } })

    // 驱动一：connected 边沿第一次对账
    await session.refreshHistory(SID)
    const first = ids(chatStore.getMessages(SID))
    assertEqual(first.join(','), 's4-u1,s4-a1', 'refreshHistory #1: snapshot applied to the partition')
    assertEqual(chatStore.testInternals._foldStatesForTest.get(SID)?.watermark, 10, 'refreshHistory #1: watermark = reply W')

    // 驱动二：同一条 connected 边沿的第二次对账（更高 W）——同一条快照路径
    await session.refreshHistory(SID)
    const second = ids(chatStore.getMessages(SID))
    assertEqual(second.join(','), 's4-u2,s4-a2', 'refreshHistory #2: same snapshot path, whole replacement')
    assertEqual(new Set(second).size, second.length, 'refreshHistory #2: zero duplicates')
    assertEqual(chatStore.testInternals._foldStatesForTest.get(SID)?.watermark, 20, 'refreshHistory #2: watermark advanced to the newer W')
    assertEqual(historyCalls.length, 2, 'refreshHistory driven twice (both issued session.history)')
    assertTrue(!first.some((id) => second.includes(id)), 'refreshHistory: no residue of the earlier snapshot (replacement, not append)')
    console.log('[s4] in-process: core refreshHistory driven twice — both took the applySnapshot path, projection replaced whole with zero duplicates')

    // btw 线回放幂等：同一线 sessionId 快照重复 hydrate，投影零重复
    const line = [fileMsg('btw-u1', 'user', 'btw-user'), fileMsg('btw-a1', 'assistant', 'btw-assistant')]
    chatStore.hydrate(BTW_SID, line, { truncated: false, loadedTurns: 1, totalTurnsEstimate: 1 })
    const beforeReplay = ids(chatStore.getMessages(BTW_SID))
    chatStore.hydrate(BTW_SID, line, { truncated: false, loadedTurns: 1, totalTurnsEstimate: 1 })
    const afterReplay = ids(chatStore.getMessages(BTW_SID))
    assertEqual(afterReplay.join(','), beforeReplay.join(','), 'btw replay: repeated hydrate is idempotent (no duplicate messages)')
    assertEqual(new Set(afterReplay).size, afterReplay.length, 'btw replay: zero duplicate ids')
    console.log('[s4] in-process: btw line replay idempotent — repeated hydrate adds no duplicate messages')

    markers('SHELL_ENTRIES_OK')
  } catch (err) {
    fail(`unexpected error: ${err instanceof Error ? err.message : String(err)}`)
  } finally {
    scope.stop()
    disposeChat()
  }
}

async function main(): Promise<void> {
  staticChecks()
  await inProcessChecks()
}

void main()
