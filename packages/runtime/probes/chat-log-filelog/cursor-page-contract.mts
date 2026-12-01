/** cursor 前缀页契约：session.history{cursor} 带 pathVersion，Message.ordinal 为物理行号。 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ClientMessage, Message } from '@taiji/shared'
import { TailReaderRegistry } from '../../src/services/session/tail-reader-registry.js'
import { SessionLogService } from '../../src/services/session-log/session-log-service.js'
import { SessionMessageHandler, type SessionHandlerContext } from '../../src/transport/session-message-handler.js'

const SID = 'cursor-contract-session'
const dir = mkdtempSync(join(tmpdir(), 'chatlog-cursor-contract-'))
const file = join(dir, 'session.jsonl')
const header = { type: 'session', version: 3, id: SID, timestamp: new Date().toISOString(), cwd: dir }
const entries = [
  { type: 'message', id: 'e1', parentId: null, timestamp: new Date().toISOString(), message: { role: 'user', content: 'u1', timestamp: 1 } },
  { type: 'message', id: 'e2', parentId: 'e1', timestamp: new Date().toISOString(), message: { role: 'assistant', content: 'a2', timestamp: 2 } },
  { type: 'message', id: 'e3', parentId: 'e2', timestamp: new Date().toISOString(), message: { role: 'user', content: 'u3', timestamp: 3 } },
  { type: 'message', id: 'e4', parentId: 'e3', timestamp: new Date().toISOString(), message: { role: 'assistant', content: 'a4', timestamp: 4 } },
]
writeFileSync(file, [header, ...entries].map((entry) => JSON.stringify(entry)).join('\n') + '\n')

try {
  const tailReaders = new TailReaderRegistry({
    resolveFile: () => file,
    send: () => {},
    instance: 'cursor-contract-runtime',
    isActive: () => true,
  })
  tailReaders.ensure(SID).tick()
  const chatLog = new SessionLogService({
    tailReaders,
    scanner: { readSeedEntries: async () => ({ entries: [], truncated: false, loadedTurns: 0, totalTurnsEstimate: 0 }) },
    seq: { reserveSeq: () => 0 },
  })
  const historyMessages: Message[] = entries.slice(0, 2).map((entry, index) => ({
    id: entry.id,
    piEntryId: entry.id,
    role: entry.message.role as 'user' | 'assistant',
    content: entry.message.content,
    status: 'complete',
    timestamp: index + 1,
  }))
  let reply: Record<string, unknown> | undefined
  const ctx = {
    reply: (_ws: unknown, _id: string | undefined, _type: string, payload: Record<string, unknown>) => { reply = payload },
    send: () => {},
    sendError: () => {},
    nextPushId: () => 'push-1',
    sessionService: {
      chatLog,
      getHistory: async () => ({ messages: historyMessages, truncated: true, loadedTurns: 1, totalTurnsEstimate: 2 }),
    },
  } as unknown as SessionHandlerContext
  const handler = new SessionMessageHandler(ctx)
  const request = { type: 'session.history', payload: { sessionId: SID, cursor: 'e3' }, id: 'cursor-request' } as ClientMessage

  await handler.handleSessionMessage(request, {} as never)
  assert.ok(reply !== undefined, 'cursor history reply missing')
  assert.deepEqual(reply['pathVersion'], chatLog.pathVersion(SID), 'cursor reply carries runtime pathVersion')
  assert.equal(reply['watermark'], 4, 'cursor reply carries current file watermark without advancing it')
  assert.equal(reply['prepend'], true, 'cursor reply remains prepend page')
  assert.equal(reply['windowStartOrdinal'], 1, 'cursor reply exposes first physical ordinal')
  const ordinals = (reply['messages'] as Message[]).map((message) => message.ordinal)
  assert.deepEqual(ordinals, [1, 2], 'cursor messages use physical JSONL line ordinals')
  assert.equal(chatLog.entryOrdinals(SID).get('e4'), 4, 'tail reader retains physical ordinal for later entries')
  console.log('CURSOR_PAGE_CONTRACT_OK pathVersion=present ordinals=1,2')
} finally {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
}
