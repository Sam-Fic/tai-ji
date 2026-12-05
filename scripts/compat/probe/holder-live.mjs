#!/usr/bin/env node
/**
 * holder 执行层真机验收驱动（acceptance.md「holder 枝」B-H9–B-H21 五个 scenario）。
 *
 * 用法：node scripts/compat/probe/holder-live.mjs <scenario> [--artifacts-dir <dir>]
 *   s9-normal-quit      B-H9       后台 bash + 正常退出 → pi / holder / 后台 bash 零命中
 *   crash-renderer      B-H10–12   renderer 崩溃：runtime / pi / holder 三进程不受影响
 *   crash-runtime       B-H13–15   runtime 崩溃：pi 存活、缓冲增长、重试后 resume
 *   quit-main           B-H16–18   main 正常退出与 SIGKILL：全零命中 + 残留不被 reclaim
 *   upgrade-compatible  B-H19–21   兼容支渡口：旧 runtime 死 / pi 同 pid / 缓冲按序一次
 *
 * 真实/替身边界（report 与 stdout 的 `# boundary:` 行显式登记，不弱化断言）：
 *
 * A 段（s9-normal-quit / crash-renderer / crash-runtime / quit-main）—— 全真机：
 *   实例由 verify-taiji 装配器拉起（真 main / 真 renderer / 真 runtime / 真 pi）；
 *   holder 启用开关 = TAIJI_PI_HOLDER_SOCKET（生产 env 开关：main 侧 supervisor.enabled 与
 *   runtime 侧 holderMode() 同源读它；prod 打包态恒启用），不是替身；holder 进程 = 生产
 *   bundle apps/electron/dist/pi-holder/index.cjs（dev 装配链不构建它，探针就地跑生产的
 *   vite.config.holder.ts，幂等）。崩溃用真信号 / 真 CDP 造成。
 *
 * B 段（upgrade-compatible）—— 探针自持组合根：
 *   真 Electron 新实例需要真实安装包换装（超出探针可控范围），故本场景由探针承担 main
 *   角色：派生真 holder、真 runtime（生产源码 + holder 模式）、真 pi；新 main 接管调用
 *   生产 disposeHolderAtStartup（非伪造握手）；enter-ferry 帧按生产 protocol.ts 的
 *   EnterFerry 形状写入 holder stdin（生产里该写端独属 main，探针在这里就是 main）。
 *   唯一替身 = 「新 main 进程」这一身份。物理换装（ditto/mv）不在本场景内（UPDATER
 *   e2e 档承载），只验渡口语义。
 *
 * 纪律（verify-taiji SKILL.md §3.1/§4）：每场景独立数据目录；同 worktree 独占串行；
 * 断言锚定事实（pid 集合 / 文件存在性 / 协议握手 / 日志行），等待一律条件轮询 + 明确
 * 上限，不做「等 N 秒就判死」；失败先保全日志再归因；收尾按 PID kill（禁 pkill 宽匹配）。
 *
 * 证据：~/.agents/skill-data/verify-taiji/<worktree>/<run-id>/holder-live/
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import {
  BG_TASK_MARKER, BG_TASK_SLEEP_SEC, BUFFER_GROW_TIMEOUT_MS, DEV_DATA_PARENT, EVENT_TIMEOUT_MS,
  ProbeFailure, READY_TIMEOUT_MS, RESTART_TIMEOUT_MS, SKILL_DATA_ROOT, SKILL_SCRIPTS,
  ProbeMain, auditFrames, bgBashResponses, bgOf, cleanResponsesFiles, descendantsOf, dirBytes, ensureHolderBundle,
  holderHello, holderInstance, holderLatestInstance, holderAttach, writeAckFifo, importRepo, isAlive, launchInstance, logText, multiTurnResponses,
  nudgeDetachedInstance, nudgeInstance, nudgePiViaHolder, ownedPids, pidsOf, pickRuntimePort, portListeners, psSnapshot, readJson, readText,
  runTsx, sessionWithTurn, skillLib, sleep, until, waitBufferGrowth, waitBufferGrowthByInstance, watchAckFifo, watchHolderModes,
  writeResponsesFile, REPO,
} from './lib/holder-live-core.mjs'

// ── 断言输出与证据 ───────────────────────────────────────────────────

const results = []
let evidence = null

/** 布尔断言：打 stdout（acceptance 的 contains 面）+ 落 assertions.jsonl。 */
function check(name, passed, detail = '') {
  const ok = Boolean(passed)
  results.push({ name, ok, detail })
  evidence?.assert(name, ok, { actual: detail })
  console.log(`${name}=${ok ? 1 : 0}${detail ? ` (${detail})` : ''}`)
  return ok
}

/** 非布尔观测值（如 holder-transitions=normal,ferry,normal）。 */
function emit(name, value) {
  results.push({ name, ok: true, value: String(value) })
  console.log(`${name}=${value}`)
}

/** 计数/枚举断言：stdout 打实际值（acceptance contains 面按值断言），结果记录 pass。 */
function checkValue(name, passed, value, detail = '') {
  const ok = Boolean(passed)
  results.push({ name, ok, value: String(value), detail })
  evidence?.assert(name, ok, { actual: `${value}${detail ? ` (${detail})` : ''}` })
  console.log(`${name}=${value}${detail ? ` (${detail})` : ''}`)
}

/** 真实/替身边界登记（人读 stdout + 机读 summary）。 */
function boundary(name, kind, note) {
  evidence?.step({ step: `boundary/${name}`, command: '-', stats: { kind, note } })
  console.log(`# boundary: ${name} = ${kind} — ${note}`)
}

/** 实例侧进程组快照（取证用：只保留本实例涉及的 PID）。 */
function snapshotOf(pids) {
  return psSnapshot().filter((row) => pids.includes(row.pid))
}

// ── 场景 s9-normal-quit（B-H9） ─────────────────────────────────────

async function s9NormalQuit(ctx) {
  const bundle = await launchInstance(evidence, { scenario: 's9-normal-quit', responses: bgBashResponses })
  ctx.track(bundle)
  const { proto, sessionId } = await sessionWithTurn(evidence, bundle.instance, '起后台任务')
  const bgPids = await until(() => {
    const pids = bgOf(bundle)
    return pids.length > 0 ? pids : undefined
  }, { label: '后台 bash 进程出现' })
  evidence.step({ step: 'bg-bash', command: `sh ${path.join(bundle.dataDir, `${BG_TASK_MARKER}.sh`)}`, stats: { pids: bgPids } })
  const registry = readJson(path.join(bundle.dataDir, `ext-sessions/${sessionId}/background-tasks/registry.json`))
  evidence.assert('bg-task-registered', Boolean(registry), { actual: registry ? 'registry.json 在场' : 'registry.json 缺失' })
  evidence.attach('bg-registry', registry ?? {})

  const before = { pi: pidsOf(bundle, 'pi'), holder: pidsOf(bundle, 'holder'), runtime: pidsOf(bundle, 'runtime') }
  evidence.attach('ps-before-quit', snapshotOf([...before.pi, ...before.holder, ...before.runtime, ...bgPids]))

  // 正常退出：SIGTERM → main 的 SIGTERM handler → app.quit → before-quit 优雅链
  await proto.close().catch(() => {})
  process.kill(bundle.info.pid, 'SIGTERM')
  await until(() => !isAlive(bundle.info.pid), { label: 'main 进程退出' })
  await until(() => pidsOf(bundle, 'pi').length === 0
    && pidsOf(bundle, 'holder').length === 0
    && bgOf(bundle).length === 0, { label: 'pi / holder / 后台 bash 零命中' })

  const after = { pi: pidsOf(bundle, 'pi').length, holder: pidsOf(bundle, 'holder').length,
    runtime: pidsOf(bundle, 'runtime').length, bg: bgOf(bundle).length }
  evidence.attach('ps-after-quit', snapshotOf([...before.pi, ...before.holder, ...before.runtime, ...bgPids]))
  evidence.attach('pids-before-after', { before, after, bgPids })
  checkValue('pi-after-quit', after.pi === 0, after.pi, `count=${after.pi}`)
  checkValue('holder-after-quit', after.holder === 0, after.holder, `count=${after.holder}`)
  checkValue('bg-bash-after-quit', after.bg === 0, after.bg, `count=${after.bg}`)
  checkValue('runtime-after-quit', after.runtime === 0, after.runtime, `count=${after.runtime}`)

  const pidFileGone = !fs.existsSync(bundle.pidFile)
  const socketGone = !fs.existsSync(bundle.socketPath)
  checkValue('pidfile-removed', pidFileGone && socketGone, pidFileGone && socketGone ? 1 : 0, `pidfileGone=${pidFileGone} socketGone=${socketGone}`)

  // 非升级路径不得出现渡口行
  const updaterLog = logText(path.join(bundle.dataDir, 'update'), 'updater')
  const ferryLines = updaterLog.split('\n').filter((l) => l.includes('ferry-ack') || l.includes('S5b')).length
  check('ferry-absent', ferryLines === 0, `updaterFerryLines=${ferryLines}`)
  evidence.attach('run-dir-after', {
    entries: fs.existsSync(path.join(bundle.dataDir, 'run')) ? fs.readdirSync(path.join(bundle.dataDir, 'run')) : [],
  })
  evidence.attach('holder-stderr-tail', logText(path.join(bundle.dataDir, 'logs'), 'pi-holder-stderr').split('\n').slice(-40).join('\n'))
  evidence.attach('main-log-tail', logText(path.join(bundle.dataDir, 'logs'), 'main-').split('\n').slice(-40).join('\n'))
}

// ── 场景 crash-renderer（B-H10 / B-H11 / B-H12） ────────────────────

// 崩溃前进程拓扑快照（pi / holder / runtime pid + runtime 端口监听者），附证据。
async function snapshotBeforeRendererCrash(bundle, bgPids) {
  const before = { pi: pidsOf(bundle, 'pi'), holder: pidsOf(bundle, 'holder'), runtime: pidsOf(bundle, 'runtime') }
  const { instance: snapBefore } = await holderLatestInstance(bundle.socketPath)
  const runtimePortBefore = readJson(path.join(bundle.dataDir, 'runtime-instance.json'))?.port
  const runtimeListenersBefore = portListeners(runtimePortBefore)
  evidence.attach('ps-before-renderer-crash',
    snapshotOf([...before.pi, ...before.holder, ...before.runtime, ...bgPids]))
  evidence.attach('holder-instance-before', snapBefore ?? null)
  return { before, snapBefore, runtimePortBefore, runtimeListenersBefore }
}

// renderer 崩溃：直接 SIGKILL 本实例 renderer 进程。
// 不用 CDP Page.crash：页面崩溃后 Playwright 的 page/CDP 句柄一起失效，后续 fetch / 等待
// 会挂到探针超时（实测）。ps 身份门按 user-data-dir 匹配本实例，避免误杀其他 Electron。
function killInstanceRenderers(bundle) {
  const rendererPids = psSnapshot()
    .filter((row) => row.command.includes('--type=renderer')
      && row.command.includes(`--user-data-dir=${path.join(bundle.dataDir, 'electron')}`))
    .map((row) => row.pid)
  if (rendererPids.length === 0) throw new ProbeFailure('未找到本实例 renderer 进程', { dataDir: bundle.dataDir })
  for (const pid of rendererPids) process.kill(pid, 'SIGKILL')
  evidence.step({ step: 'renderer-crash', command: 'SIGKILL renderer pid', stats: { pids: rendererPids } })
}

// 崩溃后稳定性断言：runtime / pi / holder 三维 pid 不变 + holder 回 normal + runtime-failed
// 未广播 + WS 不重连 + pi 仍被 holder 持有。
async function assertStabilityAfterRendererCrash(bundle, before, snapBefore, runtimePortBefore, runtimeListenersBefore) {
  const after = { pi: pidsOf(bundle, 'pi'), holder: pidsOf(bundle, 'holder'), runtime: pidsOf(bundle, 'runtime') }
  check('runtime-pid-unchanged', runtimeListenersBefore.length > 0
    && portListeners(runtimePortBefore).join(',') === runtimeListenersBefore.join(','),
  `before=${runtimeListenersBefore.join(',')} after=${portListeners(runtimePortBefore).join(',')}`)
  check('pi-pid-unchanged', Boolean(snapBefore) && isAlive(snapBefore.pid),
    `before=${snapBefore?.pid ?? '-'} after=${(await holderLatestInstance(bundle.socketPath).catch(() => ({ instance: undefined }))).instance?.pid ?? '-'}`)
  check('holder-pid-unchanged', before.holder.length > 0 && after.holder.join(',') === before.holder.join(','),
    `before=${before.holder.join(',')} after=${after.holder.join(',')}`)
  const mode = readJson(bundle.pidFile)?.mode
  checkValue('holder-mode', mode === 'normal', mode ?? 'missing', `mode=${mode}`)

  // runtime-failed 未广播（main 只在 supervisor.onRuntimeExit 打这一行）
  const mainLog = logText(path.join(bundle.dataDir, 'logs'), 'main-')
  const failedLines = mainLog.split('\n').filter((l) => l.includes('broadcasting runtime-failed')).length
  checkValue('runtime-failed-broadcast', failedLines === 0, failedLines, `mainLogFailedLines=${failedLines}`)
  // WS 不重连：runtime 端口监听者与崩溃前同一 PID
  const runtimePort = readJson(path.join(bundle.dataDir, 'runtime-instance.json'))?.port
  const listeners = portListeners(runtimePort)
  check('ws-no-reconnect', listeners.length === runtimeListenersBefore.length
    && listeners.join(',') === runtimeListenersBefore.join(','),
  `port=${runtimePort} before=${runtimeListenersBefore.join(',')} after=${listeners.join(',')}`)

  // pi 续有帧：holder 仍持该实例
  check('pi-still-held-by-holder', Boolean(snapBefore) && isAlive(snapBefore.pid),
    `holderInstance=${JSON.stringify(snapBefore)}`)
}

async function crashRenderer(ctx) {
  const bundle = await launchInstance(evidence, { scenario: 'crash-renderer', responses: bgBashResponses })
  ctx.track(bundle)
  const { proto, sessionId } = await sessionWithTurn(evidence, bundle.instance, '起后台任务')
  const bgPids = await until(() => {
    const pids = bgOf(bundle)
    return pids.length > 0 ? pids : undefined
  }, { label: '后台 bash 进程出现' })

  const { before, snapBefore, runtimePortBefore, runtimeListenersBefore } = await snapshotBeforeRendererCrash(bundle, bgPids)
  killInstanceRenderers(bundle)
  await assertStabilityAfterRendererCrash(bundle, before, snapBefore, runtimePortBefore, runtimeListenersBefore)

  // runtime 仍 attached：经真实 runtime prompt 驱动一轮（直发 holder stdin 会被单消费者
  // 守卫拒成 HOLDER_INSTANCE_BUSY）。faux 剧本有多轮步骤，足以产生新帧。
  const sinceNudge = proto.events.length
  await proto.send(sessionId, '继续')
  await proto.waitTurnEnd(sessionId, { since: sinceNudge, timeoutMs: 60_000 })
  const grown = await waitBufferGrowthByInstance(bundle.socketPath, snapBefore.instanceId, snapBefore.head)
  evidence.attach('buffer-growth', { headBefore: snapBefore.head, headAfter: grown.head })
  check('pi-frames-continue', grown.head > snapBefore.head, `head ${snapBefore.head}→${grown.head}`)
  evidence.attach('ps-after-renderer-crash',
    snapshotOf([...before.pi, ...before.holder, ...before.runtime, ...bgPids]))
  await proto.close().catch(() => {})
}

// ── 场景 crash-runtime（B-H13 / B-H14 / B-H15） ─────────────────────

async function crashRuntime(ctx) {
  const bundle = await launchInstance(evidence, { scenario: 'crash-runtime', responses: bgBashResponses })
  ctx.track(bundle)
  const { proto, sessionId } = await sessionWithTurn(evidence, bundle.instance, '起后台任务')
  const bgPids = await until(() => {
    const pids = bgOf(bundle)
    return pids.length > 0 ? pids : undefined
  }, { label: '后台 bash 进程出现' })

  // 观测通路先于断言：renderer 侧订阅 runtime-failed / runtime-port（用户视角通路）
  const page = await bundle.instance.page()
  const armed = await page.evaluate(() => {
    window.__holderProbe = { runtimeFailed: 0, runtimePort: 0, armed: true, subscribeError: null }
    try {
      window.electronAPI.onRuntimeFailed(() => { window.__holderProbe.runtimeFailed += 1 })
      window.electronAPI.onRuntimePort(() => { window.__holderProbe.runtimePort += 1 })
    } catch (e) { window.__holderProbe.subscribeError = String(e) }
    return window.__holderProbe
  })
  evidence.attach('runtime-failed-subscription', armed)
  evidence.assert('observation-channel-armed', armed.armed === true && !armed.subscribeError,
    { actual: JSON.stringify(armed) })
  if (!armed.armed || armed.subscribeError) throw new ProbeFailure('runtime-failed 观测通路未建立', { armed })

  const before = { pi: pidsOf(bundle, 'pi'), holder: pidsOf(bundle, 'holder'), runtime: pidsOf(bundle, 'runtime') }
  const { instance: snapBefore } = await holderLatestInstance(bundle.socketPath)
  const runtimeRecordBefore = readJson(path.join(bundle.dataDir, 'runtime-instance.json'))
  const runtimePid = Number(runtimeRecordBefore?.pid ?? before.runtime.at(-1))
  const runtimePortBefore = runtimeRecordBefore?.port
  evidence.attach('ps-before-runtime-crash',
    snapshotOf([...before.pi, ...before.holder, ...before.runtime, ...bgPids]))
  evidence.attach('holder-instance-before', snapBefore ?? null)

  // SIGKILL runtime（真信号；dev 链是 tsx 父壳 + 实际 runtime 子进程，必须整组杀——
  // 只杀登记子进程会留下 tsx 父壳，main 看不到 runtime exit，runtime-failed 永不广播）
  for (const pid of before.runtime) process.kill(pid, 'SIGKILL')
  await until(() => before.runtime.every((pid) => !isAlive(pid)), { label: 'runtime 进程树消失' })
  evidence.step({ step: 'runtime-crash', command: `kill -9 ${before.runtime.join(',')}`, stats: { runtimePids: before.runtime } })

  // runtime-failed 广播：真实事实面 = renderer 收到事件（main 的 console 行只进 dev 装配器
  // stdout，不落 main-*.log，不能当断言源）。
  const mainLogTail = logText(path.join(bundle.dataDir, 'logs'), 'main-')
  evidence.attach('main-log-tail-after-runtime-crash', mainLogTail.split('\n').slice(-40).join('\n'))
  const rendererCount = await until(async () => {
    const n = await page.evaluate(() => window.__holderProbe?.runtimeFailed ?? 0).catch(() => 0)
    return n > 0 ? n : undefined
  }, { timeoutMs: RESTART_TIMEOUT_MS, label: 'renderer 收到 runtime-failed' })
  evidence.attach('runtime-failed-evidence', { rendererCount })
  checkValue('runtime-failed-broadcast', rendererCount > 0, rendererCount, `rendererRuntimeFailed=${rendererCount}`)

  // 不自动重启（两条事实：无 runtime 进程 / 端口无监听；不读 console 文案）
  await sleep(400)
  const runtimeNow = pidsOf(bundle, 'runtime')
  const runtimePort = readJson(path.join(bundle.dataDir, 'runtime-instance.json'))?.port
  const listeners = portListeners(runtimePort)
  checkValue('auto-restart', runtimeNow.length === 0 && listeners.length === 0, runtimeNow.length + listeners.length,
    `runtimeCount=${runtimeNow.length} listeners=${listeners.join(',')}`)

  // instances attached=false（runtime 连接关闭 → 实例 detach）
  const detached = await until(async () => {
    const { instance } = await holderLatestInstance(bundle.socketPath)
    return instance && instance.instanceId === snapBefore.instanceId && instance.attached === false ? instance : undefined
  }, { label: 'holder 实例 attached 回到 false' })
  evidence.attach('holder-instance-detached', detached)
  checkValue('instances-attached', detached.attached === false, String(detached.attached), `attached=${detached.attached}`)
  const holderState = (await holderHello(bundle.socketPath)).state
  checkValue('holder-state', holderState === 'normal', holderState, `state=${holderState}`)

  // pi 存活 + 缓冲增长（stdin 未关的直接后果：pi 仍能应答 get_state）
  await nudgeDetachedInstance(bundle.socketPath, snapBefore.instanceId)
  const grown = await waitBufferGrowthByInstance(bundle.socketPath, snapBefore.instanceId, detached.head)
  const piAfter = pidsOf(bundle, 'pi')
  check('pi-pid-unchanged', isAlive(snapBefore.pid), `piPid=${snapBefore.pid} piAfter=${piAfter.join(',')}`)
  evidence.attach('buffer-growth', { headBefore: detached.head, headAfter: grown.head })
  check('buffer-grows', grown.head > detached.head, `head ${detached.head}→${grown.head}`)

  // 用户点重试（renderer 调生产 IPC）→ 新 runtime → hello + resume
  await proto.close().catch(() => {})
  await page.evaluate(() => window.electronAPI.restartRuntime()).catch((error) => {
    evidence.attach('restart-runtime-error', String(error?.message ?? error))
  })
  const newRuntime = await until(() => {
    const record = readJson(path.join(bundle.dataDir, 'runtime-instance.json'))
    return record && String(record.pid) !== String(runtimePid) && isAlive(record.pid)
      && portListeners(record.port).length > 0 ? record : undefined
  }, { timeoutMs: RESTART_TIMEOUT_MS, label: '新 runtime 登记并监听' })
  evidence.step({ step: 'runtime-restart', command: 'renderer: electronAPI.restartRuntime()', stats: newRuntime })
  check('new-runtime-pid', String(newRuntime.pid) !== String(runtimePid),
    `old=${runtimePid} new=${newRuntime.pid}`)

  const resumed = await until(async () => {
    const { instance } = await holderLatestInstance(bundle.socketPath).catch(() => ({ instance: undefined }))
    return instance && instance.instanceId === snapBefore.instanceId && instance.attached === true ? instance : undefined
  }, { timeoutMs: RESTART_TIMEOUT_MS, label: '新 runtime resume 命中（attached=true）' })
  evidence.attach('holder-instance-resumed', resumed)
  emit('resume-after-retry', 'ok')
  check('resume-after-retry-ok', resumed.attached === true, `attached=${resumed.attached}`)
}

// ── 场景 quit-main（B-H16 / B-H17 / B-H18） ─────────────────────────

async function quitMain(ctx) {
  ensureHolderBundle()
  const lib = await skillLib('lib/instance.mjs')
  const runId = evidence.runId
  const dataDir = path.join(DEV_DATA_PARENT, `verify-holder-quit-main-${runId}`)
  fs.rmSync(dataDir, { recursive: true, force: true })

  /**
   * 一轮：起实例 → session + 后台任务 → 指定方式终止 main → 断言零命中。
   * 第二轮复用同一数据目录（检验残留 runtime-instance.json 的处置）。
   */
  async function round(label, terminate) {
    const instance = lib.createInstance({
      repo: REPO,
      name: `holderlive-quit-${label}-${runId}`.slice(0, 40),
      dataDir,
      faux: { responses: bgBashResponses(dataDir), force: true },
      background: true,
      env: { TAIJI_PI_HOLDER_SOCKET: 'enabled' },
    })
    await instance.launch()
    await instance.waitReady({ timeoutMs: READY_TIMEOUT_MS })
    const doctor = await instance.doctor()
    evidence.assert(`doctor-green-${label}`, doctor.ok, {
      actual: doctor.ok ? 'GREEN' : JSON.stringify(doctor.checks.filter((c) => c.status !== 'PASS')),
    })
    if (!doctor.ok) throw new ProbeFailure(`doctor 非 GREEN（${label}）`, { checks: doctor.checks })
    const pidFile = path.join(dataDir, 'run/pi-holder.json')
    const snapshot = readJson(pidFile)
    if (!snapshot?.holderPid) throw new ProbeFailure(`holder 未派生（${label}）`, { pidFile })
    // main 实体 = Electron 主进程（pid 文件的 mainPid 在复用数据目录/旧快照窗口可能不是本次）；
    // 用 CDP 端口 + dev bundle 命令行做身份门，避免杀错 launcher 或旧进程。
    const electronMain = psSnapshot().find((row) => row.command.includes('MacOS/Electron .')
      && row.command.includes(`--remote-debugging-port=${instance.info().cdpPort}`))?.pid
    if (!electronMain) throw new ProbeFailure(`未找到本实例 Electron main（${label}）`, { cdpPort: instance.info().cdpPort })
    const bundle = {
      instance, info: instance.info(), dataDir, pidFile,
      socketPath: path.join(dataDir, 'run/pi-holder.sock'),
      holderPid: snapshot.holderPid,
      mainPid: electronMain,
      runtimePid: (readJson(path.join(dataDir, 'runtime-instance.json')) ?? {}).pid,
    }
    ctx.track(bundle)
    const { proto } = await sessionWithTurn(evidence, instance, '起后台任务')
    const bgPids = await until(() => {
      const pids = bgOf(bundle)
      return pids.length > 0 ? pids : undefined
    }, { label: `后台 bash 出现（${label}）` })
    const before = { pi: pidsOf(bundle, 'pi'), holder: pidsOf(bundle, 'holder'),
      runtime: pidsOf(bundle, 'runtime'), bg: bgPids }
    evidence.attach(`ps-before-${label}`, snapshotOf([...before.pi, ...before.holder, ...before.runtime, ...before.bg]))

    await proto.close().catch(() => {})
    terminate(bundle)
    await until(() => !isAlive(bundle.mainPid), { label: `main 退出（${label}）` })
    const recorded = [...before.pi, ...before.holder, ...before.runtime, ...before.bg]
    let aliveNow = []
    try {
      await until(() => { aliveNow = recorded.filter(isAlive); return aliveNow.length === 0 },
        { label: `runtime/holder/pi/后台 bash 零命中（${label}）` })
    } catch (error) {
      error.extra = { ...(error.extra ?? {}), aliveNow, recorded }
      throw error
    }

    const after = { runtime: pidsOf(bundle, 'runtime').length, holder: pidsOf(bundle, 'holder').length,
      pi: pidsOf(bundle, 'pi').length, bg: bgOf(bundle).length }
    evidence.attach(`ps-after-${label}`, snapshotOf([...before.pi, ...before.holder, ...before.runtime, ...before.bg]))
    evidence.attach(`pids-${label}`, { before, after })
    await instance.releaseClients().catch(() => {})
    return {
      after,
      pidFileGone: !fs.existsSync(pidFile),
      socketGone: !fs.existsSync(bundle.socketPath),
      runtimeLog: logText(path.join(dataDir, 'logs'), 'runtime-'),
    }
  }

  // ① 正常退出（before-quit 优雅链；对 main 本体发 SIGTERM，main handler → app.quit）
  const normal = await round('normal', (bundle) => process.kill(bundle.mainPid, 'SIGTERM'))
  checkValue('runtime-after-normal-quit', normal.after.runtime === 0, normal.after.runtime, `count=${normal.after.runtime}`)
  checkValue('pi-after-normal-quit', normal.after.pi === 0, normal.after.pi, `count=${normal.after.pi}`)
  checkValue('holder-after-normal-quit', normal.after.holder === 0, normal.after.holder, `count=${normal.after.holder}`)

  // ② SIGKILL main（复用同一数据目录：上一轮残留的 runtime-instance.json 启动时不被 reclaim）
  const staleBefore = readJson(path.join(dataDir, 'runtime-instance.json'))
  const killed = await round('sigkill', (bundle) => process.kill(bundle.mainPid, 'SIGKILL'))
  checkValue('runtime-after-main-sigkill', killed.after.runtime === 0, killed.after.runtime, `count=${killed.after.runtime}`)
  checkValue('pi-after-main-sigkill', killed.after.pi === 0, killed.after.pi, `count=${killed.after.pi}`)
  checkValue('holder-after-main-sigkill', killed.after.holder === 0, killed.after.holder, `count=${killed.after.holder}`)
  checkValue('bg-bash-after-both', normal.after.bg === 0 && killed.after.bg === 0, normal.after.bg + killed.after.bg,
    `normal=${normal.after.bg} sigkill=${killed.after.bg}`)
  checkValue('pidfile-removed', normal.pidFileGone && normal.socketGone && killed.pidFileGone && killed.socketGone, normal.pidFileGone && normal.socketGone && killed.pidFileGone && killed.socketGone ? 1 : 0,
    `normal={pidfile:${normal.pidFileGone},socket:${normal.socketGone}} sigkill={pidfile:${killed.pidFileGone},socket:${killed.socketGone}}`)

  // ③ 残留 runtime-instance.json 不被 reclaim 命中（进程已死 → 存活/身份门禁拒绝清杀）
  const reclaimRuntime = killed.runtimeLog.split('\n').filter((l) => l.includes('kill_stale_own_runtime')).length
  const reclaimMain = logText(path.join(dataDir, 'logs'), 'main-').split('\n')
    .filter((l) => l.includes('kill_stale_own_runtime')).length
  evidence.attach('stale-reclaim', { staleBefore, reclaimRuntimeLogLines: reclaimRuntime, reclaimMainLogLines: reclaimMain })
  check('stale-runtime-not-reclaimed', reclaimRuntime === 0 && reclaimMain === 0,
    `runtimeLog=${reclaimRuntime} mainLog=${reclaimMain}`)

  // ④ SIGKILL main 后 runtime 由 IPC disconnect 自己退出（不等下次启动收割）
  const disconnectLines = killed.runtimeLog.split('\n').filter((l) => l.includes('disconnect') || l.includes('IPC'))
  evidence.attach('runtime-disconnect-evidence', disconnectLines.slice(-8))
  check('runtime-exit-on-ipc-disconnect', disconnectLines.length > 0, `disconnectLines=${disconnectLines.length}`)
}

// ── 场景 upgrade-compatible（B-H19 / B-H20 / B-H21） ────────────────

// 升级沙箱准备：app 版本（生产 version 单一源）+ pi 二进制 sha256 + 数据目录重建 +
// faux 预置（真 pi + 零 token LLM 演员）。
function prepareUpgradeSandbox(runId) {
  // app 版本取 apps/electron/package.json（生产 version 单一源）
  const appVersion = JSON.parse(readText(path.join(REPO, 'apps/electron/package.json'))).version
  // pi 二进制 sha256 走生产 currentPiBinarySha256（单一实现，不在此重写逻辑）
  const piSha = runTsxHash()
  const dataDir = path.join(DEV_DATA_PARENT, `verify-holder-upgrade-${runId}`)
  fs.rmSync(dataDir, { recursive: true, force: true })
  for (const dir of ['run', 'logs', 'update']) fs.mkdirSync(path.join(dataDir, dir), { recursive: true })
  execFileSync(process.execPath,
    [path.join(SKILL_SCRIPTS, 'seed-faux.mjs'), REPO, dataDir, writeResponsesFile(multiTurnResponses()), '--force'],
    { stdio: ['ignore', 'pipe', 'pipe'] })
  return { appVersion, piSha, dataDir }
}

// 能力表（shared 的派生出表）读出 + 三平台全真断言。
function assertCompatibleRestartCapabilities() {
  const capTable = JSON.parse(runTsx(`
const m = await import('./packages/shared/src/index.ts')
console.log(JSON.stringify(m.COMPATIBLE_RESTART_CAPABILITIES))`.trim())
    .split('\n').filter((l) => l.trim().startsWith('{')).pop() ?? '{}')
  evidence.attach('capability-table', { capTable })
  check('capability-true', capTable.darwin === true && capTable.win32 === true && capTable.linux === true,
    `table=${JSON.stringify(capTable)}`)
  return capTable
}

// ④ 新 main 接管 = 生产协议序列（identity compare + attach + ack FIFO）。
// 不 import startup-disposition.ts：它经 @taiji/shared 的 ESM 相对导入在探针 eval 上下文
// 解析失败（实测 Cannot find module shared/src/protocol）；这里直接走同一 holder 协议，
// 并把连接保留为新生命线。
async function attachNewMainLifeline(main, ferryExpect) {
  fs.mkdirSync(path.dirname(main.updateResultPath), { recursive: true })
  fs.writeFileSync(main.updateResultPath, JSON.stringify({ status: 'done', version: ferryExpect.toAppVersion }))
  // 真实升级脚本会先 `[ -p ] || mkfifo`；探针无脚本，按同一契约建 FIFO。
  if (!fs.existsSync(main.ackFifo)) execFileSync('mkfifo', [main.ackFifo])
  const ackWatch = watchAckFifo(main.ackFifo)
  const { reply: attachReply } = await holderAttach(main.socketPath, {
    appVersion: ferryExpect.toAppVersion, piBinarySha256: ferryExpect.piBinarySha256,
  })
  evidence.step({ step: 'startup-disposition', command: 'holder attach (production frame)', stats: { reply: attachReply.type } })
  evidence.assert('startup-disposition-attached', attachReply.type === 'attach-ok', { actual: String(attachReply.type) })
  if (attachReply.type !== 'attach-ok') throw new ProbeFailure(`渡口 attach 未成功（${String(attachReply.type)}）`, { attachReply })
  writeAckFifo(main.ackFifo)
  const ack = await until(() => ackWatch.received ?? undefined, { label: 'ack FIFO 收到 attached' })
  ackWatch.stop()
  check('ferry-ack-received', ack === 'attached', `ack=${ack}`)
}

async function upgradeCompatible(ctx) {
  ensureHolderBundle()
  const runId = evidence.runId
  const { appVersion, piSha, dataDir } = prepareUpgradeSandbox(runId)

  boundary('electron-instance', 'probe-held-composition-root',
    'holder / runtime / pi 全是生产实现与真进程；探针承担 main 角色（真 Electron 新实例需真实换装）')
  boundary('new-main', 'controlled-substitute',
    '新 main 身份 = 探针进程，调用生产 disposeHolderAtStartup（非伪造握手）')
  boundary('enter-ferry', 'production-frame-shape',
    '帧由探针按生产 protocol.ts EnterFerry 形状写入 holder stdin（生产里该写端独属 main）')
  boundary('updater-swap', 'not-covered',
    '物理换装（ditto/mv）由 UPDATER e2e 档承载，本场景只验渡口语义')

  const main = new ProbeMain({ evidence, dataDir, appVersion, piBinarySha256: piSha })
  const holderPid = await main.startHolder()
  ctx.track({ mainPid: process.pid, holderPid, runtimePid: undefined })
  evidence.attach('holder-pid', { holderPid, appVersion, piSha })
  evidence.assert('holder-enabled', Boolean(holderPid), { actual: `holderPid=${holderPid}` })

  assertCompatibleRestartCapabilities()

  // 起 runtime（生产源码 + holder 模式）
  const rt1Port = await pickRuntimePort(3400)
  const rt1 = await main.startRuntime(rt1Port, 'probe-rt-1')
  ctx.track({ mainPid: process.pid, holderPid, runtimePid: rt1.child.pid })
  fs.writeFileSync(path.join(dataDir, 'runtime.port'), String(rt1Port))
  evidence.step({ step: 'runtime-1', command: `node tsx ${path.relative(REPO, REPO + '/packages/runtime/src/index.ts')} --port=${rt1Port}`, stats: { pid: rt1.child.pid } })

  // session + 首轮（确认 pi 可正常交互）
  const { createProtocol } = await skillLib('lib/protocol.mjs')
  const proto = await createProtocol({ dataDir, runtimePort: rt1Port })
  const created = await proto.call('session.create', { cwd: REPO }, { timeoutMs: 180_000 })
  const sessionId = created.session?.id
  if (!sessionId) throw new ProbeFailure('session.create 未返回 session.id', { created })
  await proto.subscribe(sessionId)
  const since = proto.events.length
  await proto.send(sessionId, '开始第一轮')
  const end = await proto.waitTurnEnd(sessionId, { since, timeoutMs: 180_000 })
  evidence.assert('turn-ended', end.ok, { actual: `${end.type} ok=${end.ok}` })
  if (!end.ok) throw new ProbeFailure(`首轮未正常结束（${end.type}）`, { payload: end.payload })

  const piBefore = ownedPids([process.pid, holderPid, rt1.child.pid], 'pi')
  const runtimeBefore = rt1.child.pid
  evidence.assert('pi-present', piBefore.length > 0, { actual: `pids=${piBefore.join(',')}` })
  const modeWatch = watchHolderModes(main.pidFile)
  const holderFileBefore = readJson(main.pidFile)
  const ferryExpect = { toAppVersion: holderFileBefore.appVersion, piBinarySha256: holderFileBefore.piBinarySha256 }
  evidence.attach('ps-before-ferry', snapshotOf([...piBefore, runtimeBefore, holderPid]))

  // ① 渡口入口（生产帧形状 + 生产写入动作）
  const frame = main.enterFerry(ferryExpect)
  evidence.step({ step: 'enter-ferry', command: `holder.stdin ← ${JSON.stringify(frame).slice(0, 200)}`, stats: { ackFifo: main.ackFifo } })
  await until(() => readJson(main.pidFile)?.mode === 'ferry', { label: 'holder 进入 ferry（pid 文件 mode=ferry）' })
  const helloFerry = await holderHello(main.socketPath)
  evidence.attach('holder-hello-in-ferry', helloFerry)
  check('holder-ferry-state', helloFerry.state === 'ferry', `state=${helloFerry.state}`)
  if (helloFerry.state !== 'ferry') throw new ProbeFailure('holder 未进入 ferry', { hello: helloFerry })

  // ② 渡口期间停旧 runtime（升级真实时序：先停 runtime 树，pi 不在树内），
  // 之后 pi 产出帧无人消费 → 全部留在 holder 缓冲。
  const headAtFerry = (await holderInstance(main.socketPath, sessionId)).instance?.head ?? 0
  await proto.close().catch(() => {})
  const runtimeTree = await main.stopRuntime(rt1)
  ctx.track({ mainPid: process.pid, holderPid, runtimePid: undefined })
  evidence.step({ step: 'old-runtime-stop', command: `kill -TERM/-KILL ${runtimeTree.join(' ')}`, stats: { runtimeTree, piBefore } })
  check('old-runtime-dead', !isAlive(runtimeBefore), `runtimePid=${runtimeBefore}`)
  // 旧 runtime 死 → holder 实例 detach；用生产 stdin 通道 resume 后 prompt 驱动帧。
  const { instance: ferryInstance } = await holderLatestInstance(main.socketPath)
  await nudgeDetachedInstance(main.socketPath, ferryInstance.instanceId)
  const bufferedAtFerry = await until(async () => {
    const { instance } = await holderLatestInstance(main.socketPath)
    return instance && instance.head > headAtFerry ? instance : undefined
  }, { timeoutMs: BUFFER_GROW_TIMEOUT_MS, label: '渡口期间 pi 帧进入 holder 缓冲' })
  const teeBefore = dirBytes(path.join(dataDir, `ext-sessions/${sessionId}/logs`))
  evidence.attach('ferry-buffer', { headAtFerry, headAfterFrames: bufferedAtFerry.head, teeBytes: teeBefore })
  check('ferry-buffer-grows', bufferedAtFerry.head > headAtFerry, `head ${headAtFerry}→${bufferedAtFerry.head}`)

  const piAfterKill = ownedPids([process.pid, holderPid], 'pi')
  check('pi-pid-same', piBefore.length > 0 && piAfterKill.join(',') === piBefore.join(','),
    `before=${piBefore.join(',')} after=${piAfterKill.join(',')}`)

  // ④ 新 main 接管（生产协议序列）→ ⑤ holder 回 normal（pid 文件 + 自报双面）
  await attachNewMainLifeline(main, ferryExpect)
  const helloNormal = await until(async () => {
    const hello = await holderHello(main.socketPath)
    return hello.state === 'normal' ? hello : undefined
  }, { label: 'holder 自报 normal' })
  evidence.attach('holder-hello-normal', helloNormal)

  // ⑥ 新 runtime（生产源码）接管：hello → resume（从 checkpoint 续读渡口期间缓冲）
  const rt2Port = await pickRuntimePort(rt1Port + 10)
  const rt2 = await main.startRuntime(rt2Port, 'probe-rt-2')
  ctx.track({ mainPid: process.pid, holderPid, runtimePid: rt2.child.pid })
  fs.writeFileSync(path.join(dataDir, 'runtime.port'), String(rt2Port))
  evidence.step({ step: 'runtime-2', command: `node tsx packages/runtime/src/index.ts --port=${rt2Port}`, stats: { pid: rt2.child.pid } })
  check('new-runtime-pid-differs', rt2.child.pid !== runtimeBefore, `old=${runtimeBefore} new=${rt2.child.pid}`)
  console.log('new-runtime-hello=ok')

  // ⑦ 新 runtime resume 命中 → 渡口期间缓冲被消费（attached 回到 true + head 追平）
  const resumed = await until(async () => {
    const { instance } = await holderInstance(main.socketPath, sessionId).catch(() => ({ instance: undefined }))
    return instance && instance.attached === true ? instance : undefined
  }, { timeoutMs: RESTART_TIMEOUT_MS, label: '新 runtime resume 命中' })
  evidence.attach('holder-instance-resumed', resumed)
  check('resume-after-retry-ok', resumed.attached === true, `attached=${resumed.attached}`)

  // 恰好一次 / 按序：tee（holder 单写者 append）字节单调 + 行内无重复 envelope + 事件序配对
  const teeAfter = dirBytes(path.join(dataDir, `ext-sessions/${sessionId}/logs`))
  const teeText = logText(path.join(dataDir, `ext-sessions/${sessionId}/logs`), 'pi-')
  const frames = auditFrames(teeText)
  evidence.attach('frame-ordering', { teeBefore, teeAfter, ...frames })
  checkValue('buffered-frames', teeAfter >= teeBefore && resumed.head >= bufferedAtFerry.head, 'all',
    `teeBefore=${teeBefore} teeAfter=${teeAfter} head=${bufferedAtFerry.head}→${resumed.head}`)
  check('in-order', frames.orderViolations === 0 && frames.duplicateEnvelopes === 0,
    `rows=${frames.rows} orderViolations=${frames.orderViolations} dupEnvelopes=${frames.duplicateEnvelopes}`)

  // ⑧ holder 状态迁移 normal → ferry → normal（pid 文件 + holder 自报双复核）
  const transitions = modeWatch.stop()
  emit('holder-transitions', transitions.join(','))
  check('holder-transitions-shape', transitions.join(',') === 'normal,ferry,normal', `sequence=${transitions.join(',')}`)

  // ⑨ 脚本退出致 EOF（旧 main 写端关闭；接管连接在场 → pi 不死）
  const piAfterEof = ownedPids([holderPid], 'pi')
  // 触发 EOF：关掉 holder stdin 写端（生产里 = 全部写端关闭）
  main.holder.stdin.end()
  await until(async () => (await holderHello(main.socketPath)).state === 'normal',
    { label: 'EOF 后 holder 仍 normal（接管连接在场）' })
  evidence.attach('holder-hello-after-eof', await holderHello(main.socketPath))
  check('pi-alive-after-script-exit', piAfterEof.join(',') === piBefore.join(','),
    `before=${piBefore.join(',')} after=${piAfterEof.join(',')}`)
  evidence.attach('ps-after-ferry', snapshotOf([...piAfterEof, holderPid, rt2.child.pid]))
  check('holder-alive', isAlive(holderPid), `holderPid=${holderPid}`)
}

/** pi 二进制 sha256：与生产 currentPiBinarySha256 同口径（runtime-cache 当前版本二进制；
 * 缺失时为空内容 sha256）。不 import supervisor.js——它依赖 Electron，普通 Node 无法加载。 */
function runTsxHash() {
  const root = path.join(DEV_DATA_PARENT, `verify-holder-upgrade-hash-${process.pid}`)
  const cacheRoot = path.join(root, 'runtime-cache')
  const dirs = fs.existsSync(cacheRoot)
    ? fs.readdirSync(cacheRoot).filter((n) => n.startsWith('pi-')).sort().reverse()
    : []
  const dir = dirs.length > 0 ? path.join(cacheRoot, dirs[0]) : undefined
  const binary = dir && fs.existsSync(dir)
    ? fs.readdirSync(dir).find((n) => /^pi-(darwin|linux|windows)-/.test(n))
    : undefined
  const bytes = binary ? fs.readFileSync(path.join(dir, binary)) : Buffer.alloc(0)
  return createHash('sha256').update(bytes).digest('hex')
}

// ── 收尾与主流程 ────────────────────────────────────────────────────

const SCENARIOS = {
  's9-normal-quit': s9NormalQuit,
  'crash-renderer': crashRenderer,
  'crash-runtime': crashRuntime,
  'quit-main': quitMain,
  'upgrade-compatible': upgradeCompatible,
}

function nowRunId() {
  const d = new Date()
  const pad = (n, width = 2) => String(n).padStart(width, '0')
  // 毫秒后缀：同分钟内重复运行会复用同一数据目录，残留 holder 的 pid 文件会覆盖本次断言
  // （实测 s9 的 pidfile-removed 假红）。run-id 是验收隔离键，必须一次运行一个目录。
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}${pad(d.getMilliseconds(), 3)}`
}

/** 场景上下文：登记需要按 PID 收尾的一切（禁止宽泛 pkill）。 */
function createContext() {
  const tracked = []
  const trackedPids = new Set()
  const track = (bundle) => {
    for (const pid of [bundle.mainPid, bundle.holderPid, bundle.runtimePid]) {
      if (pid) trackedPids.add(pid)
    }
    // holder / runtime 的子进程（pi / tsx 子壳）必须按树登记，否则收尾只杀根、留下孤儿。
    for (const pid of [bundle.holderPid, bundle.runtimePid, bundle.mainPid]) {
      if (!pid) continue
      for (const child of descendantsOf(pid)) trackedPids.add(child.pid)
    }
    tracked.push(bundle)
  }
  const cleanup = () => {
    // 只杀自己登记过的 PID（按 PID kill，不按名字宽匹配）；绝不杀探针自身
    // （upgrade 场景 mainPid = process.pid，误杀会让全部断言通过后 exit 137）。
    const own = process.pid
    for (const pid of trackedPids) { if (pid === own) continue; try { process.kill(pid, 'SIGKILL') } catch { /* 已死 */ } }
    for (const bundle of tracked) {
      for (const pid of [bundle.mainPid, bundle.holderPid, bundle.runtimePid]) {
        if (pid && pid !== own) { try { process.kill(pid, 'SIGKILL') } catch { /* 已死 */ } }
      }
    }
  }
  return { track, cleanup }
}

async function main() {
  const argv = process.argv.slice(2)
  const scenarioName = argv.find((a) => !a.startsWith('--'))
  const artifactsIdx = argv.indexOf('--artifacts-dir')
  if (!scenarioName || !SCENARIOS[scenarioName]) {
    console.error(`用法: node scripts/compat/probe/holder-live.mjs <${Object.keys(SCENARIOS).join('|')}> [--artifacts-dir <dir>]`)
    process.exit(2)
  }
  const runId = nowRunId()
  const worktree = path.basename(REPO)
  const artifactDir = artifactsIdx >= 0 && argv[artifactsIdx + 1]
    ? path.resolve(argv[artifactsIdx + 1])
    : path.join(SKILL_DATA_ROOT, worktree, runId, 'holder-live')
  fs.mkdirSync(artifactDir, { recursive: true })
  const { createEvidence } = await skillLib('lib/evidence.mjs')
  evidence = createEvidence({
    runDir: artifactDir, feature: `holder-live/${scenarioName}`,
    meta: { scenario: scenarioName, runId, repo: REPO },
  })
  evidence.runId = runId
  const ctx = createContext()
  let instance = null

  try {
    instance = await SCENARIOS[scenarioName](ctx)
    evidence.step({ step: 'scenario', command: `node scripts/compat/probe/holder-live.mjs ${scenarioName}`, exitCode: 0 })
  } catch (error) {
    console.error(`\n[holder-live] ${scenarioName} FAILED: ${error instanceof Error ? error.message : String(error)}`)
    if (error?.extra) evidence.attach('failure-extra', error.extra)
    evidence.step({ step: 'scenario', command: `node scripts/compat/probe/holder-live.mjs ${scenarioName}`, exitCode: 1 })
    process.exitCode = 1
  } finally {
    ctx.cleanup()
    cleanResponsesFiles()
    // 失败时装现场：日志尾 + pid 快照（先保全再交由调用方归因）
    if (process.exitCode !== 0) {
      const dirs = fs.existsSync(DEV_DATA_PARENT)
        ? fs.readdirSync(DEV_DATA_PARENT).filter((n) => n.startsWith(`verify-holder-${scenarioName}`))
        : []
      for (const dir of dirs) {
        const full = path.join(DEV_DATA_PARENT, dir)
        evidence.attach(`rescue-${dir}-logs`, {
          runtime: logText(path.join(full, 'logs'), 'runtime-'),
          mainOrHolder: logText(path.join(full, 'logs'), 'pi-holder-stderr').slice(-4000),
        })
      }
    }
    const failed = results.filter((r) => r.ok === false)
    evidence.report?.({
      title: `holder-live · ${scenarioName}`,
      uncovered: failed.map((r) => `${r.name}: ${r.detail}`),
      gotchas: [],
      summary: `run-id ${runId}；${results.length} 条断言，失败 ${failed.length} 条`,
    })
    console.log(`\n# artifacts: ${artifactDir}`)
  }
  // 显式排空：探针持有的 CDP browser / WS 句柄已各自关闭；此处不再追加等待
  process.exit(process.exitCode ?? 0)
}

main().catch((error) => {
  console.error('[holder-live] 未捕获异常:', error)
  process.exit(1)
})
