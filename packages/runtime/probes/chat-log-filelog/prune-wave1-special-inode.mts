/**
 * prune wave1 · B5-1 非常规文件守卫（FIFO 占位/置换）的仓内回归探针。
 * vitest 层不便起子进程造 FIFO（check-test-extremes），FIFO 维度的 tracked 回归落本探针；
 * 目录占位 / 字符设备 symlink 维度在 src/services/session/__tests__/tail-reader-prune-wave1.test.ts。
 * 命令：cd packages/runtime && node --import tsx probes/chat-log-filelog/prune-wave1-special-inode.mts
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { TailReader } from '../../src/services/session/tail-reader.js'

const dir = mkdtempSync(join(tmpdir(), 'chatlog-prune-wave1-inode-'))
const SID = 'prune-wave1-inode'
let checks = 0
function check(condition: unknown, message: string): void {
  assert.ok(condition, message)
  checks += 1
}

const header = JSON.stringify({ type: 'session', version: 3, id: SID, timestamp: 't', cwd: dir })
const user = JSON.stringify({ type: 'message', id: 'u1', parentId: null, timestamp: 't', message: { role: 'user', content: [{ type: 'text', text: 'q1' }], timestamp: 1 } })

try {
  // ① 初始化前 FIFO 占位：初始化优雅失败，不阻塞读
  const fresh = join(dir, 'fresh.jsonl')
  execFileSync('mkfifo', [fresh])
  const freshReader = new TailReader(SID, { resolveFile: () => fresh, send: () => {}, instance: 'prune-wave1-probe', isActive: () => true })
  freshReader.drainPending()
  check(freshReader.hasTailState() === false, 'FIFO placeholder: init degrades, no tail state')
  check(freshReader.snapshot().readFailed !== undefined, 'FIFO placeholder: snapshot carries the readFailed signal')

  // ② 尾读状态建立后被置换为 FIFO：身份读拒绝、状态保持、不推快照、不阻塞
  const swapped = join(dir, 'swapped.jsonl')
  writeFileSync(swapped, [header, user].join('\n') + '\n')
  const pushed: unknown[] = []
  const swappedReader = new TailReader(SID, {
    resolveFile: () => swapped,
    send: () => {},
    pushSnapshot: () => { pushed.push(1) },
    instance: 'prune-wave1-probe',
    isActive: () => true,
  })
  swappedReader.drainPending()
  check(swappedReader.hasTailState() === true, 'healthy file establishes tail state')
  rmSync(swapped)
  execFileSync('mkfifo', [swapped])
  const snapshot = swappedReader.snapshot({ checkIdentity: true })
  check(snapshot.readFailed !== undefined, 'FIFO swap: identity read refused, readFailed surfaced')
  check(snapshot.pathVersion.n === 0, 'FIFO swap: pathVersion untouched')
  check(pushed.length === 0, 'FIFO swap: no snapshot push on read failure')
  check(swappedReader.watermark === 1, 'FIFO swap: cursor/state held from the last good read')

  process.stdout.write(`PRUNE_WAVE1_SPECIAL_INODE_OK checks=${checks}\n`)
} finally {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
}
