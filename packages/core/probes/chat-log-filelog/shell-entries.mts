/** F-C11：两壳刷新入口、四段快照透传与 btw 幂等重放。 */
import { readFileSync } from 'node:fs'
import { effectScope } from 'vue'
import { createChatStore } from '../../src/domain/chat/store'
import { createSessionStore } from '../../src/domain/session/store'
import { createUseSession, resetSessionListSubForTest, type UseSessionDeps } from '../../src/domain/session/use-session'
import {
  assertEqual,
  assertTrue,
  fail,
  markers,
} from './_lib.mts'

const SID = 'probe-filelog-c11'
const PATH_VERSION = { instance: 'probe-runtime-c11', n: 0 }

function source(relative: string): string {
  return readFileSync(new URL(relative, import.meta.url), 'utf8')
}

async function main(): Promise<void> {
  resetSessionListSubForTest()
  const scope = effectScope(true)
  const chatStore = scope.run(() => createChatStore())!
  const sessionStore = scope.run(() => createSessionStore())!
  let requested = 0
  const reply = {
    sessionId: SID,
    messages: [{ id: 'a1', piEntryId: 'f-a1', ordinal: 0, role: 'assistant' as const, content: 'persistent', status: 'complete' as const, timestamp: 1 }],
    truncated: false,
    loadedTurns: 1,
    totalTurnsEstimate: 1,
    watermark: 0,
    pathVersion: PATH_VERSION,
    leafEntryId: 'f-a1',
    windowStartOrdinal: 0,
    inflight: {
      state: 'known-present' as const,
      openMessages: [{ key: 'live', role: 'assistant' as const }],
      blocks: [{ key: 'live', contentIndex: 0, type: 'text' as const, text: 'inflight' }],
      tools: [],
    },
    pending: [{ id: 'pending', role: 'assistant' as const, content: 'pending', status: 'complete' as const, timestamp: 2 }],
    notices: [{ key: 'n-banner', kind: 'pi-respawn', text: 'restored', variant: 'restored', afterOrdinal: 0 }],
    noticeDiagnostics: { droppedCount: 0, droppedBytes: 0, budgetBytes: 1024 },
    fileChanges: [{ key: 'host', status: 'accumulating' as const, messageId: 'a1', fileChanges: [], isFullSet: true }],
  }
  const api = {
    getHistory: async () => { requested += 1; return reply },
    onConfigSessions: () => () => {},
  } as unknown as UseSessionDeps['api']
  const deps: UseSessionDeps = {
    store: sessionStore,
    api,
    panel: { focusedSessionId: () => SID, activePanelId: () => null, findPanelBySession: () => null, loadSession: () => {}, openPanel: () => {} },
    navigation: { push: () => {} },
    chat: {
      getHistory: api.getHistory,
      isHydrated: (sid) => chatStore.isHydrated(sid),
      hydrate: (sid, messages, window, meta) => chatStore.hydrate(sid, messages, window, meta),
      reconcileHistory: (sid, messages, window, meta) => chatStore.reconcileHistory(sid, messages, window, meta),
      clearHistoryError: (sid) => chatStore.clearHistoryError(sid),
      markHistoryFailed: (sid) => chatStore.markHistoryFailed(sid),
    },
    hooks: {
      clearFileTree: () => {}, clearSubagent: () => {}, clearWorkflow: () => {}, clearExtensionUI: () => {},
      clearExtensionHost: () => {}, evictChat: () => {}, evictVirtualKeys: () => {}, clearAgentCallMapping: () => {},
      disposeChat: () => {}, invalidateStatus: () => {}, browserDestroy: () => {},
    },
  }
  try {
    const session = scope.run(() => createUseSession(deps))!
    chatStore.hydrate(SID, reply.messages, undefined, reply)
    await session.refreshHistory(SID)
    assertEqual(requested, 1, 'refreshHistory calls history once')
    const ids = chatStore.getMessages(SID).map((message) => message.id)
    assertTrue(ids.includes('a1'), 'persistent snapshot segment arrives')
    assertTrue(ids.includes('pending'), 'pending snapshot segment arrives')
    assertTrue(ids.includes('live'), 'inflight snapshot segment arrives')
    assertTrue(ids.includes('n-banner'), 'notices snapshot segment arrives')
    const fold = chatStore.testInternals._foldStatesForTest.get(SID)
    assertEqual(fold?.fileChanges.size, 1, 'fileChanges snapshot segment arrives')

    const sidebar = source('../../../renderer/src/composables/features/sidebar/useSidebar.ts')
    const mobile = source('../../../mobile-renderer/src/App.vue')
    const sessionSource = source('../../src/domain/session/use-session.ts')
    const storeSource = source('../../src/domain/chat/store.ts')
    const btw = source('../../../renderer/src/stores/btw-replay.ts')
    assertTrue(sidebar.includes("label: 'focused-history'") && sidebar.includes('core.refreshHistory(sid)'), 'desktop focused-history enters refreshHistory')
    assertTrue(mobile.includes('void refreshHistory(activeSessionId.value)'), 'mobile connected watch enters refreshHistory')
    assertTrue(sessionSource.includes('async function refreshHistory') && sessionSource.includes('reconcileFromReply(sessionId, reply)'), 'refreshHistory reconciles reply object')
    assertTrue(storeSource.includes('function applySnapshotTo'), 'refresh path reaches applySnapshot')
    assertTrue(!sidebar.includes('applySnapshot(sid, reply.messages') && !mobile.includes('applySnapshot(activeSessionId.value, reply.messages'), 'shell adapters do not forward snapshot fields separately')
    assertTrue(btw.includes('文件即日志') && !btw.includes('mergeBaselineWithLive') && !btw.includes('epoch'), 'btw header states file-log semantics')
    assertTrue(btw.includes('if (store.isHydrated(sessionId)) return') && btw.includes('store.hydrate(sessionId, reply.messages, historyWindowFromReply(reply), reply)'), 'btw replay is idempotent and passes snapshot meta')
    markers('SHELL_ENTRIES_OK')
  } finally {
    scope.stop()
    resetSessionListSubForTest()
  }
}

main().catch((error: unknown) => {
  fail(`unexpected error: ${error instanceof Error ? error.message : String(error)}`)
})
