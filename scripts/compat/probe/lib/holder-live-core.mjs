/**
 * holder-live 探针共享层：进程观测、条件等待、holder 控制 socket、实例装配、探针自持组合根。
 *
 * 分离原因：holder-live.mjs 承载 5 个 scenario 的剧本（acceptance B-H9–B-H21），本模块只放
 * 与场景无关的原语，避免剧本文件被基础设施噪声淹没。
 *
 * 纪律见 holder-live.mjs 文件头（真机优先 / 事实断言 / 条件轮询 / 按 PID 收尾）。
 */
import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'

export const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..')
export const SKILL_SCRIPTS = path.join(REPO, '.agents/skills/verify-taiji/scripts')
export const HOLDER_BUNDLE = path.join(REPO, 'apps/electron/dist/pi-holder/index.cjs')
export const RUNTIME_ENTRY = path.join(REPO, 'packages/runtime/src/index.ts')
export const TSX_CLI = path.join(REPO, 'node_modules/tsx/dist/cli.mjs')
export const BUILTIN_PLUGINS_DIR = path.join(REPO, 'resources/plugins')
export const DEV_DATA_PARENT = path.join(os.homedir(), '.taiji-dev')
export const SKILL_DATA_ROOT = path.join(os.homedir(), '.agents/skill-data/verify-taiji')

/** 后台 bash 探针命令的唯一定位标记（只出现在本探针注入的命令串里）。 */
export const BG_TASK_MARKER = 'holder-live-bg-marker'
/** 后台任务寿命：长到跨越场景全部动作（被杀才算收尾）。 */
export const BG_TASK_SLEEP_SEC = 900

export const POLL_INTERVAL_MS = 100
export const EVENT_TIMEOUT_MS = 60_000
export const READY_TIMEOUT_MS = 180_000
export const RESTART_TIMEOUT_MS = 120_000
/** 让 pi 应答并让帧经 holder 缓冲被观测到的时间上限。 */
export const BUFFER_GROW_TIMEOUT_MS = 30_000

export class ProbeFailure extends Error {
  constructor(message, extra) {
    super(message)
    this.name = 'ProbeFailure'
    this.extra = extra
  }
}

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** 条件轮询（每轮重算判定）；到上限即失败——上限是等待上界，不是判死判据。 */
export async function until(predicate, { timeoutMs = EVENT_TIMEOUT_MS, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await predicate()
    if (value) return value
    if (Date.now() >= deadline) throw new ProbeFailure(`等待超限（${timeoutMs}ms）：${label}`, { label })
    await sleep(POLL_INTERVAL_MS)
  }
}

export function isAlive(pid) {
  if (!pid) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return e?.code === 'EPERM'
  }
}

/** ps 全量快照（每次现查——进程生死是事实而非推断）。 */
export function psSnapshot() {
  const out = execFileSync('ps', ['-eo', 'pid=,ppid=,command='], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })
  const rows = []
  for (const line of out.split('\n')) {
    const m = line.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/)
    if (m) rows.push({ pid: Number(m[1]), ppid: Number(m[2]), command: m[3] })
  }
  return rows
}

export function descendantsOf(rootPid, rows = psSnapshot()) {
  const byParent = new Map()
  for (const row of rows) {
    if (!byParent.has(row.ppid)) byParent.set(row.ppid, [])
    byParent.get(row.ppid).push(row)
  }
  const found = []
  const queue = [rootPid]
  const seen = new Set([rootPid])
  while (queue.length > 0) {
    for (const child of byParent.get(queue.shift()) ?? []) {
      if (seen.has(child.pid)) continue
      seen.add(child.pid)
      found.push(child)
      queue.push(child.pid)
    }
  }
  return found
}

/** 进程维度判据（命令行形态，不按进程名宽匹配——同机其它实例不串味）。 */
export const MATCHERS = {
  pi: (row) => row.command.includes('--mode rpc') && row.command.includes('--extension')
    && !row.command.includes('pi-holder/index.cjs'),
  holder: (row) => row.command.includes('pi-holder/index.cjs'),
  runtime: (row) => row.command.includes('runtime/src/index.ts') && row.command.includes('--port='),
  bgBash: (row) => row.command.includes(BG_TASK_MARKER),
}

/** 实例进程族（根 + 全部后代）的 PID 集合；根已死则族自然为空。 */
export function familyPids(roots, rows = psSnapshot()) {
  const family = new Set(roots.filter((pid) => pid && isAlive(pid)))
  for (const root of [...family]) for (const child of descendantsOf(root, rows)) family.add(child.pid)
  return family
}

/** 族内某维度的 PID 列表。 */
export function ownedPids(roots, dimension, rows = psSnapshot()) {
  const family = familyPids(roots, rows)
  return rows.filter((row) => family.has(row.pid) && MATCHERS[dimension](row)).map((row) => row.pid)
}

export function portListeners(port) {
  if (!port) return []
  try {
    const out = execFileSync('lsof', ['-ti', `:${port}`, '-sTCP:LISTEN'], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    })
    return out.split('\n').map((s) => s.trim()).filter(Boolean).map(Number)
  } catch {
    return []
  }
}

export function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return undefined }
}

export function readText(file) {
  try { return fs.readFileSync(file, 'utf8') } catch { return '' }
}

/** 某前缀的全部日志文件按名序拼接（跨轮转保序取证）。 */
export function logText(dir, prefix) {
  if (!fs.existsSync(dir)) return ''
  return fs.readdirSync(dir).filter((n) => n.startsWith(prefix)).sort()
    .map((n) => readText(path.join(dir, n))).join('\n')
}

export function dirBytes(dir) {
  if (!fs.existsSync(dir)) return 0
  return fs.readdirSync(dir).reduce((sum, n) => {
    try { return sum + fs.statSync(path.join(dir, n)).size } catch { return sum }
  }, 0)
}

export const importRepo = (relPath) => import(pathToFileURL(path.join(REPO, relPath)).href)
export const skillLib = (relPath) => import(pathToFileURL(path.join(SKILL_SCRIPTS, relPath)).href)

// ── holder 控制 socket（第二观测者） ─────────────────────────────────

/**
 * 直连 holder 控制 socket 发一帧读一帧。
 *
 * 只用于观测（hello 自报 state / instances / head / checkpoint）；一连接一请求，
 * 与 runtime 的连接生命周期无关（holder 接受任意多个 runtime 连接）。
 */
export function holderRequest(socketPath, frame, { timeoutMs = 10_000 } = {}) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath)
    socket.setEncoding('utf8')
    let buffer = ''
    let settled = false
    const finish = (error, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.destroy()
      if (error) reject(error)
      else resolve(value)
    }
    const timer = setTimeout(
      () => finish(new ProbeFailure(`holder 回帧超时（${timeoutMs}ms）`, { frame })), timeoutMs)
    socket.on('data', (chunk) => {
      buffer += chunk
      const nl = buffer.indexOf('\n')
      if (nl < 0) return
      try { finish(null, JSON.parse(buffer.slice(0, nl))) } catch (error) {
        finish(new ProbeFailure(`holder 回帧非 JSON: ${String(error)}`, { raw: buffer.slice(0, 300) }))
      }
    })
    socket.once('error', (error) => finish(new ProbeFailure(`holder socket 失败: ${error.message}`, { socketPath })))
    socket.once('connect', () => socket.write(`${JSON.stringify(frame)}\n`))
  })
}

export async function holderHello(socketPath) {
  const reply = await holderRequest(socketPath, { type: 'hello', runtimeId: `probe-${process.pid}` })
  if (reply.type !== 'hello-ok') throw new ProbeFailure(`holder hello 回帧异常: ${reply.type}`, { reply })
  return reply
}

/** attach 并保留连接作为新生命线（返回的 socket 不能关：关 = 新 main 退出）。 */
export function holderAttach(socketPath, { appVersion, piBinarySha256, mainPid = process.pid }) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath)
    socket.setEncoding('utf8')
    let buffer = ''
    let settled = false
    const finish = (error, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (error) { socket.destroy(); reject(error) } else resolve(value)
    }
    const timer = setTimeout(
      () => finish(new ProbeFailure('holder attach 回帧超时', { socketPath })), 10_000)
    socket.on('data', (chunk) => {
      buffer += chunk
      const nl = buffer.indexOf('\n')
      if (nl < 0) return
      try {
        const reply = JSON.parse(buffer.slice(0, nl))
        buffer = buffer.slice(nl + 1)
        finish(null, { socket, reply })
      } catch (error) {
        finish(new ProbeFailure(`holder attach 回帧非 JSON: ${String(error)}`, { raw: buffer.slice(0, 300) }))
      }
    })
    socket.once('error', (error) => finish(new ProbeFailure(`holder attach socket 失败: ${error.message}`, { socketPath })))
    socket.once('connect', () => socket.write(`${JSON.stringify({ type: 'attach', appVersion, piBinarySha256, mainPid })}\n`))
  })
}

/** 以非阻塞写端向 FIFO 发 ack（无读者 ENXIO 时跳过，与 production writeFerryAck 同语义）。 */
export function writeAckFifo(fifo, text = 'attached\n') {
  let fd
  try { fd = fs.openSync(fifo, fs.constants.O_WRONLY | fs.constants.O_NONBLOCK) } catch (error) {
    if (error?.code === 'ENXIO' || error?.code === 'ENOENT') return false
    throw error
  }
  try { fs.writeSync(fd, text); return true } finally { fs.closeSync(fd) }
}

export async function holderInstance(socketPath, sessionId) {
  const hello = await holderHello(socketPath)
  return { hello, instance: hello.instances.find((i) => i.sessionId === sessionId) }
}

/** 最新 holder 实例：崩溃场景只关心「holder 仍持有那个 pi」，不靠 sessionId
 * 关联（runtime 传给 holder 的 sessionId 与 taiji session id 不保证同一个键）。 */
export async function holderLatestInstance(socketPath) {
  const hello = await holderHello(socketPath)
  return { hello, instance: hello.instances[hello.instances.length - 1] }
}

/** 等指定 instanceId 的缓冲 head 超过基线。 */
export async function waitBufferGrowthByInstance(socketPath, instanceId, baselineHead,
  { timeoutMs = BUFFER_GROW_TIMEOUT_MS } = {}) {
  return until(async () => {
    const { instance } = await holderLatestInstance(socketPath).catch(() => ({ instance: undefined }))
    return instance && instance.instanceId === instanceId && instance.head > baselineHead ? instance : undefined
  }, { timeoutMs, label: `holder 实例 ${instanceId} head 超过 ${baselineHead}` })
}

/** 对指定实例发一帧 pi RPC get_state（与 runtime sendRaw 同通道）。 */
export async function nudgeInstance(socketPath, instanceId) {
  await holderRequest(socketPath, {
    type: 'stdin', instanceId, data: `${JSON.stringify({ type: 'prompt', message: '继续' })}\n`,
  })
}

/** 对已 detach 的实例发一帧：先 resume 建立本连接消费权，再 stdin，最后断开。
 * holder 的 stdin 只接受 attached consumer（单消费者守卫），不能拿一次性请求连接直发。 */
export async function nudgeDetachedInstance(socketPath, instanceId) {
  await new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath)
    socket.setEncoding('utf8')
    let buffer = ''
    let resumed = false
    let settled = false
    const finish = (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.destroy()
      error ? reject(error) : resolve()
    }
    const timer = setTimeout(() => finish(new ProbeFailure('nudge 超时', { instanceId })), 10_000)
    socket.on('data', (chunk) => {
      buffer += chunk
      let nl = buffer.indexOf('\n')
      while (nl >= 0) {
        const line = buffer.slice(0, nl)
        buffer = buffer.slice(nl + 1)
        try {
          const frame = JSON.parse(line)
          if (frame.type === 'error') { finish(new ProbeFailure(`nudge error: ${frame.code}`, { frame })); return }
        } catch { /* 半行 */ }
        nl = buffer.indexOf('\n')
      }
    })
    socket.once('error', (error) => finish(new ProbeFailure(`nudge socket 失败: ${error.message}`)))
    socket.once('connect', () => {
      socket.write(`${JSON.stringify({ type: 'resume', instanceId })}\n`)
      socket.write(`${JSON.stringify({ type: 'stdin', instanceId, data: `${JSON.stringify({ type: 'prompt', message: '继续' })}\n` })}\n`)
      setTimeout(() => finish(null), 300)
    })
  })
}

/** 等 holder 缓冲 head 超过基线（pi 新帧已进 holder 缓冲 → stdout 管道仍被持有）。 */
export async function waitBufferGrowth(socketPath, sessionId, baselineHead,
  { timeoutMs = BUFFER_GROW_TIMEOUT_MS } = {}) {
  return until(async () => {
    const { instance } = await holderInstance(socketPath, sessionId).catch(() => ({ instance: undefined }))
    return instance && instance.head > baselineHead ? instance : undefined
  }, { timeoutMs, label: `holder 缓冲 head 超过 ${baselineHead}` })
}

/**
 * 让 pi 再产出一帧：直连 holder 发 stdin（与 runtime 的 sendRaw 同一条通道，
 * 帧内容 = pi RPC 的 get_state 命令）。
 */
export async function nudgePiViaHolder({ socketPath }, sessionId) {
  const { instance } = await holderInstance(socketPath, sessionId)
  if (!instance) throw new ProbeFailure('holder 实例表里找不到该 session', { sessionId })
  await holderRequest(socketPath, {
    type: 'stdin', instanceId: instance.instanceId, data: `${JSON.stringify({ type: 'get_state' })}\n`,
  })
  return instance
}

/** holder 状态序列观测（pid 文件 mode 变化 → normal,ferry,normal）。 */
export function watchHolderModes(pidFile) {
  const sequence = []
  const sample = () => {
    const mode = readJson(pidFile)?.mode
    if (mode && sequence[sequence.length - 1] !== mode) sequence.push(mode)
  }
  sample()
  const timer = setInterval(sample, POLL_INTERVAL_MS)
  timer.unref?.()
  return { stop() { clearInterval(timer); sample(); return sequence } }
}

// ── holder bundle ────────────────────────────────────────────────────

/**
 * 确保生产 holder bundle 在场。
 *
 * dev 装配链（pnpm run dev:electron）不构建 dist/pi-holder（只有打包 build:pre 才构建），
 * supervisor.start 在缺失处 throw。探针就地跑生产的 vite.config.holder.ts，幂等。
 */
export function ensureHolderBundle() {
  if (fs.existsSync(HOLDER_BUNDLE)) return
  execFileSync('npx', ['vite', 'build', '--config', 'vite.config.holder.ts'], {
    cwd: path.join(REPO, 'apps/electron'), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  })
  if (!fs.existsSync(HOLDER_BUNDLE)) throw new ProbeFailure(`holder bundle 缺失且构建失败: ${HOLDER_BUNDLE}`)
}

// ── faux 剧本 ────────────────────────────────────────────────────────

/**
 * 后台任务剧本：跑一个以 marker 命名的脚本文件。
 *
 * 为什么不是 `sleep 900 # marker`：`#` 之后是 shell 注释，会被 shell 剥掉，ps 的 command
 * 列永远看不到 marker，进程族归属判定随即失灵（实测踩坑）。改跑脚本文件后，ps 里留下的是
 * `sh <dataDir>/holder-live-bg-marker.sh` —— marker 在路径段里，判定稳定且不依赖 shell 语义。
 */
export function bgBashResponses(dataDir) {
  const script = path.join(dataDir, `${BG_TASK_MARKER}.sh`)
  fs.mkdirSync(dataDir, { recursive: true })
  fs.writeFileSync(script, `sleep ${BG_TASK_SLEEP_SEC}\n`, { mode: 0o600 })
  return [
    {
      text: '起一个后台任务。',
      stopReason: 'toolUse',
      toolCalls: [{ name: 'bash', args: { command: `sh ${script}`, background: true } }],
    },
    { text: '后台任务已启动，本轮结束。', stopReason: 'stop' },
  ]
}

/** 多轮文本剧本（提供后续 pi 产帧的机会）。 */
export function multiTurnResponses() {
  return [
    { text: '第一轮回复。', stopReason: 'stop' },
    { text: '第二轮回复。', stopReason: 'stop' },
    { text: '第三轮回复。', stopReason: 'stop' },
    { text: '第四轮回复。', stopReason: 'stop' },
  ]
}

const responseFiles = []
export function writeResponsesFile(responses) {
  const file = path.join(os.tmpdir(), `holder-live-${process.pid}-${responseFiles.length}.json`)
  fs.writeFileSync(file, JSON.stringify(responses))
  responseFiles.push(file)
  return file
}
export function cleanResponsesFiles() {
  for (const file of responseFiles.splice(0)) {
    try { fs.rmSync(file, { force: true }) } catch { /* 忽略 */ }
  }
}

export function runTsx(code, { timeout = 120_000 } = {}) {
  return execFileSync(process.execPath, ['--import', 'tsx', '-e', code], {
    cwd: REPO, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout,
  }).trim()
}

// ── A 段：真机 Electron 实例 ─────────────────────────────────────────

/**
 * 起一个 holder 已启用的真 dev 实例（faux 通道），完成 doctor 五项 + 就绪三判据。
 *
 * TAIJI_PI_HOLDER_SOCKET 是生产开关（dev 需显式打开；prod 打包态恒启用）。
 */
export async function launchInstance(evidence, { scenario, responses, dataDir: fixedDataDir, extraEnv = {} }) {
  const lib = await skillLib('lib/instance.mjs')
  ensureHolderBundle()
  const runId = evidence.runId
  const dataDir = fixedDataDir ?? path.join(DEV_DATA_PARENT, `verify-holder-${scenario}-${runId}`)
  fs.rmSync(dataDir, { recursive: true, force: true })
  const instance = lib.createInstance({
    repo: REPO,
    name: `holderlive-${scenario}-${runId}`.slice(0, 40),
    dataDir,
    faux: { responses: typeof responses === 'function' ? responses(dataDir) : responses, force: true },
    background: true,
    env: { TAIJI_PI_HOLDER_SOCKET: 'enabled', ...extraEnv },
  })
  await instance.launch()
  const ready = await instance.waitReady({ timeoutMs: READY_TIMEOUT_MS })
  const doctor = await instance.doctor()
  evidence.assert('doctor-green', doctor.ok, {
    actual: doctor.ok ? 'GREEN' : JSON.stringify(doctor.checks.filter((c) => c.status !== 'PASS')),
  })
  if (!doctor.ok) {
    evidence.attach('doctor-failure', doctor.raw)
    throw new ProbeFailure('doctor 体检非 GREEN（先归因环境，禁止无归因重试）', { checks: doctor.checks })
  }
  evidence.step({
    step: 'launch',
    command: 'TAIJI_DEV_BACKGROUND=1 node apps/electron/scripts/dev-instance.mjs --data-dir <dir> --name <name>',
    stats: {
      mainPid: instance.info().pid, vitePort: instance.info().vitePort, cdpPort: instance.info().cdpPort,
      runtimePort: ready.runtimePort, extensions: ready.extensions,
    },
  })
  const pidFile = path.join(dataDir, 'run/pi-holder.json')
  const snapshot = readJson(pidFile)
  evidence.assert('holder-enabled', Boolean(snapshot?.holderPid), {
    actual: `holderPid=${snapshot?.holderPid ?? 'missing'} mode=${snapshot?.mode ?? '-'}`,
  })
  if (!snapshot?.holderPid) {
    evidence.attach('holder-missing', { pidFile, logTail: instance.logTail(120) })
    throw new ProbeFailure('实例未派生 holder（TAIJI_PI_HOLDER_SOCKET 未生效或 holder bundle 缺失）', { pidFile })
  }
  return {
    instance,
    info: instance.info(),
    dataDir,
    pidFile,
    socketPath: path.join(dataDir, 'run/pi-holder.sock'),
    updateResultPath: path.join(dataDir, 'update/update-result.json'),
    ackFifo: path.join(dataDir, 'update/pi-holder-ferry.fifo'),
    holderPid: snapshot.holderPid,
    mainPid: snapshot.mainPid,
    runtimePid: (readJson(path.join(dataDir, 'runtime-instance.json')) ?? {}).pid,
  }
}

/**
 * 建 session + subscribe + 发一条 prompt + 等 turn 结束。
 *
 * subscribe 必须先于发送：turn 事件只广播给已订阅的连接（verify-taiji session 纪律）。
 */
export async function sessionWithTurn(evidence, instance, prompt, { timeoutMs = 180_000 } = {}) {
  const proto = await instance.protocol()
  const created = await proto.call('session.create', { cwd: REPO }, { timeoutMs: 180_000 })
  const sessionId = created.session?.id
  if (!sessionId) throw new ProbeFailure('session.create 未返回 session.id', { created })
  await proto.subscribe(sessionId)
  const since = proto.events.length
  const sent = await proto.send(sessionId, prompt)
  const end = await proto.waitTurnEnd(sessionId, { since, timeoutMs })
  evidence.step({
    step: 'session-turn',
    command: 'protocol: session.create → session.subscribe → delivery.submit → waitTurnEnd',
    stats: { sessionId, clientUuid: sent.clientUuid, endType: end.type, ok: end.ok },
  })
  evidence.assert('turn-ended', end.ok, { actual: `${end.type} ok=${end.ok}` })
  if (!end.ok) throw new ProbeFailure(`首轮未正常结束（${end.type}）`, { payload: end.payload })
  return { proto, sessionId }
}

const rootsOf = (bundle) => [bundle.mainPid, bundle.holderPid, bundle.runtimePid]
export const pidsOf = (bundle, dimension) => ownedPids(rootsOf(bundle), dimension)
export const bgOf = (bundle) => ownedPids(rootsOf(bundle), 'bgBash')

/** ack FIFO 观测（非阻塞读端；无写者时 ENXIO 跳过，下一轮重试）。 */
export function watchAckFifo(fifo) {
  const state = { received: null }
  let fd
  try { fd = fs.openSync(fifo, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK) } catch { return { get received() { return null }, stop() { return null } } }
  const timer = setInterval(() => {
    if (state.received) return
    try {
      const buf = Buffer.alloc(4096)
      const n = fs.readSync(fd, buf, 0, buf.length, null)
      if (n > 0) state.received = buf.subarray(0, n).toString('utf8').trim()
    } catch { /* 无数据 */ }
  }, POLL_INTERVAL_MS)
  timer.unref?.()
  return { get received() { return state.received }, stop() {
    clearInterval(timer); try { fs.closeSync(fd) } catch { /* 已关 */ }; return state.received
  } }
}

/**
 * 帧序审计（基于 holder 的 pi stdout tee）。
 *
 * tee 是 append 单写者：重复消费会在同一 offset 出现同一 envelope；乱序会让
 * message_start/message_end 配对倒挂。
 */
export function auditFrames(text) {
  const rows = text.split('\n').filter((l) => l.trim().startsWith('{'))
  const parsed = parseTeeRows(rows)
  const orderViolations = countOrderViolations(parsed)
  const duplicateEnvelopes = countDuplicateEnvelopes(parsed.map((row) => JSON.stringify(row)))
  return { rows: rows.length, orderViolations, duplicateEnvelopes, parsed: parsed.length }
}

// 半行（写入中）容忍：解析失败的行静默丢弃（tee append 单写者，半行只出现在尾部写入窗口）。
function parseTeeRows(rows) {
  const parsed = []
  for (const line of rows) {
    try { parsed.push(JSON.parse(line)) } catch { /* 半行（写入中）*/ }
  }
  return parsed
}

// message_start / message_end 配对审计：end 无对应 open = 乱序。
function countOrderViolations(parsed) {
  let orderViolations = 0
  let openStart = null
  for (const row of parsed) {
    if (row?.type === 'message_start' && row?.message?.role === 'assistant') openStart = row?.message?.timestamp ?? 'open'
    if (row?.type === 'message_end' && row?.message?.role === 'assistant') {
      if (openStart === null) orderViolations += 1
      openStart = null
    }
  }
  return orderViolations
}

// 重复消费审计：同一 envelope（规范化 JSON）第二次出现 = 重复投递。
function countDuplicateEnvelopes(envelopes) {
  const firstSeen = new Map()
  let duplicateEnvelopes = 0
  for (const [index, envelope] of envelopes.entries()) {
    if (!firstSeen.has(envelope)) firstSeen.set(envelope, index)
    else duplicateEnvelopes += 1
  }
  return duplicateEnvelopes
}

// ── B 段：探针自持组合根（upgrade-compatible） ──────────────────────

/** 探针作为 main 持有一个 holder + N 个 runtime 的组合根（全生产实现与真进程）。 */
export class ProbeMain {
  constructor({ evidence, dataDir, appVersion, piBinarySha256 }) {
    this.evidence = evidence
    this.dataDir = dataDir
    this.appVersion = appVersion
    this.piBinarySha256 = piBinarySha256
    this.socketPath = path.join(dataDir, 'run/pi-holder.sock')
    this.pidFile = path.join(dataDir, 'run/pi-holder.json')
    this.ackFifo = path.join(dataDir, 'update/pi-holder-ferry.fifo')
    this.updateResultPath = path.join(dataDir, 'update/update-result.json')
    this.holder = null
    this.runtimes = []
  }

  /** 派生 holder（生产 bundle，与 main 的 HolderSupervisor.start 同参数形态）。 */
  async startHolder() {
    for (const dir of ['run', 'logs', 'update']) fs.mkdirSync(path.join(this.dataDir, dir), { recursive: true })
    this.holder = spawn(process.execPath, [
      HOLDER_BUNDLE, '--socket', this.socketPath, '--pid-file', this.pidFile, '--data-dir', this.dataDir,
    ], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: undefined,
        TAIJI_APP_VERSION: this.appVersion,
        TAIJI_PI_BINARY_SHA256: this.piBinarySha256,
        TAIJI_MAIN_PID: String(process.pid),
        TAIJI_AGENT_DATA_DIR: this.dataDir,
      },
    })
    const sink = fs.createWriteStream(path.join(this.dataDir, 'logs/pi-holder-stderr.log'), { flags: 'a' })
    this.holder.stderr.on('data', (chunk) => sink.write(chunk))
    this.holder.once('exit', (code, signal) => {
      this.evidence.attach('holder-exit', { code, signal, at: new Date().toISOString() })
    })
    await until(() => {
      const snap = readJson(this.pidFile)
      return snap && snap.holderPid === this.holder.pid ? snap : undefined
    }, { label: 'holder 就绪（pid 文件登记本进程）' })
    return this.holder.pid
  }

  /** 起一个 runtime（生产源码 + holder 模式）。 */
  async startRuntime(port, runtimeId) {
    const token = readText(path.join(this.dataDir, 'runtime-token')).trim() || `probe-token-${process.pid}`
    fs.writeFileSync(path.join(this.dataDir, 'runtime-token'), token, { mode: 0o600 })
    const child = spawn(process.execPath, [
      TSX_CLI, RUNTIME_ENTRY, `--port=${port}`, `--builtin-plugins-dir=${BUILTIN_PLUGINS_DIR}`,
    ], {
      cwd: REPO,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        ...process.env,
        TAIJI_AGENT_DATA_DIR: this.dataDir,
        TAIJI_PI_HOLDER_SOCKET: this.socketPath,
        TAIJI_RUNTIME_TOKEN: token,
        TAIJI_RUNTIME_ID: runtimeId,
        TAIJI_FAUX_SCRIPT: path.join(this.dataDir, 'agent/faux-responses.json'),
        TAIJI_EXTENSION_PATHS: path.join(REPO, 'e2e/fixtures/faux-provider-ext'),
      },
    })
    const log = fs.createWriteStream(path.join(this.dataDir, `logs/runtime-${runtimeId}.log`), { flags: 'a' })
    child.stdout.on('data', (chunk) => log.write(chunk))
    child.stderr.on('data', (chunk) => log.write(chunk))
    const entry = { child, port, runtimeId }
    this.runtimes.push(entry)
    await until(() => portListeners(port).length > 0 ? true : undefined,
      { timeoutMs: READY_TIMEOUT_MS, label: `runtime ${runtimeId} 监听 :${port}` })
    return entry
  }

  /** 生产 enter-ferry 动作：向 holder stdin 写一帧（HolderSupervisor.enterFerry 同形）。 */
  enterFerry(expected) {
    const frame = { type: 'enter-ferry', appVersion: this.appVersion, expected, ackFifo: this.ackFifo }
    this.holder.stdin.write(`${JSON.stringify(frame)}\n`)
    return frame
  }

  /** 生产 stop() 语义：预记后代 → SIGTERM → 立即 SIGKILL 整树（pi 不在 runtime 树内）。 */
  async stopRuntime(entry) {
    const tree = [entry.child.pid, ...descendantsOf(entry.child.pid).map((r) => r.pid)]
    for (const pid of tree) { try { process.kill(pid, 'SIGTERM') } catch { /* 已死 */ } }
    for (const pid of tree) { try { process.kill(pid, 'SIGKILL') } catch { /* 已死 */ } }
    await until(() => !isAlive(entry.child.pid), { label: 'runtime 死亡' })
    return tree
  }

  /** 收尾：按 PID kill 自己派生的一切（禁宽泛 pkill）。 */
  dispose() {
    for (const entry of this.runtimes) {
      for (const pid of [entry.child.pid, ...descendantsOf(entry.child.pid).map((r) => r.pid)]) {
        try { process.kill(pid, 'SIGKILL') } catch { /* 已死 */ }
      }
    }
    this.runtimes = []
    if (this.holder) { try { process.kill(this.holder.pid, 'SIGKILL') } catch { /* 已死 */ } }
  }
}

/** 为探针自持 runtime 选空闲端口（从上界起避让实例端口段）。 */
export async function pickRuntimePort(from) {
  for (let port = from; port < from + 200; port += 1) {
    if (portListeners(port).length === 0) return port
  }
  throw new ProbeFailure(`找不到空闲端口（从 ${from} 起）`, { from })
}
