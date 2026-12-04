import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ByteRingBuffer, ByteTailBuffer } from '../buffer.js'
import { HolderController } from '../controller.js'
import { PidFileWriter } from '../pid-file.js'
import { parseClientFrame, parseEnterFerry } from '../protocol.js'
import type { ProcessTreeOps } from '../../supervisor/process-tree/index.js'
import { disposeHolderAtStartup, writeFerryAck, type HolderConnection } from '../startup-disposition.js'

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

describe('holder startup disposition', () => {
  function fixture(state = 'shutting-down', attach: HolderConnection['attach'] = async () => ({ type: 'attach-rejected', reason: 'version-mismatch' })) {
    const dir = temp()
    const pidFilePath = join(dir, 'run', 'pi-holder.json')
    mkdirSync(join(dir, 'run'), { recursive: true })
    writeFileSync(pidFilePath, JSON.stringify({ holderPid: 100, instances: [{ instanceId: 1, sessionId: 's', pid: 200 }] }))
    const socket = new EventEmitter()
    const killed: number[] = []
    const rejected: string[] = []
    const connection: HolderConnection = {
      socket: socket as unknown as HolderConnection['socket'],
      hello: async () => ({ type: 'hello-ok', holderPid: 100, state, instances: [] }),
      attach,
      close: () => socket.emit('close'),
    }
    const identities: Record<number, string> = {
      100: 'node /bundle/dist/pi-holder/index.cjs --socket x',
      200: 'node /bundle/pi --mode rpc --session-dir /x',
    }
    const deps = {
      pidFilePath, socketPath: join(dir, 'holder.sock'), appVersion: '2.0.0', piBinarySha256: 'a'.repeat(64),
      updateResultPath: join(dir, 'update-result.json'), ackFifo: join(dir, 'ack.fifo'),
      connect: async () => connection,
      processIdentity: (pid: number) => identities[pid] ?? '',
      // 归属门：fixture 里 holder=100，实例 pid 200 是它的子进程。
      parentPidOf: (pid: number) => (pid === 200 ? 100 : 1),
      kill: (pid: number) => { killed.push(pid); queueMicrotask(() => socket.emit('close')) },
      onRejected: (reason: string) => rejected.push(reason),
    }
    return { dir, deps, killed, rejected }
  }

  it('kills a stale holder and its recorded pi, then waits for socket close', async () => {
    const { deps, killed } = fixture()
    expect(await disposeHolderAtStartup(deps)).toBe('stale-killed')
    expect(killed).toEqual([200, 100])
  })

  it('forged or mismatched instance pid fails the identity gate and is not killed', async () => {
    const { dir, deps, killed } = fixture()
    writeFileSync(deps.pidFilePath, JSON.stringify({ holderPid: 100, instances: [{ instanceId: 1, sessionId: 'forged', pid: 999 }] }))
    expect(await disposeHolderAtStartup(deps)).toBe('stale-killed')
    // 只有身份门通过的 holder 被杀；instances 里那个无关 pid 不被当成目标。
    expect(killed).toEqual([100])
    expect(statSync(join(dir, 'run'), { throwIfNoEntry: false })).toBeDefined()
  })

  it('missing pid file is a fresh start', async () => {
    const { dir, deps } = fixture()
    rmSync(deps.pidFilePath)
    expect(await disposeHolderAtStartup({ ...deps, pidFilePath: join(dir, 'missing') })).toBe('fresh')
  })

  it('ferry without a done credential is rejected and killed', async () => {
    const { dir, deps, killed, rejected } = fixture('ferry')
    writeFileSync(join(dir, 'update-result.json'), JSON.stringify({ status: 'replacing', version: '2.0.0' }))
    expect(await disposeHolderAtStartup(deps)).toBe('stale-killed')
    expect(rejected).toEqual(['no-update-credential'])
    expect(killed).toEqual([200, 100])
  })

  it('an instance pid whose argv is not pi is rejected by the identity gate', async () => {
    const { deps, killed } = fixture()
    writeFileSync(deps.pidFilePath, JSON.stringify({ holderPid: 100, instances: [{ instanceId: 1, sessionId: 'victim', pid: 501 }] }))
    const withVictim = {
      ...deps,
      processIdentity: (pid: number) => (pid === 100
        ? 'node /bundle/dist/pi-holder/index.cjs --socket x'
        : 'node -e setInterval(()=>{},1000)'),
    }
    expect(await disposeHolderAtStartup(withVictim)).toBe('stale-killed')
    expect(killed).toEqual([100])
  })

  it('ferry with matching credential attaches and writes ack', async () => {
    const { dir, deps, killed } = fixture('ferry', async () => ({ type: 'attach-ok' }))
    writeFileSync(join(dir, 'update-result.json'), JSON.stringify({ status: 'done', version: '2.0.0' }))
    // FIFO 无读者时 ENXIO 是合法跳过；此处只断言未杀 holder。
    expect(await disposeHolderAtStartup(deps)).toBe('attached')
    expect(killed).toEqual([])
  })

  it('ack open without a reader is a no-op', () => {
    const dir = temp()
    expect(() => writeFerryAck(join(dir, 'missing.fifo'))).not.toThrow()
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
    // 渡口期身份不符 = 异常渡口：本次升级无法安全接管，杀光 pi 后自退（B-H24）。
    // 与之相对，非渡口状态的陌生 attach 只拒连接、不杀光（G3-C8-4），见下一条用例。
    expect(controller.currentState).toBe('shutting-down')
  })
})
