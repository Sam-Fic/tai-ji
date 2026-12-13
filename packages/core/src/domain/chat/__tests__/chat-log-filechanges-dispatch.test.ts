/**
 * prune wave 2 · A2-5（core）：重建投影只增量派发脏变更集记录 + 确认帧形状守卫。
 * mutation 锚 = store.ts 的 PRUNE2-A2-5-INCREMENTAL-DISPATCH / PRUNE2-A2-5-SHAPE-GUARD。
 * 派发计数器 = changeSetStatuses ref 的同步 watch（applyFileChanges 每次派发整表替换该 ref，
 * flush:'sync' 下逐次触发）——确定性计数，无墙钟断言。
 */
import { effectScope, watch } from 'vue'
import { describe, expect, it, vi } from 'vitest'
import { createChatStore } from '../store.js'

const SID = 'sess-prune-wave2-core'

function makeStore(): ReturnType<typeof createChatStore> {
  const scope = effectScope(true)
  const store = scope.run(() => createChatStore())!
  return store
}

function makeRecords(count: number): Array<{ key: string; status: 'ready'; messageId: string; fileChanges: Array<{ filePath: string; status: 'modified' }>; isFullSet: boolean; afterOrdinal: number }> {
  return Array.from({ length: count }, (_, index) => ({
    key: `h-${index}`,
    status: 'ready' as const,
    messageId: `h-${index}`,
    fileChanges: [{ filePath: `src/module-${index % 7}.ts`, status: 'modified' as const }],
    isFullSet: true,
    afterOrdinal: index,
  }))
}

describe('prune wave2 · A2-5 file_changes 增量派发', () => {
  it('快照整表替换全量派发恰好一次；其后的确认零重派发（与记录数无关）', () => {
    const store = makeStore()
    let dispatches = 0
    const stopWatch = watch(
      // [W3] changeSetStatuses 已迁 KeyedShallowMap：watch 源 = 键=值聚合签名 getter
      // （任何键新增/值变化同步触发一次；同 key 同值 set 是容器 no-op，不计派发）
      () => [...store.changeSetStatuses.keys()].map((key) => `${key}=${String(store.changeSetStatuses.get(key))}`).join(','),
      () => { dispatches += 1 },
      { flush: 'sync' },
    )
    try {
      store.applySnapshot(SID, {
        // 锚点 assistant 消息：applyFileChanges 需要非空分区才能落到 changeSetStatuses
        messages: [{ id: 'anchor', role: 'assistant', content: '', status: 'complete', timestamp: 1, ordinal: 0 }],
        watermark: 3000,
        pathVersion: { instance: 'prune-wave2', n: 0 },
        windowStartOrdinal: 0,
        inflight: { state: 'known-empty', openMessages: [], blocks: [], tools: [] },
        pending: [],
        notices: [],
        fileChanges: makeRecords(3000),
      })
      expect(dispatches).toBe(3000)
      dispatches = 0
      // K 条确认（脏集为空）：零重派发——O(N×K) 放大被增量派发消除
      for (let index = 0; index < 300; index += 1) {
        store.applyRecord(SID, {
          type: 'message.entry_appended',
          payload: { sessionId: SID, ordinal: 3001 + index, entryId: `c-${index}`, entry: { type: 'custom', customType: 'prune.probe', data: {}, id: `c-${index}`, parentId: null, timestamp: 't' } },
        })
      }
      expect(dispatches).toBe(0)
      const fold = (store.testInternals as unknown as { _foldStatesForTest: Map<string, { fileChanges: Map<string, unknown>; dirtyFileChangeKeys: Set<string> }> })._foldStatesForTest.get(SID)!
      expect(fold.fileChanges.size).toBe(3000)
      expect(fold.dirtyFileChangeKeys.size).toBe(0)
    } finally {
      stopWatch()
    }
  })

  it('live file_changes 帧按脏记录派发：新 key 一次、同 key 更新恰好再派发一次', () => {
    const store = makeStore()
    store.applySnapshot(SID, {
      // 锚点 assistant 消息（同上：applyFileChanges 需要非空分区）
      messages: [{ id: 'anchor', role: 'assistant', content: '', status: 'complete', timestamp: 1, ordinal: 0 }],
      watermark: 0,
      pathVersion: { instance: 'prune-wave2', n: 0 },
      windowStartOrdinal: 0,
      inflight: { state: 'known-empty', openMessages: [], blocks: [], tools: [] },
      pending: [],
      notices: [],
      fileChanges: [],
    })
    let dispatches = 0
    const stopWatch = watch(
      // [W3] changeSetStatuses 已迁 KeyedShallowMap：watch 源 = 键=值聚合签名 getter
      // （任何键新增/值变化同步触发一次；同 key 同值 set 是容器 no-op，不计派发）
      () => [...store.changeSetStatuses.keys()].map((key) => `${key}=${String(store.changeSetStatuses.get(key))}`).join(','),
      () => { dispatches += 1 },
      { flush: 'sync' },
    )
    try {
      store.applyRecord(SID, {
        type: 'message.file_changes',
        payload: { sessionId: SID, key: 'h-live', messageId: 'h-live', changeSetStatus: 'accumulating', fileChanges: [{ filePath: 'a.ts', status: 'modified' }] },
      })
      expect(dispatches).toBe(1)
      store.applyRecord(SID, {
        type: 'message.entry_appended',
        payload: { sessionId: SID, ordinal: 1, entryId: 'c-1', entry: { type: 'custom', customType: 'prune.probe', data: {}, id: 'c-1', parentId: null, timestamp: 't' } },
      })
      expect(dispatches).toBe(1)
      store.applyRecord(SID, {
        type: 'message.file_changes',
        payload: { sessionId: SID, key: 'h-live', messageId: 'h-live', changeSetStatus: 'ready', isFullSet: true, fileChanges: [{ filePath: 'a.ts', status: 'modified' }, { filePath: 'b.ts', status: 'modified' }] },
      })
      expect(dispatches).toBe(2)
      const fold = (store.testInternals as unknown as { _foldStatesForTest: Map<string, { fileChanges: Map<string, unknown>; dirtyFileChangeKeys: Set<string> }> })._foldStatesForTest.get(SID)!
      expect(fold.fileChanges.get('h-live')).toMatchObject({ status: 'ready' })
      expect(fold.dirtyFileChangeKeys.size).toBe(0)
    } finally {
      stopWatch()
    }
  })

  it('生产帧形状（不带 key）：file_changes 按 messageId 落记录与卡片状态；changeSetInvalidated 推 session 级 supersede', () => {
    const store = makeStore()
    store.applySnapshot(SID, {
      messages: [],
      watermark: 0,
      pathVersion: { instance: 'prune-wave2', n: 0 },
      windowStartOrdinal: 0,
      inflight: { state: 'known-empty', openMessages: [], blocks: [], tools: [] },
      pending: [],
      notices: [],
      fileChanges: [],
    })
    // 宿主 assistant 消息（live key = 卡片挂载 id）
    store.applyRecord(SID, {
      type: 'message.entry_appended',
      payload: {
        sessionId: SID,
        ordinal: 1,
        entryId: 'e-host',
        key: 'a-host',
        type: 'message',
        entry: {
          type: 'message',
          id: 'e-host',
          parentId: null,
          timestamp: 't',
          message: { role: 'assistant', content: 'done', timestamp: 1 },
        },
      },
    })
    // 生产帧形状：只有 {sessionId, messageId, fileChanges, changeSetStatus, isFullSet}，无 key
    store.applyRecord(SID, {
      type: 'message.file_changes',
      payload: {
        sessionId: SID,
        messageId: 'a-host',
        fileChanges: [{ filePath: 'a.ts', status: 'modified' }],
        changeSetStatus: 'ready',
        isFullSet: true,
      },
    })
    expect(store.getChangeSetStatus(SID, 'a-host')).toBe('ready')
    // 生产帧形状：只有 {sessionId, reason}（git handler 无宿主消息上下文，hostKey 不可达）
    store.applyRecord(SID, {
      type: 'message.changeSetInvalidated',
      payload: { sessionId: SID, reason: 'committed' },
    })
    expect(store.getChangeSetStatus(SID, 'a-host')).toBe('superseded')
    const fold = (store.testInternals as unknown as { _foldStatesForTest: Map<string, { fileChanges: Map<string, unknown> }> })._foldStatesForTest.get(SID)!
    // changeSetInvalidated 不落成记录（原 sessionId 兜底键会产幽灵记录）
    expect([...fold.fileChanges.keys()]).toEqual(['a-host'])
  })

  it('畸形确认帧（message 类缺 message/role）显式丢弃，不抛 TypeError', () => {
    const store = makeStore()
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(() => store.applyRecord(SID, {
      type: 'message.entry_appended',
      payload: { sessionId: SID, ordinal: 1, entryId: 'bad-1', entry: { type: 'message', id: 'bad-1', parentId: null, timestamp: 't' } },
    })).not.toThrow()
    expect(warnSpy.mock.calls.some((call) => String(call[0]).includes('malformed message shape dropped'))).toBe(true)
    // 非 message 类 entry 不受守卫影响
    expect(() => store.applyRecord(SID, {
      type: 'message.entry_appended',
      payload: { sessionId: SID, ordinal: 2, entryId: 'c-2', entry: { type: 'custom', customType: 'prune.probe', data: {}, id: 'c-2', parentId: null, timestamp: 't' } },
    })).not.toThrow()
    warnSpy.mockRestore()
  })
})
