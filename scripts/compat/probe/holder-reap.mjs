import { reapOrphanPiProcesses, findOrphanPiRows } from '../../../packages/runtime/src/services/reap-orphan-pi.ts'

const marker = '/staged/extension.js'
const argv = `/pi --mode rpc --no-extensions --extension ${marker}`
const rows = `9001 4242 ${argv}\n9002 1 ${argv}\n`
const holderRows = findOrphanPiRows([
  { pid: 9001, ppid: 4242, command: argv },
], [marker], 9000)
const killed = []
const result = await reapOrphanPiProcesses({
  dataDir: '/unused-fixture-data', ownPid: 9000, readSpawnMarkers: () => [marker],
  listProcesses: async () => rows, signal: pid => killed.push(pid),
  readProcessStartTime: async () => null,
})
console.log(`holder-pi-orphan=${holderRows.length}`)
console.log(`reparented-pi-orphan=${result.reaped.includes(9002) ? 1 : 0}`)
console.log(`holder-pi-killed=${killed.includes(9001) ? 1 : 0}`)
if (holderRows.length !== 0 || !result.reaped.includes(9002) || killed.includes(9001)) process.exitCode = 1
