/**
 * VG1 / VG2（acceptance.md case 表）：真实 disposeHolderAtStartup（esbuild 打包生产
 * startup-disposition.ts）的版本门两向。
 *
 * reject（VG1）三轮拒绝：
 *   A 桩 hello-ok 缺 holderAppVersion（旧 holder 形态，unix socket 桩 server）；
 *   B 真实 holder 以低于地板的 TAIJI_APP_VERSION 启动（0.0.1）；
 *   C 真实 holder 以非版本串启动（garbage-version）。
 *   三轮均不 attach、notifyRejected 收到 holder-version-unsupported、killStaleHolder →
 *   stale-killed、ack 标志不写；B/C 轮真实 holder 被 SIGKILL（killStaleHolder 内等
 *   socket close——SIGKILL 后 socket 关闭即死亡事实，无时间等待）。
 *   A 轮注入面：processIdentity 恒回含 pi-holder/index.cjs 的命令串（过身份门，桩形态
 *   自洽）、kill = destroy 桩连接（killStaleHolder 的 await closed 由此收口，不真杀）。
 * adopt（VG2）两轮解除：
 *   真实 holder 以等于 / 高于地板的 TAIJI_APP_VERSION 启动并置于渡口态（stdin
 *   enter-ferry + update-result 完成凭据 + holder 自写 pid 文件）→ attach-ok、
 *   onAttached 调用、ack 标志写入、holder 存活；收尾 destroy 生命线 → holder 走
 *   beginShutdown 正常退出（exit code 0）。
 *
 * env 卫生：数据目录为探针自建 tmp（selfCleanEnv），不触碰真实 ~/.taiji。
 */
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { cleanup, isAlive, selfCleanEnv, until } from './lib/probe-env.mjs'
import { buildHolderBundle, electronBinary, packModule } from './lib/probe-build.mjs'
import { spawnHolder, waitHolderReady } from './lib/probe-holder.mjs'

const SHA = 'a'.repeat(64)
const MAIN_VERSION = '999.0.0-probe'
const BELOW_FLOOR_VERSION = '0.0.1'
const UNPARSEABLE_VERSION = 'garbage-version'
const ABOVE_FLOOR_VERSION = '999.0.0'
const STUB_PID = process.pid

async function loadProduction(workDir) {
  const mainDir = join(import.meta.dirname, '..', '..')
  const dispositionMod = await import(await packModule(join(mainDir, 'startup-disposition.ts'), { outfile: join(workDir, 'startup-disposition.mjs') }))
  const versionMod = await import(await packModule(join(mainDir, 'adoptable-version.ts'), { outfile: join(workDir, 'adoptable-version.mjs') }))
  return {
    disposeHolderAtStartup: dispositionMod.disposeHolderAtStartup,
    MIN: versionMod.MIN_ADOPTABLE_HOLDER_VERSION,
  }
}

/** 探针版 holder 连接（与 supervisor.connectHolder 同面：hello / attach / close + socket 直露）。 */
function probeConnect(socketPath) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath)
    socket.once('error', reject)
    socket.once('connect', () => {
      socket.off('error', reject)
      let buffer = ''
      const pending = []
      socket.on('data', (chunk) => {
        buffer += chunk.toString('utf8')
        let nl = buffer.indexOf('\n')
        while (nl >= 0) {
          const line = buffer.slice(0, nl)
          buffer = buffer.slice(nl + 1)
          try { pending.shift()?.(JSON.parse(line)) } catch { /* 坏帧跳过 */ }
          nl = buffer.indexOf('\n')
        }
      })
      const request = (frame) => new Promise((res) => { pending.push(res); socket.write(`${JSON.stringify(frame)}\n`) })
      resolve({
        socket,
        hello: () => request({ type: 'hello', runtimeId: 'probe-version-gate' }),
        attach: (appVersion, piBinarySha256) => request({ type: 'attach', appVersion, piBinarySha256, mainPid: process.pid }),
        close: () => socket.destroy(),
      })
    })
  })
}

/** A 轮桩 holder：unix socket server，hello 回无 holderAppVersion 的 hello-ok（旧 holder 形态）。 */
function startStubHolder(stubSocketPath) {
  const connections = new Set()
  const server = net.createServer((socket) => {
    connections.add(socket)
    socket.on('close', () => connections.delete(socket))
    let buffer = ''
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8')
      let nl = buffer.indexOf('\n')
      while (nl >= 0) {
        const line = buffer.slice(0, nl)
        buffer = buffer.slice(nl + 1)
        try {
          const frame = JSON.parse(line)
          if (frame.type === 'hello') {
            socket.write(`${JSON.stringify({ type: 'hello-ok', holderPid: STUB_PID, state: 'ferry', instances: [] })}\n`)
          } else if (frame.type === 'attach') {
            socket.write(`${JSON.stringify({ type: 'attach-ok', instances: [] })}\n`)
          }
        } catch { /* 坏帧跳过 */ }
        nl = buffer.indexOf('\n')
      }
    })
  })
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(stubSocketPath, () => resolve({
      socketPath: stubSocketPath,
      /** kill 桩：destroy 全部连接 = killStaleHolder 的 await closed 收口事件。 */
      kill: () => { for (const socket of connections) socket.destroy() },
      close: () => new Promise((res) => { server.close(() => res()) }),
    }))
  })
}

/** 渡口态注入：stdin enter-ferry 控制行 + update-result 完成凭据（attach 身份材料）。 */
function injectFerryState(child, dataDir) {
  const frame = { type: 'enter-ferry', appVersion: MAIN_VERSION, expected: { toAppVersion: MAIN_VERSION, piBinarySha256: SHA } }
  child.stdin.write(`${JSON.stringify(frame)}\n`)
  const updateResultPath = join(dataDir, 'update-result.json')
  writeFileSync(updateResultPath, JSON.stringify({ status: 'done', version: MAIN_VERSION }), { mode: 0o600 })
  return updateResultPath
}

async function runReject({ disposeHolderAtStartup }) {
  // selfCleanEnv 副作用即目的（净化 env + tmp 数据目录注册）；目录路径本函数无需持有。
  selfCleanEnv('holder-vgate-reject-')
  // spawnHolder 优先采宿主 TAIJI_APP_VERSION——本探针的轮次变量就是该值，宿主泄漏值必须剥除。
  delete process.env.TAIJI_APP_VERSION
  const bundle = buildHolderBundle()
  const electronBin = electronBinary()
  const rejections = []
  const ackPaths = []
  const spawnHolderRound = async (appVersion) => {
    const roundDir = mkdtempSync(join(tmpdir(), 'holder-vgate-round-'))
    const socketPath = join(roundDir, 'holder.sock')
    const pidFilePath = join(roundDir, 'holder.json')
    const ackFlagPath = join(roundDir, 'ferry-ack.flag')
    const child = spawnHolder({ bundle, socketPath, pidFilePath, dataDir: roundDir, electronBin, appVersion })
    await waitHolderReady(child, pidFilePath)
    injectFerryState(child, roundDir)
    return { child, roundDir, socketPath, pidFilePath, ackFlagPath }
  }

  // ── A 轮：桩 hello-ok 缺 holderAppVersion ──
  const stubDir = mkdtempSync(join(tmpdir(), 'holder-vgate-stub-'))
  const stubSocketPath = join(stubDir, 'stub.sock')
  const stub = await startStubHolder(stubSocketPath)
  const stubPidFile = join(stubDir, 'stub-holder.json')
  const stubAckFlag = join(stubDir, 'ferry-ack.flag')
  writeFileSync(stubPidFile, JSON.stringify({ holderPid: STUB_PID, socketPath: stubSocketPath, mode: 'ferry', instances: [] }), { mode: 0o600 })
  const stubDisposition = await disposeHolderAtStartup({
    pidFilePath: stubPidFile,
    socketPath: stub.socketPath,
    appVersion: MAIN_VERSION,
    piBinarySha256: SHA,
    updateResultPath: join(stubDir, 'update-result.json'),
    ackFlagPath: stubAckFlag,
    connect: (path) => probeConnect(path),
    processIdentity: () => '/probe/stub/pi-holder/index.cjs --socket x',
    kill: () => stub.kill(),
    onRejected: (reason) => rejections.push(`stub:${reason}`),
    notifyRejected: (reason) => rejections.push(`stub-notify:${reason}`),
  })
  await stub.close()
  ackPaths.push(stubAckFlag)
  if (stubDisposition !== 'stale-killed') throw new Error(`stub round disposition=${stubDisposition} expect stale-killed`)
  if (!rejections.includes('stub-notify:holder-version-unsupported')) throw new Error(`stub round rejections=${JSON.stringify(rejections)}`)
  console.log('missing-rejected=ok')

  // ── B / C 轮：真实 holder，低于地板 / 非版本串 ──
  const rounds = [
    { tag: 'below', appVersion: BELOW_FLOOR_VERSION },
    { tag: 'unparseable', appVersion: UNPARSEABLE_VERSION },
  ]
  const killed = []
  for (const round of rounds) {
    const { child, roundDir, socketPath, ackFlagPath } = await spawnHolderRound(round.appVersion)
    const holderPid = child.pid
    const before = await disposeHolderAtStartup({
      pidFilePath: join(roundDir, 'holder.json'),
      socketPath,
      appVersion: MAIN_VERSION,
      piBinarySha256: SHA,
      updateResultPath: join(roundDir, 'update-result.json'),
      ackFlagPath,
      connect: (path) => probeConnect(path),
      onRejected: (reason) => rejections.push(`${round.tag}:${reason}`),
      notifyRejected: (reason) => rejections.push(`${round.tag}-notify:${reason}`),
    })
    await until(() => !isAlive(holderPid), { timeoutMs: 15_000, label: `holder SIGKILLed (${round.tag}, killStaleHolder awaits socket close)` })
    killed.push(!isAlive(holderPid))
    ackPaths.push(ackFlagPath)
    if (before !== 'stale-killed') throw new Error(`${round.tag} round disposition=${before} expect stale-killed`)
    if (!rejections.includes(`${round.tag}-notify:holder-version-unsupported`)) throw new Error(`${round.tag} round rejections=${JSON.stringify(rejections)}`)
    if (round.tag === 'below') console.log('below-rejected=ok')
    else console.log('unparseable-rejected=ok')
    await cleanup(roundDir)
  }

  if (killed.length === rounds.length && killed.every(Boolean)) console.log('holder-killed=ok')
  else throw new Error(`holder-killed facts=${JSON.stringify(killed)}`)
  if (ackPaths.every((path) => !existsSync(path))) console.log('ack-not-written=ok')
  else throw new Error(`ack flags unexpectedly written: ${JSON.stringify(ackPaths.filter(existsSync))}`)

  await cleanup(stubDir)
  return 0
}

async function runAdopt({ disposeHolderAtStartup, MIN }) {
  selfCleanEnv('holder-vgate-adopt-')
  delete process.env.TAIJI_APP_VERSION
  const bundle = buildHolderBundle()
  const electronBin = electronBinary()
  const rounds = [
    { tag: 'equal', appVersion: MIN },
    { tag: 'above', appVersion: ABOVE_FLOOR_VERSION },
  ]
  const ackWritten = []
  for (const round of rounds) {
    const roundDir = mkdtempSync(join(tmpdir(), `holder-vgate-adopt-${round.tag}-`))
    const socketPath = join(roundDir, 'holder.sock')
    const pidFilePath = join(roundDir, 'holder.json')
    const ackFlagPath = join(roundDir, 'ferry-ack.flag')
    const child = spawnHolder({ bundle, socketPath, pidFilePath, dataDir: roundDir, electronBin, appVersion: round.appVersion })
    const holderPid = child.pid
    let attachedConnection
    let exitCode = null
    try {
      await waitHolderReady(child, pidFilePath)
      injectFerryState(child, roundDir)
      child.once('exit', (code) => { exitCode = code })
      const disposition = await disposeHolderAtStartup({
        pidFilePath,
        socketPath,
        appVersion: MAIN_VERSION,
        piBinarySha256: SHA,
        updateResultPath: join(roundDir, 'update-result.json'),
        ackFlagPath,
        connect: (path) => probeConnect(path),
        onAttached: (connection) => { attachedConnection = connection },
        notifyRejected: (reason) => { throw new Error(`${round.tag} round unexpectedly rejected: ${reason}`) },
      })
      if (disposition !== 'attached') throw new Error(`${round.tag} round disposition=${disposition} expect attached`)
      if (!attachedConnection) throw new Error(`${round.tag} round onAttached not invoked`)
      if (!isAlive(holderPid)) throw new Error(`${round.tag} round holder died after attach`)
      if (!existsSync(ackFlagPath)) throw new Error(`${round.tag} round ack flag not written`)
      ackWritten.push(existsSync(ackFlagPath))
      // 收尾：destroy 生命线 → holder connectionClosed → beginShutdown 正常退出链。
      attachedConnection.close()
      await until(() => exitCode !== null, { timeoutMs: 20_000, label: `holder exit after lifeline destroy (${round.tag})` })
      if (exitCode !== 0) throw new Error(`${round.tag} round holder exit code=${exitCode} expect 0 (beginShutdown)`)
      if (round.tag === 'equal') console.log('adopted-equal=ok')
      else console.log('adopted-above=ok')
    } finally {
      if (isAlive(holderPid)) {
        try { child.kill('SIGTERM') } catch { /* 已退出 */ }
      }
      await until(() => !isAlive(holderPid), { timeoutMs: 5_000, label: 'holder reaped on cleanup' }).catch(() => {})
      await cleanup(roundDir)
    }
  }
  if (ackWritten.length === rounds.length && ackWritten.every(Boolean)) console.log('ack-written=ok')
  else throw new Error(`ack-written facts=${JSON.stringify(ackWritten)}`)
  return 0
}

const mode = process.argv[2]
const workDir = mkdtempSync(join(tmpdir(), 'holder-vgate-runner-'))
try {
  const production = await loadProduction(workDir)
  const exit = mode === 'reject'
    ? await runReject(production)
    : mode === 'adopt'
      ? await runAdopt(production)
      : (() => { throw new Error('usage: holder-version-gate.probe.mjs reject|adopt') })()
  process.exit(exit)
} catch (error) {
  console.error(`PROBE-FAIL: ${error instanceof Error ? error.message : String(error)}`)
  process.exit(1)
} finally {
  await cleanup(workDir)
}
