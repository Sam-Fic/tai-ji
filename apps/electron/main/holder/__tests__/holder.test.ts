import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ByteRingBuffer, ByteTailBuffer } from '../buffer.js'
import { HolderController } from '../controller.js'
import { PidFileWriter } from '../pid-file.js'
import { parseClientFrame, parseEnterFerry } from '../protocol.js'
import type { ProcessTreeOps } from '../../supervisor/process-tree/index.js'

const dirs: string[] = []
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }) })

function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'holder-unit-'))
  dirs.push(dir)
  return dir
}

const tree: ProcessTreeOps = {
  gracefulSignalAvailable: true,
  enumerateDescendants: () => [],
  killTree: () => {},
  isSafeToKill: () => false,
}

describe('holder byte buffer', () => {
  it('replays from checkpoint in order with one batch of credit', () => {
    const buffer = new ByteRingBuffer()
    buffer.append(Buffer.from('one\ntwo\nthree\n'))
    expect(buffer.nextBatch()?.lines).toEqual(['one', ''])
    expect(buffer.nextBatch()).toBeUndefined()
    expect(buffer.acknowledge(4).to).toBe(4)
    buffer.discardThrough(4)
    buffer.resetDelivery()
    expect(buffer.nextBatch()).toMatchObject({ from: 4, to: 8, lines: ['two', ''] })
    expect(() => buffer.acknowledge(4)).toThrow(/unexpected ack/)
  })

  it('slices an oversized unfinished line so backpressure can be released', () => {
    const buffer = new ByteRingBuffer()
    buffer.append(Buffer.from('x'.repeat(1024 * 1024 + 1)))
    expect(buffer.nextBatch()).toMatchObject({ from: 0, to: 1024 * 1024, lines: ['x'.repeat(1024 * 1024)] })
    expect(() => buffer.discardThrough(10)).toThrow(/invalid checkpoint/)
  })

  it('keeps only the stderr tail byte limit', () => {
    const tail = new ByteTailBuffer(5)
    tail.append(Buffer.from('123'))
    tail.append(Buffer.from('4567'))
    expect(tail.toString()).toBe('34567')
  })
})

describe('holder protocol', () => {
  it('accepts the documented frames and rejects socket ferry control', () => {
    expect(parseClientFrame('{"type":"enter-ferry"}')).toBeNull()
    expect(parseClientFrame('{"type":"hello","runtimeId":"r1"}')).toEqual({ type: 'hello', runtimeId: 'r1' })
    expect(parseEnterFerry(JSON.stringify({ type: 'enter-ferry', appVersion: '1', expected: { toAppVersion: '2', piBinarySha256: 'a'.repeat(64) }, ackFifo: '/tmp/fifo' }))?.type).toBe('enter-ferry')
  })
})

describe('holder state machine', () => {
  it('ferry EOF without a lifeline shuts down and removes the pid file', () => {
    const dir = temp()
    const pidFile = new PidFileWriter(join(dir, 'run', 'pi-holder.json'))
    let finished = false
    const controller = new HolderController({ holderPid: 123, socketPath: join(dir, 'holder.sock'), appVersion: '1',
      piBinarySha256: 'a'.repeat(64), maxBufferedBytes: 1024, tree, pidFile, onShutdownComplete: () => { finished = true } })
    controller.initialize()
    controller.enterFerry({ type: 'enter-ferry', appVersion: '1', expected: { toAppVersion: '2', piBinarySha256: 'a'.repeat(64) }, ackFifo: join(dir, 'fifo') })
    expect(JSON.parse(readFileSync(pidFile.path, 'utf8')).mode).toBe('ferry')
    controller.stdinEof()
    expect(controller.currentState).toBe('shutting-down')
    expect(finished).toBe(true)
    expect(statSync(pidFile.path, { throwIfNoEntry: false })).toBeUndefined()
  })

  it('adopts the attaching main as lifeline and ignores the old stdin EOF', () => {
    const dir = temp()
    const pidFile = new PidFileWriter(join(dir, 'run', 'pi-holder.json'))
    let finished = false
    const controller = new HolderController({ holderPid: 123, socketPath: join(dir, 'holder.sock'), appVersion: '1',
      piBinarySha256: 'a'.repeat(64), maxBufferedBytes: 1024, tree, pidFile, onShutdownComplete: () => { finished = true } })
    controller.enterFerry({ type: 'enter-ferry', appVersion: '1', expected: { toAppVersion: '2', piBinarySha256: 'a'.repeat(64) }, ackFifo: join(dir, 'fifo') })
    const frames: unknown[] = []
    controller.handle({ send: frame => frames.push(frame) }, { type: 'attach', appVersion: '2', piBinarySha256: 'a'.repeat(64), mainPid: 456 })
    controller.stdinEof()
    expect(frames).toEqual([{ type: 'attach-ok', instances: [] }])
    expect(JSON.parse(readFileSync(pidFile.path, 'utf8'))).toMatchObject({ mode: 'normal', mainPid: 456 })
    expect(controller.currentState).toBe('normal')
    expect(finished).toBe(false)
  })

  it('rejects an attach whose version differs from the in-memory ferry record', () => {
    const dir = temp()
    const pidFile = new PidFileWriter(join(dir, 'run', 'pi-holder.json'))
    const frames: unknown[] = []
    const controller = new HolderController({ holderPid: 123, socketPath: join(dir, 'holder.sock'), appVersion: '1',
      piBinarySha256: 'a'.repeat(64), maxBufferedBytes: 1024, tree, pidFile })
    controller.enterFerry({ type: 'enter-ferry', appVersion: '1', expected: { toAppVersion: '2', piBinarySha256: 'a'.repeat(64) }, ackFifo: join(dir, 'fifo') })
    controller.handle({ send: frame => frames.push(frame) }, { type: 'attach', appVersion: '1', piBinarySha256: 'a'.repeat(64) })
    expect(frames).toEqual([{ type: 'attach-rejected', reason: 'version-mismatch' }])
    expect(controller.currentState).toBe('shutting-down')
  })
})
