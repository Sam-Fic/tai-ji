// 三平台 OS 机制探针共享库（跨平台能力表运行层判定的证据采集）。
//
// 为什么存在：independent-update 能力表 keepsPiAlive / piOutsideBundle 三平台设计层判 true，
// 运行层需在 CI runner（macos-latest / ubuntu-latest / windows-latest，与 build 矩阵同环境）
// 用探针钉死。三平台入口（darwin.mjs / linux.mjs / windows.mjs）共用本库的 TAP 记录器、
// 探针子脚本内嵌源、事件驱动等待原语、下载校验与源锚点对拍。
//
// 纪律（AGENTS.md 测试红线 + ADR-0190）：
// - 全部临时文件 mkdtempSync(join(tmpdir(), 'taiji-probe-')) 自建自删；禁触碰真实数据目录
//   （~/.taiji / ~/.taiji-dev 一律不碰——探针不读任何数据目录推导函数）。
// - 判定逻辑不设墙钟：子进程退出等 once('exit') 事件，挂死由 workflow job 超时兜底。
// - 等文件 / 等外部状态的测量循环带断言上限（ADR-0190 白名单⑤：测试断言语义超时，
//   测试基建非运行时机制）——超限 = 该 CHECK 失败，不是任何进程的判死机制。
// - 清理（SIGKILL 残留子进程）只写在 suite 级 finally，不参与判定。
// - 脚本输出英文（CI artifact 惯例）；注释写「为什么」。

import { spawn, execFileSync } from 'node:child_process'
import {
  copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync,
  watch, writeFileSync, chmodSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { fileURLToPath, pathToFileURL } from 'node:url'

/** 探针子进程统一 stdout 行收集：等一行满足谓词（事件驱动，无轮询）。 */
export function readLineWhen(stream, predicate, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    let buf = ''
    let settled = false
    const cleanup = () => {
      clearTimeout(timer)
      stream.off('data', onData)
      stream.off('end', onEnd)
      stream.off('error', onError)
    }
    const finish = (err, line) => {
      if (settled) return
      settled = true
      cleanup()
      if (err) reject(err)
      else resolve(line)
    }
    const onData = (d) => {
      buf += d
      let idx
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim()
        buf = buf.slice(idx + 1)
        if (predicate(line)) {
          finish(null, line)
          return
        }
      }
    }
    const onEnd = () => finish(new Error('stream ended before expected line'))
    const onError = (err) => finish(err)
    const timer = setTimeout(() => finish(new Error(`readLineWhen: expected line not received within ${timeoutMs}ms`)), timeoutMs)
    stream.on('data', onData)
    stream.once('end', onEnd)
    stream.once('error', onError)
  })
}

/** 仓库根（lib.mjs 位于 scripts/probe-platform/ 下两级）。 */
export function repoRoot() {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
}

export function repoFile(relPath) {
  return path.join(repoRoot(), relPath)
}

// ── TAP 记录器 ────────────────────────────────────────────────────────────────

/**
 * CHECK 内表达 SKIP 的异常通道：入口逻辑判定环境不可用（缺工具 / 错平台 / 下载失败）
 * 时抛出，check() 捕获后按 skip 计数——skip 允许、不影响退出码（任务契约：exit 0 = 无 failed）。
 */
export class SkipProbe extends Error {
  constructor(reason) {
    super(reason)
    this.reason = reason
  }
}

/**
 * TAP 风格输出：`ok N - <name>` / `not ok N - <name> [SKIP: reason]`（skip 形态照任务
 * 契约挂在 not ok 上，但独立计数不进 failed）。错平台时所有 CHECK 自动 SKIP——
 * 「错平台优雅 SKIP」本身是断言点（linux.mjs / windows.mjs 在 mac 上应全 SKIP + exit 0）。
 */
export class Tap {
  constructor(suiteName, targetPlatform) {
    this.suite = suiteName
    this.target = targetPlatform
    this.n = 0
    this.passed = 0
    this.skipped = 0
    this.failed = 0
  }

  get wrongPlatform() {
    return process.platform !== this.target
  }

  begin() {
    console.log(`TAP suite: ${this.suite}`)
    console.log(`# target platform: ${this.target}; running on: ${process.platform} / node ${process.version}`)
  }

  ok(name) {
    this.n += 1
    this.passed += 1
    console.log(`ok ${this.n} - ${name}`)
  }

  skip(name, reason) {
    this.n += 1
    this.skipped += 1
    console.log(`not ok ${this.n} - ${name} [SKIP: ${reason}]`)
  }

  fail(name, detail) {
    this.n += 1
    this.failed += 1
    console.log(`not ok ${this.n} - ${name}${detail ? ` — ${detail}` : ''}`)
  }

  async check(name, fn) {
    if (this.wrongPlatform) {
      this.skip(name, `wrong platform (running ${process.platform}, target ${this.target})`)
      return
    }
    try {
      await fn()
      this.ok(name)
    } catch (e) {
      if (e instanceof SkipProbe) this.skip(name, e.reason)
      else this.fail(name, e instanceof Error ? e.message : String(e))
    }
  }

  summary() {
    console.log(`# summary: passed=${this.passed} skipped=${this.skipped} failed=${this.failed} total=${this.n}`)
    return this.failed === 0 ? 0 : 1
  }
}

// ── 等待原语（事件驱动优先，测量循环带上限）────────────────────────────────────

/** 子进程退出：纯事件驱动，无超时（挂死由 workflow job 超时兜底——ADR-0190）。 */
export const waitExit = (child) => new Promise((resolve) => {
  child.once('exit', (code, signal) => resolve({ code, signal }))
})

/**
 * 文件出现：fs.watch 事件驱动 + 断言上限。上限是探针断言（白名单⑤），超限即
 * CHECK 失败；watch 不可用（平台 / 文件系统差异）退化为短轮询，语义不变。
 */
export function waitFile(file, maxMs = 15000, intervalMs = 50) {
  if (existsSync(file)) return Promise.resolve()
  return new Promise((resolve, reject) => {
    let watcher = null
    let poller = null
    let timer = null
    const finish = (err) => {
      clearTimeout(timer)
      if (poller) clearInterval(poller)
      try { watcher?.close() } catch { /* 已关闭 */ }
      if (err) reject(err)
      else resolve()
    }
    timer = setTimeout(() => finish(new Error(`waitFile: ${file} not created within ${maxMs}ms`)), maxMs)
    const appeared = () => { if (existsSync(file)) finish(null) }
    try {
      watcher = watch(path.dirname(file), appeared)
    } catch {
      poller = setInterval(appeared, intervalMs)
    }
    appeared()
  })
}

/**
 * 谓词测量循环：等待外部状态（/proc/mounts、日志文件内容等）翻转。上限是探针断言
 * 语义（白名单⑤），超限抛错 → CHECK fail；不是运行时判死机制。
 */
export async function waitPredicate(predicate, maxMs = 15000, intervalMs = 100, what = 'predicate') {
  const deadline = Date.now() + maxMs
  for (;;) {
    const value = predicate()
    if (value) return value
    if (Date.now() > deadline) throw new Error(`waitPredicate: ${what} not satisfied within ${maxMs}ms`)
    await new Promise((r) => setTimeout(r, intervalMs))
  }
}

// ── 进程工具 ────────────────────────────────────────────────────────────────

/** 存活探针（signal 0；三平台同语义）。 */
export const alive = (pid) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/**
 * 等待进程消失（测量循环，白名单⑤测试断言语义）。
 *
 * 为什么需要：holder 写完 holder-exited 文件到 process.exit 之间有微小窗口，
 * fs.watch 事件可能先于进程终态到达——「已消失」类断言先等死再判，消除竞态。
 */
export async function waitDead(pid, maxMs = 5000, intervalMs = 20) {
  return waitPredicate(() => !alive(pid), maxMs, intervalMs, `pid ${pid} death`)
}

/** SIGKILL 清理（suite finally 用；目标已死 = 预期，静默）。 */
export const killQuiet = (...pidGroups) => {
  for (const group of pidGroups.flat()) {
    if (!group) continue
    try { process.kill(group, 'SIGKILL') } catch { /* 可能已退出 */ }
  }
}

/** ppid 读取：darwin 用 ps；linux 读 /proc/<pid>/stat（comm 含空格/括号 → 取 ')' 后字段）。 */
export function ppidOf(pid) {
  if (process.platform === 'darwin') {
    try {
      return Number(execFileSync('ps', ['-o', 'ppid=', '-p', String(pid)], { encoding: 'utf8' }).trim())
    } catch {
      return NaN
    }
  }
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
    const afterComm = stat.slice(stat.lastIndexOf(')') + 2)
    return Number(afterComm.split(' ')[1])
  } catch {
    return NaN
  }
}

// ── 源锚点对拍 ───────────────────────────────────────────────────────────────

/**
 * 同构逻辑的漂移防线：探针里「逻辑同构非实装模块」的复制体（electron import 链不可加载
 * 的模块）必须锚定源码关键形态——源实现漂移时探针红灯，提示同步复制体。
 */
export function assertSourceAnchor(relPath, needles) {
  let src
  try {
    src = readFileSync(repoFile(relPath), 'utf8')
  } catch (e) {
    throw new Error(`source anchor: cannot read ${relPath}: ${e.message}`)
  }
  const missing = needles.filter((n) => !src.includes(n))
  if (missing.length > 0) {
    throw new Error(
      `source anchor drifted in ${relPath}: missing ${JSON.stringify(missing)}`
      + ' — the probe logic copied from this module needs to be re-synced',
    )
  }
}

// ── 下载与校验（远程网络超时 = ADR-0190 白名单①）──────────────────────────────

export async function fetchBuffer(url, timeoutMs = 120000) {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), redirect: 'follow' })
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`)
  return Buffer.from(await res.arrayBuffer())
}

export const sha256Hex = (buf) => createHash('sha256').update(buf).digest('hex')

/**
 * 上游 SHA256SUMS 行比对（A34：v1.7.0 起上游 release 附 SHA256SUMS，一行一资产；
 * 老版本无该文件 → 返回 null，调用方降级 size + first-bytes 存在性）。
 */
export function sha256SumsLine(sumsText, assetName) {
  for (const line of sumsText.split('\n')) {
    const m = line.match(/^([0-9a-fA-F]{64})\s+\*?(.+)$/)
    if (m && m[2].trim() === assetName) return m[1].toLowerCase()
  }
  return null
}

/**
 * 探针钉的 pi 版本解析顺序：env PI_VERSION（workflow 显式注入）→ node_modules 实装
 * （本地自验）→ packages 声明（CI runner 无 node_modules——探针不跑全仓 install）。
 */
export function pinnedPiVersion() {
  if (process.env.PI_VERSION) return process.env.PI_VERSION
  try {
    const pkg = JSON.parse(readFileSync(repoFile('node_modules/@earendil-works/pi-coding-agent/package.json'), 'utf8'))
    return pkg.version
  } catch { /* 本地无 node_modules 时落到 packages 声明 */ }
  for (const manifest of ['package.json', 'packages/runtime/package.json', 'packages/core/package.json']) {
    try {
      const pkg = JSON.parse(readFileSync(repoFile(manifest), 'utf8'))
      const declared = pkg.dependencies?.['@earendil-works/pi-coding-agent']
        ?? pkg.devDependencies?.['@earendil-works/pi-coding-agent']
        ?? pkg.peerDependencies?.['@earendil-works/pi-coding-agent']
      if (declared) return declared.replace(/^[^\d]*/, '')
    } catch { /* 下一个声明源 */ }
  }
  throw new SkipProbe('cannot resolve pinned pi version (no env / node_modules / package.json declaration)')
}

// ── 布局工具 ────────────────────────────────────────────────────────────────

export function freshDir(root, name) {
  const dir = path.join(root, name)
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir, { recursive: true })
  return dir
}

/** 副本运行二进制：显式 chmod 755（copyFileSync 权限语义跨平台有差异，探针不赌）。 */
export function copyExecutable(src, dest) {
  copyFileSync(src, dest)
  if (process.platform !== 'win32') chmodSync(dest, 0o755)
  return dest
}

export function createTempRoot() {
  return mkdtempSync(path.join(tmpdir(), 'taiji-probe-'))
}

// ── 探针子脚本内嵌源（落盘到探针 tmp；模板：.run/.../probes/holder/）────────────
//
// 这些子脚本由各平台入口经 writeChildScripts 落盘后 spawn。字段占位 {{NODE}} /
// {{HERE}} 在落盘时替换为真实绝对路径（跨平台 path 分隔符经 node:path 保证）。

/** pi 模拟体：stdin 每行回显；EOF 退出（对齐 pi rpc-mode onInputEnd → shutdown）。 */
export const PI_SIM_SRC = String.raw`
import readline from 'node:readline'
const rl = readline.createInterface({ input: process.stdin })
rl.on('line', (l) => process.stdout.write('echo:' + l + '\n'))
rl.on('close', () => process.exit(0))
`

/**
 * pi 负载（bundle-swap / L1）：每行 stdin 惰性读 dirname(execPath)/theme/dark.json 并回显；
 * EOF 退出。对齐 pi Bun 分支 getPackageDir() = dirname(process.execPath)（A5）。
 */
export const LAZY_APP_SRC = String.raw`
import { readFileSync } from 'node:fs'
import path from 'node:path'
import readline from 'node:readline'
const rl = readline.createInterface({ input: process.stdin })
rl.on('line', () => {
  try {
    const res = readFileSync(path.join(path.dirname(process.execPath), 'theme', 'dark.json'), 'utf-8')
    process.stdout.write('ok:' + res + '\n')
  } catch (e) {
    process.stdout.write('err:' + e.code + '\n')
  }
})
rl.on('close', () => process.exit(0))
`

/**
 * 常驻读探针（L1 孤儿场景 / L3 AppImage 场景）：启动读一次 theme 写结果，SIGUSR1 再读。
 * stdin 无关（stdio ignore / detached 也能常驻）——「main 死后 pi 存活」需要一个不随
 * 父 stdin EOF 自退的负载，读触发改由信号驱动（事件驱动，无轮询）。
 */
export const READ_ONCE_PROBE_SRC = String.raw`
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
const dataDir = process.argv[2]
const resFile = process.argv[3]
function tryRead(tag) {
  try {
    const v = readFileSync(path.join(dataDir, 'theme', 'dark.json'), 'utf-8')
    writeFileSync(resFile, JSON.stringify({ ok: true, value: v.trim(), at: Date.now(), tag }))
  } catch (e) {
    writeFileSync(resFile, JSON.stringify({ ok: false, code: e.code, at: Date.now(), tag }))
  }
}
tryRead('boot')
writeFileSync(path.join(dataDir, 'child-ready'), String(process.pid))
process.on('SIGUSR1', () => tryRead('usr1'))
setInterval(() => {}, 1000)
`

/**
 * holder（探针用最小持有者）：spawn「pi」子进程（stdin pipe 生命线 + unix socket 控制连接）。
 * 语义对齐设计：stdin EOF = main 不在了；socket 连接在场 = 已接管的新 main；FERRY=1 时
 * EOF 只在无接管连接时才收 pi。子进程命令经 env 注入（L1 用数据目录二进制跑自定义负载）。
 * [HISTORICAL] holder 必须挂 stdin data 监听——不挂则流不进 flowing 模式，'end' 永不触发
 * （A14，mac 探针 12/12 的首跑事故）。
 */
export const HOLDER_SRC = String.raw`
import { spawn, execFileSync } from 'node:child_process'
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import net from 'node:net'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const dir = process.argv[2]
const ferry = process.env.FERRY === '1'
const childCmd = process.env.HOLDER_CHILD_CMD || process.execPath
const childArgs = process.env.HOLDER_CHILD_ARGS ? JSON.parse(process.env.HOLDER_CHILD_ARGS) : [path.join(here, 'pi-sim.mjs')]
const socket = path.join(dir, 'holder.sock')
let attached = 0
let eofArrived = false

const pi = spawn(childCmd, childArgs, { stdio: ['pipe', 'pipe', 'inherit'] })
writeFileSync(path.join(dir, 'pi-ppid'), String(readPpid(pi.pid)))

// spawn 后 pi 的 ppid 必须是 holder（pi 由 holder spawn，不经任何中间 shell）——
// 场景断言「pi.ppid === holder」的事实源。darwin 用 ps，linux 读 /proc。
function readPpid(pid) {
  if (process.platform === 'darwin') {
    try {
      return Number(execFileSync('ps', ['-o', 'ppid=', '-p', String(pid)], { encoding: 'utf8' }).trim())
    } catch {
      return NaN
    }
  }
  try {
    const stat = readFileSync('/proc/' + pid + '/stat', 'utf8')
    return Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1])
  } catch {
    return NaN
  }
}

let shuttingDown = false
function shutdown(reason) {
  if (shuttingDown) return
  shuttingDown = true
  pi.stdin.end()
}
pi.on('exit', () => {
  appendFileSync(path.join(dir, 'order'), 'pi-exit,')
  writeFileSync(path.join(dir, 'holder-exited'), shuttingDown ? 'shutdown' : 'child-exited')
  appendFileSync(path.join(dir, 'order'), 'holder-exit')
  process.exit(0)
})

process.stdin.on('data', () => {})
process.stdin.on('end', () => {
  eofArrived = true
  if (ferry && attached > 0) {
    writeFileSync(path.join(dir, 'eof-ignored'), 'ferry+attached')
    return
  }
  shutdown('stdin-eof/' + (ferry ? 'ferry' : 'normal') + '/attached=' + attached)
})

const server = net.createServer((conn) => {
  attached += 1
  // 探针场景 D 会用短命连接试探（connect 后立即 destroy）——hello 写 EPIPE 是竞态噪音，
  // 不是被测事实位（EOF 时点 / attach 计数）；挂 error 监听防止 unhandled 'error' 崩 holder。
  conn.on('error', () => {})
  conn.on('close', () => {
    attached -= 1
    if (ferry && eofArrived && attached === 0) shutdown('lifeline-lost-after-eof')
  })
  conn.write('hello\n')
})
server.listen(socket, () => {
  writeFileSync(path.join(dir, 'holder-pids'), JSON.stringify({ holder: process.pid, pi: pi.pid, socket }))
})
process.on('SIGTERM', () => process.exit(0))
`

/**
 * 探针用「旧 main」：spawn holder（stdin pipe = 生命线），上报 pids 后常驻等待被驱动 SIGKILL。
 * mode = no-attach / attach 时把 holder stdin 写端 fd 作为 fd 3 传给升级脚本（渡口形态，
 * 对齐 platform-updater spawn stdio[3]）。
 */
export const SUB_MAIN_SRC = String.raw`
import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
const [holderJs, dir, mode] = process.argv.slice(2)
const here = path.dirname(fileURLToPath(import.meta.url))
const ferry = mode === 'attach'
const h = spawn(process.execPath, [holderJs, dir], {
  stdio: ['pipe', 'pipe', 'inherit'],
  env: { ...process.env, FERRY: ferry ? '1' : '0' },
})
h.on('exit', (c) => process.exit(c ?? 0))

function waitPids() {
  const f = path.join(dir, 'holder-pids')
  if (existsSync(f)) {
    const info = JSON.parse(readFileSync(f, 'utf-8'))
    let scriptPid
    let holderStdinWriteFd
    if (mode !== 'none') {
      holderStdinWriteFd = h.stdin._handle.fd
      const script = spawn('bash', [path.join(here, 'ferry-script.sh'), dir, mode], {
        detached: true,
        stdio: ['ignore', 'ignore', 'inherit', holderStdinWriteFd],
      })
      script.unref()
      scriptPid = script.pid
    }
    process.stdout.write(JSON.stringify({ ...info, scriptPid, holderStdinWriteFd }) + '\n')
    return
  }
  setTimeout(waitPids, 10)
}
waitPids()
`

/** 渡口升级脚本（bash）：持有 fd 3（holder stdin 写端）直到退出；attach 模式起新 main。 */
export const FERRY_SCRIPT_SRC = String.raw`
#!/bin/bash
# 探针用「升级脚本」：fd 3 由 spawn(stdio[3]) 继承；bash 不显式关闭，短命子命令均继承。
# {{NODE}} 在落盘时替换为真实 node 绝对路径（runner PATH 上不保证有 node）。
dir="$1"; mode="$2"
here="$(cd "$(dirname "$0")" && pwd)"
sleep 1
touch "$dir/script-halfway"
if [ "$mode" = "attach" ]; then
  # 长命子命令必须 3<&-（关闭继承的 fd 3），否则脚本退出后仍有人持有写端 → 永不 EOF
  "{{NODE}}" "$here/new-main.mjs" "$dir/holder.sock" 3<&- &
  echo $! > "$dir/new-main-pid"
fi
sleep 1
exit 0
`

/** 探针用「新 main」：connect 到 holder socket 后常驻（接管后的新生命线）；SIGTERM 断开。 */
export const NEW_MAIN_SRC = String.raw`
import net from 'node:net'
const sock = net.connect(process.argv[2])
sock.on('connect', () => process.stdout.write('attached\n'))
sock.on('close', () => process.exit(0))
process.on('SIGTERM', () => { sock.destroy(); process.exit(0) })
`

/**
 * SIGTERM 捕获探针（L4-b）：注册 SIGTERM handler（linux 优雅通道存在性证据）+ 常驻。
 * W5-b（windows）复用：跨进程 SIGTERM 在 win32 是 TerminateProcess 强杀，handler 不触发——
 * 同一脚本在两平台给出相反断言结果，正是平台差异的事实位。
 */
export const SIGTERM_PROBE_SRC = String.raw`
import { spawn } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import path from 'node:path'
const dir = process.argv[2]
const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
writeFileSync(path.join(dir, 'tree-child-pid'), String(child.pid))
writeFileSync(path.join(dir, 'probe-started'), String(process.pid))
process.on('SIGTERM', () => {
  writeFileSync(path.join(dir, 'sigterm-handled'), String(process.pid))
  process.exit(0)
})
setInterval(() => {}, 1000)
`

/** 孤儿探针（L4-c）：常驻 + 上报自身 pid（ppid 变化由探针侧读 /proc 断言）。 */
export const ORPHAN_PROBE_SRC = String.raw`
import { writeFileSync } from 'node:fs'
import path from 'node:path'
const dir = process.argv[2]
writeFileSync(path.join(dir, 'orphan-ready'), String(process.pid))
setInterval(() => {}, 1000)
`

/** 三层树节点（W2 / L5）：spawn 下层直到第 3 层，逐层写 pid 文件，常驻。 */
export const TREE_LEVEL_SRC = String.raw`
import { spawn } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
const [dir, levelArg] = process.argv.slice(2)
const level = Number(levelArg)
writeFileSync(path.join(dir, 'tree-pid-' + level), String(process.pid))
const next = level + 1
if (next <= 3) {
  const self = fileURLToPath(import.meta.url)
  const child = spawn(process.execPath, [self, dir, String(next)], { stdio: 'ignore' })
  child.unref()
}
setInterval(() => {}, 1000)
`

/**
 * 同构逻辑桥（windows W2-b）：Node 24 原生 type stripping 直接 import .ts 真模块。
 * windows-process.ts 只 import node:child_process（无 electron），可原生加载；
 * process-control.ts import electron 故不可加载（L5 走同构复制 + 源锚点对拍）。
 */
export const BRIDGE_TERMINATE_SRC = String.raw`
const mod = await import(process.argv[2])
const pid = Number(process.argv[3])
const returned = mod.terminateWindowsProcessTree(pid)
process.stdout.write(JSON.stringify({ returned }) + '\n')
`

/**
 * 把全部子脚本落盘到 dir。ferry-script 的 {{NODE}} 替换为 process.execPath（模板用 PATH
 * 上的 node；runner PATH 不保证——探针用自己的绝对路径）。
 */
export function writeChildScripts(dir) {
  writeFileSync(path.join(dir, 'pi-sim.mjs'), PI_SIM_SRC)
  writeFileSync(path.join(dir, 'lazy-app.mjs'), LAZY_APP_SRC)
  writeFileSync(path.join(dir, 'read-once-probe.mjs'), READ_ONCE_PROBE_SRC)
  writeFileSync(path.join(dir, 'holder.mjs'), HOLDER_SRC)
  writeFileSync(path.join(dir, 'sub-main.mjs'), SUB_MAIN_SRC)
  // 全局替换：源码注释与命令行都可能有占位（只换第一处会让 bash 把 {{NODE}} 当命令）
  writeFileSync(path.join(dir, 'ferry-script.sh'), FERRY_SCRIPT_SRC.replace(/\{\{NODE\}\}/g, process.execPath))
  writeFileSync(path.join(dir, 'new-main.mjs'), NEW_MAIN_SRC)
  writeFileSync(path.join(dir, 'sigterm-probe.mjs'), SIGTERM_PROBE_SRC)
  writeFileSync(path.join(dir, 'orphan-probe.mjs'), ORPHAN_PROBE_SRC)
  writeFileSync(path.join(dir, 'tree-level.mjs'), TREE_LEVEL_SRC)
  writeFileSync(path.join(dir, 'bridge-terminate.mjs'), BRIDGE_TERMINATE_SRC)
  return dir
}

/**
 * 逻辑同构复制体：apps/electron/main/supervisor/process-control.ts 的 getDescendantPids
 * （BFS pgrep -P）。源模块 import electron，探针环境不可加载——按任务取舍以同构逻辑 +
 * assertSourceAnchor 漂移防线承载（CHECK 名注明 isomorphic）。
 */
export function isomorphicGetDescendantPids(parentPid) {
  if (process.platform === 'win32' || !parentPid || Number.isNaN(parentPid)) return []
  const result = []
  const queue = [parentPid]
  while (queue.length > 0) {
    let childPids = []
    try {
      const output = execFileSync('pgrep', ['-P', String(queue.shift())], {
        encoding: 'utf8',
        stdio: ['pipe', 'pipe', 'pipe'],
      }).trim()
      if (output) childPids = output.split('\n').map(Number).filter((n) => !Number.isNaN(n) && n > 0)
    } catch {
      childPids = []
    }
    result.push(...childPids)
    queue.push(...childPids)
  }
  return result
}

/**
 * 逻辑同构复制体：process-control.ts 的 stop 时序（T1 SIGTERM 根 → T2 立即 SIGKILL 整树，
 * 先后代倒序后根，无等待窗）。返回是否发出过信号。
 */
export function isomorphicKillProcessTree(rootPid, precomputedDescendants) {
  const pids = precomputedDescendants ?? isomorphicGetDescendantPids(rootPid)
  for (const pid of pids.reverse()) {
    try { process.kill(pid, 'SIGKILL') } catch { /* 可能已退出 */ }
  }
  try { process.kill(rootPid, 'SIGTERM') } catch { return false }
  try { process.kill(rootPid, 'SIGKILL') } catch { /* 可能已退出 */ }
  return true
}

/** 动态 import 仓库内 .ts 真模块（Node 24 原生 type stripping；仅零外部依赖的模块可用）。 */
export async function importRepoTsModule(relPath) {
  return import(pathToFileURL(repoFile(relPath)).href)
}

/** PATH 探测（windows runner 判 makensis / choco 可用性）。 */
export function which(cmd) {
  const probe = process.platform === 'win32' ? 'where' : 'command -v'
  try {
    const out = execFileSync(process.platform === 'win32' ? 'cmd.exe' : 'sh',
      process.platform === 'win32' ? ['/d', '/s', '/c', `where ${cmd}`] : ['-c', `command -v ${cmd}`],
      { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim()
    return out.split('\n')[0] || null
  } catch {
    return null
  }
}

/** 1x1 透明 PNG（AppImage desktop icon 占位——appimagetool 对缺失 icon 仅警告，给实体文件免噪音）。 */
export const TINY_PNG_BASE64
  = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='
