/**
 * HL1 / HL2（acceptance.md case 表）：真实 HolderSupervisor（esbuild+shim 实例化生产
 * supervisor.ts）的统一 holder 死亡事件（E7/E8）与顺序契约。
 *
 * adopted（HL1）：
 *   轮 A：attach 渡口态真实 holder（stdin enter-ferry + update-result 完成凭据 + pid
 *   文件）→ SIGKILL holder → onHolderLost('adopted') 恰一次；接线为 main.ts 同形
 *   lambda（delete TAIJI_PI_HOLDER_SOCKET）→ 回调后该 env 为 undefined。
 *   轮 B（反向）：attach 后 supervisor.close()（main 自发 destroy 生命线，顺序契约
 *   disarm 先于 destroy）→ onHolderLost 零次、holder 随生命线关闭 exit code 0。
 * spawned（HL2）：
 *   轮 A：fresh 启动后 SIGKILL holder → onHolderLost('spawned') 恰一次。
 *   轮 B（反向）：fresh 启动后 close()（stdin.end → EOF → 自退）→ onHolderLost 零次。
 *   轮 C：bundle 损坏 → holder 就绪前退出 → attachIfNeeded reject、onHolderLost 零次
 *   （就绪前退出走 waitForHolderReady reject 路径，死亡监听尚未挂）。
 *
 * env 卫生：数据目录为探针自建 tmp（selfCleanEnv），不触碰真实 ~/.taiji。
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { cleanup, isAlive, selfCleanEnv, until } from './lib/probe-env.mjs'
import { buildHolderBundle, electronBinary, packModule, HOLDER_BUNDLE } from './lib/probe-build.mjs'
import { spawnHolder, waitHolderReady } from './lib/probe-holder.mjs'

const MAIN_VERSION = '999.0.0-probe'
const SHA = 'a'.repeat(64)

async function loadSupervisor(workDir) {
  const mainDir = join(import.meta.dirname, '..', '..', '..')
  const supervisorMod = await import(await packModule(join(mainDir, 'holder/supervisor.ts'), { outfile: join(workDir, 'supervisor.mjs') }))
  const versionMod = await import(await packModule(join(mainDir, 'holder/adoptable-version.ts'), { outfile: join(workDir, 'adoptable-version.mjs') }))
  return { HolderSupervisor: supervisorMod.HolderSupervisor, MIN: versionMod.MIN_ADOPTABLE_HOLDER_VERSION }
}

function stageResources(workDir) {
  const resourcesPath = join(workDir, 'res')
  const unpackedDist = join(resourcesPath, 'app.asar.unpacked', 'dist')
  mkdirSync(unpackedDist, { recursive: true })
  symlinkSync(dirname(HOLDER_BUNDLE), join(unpackedDist, 'pi-holder'), 'dir')
  return resourcesPath
}

/** 渡口态注入：stdin enter-ferry 控制行 + update-result 完成凭据（attach 身份材料）。 */
function injectFerryState(child, dir) {
  const frame = { type: 'enter-ferry', appVersion: MAIN_VERSION, expected: { toAppVersion: MAIN_VERSION, piBinarySha256: SHA } }
  child.stdin.write(`${JSON.stringify(frame)}\n`)
  // supervisor 自推导 updateResultPath = <dataDir>/update/update-result.json（update/constants.ts），
  // 路径必须同源——写到别的位置 = 完成凭据读不到 → attach 走 no-update-credential 拒绝链。
  const updateDir = join(dir, 'update')
  mkdirSync(updateDir, { recursive: true })
  writeFileSync(join(updateDir, 'update-result.json'), JSON.stringify({ status: 'done', version: MAIN_VERSION }), { mode: 0o600 })
}

function makeSupervisor({ HolderSupervisor }, { dataDir, resourcesPath, bundleBroken = false }) {
  if (bundleBroken) {
    // bundle 存在但内容损坏：spawn 起 holder 后立即崩（就绪前退出形态，区别于 bundle 缺失的同步 throw）。
    const brokenDir = join(resourcesPath, 'app.asar.unpacked', 'dist', 'pi-holder')
    rmSync(join(brokenDir, 'index.cjs'), { force: true })
    writeFileSync(join(brokenDir, 'index.cjs'), 'process.exit(1) // broken bundle for probe')
  }
  process.env.TAIJI_PI_HOLDER_SOCKET = '<probe-holdersocket-should-be-removed>'
  let lostCount = 0
  const supervisor = new HolderSupervisor({
    dataDir,
    packaged: true,
    execPath: electronBinary(),
    resourcesPath,
    // appVersion 与 injectFerryState 写的 update-result version / enter-ferry expected
    // 三者同源（MAIN_VERSION）：readUpdateCredential 要求 update-result version ===
    // main 自报版本；MAIN_VERSION（999.0.0-probe）高于地板，版本门放行。
    appVersion: MAIN_VERSION,
    piBinarySha256: SHA,
    onHolderLost: () => {
      // main.ts 同形 lambda（E9）：死亡后摘 env。
      lostCount += 1
      delete process.env.TAIJI_PI_HOLDER_SOCKET
    },
  })
  return { supervisor, lostCount: () => lostCount }
}

async function runAdopt({ HolderSupervisor, MIN }) {
  const bundle = buildHolderBundle()
  const electronBin = electronBinary()
  const dataDir = selfCleanEnv('holder-hl1-adopted-')
  delete process.env.TAIJI_APP_VERSION
  const workDir = mkdtempSync(join(tmpdir(), 'holder-hl1-work-'))
  try {
    // socket / pid 文件路径必须与 supervisor 自推导地址同源（getIpcEndpoint().addressFor
    // = <dataDir>/run/pi-holder.sock + run/pi-holder.json）：路径劈叉会让 attachIfNeeded
    // 读不到 pid 文件走 fresh 分支另 spawn 第二个 holder。
    const holderAddress = (roundDir) => {
      const runDir = join(roundDir, 'run')
      mkdirSync(runDir, { recursive: true })
      return { socketPath: join(runDir, 'pi-holder.sock'), pidFilePath: join(runDir, 'pi-holder.json') }
    }
    // ── 轮 A：SIGKILL → onHolderLost('adopted') 恰一次 + env 摘除 ──
    const roundA = mkdtempSync(join(tmpdir(), 'holder-hl1-a-'))
    const { socketPath: socketPathA, pidFilePath: pidFilePathA } = holderAddress(roundA)
    const childA = spawnHolder({ bundle, socketPath: socketPathA, pidFilePath: pidFilePathA, dataDir: roundA, electronBin })
    await waitHolderReady(childA, pidFilePathA)
    injectFerryState(childA, roundA)
    const a = makeSupervisor({ HolderSupervisor, MIN }, { dataDir: roundA, resourcesPath: stageResources(join(workDir, 'a')) })
    await a.supervisor.attachIfNeeded()
    if (a.lostCount() !== 0) throw new Error(`round A: onHolderLost fired before kill (${a.lostCount()})`)
    // 跨形态存活谓词（P7）：attach 接管形态 child 恒 null，存活事实 = adoptedConnection 在场——
    // main.ts env 守卫消费的谓词在 attach 形态必须为 true（否则渡口保活的 env 永不写入）。
    if (a.supervisor.isAlive !== true) throw new Error(`round A: isAlive=${a.supervisor.isAlive} after successful attach (adopted form must count as alive)`)
    const holderPidA = childA.pid
    process.kill(holderPidA, 'SIGKILL')
    await until(() => a.lostCount() === 1, { timeoutMs: 15_000, label: 'round A onHolderLost(adopted) exactly once' })
    await until(() => !isAlive(holderPidA), { timeoutMs: 10_000, label: 'round A holder reaped' })
    if (a.supervisor.isAlive !== false) throw new Error(`round A: isAlive=${a.supervisor.isAlive} after holder death (teardown must clear adopted ref)`)
    if (process.env.TAIJI_PI_HOLDER_SOCKET !== undefined) throw new Error('round A: TAIJI_PI_HOLDER_SOCKET not removed by onHolderLost wiring')
    if (a.lostCount() !== 1) throw new Error(`round A: lost count ${a.lostCount()} != 1`)
    console.log('lost-on-sigkill=1')
    console.log('env-removed=ok')
    await cleanup(roundA)

    // ── 轮 B（反向）：自发 close（destroy 生命线）→ 零次 + holder exit 0 ──
    const roundB = mkdtempSync(join(tmpdir(), 'holder-hl1-b-'))
    const { socketPath: socketPathB, pidFilePath: pidFilePathB } = holderAddress(roundB)
    const childB = spawnHolder({ bundle, socketPath: socketPathB, pidFilePath: pidFilePathB, dataDir: roundB, electronBin })
    await waitHolderReady(childB, pidFilePathB)
    injectFerryState(childB, roundB)
    let exitCodeB = 'pending'
    childB.once('exit', (code) => { exitCodeB = code })
    const b = makeSupervisor({ HolderSupervisor, MIN }, { dataDir: roundB, resourcesPath: stageResources(join(workDir, 'b')) })
    await b.supervisor.attachIfNeeded()
    if (b.lostCount() !== 0) throw new Error(`round B: onHolderLost fired before close (${b.lostCount()})`)
    await b.supervisor.close()
    await until(() => !isAlive(childB.pid), { timeoutMs: 15_000, label: 'round B holder exited after lifeline destroy' })
    if (b.lostCount() !== 0) throw new Error(`round B: main-initiated close misjudged as holder lost (${b.lostCount()})`)
    if (exitCodeB !== 0) throw new Error(`round B: holder exit code ${exitCodeB} != 0 (beginShutdown expected)`)
    console.log('no-lost-on-self-close=0')
    await cleanup(roundB)
    return 0
  } finally {
    await cleanup(workDir)
    await cleanup(dataDir)
  }
}

async function runSpawned({ HolderSupervisor, MIN }) {
  // bundle 构建是本函数的必要前置：产物供 stageResources symlink 与轮 A/B attach spawn 消费。
  buildHolderBundle()
  selfCleanEnv('holder-hl2-spawned-')
  delete process.env.TAIJI_APP_VERSION
  const workDir = mkdtempSync(join(tmpdir(), 'holder-hl2-work-'))
  try {
    // ── 轮 A：fresh → SIGKILL → onHolderLost('spawned') 恰一次 ──
    const roundA = mkdtempSync(join(tmpdir(), 'holder-hl2-a-'))
    const resourcesA = stageResources(join(workDir, 'a'))
    const a = makeSupervisor({ HolderSupervisor, MIN }, { dataDir: roundA, resourcesPath: resourcesA })
    await a.supervisor.attachIfNeeded()
    const holderPidA = JSON.parse(readFileSync(a.supervisor.pidFilePath, 'utf8')).holderPid
    process.kill(holderPidA, 'SIGKILL')
    await until(() => a.lostCount() === 1, { timeoutMs: 15_000, label: 'round A onHolderLost(spawned) exactly once' })
    await until(() => !isAlive(holderPidA), { timeoutMs: 10_000, label: 'round A holder reaped' })
    if (process.env.TAIJI_PI_HOLDER_SOCKET !== undefined) throw new Error('round A: TAIJI_PI_HOLDER_SOCKET not removed')
    console.log('lost-on-sigkill=1')
    await cleanup(roundA)

    // ── 轮 B（反向）：fresh → close()（stdin.end → EOF 自退）→ 零次 ──
    const roundB = mkdtempSync(join(tmpdir(), 'holder-hl2-b-'))
    const resourcesB = stageResources(join(workDir, 'b'))
    const b = makeSupervisor({ HolderSupervisor, MIN }, { dataDir: roundB, resourcesPath: resourcesB })
    await b.supervisor.attachIfNeeded()
    const holderPidB = JSON.parse(readFileSync(b.supervisor.pidFilePath, 'utf8')).holderPid
    await b.supervisor.close()
    await until(() => !isAlive(holderPidB), { timeoutMs: 15_000, label: 'round B holder self-exited after stdin EOF' })
    if (b.lostCount() !== 0) throw new Error(`round B: graceful close misjudged as holder lost (${b.lostCount()})`)
    console.log('no-lost-on-self-close=0')
    await cleanup(roundB)

    // ── 轮 C：bundle 损坏 → 就绪前退出 → attachIfNeeded reject、零次 ──
    const roundC = mkdtempSync(join(tmpdir(), 'holder-hl2-c-'))
    const resourcesC = stageResources(join(workDir, 'c'))
    const c = makeSupervisor({ HolderSupervisor, MIN }, { dataDir: roundC, resourcesPath: resourcesC, bundleBroken: true })
    let rejected = false
    try {
      await c.supervisor.attachIfNeeded()
    } catch {
      rejected = true
    }
    if (!rejected) throw new Error('round C: attachIfNeeded resolved despite broken bundle')
    if (c.lostCount() !== 0) throw new Error(`round C: pre-ready exit misjudged as holder lost (${c.lostCount()})`)
    console.log('pre-ready-exit-rejected=ok')
    await cleanup(roundC)
    return 0
  } finally {
    await cleanup(workDir)
  }
}

const mode = process.argv[2]
const workDir = mkdtempSync(join(tmpdir(), 'holder-hl-runner-'))
try {
  const supervisorFacet = await loadSupervisor(workDir)
  const exit = mode === 'adopted'
    ? await runAdopt(supervisorFacet)
    : mode === 'spawned'
      ? await runSpawned(supervisorFacet)
      : (() => { throw new Error('usage: holder-lost.probe.mjs adopted|spawned') })()
  process.exit(exit)
} catch (error) {
  console.error(`PROBE-FAIL: ${error instanceof Error ? error.message : String(error)}`)
  process.exit(1)
} finally {
  await cleanup(workDir)
}
