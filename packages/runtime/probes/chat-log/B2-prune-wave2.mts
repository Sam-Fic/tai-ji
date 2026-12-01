import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
const dir = mkdtempSync(join(tmpdir(), 'chat-log-malformed-seed-'))
process.on('uncaughtException', (e) => { console.log(`FAIL: ${e instanceof Error ? e.message : String(e)}`); process.exit(1) })
process.on('unhandledRejection', (e) => { console.log(`FAIL: ${e instanceof Error ? e.message : String(e)}`); process.exit(1) })
try {
  const filePath = join(dir, 'bad.jsonl')
  writeFileSync(filePath, [{ type: 'session', id: 'h0', timestamp: 't', cwd: dir }, { type: 'message', id: 'e1', parentId: null, timestamp: 't', message: null }].map(JSON.stringify).join('\n') + '\n')
  const { SessionHistoryReader } = await import('../../src/services/session/history-reader.ts')
  const { scanTurnBoundariesForward, verifyTurnBoundaries } = await import('../../src/infra/pi/turn-index-scanner.ts')
  const { SessionLogService } = await import('../../src/services/session-log/session-log-service.ts')
  const reader = new SessionHistoryReader({ pm: { getClient: () => undefined }, sessionStore: { scanSessions: () => [{ id: 'bad', filePath }], convertHistory: (x: unknown) => x }, scanner: { scanTurnBoundariesForward, verifyTurnBoundaries } } as never)
  const scanned = await reader.readSeedEntries('bad')
  const malformed = readFileSync(filePath, 'utf8').trim().split('\n').map((line) => JSON.parse(line))[1]
  const service = new SessionLogService({ scanner: { async readSeedEntries() { return { entries: [...scanned.entries, malformed], truncated: false, loadedTurns: 0, totalTurnsEstimate: 0 } } }, seq: { reserveSeq(_s, n) { return n } } })
  const result = await service.seed('bad')
  assert.equal(result, false)
  console.log('OK: B2 malformed seed resolves false, never rejects')
} finally { rmSync(dir, { recursive: true, force: true }) }
