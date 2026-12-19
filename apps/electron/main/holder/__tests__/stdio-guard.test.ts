import { EventEmitter } from 'node:events'
import { describe, expect, it } from 'vitest'
import { installStdioErrorGuard } from '../stdio-guard.js'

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
