/**
 * OutputFileWatcher 单测（realtime-file-refresh 设计实体 E14）——mock 型：fs.watch 经构造注入
 * 替身，事件由测试直接灌入监听器；轮次调度经注入队列手动排空（零真实 IO、零 timer）。
 *
 * 覆盖（api.md 单测清单 / 设计开关表行 15-16）：
 * - 事件 → 合帧上抛：同轮多事件一帧、跨轮两帧；每 (sessionId, taskId) 至多一个 watcher（重复 watch 幂等）
 * - unwatch / unwatchSession / dispose：关闭句柄、事件不再成帧；其他任务 / 其他 session 不受影响
 * - 文件被删（事件时 fileExists=false）：仍先发一次 onOutputChanged（lost 重拉边沿）→ 关 watcher + warn；
 *   watcher 被拆后再次 watch = 重挂边沿（fileExists=false + 构造抛 → 返回 false 不入表）
 * - error 事件：只拆该任务 watcher + warn（其他任务不动）；再次 watch 重挂成功
 *
 * 运行：cd packages/runtime && npx vitest run src/infra/system/output-file-watcher.test.ts
 */
import { describe, it, expect, vi, afterEach } from 'vitest'
import { EventEmitter } from 'node:events'
import { OutputFileWatcher } from './output-file-watcher.js'

class FakeWatcher extends EventEmitter {
  close = vi.fn()
}

type MountRecord = { file: string; opts: { persistent?: boolean }; watcher: FakeWatcher; emit: () => void; fireError: (err: NodeJS.ErrnoException) => void }

function makeRig() {
  const mounts: MountRecord[] = []
  const flushQueue: Array<() => void> = []
  const frames: Array<{ sessionId: string; taskId: string }> = []
  const missing = new Set<string>()
  const nonRegular = new Set<string>()
  const throwOnWatch = new Set<string>()
  const onOutputChanged = vi.fn((sessionId: string, taskId: string) => frames.push({ sessionId, taskId }))

  const watchImpl = vi.fn((file: string, opts: { persistent?: boolean }, listener: () => void) => {
    if (throwOnWatch.has(file)) {
      const err = Object.assign(new Error(`ENOENT: no such file or directory, watch '${file}'`), { code: 'ENOENT' })
      throw err
    }
    const watcher = new FakeWatcher()
    const record: MountRecord = {
      file,
      opts,
      watcher,
      emit: () => listener(),
      fireError: (err) => watcher.emit('error', err),
    }
    mounts.push(record)
    return watcher
  })

  const watcher = new OutputFileWatcher({
    onOutputChanged,
    watchImpl: watchImpl as never,
    scheduleFlush: (cb) => {
      flushQueue.push(cb)
    },
    fileExists: (file) => !missing.has(file),
    fileIsRegular: (file) => !missing.has(file) && !nonRegular.has(file),
  })

  return {
    watcher,
    mounts,
    frames,
    onOutputChanged,
    watchImpl,
    missing,
    nonRegular,
    throwOnWatch,
    flush: () => {
      const queued = flushQueue.splice(0)
      for (const cb of queued) cb()
    },
    pendingFlushCount: () => flushQueue.length,
  }
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('OutputFileWatcher 挂载与合帧', () => {
  it('watch 挂一个单文件 watcher（persistent:false）；同轮多事件合为一次 onOutputChanged', () => {
    const rig = makeRig()
    expect(rig.watcher.watch('s1', 't1', '/logs/t1.log')).toBe(true)
    expect(rig.mounts).toHaveLength(1)
    expect(rig.mounts[0].opts).toEqual({ persistent: false })
    expect(rig.watcher.isWatching('s1', 't1')).toBe(true)

    rig.mounts[0].emit()
    rig.mounts[0].emit()
    rig.mounts[0].emit()
    expect(rig.onOutputChanged).not.toHaveBeenCalled()
    rig.flush()
    expect(rig.frames).toEqual([{ sessionId: 's1', taskId: 't1' }])
    expect(rig.onOutputChanged).toHaveBeenCalledTimes(1)

    // 跨轮：新事件 → 新一帧
    rig.mounts[0].emit()
    rig.flush()
    expect(rig.frames).toHaveLength(2)
  })

  it('同一 (sessionId, taskId) 重复 watch 幂等（不新建 watcher）；不同任务各一个', () => {
    const rig = makeRig()
    expect(rig.watcher.watch('s1', 't1', '/logs/t1.log')).toBe(true)
    expect(rig.watcher.watch('s1', 't1', '/logs/t1.log')).toBe(true)
    expect(rig.watcher.watch('s1', 't2', '/logs/t2.log')).toBe(true)
    expect(rig.mounts).toHaveLength(2)
    expect(rig.watcher.watchedKeysForTests()).toEqual(['s1\u0000t1', 's1\u0000t2'])

    // 路径变了（registry 重写）→ 摘旧挂新
    expect(rig.watcher.watch('s1', 't1', '/logs/t1-new.log')).toBe(true)
    expect(rig.mounts).toHaveLength(3)
    expect(rig.mounts[0].watcher.close).toHaveBeenCalledTimes(1)
    expect(rig.mounts[2].file).toBe('/logs/t1-new.log')
  })
})

describe('OutputFileWatcher 退订与销毁（退订后零帧）', () => {
  it('unwatch 关闭该任务 watcher：之后事件零帧', () => {
    const rig = makeRig()
    rig.watcher.watch('s1', 't1', '/logs/t1.log')
    rig.mounts[0].emit()
    rig.flush()
    expect(rig.frames).toHaveLength(1)

    rig.watcher.unwatch('s1', 't1')
    expect(rig.mounts[0].watcher.close).toHaveBeenCalledTimes(1)
    expect(rig.watcher.isWatching('s1', 't1')).toBe(false)

    // 迟到事件（已在队列 / 关闭后误触）不再成帧
    rig.mounts[0].emit()
    rig.flush()
    expect(rig.frames).toHaveLength(1)
    // 幂等
    expect(() => rig.watcher.unwatch('s1', 't1')).not.toThrow()
  })

  it('unwatchSession 只关该 session：其他 session / 任务照常', () => {
    const rig = makeRig()
    rig.watcher.watch('s1', 't1', '/logs/t1.log')
    rig.watcher.watch('s1', 't2', '/logs/t2.log')
    rig.watcher.watch('s2', 't3', '/logs/t3.log')
    rig.watcher.unwatchSession('s1')
    expect(rig.mounts[0].watcher.close).toHaveBeenCalledTimes(1)
    expect(rig.mounts[1].watcher.close).toHaveBeenCalledTimes(1)
    expect(rig.mounts[2].watcher.close).not.toHaveBeenCalled()
    expect(rig.watcher.isWatching('s1', 't1')).toBe(false)
    expect(rig.watcher.isWatching('s2', 't3')).toBe(true)

    rig.mounts[2].emit()
    rig.flush()
    expect(rig.frames).toEqual([{ sessionId: 's2', taskId: 't3' }])
  })

  it('dispose 关闭全部 watcher 且不再接受 watch', () => {
    const rig = makeRig()
    rig.watcher.watch('s1', 't1', '/logs/t1.log')
    rig.watcher.dispose()
    expect(rig.mounts[0].watcher.close).toHaveBeenCalledTimes(1)
    expect(rig.watcher.watch('s1', 't1', '/logs/t1.log')).toBe(false)
    expect(rig.mounts).toHaveLength(1)
    rig.mounts[0].emit()
    rig.flush()
    expect(rig.frames).toHaveLength(0)
    rig.watcher.dispose()
  })
})

describe('OutputFileWatcher 不可信输出面（文件被删 / watch error / 构造抛）', () => {
  it('文件被删（事件时 fileExists=false）：先发一次 onOutputChanged 再关 watcher + warn（B6 顺序前提）', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const rig = makeRig()
    rig.watcher.watch('s1', 't1', '/logs/t1.log')
    rig.missing.add('/logs/t1.log')

    rig.mounts[0].emit()
    rig.flush()
    expect(rig.frames).toEqual([{ sessionId: 's1', taskId: 't1' }])
    expect(rig.mounts[0].watcher.close).toHaveBeenCalledTimes(1)
    expect(rig.watcher.isWatching('s1', 't1')).toBe(false)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0][0])).toContain('output file missing')
    expect(String(warn.mock.calls[0][0])).toContain('s1')
    expect(String(warn.mock.calls[0][0])).toContain('t1')

    // 关后不再发帧
    rig.mounts[0].emit()
    rig.flush()
    expect(rig.frames).toHaveLength(1)
  })

  it('文件缺失时再订阅：watch 构造抛 → 返回 false 且不入表（watching=false）', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const rig = makeRig()
    rig.throwOnWatch.add('/logs/gone.log')
    expect(rig.watcher.watch('s1', 't1', '/logs/gone.log')).toBe(false)
    expect(rig.watcher.isWatching('s1', 't1')).toBe(false)
    expect(rig.watcher.watchedKeysForTests()).toEqual([])
    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0][0])).toContain('ENOENT')
  })

  it('输出文件被置换为非普通文件（FIFO/设备/目录）：按 lost 处理——先发一帧再拆 watcher + warn（P2-3）', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const rig = makeRig()
    rig.watcher.watch('s1', 't1', '/logs/t1.log')
    // 文件存在但不是普通文件（existsSync(FIFO)=true，lstat().isFile()=false）
    rig.nonRegular.add('/logs/t1.log')

    rig.mounts[0].emit()
    rig.flush()
    expect(rig.frames).toEqual([{ sessionId: 's1', taskId: 't1' }])
    expect(rig.mounts[0].watcher.close).toHaveBeenCalledTimes(1)
    expect(rig.watcher.isWatching('s1', 't1')).toBe(false)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0][0])).toContain('not a regular file')
    expect(String(warn.mock.calls[0][0])).toContain('s1')
    expect(String(warn.mock.calls[0][0])).toContain('t1')

    // 拆后不再发帧（自动 re-tail 不会由持续观察引入挂起）
    rig.mounts[0].emit()
    rig.flush()
    expect(rig.frames).toHaveLength(1)
  })

  it('error 事件：只拆该任务 watcher + warn；再次 watch 为重挂边沿（成功恢复观测）', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const rig = makeRig()
    rig.watcher.watch('s1', 't1', '/logs/t1.log')
    rig.watcher.watch('s1', 't2', '/logs/t2.log')

    rig.mounts[0].fireError(Object.assign(new Error('EACCES'), { code: 'EACCES' }))
    expect(rig.mounts[0].watcher.close).toHaveBeenCalledTimes(1)
    expect(rig.watcher.isWatching('s1', 't1')).toBe(false)
    expect(rig.watcher.isWatching('s1', 't2')).toBe(true)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0][0])).toContain('EACCES')

    // 拆后事件零帧
    rig.mounts[0].emit()
    rig.flush()
    expect(rig.frames).toHaveLength(0)

    // 下一次 watch（outputWatch 订阅边沿）重挂：新 watcher 生效
    expect(rig.watcher.watch('s1', 't1', '/logs/t1.log')).toBe(true)
    expect(rig.mounts).toHaveLength(3)
    rig.mounts[2].emit()
    rig.flush()
    expect(rig.frames).toEqual([{ sessionId: 's1', taskId: 't1' }])
  })
})
