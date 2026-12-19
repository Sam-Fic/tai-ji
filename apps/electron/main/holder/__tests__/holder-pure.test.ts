/**
 * holder 纯逻辑单元（默认档可跑，零 fs）：版本门 / stdio 错误守卫 / 死亡事件监听。
 *
 * 三份原文件（adoptable-version / stdio-guard / holder-lost-watch）并入同一宿主：
 * 每份新文件都要付一次模块装载开销，test-growth 门以 files +1 / CPU 棘轮两条线约束，
 * 并簇即回到阈值内（断言与用例名零变化）。
 */
import { EventEmitter } from 'node:events'
import { describe, expect, it, vi } from 'vitest'
import { isHolderAdoptable, MIN_ADOPTABLE_HOLDER_VERSION } from '../adoptable-version.js'
import { installStdioErrorGuard } from '../stdio-guard.js'
import { armAdoptedLost, armSpawnedLost } from '../holder-lost.js'

// ══════ 来源: adoptable-version.test.ts ══════

describe('isHolderAdoptable', () => {
  it('地板值本身可接管', () => {
    expect(isHolderAdoptable(MIN_ADOPTABLE_HOLDER_VERSION)).toBe(true)
  })

  it('高于地板可接管（major/minor/patch 三轴各采一行）', () => {
    expect(isHolderAdoptable('999.0.0')).toBe(true)
    expect(isHolderAdoptable('0.99.0')).toBe(true)
    expect(isHolderAdoptable('0.13.16')).toBe(true)
  })

  it('低于地板不可接管', () => {
    expect(isHolderAdoptable('0.13.14')).toBe(false)
    expect(isHolderAdoptable('0.12.99')).toBe(false)
    expect(isHolderAdoptable('0.0.1')).toBe(false)
  })

  it('预发布段低于同三段正式版：同三段预发布不可接管、预发布升正式过线可接管', () => {
    const floor = MIN_ADOPTABLE_HOLDER_VERSION
    expect(isHolderAdoptable(`${floor}-alpha.1`)).toBe(false)
    expect(isHolderAdoptable(`${floor}-rc`)).toBe(false)
    // 0.13.14 正式 < 0.13.15：预发布态不可能越过同三段正式地板。
    expect(isHolderAdoptable('0.13.14')).toBe(false)
  })

  it('缺失与不可解析均不可接管（含 holder 缺 TAIJI_APP_VERSION 的 unknown 形态）', () => {
    expect(isHolderAdoptable(undefined)).toBe(false)
    expect(isHolderAdoptable('unknown')).toBe(false)
    expect(isHolderAdoptable('')).toBe(false)
    expect(isHolderAdoptable('garbage')).toBe(false)
    expect(isHolderAdoptable('1.2')).toBe(false)
    expect(isHolderAdoptable('1.2.3.4')).toBe(false)
    expect(isHolderAdoptable('01.13.15')).toBe(false)
    expect(isHolderAdoptable(123)).toBe(false)
    expect(isHolderAdoptable(null)).toBe(false)
    expect(isHolderAdoptable({})).toBe(false)
  })

  it('三段数值逐段比较（不做字符串序：9 < 10 数值成立）', () => {
    // 字符串序会把 '0.9.0' 排在 '0.13.15' 之后；数值序必须判低于地板。
    expect(isHolderAdoptable('0.9.0')).toBe(false)
    expect(isHolderAdoptable('10.0.0')).toBe(true)
  })

  it('首尾空白容差：trim 后可解析即按值判定', () => {
    expect(isHolderAdoptable(` ${MIN_ADOPTABLE_HOLDER_VERSION} `)).toBe(true)
  })

  it('semver 预发布相对序的可观察边界：同三段预发布恒低于地板、更高三段的预发布可过线', () => {
    expect(isHolderAdoptable(`${MIN_ADOPTABLE_HOLDER_VERSION}-alpha`)).toBe(false)
    expect(isHolderAdoptable(`${MIN_ADOPTABLE_HOLDER_VERSION}-alpha.1.build.7`)).toBe(false)
    expect(isHolderAdoptable('0.14.0-alpha')).toBe(true)
    expect(isHolderAdoptable('0.13.16-rc.1')).toBe(true)
  })
})

// ══════ 来源: stdio-guard.test.ts ══════

/** 形态对齐 process.stdout/stderr 的最小Writable 面（on + write），零 fs、默认档可跑。 */
class FakeWriteStream extends EventEmitter {
  readonly writes: string[] = []
  write(chunk: string): boolean {
    this.writes.push(chunk)
    return true
  }
}

describe('installStdioErrorGuard', () => {
  it('给流挂 error 监听：error 事件不再逃逸为未捕获异常', () => {
    const stream = new FakeWriteStream()
    installStdioErrorGuard(stream)
    expect(stream.listenerCount('error')).toBe(1)
    expect(() => stream.emit('error', new Error('EPIPE'))).not.toThrow()
  })

  it('守卫永不向流回写：error 被吞掉且 write 零调用（防自激循环）', () => {
    const stream = new FakeWriteStream()
    installStdioErrorGuard(stream)
    stream.emit('error', new Error('EPIPE'))
    expect(stream.writes).toEqual([])
  })

  it('对照：未装守卫时 error 事件按 EventEmitter 语义抛出——失败面真实存在', () => {
    const stream = new EventEmitter()
    expect(() => stream.emit('error', new Error('EPIPE'))).toThrow('EPIPE')
  })
})

// ══════ 来源: holder-lost-watch.test.ts ══════

describe('armAdoptedLost（接管态：生命线 socket close = holder 死亡）', () => {
  it('socket close 触发 onLost 恰一次（once 语义）', () => {
    const socket = new EventEmitter()
    const onLost = vi.fn()
    armAdoptedLost(socket as never, onLost)
    socket.emit('close')
    socket.emit('close')
    expect(onLost).toHaveBeenCalledTimes(1)
  })

  it('disarm 后自发 close 不误判（顺序契约：main 自发 destroy 先 disarm）', () => {
    const socket = new EventEmitter()
    const onLost = vi.fn()
    const watch = armAdoptedLost(socket as never, onLost)
    watch.disarm()
    socket.emit('close')
    expect(onLost).not.toHaveBeenCalled()
  })
})

describe('armSpawnedLost（spawned 态：child exit = holder 死亡）', () => {
  it('child exit 触发 onLost 恰一次', () => {
    const child = new EventEmitter() as EventEmitter & { exitCode: number | null; signalCode: string | null }
    child.exitCode = null
    child.signalCode = null
    const onLost = vi.fn()
    armSpawnedLost(child as never, onLost)
    child.emit('exit', 1, 'SIGKILL')
    child.emit('exit', 1, 'SIGKILL')
    expect(onLost).toHaveBeenCalledTimes(1)
  })

  it('disarm 后正常收尾的 exit 不误判（顺序契约：close() 的 stdin.end 先 disarm）', () => {
    const child = new EventEmitter() as EventEmitter & { exitCode: number | null; signalCode: string | null }
    child.exitCode = null
    child.signalCode = null
    const onLost = vi.fn()
    const watch = armSpawnedLost(child as never, onLost)
    watch.disarm()
    child.emit('exit', 0, null)
    expect(onLost).not.toHaveBeenCalled()
  })

  it('arm 时死亡事实已置位 → 同步补发（P2：exit 单发事件被 settle off 消费后的挂空窗口）', () => {
    const child = new EventEmitter() as EventEmitter & { exitCode: number | null; signalCode: string | null }
    child.exitCode = 1
    child.signalCode = null
    const onLost = vi.fn()
    const watch = armSpawnedLost(child as never, onLost)
    expect(onLost).toHaveBeenCalledTimes(1)
    // 补发形态的句柄 disarm 为 no-op（无监听可摘），不得误伤后续事实
    expect(() => watch.disarm()).not.toThrow()
    child.emit('exit', 1, null)
    expect(onLost).toHaveBeenCalledTimes(1)
  })

  it('arm 时死亡事实未置位但随后 exit → 正常触发（补发不吞活进程死亡）', () => {
    const child = new EventEmitter() as EventEmitter & { exitCode: number | null; signalCode: string | null }
    child.exitCode = null
    child.signalCode = null
    const onLost = vi.fn()
    armSpawnedLost(child as never, onLost)
    child.emit('exit', 0, null)
    expect(onLost).toHaveBeenCalledTimes(1)
  })

  it('arm 时死亡事实已置位 → 同步补发（P3：close 单发事件在 arm 前已发射的挂空窗口）', () => {
    const socket = new EventEmitter() as EventEmitter & { destroyed: boolean }
    socket.destroyed = true
    const onLost = vi.fn()
    const watch = armAdoptedLost(socket as never, onLost)
    expect(onLost).toHaveBeenCalledTimes(1)
    expect(() => watch.disarm()).not.toThrow()
    socket.emit('close')
    expect(onLost).toHaveBeenCalledTimes(1)
  })

  it('arm 时 socket 未毁但随后 close → 正常触发（补发不吞活连接死亡）', () => {
    const socket = new EventEmitter() as EventEmitter & { destroyed: boolean }
    socket.destroyed = false
    const onLost = vi.fn()
    armAdoptedLost(socket as never, onLost)
    socket.emit('close')
    expect(onLost).toHaveBeenCalledTimes(1)
  })

  it('两形态监听互不串扰（同一 onLost 可分别挂 socket 与 child；补发后 disarm 为 no-op 不误伤）', () => {
    const socket = new EventEmitter() as EventEmitter & { destroyed: boolean }
    const child = new EventEmitter() as EventEmitter & { exitCode: number | null; signalCode: string | null }
    socket.destroyed = false
    child.exitCode = null
    child.signalCode = null
    const onLost = vi.fn()
    const watchSocket = armAdoptedLost(socket as never, onLost)
    const watchChild = armSpawnedLost(child as never, onLost)
    socket.emit('close')
    expect(onLost).toHaveBeenCalledTimes(1)
    watchSocket.disarm()
    child.emit('exit', 0, null)
    expect(onLost).toHaveBeenCalledTimes(2)
    watchChild.disarm()
    child.emit('exit', 0, null)
    socket.emit('close')
    expect(onLost).toHaveBeenCalledTimes(2)
  })
})
