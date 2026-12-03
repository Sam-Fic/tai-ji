// linux 平台 OS 机制探针（CI ubuntu-latest 承载；mac 上跑应全 SKIP——错平台优雅 SKIP 是断言点）。
//
// 事实位（能力表运行层判定，能力表 keepsPiAlive / piOutsideBundle 设计层 true 待钉）：
// - L1 数据目录 pi 存活：pi 负载从数据目录（runtime-cache 形态）起，main SIGKILL 后存活
//   且惰性读数据目录资源；bundle 目录整体 rm -rf 与之零接触（linux 无 .old 保留形态，
//   S5 等价 = 整目录删除，见 fact-check A27 / A16）。
// - L2 真 pi 23 消费点等价：下载上游 release 的真 pi 二进制（版本 = 本仓钉定），以
//   runtime-cache 布局摆放，PI_PACKAGE_DIR 不设（binary 按 dirname(execPath) 自找，A5/A30），
//   --version + rpc 冒烟（get_state / export_html）+ strace 系统调用级断言（strace 缺席 → SKIP）。
// - L3 AppImage 隔离：AppImage main SIGKILL → FUSE 挂载点消失（A27 keepalive 语义），
//   数据目录子进程不受影响——pi 在数据目录（分发解耦）后挂载点消失不再波及 pi。
// - L4 lifeline linux 移植：stdin EOF 自退链 / SIGTERM 清理后代（A6 stop 时序）/ 孤儿收养。
// - L5 后代枚举：getDescendantPids 同构逻辑（源模块 import electron 不可加载）对真实
//   三层树枚举正确 + killProcessTree 同构全灭 + 源锚点对拍防线。
//
// 运行：node scripts/probe-platform/linux.mjs

import { spawn, execFileSync } from 'node:child_process'
import {
  copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync,
  rmSync, writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import {
  Tap, SkipProbe, assertSourceAnchor, copyExecutable, createTempRoot, fetchBuffer,
  freshDir, isomorphicGetDescendantPids, isomorphicKillProcessTree,
  killQuiet, pinnedPiVersion, readLineWhen, sha256Hex, sha256SumsLine, waitDead,
  waitExit, waitFile, waitPredicate, writeChildScripts, TINY_PNG_BASE64,
} from './lib.mjs'

const tap = new Tap('platform-probe/linux', 'linux')
const root = createTempRoot()
const here = writeChildScripts(root)
const leftovers = []

// ── preflight：必备工具（错平台时 Tap.check 自动 SKIP，不会走到这里）───────────────
await tap.check('preflight: linux platform + required tools', async () => {
  const missing = []
  for (const tool of ['pgrep', 'ps', 'tar']) {
    try {
      execFileSync('sh', ['-c', `command -v ${tool}`], { stdio: ['pipe', 'pipe', 'pipe'] })
    } catch {
      missing.push(tool)
    }
  }
  if (missing.length > 0) throw new Error(`required tools missing: ${missing.join(', ')}`)
})

// ── L1 数据目录 pi 存活（read-once-probe 负载：SIGUSR1 驱动读，事件驱动无盲等）──────
/**
 * L1 场景编排：数据目录（runtime-cache 形态：二进制副本 + read-once-probe + theme/）由
 * 「main」（node 中间层，detached spawn 负载后常驻）持有；探针 SIGKILL main → 负载成为
 * 孤儿仍存活，SIGUSR1 触发再读数据目录资源。
 */
async function runL1Scenario(dir) {
  const dataDir = path.join(dir, 'data', 'runtime-cache', 'pi-x')
  const bundleDir = path.join(dir, 'bundle', 'TaiJi.AppDir')
  mkdirSync(path.join(dataDir, 'theme'), { recursive: true })
  mkdirSync(bundleDir, { recursive: true })
  copyExecutable(process.execPath, path.join(dataDir, 'pi-linux-x64'))
  copyFileSync(path.join(here, 'read-once-probe.mjs'), path.join(dataDir, 'read-once-probe.mjs'))
  writeFileSync(path.join(dataDir, 'theme', 'dark.json'), 'v1')
  writeFileSync(path.join(bundleDir, 'bundle-fixture.txt'), 'bundle content')

  const resFile = path.join(dir, 'l1-res.json')
  const mainPidFile = path.join(dir, 'main-pid')
  // main：detached spawn 负载（孤儿场景 stdin 无关）→ 写 pid → 常驻等待被 SIGKILL
  const main = spawn(process.execPath, ['-e', `
    const { spawn } = require('node:child_process');
    const { writeFileSync } = require('node:fs');
    const child = spawn(${JSON.stringify(path.join(dataDir, 'pi-linux-x64'))},
      [${JSON.stringify(path.join(dataDir, 'read-once-probe.mjs'))}, ${JSON.stringify(dataDir)}, ${JSON.stringify(resFile)}],
      { detached: true, stdio: 'ignore' });
    child.unref();
    writeFileSync(${JSON.stringify(mainPidFile)}, String(process.pid));
    setInterval(() => {}, 1000);
  `], { stdio: 'ignore' })
  leftovers.push(main.pid)
  await waitFile(mainPidFile)
  // main 上报 pid 只证明 spawn 已调用，不代表负载已完成启动——等独立就绪回执
  await waitFile(path.join(dataDir, 'child-ready'))
  const childReady = JSON.parse(readFileSync(path.join(dataDir, 'child-ready'), 'utf8'))
  await waitFile(resFile)
  const bootRes = JSON.parse(readFileSync(resFile, 'utf8'))
  if (!bootRes.ok) throw new Error(`boot lazy read failed: ${bootRes.code}`)
  return { mainPid: Number(readFileSync(mainPidFile, 'utf8')), childReady, resFile, dataDir, bundleDir }
}

await tap.check('L1-a: pi-sim from data-dir survives main SIGKILL and lazy-reads data-dir resource', async () => {
  const s = await runL1Scenario(freshDir(root, 'l1-a'))
  leftovers.push(s.childReady, s.mainPid)
  if (!killAlive(s.childReady)) throw new Error('data-dir child not alive after boot')
  execFileSync('kill', ['-9', String(s.mainPid)])
  await waitDead(s.mainPid)
  if (!killAlive(s.childReady)) throw new Error('data-dir child died after main SIGKILL')
  // SIGUSR1 → 再读（事件驱动；SIGUSR1 handler 覆盖 node 默认 inspector 行为）
  execFileSync('kill', ['-USR1', String(s.childReady)])
  await waitPredicate(() => {
    try { return JSON.parse(readFileSync(s.resFile, 'utf8')).tag === 'usr1' } catch { return false }
  }, 5000, 50, 'SIGUSR1 re-read result')
  const res = JSON.parse(readFileSync(s.resFile, 'utf8'))
  if (!res.ok || res.value !== 'v1') throw new Error(`orphan re-read failed: ${JSON.stringify(res)}`)
})

await tap.check('L1-b: variant — rm -rf bundle dir after main death; pi-sim alive, still reads data-dir', async () => {
  const s = await runL1Scenario(freshDir(root, 'l1-b'))
  leftovers.push(s.childReady, s.mainPid)
  execFileSync('kill', ['-9', String(s.mainPid)])
  await waitDead(s.mainPid)
  // S5 等价：bundle 目录整体删除（linux 无 .old 保留形态；A27：文件 rename/unlink 对活挂载无害，
  // 此处连「运行中的 main 容器」都整个移除，数据目录与 bundle 不同树）
  rmSync(path.join(s.bundleDir, '..'), { recursive: true, force: true })
  if (!killAlive(s.childReady)) throw new Error('data-dir child died after bundle dir removal')
  execFileSync('kill', ['-USR1', String(s.childReady)])
  await waitPredicate(() => {
    try { return JSON.parse(readFileSync(s.resFile, 'utf8')).tag === 'usr1' } catch { return false }
  }, 5000, 50, 'SIGUSR1 re-read result')
  const res = JSON.parse(readFileSync(s.resFile, 'utf8'))
  if (!res.ok || res.value !== 'v1') throw new Error(`post-rm re-read failed: ${JSON.stringify(res)}`)
})

function killAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

// ── L2 真 pi 23 消费点等价验证 ──────────────────────────────────────────────────
// 场景状态在 L2-a 产出、后续 CHECK 消费（下载失败 → 后续 SKIP，不进 failed）
let l2 = null

await tap.check('L2-a: pi linux binary download + checksum verified', async () => {
  const version = pinnedPiVersion()
  const arch = process.arch === 'x64' ? 'x64' : process.arch === 'arm64' ? 'arm64' : null
  if (!arch) throw new SkipProbe(`unsupported runner arch: ${process.arch}`)
  const asset = `pi-linux-${arch}.tar.gz`
  const base = `https://github.com/earendil-works/pi/releases/download/v${version}`
  let tarball
  try {
    tarball = await fetchBuffer(`${base}/${asset}`)
  } catch (e) {
    throw new SkipProbe(`upstream release download failed (${e.message})`)
  }
  // 验签：上游 SHA256SUMS 行（A34，v1.7.0 起）比对；上游无该行 → size + gzip magic 存在性
  let checksumProof
  try {
    const sums = (await fetchBuffer(`${base}/SHA256SUMS`)).toString('utf8')
    const expected = sha256SumsLine(sums, asset)
    if (!expected) throw new Error(`asset ${asset} not in SHA256SUMS`)
    const actual = sha256Hex(tarball)
    if (actual !== expected) throw new Error(`sha256 mismatch: actual=${actual} expected=${expected}`)
    checksumProof = `sha256 matched upstream SHA256SUMS (${expected.slice(0, 12)}...)`
  } catch (sumsErr) {
    if (!(sumsErr instanceof Error) || !sumsErr.message.includes('mismatch')) {
      const gzipMagic = tarball[0] === 0x1f && tarball[1] === 0x8b
      checksumProof = `upstream SHA256SUMS unavailable (${sumsErr.message}) — fallback proof: size=${tarball.length}, gzip-magic=${gzipMagic}`
      if (tarball.length < 1024 * 1024) throw new SkipProbe(`tarball implausibly small (${tarball.length} bytes)`)
      if (!gzipMagic) throw new SkipProbe('downloaded asset lacks gzip magic (not a tar.gz)')
    } else {
      throw sumsErr
    }
  }
  const tarPath = path.join(root, 'pi-linux.tar.gz')
  writeFileSync(tarPath, tarball)
  l2 = { version, arch, asset, tarPath, checksumProof }
})

await tap.check('L2-b: runtime-cache layout extraction + pi --version', async () => {
  if (!l2) throw new SkipProbe('L2-a skipped (download unavailable)')
  const extract = freshDir(root, 'l2-extract')
  execFileSync('tar', ['xzf', l2.tarPath, '-C', extract])
  // tarball 内含 pi/ 目录（上游打包形态，对齐 prepare-pi-resources.sh 的展平逻辑）
  const inner = path.join(extract, 'pi')
  const rc = path.join(root, 'l2-data', 'runtime-cache', `pi-${l2.version}`)
  mkdirSync(rc, { recursive: true })
  copyExecutable(path.join(inner, 'pi'), path.join(rc, `pi-linux-${l2.arch}`))
  for (const entry of ['theme', 'export-html', 'assets', 'package.json', 'photon_rs_bg.wasm']) {
    const src = path.join(inner, entry)
    if (!existsSync(src)) continue
    copyRecursive(src, path.join(rc, entry))
  }
  // 布局三件（api.md「pi 分发协议」runtime-cache 布局）
  for (const required of [`pi-linux-${l2.arch}`, 'theme', 'export-html']) {
    if (!existsSync(path.join(rc, required))) throw new Error(`runtime-cache layout missing ${required}`)
  }
  l2.rc = rc
  // --version：spawn + waitExit（事件驱动）；二进制按 dirname(execPath) 自找资源（A5）
  const v = spawn(path.join(rc, `pi-linux-${l2.arch}`), ['--version'], { stdio: ['pipe', 'pipe', 'pipe'], env: piEnv() })
  const out = readLineWhen(v.stdout, () => true)
  const exit = await waitExit(v)
  const versionLine = (await out).trim()
  if (exit.code !== 0) throw new Error(`pi --version exited ${exit.code}/${exit.signal}`)
  if (!versionLine.includes(l2.version)) throw new Error(`--version output "${versionLine}" lacks pinned version ${l2.version}`)
})

await tap.check('L2-c: rpc smoke — get_state responds (rpc loop + startup theme read from data-dir)', async () => {
  if (!l2?.rc) throw new SkipProbe('L2-b skipped (download unavailable)')
  // rpc 启动期 initTheme 读 dark/light 主题（A5）——get_state 响应 = 启动期资源读成功 +
  // rpc 循环工作。PI_PACKAGE_DIR 不设：binary 按 dirname(execPath) 自找（A30 的缺省推导面）。
  const sessionDir = freshDir(root, 'l2-pi-session')
  const { child, ask } = startPiRpc(path.join(l2.rc, `pi-linux-${l2.arch}`), sessionDir)
  leftovers.push(child.pid)
  const resp = await ask({ id: 1, type: 'get_state' })
  if (resp.success !== true) throw new Error(`get_state failed: ${JSON.stringify(resp)}`)
  child.stdin.end()
  const exit = await waitExit(child)
  if (exit.code !== 0) throw new Error(`pi rpc did not exit 0 on stdin EOF (got ${exit.code}/${exit.signal})`)
})

await tap.check('L2-d: rpc smoke — export_html writes output (export-html template lazy-read from data-dir)', async () => {
  if (!l2?.rc) throw new SkipProbe('L2-b skipped (download unavailable)')
  const sessionDir = freshDir(root, 'l2-pi-session-html')
  const agentDir = freshDir(root, 'l2-agent-html')
  writeFileSync(path.join(agentDir, 'settings.json'), JSON.stringify({ theme: 'dark' }))
  const sessionFile = seedSessionFile(sessionDir)
  const { child, ask } = startPiRpc(path.join(l2.rc, `pi-linux-${l2.arch}`), sessionDir, ['--session', sessionFile], agentDir)
  leftovers.push(child.pid)
  const outPath = path.join(root, 'l2-export.html')
  const resp = await ask({ id: 2, type: 'export_html', outputPath: outPath })
  if (resp.success !== true) throw new Error(`export_html failed: ${JSON.stringify(resp)}`)
  if (!existsSync(outPath)) throw new Error('export_html reported success but output file missing')
  child.stdin.end()
  await waitExit(child)
})

await tap.check('L2-e: syscall-level — theme + export-html reads hit runtime-cache paths (strace, optional)', async () => {
  if (!l2?.rc) throw new SkipProbe('L2-b skipped (download unavailable)')
  let stracePath
  try {
    stracePath = execFileSync('sh', ['-c', 'command -v strace'], { encoding: 'utf8' }).trim()
  } catch {
    stracePath = ''
  }
  if (!stracePath) throw new SkipProbe('strace not available on runner — functional-equivalence asserted by L2-c/L2-d instead')
  const sessionDir = freshDir(root, 'l2-pi-session-strace')
  const agentDir = freshDir(root, 'l2-agent-strace')
  writeFileSync(path.join(agentDir, 'settings.json'), JSON.stringify({ theme: 'dark' }))
  const sessionFile = seedSessionFile(sessionDir)
  const traceFile = path.join(root, 'l2-strace.log')
  const outPath = path.join(root, 'l2-strace-export.html')
  const child = spawn('strace', [
    '-f', '-e', 'trace=openat', '-o', traceFile,
    path.join(l2.rc, `pi-linux-${l2.arch}`), '--mode', 'rpc', '--no-extensions',
    '--session-dir', sessionDir, '--session', sessionFile,
  ], { stdio: ['pipe', 'pipe', 'pipe'], env: piEnv(agentDir) })
  leftovers.push(child.pid)
  // export_html 才实际触发 theme 与 export-html 模板读取；get_state 不读主题。
  const response = readLineWhen(child.stdout, (l) => l.includes('"type":"response"') && l.includes('"id":1'))
  child.stdin.write(JSON.stringify({ id: 1, type: 'export_html', outputPath: outPath }) + '\n')
  const frame = JSON.parse(await response)
  if (!frame.success) throw new Error(`export_html under strace failed: ${JSON.stringify(frame)}`)
  child.stdin.end()
  await waitExit(child)
  const trace = readFileSync(traceFile, 'utf8')
  for (const relDir of ['theme', 'export-html']) {
    const dir = path.join(l2.rc, relDir)
    const openRe = new RegExp(`openat\\([^)]*"${dir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/[^"]*"[^)]*\\)\\s+=\\s+[0-9]+`)
    if (!openRe.test(trace)) {
      const evidence = trace.split('\n').filter((line) => line.includes('runtime-cache') || line.includes('theme') || line.includes('export-html')).slice(-20).join('\n')
      throw new Error(`no successful openat under ${dir} in strace log (${relDir} not read from runtime-cache); trace evidence:\n${evidence || '(no matching trace lines)'}`)
    }
  }
})

function piEnv(agentDir) {
  const env = { ...process.env }
  delete env.PI_PACKAGE_DIR
  if (agentDir) env.PI_CODING_AGENT_DIR = agentDir
  return env
}

function seedSessionFile(sessionDir) {
  const sessionFile = path.join(sessionDir, 'probe-session.jsonl')
  const header = {
    type: 'session',
    version: 3,
    id: randomUUID(),
    timestamp: new Date().toISOString(),
    cwd: sessionDir,
  }
  writeFileSync(sessionFile, JSON.stringify(header) + '\n')
  return sessionFile
}

function startPiRpc(piBin, sessionDir, extraArgs = [], agentDir) {
  const child = spawn(piBin, ['--mode', 'rpc', '--no-extensions', '--session-dir', sessionDir, ...extraArgs], {
    cwd: sessionDir,
    env: piEnv(agentDir),
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  let buf = ''
  const pending = new Map()
  child.stdout.on('data', (d) => {
    buf += d
    let idx
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim()
      buf = buf.slice(idx + 1)
      if (!line) continue
      try {
        const frame = JSON.parse(line)
        if (frame.type === 'response' && pending.has(frame.id)) {
          pending.get(frame.id)(frame)
          pending.delete(frame.id)
        }
      } catch { /* 非 JSON 行（banner 等）忽略 */ }
    }
  })
  // 一问一答：写请求帧，等同 id response 帧（事件驱动，无轮询）
  const ask = (frame) => new Promise((resolve, reject) => {
    pending.set(frame.id, resolve)
    child.stdin.write(JSON.stringify(frame) + '\n')
    child.once('exit', (code, signal) => {
      if (pending.has(frame.id)) {
        pending.delete(frame.id)
        reject(new Error(`pi exited before response (code=${code} signal=${signal})`))
      }
    })
  })
  return { child, ask }
}

function copyRecursive(src, dest) {
  const stat = existsSync(src)
  if (!stat) return
  if (readdirSyncCheck(src)) {
    mkdirSync(dest, { recursive: true })
    for (const entry of readdirSync(src)) copyRecursive(path.join(src, entry), path.join(dest, entry))
  } else {
    copyFileSync(src, dest)
  }
}

function readdirSyncCheck(p) {
  try {
    readdirSync(p)
    return true
  } catch {
    return false
  }
}

// ── L3 AppImage 隔离（条件执行：FUSE 缺失 → 整组 SKIP）────────────────────────────
let l3 = null

await tap.check('L3-a: FUSE available', async () => {
  let fuseTool = ''
  for (const t of ['fusermount3', 'fusermount']) {
    try {
      execFileSync(t, ['--version'], { stdio: ['pipe', 'pipe', 'pipe'] })
      fuseTool = t
      break
    } catch { /* 下一个 */ }
  }
  if (!fuseTool || !existsSync('/dev/fuse')) {
    throw new SkipProbe(`FUSE unavailable on runner (tool=${fuseTool || 'none'}, /dev/fuse=${existsSync('/dev/fuse')})`)
  }
  l3 = { fuseTool }
})

await tap.check('L3-b: appimagetool obtained', async () => {
  if (!l3) throw new SkipProbe('L3-a skipped (no FUSE)')
  // appimagetool 本体也是 AppImage——用 --appimage-extract-and-run 自解压执行（不依赖 FUSE）；
  // 生成 AppImage 用 squashfs（mksquashfs），同样不需要 FUSE。需要 FUSE 的只有「运行」产物。
  try {
    const tool = await fetchBuffer('https://github.com/AppImage/AppImageKit/releases/download/continuous/appimagetool-x86_64.AppImage')
    const toolPath = path.join(root, 'appimagetool.AppImage')
    writeFileSync(toolPath, tool)
    execFileSync('chmod', ['+x', toolPath])
    l3.toolPath = toolPath
    return
  } catch (e) {
    // 下载失败 → apt 兜底；再失败 SKIP
    try {
      execFileSync('sudo', ['apt-get', 'install', '-y', 'appimagetool'], { stdio: ['pipe', 'pipe', 'pipe'], timeout: 180000 })
      l3.toolPath = execFileSync('sh', ['-c', 'command -v appimagetool'], { encoding: 'utf8' }).trim()
    } catch {
      throw new SkipProbe(`appimagetool unavailable (download: ${e.message}; apt also failed)`)
    }
  }
})

await tap.check('L3-c: minimal AppImage built (AppRun spawns data-dir child then SIGKILLs itself)', async () => {
  if (!l3?.toolPath) throw new SkipProbe('L3-b skipped (no appimagetool)')
  const appDir = freshDir(root, 'l3-appdir')
  const dataDir = freshDir(root, 'l3-data')
  const bundleRes = path.join(root, 'l3-res.json')
  mkdirSync(path.join(dataDir, 'theme'), { recursive: true })
  writeFileSync(path.join(dataDir, 'theme', 'dark.json'), 'v1')
  copyExecutable(process.execPath, path.join(dataDir, 'pi-linux-x64'))
  copyFileSync(path.join(here, 'read-once-probe.mjs'), path.join(dataDir, 'read-once-probe.mjs'))
  writeFileSync(path.join(dataDir, 'spawn-detached.mjs'), [
    "import { spawn } from 'node:child_process'",
    "import { openSync, closeSync } from 'node:fs'",
    "import path from 'node:path'",
    'const [bin, script, dataDir, resFile] = process.argv.slice(2)',
    "const logFd = openSync(path.join(dataDir, 'apprun-child.log'), 'a')",
    "const child = spawn(bin, [script, dataDir, resFile], { cwd: dataDir, detached: true, stdio: ['ignore', logFd, logFd] })",
    'child.unref()',
    'closeSync(logFd)',
  ].join('\n'))
  // AppRun 经 Node 启动器 spawn：只继承显式 stdio，不继承 AppImage keepalive fd。
  // shell 后台作业会继承全部 fd，导致 main 退出后 keepalive 管道仍被持有、挂载不卸载。
  const appRun = [
    '#!/bin/bash',
    `cd "${dataDir}"`,
    `"${path.join(dataDir, 'pi-linux-x64')}" "${path.join(dataDir, 'spawn-detached.mjs')}" "${path.join(dataDir, 'pi-linux-x64')}" "${path.join(dataDir, 'read-once-probe.mjs')}" "${dataDir}" "${bundleRes}"`,
    'for i in $(seq 1 200); do',
    `  [ -f "${path.join(dataDir, 'child-ready')}" ] && break`,
    '  sleep 0.05',
    'done',
    'kill -9 $$',
  ].join('\n')
  writeFileSync(path.join(appDir, 'AppRun'), appRun)
  execFileSync('chmod', ['+x', path.join(appDir, 'AppRun')])
  writeFileSync(path.join(appDir, 'taiji-probe.desktop'), [
    '[Desktop Entry]',
    'Type=Application',
    'Name=taiji-probe',
    'Exec=taiji-probe',
    'Icon=taiji-probe',
    'Categories=Utility;',
    '',
  ].join('\n'))
  writeFileSync(path.join(appDir, 'taiji-probe.png'), Buffer.from(TINY_PNG_BASE64, 'base64'))
  const outAppImage = path.join(root, 'taiji-probe-x86_64.AppImage')
  const toolRun = l3.toolPath.endsWith('.AppImage')
    ? [l3.toolPath, '--appimage-extract-and-run', appDir, outAppImage]
    : [l3.toolPath, appDir, outAppImage]
  const build = spawn(toolRun[0], toolRun.slice(1), {
    env: { ...process.env, ARCH: process.arch === 'x64' ? 'x86_64' : 'aarch64' },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  let buildErr = ''
  build.stderr.on('data', (d) => { buildErr += d })
  const buildExit = await waitExit(build)
  if (buildExit.code !== 0) throw new Error(`appimagetool exited ${buildExit.code}: ${buildErr.slice(-400)}`)
  if (!existsSync(outAppImage)) throw new Error('appimagetool reported success but output missing')
  l3.outAppImage = outAppImage
  l3.dataDir = dataDir
  l3.bundleRes = bundleRes
})

await tap.check('L3-d: AppImage main SIGKILL → FUSE mountpoint disappears', async () => {
  if (!l3?.outAppImage) throw new SkipProbe('L3-c skipped (AppImage not built)')
  const mountsBefore = readFileSync('/proc/mounts', 'utf8')
  const app = spawn(l3.outAppImage, [], { env: { ...process.env }, stdio: ['pipe', 'pipe', 'pipe'] })
  leftovers.push(app.pid)
  const appExit = waitExit(app)
  let appErr = ''
  app.stderr.on('data', (d) => { appErr += d })
  // 负载就绪回执（child-ready 由 read-once-probe 写）+ 首读结果
  try {
    await waitFile(path.join(l3.dataDir, 'child-ready'))
  } catch (e) {
    let childLog = ''
    try { childLog = readFileSync(path.join(l3.dataDir, 'apprun-child.log'), 'utf8') } catch { /* 尚未创建 */ }
    throw new Error(`${e.message}; app stderr=${appErr.slice(-500) || '(none)'}; child log=${childLog.slice(-500) || '(none)'}`)
  }
  await waitFile(l3.bundleRes)
  if (!JSON.parse(readFileSync(l3.bundleRes, 'utf8')).ok) throw new Error('boot lazy read failed inside AppImage run')
  // 先钉「挂载曾出现」（新 .mount_ 条目）——否则若 AppImage 静默不挂载，「消失」断言会假绿
  const findNewMount = () => {
    for (const line of readFileSync('/proc/mounts', 'utf8').split('\n')) {
      if (line.includes('.mount_') && !mountsBefore.includes(line.split(' ')[1])) return line.split(' ')[1]
    }
    return null
  }
  const mountPoint = await waitPredicate(findNewMount, 10000, 50, 'FUSE mountpoint appearance')
  // AppRun sleep 0.6 后自杀——等 AppImage 主进程退出（事件驱动）
  await appExit
  // 挂载点消失：MNT_DETACH 后 /proc/mounts 条目移除；测量循环带上限 = 断言语义（白名单⑤）
  await waitPredicate(
    () => !readFileSync('/proc/mounts', 'utf8').includes(mountPoint),
    10000, 100, 'FUSE mountpoint disappearance',
  )
})

await tap.check('L3-e: data-dir child survives AppImage teardown, still reads data-dir', async () => {
  if (!l3?.outAppImage) throw new SkipProbe('L3-c skipped (AppImage not built)')
  const childPid = Number(readFileSync(path.join(l3.dataDir, 'child-ready'), 'utf8'))
  leftovers.push(childPid)
  if (!killAlive(childPid)) throw new Error('data-dir child died with AppImage teardown')
  // pi 在数据目录（分发解耦后形态）：挂载点消失不再波及 pi——SIGUSR1 再读仍是成功面
  execFileSync('kill', ['-USR1', String(childPid)])
  await waitPredicate(() => {
    try { return JSON.parse(readFileSync(l3.bundleRes, 'utf8')).tag === 'usr1' } catch { return false }
  }, 5000, 50, 'SIGUSR1 re-read result')
  const res = JSON.parse(readFileSync(l3.bundleRes, 'utf8'))
  if (!res.ok || res.value !== 'v1') throw new Error(`post-teardown re-read failed: ${JSON.stringify(res)}`)
})

// ── L4 lifeline linux 移植 ──────────────────────────────────────────────────────

await tap.check('L4-a: lifeline — stdin EOF self-exit chain', async () => {
  // 真 pi 可用（L2）→ 直接钉真 pi rpc EOF 语义（A2 onInputEnd → shutdown → exit）；
  // 否则 pi-sim 兜底（同形态：stdin 行回显 + EOF exit 0），CHECK 名注明负载形态。
  if (l2?.rc) {
    const sessionDir = freshDir(root, 'l4-pi-session')
    const child = spawn(path.join(l2.rc, `pi-linux-${l2.arch}`), ['--mode', 'rpc', '--no-extensions', '--session-dir', sessionDir], {
      cwd: sessionDir, stdio: ['pipe', 'pipe', 'pipe'],
    })
    leftovers.push(child.pid)
    // rpc 启动不会主动输出帧：先发 get_state 并收响应，再发 EOF 验证正常退出
    const response = readLineWhen(child.stdout, (l) => l.includes('"type":"response"') && l.includes('"id":1'))
    child.stdin.write(JSON.stringify({ id: 1, type: 'get_state' }) + '\n')
    if (!JSON.parse(await response).success) throw new Error('get_state failed before EOF probe')
    child.stdin.end()
    const exit = await waitExit(child)
    if (exit.code !== 0) throw new Error(`real pi EOF self-exit got code=${exit.code} signal=${exit.signal}`)
    return
  }
  const child = spawn(process.execPath, [path.join(here, 'pi-sim.mjs')], { stdio: ['pipe', 'pipe', 'inherit'] })
  leftovers.push(child.pid)
  child.stdin.write('ping\n')
  const echo = await readLineWhen(child.stdout, (l) => l.startsWith('echo:'))
  if (echo !== 'echo:ping') throw new Error(`pi-sim echo broken: ${echo}`)
  child.stdin.end()
  const exit = await waitExit(child)
  if (exit.code !== 0) throw new Error(`pi-sim EOF self-exit got code=${exit.code} signal=${exit.signal}`)
})

await tap.check('L4-b: SIGTERM clears descendants (stop-runtime isomorphic: SIGTERM root + reverse SIGKILL tree)', async () => {
  // sigterm-probe：根注册 SIGTERM handler（linux 优雅通道存在）+ spawn 常驻后代；
  // 探针按 process-control stop 时序（A6）处置：SIGTERM 根 + 立即 SIGKILL 整树（无等待窗）。
  const dir = freshDir(root, 'l4-b')
  const rootProc = spawn(process.execPath, [path.join(here, 'sigterm-probe.mjs'), dir], { stdio: 'ignore' })
  leftovers.push(rootProc.pid)
  await waitFile(path.join(dir, 'probe-started'))
  await waitFile(path.join(dir, 'tree-child-pid'))
  const grandPid = Number(readFileSync(path.join(dir, 'tree-child-pid'), 'utf8'))
  leftovers.push(grandPid)
  const descendants = isomorphicGetDescendantPids(rootProc.pid)
  if (!descendants.includes(grandPid)) throw new Error(`descendant enumeration missed ${grandPid}`)
  // SIGTERM 根（可捕 → handler 跑 → exit 0）；后代立即 SIGKILL（倒序语义，此处单层）
  rootProc.kill('SIGTERM')
  try { process.kill(grandPid, 'SIGKILL') } catch { /* 可能已退出 */ }
  const exit = await waitExit(rootProc)
  if (exit.code !== 0) throw new Error(`SIGTERM not graceful on linux: code=${exit.code} signal=${exit.signal}`)
  if (!existsSync(path.join(dir, 'sigterm-handled'))) throw new Error('SIGTERM handler did not run')
  await waitDead(grandPid)
})

await tap.check('L4-c: orphaned child reparented and alive after parent SIGKILL', async () => {
  // mid spawn 孤儿探针（detached）→ SIGKILL mid → 孤儿被收养（ppid 1 / subreaper）且存活。
  // 容器 runner 的收养者未必是 PID 1（subreaper 语义）——主断言 = 收养者存在且非已死父。
  const dir = freshDir(root, 'l4-c')
  const mid = spawn(process.execPath, ['-e', `
    const { spawn } = require('node:child_process');
    const { writeFileSync } = require('node:fs');
    const c = spawn(process.execPath, [${JSON.stringify(path.join(here, 'orphan-probe.mjs'))}, ${JSON.stringify(dir)}],
      { detached: true, stdio: 'ignore' });
    c.unref();
    writeFileSync(${JSON.stringify(path.join(dir, 'mid-ready'))}, String(process.pid));
    setInterval(() => {}, 1000);
  `], { stdio: 'ignore' })
  leftovers.push(mid.pid)
  await waitFile(path.join(dir, 'mid-ready'))
  await waitFile(path.join(dir, 'orphan-ready'))
  const orphanPid = Number(readFileSync(path.join(dir, 'orphan-ready'), 'utf8'))
  leftovers.push(orphanPid)
  execFileSync('kill', ['-9', String(mid.pid)])
  await waitDead(mid.pid)
  if (!killAlive(orphanPid)) throw new Error('orphan died (PDEATHSIG or similar parent-death linkage exists)')
  const orphanPpid = ppidOf(orphanPid)
  if (orphanPpid === mid.pid) throw new Error(`orphan ppid still dead parent ${mid.pid}`)
  if (orphanPpid !== 1 && !(orphanPpid > 1 && killAlive(orphanPpid))) {
    throw new Error(`orphan reparented to unexpected pid ${orphanPpid}`)
  }
})

function ppidOf(pid) {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
    return Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1])
  } catch {
    return NaN
  }
}

// ── L5 后代枚举回归（同构逻辑 + 源锚点对拍）───────────────────────────────────────

await tap.check('L5-a: source anchor — getDescendantPids form intact in process-tree/posix.ts', async () => {
  // 同构复制体的漂移防线：源实现关键形态（pgrep -P / BFS 队列）被改动时此处红灯，
  // 提示 L5-b / L5-c 的复制体需重新同步。源实现已按跨平台端口收进
  // supervisor/process-tree/posix.ts（platform-ports 枝），锚点跟着实现走。
  assertSourceAnchor('apps/electron/main/supervisor/process-tree/posix.ts', [
    "'pgrep'",
    "'-P'",
    'queue.shift()',
  ])
  assertSourceAnchor('apps/electron/main/supervisor/process-tree/index.ts', [
    'createProcessTreeOps',
  ])
})

await tap.check('L5-b: isomorphic getDescendantPids enumerates real 3-level tree', async () => {
  const dir = freshDir(root, 'l5-b')
  const tree = spawn(process.execPath, [path.join(here, 'tree-level.mjs'), dir, '1'], { stdio: 'ignore' })
  leftovers.push(tree.pid)
  await waitFile(path.join(dir, 'tree-pid-1'))
  await waitFile(path.join(dir, 'tree-pid-2'))
  await waitFile(path.join(dir, 'tree-pid-3'))
  const expected = [2, 3].map((lv) => Number(readFileSync(path.join(dir, `tree-pid-${lv}`), 'utf8')))
  leftovers.push(...expected)
  const found = isomorphicGetDescendantPids(tree.pid).sort((a, b) => a - b)
  const expectedSorted = [...expected].sort((a, b) => a - b)
  if (found.length !== expectedSorted.length || !found.every((pid, i) => pid === expectedSorted[i])) {
    throw new Error(`enumeration mismatch: found=${JSON.stringify(found)} expected=${JSON.stringify(expectedSorted)}`)
  }
  // 枚举回归只杀根会留下两层后代——用同一树杀原语完整收尾并登记全部 pid
  isomorphicKillProcessTree(tree.pid, found)
})

await tap.check('L5-c: isomorphic killProcessTree clears 3-level tree', async () => {
  const dir = freshDir(root, 'l5-c')
  const tree = spawn(process.execPath, [path.join(here, 'tree-level.mjs'), dir, '1'], { stdio: 'ignore' })
  leftovers.push(tree.pid)
  await waitFile(path.join(dir, 'tree-pid-3'))
  const pids = [1, 2, 3].map((lv) => Number(readFileSync(path.join(dir, `tree-pid-${lv}`), 'utf8')))
  isomorphicKillProcessTree(tree.pid)
  await waitExit(tree)
  for (const pid of pids) {
    await waitDead(pid)
    if (killAlive(pid)) throw new Error(`tree pid ${pid} survived killProcessTree`)
  }
})

// ── 收尾 ────────────────────────────────────────────────────────────────────────
const code = tap.summary()
killQuiet(leftovers)
rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
process.exit(code)
