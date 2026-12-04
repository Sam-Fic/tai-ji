import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { createProcessTreeOps } from '../../../apps/electron/main/supervisor/process-tree/index.ts'
import { posixProcessTreeOps } from '../../../apps/electron/main/supervisor/process-tree/posix.ts'
import { createIpcEndpoint } from '../../../packages/runtime/src/infra/subagent-control/endpoint/index.ts'
import {
  getControlSocketPath,
  assertSocketPathLength,
} from '../../../packages/runtime/src/infra/subagent-control/paths.ts'
import {
  COMPATIBLE_RESTART_CAPABILITIES,
  COMPAT_PLATFORMS,
  deriveCompatRestartCapabilities,
  deriveFsSemantics,
} from '../../../packages/shared/src/fs-semantics.ts'

const root = resolve(fileURLToPath(new URL('../../../', import.meta.url)))
const mode = process.argv[2]
const subject = process.argv[3]
const tempDirs = []

function tempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function runSuites(cwd, files) {
  const result =   // 不强制 --pool=threads：threads 池共享进程内模块图，platform 改写 + execFileSync mock
  // 的时序在该池下偶发失效（2026-12-04 实测 2/21 红）；各包 vitest config 默认 pool
  // （forks，文件级隔离）下 21/21 稳定绿——对齐包 config 的已验证运行形态。
  spawnSync(process.execPath, [join(root, 'node_modules/vitest/vitest.mjs'), 'run', ...files], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, TAIJI_AGENT_DATA_DIR: tempDir('platform-ports-data-') },
  })
  process.stdout.write(result.stdout)
  process.stderr.write(result.stderr)
  assert.equal(result.status, 0, `suite failed: ${files.join(', ')}`)
}

// 收进前实现快照：只用于同输入对拍，不参与生产调用。
function legacyDescendants(parentPid) {
  if (process.platform === 'win32' || !parentPid || isNaN(parentPid)) return []
  const result = []
  const queue = [parentPid]
  while (queue.length > 0) {
    let output
    try {
      output = execFileSync('pgrep', ['-P', String(queue.shift())], { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim()
    } catch { continue }
    if (!output) continue
    const children = output.split('\n').map(Number).filter(n => !isNaN(n) && n > 0)
    result.push(...children)
    queue.push(...children)
  }
  return result
}

const SAFE_KILL_NAMES = /(?:^|[\/\\])(?:node|node\.exe|pi|pi\.exe|pi-windows-x64\.exe|tsx|tsx\.exe|electron|electron\.exe|taiji|taiji\.exe|bash|bash\.exe|sh|sh\.exe|zsh|zsh\.exe)$/i
function legacySafeToKill(pid, platform = process.platform) {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return false
  if (platform === 'win32') return false // Windows tasklist 形态由既有 13 用例覆盖。
  try {
    const name = execFileSync('ps', ['-p', String(pid), '-o', 'comm='], { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim()
    return Boolean(name) && SAFE_KILL_NAMES.test(name)
  } catch { return false }
}

async function processTreeBehavior() {
  const rootScript = `
    const { spawn } = require('node:child_process');
    const child = spawn(process.execPath, ['-e', \`
      const { spawn } = require('node:child_process');
      const grandchild = spawn(process.execPath, ['-e', 'Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0)'], { stdio: 'ignore' });
      console.log('grandchild:' + grandchild.pid);
      const keepAlive = () => setImmediate(keepAlive); keepAlive();
    \`], { stdio: ['ignore', 'pipe', 'inherit'] });
    console.log('child:' + child.pid);
    child.stdout.on('data', data => process.stdout.write(data));
    const keepAlive = () => setImmediate(keepAlive); keepAlive();
  `
  const child = spawn(process.execPath, ['-e', rootScript], { stdio: ['ignore', 'pipe', 'inherit'] })
  const lines = createInterface({ input: child.stdout })
  const seen = new Map()
  const exited = once(child, 'exit')
  try {
    for await (const line of lines) {
      const match = line.match(/^(child|grandchild):(\d+)$/)
      if (match) seen.set(match[1], Number(match[2]))
      if (seen.size === 2) break
    }
    assert.equal(seen.size, 2, 'fixture did not report child and grandchild')
    const ops = createProcessTreeOps(process.platform)
    const actual = ops.enumerateDescendants(child.pid)
    const expected = legacyDescendants(child.pid)
    assert.deepEqual([...actual].sort((a, b) => a - b), [...expected].sort((a, b) => a - b))
    assert.ok(actual.includes(seen.get('child')) && actual.includes(seen.get('grandchild')))
    console.log('descendants-equal=1')
    for (const pid of [process.pid, 0, -1, child.pid]) {
      assert.equal(ops.isSafeToKill(pid, process.pid), legacySafeToKill(pid))
    }
    console.log('isSafeToKill-equal=1')
    ops.killTree(child.pid, actual)
    await exited
    // 孙进程收到 SIGTERM 后退出可能晚于直接子进程：按事件轮询等它消失（条件等待，
    // 不判死、不设墙钟阈值——超时只用于让探针不无限等）。
    const isAlive = (pid) => { try { process.kill(pid, 0); return true } catch { return false } }
    for (const pid of [seen.get('child'), seen.get('grandchild')]) {
      const deadline = Date.now() + 5000
      while (isAlive(pid) && Date.now() < deadline) await new Promise(r => setTimeout(r, 25))
    }
    for (const pid of [child.pid, seen.get('child'), seen.get('grandchild')]) {
      assert.equal(isAlive(pid), false, `pid ${pid} survived killTree`)
    }
    console.log('kill-tree-clean=1')
  } finally {
    lines.close()
    for (const pid of [child.pid, ...seen.values()]) {
      try { process.kill(pid, 'SIGKILL') } catch { /* 已退出 */ }
    }
  }
  runSuites(join(root, 'apps/electron/main'), ['test/process-control.test.ts', 'test/port-discoverer.test.ts'])
  console.log('suites=pass')
}

function ipcBehavior() {
  const base = tempDir('platform-ports-ipc-')
  const dirs = [join(base, 'a'), join(base, 'nested-data-directory', 'b'), join(base, '深度目录', 'c')]
  // S6 起控制通道改用跨重启稳定的固定地址（不含 pid）：端口实现与既有
  // getControlSocketPath 必须产出同一路径（「收进前行为一致」的当前基线）。
  for (const dataDir of dirs) {
    const posix = createIpcEndpoint('darwin').addressFor(dataDir, 'subagent-control')
    assert.equal(createIpcEndpoint('linux').addressFor(dataDir, 'subagent-control'), posix)
    assert.equal(getControlSocketPath(dataDir), posix)
    assert.ok(posix.endsWith('/run/subagent-control.sock'), posix)
    const win = createIpcEndpoint('win32').addressFor(dataDir, 'subagent-control')
    assert.ok(win.startsWith('\\\\.\\pipe\\taiji-subagent-control-'), win)
  }
  console.log('socket-path-equal=1')
  console.log('pipe-name-equal=1')
  const long = join(base, 'x'.repeat(120))
  for (const platform of ['darwin', 'linux']) {
    for (const address of ['/tmp/short.sock', long]) {
      let legacyThrew = false
      try {
        if (Buffer.byteLength(address, 'utf8') > 104) throw new Error('too long')
      } catch { legacyThrew = true }
      let actualThrew = false
      try { createIpcEndpoint(platform).assertAddressLength(address) } catch { actualThrew = true }
      assert.equal(actualThrew, legacyThrew)
    }
    let actualThrew = false
    try { assertSocketPathLength(long) } catch { actualThrew = true }
    assert.equal(actualThrew, true)
  }
  assert.doesNotThrow(() => createIpcEndpoint('win32').assertAddressLength(long))
  console.log('length-gate-equal=1')
  runSuites(join(root, 'packages/runtime'), ['src/__tests__/infra/subagent-control/sweep.test.ts'])
  console.log('suites=pass')
}

function tableIsDerived() {
  const source = ts.createSourceFile('fs-semantics.ts', readFileSync(join(root, 'packages/shared/src/fs-semantics.ts'), 'utf8'), ts.ScriptTarget.Latest, true)
  let initializer
  const visit = (node) => {
    if (ts.isVariableDeclaration(node) && node.name.getText(source) === 'COMPATIBLE_RESTART_CAPABILITIES') initializer = node.initializer
    ts.forEachChild(node, visit)
  }
  visit(source)
  assert.ok(initializer && !ts.isObjectLiteralExpression(initializer))
  const text = initializer.getText(source)
  assert.match(text, /deriveCompatRestartCapabilities\s*\(\s*deriveFsSemantics\s*\(/)
  assert.doesNotMatch(text, /\.\.\./)
  // 「行为与收进前一致」= 同一派生公式在分发解耦前档案形态（piOutsideBundle=false）下的产出，
  // 与收进前手写表逐项相等；而现仓表（解耦后）按当前事实位应当全 true（B-PD8）。
  const archiveTable = Object.fromEntries(COMPAT_PLATFORMS.map((platform) => [
    platform,
    deriveCompatRestartCapabilities({ ...deriveFsSemantics(platform), piOutsideBundle: false }).keepsPiAlive,
  ]))
  assert.deepEqual(archiveTable, { darwin: true, win32: false, linux: false })
  // 当前实现解耦后：能力位 = pi 在 bundle 外 ∧ 渡口物理可用；只有 mac 三项全满足。
  assert.deepEqual(COMPATIBLE_RESTART_CAPABILITIES, { darwin: true, win32: false, linux: false })
  console.log('table-is-derived=1')
  console.log('table-equal-handwritten=1')
  runSuites(join(root, 'packages/shared'), ['src/__tests__/platform-capabilities.test.ts'])
  console.log('suites=pass')
}

try {
  if (mode === 'select' && subject === 'process-tree') {
    assert.equal(createProcessTreeOps('darwin'), posixProcessTreeOps)
    assert.equal(createProcessTreeOps('linux'), posixProcessTreeOps)
    assert.notEqual(createProcessTreeOps('win32'), posixProcessTreeOps)
    console.log('process-tree:darwin=posix')
    console.log('process-tree:linux=posix')
    console.log('process-tree:win32=windows')
    assert.throws(() => createProcessTreeOps('aix'))
    console.log('unknown-platform=throws')
    console.log(`graceful-signal:posix=${createProcessTreeOps('darwin').gracefulSignalAvailable}`)
    console.log(`graceful-signal:win32=${createProcessTreeOps('win32').gracefulSignalAvailable}`)
  } else if (mode === 'select' && subject === 'ipc-endpoint') {
    for (const platform of ['darwin', 'linux']) {
      const endpoint = createIpcEndpoint(platform)
      assert.equal(endpoint.leavesFileResidue, true)
      console.log(`ipc-endpoint:${platform}=unix-socket`)
    }
    const windows = createIpcEndpoint('win32')
    assert.equal(windows.leavesFileResidue, false)
    console.log('ipc-endpoint:win32=named-pipe')
    assert.throws(() => createIpcEndpoint('aix'))
    console.log('unknown-platform=throws')
    console.log('leaves-residue:posix=true')
    console.log('leaves-residue:win32=false')
    assert.equal(createIpcEndpoint('darwin').addressFor('/data', 'pi-holder'), '/data/run/pi-holder.sock')
    assert.equal(createIpcEndpoint('win32').addressFor('/data', 'pi-holder'), createIpcEndpoint('win32').addressFor('/data', 'pi-holder'))
    console.log('stable-address=1')
  } else if (mode === 'behavior' && subject === 'process-tree') {
    await processTreeBehavior()
  } else if (mode === 'behavior' && subject === 'ipc-endpoint') {
    ipcBehavior()
  } else if (mode === 'derive-all-post-dist') {
    // 解耦后能力位的合取项 = pi 在 bundle 外 ∧ 渡口物理可用（宿主 fd 继承 ∧ 升级脚本
    // 携带 fd 3）。只有 mac 三项全满足；win32 无 fd 继承、linux 脚本不带渡口（目标攻击 Q1：
    // 否则弹框在 win/linux 谎称「重启不中断 pi」）。
    const expected = { darwin: true, win32: false, linux: false }
    for (const platform of ['darwin', 'win32', 'linux']) {
      const fs = deriveFsSemantics(platform)
      assert.equal(fs.piOutsideBundle, true)
      assert.equal(deriveCompatRestartCapabilities(fs).keepsPiAlive, expected[platform])
      assert.equal(COMPATIBLE_RESTART_CAPABILITIES[platform], expected[platform])
      console.log(`piOutsideBundle:${platform}=true`)
      console.log(`keepsPiAlive:${platform}=${expected[platform]}`)
    }
    console.log('probe-status=ci-probe-verified')
  } else if (mode === 'derive' && ['darwin', 'win32', 'linux'].includes(subject)) {
    // 分发解耦前的平台端口档案（B-P5–B-P7）：pi 当时仍在 bundle 内，能力表由换装九项子问题派生。
    // 现仓实现已解耦（piOutsideBundle=true），档案形态 = 把该事实位覆盖为 false 后走同一条派生公式，
    // 这样分支断言的是真实派生结果，不是自备字面量。
    const fs = { ...deriveFsSemantics(subject), piOutsideBundle: false }
    const caps = deriveCompatRestartCapabilities(fs)
    for (const key of ['runningBinarySurvivesRename', 'lazyReadResolvesNewContentAfterReplace', 'fileLockBlocksReplace', 'supportsFdInheritance']) {
      console.log(`${key}=${fs[key]}`)
    }
    console.log(`keepsPiAlive=${caps.keepsPiAlive}`)
    console.log(`blocking-terms=${caps.blockingTerms[0] ?? 'none'}`)
    console.log(`blocking-terms-all=${caps.blockingTerms.join(',') || 'none'}`)
    console.log(`pi-outside-bundle=${fs.piOutsideBundle}`)
  } else if (mode === 'behavior' && subject === 'fs-semantics') {
    tableIsDerived()
  } else {
    throw new Error(`unknown arguments: ${process.argv.slice(2).join(' ')}`)
  }
} finally {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true })
}
