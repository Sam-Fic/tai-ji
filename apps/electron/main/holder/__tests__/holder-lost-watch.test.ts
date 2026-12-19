import { EventEmitter } from 'node:events'
import { describe, expect, it, vi } from 'vitest'
import { armAdoptedLost, armSpawnedLost } from '../holder-lost.js'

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
    const child = new EventEmitter()
    const onLost = vi.fn()
    armSpawnedLost(child as never, onLost)
    child.emit('exit', 1, 'SIGKILL')
    child.emit('exit', 1, 'SIGKILL')
    expect(onLost).toHaveBeenCalledTimes(1)
  })

  it('disarm 后正常收尾的 exit 不误判（顺序契约：close() 的 stdin.end 先 disarm）', () => {
    const child = new EventEmitter()
    const onLost = vi.fn()
    const watch = armSpawnedLost(child as never, onLost)
    watch.disarm()
    child.emit('exit', 0, null)
    expect(onLost).not.toHaveBeenCalled()
  })

  it('两形态监听互不串扰（同一 onLost 可分别挂 socket 与 child）', () => {
    const socket = new EventEmitter()
    const child = new EventEmitter()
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
