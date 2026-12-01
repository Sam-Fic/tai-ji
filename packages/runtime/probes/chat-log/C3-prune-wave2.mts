process.on('uncaughtException', (e) => { console.log(`FAIL: ${e instanceof Error ? e.message : String(e)}`); process.exit(1) })
process.on('unhandledRejection', (e) => { console.log(`FAIL: ${e instanceof Error ? e.message : String(e)}`); process.exit(1) })
import assert from 'node:assert/strict'
import { SessionLogRegistry } from '../../src/services/session-log/session-log.ts'
import { SessionLogService } from '../../src/services/session-log/session-log-service.ts'
const sid = 'probe-filechanges-w'
const registry = new SessionLogRegistry()
registry.seed(sid, [], { anchorEntryId: null, baseSeq: 0, truncated: false, loadedTurns: 0, totalTurnsEstimate: 0 })
const log = registry.get(sid)!
log.append({ seq: 1, epoch: 1, kind: 'turn_complete', key: 'a1', payload: { sessionId: sid, reason: 'stop' } })
log.append({ seq: 2, epoch: 1, kind: 'file_changes', key: 'a1', payload: { sessionId: sid, messageId: 'a1', changeSetStatus: 'ready', isFullSet: true, fileChanges: [{ filePath: 'x.ts', status: 'modified' }] } })
const service = new SessionLogService({ registry, scanner: { async readSeedEntries() { return { entries: [], truncated: false, loadedTurns: 0, totalTurnsEstimate: 0 } } }, seq: { reserveSeq() { return 0 } } })
const snap = service.snapshot(sid)!
assert.equal(snap.watermark, 2)
assert.equal(snap.fileChanges.length, 1)
console.log('OK: C3 ready file_changes advances W and is exported')
