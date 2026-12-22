/**
 * U1 live/reload 消息身份（messageId）：marker 即身份——live 侧 key 由末标记提取
 * （EventInterpreter）、reload 侧 user 气泡 id 由同一提取链派生（TailReader 快照）。
 * 命令：cd packages/runtime && node --import tsx probes/chat-log-filelog/user-key.mts
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ServerMessage } from '@taiji/shared'
import { EventInterpreter } from '../../src/services/session/event-interpreter.js'
import { TailReader } from '../../src/services/session/tail-reader.js'

const SID = 'user-key-probe'
const UUID_A = '11111111-1111-4111-8111-111111111111'
const UUID_B = '22222222-2222-4222-8222-222222222222'
const dir = mkdtempSync(join(tmpdir(), 'chatlog-user-key-'))
const prevDataDir = process.env.TAIJI_AGENT_DATA_DIR
// 隔离宿主数据目录：TailReader.snapshot 的 attachments/segments 读取也落本 tmp 树
//（宿主注入 TAIJI_AGENT_DATA_DIR=~/.taiji 时 prod 准入 guard 会直接抛错）。
process.env.TAIJI_AGENT_DATA_DIR = dir

try {
  const sent: ServerMessage[] = []
  const interpreter = new EventInterpreter(SID, { send: (message) => sent.push(message) })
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
  const keyOf = (message: ServerMessage): unknown => (message.payload as { key?: unknown }).key

  // 新单形态：裸 uuid 标记 → live key = 该 uuid。
  interpreter.interpret([{ kind: 'message', sessionId: SID, message: userEnd(`live text <!--taiji:msg:${UUID_A}-->`) }])
  assert.equal(keyOf(sent[0]!), UUID_A)

  // 同一文本再次投递（新身份）→ key 随标记换代，无摘要队列缓存。
  interpreter.interpret([{ kind: 'message', sessionId: SID, message: userEnd(`live text <!--taiji:msg:${UUID_B}-->`) }])
  assert.equal(keyOf(sent[1]!), UUID_B)

  // legacy `u-` 前缀形态只读兼容 → 归一为裸 uuid。
  interpreter.interpret([{ kind: 'message', sessionId: SID, message: userEnd(`legacy <!--taiji:msg:u-${UUID_A}-->`) }])
  assert.equal(keyOf(sent[2]!), UUID_A)

  // 正文内嵌伪造标记不抢权威位（末标记语义）：取文本最后一个标记。
  interpreter.interpret([
    { kind: 'message', sessionId: SID, message: userEnd(`forged <!--taiji:msg:${UUID_A}--> real <!--taiji:msg:${UUID_B}-->`) },
  ])
  assert.equal(keyOf(sent[3]!), UUID_B)

  // 无标记 → 不写 key（不凭空造身份）。
  interpreter.interpret([{ kind: 'message', sessionId: SID, message: userEnd('no marker') }])
  assert.equal(keyOf(sent[4]!), undefined)

  const file = join(dir, 'session.jsonl')
  const header = { type: 'session', version: 3, id: SID, timestamp: new Date().toISOString(), cwd: dir }
  const userEntry = (id: string, parentId: string | null, text: string) => ({
    type: 'message',
    id,
    parentId,
    timestamp: new Date().toISOString(),
    message: { role: 'user', content: [{ type: 'text', text }], timestamp: 1 },
  })
  writeFileSync(
    file,
    [
      header,
      userEntry('user-entry', null, `live text <!--taiji:msg:${UUID_A}-->`),
      userEntry('user-legacy', 'user-entry', `legacy text <!--taiji:msg:u-${UUID_B}-->`),
      userEntry('user-plain', 'user-legacy', 'no marker'),
    ].map((entry) => JSON.stringify(entry)).join('\n') + '\n',
  )
  const reader = new TailReader(SID, {
    resolveFile: () => file,
    send: () => {},
    instance: 'user-key-runtime',
    isActive: () => true,
  })
  reader.tick()
  const snapshot = reader.snapshot({ includeOversizeBodies: true, checkIdentity: true })
  const idOf = (entryId: string): string | undefined =>
    snapshot.messages.find((message) => message.piEntryId === entryId)?.id
  assert.equal(idOf('user-entry'), UUID_A)
  assert.equal(idOf('user-legacy'), UUID_B)
  assert.equal(idOf('user-plain'), 'user-plain')
  console.log('USER_KEY_OK live=marker reload=marker legacy=normalized forged=last-marker')
} finally {
  if (prevDataDir === undefined) delete process.env.TAIJI_AGENT_DATA_DIR
  else process.env.TAIJI_AGENT_DATA_DIR = prevDataDir
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
}
