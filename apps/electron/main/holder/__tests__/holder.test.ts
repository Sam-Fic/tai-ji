import { EventEmitter } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ByteRingBuffer, ByteTailBuffer } from '../buffer.js'
import { HolderController } from '../controller.js'
import { relocateSessionLogTree } from '../instance.js'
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

  it('relabel 帧接受可选 sessionLogPath 并透传；缺省形态保持兼容（旧 runtime → 新 holder）', () => {
    expect(parseClientFrame('{"type":"relabel","instanceId":1,"sessionId":"real-id"}')).toEqual({ type: 'relabel', instanceId: 1, sessionId: 'real-id' })
    expect(parseClientFrame('{"type":"relabel","instanceId":1,"sessionId":"real-id","sessionLogPath":"/x/logs/pi.jsonl"}'))
      .toEqual({ type: 'relabel', instanceId: 1, sessionId: 'real-id', sessionLogPath: '/x/logs/pi.jsonl' })
    expect(parseClientFrame('{"type":"relabel","instanceId":1,"sessionId":"real-id","sessionLogPath":42}')).toBeNull()
  })
})

describe('holder session log relocate（relabel tee 树迁移，dmg-r1-4）', () => {
  it('logs 全部条目（含归档代）迁到真实 id 树，tempId 树整树回收', () => {
    const dir = temp()
    const oldLogs = join(dir, 'ext-sessions', 'temp-id-1', 'logs')
    const newLogs = join(dir, 'ext-sessions', 'real-id-1', 'logs')
    mkdirSync(oldLogs, { recursive: true })
    writeFileSync(join(oldLogs, 'pi-2026-01-01.jsonl'), '{"type":"_spawn_boundary"}\n')
    writeFileSync(join(oldLogs, 'pi-2026-01-01.jsonl.1.gz'), 'gz-archive')
    relocateSessionLogTree(join(oldLogs, 'pi-2026-01-01.jsonl'), join(newLogs, 'pi-2026-01-01.jsonl'))
    expect(readFileSync(join(newLogs, 'pi-2026-01-01.jsonl'), 'utf8')).toContain('_spawn_boundary')
    expect(readFileSync(join(newLogs, 'pi-2026-01-01.jsonl.1.gz'), 'utf8')).toBe('gz-archive')
    // tempId 树整树回收：logs/ 与 <tempId>/ 父目录均不存在（空壳不残留成 ext-sessions 孤儿）
    expect(existsSync(join(dir, 'ext-sessions', 'temp-id-1'))).toBe(false)
  })

  it('tempId 树有兄弟域时：logs 迁走并回收，父目录保留不越权删（ADR-0141 安全条件）', () => {
    const dir = temp()
    const oldTree = join(dir, 'ext-sessions', 'temp-id-2')
    mkdirSync(join(oldTree, 'logs'), { recursive: true })
    mkdirSync(join(oldTree, 'attachments'), { recursive: true })
    writeFileSync(join(oldTree, 'logs', 'pi-2026-01-01.jsonl'), 'line\n')
    writeFileSync(join(oldTree, 'attachments', 'a.png'), 'png')
    relocateSessionLogTree(
      join(oldTree, 'logs', 'pi-2026-01-01.jsonl'),
      join(dir, 'ext-sessions', 'real-id-2', 'logs', 'pi-2026-01-01.jsonl'),
    )
    expect(readFileSync(join(dir, 'ext-sessions', 'real-id-2', 'logs', 'pi-2026-01-01.jsonl'), 'utf8')).toBe('line\n')
    expect(existsSync(join(oldTree, 'logs'))).toBe(false)
    // 兄弟域数据原样保留：整树回收归会话删除链，迁移不越权
    expect(readFileSync(join(oldTree, 'attachments', 'a.png'), 'utf8')).toBe('png')
  })

  it('同名冲突：冲突文件留旧树、对侧文件不覆盖、父目录保留（未迁空不回收）', () => {
    const dir = temp()
    const oldLogs = join(dir, 'ext-sessions', 'temp-id-3', 'logs')
    const newLogs = join(dir, 'ext-sessions', 'real-id-3', 'logs')
    mkdirSync(oldLogs, { recursive: true })
    mkdirSync(newLogs, { recursive: true })
    writeFileSync(join(oldLogs, 'pi-2026-01-01.jsonl'), 'old\n')
    writeFileSync(join(newLogs, 'pi-2026-01-01.jsonl'), 'new\n')
    relocateSessionLogTree(join(oldLogs, 'pi-2026-01-01.jsonl'), join(newLogs, 'pi-2026-01-01.jsonl'))
    expect(readFileSync(join(newLogs, 'pi-2026-01-01.jsonl'), 'utf8')).toBe('new\n')
    expect(readFileSync(join(oldLogs, 'pi-2026-01-01.jsonl'), 'utf8')).toBe('old\n')
    expect(existsSync(join(dir, 'ext-sessions', 'temp-id-3'))).toBe(true)
  })

  it('旧树无 logs/（无 tee 产生）→ no-op 不抛，也不建空壳新树', () => {
    const dir = temp()
    expect(() => relocateSessionLogTree(
      join(dir, 'ext-sessions', 'temp-id-4', 'logs', 'pi-2026-01-01.jsonl'),
      join(dir, 'ext-sessions', 'real-id-4', 'logs', 'pi-2026-01-01.jsonl'),
    )).not.toThrow()
    expect(existsSync(join(dir, 'ext-sessions', 'real-id-4'))).toBe(false)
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
      hello: async () => ({ type: 'hello-ok', holderPid: 100, state, instances: [], holderAppVersion: '2.0.0' }),
      attach,
      close: () => socket.emit('close'),
    }
    const identities: Record<number, string> = {
      100: 'node /bundle/dist/pi-holder/index.cjs --socket x',
      200: 'node /bundle/pi --mode rpc --session-dir /x',
    }
    const deps = {
      pidFilePath, socketPath: join(dir, 'holder.sock'), appVersion: '2.0.0', piBinarySha256: 'a'.repeat(64),
      updateResultPath: join(dir, 'update-result.json'), ackFlagPath: join(dir, 'update', 'pi-holder-ferry-ack'),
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
    // attach 完成 → ack 标志文件落盘（脚本 S5b 轮读的事实源）；此处只断言未杀 holder。
    expect(await disposeHolderAtStartup(deps)).toBe('attached')
    expect(killed).toEqual([])
    expect(existsSync(join(dir, 'update', 'pi-holder-ferry-ack'))).toBe(true)
  })

  it('ack 标志原子落盘（tmp+rename）；写失败落 updater.log 不静默', () => {
    const dir = temp()
    const logPath = join(dir, 'updater.log')
    writeFerryAck(join(dir, 'update', 'pi-holder-ferry-ack'), logPath)
    expect(existsSync(join(dir, 'update', 'pi-holder-ferry-ack'))).toBe(true)
    // 目录不可写（update 路径被文件占据）→ 写失败留痕，不抛出
    mkdirSync(join(dir, 'blocked'), { recursive: true })
    writeFileSync(join(dir, 'blocked-file'), 'x')
    writeFerryAck(join(dir, 'blocked-file', 'nested', 'ack'), logPath)
    expect(readFileSync(logPath, 'utf8')).toContain('ferry-ack write failed')
  })
})

describe('holder orphan frame policy', () => {
  /** 复现链锁定：runtime 的 HolderChildProcess 对 kill/stdin/relabel/resume/ack/checkpoint 一律
   *  fire-and-forget，删除会话后 pi 已退出（实例表已删）但收尾帧仍在路上——controller 若回 error
   *  帧，runtime 侧无 waiter 配对，会当连接级 fatal 关掉整个 runtime（docs/todo/holder-orphan-
   *  error-frame-runtime-suicide.md）。单向帧对已回收实例必须静默丢弃。 */
  it('drops one-way frames for a reclaimed instance instead of answering with an error frame', () => {
    const dir = temp()
    const pidFile = new PidFileWriter(join(dir, 'run', 'pi-holder.json'))
    const controller = new HolderController({ holderPid: 123, socketPath: join(dir, 'holder.sock'), appVersion: '1',
      piBinarySha256: 'a'.repeat(64), maxBufferedBytes: 1024, tree, pidFile })
    controller.initialize()
    const frames: unknown[] = []
    const connection = { send: (frame: unknown) => frames.push(frame) }
    for (const frame of [
      { type: 'ack', instanceId: 999, offset: 10 },
      { type: 'checkpoint', instanceId: 999, offset: 10 },
      { type: 'stdin', instanceId: 999, data: 'x' },
      { type: 'kill', instanceId: 999 },
      { type: 'relabel', instanceId: 999, sessionId: 'sid' },
      { type: 'resume', instanceId: 999 },
    ] as const) controller.handle(connection, frame)
    expect(frames).toEqual([])
  })

  it('still answers request-response frames (attach) with a rejection instead of dropping them', () => {
    const dir = temp()
    const pidFile = new PidFileWriter(join(dir, 'run', 'pi-holder.json'))
    const controller = new HolderController({ holderPid: 123, socketPath: join(dir, 'holder.sock'), appVersion: '1',
      piBinarySha256: 'a'.repeat(64), maxBufferedBytes: 1024, tree, pidFile })
    controller.initialize()
    const frames: { type?: string }[] = []
    controller.handle({ send: (frame: { type?: string }) => frames.push(frame) }, { type: 'attach', appVersion: '2', piBinarySha256: 'a'.repeat(64), mainPid: 456 })
    expect(frames[0]?.type).toBe('attach-rejected')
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

  it('接管后（normal + lifeline）enter-ferry 回 REJECTED 不杀 pi（dmg-r2-3）', () => {
    const dir = temp()
    const pidFile = new PidFileWriter(join(dir, 'run', 'pi-holder.json'))
    let finished = false
    const controller = new HolderController({ holderPid: 123, socketPath: join(dir, 'holder.sock'), appVersion: '1',
      piBinarySha256: 'a'.repeat(64), maxBufferedBytes: 1024, tree, pidFile, onShutdownComplete: () => { finished = true } })
    controller.enterFerry({ type: 'enter-ferry', appVersion: '1', expected: { toAppVersion: '2', piBinarySha256: 'a'.repeat(64) }, ackFifo: join(dir, 'fifo') })
    const frames: unknown[] = []
    controller.handle({ send: frame => frames.push(frame) }, { type: 'attach', appVersion: '2', piBinarySha256: 'a'.repeat(64), mainPid: 456 })
    expect(controller.currentState).toBe('normal')

    // 修复前：拒绝路径走 invalidTransition → beginShutdown(1)，渡口要保的全部 pi 被杀；
    // 修复后：拒绝即答（与 enter-ferry 冲突同语义），不进收尾、pi 不动。
    const outcome = controller.enterFerry({ type: 'enter-ferry', appVersion: '1', expected: { toAppVersion: '3', piBinarySha256: 'a'.repeat(64) }, ackFifo: join(dir, 'fifo') })
    expect(outcome).toEqual({ ok: false, code: 'HOLDER_FERRY_REJECTED' })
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
