/**
 * 桌面端远程互连（desktop-remote-connect）实机探针公共件。
 *
 * 探针一律从任务仓根运行（tree-plant case 的 cwd = 任务仓根），路径由本文件位置运行时
 * 推导——仓库内容不写本机绝对路径。
 *
 * 探针形态 = 直起 runtime 构建产物 + 裸 ws 客户端 / 进程内驱动 main 侧组件：读的都是对外
 * 可观察事实（握手帧、退出码、端口、状态推送），不经实现内部 mock。
 *
 * 数据目录隔离：每个 runtime 实例落 mkdtemp 临时目录并显式注入 TAIJI_AGENT_DATA_DIR，
 * 结束即删——不触碰真实数据目录（C-proc-26）。
 */
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, connect } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import WebSocket from 'ws'

export const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')

/** 探针结果的终行前缀（acceptance 表 contains 断言锚点）。 */
export const PASS_MARK = 'RL-PROBE PASS'
export const FAIL_MARK = 'RL-PROBE FAIL'

export class ProbeError extends Error {
  constructor(message) {
    super(message)
    this.name = 'ProbeError'
  }
}

export function assert(condition, message) {
  if (!condition) throw new ProbeError(message)
}

export function assertEqual(actual, expected, label) {
  if (actual !== expected) {
    throw new ProbeError(`${label}: 实际 ${JSON.stringify(actual)}，期望 ${JSON.stringify(expected)}`)
  }
}

/** 逐步打印已通过的检查点（失败时输出停在最后一条通过点之后，便于定位）。 */
export function step(name, detail = '') {
  console.log(`RL-PROBE step ok: ${name}${detail ? ` — ${detail}` : ''}`)
}

/**
 * 探针主流程包装：异常 → FAIL 终行 + exit 1；成功 → PASS 终行 + exit 0。
 * cleanup 恒执行（杀 runtime、删临时目录），保证 case 可重跑且不留残留进程。
 */
export async function runProbe(name, body) {
  // 被测代码抛出的未捕获异常 / 未处理拒绝同样是探针结论：转成 FAIL 终行（带原始消息），
  // 不让进程带着裸堆栈崩掉——崩溃本身就是红，但要看得出红在哪一步
  const onUncaught = (error) => {
    failExit(`未捕获异常 — ${error instanceof Error ? `${error.message}\n${error.stack ?? ''}` : String(error)}`)
  }
  const onUnhandled = (reason) => {
    failExit(`未处理的 Promise 拒绝 — ${reason instanceof Error ? reason.message : String(reason)}`)
  }
  process.once('uncaughtException', onUncaught)
  process.once('unhandledRejection', onUnhandled)
  const cleanups = []
  // 清扫 = 逆序执行 cleanup（杀 runtime / 删临时目录），吞单条失败（进程已死 / 目录
  // 已删属常态）。process.exit 会立即终止、不跑 finally——任何路径都必须先清扫再退出
  // （R16 实证：失败路径直接 exit 遗留 20 个 runtime 进程 + 47 个临时目录，孤儿占用
  // 资源让后续 case 假红）。
  const sweep = () => {
    for (const cleanup of cleanups.reverse()) {
      try {
        const result = cleanup()
        if (result && typeof result.catch === 'function') result.catch(() => {})
      } catch {
        // 清理失败不改变探针结论
      }
    }
  }
  const failExit = (message) => {
    console.error(`${FAIL_MARK} ${name}: ${message}`)
    sweep()
    process.exit(1)
  }
  let exitCode = 0
  try {
    await body((fn) => cleanups.push(fn))
    console.log(`${PASS_MARK} ${name}`)
  } catch (error) {
    console.error(`${FAIL_MARK} ${name}: ${error instanceof Error ? error.message : String(error)}`)
    exitCode = 1
  } finally {
    process.removeListener('uncaughtException', onUncaught)
    process.removeListener('unhandledRejection', onUnhandled)
    sweep()
  }
  process.exit(exitCode)
}

// ── runtime 构建产物 ──────────────────────────────────────────────

export function requireRuntimeBuild() {
  const bin = join(REPO_ROOT, 'apps', 'electron', 'dist', 'runtime', 'index.cjs')
  if (!existsSync(bin)) {
    throw new ProbeError('runtime 构建产物缺失：apps/electron/dist/runtime/index.cjs —— 先构建：pnpm --filter @taiji/runtime run build')
  }
  return bin
}

/** 64 位 hex（小写），与 server 侧 remote token 生成判据同形。 */
export function hex64() {
  return randomBytes(32).toString('hex')
}

/** 自建临时数据目录（用完即删）；返回 { dir, cleanup }。 */
export function makeDataDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  return {
    dir,
    cleanup: () => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }),
  }
}

/**
 * 直起 runtime（远程访问开态）。env 成对注入数据目录 / 本机 spawn token，remote token 经
 * <dataDir>/remote-access.json 热读（server 侧真实装配路径）。runtimeId 传 null = 裸跑形态
 * （不注入 TAIJI_RUNTIME_ID，server 侧 hostInfo 缺省分支的真实入口）。
 */
export function startRuntime({ port, dataDir, remoteToken, runtimeId, spawnToken, cleanup }) {
  const bin = requireRuntimeBuild()
  writeFileSync(
    join(dataDir, 'remote-access.json'),
    JSON.stringify({ enabled: true, token: remoteToken }),
    { mode: 0o600 },
  )
  const env = { ...process.env, TAIJI_AGENT_DATA_DIR: dataDir, TAIJI_RUNTIME_TOKEN: spawnToken }
  if (runtimeId !== null) env.TAIJI_RUNTIME_ID = runtimeId
  const proc = spawn(process.execPath, [bin, '--remote-access', '--port', String(port)], {
    cwd: REPO_ROOT,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stdout = ''
  let stderr = ''
  proc.stdout.on('data', (chunk) => { stdout += String(chunk) })
  proc.stderr.on('data', (chunk) => { stderr += String(chunk) })
  const exit = new Promise((resolve) => {
    proc.once('exit', (code, signal) => resolve({ code, signal }))
  })
  cleanup(() => {
    if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL')
  })
  return {
    pid: proc.pid,
    port,
    exit,
    isAlive: () => proc.exitCode === null && proc.signalCode === null,
    /** 模拟 server 侧崩溃（非受控退出码）——用于断线重连类探针。 */
    kill: () => { proc.kill('SIGKILL') },
    logs: () => `${stdout}\n${stderr}`,
  }
}

// ── 端口 ──────────────────────────────────────────────────────────

/** 内核分配一个空闲端口（bind 0 后立即释放；随后 runtime 立刻监听）。 */
export function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      server.close(() => resolve(port))
    })
  })
}

export function canConnect(port, host = '127.0.0.1') {
  return new Promise((resolve) => {
    const socket = connect({ port, host })
    socket.once('connect', () => { socket.destroy(); resolve(true) })
    socket.once('error', () => resolve(false))
  })
}

/** 条件轮询（测试基建等待，间隔与上限取证明目标行为的最小可行值）。 */
export async function waitFor(predicate, { timeoutMs = 15_000, intervalMs = 50, label = '条件' } = {}) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await predicate()
    if (value) return value
    if (Date.now() > deadline) throw new ProbeError(`等待超时：${label}（${timeoutMs}ms）`)
    await sleep(intervalMs)
  }
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** 带超时的等待：超时抛 ProbeError；先完成的路径清掉计时器，不让计时器拖住进程退出。 */
export function withTimeout(promise, timeoutMs, label) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new ProbeError(`等待 ${label} 超时（${timeoutMs}ms）`)), timeoutMs)
    promise.then(
      (value) => { clearTimeout(timer); resolve(value) },
      (error) => { clearTimeout(timer); reject(error) },
    )
  })
}

// ── ws 客户端 ─────────────────────────────────────────────────────

export function wsOpen(url, { timeoutMs = 5_000 } = {}) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url)
    const timer = setTimeout(() => { ws.terminate(); reject(new ProbeError(`ws 连接超时：${url}`)) }, timeoutMs)
    ws.once('open', () => { clearTimeout(timer); resolve(ws) })
    ws.once('error', (error) => { clearTimeout(timer); reject(new ProbeError(`ws 连接失败：${url} — ${error.message}`)) })
  })
}

/** 等下一帧（可按 type 过滤）。 */
export function nextFrame(ws, { type = null, timeoutMs = 5_000, label = '帧' } = {}) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { off(); reject(new ProbeError(`等待 ${label} 超时（${timeoutMs}ms）`)) }, timeoutMs)
    const onMessage = (data) => {
      const text = typeof data === 'string' ? data : data.toString()
      let frame
      try {
        frame = JSON.parse(text)
      } catch {
        return
      }
      if (type !== null && frame.type !== type) return
      clearTimeout(timer)
      off()
      resolve(frame)
    }
    const onClose = () => { clearTimeout(timer); off(); reject(new ProbeError(`连接在 ${label} 到达前关闭`)) }
    const off = () => {
      ws.off('message', onMessage)
      ws.off('close', onClose)
    }
    ws.on('message', onMessage)
    ws.once('close', onClose)
  })
}

/**
 * 远程客户端握手：auth 帧 → auth.result 帧。关闭事件与消息监听在构造后同步挂好——拒绝路径的
 * close 帧紧随 auth.result 到达，事后挂监听会漏事件。
 */
export function handshake(port, token, { timeoutMs = 5_000 } = {}) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`)
  const closed = new Promise((resolve) => ws.once('close', (code) => resolve(code)))
  const result = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new ProbeError('等待 auth.result 超时')), timeoutMs)
    ws.once('error', (error) => { clearTimeout(timer); reject(new ProbeError(`ws 连接失败：${error.message}`)) })
    ws.once('open', () => ws.send(JSON.stringify({ type: 'auth', payload: { token } })))
    ws.on('message', (data) => {
      let frame
      try {
        frame = JSON.parse(typeof data === 'string' ? data : data.toString())
      } catch {
        return
      }
      if (frame.type !== 'auth.result') return
      clearTimeout(timer)
      resolve(frame)
    })
  })
  return { ws, result, closed }
}

// ── 源码读取 ───────────────────────────────────────────────────────

export function readSource(relativePath) {
  const absolute = join(REPO_ROOT, relativePath)
  if (!existsSync(absolute)) throw new ProbeError(`源码文件不存在：${relativePath}`)
  return readFileSync(absolute, 'utf8')
}

// ── 仓库内 TS 源加载（探针须以 `node --import tsx` 启动） ───────────────

/** 按仓库相对路径动态 import TS 源（main 侧组件无 electron 运行时依赖，可在 node 内驱动）。 */
export function tsModule(relativePath) {
  return import(pathToFileURL(join(REPO_ROOT, relativePath)).href)
}

/**
 * Electron safeStorage 的替身：OS keyring 是外部系统，探针无法在 node 内触达真实 keychain。
 * 替身只做可逆编码（base64），让 RemoteHostStore 的真实加解密分支与落盘分支被真实执行；
 * 真实 keychain 加密由人工验收点覆盖。
 *
 * 形态必须与 Electron safeStorage 的真契约一致：encryptString 返回 Buffer、decryptString
 * 消费 Buffer。store 侧落盘走 `payload.toString('base64')`——传入字符串时该调用不改变内容，
 * 解密不再是加密的逆运算，同目录重载必报「解密失败」。decryptString 的入参同时接受
 * string 与 Buffer（Buffer 是真契约形态）。
 */
export function standInSafeStorage({ available = true } = {}) {
  return {
    isEncryptionAvailable: () => available,
    encryptString: (plainText) => Buffer.from(Buffer.from(plainText, 'utf8').toString('base64'), 'utf8'),
    decryptString: (encrypted) => {
      const base64Text = typeof encrypted === 'string' ? encrypted : encrypted.toString('utf8')
      return Buffer.from(base64Text, 'base64').toString('utf8')
    },
  }
}
