/**
 * 后台任务输出观测订阅单测（realtime-file-refresh bashtail 枝 E12 / E14）：mock 型，
 * 零真实 fs（registry 读经 listTasks spy，watcher 经窄接口替身）。
 *
 * 覆盖：
 * - 订阅 refCount：首个 outputWatch 挂一次 watcher（路径 = registry 条目 outputFile，零推导）；
 *   再次订阅 refCount+1 不新建；退订递减，归零才 unwatch；退订后幂等回 watching=false
 * - 条目不存在 / 已终态 / watcher 未注入 / 挂载失败 → watching=false（不报错、不入表）
 * - watcher 因 error / 文件被删被拆后，再次 outputWatch = 重挂边沿
 * - exit 边沿：checkForChanges 检测到 registry 变化后，对已终态任务释放订阅并关 watcher（B3）
 * - session 删除：unwatch(sessionId) 释放该 session 全部订阅 + unwatchSession（其他 session 不动）
 * - dispose 清空订阅并关 watcher
 * - handler：backgroundTask.outputWatch / outputUnwatch 两 RPC 回执形状 + 端口缺省
 *   background_task_unsupported（route-coverage 认领面）
 *
 * 运行：cd packages/runtime && npx vitest run test/background-task-output-watch.test.ts
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import type { BackgroundTaskRegistryEntry } from '@zhushanwen/extension-protocol'
import type { ClientMessage } from '@taiji/shared'
import {
  BackgroundTaskService,
  type BackgroundTaskOutputWatcher,
} from '../src/services/background-task/background-task-service.js'
import {
  SessionMessageHandler,
  type SessionHandlerContext,
} from '../src/transport/session-message-handler.js'

const SID = 'sess-bg-watch'
const OTHER_SID = 'sess-bg-watch-other'
const TASK_ID = 'bt-20261215-aaaaaa'
const OUTPUT_FILE = '/tmp/fake-bg/task.log'
const STARTED_AT = 1_700_000_000_000

function makeEntry(overrides: Partial<BackgroundTaskRegistryEntry> = {}): BackgroundTaskRegistryEntry {
  return {
    taskId: TASK_ID,
    pid: 12345,
    command: 'for i in 1 2 3; do echo line-$i; sleep 1; done',
    outputFile: OUTPUT_FILE,
    startedAt: STARTED_AT,
    state: 'running',
    ownerPiPid: 999,
    sessionId: SID,
    ...overrides,
  }
}

type FakeWatcherRig = {
  watcher: BackgroundTaskOutputWatcher
  active: Map<string, string>
  watchCalls: Array<{ sessionId: string; taskId: string; outputFile: string }>
  unwatchCalls: Array<{ sessionId: string; taskId: string }>
  unwatchSessionCalls: string[]
  mountResult: { value: boolean }
}

function makeFakeWatcher(): FakeWatcherRig {
  const active = new Map<string, string>()
  const watchCalls: FakeWatcherRig['watchCalls'] = []
  const unwatchCalls: FakeWatcherRig['unwatchCalls'] = []
  const unwatchSessionCalls: string[] = []
  const mountResult = { value: true }
  const key = (sid: string, tid: string): string => `${sid}\u0000${tid}`
  const watcher: BackgroundTaskOutputWatcher = {
    watch: vi.fn((sid: string, tid: string, file: string) => {
      watchCalls.push({ sessionId: sid, taskId: tid, outputFile: file })
      if (!mountResult.value) return false
      active.set(key(sid, tid), file)
      return true
    }),
    unwatch: vi.fn((sid: string, tid: string) => {
      unwatchCalls.push({ sessionId: sid, taskId: tid })
      active.delete(key(sid, tid))
    }),
    unwatchSession: vi.fn((sid: string) => {
      unwatchSessionCalls.push(sid)
      for (const k of [...active.keys()]) {
        if (k.startsWith(`${sid}\u0000`)) active.delete(k)
      }
    }),
    isWatching: vi.fn((sid: string, tid: string) => active.has(key(sid, tid))),
  }
  return { watcher, active, watchCalls, unwatchCalls, unwatchSessionCalls, mountResult }
}

/** 组装 service：listTasks spy 返回给定条目（零真实 fs）。 */
function makeService(entries: BackgroundTaskRegistryEntry[]) {
  const onTasksChanged = vi.fn()
  const service = new BackgroundTaskService({ onTasksChanged, piAgentDir: '/nonexistent-agent-dir-for-unit-test' })
  let current = entries
  const listSpy = vi.spyOn(service, 'listTasks').mockImplementation(() => ({ entries: current, corrupted: false }))
  return {
    service,
    onTasksChanged,
    setEntries: (next: BackgroundTaskRegistryEntry[]) => {
      current = next
    },
    listSpy,
  }
}

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('BackgroundTaskService.outputWatch refCount 与生命周期', () => {
  it('首个订阅挂 watcher（outputFile 取 registry 条目）；再次订阅 refCount+1 不新建；归零才 unwatch', () => {
    const rig = makeFakeWatcher()
    const { service } = makeService([makeEntry()])
    service.setOutputFileWatcher(rig.watcher)

    expect(service.outputWatch(SID, TASK_ID)).toBe(true)
    expect(rig.watchCalls).toEqual([{ sessionId: SID, taskId: TASK_ID, outputFile: OUTPUT_FILE }])

    // 第二订阅方（split mode 多 panel）：refCount+1，不新建 watcher
    expect(service.outputWatch(SID, TASK_ID)).toBe(true)
    expect(rig.watchCalls).toHaveLength(1)

    // 第一次退订：仍有订阅方 → watching 保持 true，不关 watcher
    expect(service.outputUnwatch(SID, TASK_ID)).toBe(true)
    expect(rig.unwatchCalls).toHaveLength(0)

    // 归零：关闭 watcher，回 watching=false
    expect(service.outputUnwatch(SID, TASK_ID)).toBe(false)
    expect(rig.unwatchCalls).toEqual([{ sessionId: SID, taskId: TASK_ID }])

    // 幂等：无订阅再退订 → false
    expect(service.outputUnwatch(SID, TASK_ID)).toBe(false)
    expect(rig.unwatchCalls).toHaveLength(1)
  })

  it('条目不存在 / 已终态（exited / orphaned）→ watching=false 且不挂 watcher', () => {
    const rig = makeFakeWatcher()
    const { service, setEntries } = makeService([])
    service.setOutputFileWatcher(rig.watcher)
    expect(service.outputWatch(SID, TASK_ID)).toBe(false)
    expect(rig.watchCalls).toHaveLength(0)

    setEntries([makeEntry({ state: 'exited', exitCode: 0, reason: 'natural' })])
    expect(service.outputWatch(SID, TASK_ID)).toBe(false)
    setEntries([makeEntry({ state: 'orphaned' })])
    expect(service.outputWatch(SID, TASK_ID)).toBe(false)
    expect(rig.watchCalls).toHaveLength(0)
  })

  it('watcher 未注入 / 挂载失败（输出文件不可挂）→ watching=false，不残留订阅', () => {
    const rig = makeFakeWatcher()
    const { service } = makeService([makeEntry()])
    // 未注入
    expect(service.outputWatch(SID, TASK_ID)).toBe(false)

    service.setOutputFileWatcher(rig.watcher)
    rig.mountResult.value = false
    expect(service.outputWatch(SID, TASK_ID)).toBe(false)
    expect(rig.watchCalls).toHaveLength(1)
    // 未入表：随后的退订幂等 false，不产生 unwatch 调用
    expect(service.outputUnwatch(SID, TASK_ID)).toBe(false)
    expect(rig.unwatchCalls).toHaveLength(0)
  })

  it('watcher 被拆（error / 文件被删）后再订阅 = 重挂边沿；重挂失败拆订阅', () => {
    const rig = makeFakeWatcher()
    const { service } = makeService([makeEntry()])
    service.setOutputFileWatcher(rig.watcher)
    expect(service.outputWatch(SID, TASK_ID)).toBe(true)
    rig.active.clear() // 模拟 watcher 因 error / 文件被删被关闭

    expect(service.outputWatch(SID, TASK_ID)).toBe(true)
    expect(rig.watchCalls).toHaveLength(2)

    rig.active.clear()
    rig.mountResult.value = false
    expect(service.outputWatch(SID, TASK_ID)).toBe(false)
    // 重挂失败即拆订阅（下次订阅边沿再试）
    expect(service.outputUnwatch(SID, TASK_ID)).toBe(false)
  })

  it('exit 边沿：checkForChanges 后已终态任务的订阅释放 + watcher 关闭（B3）', () => {
    const rig = makeFakeWatcher()
    const { service, setEntries } = makeService([makeEntry()])
    service.setOutputFileWatcher(rig.watcher)
    service.markWatched(SID)
    expect(service.outputWatch(SID, TASK_ID)).toBe(true)

    // 退出前：条目仍 running → 订阅保留
    service.checkForChanges()
    expect(rig.unwatchCalls).toHaveLength(0)

    // 退出：registry 终态 → checkForChanges 的 reap 释放订阅并关 watcher
    setEntries([makeEntry({ state: 'exited', exitCode: 0, reason: 'natural' })])
    service.checkForChanges()
    expect(rig.unwatchCalls).toEqual([{ sessionId: SID, taskId: TASK_ID }])
    expect(rig.active.size).toBe(0)
    // 终态后订阅（抽屉重开）→ watching=false
    expect(service.outputWatch(SID, TASK_ID)).toBe(false)
    expect(service.outputUnwatch(SID, TASK_ID)).toBe(false)
  })

  it('exit 边沿：条目从 registry 消失（LRU 淘汰 / 损坏清表）同样释放订阅', () => {
    const rig = makeFakeWatcher()
    const { service, setEntries } = makeService([makeEntry()])
    service.setOutputFileWatcher(rig.watcher)
    service.markWatched(SID)
    expect(service.outputWatch(SID, TASK_ID)).toBe(true)

    setEntries([])
    service.checkForChanges()
    expect(rig.unwatchCalls).toEqual([{ sessionId: SID, taskId: TASK_ID }])
  })

  it('session 删除：unwatch(sid) 释放该 session 全部订阅 + unwatchSession；其他 session 不动', () => {
    const rig = makeFakeWatcher()
    const { service, setEntries } = makeService([makeEntry(), makeEntry({ taskId: 'bt-2', sessionId: OTHER_SID })])
    service.setOutputFileWatcher(rig.watcher)
    expect(service.outputWatch(SID, TASK_ID)).toBe(true)
    expect(service.outputWatch(OTHER_SID, 'bt-2')).toBe(true)
    setEntries([makeEntry(), makeEntry({ taskId: 'bt-2', sessionId: OTHER_SID })])

    service.unwatch(SID)
    expect(rig.unwatchSessionCalls).toEqual([SID])
    expect(rig.active.has(`${OTHER_SID}\u0000bt-2`)).toBe(true)
    expect(rig.active.has(`${SID}\u0000${TASK_ID}`)).toBe(false)
  })

  it('dispose 清空全部订阅并关 watcher', () => {
    const rig = makeFakeWatcher()
    const { service } = makeService([makeEntry()])
    service.setOutputFileWatcher(rig.watcher)
    expect(service.outputWatch(SID, TASK_ID)).toBe(true)
    service.dispose()
    expect(rig.unwatchCalls).toEqual([{ sessionId: SID, taskId: TASK_ID }])
    expect(service.outputUnwatch(SID, TASK_ID)).toBe(false)
  })
})

// ── handler RPC（E12）──────────────────────────────────────────────────────

type CapturedReply = { id: string | undefined; type: string; payload: Record<string, unknown> }
type CapturedError = { code: string; message: string; id: string | undefined; details?: Record<string, unknown> }

function makeHandler(port: Record<string, unknown> | undefined) {
  const replies: CapturedReply[] = []
  const errors: CapturedError[] = []
  const ctx = {
    send: vi.fn(),
    sendError: vi.fn((_ws: unknown, code: string, message: string, id: string | undefined, details?: Record<string, unknown>) => {
      errors.push({ code, message, id, details })
    }),
    reply: vi.fn((_ws: unknown, id: string | undefined, type: string, payload: Record<string, unknown>) => {
      replies.push({ id, type, payload })
    }),
    sessionService: port ? { backgroundTasks: port } : {},
  }
  const handler = new SessionMessageHandler(ctx as unknown as SessionHandlerContext)
  return { handler, replies, errors }
}

function msg(type: string, payload: Record<string, unknown>, id = 'm-1'): ClientMessage {
  return { type, id, payload } as unknown as ClientMessage
}

const WS = {} as never

describe('SessionMessageHandler backgroundTask.outputWatch / outputUnwatch（E12）', () => {
  it('routes 认领两 RPC（handles 清单含新消息）', () => {
    const { handler } = makeHandler(undefined)
    expect(handler.handles).toContain('backgroundTask.outputWatch')
    expect(handler.handles).toContain('backgroundTask.outputUnwatch')
  })

  it('outputWatch：转发 service.outputWatch，回 backgroundTask.outputWatchResult{sessionId,taskId,watching}', async () => {
    const outputWatch = vi.fn(() => true)
    const { handler, replies, errors } = makeHandler({ outputWatch, outputUnwatch: vi.fn(() => false) })
    await handler.handleSessionMessage(msg('backgroundTask.outputWatch', { sessionId: SID, taskId: TASK_ID }), WS)
    expect(outputWatch).toHaveBeenCalledWith(SID, TASK_ID)
    expect(errors).toHaveLength(0)
    expect(replies).toEqual([
      { id: 'm-1', type: 'backgroundTask.outputWatchResult', payload: { sessionId: SID, taskId: TASK_ID, watching: true } },
    ])
  })

  it('outputUnwatch：转发 service.outputUnwatch，回 backgroundTask.outputUnwatchResult（watching=false）', async () => {
    const outputUnwatch = vi.fn(() => false)
    const { handler, replies } = makeHandler({ outputWatch: vi.fn(() => true), outputUnwatch })
    await handler.handleSessionMessage(msg('backgroundTask.outputUnwatch', { sessionId: SID, taskId: TASK_ID }), WS)
    expect(outputUnwatch).toHaveBeenCalledWith(SID, TASK_ID)
    expect(replies).toEqual([
      { id: 'm-1', type: 'backgroundTask.outputUnwatchResult', payload: { sessionId: SID, taskId: TASK_ID, watching: false } },
    ])
  })

  it('端口缺省 → background_task_unsupported（与既有三 RPC 同口径）', async () => {
    const { handler, errors, replies } = makeHandler(undefined)
    await handler.handleSessionMessage(msg('backgroundTask.outputWatch', { sessionId: SID, taskId: TASK_ID }), WS)
    await handler.handleSessionMessage(msg('backgroundTask.outputUnwatch', { sessionId: SID, taskId: TASK_ID }), WS)
    expect(replies).toHaveLength(0)
    expect(errors.map((e) => e.code)).toEqual(['background_task_unsupported', 'background_task_unsupported'])
    expect(errors[0].details).toEqual({ sessionId: SID })
  })
})
