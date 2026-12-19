/**
 * SF1 / SF2（acceptance.md case 表）：真实 HolderSupervisor（esbuild+shim 实例化生产
 * supervisor.ts）fresh 启动链的 stderr 读者连续性。
 *
 * SF1（spawn）：fresh 启动 → lsof 证 holder fd 2 指向普通文件
 * <dataDir>/logs/pi-holder-stderr.log（非管道，TYPE=REG）→ 令 pi-sim 写 stderr →
 * 文件内容落地 → logs/ 下无按天 sink 文件（旧按天命名形态的退役阴性结论）。
 * SF2（rotate）：同一 dataDir 第二次 fresh 启动 → 上一代改名 pi-holder-stderr.1.log、
 * 新文件由新 holder 持有（lsof）；生产 cleanExpiredLogs（keepDays=0，now 前移 60s）扫
 * 同目录：固定名当前文件保留、伪造超龄 pi-x.log 被清。
 *
 * env 卫生：数据目录为探针自建 tmp（selfCleanEnv），不触碰真实 ~/.taiji。
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync, utimesSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { cleanup, isAlive, selfCleanEnv, until } from './lib/probe-env.mjs'
import { buildHolderBundle, electronBinary, packModule, HOLDER_BUNDLE } from './lib/probe-build.mjs'
import { HolderRpc, PI_SIM_PATH, waitHolderReady } from './lib/probe-holder.mjs'

const MARKER = 'PROBE-SF-STDERR-MARKER'

async function loadProduction(workDir) {
  // probes/ → __tests__ → holder → main（三层上级 = main 目录）
  const mainDir = join(import.meta.dirname, '..', '..', '..')
  const supervisorMod = await import(await packModule(join(mainDir, 'holder/supervisor.ts'), { outfile: join(workDir, 'supervisor.mjs') }))
  const retentionMod = await import(await packModule(join(mainDir, 'logs/log-retention.ts'), { outfile: join(workDir, 'log-retention.mjs') }))
  const versionMod = await import(await packModule(join(mainDir, 'holder/adoptable-version.ts'), { outfile: join(workDir, 'adoptable-version.mjs') }))
  return {
    HolderSupervisor: supervisorMod.HolderSupervisor,
    cleanExpiredLogs: retentionMod.cleanExpiredLogs,
    MIN: versionMod.MIN_ADOPTABLE_HOLDER_VERSION,
  }
}

/** 探针版 resources 结构：app.asar.unpacked/dist/pi-holder → 真实 vite bundle 目录 symlink。 */
function stageResources(workDir) {
  const resourcesPath = join(workDir, 'res')
  const unpackedDist = join(resourcesPath, 'app.asar.unpacked', 'dist')
  mkdirSync(unpackedDist, { recursive: true })
  symlinkSync(dirname(HOLDER_BUNDLE), join(unpackedDist, 'pi-holder'), 'dir')
  return resourcesPath
}

/** lsof 证 holder fd 2 指向普通文件：TYPE=REG 且 NAME = 目标路径（管道形态 TYPE=FIFO/PIPE 即红）。 */
function assertFd2IsFile(holderPid, expectedPath, label) {
  const out = execFileSync('lsof', ['-a', '-p', String(holderPid), '-d', '2'], { encoding: 'utf8' })
  // FD 列 = '2w'（openSync 'w' → O_WRONLY）；TYPE 列 = REG（文件）而非 FIFO/PIPE。
  if (!/\s2w\s/.test(out)) throw new Error(`${label}: holder fd 2 not open write-only (FD col)\n${out}`)
  if (!out.includes('REG')) throw new Error(`${label}: holder fd 2 TYPE not REG (pipe not eliminated?)\n${out}`)
  if (!out.includes(expectedPath)) throw new Error(`${label}: holder fd 2 NAME != ${expectedPath}\n${out}`)
}

function stderrDateSinkExists(logsDir) {
  return readdirSync(logsDir).some((name) => /^pi-holder-stderr-\d{4}-\d{2}-\d{2}\.log/.test(name))
}

async function runSpawn({ HolderSupervisor, MIN }) {
  const dataDir = selfCleanEnv('holder-sf1-spawn-')
  delete process.env.TAIJI_APP_VERSION
  const workDir = mkdtempSync(join(tmpdir(), 'holder-sf1-work-'))
  try {
    buildHolderBundle()
    const resourcesPath = stageResources(workDir)
    const supervisor = new HolderSupervisor({
      dataDir,
      packaged: true,
      execPath: electronBinary(),
      resourcesPath,
      appVersion: MIN,
      piBinarySha256: 'a'.repeat(64),
    })
    await supervisor.attachIfNeeded()
    const pidFile = JSON.parse(readFileSync(supervisor.pidFilePath, 'utf8'))
    const holderPid = pidFile.holderPid

    const logsDir = join(dataDir, 'logs')
    const stderrFile = join(logsDir, 'pi-holder-stderr.log')
    if (!existsSync(stderrFile)) throw new Error(`stderr log file not created at ${stderrFile}`)
    // 0600 属主隔离（api.md 存储节声明，P5/card-09/4）：内容可能含会话衍生文本。
    const mode = statSync(stderrFile).mode & 0o777
    if (mode !== 0o600) throw new Error(`stderr log file mode ${mode.toString(8)} != 600（声明 0600）`)
    assertFd2IsFile(holderPid, stderrFile, 'SF1')
    console.log('fd2-is-file=ok')

    // 令 pi-sim 写 stderr：holder 的转发写点（controller onStderr → process.stderr.write）
    // 直落 fd 2 指向的文件；stderr 帧回流 = 写入已发生的确定性信号。
    const rpc = await HolderRpc.connect(supervisor.socketPath)
    const spawned = await rpc.request(
      {
        type: 'spawn',
        sessionId: 'sess_probe_sf1_stderr_0001',
        cmd: electronBinary(),
        args: [PI_SIM_PATH],
        cwd: dataDir,
        env: { ELECTRON_RUN_AS_NODE: '1' },
        sessionLogPath: join(dataDir, 'ext-sessions', 'sess_probe_sf1_stderr_0001', 'logs', 'tee.log'),
      },
      (f) => f.type === 'spawned',
      { timeoutMs: 20_000, label: 'spawned ack' },
    )
    rpc.send({ type: 'stdin', instanceId: spawned.instanceId, data: `${JSON.stringify({ type: 'write-stderr', text: `${MARKER}\n` })}\n` })
    await rpc.nextFrame((f) => f.type === 'stderr' && f.instanceId === spawned.instanceId,
      { timeoutMs: 15_000, label: 'stderr frame' })
    const landed = readFileSync(stderrFile, 'utf8')
    if (!landed.includes(MARKER)) throw new Error(`stderr content not landed in file (len=${landed.length})`)
    console.log('stderr-file-landed=ok')

    if (stderrDateSinkExists(logsDir)) throw new Error(`retired date-sink files present: ${readdirSync(logsDir)}`)
    console.log('no-date-sink=ok')

    // 收尾：生命线 EOF → holder beginShutdown 自退链（pid 文件自删）。
    rpc.close()
    await supervisor.close()
    await until(() => !existsSync(supervisor.pidFilePath), { timeoutMs: 15_000, label: 'pid file removed after close' })
    await until(() => !isAlive(holderPid), { timeoutMs: 10_000, label: 'holder exited after close' })
    return 0
  } finally {
    await cleanup(workDir)
    await cleanup(dataDir)
  }
}

async function runRotate({ HolderSupervisor, cleanExpiredLogs, MIN }) {
  const dataDir = selfCleanEnv('holder-sf2-rotate-')
  delete process.env.TAIJI_APP_VERSION
  const workDir = mkdtempSync(join(tmpdir(), 'holder-sf2-work-'))
  try {
    buildHolderBundle()
    const resourcesPath = stageResources(workDir)
    const makeSupervisor = () => new HolderSupervisor({
      dataDir,
      packaged: true,
      execPath: electronBinary(),
      resourcesPath,
      appVersion: MIN,
      piBinarySha256: 'a'.repeat(64),
    })

    // 第一代 fresh：产生 pi-holder-stderr.log 并由 holder1 持有。
    const sup1 = makeSupervisor()
    await sup1.attachIfNeeded()
    const holder1Pid = JSON.parse(readFileSync(sup1.pidFilePath, 'utf8')).holderPid
    const stderrFile = join(dataDir, 'logs', 'pi-holder-stderr.log')
    if (!existsSync(stderrFile)) throw new Error('first generation stderr file missing')
    await sup1.close()
    await until(() => !isAlive(holder1Pid), { timeoutMs: 15_000, label: 'holder1 exited after close' })

    // 同一 dataDir 第二次 fresh：openHolderStderrFile 先改名上一代 → 新文件由 holder2 持有。
    const sup2 = makeSupervisor()
    await sup2.attachIfNeeded()
    const holder2Pid = JSON.parse(readFileSync(sup2.pidFilePath, 'utf8')).holderPid
    const previousGeneration = `${stderrFile}.1`
    if (!existsSync(previousGeneration)) throw new Error('previous generation .1 file missing after second fresh start')
    assertFd2IsFile(holder2Pid, stderrFile, 'SF2 second generation')
    console.log('previous-generation-rotated=ok')

    // 生产保留期清理（keepDays=0，now 前移 60s = 一切在扫描前落盘的文件均超龄）：
    // 固定名当前文件保留（writer 持有 fd，unlink 即孤儿写入）；伪造超龄 pi-x.log 被清。
    const bogus = join(dataDir, 'logs', 'pi-x.log')
    writeFileSync(bogus, 'stale\n')
    utimesSync(bogus, 1_000_000_000, 1_000_000_000)
    const result = cleanExpiredLogs(join(dataDir, 'logs'), 0, Date.now() + 60_000)
    if (!existsSync(stderrFile)) throw new Error('fixed-name stderr file was removed by retention (orphan-write trap)')
    if (existsSync(bogus)) throw new Error('stale pi-x.log not removed by retention')
    if (result.removed < 1) throw new Error(`retention removed=${result.removed}, expect >= 1 (bogus)`)
    console.log('retention-keeps-fixed-name=ok')

    await sup2.close()
    await until(() => !existsSync(sup2.pidFilePath), { timeoutMs: 15_000, label: 'pid file removed after close' })
    await until(() => !isAlive(holder2Pid), { timeoutMs: 10_000, label: 'holder2 exited after close' })
    return 0
  } finally {
    await cleanup(workDir)
    await cleanup(dataDir)
  }
}

const mode = process.argv[2]
const workDir = mkdtempSync(join(tmpdir(), 'holder-sf-runner-'))
try {
  const production = await loadProduction(workDir)
  const exit = mode === 'spawn'
    ? await runSpawn(production)
    : mode === 'rotate'
      ? await runRotate(production)
      : (() => { throw new Error('usage: holder-stderr-file.probe.mjs spawn|rotate') })()
  process.exit(exit)
} catch (error) {
  console.error(`PROBE-FAIL: ${error instanceof Error ? error.message : String(error)}`)
  process.exit(1)
} finally {
  await cleanup(workDir)
}
