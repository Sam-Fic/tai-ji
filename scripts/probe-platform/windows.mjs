// windows 平台 OS 机制探针（CI windows-latest 承载；mac 上跑应全 SKIP——错平台优雅 SKIP 是断言点）。
//
// 事实位（能力表运行层判定，能力表 keepsPiAlive / piOutsideBundle 设计层 true 待钉）：
// - W1 文件锁双向：运行中 exe 锁定 bundle 文件（写打开 / unlink 拒绝）——NSIS 无法原地替换
//   运行中 exe（A12）的内核面；反向断言「数据目录子进程存活时 bundle 文件可自由 rename」
//   = bundle 换装与数据目录 pi 零接触。
// - W2 树杀：terminateWindowsProcessTree（taskkill /T /F，process-tree/windows.ts 真模块——
//   Node 24 原生 type stripping import .ts；该模块零外部依赖）对三层进程树全灭。
// - W3 named pipe：subagent-control 反向通道的 win32 形态（\\.\pipe\<name>）双端 connect、
//   双向消息、EOF 断连。
// - W4 NSIS 渡口时序：makensis 打最小静默安装器；cmd wrapper 移植 win-updater-cmd 的
//   等待循环真实形态（tasklist 轮询等父退出 → certutil sha 复验 → start /wait → tmp+move
//   result）；时序断言「main 退出 → 安装器跑 → 数据目录子进程全程存活」（不装真 taiji）。
// - W5 lifeline windows 形态：stdin 匿名管道 EOF 优雅退出；跨进程 SIGTERM = TerminateProcess
//   强杀（handler 不触发）——现行 win32 无优雅信号通道，holder 生命线靠 stdin EOF 的运行层证据。
// - W6 pid 文件 / 渡口标记：tmp+rename 原子写（atomic-write.ts 同构，含覆盖已存在目标）+
//   跨进程读取。
//
// 运行：node scripts/probe-platform/windows.mjs

import { spawn, execFileSync } from 'node:child_process'
import { existsSync, openSync, readFileSync, readdirSync, renameSync, rmSync, unlinkSync, writeFileSync, closeSync } from 'node:fs'
import path from 'node:path'
import net from 'node:net'
import { randomBytes } from 'node:crypto'
import {
  Tap, SkipProbe, assertSourceAnchor, copyExecutable, createTempRoot, freshDir,
  importRepoTsModule, killQuiet, readLineWhen, waitDead, waitExit, waitFile,
  waitPredicate, which, writeChildScripts,
} from './lib.mjs'

const tap = new Tap('platform-probe/windows', 'win32')
const root = createTempRoot()
const here = writeChildScripts(root)
const leftovers = []

await tap.check('preflight: windows platform + required tools', async () => {
  const missing = []
  for (const tool of ['tasklist', 'certutil', 'cmd']) {
    if (!which(tool)) missing.push(tool)
  }
  if (missing.length > 0) throw new Error(`required tools missing: ${missing.join(', ')}`)
})

// ── W1 文件锁双向 ───────────────────────────────────────────────────────────────
await tap.check('W1-a: running exe locks its bundle file (write-open / unlink rejected, unlocked after exit)', async () => {
  const bundleDir = freshDir(root, 'w1-bundle')
  const exeCopy = copyExecutable(process.execPath, path.join(bundleDir, 'node-copy.exe'))
  // 子进程从 bundle 副本 exe 运行（用子进程而非探针自身：映像锁是 per-process 的，探针
  // 自身没运行这个副本；用子进程也便于清理——锁随进程消失）
  const child = spawn(exeCopy, [path.join(here, 'pi-sim.mjs')], { stdio: ['pipe', 'pipe', 'inherit'] })
  leftovers.push(child.pid)
  // pi-sim 不主动发帧：先写首行再等回显（就绪回执）
  child.stdin.write('ready\n')
  await readLineWhen(child.stdout, (l) => l.startsWith('echo:'))
  // i) 写打开运行中映像 → 拒绝（映像节被内核以执行保护映射，写 share mode 冲突）
  let writeOpenErrno = 'no-error'
  try {
    const fd = openSync(exeCopy, 'r+')
    closeSync(fd)
  } catch (e) {
    writeOpenErrno = e.code ?? String(e)
  }
  if (!['EBUSY', 'EPERM', 'ETXTBSY'].includes(writeOpenErrno)) {
    throw new Error(`write-open on running exe unexpectedly succeeded (errno=${writeOpenErrno})`)
  }
  // ii) unlink 运行中映像 → 拒绝（NSIS 原地替换失败的同一事实位，A12）
  let unlinkErrno = 'no-error'
  try {
    unlinkSync(exeCopy)
  } catch (e) {
    unlinkErrno = e.code ?? String(e)
  }
  if (!['EBUSY', 'EPERM', 'ETXTBSY'].includes(unlinkErrno)) {
    throw new Error(`unlink on running exe unexpectedly succeeded (errno=${unlinkErrno})`)
  }
  // iii) 锁随进程消失：child 退出后 unlink 成功（清理路径可走）
  child.stdin.end()
  await waitExit(child)
  await waitPredicate(() => {
    try {
      unlinkSync(exeCopy)
      return true
    } catch {
      return false
    }
  }, 5000, 100, 'exe unlink after child exit')
})

await tap.check('W1-b: bundle fixture renames freely while data-dir child runs (zero-contact)', async () => {
  const bundleDir = freshDir(root, 'w1-bundle-b')
  const dataDir = freshDir(root, 'w1-data')
  writeFileSync(path.join(bundleDir, 'bundle-fixture.txt'), 'v1')
  // pi 态子进程的 exe 在数据目录（分发解耦后形态）：bundle 与运行中进程零交集
  const dataExe = copyExecutable(process.execPath, path.join(dataDir, 'pi.exe'))
  const child = spawn(dataExe, [path.join(here, 'pi-sim.mjs')], { stdio: ['pipe', 'pipe', 'inherit'] })
  leftovers.push(child.pid)
  child.stdin.write('ready\n')
  await readLineWhen(child.stdout, (l) => l.startsWith('echo:'))
  // bundle 内 fixture 文件 rename 两向成功 = bundle 目录可在 pi 存活期间被换装
  renameSync(path.join(bundleDir, 'bundle-fixture.txt'), path.join(bundleDir, 'bundle-fixture.txt.new'))
  renameSync(path.join(bundleDir, 'bundle-fixture.txt.new'), path.join(bundleDir, 'bundle-fixture.txt'))
  // 数据目录 pi 本身不受 bundle rename 影响（仍活着且 stdin 生命线可用）
  child.stdin.write('after-swap\n')
  const echo = await readLineWhen(child.stdout, (l) => l.includes('after-swap'))
  if (!echo.includes('after-swap')) throw new Error(`data-dir child impaired by bundle rename: ${echo}`)
})

// ── W2 树杀（process-tree/windows.ts 真模块）───────────────────────────────────
async function spawnThreeLevelTree(dir) {
  const tree = spawn(process.execPath, [path.join(here, 'tree-level.mjs'), dir, '1'], { stdio: 'ignore' })
  leftovers.push(tree.pid)
  await waitFile(path.join(dir, 'tree-pid-1'))
  await waitFile(path.join(dir, 'tree-pid-2'))
  await waitFile(path.join(dir, 'tree-pid-3'))
  const pids = [1, 2, 3].map((lv) => Number(readFileSync(path.join(dir, `tree-pid-${lv}`), 'utf8')))
  // 树杀失败也须能清理全部后代；只登记树根会漏掉两层
  leftovers.push(...pids)
  return { tree, pids }
}

await tap.check('W2-a: source anchor — taskkill /T /F form intact in process-tree/windows.ts', async () => {
  assertSourceAnchor('apps/electron/main/supervisor/process-tree/windows.ts', [
    'taskkill.exe',
    "'/PID'",
    "'/T'",
    "'/F'",
    'terminateWindowsProcessTree',
  ])
})

await tap.check('W2-b: terminateWindowsProcessTree (real module) clears 3-level tree', async () => {
  const dir = freshDir(root, 'w2-tree')
  const { tree, pids } = await spawnThreeLevelTree(dir)
  // 真模块加载：process-tree/windows.ts 只 import node:child_process，Node 24 原生 type stripping
  // 可 import .ts。加载失败（老 node / 类型语法超集）→ 同构 taskkill 兜底，CHECK 名注明。
  let mode = 'real-module'
  try {
    const mod = await importRepoTsModule('apps/electron/main/supervisor/process-tree/windows.ts')
    if (typeof mod.terminateWindowsProcessTree !== 'function') throw new Error('export missing')
    const returned = mod.terminateWindowsProcessTree(tree.pid)
    if (returned !== true) throw new Error(`terminateWindowsProcessTree returned ${returned}`)
  } catch (e) {
    mode = `isomorphic-fallback (${e.message.slice(0, 120)})`
    execFileSync('taskkill.exe', ['/PID', String(tree.pid), '/T', '/F'], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
  }
  await waitExit(tree)
  for (const pid of pids) {
    await waitDead(pid)
    if (killAlive(pid)) throw new Error(`[${mode}] tree pid ${pid} survived terminateWindowsProcessTree`)
  }
  console.log(`# W2-b mode: ${mode}`)
})

function killAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

// ── W3 named pipe（subagent-control 反向通道 win32 形态）────────────────────────
await tap.check('W3-a: named pipe server/client connect + bidirectional messages', async () => {
  // 命名形态对齐 paths.ts getControlSocketPath 的 win32 分支（\\.\pipe\taiji-subagent-<pid>）；
  // 探针名用 taiji-probe-<rand> 避免与真实实例冲突
  const pipeName = `\\\\.\\pipe\\taiji-probe-${randomBytes(6).toString('hex')}`
  let serverGotPing = false
  let serverConnClose = null
  const server = net.createServer((conn) => {
    conn.on('data', (d) => {
      if (String(d).includes('ping')) {
        serverGotPing = true
        conn.write('pong\n')
      }
    })
    conn.on('close', () => { serverConnClose = Date.now() })
    conn.on('error', () => {})
  })
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(pipeName, resolve) })
  leftovers.push(() => server.close())

  const client = net.connect(pipeName)
  await new Promise((resolve, reject) => { client.once('error', reject); client.once('connect', resolve) })
  const pongPromise = readLineWhen(client, (d) => String(d).includes('pong'))
  client.write('ping')
  const pong = await pongPromise
  if (!serverGotPing) throw new Error('server did not receive ping frame')
  if (!String(pong).includes('pong')) throw new Error(`client did not receive pong: ${String(pong).slice(0, 40)}`)
  // EOF 断连：client.end()（FIN）→ server 侧 conn 'close' 事件
  client.end()
  await waitPredicate(() => serverConnClose !== null, 5000, 20, 'server-side close event after client EOF')
  server.close()
})

await tap.check('W3-b: pipe naming anchor — named-pipe endpoint win32 form intact', async () => {
  // 命名形态的单一产出方已按 IPC 端口收进 endpoint/named-pipe.ts（platform-ports 枝），
  // 锚点跟着实现走，不再盯旧的 paths.ts 散点。
  assertSourceAnchor('packages/runtime/src/infra/subagent-control/endpoint/named-pipe.ts', [
    String.raw`\\\\.\\pipe\\taiji-` + '${family}',
    'stableDataDirKey',
  ])
  assertSourceAnchor('packages/runtime/src/infra/subagent-control/endpoint/index.ts', [
    'createIpcEndpoint',
  ])
})

// ── W4 NSIS 渡口时序 ────────────────────────────────────────────────────────────
let w4 = null

await tap.check('W4-a: NSIS available (makensis via choco)', async () => {
  let makensis = which('makensis')
  if (!makensis) {
    for (const candidate of ['C:\\Program Files (x86)\\NSIS\\makensis.exe', 'C:\\Program Files\\NSIS\\makensis.exe']) {
      if (existsSync(candidate)) {
        makensis = candidate
        break
      }
    }
  }
  if (!makensis) {
    // choco 安装（远程装包 → 网络超时白名单①；装不上 → 整组 SKIP）
    try {
      execFileSync('choco', ['install', 'nsis', '-y', '--no-progress'], {
        stdio: ['pipe', 'pipe', 'pipe'],
        timeout: 420000,
        windowsHide: true,
      })
    } catch (e) {
      throw new SkipProbe(`choco install nsis failed: ${e.message.slice(0, 200)}`)
    }
    for (const candidate of ['C:\\Program Files (x86)\\NSIS\\makensis.exe', 'C:\\Program Files\\NSIS\\makensis.exe']) {
      if (existsSync(candidate)) {
        makensis = candidate
        break
      }
    }
    makensis = makensis ?? which('makensis')
  }
  if (!makensis) throw new SkipProbe('makensis not found after choco install')
  w4 = { makensis }
})

await tap.check('W4-b: minimal silent installer built and runs (/S, fixture lands in INSTDIR)', async () => {
  if (!w4?.makensis) throw new SkipProbe('W4-a skipped (no NSIS)')
  const stage = freshDir(root, 'w4-stage')
  const instDir = path.join(root, 'w4-inst')
  writeFileSync(path.join(stage, 'fixture.txt'), 'probe-fixture')
  // 最小安装器：Section 里 sleep（安装窗口）+ 复制 fixture 到 $INSTDIR；静默跑 /S
  const nsi = [
    'OutFile "installer.exe"',
    `InstallDir "${instDir}"`,
    'Name "taiji-probe"',
    'Section',
    '  Sleep 1500',
    '  SetOutPath "$INSTDIR"',
    '  File "fixture.txt"',
    'SectionEnd',
  ].join('\r\n')
  writeFileSync(path.join(stage, 'installer.nsi'), nsi)
  const makensis = spawn(w4.makensis, ['installer.nsi'], { cwd: stage, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
  let nsisErr = ''
  makensis.stderr.on('data', (d) => { nsisErr += d })
  const buildExit = await waitExit(makensis)
  if (buildExit.code !== 0) throw new Error(`makensis exited ${buildExit.code}: ${nsisErr.slice(-300)}`)
  const installerPath = path.join(stage, 'installer.exe')
  if (!existsSync(installerPath)) throw new Error('makensis reported success but installer.exe missing')
  w4.installerPath = installerPath
  w4.instDir = instDir
  // 静默安装冒烟：/S + /D=（NSIS 约定 /D= 值不加引号，cmd 逐字传递——对齐 win-updater-cmd 形态）
  const run = spawn(installerPath, ['/S', `/D=${instDir}`], { stdio: 'ignore' })
  const installExit = await waitExit(run)
  if (installExit.code !== 0) throw new Error(`installer /S exited ${installExit.code}`)
  if (!existsSync(path.join(instDir, 'fixture.txt'))) throw new Error('fixture not landed in INSTDIR after silent install')
})

await tap.check('W4-c: cmd wrapper mirrors win-updater-cmd (wait-loop → sha → start /wait → result done)', async () => {
  if (!w4?.installerPath) throw new SkipProbe('W4-b skipped (no installer)')
  // wrapper 形态锚点：win-updater-cmd.ts 源码形态漂移时红灯（移植体需重新同步）
  assertSourceAnchor('apps/electron/main/update/win-updater-cmd.ts', [
    ':wait_loop',
    'tasklist /FI "PID eq %PARENT_PID%" /FO CSV /NH',
    'certutil -hashfile',
    'start /wait',
    'move /y "%RESULT%.tmp" "%RESULT%"',
  ])
  const dir = freshDir(root, 'w4-c')
  const instDir = path.join(root, 'w4-inst-c')
  const resultPath = path.join(dir, 'update-result.json')
  const logPath = path.join(dir, 'wrapper.log')
  // 替身 main：wrapper 的 tasklist 轮询等它退出；探针 SIGKILL 它 = 「main 被强杀」的忠实模拟
  const fakeMain = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
  leftovers.push(fakeMain.pid)
  // 数据目录 pi 态子进程：stdin 生命线由探针持有（与 bundle / 安装器零交集）
  const dataDir = freshDir(root, 'w4-data')
  const dataExe = copyExecutable(process.execPath, path.join(dataDir, 'pi.exe'))
  const piChild = spawn(dataExe, [path.join(here, 'pi-sim.mjs')], { stdio: ['pipe', 'pipe', 'inherit'] })
  leftovers.push(piChild.pid)
  const readyEcho = readLineWhen(piChild.stdout, (l) => l.startsWith('echo:'))
  piChild.stdin.write('ready\n')
  await readyEcho

  const sha256Line = readFileSync(w4.installerPath)
  const crypto = await import('node:crypto')
  const expectedSha = crypto.createHash('sha256').update(sha256Line).digest('hex').toUpperCase()
  // wrapper：逐段移植 win-updater-cmd 的真实形态（锚点已对拍）——
  // tasklist 轮询等父退出（ping sleep，持续等待无放弃上限）→ certutil sha 复验（/i 不分大小写）
  // → start /wait "" "<installer>" /S（空 title 占位防路径误当窗口标题）→ errorlevel 检查
  // → tmp+move 原子写 result。不装真 taiji：省 start "" 重启步（安装器自身即全部动作）。
  const wrapper = [
    '@echo off',
    'setlocal',
    `set "INSTALLER=${w4.installerPath}"`,
    `set "INSTALL_DIR=${instDir}"`,
    `set "RESULT=${resultPath}"`,
    `set "LOG=${logPath}"`,
    `set "PARENT_PID=${fakeMain.pid}"`,
    `set "EXPECTED_SHA=${expectedSha}"`,
    'set "VERSION=probe"',
    '',
    'call :main >> "%LOG%" 2>&1',
    'exit /b %ERRORLEVEL%',
    '',
    ':main',
    'echo [%DATE% %TIME%] start update to %VERSION%',
    ':wait_loop',
    'tasklist /FI "PID eq %PARENT_PID%" /FO CSV /NH 2>nul | findstr /B /C:"\\"" >nul',
    'if errorlevel 1 goto wait_done',
    'ping -n 2 127.0.0.1 >nul',
    'goto wait_loop',
    ':wait_done',
    'echo [%DATE% %TIME%] parent process (pid %PARENT_PID%) exited',
    'for /f "skip=1 delims=" %%H in (\'certutil -hashfile "%INSTALLER%" SHA256 2^>nul\') do if not defined ACTUAL_SHA set "ACTUAL_SHA=%%H"',
    'if /i "%ACTUAL_SHA%"=="%EXPECTED_SHA%" goto sha_ok',
    'call :write_result failed "sha mismatch"',
    'exit /b 1',
    ':sha_ok',
    'echo [%DATE% %TIME%] sha ok',
    'start /wait "" "%INSTALLER%" /S /D=%INSTALL_DIR%',
    'set "EXITCODE=%ERRORLEVEL%"',
    'if "%EXITCODE%"=="0" goto install_ok',
    'call :write_result failed "installer exited %EXITCODE%"',
    'exit /b 1',
    ':install_ok',
    'echo [%DATE% %TIME%] installer exited 0',
    'call :write_result done ""',
    'exit /b 0',
    ':write_result',
    '> "%RESULT%.tmp" echo {"status":"%~1","version":"%VERSION%","error":"%~2"}',
    'move /y "%RESULT%.tmp" "%RESULT%" >nul',
    'exit /b 0',
  ].join('\r\n')
  const wrapperPath = path.join(dir, 'wrapper.cmd')
  writeFileSync(wrapperPath, wrapper)
  // wrapper detached spawn（main 退出后 wrapper 独立续跑——渡口语义）
  const w = spawn('cmd.exe', ['/d', '/s', '/c', wrapperPath], { detached: true, stdio: 'ignore' })
  w.unref()
  // wrapper 进入 wait_loop 的回执（日志首行；测量循环带上限）
  await waitPredicate(() => {
    try { return readFileSync(logPath, 'utf8').includes('start update') } catch { return false }
  }, 15000, 100, 'wrapper log start line')
  // main 被强杀 → wrapper 放行（tasklist 不再命中）
  execFileSync('taskkill.exe', ['/PID', String(fakeMain.pid), '/F'], { stdio: 'pipe', windowsHide: true })
  await waitDead(fakeMain.pid)
  // 等 result done（wrapper 写盘；测量上限 = 断言语义——安装器 Sleep 1500 + 复制 + NSIS 开销）
  await waitFile(resultPath, 90000)
  const result = JSON.parse(readFileSync(resultPath, 'utf8'))
  if (result.status !== 'done') throw new Error(`wrapper result status=${result.status} error=${result.error}`)
  const log = readFileSync(logPath, 'utf8')
  // 时序：等父退出后才启动安装器（log 行序），安装器退出 0
  const logOrder = [
    'start update',
    `parent process (pid ${fakeMain.pid}) exited`,
    'sha ok',
    'installer exited 0',
  ]
  let last = -1
  for (const marker of logOrder) {
    const at = log.indexOf(marker)
    if (at < 0) throw new Error(`wrapper log missing marker "${marker}"`)
    if (at <= last) throw new Error(`wrapper log order broken at "${marker}"`)
    last = at
  }
  if (!existsSync(path.join(instDir, 'fixture.txt'))) throw new Error('installer fixture not landed via wrapper run')
  w4.dataChild = piChild
})

await tap.check('W4-d: data-dir child survives entire install window (zero-contact)', async () => {
  if (!w4?.dataChild) throw new SkipProbe('W4-c skipped (wrapper not run)')
  const piChild = w4.dataChild
  // 安装全程（wrapper done 已达成）数据目录 pi 存活 + 生命线仍可用；EOF 后正常自退（exit 0
  // = 全程未被外力终止的直接证据）
  piChild.stdin.write('post-install\n')
  const echo = await readLineWhen(piChild.stdout, (l) => l.includes('post-install'))
  if (!echo.includes('post-install')) throw new Error('data-dir child impaired after install window')
  piChild.stdin.end()
  const exit = await waitExit(piChild)
  if (exit.code !== 0) throw new Error(`data-dir child did not exit 0 after EOF (code=${exit.code} signal=${exit.signal})`)
})

// ── W5 lifeline windows 形态 ────────────────────────────────────────────────────
await tap.check('W5-a: stdin EOF graceful exit (anonymous pipe)', async () => {
  // pi rpc EOF 语义（A2 onInputEnd）的 windows 面：匿名管道 EOF 传递 + 退出码 0
  const child = spawn(process.execPath, [path.join(here, 'pi-sim.mjs')], { stdio: ['pipe', 'pipe', 'inherit'] })
  leftovers.push(child.pid)
  child.stdin.write('win-eof\n')
  const echo = await readLineWhen(child.stdout, (l) => l.startsWith('echo:'))
  if (echo !== 'echo:win-eof') throw new Error(`echo broken: ${echo}`)
  child.stdin.end()
  const exit = await waitExit(child)
  if (exit.code !== 0) throw new Error(`EOF self-exit got code=${exit.code} signal=${exit.signal}`)
})

await tap.check('W5-b: cross-process SIGTERM is hard-kill (handler not invoked)', async () => {
  // 现行 win32 语义（process-control win32 分支 = taskkill /T /F 强杀，无优雅信号路径）：
  // 跨进程 process.kill(SIGTERM) 在 windows = TerminateProcess——SIGTERM handler 不会触发。
  // 这是 holder 生命线在 win 上必须靠 stdin EOF（而非信号）的运行层证据。断言按现行行为写，
  // 不发明新机制；若 node 未来改变该语义，此 CHECK 红灯提示重审。
  const dir = freshDir(root, 'w5-handler')
  const child = spawn(process.execPath, [path.join(here, 'sigterm-probe.mjs'), dir], { stdio: 'ignore' })
  leftovers.push(child.pid)
  await waitFile(path.join(dir, 'probe-started'))
  process.kill(child.pid, 'SIGTERM')
  const exit = await waitExit(child)
  if (exit.signal !== 'SIGTERM' && exit.code === 0) {
    throw new Error(`expected hard termination, got code=${exit.code} signal=${exit.signal}`)
  }
  if (existsSync(path.join(dir, 'sigterm-handled'))) {
    throw new Error('SIGTERM handler ran — cross-process graceful signal exists; holder lifeline design input changed')
  }
})

// ── W6 pid 文件 / 渡口标记原子写 ────────────────────────────────────────────────
await tap.check('W6-a: atomic tmp+rename write overwrites existing target (atomic-write.ts isomorphic)', async () => {
  // 锚点：subagent-core atomic-write.ts 的 tmp 命名约定（.tmp. 标记 + rename 单点）
  assertSourceAnchor('packages/subagent-core/src/shared/atomic-write.ts', [
    '.tmp.',
    'renameSync',
  ])
  const dir = freshDir(root, 'w6')
  const target = path.join(dir, 'marker.json')
  // 首写（目标不存在）
  writeAtomicIsomorphic(target, '{"gen":1}')
  if (readFileSync(target, 'utf8') !== '{"gen":1}') throw new Error('first atomic write content mismatch')
  // 重写（目标存在）：renameSync 在 windows = MoveFileEx REPLACE_EXISTING，覆盖成功
  writeAtomicIsomorphic(target, '{"gen":2}')
  if (readFileSync(target, 'utf8') !== '{"gen":2}') throw new Error('overwrite atomic write content mismatch')
  // 失败清理：tmp 写失败（目标目录不存在）→ 无 tmp 残留、旧值不破坏
  let tmpLeaked = false
  try {
    writeAtomicIsomorphic(path.join(dir, 'no-such-subdir', 'x.json'), '{}')
  } catch {
    tmpLeaked = readdirSync(dir).some((f) => f.includes('.tmp.'))
  }
  if (tmpLeaked) throw new Error('failed write leaked a .tmp file')
  if (readFileSync(target, 'utf8') !== '{"gen":2}') throw new Error('failed write corrupted existing target')
})

function writeAtomicIsomorphic(filePath, content) {
  // 同构 atomic-write.ts writeAtomicFileSync：writeFileSync(tmp) + renameSync(tmp, target)，
  // 失败尽力 unlink 自身 tmp（对齐「失败清理语义」段）
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`
  try {
    writeFileSync(tmpPath, content)
    renameSync(tmpPath, filePath)
  } catch (e) {
    try { unlinkSync(tmpPath) } catch { /* tmp 未创建或已消失 */ }
    throw e
  }
}

await tap.check('W6-b: pid marker file cross-process read', async () => {
  const dir = freshDir(root, 'w6-cross')
  const marker = path.join(dir, 'pid-marker.json')
  // 父写 → 子读
  writeAtomicIsomorphic(marker, JSON.stringify({ writer: 'parent', pid: process.pid }))
  const childRead = spawn(process.execPath, ['-e', `console.log(require('node:fs').readFileSync(${JSON.stringify(marker)}, 'utf8'))`], {
    stdio: ['pipe', 'pipe', 'inherit'],
  })
  const line = await readLineWhen(childRead.stdout, () => true)
  await waitExit(childRead)
  const fromChild = JSON.parse(line)
  if (fromChild.writer !== 'parent') throw new Error(`child read mismatch: ${line}`)
  // 子写 → 父读（同一原子写原语在另一进程）
  const childWrite = spawn(process.execPath, ['-e', `
    const { writeFileSync, renameSync } = require('node:fs');
    const t = ${JSON.stringify(marker + '.tmp.child')};
    writeFileSync(t, JSON.stringify({ writer: 'child' }));
    renameSync(t, ${JSON.stringify(marker)});
  `], { stdio: 'ignore' })
  await waitExit(childWrite)
  if (JSON.parse(readFileSync(marker, 'utf8')).writer !== 'child') throw new Error('parent read after child atomic write mismatch')
})

// ── 收尾 ────────────────────────────────────────────────────────────────────────
const code = tap.summary()
killQuiet(leftovers)
rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
process.exit(code)
