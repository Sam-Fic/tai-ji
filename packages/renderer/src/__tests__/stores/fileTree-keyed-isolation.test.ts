// @vitest-environment node

/**
 * fileTree store 单键隔离 + 驱逐联动测试（frontend-incremental C2/E14/E15/F20 + E5/缺陷 D）。
 *
 * 锁定行为：
 * - C2/E15 跨会话隔离：会话 A 的 setTree / addExpanded / setGitOverlay / setNodeState 写入
 *   对订阅会话 B 分桶的 computed/watch 重算 0 次（整 Map 替换写法基线此处必然 +1）；
 *   B 自身写入恰 1 次重算（隔离不是断路）
 * - C2/E15 零整表替换：store 全部分桶 keyed set/delete（文件内静态残留由 rg 门禁另行核对）
 * - E14 死代码删除：dirChangeCounts / getDirChangeCounts / getDirChangeCount 零残留
 * - E5/缺陷 D 驱逐联动：triggerSessionEvictions 释放可重建分桶（tree + 只读 detailTabs
 *   内容缓存），廉价 UI 状态（expandedPaths / selectedPaths / nodeStates / gitOverlay）驱逐
 *   保留；$unregisterEviction 反注册后驱逐回调不再触发
 *
 * 运行：cd packages/renderer && npx vitest run src/__tests__/stores/fileTree-keyed-isolation.test.ts
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { nextTick, watchEffect } from 'vue'
import { createPinia, setActivePinia } from 'pinia'
import { triggerSessionEvictions } from '@taiji/core'
import { __clearSessionEvictionRegistryForTest } from '@taiji/core/foundation/use-session-scoped-state'
import { useFileTreeStore } from '@/stores/fileTree'
import type { FileNode } from '@taiji/shared'

function node(path: string, type: 'file' | 'dir' = 'file'): FileNode {
  return { path, name: path, type }
}

beforeEach(() => {
  setActivePinia(createPinia())
  __clearSessionEvictionRegistryForTest()
})

afterEach(() => {
  // 清空模块级驱逐注册表（store setup 注册的闭包随 pinia 实例废弃，防跨用例累积触发）
  __clearSessionEvictionRegistryForTest()
})

describe('[C2/E15] fileTree 跨会话单键隔离', () => {
  it('会话 A 的全量写入对会话 B 分桶订阅者 0 次重算；B 自身写入恰 1 次', async () => {
    const store = useFileTreeStore()
    let bRuns = 0
    const stop = watchEffect(() => {
      // FileView 派生链同款读口：tree / expanded / overlay 三分桶订阅
      store.getTree('sess-B')
      store.getExpanded('sess-B')
      store.getGitOverlay('sess-B')
      bRuns += 1
    })
    expect(bRuns).toBe(1) // 初始求值恰 1 次

    // A 的四类写入（旧整表替换基线每次 +1）→ B 订阅者 0 次重算
    store.setTree('sess-A', [node('a.ts')])
    store.addExpanded('sess-A', 'a.ts')
    store.setGitOverlay('sess-A', [{ path: 'a.ts', xyCode: ' M', status: 'modified' }])
    store.setNodeState('sess-A', 'a.ts', { status: 'loaded' })
    await nextTick()
    expect(bRuns).toBe(1)

    // B 自身写入 → 恰 1 次重算（隔离不是断路）
    store.setTree('sess-B', [node('b.ts')])
    await nextTick()
    expect(bRuns).toBe(2)
    expect(store.getTree('sess-B')).toEqual([node('b.ts')])
    stop()
  })

  it('expandNode 同 sid 后续路径写入仍逐次触发本 sid 读者（keyed set 语义完整性）', async () => {
    const store = useFileTreeStore()
    let aRuns = 0
    const stop = watchEffect(() => {
      // 读 Set 尺寸（ITERATE_KEY 级依赖，对齐 FileView 派生链遍历展开态的真实读法）
      store.getExpanded('sess-A').size
      aRuns += 1
    })
    expect(aRuns).toBe(1)

    store.addExpanded('sess-A', 'src')
    await nextTick()
    expect(aRuns).toBe(2)
    store.addExpanded('sess-A', 'lib')
    await nextTick()
    expect(aRuns).toBe(3)
    expect(store.getExpanded('sess-A')).toEqual(new Set(['src', 'lib']))

    store.removeExpanded('sess-A', 'src')
    await nextTick()
    expect(aRuns).toBe(4)
    expect(store.getExpanded('sess-A')).toEqual(new Set(['lib']))
    stop()
  })

  it('invalidate / clearSession keyed 写后行为不变（既有语义回归；realtime-file-refresh E8：失效按父目录链）', () => {
    const store = useFileTreeStore()
    store.setNodeState('sess-A', 'src', { status: 'loaded' })
    store.setNodeState('sess-B', 'src', { status: 'loaded' })
    // 变更路径 `src/a.ts` → 受影响目录 = 父目录 `src`（目录项增删改名只影响父目录列表）
    const affected = store.invalidate('sess-A', ['src/a.ts'])
    expect(affected).toEqual(['src'])
    expect(store.getNodeState('sess-A', 'src').status).toBe('invalidated')
    expect(store.getNodeState('sess-B', 'src').status).toBe('loaded')

    store.clearSession('sess-A')
    expect(store.getTree('sess-A')).toBeUndefined()
    expect(store.getNodeState('sess-B', 'src').status).toBe('loaded')
  })
})

describe('[E14] dirChangeCounts 死代码零残留', () => {
  it('store 不再暴露 dirChangeCounts / getDirChangeCounts / getDirChangeCount', () => {
    const store = useFileTreeStore()
    expect('dirChangeCounts' in store).toBe(false)
    expect('getDirChangeCounts' in store).toBe(false)
    expect('getDirChangeCount' in store).toBe(false)
  })
})

describe('[E5/缺陷 D] LRU 驱逐联动释放可重建分桶', () => {
  it('驱逐释放 tree + detailTabs，保留 expandedPaths / selectedPaths / nodeStates / gitOverlay', () => {
    const store = useFileTreeStore()
    const sid = 'sess-evict'
    store.setTree(sid, [node('a.ts')])
    store.addExpanded(sid, 'a.ts')
    store.setNodeState(sid, 'a.ts', { status: 'loaded' })
    store.setGitOverlay(sid, [{ path: 'a.ts', xyCode: ' M', status: 'modified' }])
    store.selectFile(sid, 'a.ts') // 同时建 selectedPaths + detailTabs 分区
    expect(store.getDetailTabs(sid)).toHaveLength(1)

    triggerSessionEvictions(sid)

    // 可重建分桶已释放
    expect(store.getTree(sid)).toBeUndefined()
    expect(store.getDetailTabs(sid)).toHaveLength(0)
    // 廉价 UI/元状态驱逐保留（切回不丢展开态/选中态）
    expect(store.expandedPaths.has(sid)).toBe(true)
    expect(store.selectedPaths.has(sid)).toBe(true)
    expect(store.nodeStates.has(sid)).toBe(true)
    expect(store.gitOverlay.has(sid)).toBe(true)
  })

  it('驱逐未命中 sid 幂等 no-op（无分桶不误伤其他会话）', () => {
    const store = useFileTreeStore()
    store.setTree('sess-keep', [node('keep.ts')])
    expect(() => triggerSessionEvictions('sess-never')).not.toThrow()
    expect(store.getTree('sess-keep')).toEqual([node('keep.ts')])
  })

  it('$unregisterEviction 反注册后驱逐回调不再触发', () => {
    const store = useFileTreeStore()
    const sid = 'sess-unreg'
    store.setTree(sid, [node('a.ts')])

    store.$unregisterEviction()
    triggerSessionEvictions(sid)
    expect(store.getTree(sid)).toEqual([node('a.ts')])
  })

  it('[P-01-4] 驱逐回调登记 sid；clearEvictedMark / clearSession 解除（迟到回写守卫标记）', () => {
    const store = useFileTreeStore()
    triggerSessionEvictions('sess-mark')
    expect(store.isSessionEvicted('sess-mark')).toBe(true)
    // 未驱逐的 sid 查询为 false
    expect(store.isSessionEvicted('sess-other')).toBe(false)
    // 重开解除（loadTree 入口通道）
    store.clearEvictedMark('sess-mark')
    expect(store.isSessionEvicted('sess-mark')).toBe(false)
    // 永久销毁解除（clearSession 通道，防集合残留）
    triggerSessionEvictions('sess-del')
    expect(store.isSessionEvicted('sess-del')).toBe(true)
    store.clearSession('sess-del')
    expect(store.isSessionEvicted('sess-del')).toBe(false)
  })
})
