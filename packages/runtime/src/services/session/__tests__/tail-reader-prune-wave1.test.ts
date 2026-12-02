import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TailReader, type TailReaderDeps, type TailReaderSnapshot } from '../tail-reader.js'
import { readTailFileIdentityInfo, scanTailLine, TAIL_READ_INLINE_MAX_BYTES } from '../tail-reader-file.js'

let root: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'taiji-tail-prune-wave1-'))
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  vi.restoreAllMocks()
})

const SID = 'sess-prune-wave1'

function makeReader(file: string, overrides: Partial<TailReaderDeps> = {}): { reader: TailReader; sent: string[]; pushed: TailReaderSnapshot[] } {
  const sent: string[] = []
  const pushed: TailReaderSnapshot[] = []
  const deps: TailReaderDeps = {
    resolveFile: () => file,
    send: (_sid, frame) => { sent.push(frame.type) },
    pushSnapshot: (_sid, snapshot) => { pushed.push(snapshot) },
    instance: 'prune-wave1-test',
    isActive: () => true,
    ...overrides,
  }
  return { reader: new TailReader(SID, deps), sent, pushed }
}

function messageEntry(id: string, parentId: string | null, role: string, text: string): Record<string, unknown> {
  return { type: 'message', id, parentId, timestamp: 't', message: { role, content: [{ type: 'text', text }], timestamp: 1 } }
}

function headerLine(id: string): string {
  return JSON.stringify({ type: 'session', version: 3, id, timestamp: 't', cwd: root })
}

describe('prune wave1 · message 行形状校验（B4-2/B4-4）', () => {
  it('message 缺失 / null / role 非字符串 / id 非字符串的行按畸形分类', () => {
    const missing = scanTailLine(JSON.stringify({ type: 'message', id: 'f1', parentId: null, timestamp: 't' }), 1)
    expect(missing.malformed).toBe(true)
    const nullMessage = scanTailLine(JSON.stringify({ type: 'message', id: 'f2', message: null }), 2)
    expect(nullMessage.malformed).toBe(true)
    const badRole = scanTailLine(JSON.stringify({ type: 'message', id: 'f3', message: { role: 7, content: [] } }), 3)
    expect(badRole.malformed).toBe(true)
    const numericId = scanTailLine(JSON.stringify({ type: 'message', id: 7, message: { role: 'user', content: [] } }), 4)
    expect(numericId.malformed).toBe(true)
    const valid = scanTailLine(JSON.stringify(messageEntry('ok1', null, 'user', 'hi')), 5)
    expect(valid.malformed).toBeUndefined()
    expect(valid.entryId).toBe('ok1')
  })

  it('伪造行不发确认帧、走有界跳过并占序号位，快照不产出缺 ordinal 消息', () => {
    const file = join(root, 'forged.jsonl')
    writeFileSync(file, [
      headerLine(SID),
      JSON.stringify(messageEntry('u1', null, 'user', 'q1')),
      JSON.stringify({ type: 'message', id: 'f1', parentId: 'u1', timestamp: 't' }),
      JSON.stringify(messageEntry('a1', 'u1', 'assistant', 'r1')),
    ].join('\n') + '\n')
    const { reader, sent } = makeReader(file)
    reader.drainPending()
    // 初始化即跳过畸形行：不发确认帧
    expect(sent).toEqual([])
    const snapshot = reader.snapshot()
    for (const message of snapshot.messages) expect(message.ordinal).toBeDefined()
    expect(snapshot.messages.map((message) => message.id)).toEqual(['u1', 'a1'])
    // 追加伪造行（事件拍）：首拍 hold + warn，第二拍有界跳过并占序号位
    const warns: string[] = []
    vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => { warns.push(args.map(String).join(' ')) })
    appendFileSync(file, `${JSON.stringify({ type: 'message', id: 'f2', parentId: 'a1', timestamp: 't' })}\n`)
    reader.drainPending()
    expect(sent).toEqual([])
    expect(warns.some((line) => line.includes('malformed JSON'))).toBe(true)
    reader.drainPending()
    expect(sent).toEqual([])
    const snapshotAfter = reader.snapshot()
    expect(snapshotAfter.messages.map((message) => message.id)).toEqual(['u1', 'a1'])
    // 畸形行占序号位：header(0) u1(1) f1(2,跳过) a1(3) f2(4,跳过)
    expect(reader.watermark).toBe(4)
  })
})

describe('prune wave1 · 非常规文件守卫（B5-1）', () => {
  it('目录占位时快照携带 readFailed，不产出成功空快照', () => {
    const file = join(root, 'dir.jsonl')
    mkdirSync(file)
    const { reader } = makeReader(file)
    const snapshot = reader.snapshot({ checkIdentity: true })
    expect(snapshot.readFailed).toBeDefined()
    expect(snapshot.messages).toEqual([])
    expect(snapshot.watermark).toBe(-1)
  })

  it('readTailFileIdentityInfo 对目录占位回错误形态、对缺失文件回 ok 空读', () => {
    const dir = join(root, 'as-dir')
    mkdirSync(dir)
    expect(readTailFileIdentityInfo(dir).status).toBe('error')
    expect(readTailFileIdentityInfo(join(root, 'missing.jsonl'))).toEqual({ status: 'ok', bytesRead: 0 })
    expect(readTailFileIdentityInfo(undefined)).toEqual({ status: 'ok', bytesRead: 0 })
  })

  it('符号链接指向字符设备时身份读拒绝（不进入无界读）', () => {
    const link = join(root, 'zero-link.jsonl')
    symlinkSync('/dev/zero', link)
    const identity = readTailFileIdentityInfo(link)
    expect(identity.status).toBe('error')
  })
})

describe('prune wave1 · 读错误与身份变化严格分流（B5-2/C7-1）', () => {
  function sessionFile(name: string): string {
    const file = join(root, name)
    writeFileSync(file, [
      headerLine(SID),
      JSON.stringify(messageEntry('u1', null, 'user', 'q1')),
      JSON.stringify(messageEntry('a1', 'u1', 'assistant', 'r1')),
    ].join('\n') + '\n')
    return file
  }

  it('已建立身份后文件不可读：pathVersion 不动、记录不丢、不推快照、快照带 readFailed', () => {
    const file = sessionFile('unreadable.jsonl')
    const { reader, pushed } = makeReader(file)
    reader.drainPending()
    reader.observeFrame({ type: 'message.notice', payload: { sessionId: SID, key: 'n1', kind: 'skill', text: 'inline', afterOrdinal: 2 } } as never)
    const base = reader.snapshot({ checkIdentity: true })
    expect(base.pathVersion.n).toBe(0)
    expect(base.notices).toHaveLength(1)
    chmodSync(file, 0o000)
    const failed = reader.snapshot({ checkIdentity: true })
    expect(failed.readFailed).toBeDefined()
    expect(failed.pathVersion.n).toBe(0)
    expect(failed.notices).toHaveLength(1)
    expect(pushed).toHaveLength(0)
    chmodSync(file, 0o644)
    const recovered = reader.snapshot({ checkIdentity: true })
    expect(recovered.readFailed).toBeUndefined()
    expect(recovered.messages.map((message) => message.id)).toEqual(['u1', 'a1'])
    expect(recovered.notices).toHaveLength(1)
  })

  it('已 hydrate 后目录占位：显式快照回错误形态，缓存回退上一良好视图，core 视图不缩水由消费方保证', () => {
    const file = sessionFile('dir-swap.jsonl')
    const { reader, pushed } = makeReader(file)
    reader.drainPending()
    const base = reader.snapshot({ checkIdentity: true })
    expect(base.messages).toHaveLength(2)
    rmSync(file)
    mkdirSync(file)
    const failed = reader.snapshot({ checkIdentity: true })
    expect(failed.readFailed).toBeDefined()
    expect(failed.messages).toHaveLength(2)
    expect(failed.pathVersion.n).toBe(0)
    expect(pushed).toHaveLength(0)
  })

  it('首行超 4096 字节（身份头截断）：不重启、n 不逐拍递增', () => {
    const file = join(root, 'big-header.jsonl')
    writeFileSync(file, [
      JSON.stringify({ type: 'session', version: 3, id: SID, timestamp: 't', cwd: root, note: 'x'.repeat(5000) }),
      JSON.stringify(messageEntry('u1', null, 'user', 'q1')),
    ].join('\n') + '\n')
    const { reader } = makeReader(file)
    reader.drainPending()
    const first = reader.snapshot({ checkIdentity: true })
    const second = reader.snapshot({ checkIdentity: true })
    expect(first.pathVersion.n).toBe(0)
    expect(second.pathVersion.n).toBe(0)
    expect(second.messages.map((message) => message.id)).toEqual(['u1'])
  })

  it('真实整文件改写仍走身份重启（保护行为不回归）', () => {
    const file = sessionFile('rewrite.jsonl')
    const { reader } = makeReader(file)
    reader.drainPending()
    expect(reader.snapshot({ checkIdentity: true }).pathVersion.n).toBe(0)
    writeFileSync(file, [
      headerLine('session-Z-rewritten'),
      JSON.stringify(messageEntry('u9', null, 'user', 'q9')),
      JSON.stringify(messageEntry('a9', 'u9', 'assistant', 'r9')),
    ].join('\n') + '\n')
    const after = reader.snapshot({ checkIdentity: true })
    expect(after.pathVersion.n).toBe(1)
    expect(after.messages.map((message) => message.id)).toEqual(['u9', 'a9'])
  })
})

describe('prune wave1 · BOM 与日志身份（B5-4）', () => {
  it('带 BOM 的会话文件身份建立成功，整文件改写仍被识别', () => {
    const file = join(root, 'bom.jsonl')
    const body = [
      headerLine('session-A'),
      JSON.stringify(messageEntry('e1', null, 'user', 'q1')),
    ].join('\n') + '\n'
    writeFileSync(file, '\uFEFF' + body)
    const identity = readTailFileIdentityInfo(file)
    expect(identity.status).toBe('ok')
    expect(identity.status === 'ok' && identity.id).toBe('session-A')
    const { reader } = makeReader(file)
    reader.drainPending()
    expect(reader.snapshot({ checkIdentity: true }).pathVersion.n).toBe(0)
    writeFileSync(file, '\uFEFF' + [headerLine('session-Z'), JSON.stringify(messageEntry('e1', null, 'user', 'q1'))].join('\n') + '\n')
    expect(reader.snapshot({ checkIdentity: true }).pathVersion.n).toBe(1)
  })
})

describe('prune wave1 · 快照前缀排除水位豁免（A1-2/B4-3）', () => {
  it('流式起步时历史行不被前缀排除，live 确认行仍被排除（F01core 保留）', () => {
    const file = join(root, 'floor.jsonl')
    writeFileSync(file, [
      headerLine(SID),
      JSON.stringify(messageEntry('u1', null, 'user', '第一个问题')),
      JSON.stringify(messageEntry('a1', 'u1', 'assistant', '好的，这是第一个回答')),
      JSON.stringify(messageEntry('u2', 'a1', 'user', '第二个问题')),
    ].join('\n') + '\n')
    const { reader } = makeReader(file)
    reader.drainPending()
    expect(reader.snapshot().messages.map((message) => message.id)).toEqual(['u1', 'a1', 'u2'])
    reader.observeFrame({ type: 'message.message_start', payload: { key: 'a-live' } } as never)
    reader.observeFrame({ type: 'message.delta_batch', payload: { deltas: [{ key: 'a-live', contentIndex: 0, type: 'text', from: 0, text: '好的' }] } } as never)
    const during = reader.snapshot()
    expect(during.messages.map((message) => message.id)).toEqual(['u1', 'a1', 'u2'])
    expect(during.inflight.state).toBe('known-present')
  })

  it('tracker 开启后落盘的未确认行仍按前缀排除（快照不含持久层与在途副本双份）', () => {
    const file = join(root, 'floor-post.jsonl')
    writeFileSync(file, [
      headerLine(SID),
      JSON.stringify(messageEntry('u1', null, 'user', 'q')),
    ].join('\n') + '\n')
    const { reader } = makeReader(file)
    reader.drainPending()
    reader.observeFrame({ type: 'message.message_start', payload: { key: 'a-live' } } as never)
    const a2 = messageEntry('a2', 'u1', 'assistant', '好的，这是新回答')
    appendFileSync(file, `${JSON.stringify(a2)}\n`)
    reader.drainPending()
    reader.observeFrame({ type: 'message.delta_batch', payload: { deltas: [{ key: 'a-live', contentIndex: 0, type: 'text', from: 0, text: '好的' }] } } as never)
    const during = reader.snapshot()
    // a2 尚无 live 确认（无 pending 帧），开启后落盘 + 前缀命中 → 由在途副本代表，不进快照
    expect(during.messages.map((message) => message.id)).toEqual(['u1'])
    expect(during.messages.every((message) => message.id !== 'a2')).toBe(true)
  })
})

describe('prune wave1 · 超阈值 custom 行身份提取（B4-5）', () => {
  it('pi 键序（data 在 id 前）的超阈值 custom 行从行尾窗口提取 id/parentId', () => {
    const bigData = { blob: 'b'.repeat(TAIL_READ_INLINE_MAX_BYTES + 4096) }
    const line = JSON.stringify({ type: 'custom', customType: 'taiji.example', data: bigData, id: 'big-custom', parentId: 'a1', timestamp: 't' })
    const scanned = scanTailLine(line, 3)
    expect(scanned.oversize).toBe(true)
    expect(scanned.entryId).toBe('big-custom')
    expect(scanned.parentId).toBe('a1')
    expect(scanned.type).toBe('custom')
  })

  it('超阈值 custom 行落盘不断链：pathVersion 不递增、后续 entry 正常确认', () => {
    const file = join(root, 'oversize-custom.jsonl')
    writeFileSync(file, [
      headerLine(SID),
      JSON.stringify(messageEntry('u1', null, 'user', 'q1')),
      JSON.stringify(messageEntry('a1', 'u1', 'assistant', 'answer')),
    ].join('\n') + '\n')
    const { reader, sent, pushed } = makeReader(file)
    reader.drainPending()
    const bigLine = JSON.stringify({ type: 'custom', customType: 'taiji.example', data: { blob: 'b'.repeat(TAIL_READ_INLINE_MAX_BYTES + 4096) }, id: 'big-custom', parentId: 'a1', timestamp: 't' })
    appendFileSync(file, `${bigLine}\n`)
    reader.drainPending()
    expect(reader.pathVersion.n).toBe(0)
    expect(sent).toContain('message.entry_appended')
    appendFileSync(file, `${JSON.stringify(messageEntry('u2', 'big-custom', 'user', 'after'))}\n`)
    reader.drainPending()
    expect(reader.pathVersion.n).toBe(0)
    expect(pushed).toHaveLength(0)
    expect(reader.snapshot().messages.map((message) => message.id)).toEqual(['u1', 'a1', 'u2'])
  })
})

describe('prune wave1 · 常规文件守卫下的读路径（B5-1 补充）', () => {
  it('尾读器读全文件与增量块后游标推进与文件长度一致', () => {
    const file = join(root, 'regular.jsonl')
    writeFileSync(file, [
      headerLine(SID),
      JSON.stringify(messageEntry('u1', null, 'user', 'q1')),
      JSON.stringify(messageEntry('a1', 'u1', 'assistant', 'r1')),
    ].join('\n') + '\n')
    const { reader } = makeReader(file)
    reader.drainPending()
    expect(reader.dump().cursor).toBe(readFileSync(file).length)
  })

  it('增量读期间路径被置换为目录：读失败降级（状态保持、快照带 readFailed、不推快照），不阻塞', () => {
    const file = join(root, 'dir-swap.jsonl')
    writeFileSync(file, [
      headerLine(SID),
      JSON.stringify(messageEntry('u1', null, 'user', 'q1')),
    ].join('\n') + '\n')
    const { reader, pushed } = makeReader(file)
    reader.drainPending()
    expect(reader.hasTailState()).toBe(true)
    const good = reader.snapshot({ checkIdentity: true })
    expect(good.messages.map((message) => message.id)).toEqual(['u1'])
    rmSync(file)
    mkdirSync(file)
    reader.observeFrame({ type: 'message.notice', payload: { sessionId: SID, key: 'n-swap', kind: 'skill', text: 'inline', afterOrdinal: 1 } } as never)
    const snapshot = reader.snapshot({ checkIdentity: true })
    expect(snapshot.readFailed).toBeDefined()
    expect(snapshot.pathVersion.n).toBe(0)
    expect(snapshot.notices).toHaveLength(1)
    expect(pushed).toHaveLength(0)
    // 置换前有上一良好缓存：装配回退该视图，绝不产出空快照
    expect(snapshot.messages.map((message) => message.id)).toEqual(['u1'])
  })
})
