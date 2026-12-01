import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { noticeRecordFrame } from '@taiji/shared'
import { makeStore } from './_lib.mts'

const root = path.resolve(import.meta.dirname, '../../../..')
const source = readFileSync(path.join(root, 'packages/mobile-renderer/src/shell/app-runtime.ts'), 'utf8')
const start = source.indexOf('export async function appendActionNotice')
assert.ok(start >= 0, 'B5 appendActionNotice missing')
const end = source.indexOf('\n}', start)
const body = source.slice(source.indexOf('{', start) + 1, end)
const sid = 'b5-review'
const text = '已停止子代理'
const { store, dispose } = makeStore()
let resolveReceipt!: (value: { sessionId: string; seq: number; epoch: number; key: string }) => void
const receipt = new Promise<{ sessionId: string; seq: number; epoch: number; key: string }>((resolve) => { resolveReceipt = resolve })
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (...args: string[]) => (...args: unknown[]) => Promise<void>
const appendActionNotice = new AsyncFunction('sessionId', 'text', 'chatStore', 'chatApi', 'noticeRecordFrame', 'showErrorBar', 't', body)
const record = (seq: number, key: string, content: string) => ({
  seq, epoch: 1, kind: 'notice', key,
  payload: { sessionId: sid, key, kind: 'mobile-action', text: content },
})
const oneNotice = (label: string) => {
  const notices = store.getMessages(sid).filter((message) => message.role === 'system')
  assert.equal(notices.length, 1, `${label}: expected exactly one system notice, got ${notices.length}`)
  return notices[0]!
}
const snapshot = (records: ReturnType<typeof record>[], watermark: number) => store.applySnapshot(sid, {
  messages: [], epoch: 1, watermark, anchorEntryId: null,
  inflight: { blocks: [], tools: [] }, notices: records, fileChanges: [],
})

try {
  const pending = appendActionNotice(sid, text, store, { appendNotice: () => receipt }, noticeRecordFrame, () => {}, (key: string) => key)
  assert.equal(store.getMessages(sid).length, 0, 'B5 before push/receipt')
  resolveReceipt({ sessionId: sid, seq: 1, epoch: 1, key: 'n-b5-review' })
  await pending
  assert.equal(oneNotice('after receipt').content, text)

  const first = record(1, 'n-b5-review', text)
  store.applyRecord(sid, noticeRecordFrame(first))
  assert.equal(oneNotice('push/receipt overlap').id, first.key)
  snapshot([first], 1)
  assert.equal(oneNotice('snapshot').id, first.key)
  store.applyRecord(sid, noticeRecordFrame(first))
  assert.equal(oneNotice('snapshot/records overlap').id, first.key)

  const second = record(2, 'n-b5-review-2', '已撤回')
  store.applyRecord(sid, noticeRecordFrame(second))
  assert.equal(store.getMessages(sid).filter((message) => message.role === 'system').length, 2)
  snapshot([first, second], 2)
  assert.equal(store.getMessages(sid).filter((message) => message.role === 'system').length, 2)
  store.applyRecord(sid, noticeRecordFrame(first))
  store.applyRecord(sid, noticeRecordFrame(second))
  const notices = store.getMessages(sid).filter((message) => message.role === 'system')
  assert.deepEqual(notices.map((message) => message.id), [first.key, second.key])
  console.log('OK: B5 push→receipt→snapshot and overlapping records produce exactly one copy per notice')
} catch (error) {
  console.error('FAIL: B5 notice uniqueness', error)
  process.exit(1)
} finally {
  dispose()
}
