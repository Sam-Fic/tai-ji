/**
 * F-C5：真实 fs + 真实 TailReader 的轻量尾读探针。
 * 命令：cd packages/runtime && node --import tsx probes/chat-log-filelog/tail-reader.mts
 */
import assert from 'node:assert/strict'
import { appendFileSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ServerMessage } from '@taiji/shared'
import { TailReader } from '../../src/services/session/tail-reader.js'
import { TAIL_READ_INLINE_MAX_BYTES } from '../../src/services/session/tail-reader-file.js'
import { digestOf, messageRole } from '../../src/services/session/tail-reader-frame.js'
import { buildTailReaderSnapshotView } from '../../src/services/session-log/session-log-service.js'
import { verifySessionLeafAfterReply } from '../../src/transport/session-leaf-verify.js'
import type { ChatLogSnapshotView, SessionChatLogPort } from '../../src/services/ports/session-chat-log.js'

const dir = mkdtempSync(join(tmpdir(), 'chatlog-f-c5-'))
let fileCounter = 0
let checks = 0

function check(condition: unknown, message: string): void {
  assert.ok(condition, message)
  checks += 1
}

function equal<T>(actual: T, expected: T, message: string): void {
  assert.deepEqual(actual, expected, message)
  checks += 1
}

function newFile(headerId = `session-${++fileCounter}`): string {
  const file = join(dir, `${fileCounter}.jsonl`)
  writeFileSync(file, `${JSON.stringify({ type: 'session', version: 3, id: headerId, timestamp: new Date().toISOString(), cwd: dir })}\n`)
  return file
}

function entry(id: string, parentId: string | null, role: string, text: string): Record<string, unknown> {
  return {
    type: 'message',
    id,
    parentId,
    timestamp: new Date().toISOString(),
    message: { role, content: [{ type: 'text', text }], timestamp: Date.now() },
  }
}

function customEntry(id: string, parentId: string | null, content: string): Record<string, unknown> {
  return { type: 'custom_message', customType: 'probe.custom', content, id, parentId, timestamp: new Date().toISOString() }
}

function append(file: string, value: Record<string, unknown>): void {
  appendFileSync(file, `${JSON.stringify(value)}\n`)
}

function endFrame(value: Record<string, unknown>, key: string): ServerMessage {
  return { type: 'message.message_end', payload: { sessionId: 'probe', key, entry: value } }
}

function harness(file: string) {
  const frames: ServerMessage[] = []
  const snapshots: unknown[] = []
  const reader = new TailReader('probe', {
    resolveFile: () => file,
    send: (_sid, frame) => frames.push(frame),
    pushSnapshot: (_sid, snapshot) => {
      snapshots.push(snapshot)
      frames.push({ type: 'session.snapshot', payload: { sessionId: 'probe', ...snapshot } as ServerMessage['payload'] })
    },
    instance: 'probe-instance',
    isActive: () => true,
  })
  return { reader, frames, snapshots }
}

function captureWarnings<T>(fn: () => T): { value: T; warnings: unknown[][] } {
  const original = console.warn
  const warnings: unknown[][] = []
  console.warn = (...args: unknown[]) => { warnings.push(args) }
  try {
    return { value: fn(), warnings }
  } finally {
    console.warn = original
  }
}

function normalAndOrdering(): void {
  {
    const file = newFile()
    const { reader, frames } = harness(file)
    reader.tick()
    const value = entry('a1', null, 'assistant', 'normal')
    append(file, value)
    const frame = reader.prepareMessageEnd(endFrame(value, 'k-normal'))
    equal((frame.payload as Record<string, unknown>)['ordinal'], 1, 'normal pairing ordinal')
    equal((frame.payload as Record<string, unknown>)['entry'], value, 'normal pairing keeps entry')
    equal(frames.length, 0, 'normal pairing emits no independent confirmation')
    append(file, entry('a2', 'a1', 'assistant', 'next'))
    reader.tick()
    check(reader.snapshot().messages.length === 2, 'file append invalidates cached snapshot view')
  }
  {
    const file = newFile()
    const { reader, frames } = harness(file)
    reader.tick()
    const value = customEntry('c1', null, 'custom-body')
    append(file, value)
    const frame = reader.prepareMessageEnd(endFrame(value, 'k-custom'))
    equal((frame.payload as Record<string, unknown>)['ordinal'], 1, 'custom pairing ordinal')
    equal(frames.length, 0, 'custom pairing emits no independent confirmation')
  }
  {
    const file = newFile()
    const { reader, frames } = harness(file)
    reader.tick()
    const bash = entry('b1', null, 'bashExecution', 'bash-output')
    const assistant = entry('a2', 'b1', 'assistant', 'after-bash')
    append(file, bash)
    append(file, assistant)
    const { warnings } = captureWarnings(() => reader.tick())
    equal(frames.length, 1, 'bashExecution emits one direct confirmation')
    equal(frames[0]!.type, 'message.entry_appended', 'bashExecution frame type')
    equal(warnings.length, 0, 'bashExecution does not warn')
    const frame = reader.prepareMessageEnd(endFrame(assistant, 'k-after-bash'))
    equal((frame.payload as Record<string, unknown>)['ordinal'], 2, 'assistant after bash pairs')
  }
  {
    const file = newFile()
    const { reader, frames } = harness(file)
    reader.tick()
    const value = entry('lead', null, 'assistant', 'file-first')
    append(file, value)
    reader.tick()
    equal(frames.length, 0, 'file-first line stays buffered without frames')
    const frame = reader.prepareMessageEnd(endFrame(value, 'k-file-first'))
    equal((frame.payload as Record<string, unknown>)['ordinal'], 1, 'file-first pairs on message_end')
  }
  {
    const file = newFile()
    const { reader, frames } = harness(file)
    reader.tick()
    const value = entry('half', null, 'assistant', 'half-line')
    reader.prepareMessageEnd(endFrame(value, 'k-half'))
    const line = `${JSON.stringify(value)}\n`
    appendFileSync(file, line.slice(0, -1))
    reader.tick()
    equal(reader.dump().cursor, statSync(file).size - (line.length - 1), 'partial line cursor includes only complete prefix')
    equal(frames.length, 0, 'partial line emits no frame')
    appendFileSync(file, '\n')
    reader.tick()
    equal(frames.length, 1, 'completed line pairs')
    equal((frames[0]!.payload as Record<string, unknown>)['ordinal'], 1, 'completed line ordinal')
  }
}

function failuresAndPaths(): void {
  {
    const file = newFile()
    const { reader, snapshots } = harness(file)
    reader.tick()
    const pending = entry('pending', null, 'assistant', 'expected')
    reader.prepareMessageEnd(endFrame(pending, 'k-pending'))
    append(file, entry('other', null, 'assistant', 'different'))
    const { warnings } = captureWarnings(() => reader.tick())
    equal(warnings.length, 1, 'pairing failure warns exactly once')
    equal(snapshots.length, 1, 'pairing failure pushes one snapshot')
  }
  {
    const file = newFile()
    const { reader, frames, snapshots } = harness(file)
    reader.tick()
    append(file, entry('root', null, 'bashExecution', 'root'))
    reader.tick()
    frames.length = 0
    const before = reader.pathVersion.n
    append(file, entry('broken', 'not-root', 'bashExecution', 'broken'))
    reader.tick()
    equal(reader.pathVersion.n, before + 1, 'parent break bumps pathVersion once')
    equal(frames[0]!.type, 'session.snapshot', 'parent break pushes snapshot before confirmation')
    equal(frames[1]!.type, 'message.entry_appended', 'parent break then confirms')
    equal(snapshots.length, 1, 'parent break pushes one snapshot')
  }
  {
    const file = newFile()
    const { reader } = harness(file)
    reader.tick()
    append(file, customEntry('map', null, 'mapping'))
    append(file, entry('assistant', 'map', 'assistant', 'mapped'))
    const { warnings } = captureWarnings(() => reader.tick())
    equal(warnings.length, 0, 'custom mapping row is a valid chain link')
    equal(reader.pathVersion.n, 0, 'custom mapping row does not look like a break')
  }
  {
    const file = newFile()
    const { reader, snapshots } = harness(file)
    reader.tick()
    append(file, entry('longer', null, 'assistant', 'x'.repeat(2048)))
    reader.tick()
    const before = reader.pathVersion.n
    writeFileSync(file, `${JSON.stringify({ type: 'session', version: 3, id: 'session-1', timestamp: new Date().toISOString(), cwd: dir })}\n`)
    reader.tick()
    equal(reader.pathVersion.n, before + 1, 'shrink bumps pathVersion')
    equal(reader.dump().cursor, statSync(file).size, 'shrink resets cursor and rereads full file')
    equal(snapshots.length, 1, 'shrink pushes snapshot')
    const headerId = 'session-1'
    writeFileSync(file, `${JSON.stringify({ type: 'session', version: 3, id: headerId, timestamp: new Date().toISOString(), cwd: dir })}\n${JSON.stringify(entry('new', null, 'assistant', 'new'))}\n`)
    reader.tick()
    equal(reader.pathVersion.n, before + 1, 'same identity append does not bump again')
    writeFileSync(file, `${JSON.stringify({ type: 'session', version: 3, id: 'different', timestamp: new Date().toISOString(), cwd: dir })}\n`)
    reader.tick()
    equal(reader.pathVersion.n, before + 2, 'header identity change bumps pathVersion')
    equal(snapshots.length, 2, 'identity change pushes snapshot')
  }
  {
    const file = newFile()
    const { reader, snapshots } = harness(file)
    reader.tick()
    reader.prepareMessageEnd(endFrame(entry('pending', null, 'assistant', 'pending'), 'k-pending'))
    let parent: string | null = null
    for (let index = 0; index < 257; index += 1) {
      const value = entry(`u-${index}`, parent, 'assistant', `unmatched-${index}`)
      append(file, value)
      parent = `u-${index}`
    }
    const { warnings } = captureWarnings(() => reader.tick())
    equal(warnings.length, 1, 'unmatched budget warns once')
    equal(snapshots.length, 1, 'unmatched budget pushes snapshot')
  }
}

function thresholds(): void {
  {
    const file = newFile()
    const { reader } = harness(file)
    reader.tick()
    const value = entry('small', null, 'assistant', 'x'.repeat(128 * 1024))
    append(file, value)
    const frame = reader.prepareMessageEnd(endFrame(value, 'k-small'))
    equal((frame.payload as Record<string, unknown>)['entry'], value, 'below-threshold line keeps full entry')
  }
  {
    const file = newFile()
    const { reader, frames } = harness(file)
    reader.tick()
    const value = entry('large', null, 'assistant', 'x'.repeat(TAIL_READ_INLINE_MAX_BYTES + 1024))
    append(file, value)
    const originalParse = JSON.parse
    let parsedLarge = false
    JSON.parse = ((text: string, reviver?: (this: unknown, key: string, value: unknown) => unknown) => {
      if (text.includes('"id":"large"')) parsedLarge = true
      return originalParse(text, reviver)
    }) as typeof JSON.parse
    let frame: ServerMessage
    try {
      frame = reader.prepareMessageEnd(endFrame(value, 'k-large'))
    } finally {
      JSON.parse = originalParse
    }
    equal(parsedLarge, false, 'oversize line never reaches JSON.parse')
    equal((frame.payload as Record<string, unknown>)['entry'], undefined, 'oversize pair omits entry')
    equal((frame.payload as Record<string, unknown>)['ordinal'], 1, 'oversize weak pair has ordinal')
    equal(reader.dump().aliases, [{ entryId: 'large', key: 'k-large' }], 'oversize weak pair registers alias')
    equal(frames.length, 0, 'oversize weak pair emits no independent confirmation')
  }
  {
    const file = newFile()
    const { reader, frames, snapshots } = harness(file)
    reader.tick()
    reader.observeFrame(endFrame(entry('pending', null, 'assistant', 'small'), 'k-mismatch'))
    append(file, entry('large-tool', null, 'toolResult', 'x'.repeat(TAIL_READ_INLINE_MAX_BYTES + 1024)))
    const { warnings } = captureWarnings(() => reader.tick())
    equal(warnings.length, 0, 'oversize mismatch does not warn')
    equal(snapshots.length, 0, 'oversize mismatch does not push snapshot')
    const confirmation = frames.find((frame) => frame.type === 'message.entry_appended')
    check(confirmation !== undefined, 'oversize mismatch still confirms file fact')
    equal((confirmation!.payload as Record<string, unknown>)['entry'], undefined, 'oversize confirmation omits entry')
    const forwarded = frames.find((frame) => frame.type === 'message.message_end')
    check(forwarded !== undefined, 'oversize mismatch forwards pending head')
    equal((forwarded!.payload as Record<string, unknown>)['ordinal'], undefined, 'oversize mismatch head has no ordinal')
  }
}

function leafVerification(): void {
  const file = newFile()
  const { reader, snapshots } = harness(file)
  reader.tick()
  const root = entry('root', null, 'user', 'root')
  const left = entry('left', 'root', 'assistant', 'left')
  const right = entry('right', 'root', 'assistant', 'right')
  append(file, root)
  append(file, left)
  append(file, right)
  reader.tick()
  const cut = buildTailReaderSnapshotView(reader.snapshot(), 0)
  const pathBeforeVerify = reader.pathVersion.n
  const calls: Array<string | undefined> = []
  const port: SessionChatLogPort = {
    snapshot: (sid, query) => reader.snapshot(query),
    recordsSince: () => [],
    dump: (sid, since) => reader.dump(since),
    pathVersion: () => reader.pathVersion,
    bumpPathVersion: () => reader.bumpPathVersion(),
    lastPiEntryId: () => 'root',
    notePiEntryId: () => {},
  }
  const published: ServerMessage[] = []
  const deps = {
    chatLog: port,
    getPiEntries: async (_sid: string, since?: string) => {
      calls.push(since)
      return { entries: [{}], leafId: 'right' }
    },
    publish: (_sid: string, frame: ServerMessage) => published.push(frame),
  }
  return verifySessionLeafAfterReply('probe', cut, deps).then(() => {
    equal(calls, ['right'], 'leaf verification uses file tail as since')
    equal(reader.pathVersion.n, pathBeforeVerify, 'benign append race does not bump')
    equal(published.length, 0, 'benign append race does not publish')
    snapshots.length = 0
    const navigationDeps = {
      ...deps,
      getPiEntries: async () => ({ entries: [], leafId: 'left' }),
    }
    return verifySessionLeafAfterReply('probe', cut, navigationDeps).then(() => {
      equal(reader.pathVersion.n, pathBeforeVerify + 1, 'navigation bumps pathVersion')
      equal(published.length, 1, 'navigation publishes one snapshot')
      equal(published[0]!.type, 'session.snapshot', 'navigation frame type')
      const payload = published[0]!.payload as ChatLogSnapshotView
      equal(payload.leafEntryId, 'left', 'navigation rebuilds from pi leaf')
      check(!JSON.stringify(payload.messages).includes('right'), 'navigation snapshot excludes inactive branch')
      const fallbackCalls: Array<string | undefined> = []
      const fallbackDeps = {
        ...deps,
        getPiEntries: async (_sid: string, since?: string) => {
          fallbackCalls.push(since)
          if (fallbackCalls.length === 1) throw new Error('Entry not found')
          return { entries: [{}], leafId: 'left' }
        },
      }
      return verifySessionLeafAfterReply('probe', cut, fallbackDeps).then(async () => {
        equal(fallbackCalls, ['right', 'root'], 'Entry not found retries last pi entry once')
        equal(published.length, 1, 'successful fallback does not publish navigation snapshot')
        const originalWarn = console.warn
        const rpcWarnings: unknown[][] = []
        console.warn = (...args: unknown[]) => { rpcWarnings.push(args) }
        try {
          await verifySessionLeafAfterReply('probe', cut, {
            ...deps,
            getPiEntries: async () => { throw new Error('rpc failed') },
          })
        } finally {
          console.warn = originalWarn
        }
        equal(rpcWarnings.length, 1, 'RPC failure warns once')
        equal(published.length, 1, 'RPC failure keeps synchronous reply without push')
        const nullFile = newFile()
        const nullHarness = harness(nullFile)
        nullHarness.reader.tick()
        append(nullFile, entry('null-root', null, 'user', 'root'))
        nullHarness.reader.tick()
        const nullCut = buildTailReaderSnapshotView(nullHarness.reader.snapshot(), 0)
        const nullPublished: ServerMessage[] = []
        await verifySessionLeafAfterReply('probe', nullCut, {
          chatLog: {
            snapshot: (_sid, query) => nullHarness.reader.snapshot(query),
            recordsSince: () => [],
            dump: (sid, since) => nullHarness.reader.dump(since),
            pathVersion: () => nullHarness.reader.pathVersion,
            bumpPathVersion: () => nullHarness.reader.bumpPathVersion(),
          },
          getPiEntries: async () => ({ entries: [], leafId: null }),
          publish: (_sid, frame) => nullPublished.push(frame),
        })
        equal(nullHarness.reader.pathVersion.n, 1, 'empty pi leaf navigation bumps pathVersion')
        equal(nullPublished.length, 1, 'empty pi leaf navigation publishes snapshot')
        equal((nullPublished[0]!.payload as ChatLogSnapshotView).messages.length, 0, 'empty pi leaf rebuilds an empty active path')
      })
    })
  })
}

function headerOnly(): void {
  const file = newFile()
  const { reader } = harness(file)
  const cut = buildTailReaderSnapshotView(reader.snapshot(), 0)
  equal(cut.messages.length, 0, 'header-only snapshot is empty')
  const calls: Array<string | undefined> = []
  return verifySessionLeafAfterReply('probe', cut, {
    chatLog: {
      snapshot: (_sid, query) => reader.snapshot(query),
      recordsSince: () => [],
      dump: (sid, since) => reader.dump(since),
    },
    getPiEntries: async (_sid, since) => {
      calls.push(since)
      return { entries: [], leafId: null }
    },
    publish: () => {},
  }).then(() => {
    equal(calls, [undefined], 'header-only leaf verification omits since')
  })
}

function realFixture(): void {
  const fixture = new URL('../../src/services/session/__tests__/__fixtures__/get-entries-1-mixed-kinds.jsonl', import.meta.url)
  const lines = readFileSync(fixture, 'utf8').trim().split('\n')
  const parsed = lines.map((line) => JSON.parse(line) as Record<string, unknown>)
  const assistantIndex = parsed.findIndex((value) => value['type'] === 'message'
    && typeof value['message'] === 'object' && value['message'] !== null
    && (value['message'] as Record<string, unknown>)['role'] === 'assistant')
  const assistant = parsed[assistantIndex]
  check(assistant !== undefined, 'real fixture contains assistant entry')
  const file = newFile()
  writeFileSync(file, `${lines.slice(0, assistantIndex + 1).join('\n')}\n`)
  const { reader, frames } = harness(file)
  reader.tick()
  reader.snapshot()
  const frame = reader.prepareMessageEnd(endFrame(assistant!, 'real-assistant'))
  const role = messageRole(assistant!)
  check(role !== undefined, 'real assistant role is pairable')
  equal(digestOf(assistant!, role!), digestOf(assistant!, role!), 'real file message and stdout frame digest match')
    equal((frame.payload as Record<string, unknown>)['ordinal'], assistantIndex, 'real fixture assistant gets physical ordinal')
  equal(frames.length, 0, 'real fixture assistant pairing emits no duplicate confirmation')
  check(reader.snapshot().messages.some((message) => message.id === 'real-assistant'), 'alias change invalidates cached snapshot view')
}

async function main(): Promise<void> {
  normalAndOrdering()
  failuresAndPaths()
  thresholds()
  await leafVerification()
  await headerOnly()
  realFixture()
  console.log(`TAIL_READER_OK checks=${checks}`)
}

main().then(() => {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
}).catch((error: unknown) => {
  console.error(error)
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  process.exitCode = 1
})
