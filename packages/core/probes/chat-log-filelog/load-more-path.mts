/** F-C7：prefixPages、路径变更与加载更早。 */
import type { Message } from '@taiji/shared'
import {
  assertEqual,
  fail,
  makeStore,
  markers,
} from './_lib.mts'

const SID = 'probe-filelog-c7'
const P0 = { instance: 'probe-runtime-c7', n: 0 }
const P1 = { instance: 'probe-runtime-c7', n: 1 }
const P2 = { instance: 'probe-runtime-c7', n: 2 }

function message(id: string, ordinal: number, role: 'user' | 'assistant' = 'assistant'): Message {
  return { id, piEntryId: id, ordinal, role, content: id, status: 'complete', timestamp: ordinal }
}

function page(ids: string[], start: number, watermark: number, pathVersion: typeof P0, windowStartOrdinal: number) {
  return {
    messages: ids.map((id, index) => message(id, start + index)),
    watermark,
    pathVersion,
    leafEntryId: ids.at(-1) ?? null,
    windowStartOrdinal,
    inflight: { state: 'known-empty' as const, openMessages: [], blocks: [], tools: [] },
    pending: [],
    notices: [],
    fileChanges: [],
  }
}

function ids(store: ReturnType<typeof makeStore>['store']): string[] {
  return store.getMessages(SID).map((item) => item.id)
}

function main(): void {
  const { store, dispose } = makeStore()
  try {
    store.applySnapshot(SID, page(['w9', 'w10', 'w11'], 9, 11, P0, 9))
    store.prependHistory(SID, page(['p6', 'p7', 'p8'], 6, 11, P0, 6).messages, { pathVersion: P0, watermark: 11, prepend: true })
    store.prependHistory(SID, page(['p3', 'p4', 'p5'], 3, 11, P0, 3).messages, { pathVersion: P0, watermark: 11, prepend: true })
    store.prependHistory(SID, page(['p0', 'p1', 'p2'], 0, 11, P0, 0).messages, { pathVersion: P0, watermark: 11, prepend: true })
    assertEqual(ids(store).join(','), 'p0,p1,p2,p3,p4,p5,p6,p7,p8,w9,w10,w11', 'three prepend pages remain ordered')
    assertEqual(store.testInternals._foldStatesForTest.get(SID)?.prefixOrdinals.join(','), '0,1,2,3,4,5,6,7,8', 'prefixOrdinals records loaded prefix pages')

    store.applySnapshot(SID, page(['n9', 'n10', 'n11', 'n12'], 9, 12, P0, 9))
    assertEqual(ids(store).join(','), 'p0,p1,p2,p3,p4,p5,p6,p7,p8,n9,n10,n11,n12', 'same path snapshot preserves prefix and replaces window')

    store.applySnapshot(SID, page(['v5', 'v6', 'v7', 'v8'], 5, 8, P1, 5))
    assertEqual(ids(store).join(','), 'v5,v6,v7,v8', 'path version increment drops prefix before new window')
    assertEqual(store.testInternals._foldStatesForTest.get(SID)?.prefixOrdinals.length, 0, 'path version increment clears prefixOrdinals')

    store.prependHistory(SID, page(['old2', 'old3', 'old4'], 2, 8, P0, 2).messages, { pathVersion: P0, watermark: 8, prepend: true })
    assertEqual(ids(store).join(','), 'v5,v6,v7,v8', 'stale path prepend is rejected')

    store.prependHistory(SID, page(['v2', 'v3', 'v4'], 2, 8, P1, 2).messages, { pathVersion: P1, watermark: 8, prepend: true })
    assertEqual(ids(store).join(','), 'v2,v3,v4,v5,v6,v7,v8', 'new path prepend uses new pathVersion')

    store.applySnapshot(SID, page(['g0', 'g1', 'g2', 'g3', 'g4', 'g5', 'g6', 'g7', 'g8'], 0, 8, P1, 0))
    assertEqual(ids(store).join(','), 'g0,g1,g2,g3,g4,g5,g6,g7,g8', 'gap full snapshot replaces whole partition')

    store.applyMessageEvent(SID, {
      type: 'session.snapshot',
      payload: page(['nav3', 'nav4', 'nav5', 'nav6', 'nav7'], 3, 7, P2, 3),
    } as never)
    assertEqual(ids(store).join(','), 'nav3,nav4,nav5,nav6,nav7', 'navigation snapshot replaces partition and drops prefix')
    store.prependHistory(SID, page(['nav0', 'nav1', 'nav2'], 0, 7, P2, 0).messages, { pathVersion: P2, watermark: 7, prepend: true })
    assertEqual(ids(store).join(','), 'nav0,nav1,nav2,nav3,nav4,nav5,nav6,nav7', 'load more after navigation never revives old prefix')
    markers('LOAD_MORE_PATH_OK')
  } catch (error) {
    fail(`unexpected error: ${error instanceof Error ? error.message : String(error)}`)
  } finally {
    dispose()
  }
}

main()
