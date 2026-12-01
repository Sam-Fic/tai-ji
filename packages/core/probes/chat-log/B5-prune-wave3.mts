import { readFileSync } from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { noticeRecordFrame } from '@taiji/shared'
import { makeStore } from './_lib.mts'

const root = path.resolve(import.meta.dirname, '../../../..')
const source = readFileSync(path.join(root, 'packages/mobile-renderer/src/shell/app-runtime.ts'), 'utf8')
const start = source.indexOf('export async function appendActionNotice')
if (start < 0) {
  console.log('FAIL: B5 appendActionNotice missing')
  process.exit(1)
}
const end = source.indexOf('\n}', start)
const body = source.slice(source.indexOf('{', start) + 1, end)
const sid = 's-mobile'
const text = '已停止子代理'
const { store, dispose } = makeStore()
let resolveReceipt!: (value: { sessionId: string; seq: number; epoch: number; key: string }) => void
const receipt = new Promise<{ sessionId: string; seq: number; epoch: number; key: string }>((resolve) => { resolveReceipt = resolve })
const calls: unknown[] = []
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (...args: string[]) => (...args: unknown[]) => Promise<void>
const appendActionNotice = new AsyncFunction(
  'sessionId', 'text', 'chatStore', 'chatApi', 'noticeRecordFrame', 'showErrorBar', 't',
  body,
)
const pending = appendActionNotice(
  sid, text, store,
  { appendNotice: (...args: unknown[]) => { calls.push(args); return receipt } },
  noticeRecordFrame, () => {}, (key: string) => key,
)

try {
  const beforeReceipt = store.getMessages(sid).map((message) => message.content)
  if (beforeReceipt.length !== 0) {
    console.log(`FAIL: B5 optimistic direct insert before RPC receipt: ${JSON.stringify(beforeReceipt)}`)
    process.exit(1)
  }
  if (calls.length !== 1) {
    console.log('FAIL: B5 appendActionNotice did not issue notice.append RPC')
    process.exit(1)
  }
  resolveReceipt({ sessionId: sid, seq: 1, epoch: 1, key: 'n-mobile' })
  await pending
  const afterReceipt = store.getMessages(sid).filter((message) => message.role === 'system')
  if (afterReceipt.length !== 1 || afterReceipt[0]!.content !== text) {
    console.log(`FAIL: B5 successful RPC receipt must project exactly one notice: ${JSON.stringify(afterReceipt)}`)
    process.exit(1)
  }
  store.applySnapshot(sid, {
    messages: [], epoch: 1, watermark: 1, anchorEntryId: null,
    inflight: { blocks: [], tools: [] },
    notices: [{ seq: 1, epoch: 1, kind: 'notice', key: 'n-mobile', payload: { sessionId: sid, key: 'n-mobile', kind: 'mobile-action', text } }],
    fileChanges: [],
  })
  const afterSnapshot = store.getMessages(sid).filter((message) => message.role === 'system')
  if (afterSnapshot.length !== 1 || afterSnapshot[0]!.content !== text) {
    console.log(`FAIL: B5 snapshot replacement must retain exactly one notice: ${JSON.stringify(afterSnapshot)}`)
    process.exit(1)
  }
} catch (error) {
  console.log(`FAIL: B5 mobile notice assertion threw: ${String(error)}`)
  process.exit(1)
} finally {
  dispose()
}

let completeness = ''
try {
  completeness = execFileSync(process.execPath, [path.join(root, 'scripts/check-chat-log-completeness.mjs')], { cwd: root, encoding: 'utf8' })
} catch (error) {
  console.log(`FAIL: B5 display-surface source guard rejected current sources: ${String(error)}`)
  process.exit(1)
}
if (!completeness.includes('DISPLAY_SURFACE_OK') || !completeness.includes('DIRECT_INSERT_SOURCE_OK')) {
  console.log('FAIL: B5 completeness lacks direct-insert source guard')
  process.exit(1)
}
console.log('OK: B5 mobile notice waits for RPC receipt, survives snapshot, and direct inserts are guarded')
