import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const moduleUrl = new URL('../../../apps/electron/main/update/updater-script.ts', import.meta.url).href
const rendered = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
  import { buildLinuxUpdaterScript } from ${JSON.stringify(moduleUrl)}
  process.stdout.write(buildLinuxUpdaterScript({
    appImagePath: '/tmp/TaiJi.AppImage', newFilePath: '/tmp/TaiJi.new',
    sha256: '${'a'.repeat(64)}', logPath: '/tmp/updater-linux.log',
    resultPath: '/tmp/update-result.json', targetVersion: '1.0.0', parentPid: '123',
  }))
`], { encoding: 'utf8' })
assert.equal(rendered.status, 0, rendered.stderr)
const script = rendered.stdout
const expectedLoop = 'while kill -0 "$PARENT_PID" 2>/dev/null; do\n  sleep 0.5\ndone'
assert(script.includes(expectedLoop), 'linux PID wait must match mac S0b')
assert(!/wait_loops|\$\(\(|\s-gt\s/.test(script), 'PID wait must not count iterations')
assert(!/\btimeout\b/.test(script), 'PID wait must not use timeout')
assert(!script.includes('app still running'), 'PID wait must not fail while parent lives')
assert(!script.includes('60s'), 'linux updater header must not mention 60s')
assert(script.includes('fail "internal error"'), 'missing PARENT_PID must remain a contract failure')
const failPaths = [...script.matchAll(/fail "([^"]+)"/g)].map(match => match[1]).filter(error => error !== 'internal error')
assert.deepEqual([...new Set(failPaths)].sort(), ['backup failed', 'mv failed', 'read-only volume', 'sha mismatch'])
assert(!script.includes('ACK_FIFO') && !script.includes('ACK_FLAG') && !script.includes('3<&-'), 'linux updater must not join the mac ferry')

console.log('loop-shape=mac-s0b')
console.log('counter-absent=1')
console.log('timeout-absent=1')
console.log('app-still-running-absent=1')
console.log('fail-paths=sha,backup,mv,read-only')
