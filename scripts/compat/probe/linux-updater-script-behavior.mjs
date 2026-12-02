import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const dir = mkdtempSync(join(tmpdir(), 'linux-updater-behavior-'))
const app = join(dir, 'TaiJi.AppImage')
const newFile = join(dir, 'TaiJi.new')
const resultPath = join(dir, 'update-result.json')
const logPath = join(dir, 'updater-linux.log')
const scriptPath = join(dir, 'updater-linux.sh')
const binDir = join(dir, 'bin')
mkdirSync(binDir)
const newContent = '#!/bin/bash\nprintf launched > "$(dirname "$0")/launched"\n'
writeFileSync(app, '#!/bin/bash\nexit 0\n', { mode: 0o755 })
writeFileSync(newFile, newContent)
writeFileSync(join(binDir, 'sha256sum'), '#!/bin/bash\nexec /usr/bin/shasum -a 256 "$@"\n', { mode: 0o755 })

const moduleUrl = new URL('../../../apps/electron/main/update/updater-script.ts', import.meta.url).href
const rendered = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
  import { buildLinuxUpdaterScript } from ${JSON.stringify(moduleUrl)}
  process.stdout.write(buildLinuxUpdaterScript(JSON.parse(process.env.UPDATER_VARS)))
`], { encoding: 'utf8', env: { ...process.env, UPDATER_VARS: JSON.stringify({
  appImagePath: app, newFilePath: newFile,
  sha256: createHash('sha256').update(newContent).digest('hex'),
  logPath, resultPath, targetVersion: '1.0.0', parentPid: '0',
}) } })
assert.equal(rendered.status, 0, rendered.stderr)

function waitLog(text) {
  const deadline = Date.now() + 60_000
  return new Promise((resolve, reject) => {
    const poll = () => {
      if (existsSync(logPath) && readFileSync(logPath, 'utf8').includes(text)) return resolve()
      if (Date.now() >= deadline) {
        return reject(new Error(`updater log 未在 60s 内出现 ${text}; log=${existsSync(logPath) ? readFileSync(logPath, 'utf8').slice(-2000) : 'missing'}`))
      }
      setTimeout(poll, 100)
    }
    poll()
  })
}

let parent
let updater
try {
  parent = spawn('sleep', ['300'], { stdio: 'ignore' })
  const parentExited = new Promise(resolve => parent.once('exit', resolve))
  const waitingStarted = waitLog('[stage] S0b parent-wait begin')
  writeFileSync(scriptPath, rendered.stdout.replace('PARENT_PID="0"', `PARENT_PID="${parent.pid}"`), { mode: 0o755 })
  updater = spawn('bash', [scriptPath], {
    detached: true,
    stdio: 'ignore',
    env: { ...process.env, PATH: `${binDir}:${process.env.PATH}` },
  })
  const updaterExited = new Promise(resolve => updater.once('exit', resolve))
  await waitingStarted
  const waitingWhileParentAlive = parent.exitCode === null && updater.exitCode === null && !existsSync(resultPath)
  const failedWhileParentAlive = existsSync(resultPath) && JSON.parse(readFileSync(resultPath, 'utf8')).status === 'failed'
  console.log(`waiting-while-parent-alive=${waitingWhileParentAlive ? 1 : 0}`)
  console.log(`failed-while-parent-alive=${failedWhileParentAlive ? 1 : 0}`)
  assert(waitingWhileParentAlive, 'updater must wait while parent lives without writing a result')
  assert(!failedWhileParentAlive, 'updater must not write failed while parent lives')

  parent.kill('SIGKILL')
  await parentExited
  await updaterExited
  const result = JSON.parse(readFileSync(resultPath, 'utf8'))
  const appSwapped = readFileSync(app, 'utf8') === newContent
  console.log(`proceeded-after-parent-exit=${result.status}`)
  console.log(`app-swapped=${appSwapped ? 1 : 0}`)
  assert.equal(result.status, 'done')
  assert(appSwapped, 'new AppImage must replace the old file')
} finally {
  if (parent && parent.exitCode === null) parent.kill('SIGKILL')
  if (updater && updater.exitCode === null) updater.kill('SIGKILL')
  rmSync(dir, { recursive: true, force: true })
}
