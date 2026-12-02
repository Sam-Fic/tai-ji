/** U1 live/reload user key：摘要队列去重、取消/编辑清理与 custom entry 读侧。 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ServerMessage } from '@taiji/shared'
import { EventInterpreter } from '../../src/services/session/event-interpreter.js'
import { TailReader } from '../../src/services/session/tail-reader.js'
import { UserKeyRegistry } from '../../src/services/session/user-key-registry.js'

const SID = 'user-key-probe'
const UUID_A = 'u-11111111-1111-4111-8111-111111111111'
const UUID_B = 'u-22222222-2222-4222-8222-222222222222'
const dir = mkdtempSync(join(tmpdir(), 'chatlog-user-key-'))

try {
  const registry = new UserKeyRegistry()
  registry.register(SID, 'same', UUID_A)
  registry.register(SID, 'same', UUID_B)
  assert.equal(registry.take(SID, 'same'), UUID_A)
  assert.equal(registry.take(SID, 'same'), UUID_B)
  assert.equal(registry.take(SID, 'same'), undefined)

  registry.register(SID, `hello\n<!--taiji:msg:${UUID_A}-->`, UUID_A)
  assert.equal(registry.take(SID, 'hello'), UUID_A)
  registry.register(SID, 'cancel-me', UUID_A)
  registry.remove(SID, UUID_A)
  assert.equal(registry.take(SID, 'cancel-me'), undefined)
  registry.register(SID, 'before', UUID_A)
  registry.update(SID, UUID_A, 'after')
  assert.equal(registry.take(SID, 'before'), undefined)
  assert.equal(registry.take(SID, 'after'), UUID_A)
  registry.register('other-session', 'same', UUID_B)
  registry.clear(SID)
  assert.equal(registry.take('other-session', 'same'), UUID_B)

  const liveKeys = new UserKeyRegistry()
  liveKeys.register(SID, 'live text', UUID_A)
  liveKeys.register(SID, 'live text', UUID_B)
  const sent: ServerMessage[] = []
  const interpreter = new EventInterpreter(SID, { send: (message) => sent.push(message), userKeys: liveKeys })
  const userEnd = (text: string): ServerMessage => ({
    type: 'message.message_end',
    payload: {
      sessionId: SID,
      entry: {
        type: 'message',
        id: 'user-entry',
        parentId: null,
        timestamp: new Date().toISOString(),
        message: { role: 'user', content: [{ type: 'text', text }], timestamp: 1 },
      },
    },
  })
  interpreter.interpret([{ kind: 'message', sessionId: SID, message: userEnd('live text') }])
  interpreter.interpret([{ kind: 'message', sessionId: SID, message: userEnd('live text') }])
  assert.equal((sent[0]!.payload as { key?: string }).key, UUID_A)
  assert.equal((sent[1]!.payload as { key?: string }).key, UUID_B)

  const file = join(dir, 'session.jsonl')
  const header = { type: 'session', version: 3, id: SID, timestamp: new Date().toISOString(), cwd: dir }
  const user = {
    type: 'message', id: 'user-entry', parentId: null, timestamp: new Date().toISOString(),
    message: { role: 'user', content: [{ type: 'text', text: 'live text' }], timestamp: 1 },
  }
  const mapping = {
    type: 'custom', id: 'mapping-entry', parentId: 'user-entry', timestamp: new Date().toISOString(),
    customType: 'taiji.client-msg-id', data: { clientUuid: UUID_A, userEntryId: 'user-entry' },
  }
  writeFileSync(file, [header, user, mapping].map((entry) => JSON.stringify(entry)).join('\n') + '\n')
  const reader = new TailReader(SID, {
    resolveFile: () => file,
    send: () => {},
    instance: 'user-key-runtime',
    isActive: () => true,
  })
  reader.tick()
  const snapshot = reader.snapshot({ includeOversizeBodies: true, checkIdentity: true })
  assert.equal(snapshot.messages.find((message) => message.piEntryId === 'user-entry')?.id, UUID_A)
  console.log('USER_KEY_OK live=u- reload=u- duplicate=fifo cancel=clean edit=clean')
} finally {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
}
