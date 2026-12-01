process.on('uncaughtException', (e) => { console.log(`FAIL: ${e instanceof Error ? e.message : String(e)}`); process.exit(1) })
process.on('unhandledRejection', (e) => { console.log(`FAIL: ${e instanceof Error ? e.message : String(e)}`); process.exit(1) })
import assert from 'node:assert/strict'
import { SessionLogSeeder } from '../../src/services/session-log/session-log-seeder.ts'
import { SessionLogRegistry } from '../../src/services/session-log/session-log.ts'
let resolveScan!: (value: unknown) => void
const registry = new SessionLogRegistry()
let scans = 0
const seeder = new SessionLogSeeder({ registry, scanner: { readSeedEntries() { scans += 1; return new Promise((r) => { resolveScan = r }) } }, seq: { reserveSeq(_s, n) { return n } } })
const lazy = seeder.seed('s1')
const restart = seeder.seed('s1', 'runtime-restart')
resolveScan({ entries: [], truncated: false, loadedTurns: 0, totalTurnsEstimate: 0 })
await restart
await lazy
const log = registry.get('s1')!
const actual = { same: lazy === restart, scans, epoch: log.epoch, seeded: log.seeded, records: log.recordsSnapshot.map((r) => r.kind) }
assert.equal(actual.same, false, JSON.stringify(actual))
assert.equal(actual.scans, 1, JSON.stringify(actual))
assert.equal(actual.epoch, 2, JSON.stringify(actual))
assert.deepEqual(actual.records, ['epoch'], JSON.stringify(actual))
console.log('OK: C9 one scan, queued runtime-restart flip applied')
