import { rmSync, writeFileSync } from 'node:fs'
import { cleanup, kill, readJson, startMain, tempDir } from '../fixtures/holder/lib.mjs'
import { disposeStale, hasUpdateCredential } from '../fixtures/holder/startup-disposition.mjs'

const dir = tempDir('holder-pidfile-guard-')
const first = await startMain(dir)
const old = await first.info
kill(old.holderPid)
await first.exited
kill(first.child.pid)
rmSync(old.pidFile, { force: true })
const second = await startMain(dir)
const fresh = await second.info
try {
  console.log(`deleted-pidfile=fresh-holder=${fresh.holderPid !== old.holderPid ? 'holder' : 'failed'}`)
  writeFileSync(fresh.pidFile, JSON.stringify({ ...readJson(fresh.pidFile), mode: 'ferry' }))
  const disposition = hasUpdateCredential(dir) ? 'attach' : await disposeStale(fresh, 'no-update-credential')
  console.log(`COMPAT_FERRY_REJECTED:no-update-credential disposition=${disposition}`)
  if (fresh.holderPid === old.holderPid || disposition !== 'stale-kill:no-update-credential') process.exitCode = 1
} finally {
  kill(fresh.holderPid)
  kill(second.child.pid)
  await second.exited
  cleanup(dir)
}
