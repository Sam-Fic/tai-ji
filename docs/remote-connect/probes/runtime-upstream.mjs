/**
 * 探针：server 侧协议增量（直起 runtime 构建产物，裸 ws 客户端；纯 node 可跑，不经 tsx）。
 *
 * 子命令：
 *   handshake-restart   remote token 握手得 hostInfo（协议 v1，含 uptime）→ runtime.restart → ack →
 *                       受控退出码 193；连接串凭据判据（stdout 含完整整串，runtime-*.log 无完整 token）
 *   auth-rejected       错误 remote token → auth.result ok:false + 关闭码 1008；随后正确 token 仍可握手
 *   restart-preauth     未认证连接发 runtime.restart → 不回 ack、进程不退出；随后正常握手仍成功
 *   heartbeat-terminate 不回 pong 的连接在连续 2 次 ping 无应答后被 server 主动断开；正常回 pong 的连接保持
 *   bare-no-hostinfo    裸跑（无 TAIJI_RUNTIME_ID）→ auth ok 但不回 hostInfo、runtimeId 为 null
 *
 * 运行：node docs/remote-connect/probes/runtime-upstream.mjs <子命令>（cwd = 任务仓根）
 */
import { release } from 'node:os'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  assert,
  assertEqual,
  canConnect,
  freePort,
  handshake,
  hex64,
  makeDataDir,
  nextFrame,
  runProbe,
  sleep,
  startRuntime,
  step,
  waitFor,
  withTimeout,
  wsOpen,
} from './lib.mjs'

/** 约定退出码（wire 契约；SSOT = packages/shared/src/remote-link.ts REMOTE_RESTART_EXIT_CODE）。
 *  探针按黑盒写死契约值：SSOT 改值而设计未同步时探针红，而不是跟着实现漂移。 */
const RESTART_EXIT_CODE = 193
/** server 心跳节拍（生产常量 10s）；判满 = 连续 2 次无应答，即第 3 个节拍处 terminate。 */
const HEARTBEAT_INTERVAL_MS = 10_000
const HEARTBEAT_TERMINATE_WINDOW_MS = HEARTBEAT_INTERVAL_MS * 3 + 5_000

const subcommand = process.argv[2]

if (!subcommand) {
  console.error('用法：node docs/remote-connect/probes/runtime-upstream.mjs <handshake-restart|auth-rejected|restart-preauth|heartbeat-terminate|bare-no-hostinfo>')
  process.exit(2)
}

/** 起 runtime 并等端口就绪。bare=true 为裸跑形态（不注入 TAIJI_RUNTIME_ID）。 */
async function bootRuntime(cleanup, { bare = false } = {}) {
  const port = await freePort()
  const data = makeDataDir('rl-probe-upstream-')
  cleanup(data.cleanup)
  const remoteToken = hex64()
  const runtime = startRuntime({
    port,
    dataDir: data.dir,
    remoteToken,
    runtimeId: bare ? null : 'probe-rt-1',
    spawnToken: hex64(),
    cleanup,
  })
  await waitFor(() => canConnect(port), { label: 'runtime 端口就绪' })
  step('runtime 端口就绪', `port=${port} pid=${runtime.pid} bare=${String(bare)}`)
  return { port, runtime, remoteToken, dataDir: data.dir }
}

/**
 * 连接串凭据判据（desktop-remote-connect 审查 P0-1）：
 * - stdout 含完整整串（A22 终端可见性本意，runtime process.stdout.write 直出）；
 * - 持久化日志不含完整 token（runtime-*.log 不经 tee 收串；判据非空转：日志须在场
 *   且覆盖启动窗口——含 [runtime] ready 的 tee 行）。
 */
async function assertConnectionStringCredential({ port, runtime, remoteToken, dataDir }) {
  const hintPattern = new RegExp(`taiji-connect://[^:\\s]+:${port}/${remoteToken}`)
  await waitFor(() => hintPattern.test(runtime.logs()), { label: '连接串 stdout 输出' })
  step('连接串 stdout 直出', '完整 taiji-connect:// 串（含 token）已在 stdout 可复制')

  const logsDir = join(dataDir, 'logs')
  const logFiles = readdirSync(logsDir).filter((name) => name.startsWith('runtime-') && name.endsWith('.log'))
  assert(logFiles.length > 0, `logs/ 无 runtime-*.log（tee 未落盘，判据失效）：${logsDir}`)
  const logContent = logFiles.map((name) => readFileSync(join(logsDir, name), 'utf8')).join('\n')
  assert(logContent.includes('[runtime] ready'), 'runtime-*.log 未覆盖启动窗口（缺 [runtime] ready tee 行），不含 token 断言空转')
  assert(!logContent.includes(remoteToken), 'runtime-*.log 泄漏完整 remote token（tee 绕过/掩码未生效）')
  step('连接串不进持久化日志', `${logFiles.length} 个 runtime-*.log 覆盖启动窗口且无完整 token`)
}

const probes = {
  /** 主干冒烟链：握手 + hostInfo + 受控重启 + 连接串凭据判据（stdout 整串 / 日志无 token）。 */
  async 'handshake-restart'(cleanup) {
    const { port, runtime, remoteToken, dataDir } = await bootRuntime(cleanup)
    const { ws, result } = handshake(port, remoteToken)
    const frame = await result
    const payload = frame.payload
    assert(payload && payload.ok === true, `握手被拒：${JSON.stringify(frame)}`)
    const hostInfo = payload.hostInfo
    assert(hostInfo !== undefined, 'auth.result 未携带 hostInfo')
    assertEqual(hostInfo.protocolVersion, 1, 'hostInfo.protocolVersion')
    assertEqual(hostInfo.runtimeId, 'probe-rt-1', 'hostInfo.runtimeId')
    for (const key of ['hostname', 'platform', 'osVersion', 'appVersion']) {
      assert(typeof hostInfo[key] === 'string' && hostInfo[key].length > 0, `hostInfo.${key} 应为非空字符串`)
    }
    assert(typeof hostInfo.startedAt === 'number' && hostInfo.startedAt > 0, 'hostInfo.startedAt 应为正数（epoch ms）')
    // 上界 1h 排除 epoch-ms 形态混入（刚启动的进程 uptime 只可能是秒级小数值）
    assert(typeof hostInfo.uptime === 'number' && hostInfo.uptime >= 0 && hostInfo.uptime < 3600,
      `hostInfo.uptime 应为秒级非负数（实际 ${hostInfo.uptime}）`)
    assertEqual(hostInfo.osVersion, release(), 'hostInfo.osVersion 应等于本机 os.release()')
    step('remote token 握手 + hostInfo', JSON.stringify({ protocolVersion: hostInfo.protocolVersion, runtimeId: hostInfo.runtimeId, hostname: hostInfo.hostname, appVersion: hostInfo.appVersion, uptime: hostInfo.uptime }))

    ws.send(JSON.stringify({ type: 'runtime.restart', id: 'rr-1', payload: {} }))
    const ack = await nextFrame(ws, { type: 'runtime.restart.ack', label: 'runtime.restart.ack' })
    assertEqual(ack.id, 'rr-1', 'ack.id 应原样回填请求 id')
    step('runtime.restart ack', `id=${ack.id}`)

    const { code } = await withTimeout(runtime.exit, 10_000, 'runtime 退出')
    assertEqual(code, RESTART_EXIT_CODE, '受控退出码')
    step('runtime 受控退出', `exit code=${code}`)

    // 退出后读日志：优雅 shutdown 已 flush，tee 落盘内容在此刻完备
    await assertConnectionStringCredential({ port, runtime, remoteToken, dataDir })
  },

  async 'auth-rejected'(cleanup) {
    const { port, runtime, remoteToken } = await bootRuntime(cleanup)
    const bad = handshake(port, hex64())
    const frame = await bad.result
    assert(frame.payload && frame.payload.ok === false, `错误 token 不应握手成功：${JSON.stringify(frame)}`)
    assert(typeof frame.payload.reason === 'string' && frame.payload.reason.length > 0, '拒绝回执应带 reason')
    const closeCode = await withTimeout(bad.closed, 5_000, '拒绝后关闭')
    assertEqual(closeCode, 1008, '拒绝后的关闭码（policy violation）')
    assert(runtime.isAlive(), '拒绝一次错误 token 后 server 应仍存活')
    step('错误 token 被拒', `reason=${frame.payload.reason} close=${closeCode}`)

    const good = handshake(port, remoteToken)
    const goodFrame = await good.result
    assert(goodFrame.payload && goodFrame.payload.ok === true, '正确 token 握手应成功')
    assert(goodFrame.payload.hostInfo !== undefined, '正确 token 握手应携带 hostInfo')
    good.ws.close()
    step('正确 token 握手成功', 'server 存活且正常服务')
  },

  async 'restart-preauth'(cleanup) {
    const { port, runtime, remoteToken } = await bootRuntime(cleanup)
    const ws = await wsOpen(`ws://127.0.0.1:${port}`)
    let ackSeen = false
    ws.on('message', (data) => {
      if (JSON.parse(String(data)).type === 'runtime.restart.ack') ackSeen = true
    })
    ws.send(JSON.stringify({ type: 'runtime.restart', id: 'rr-pre', payload: {} }))
    await sleep(1000)
    assert(!ackSeen, '未认证连接的 runtime.restart 不应收到 ack')
    assert(runtime.isAlive(), '未认证连接的 runtime.restart 不应使进程退出')
    step('未认证 runtime.restart 被丢弃', '无 ack、进程存活')
    ws.close()

    const good = handshake(port, remoteToken)
    const goodFrame = await good.result
    assert(goodFrame.payload && goodFrame.payload.ok === true, '丢弃后正常握手应成功')
    good.ws.close()
  },

  async 'heartbeat-terminate'(cleanup) {
    const { port, remoteToken } = await bootRuntime(cleanup)
    const muted = await wsOpen(`ws://127.0.0.1:${port}`)
    // 压掉自动 pong：server 的 ping 由 ws 库在接收侧自动应答，覆盖实例方法即可静音
    muted.pong = () => {}
    let mutedPings = 0
    muted.on('ping', () => { mutedPings += 1 })
    const mutedClosed = new Promise((resolve) => muted.once('close', (code) => resolve(code)))
    muted.send(JSON.stringify({ type: 'auth', payload: { token: remoteToken } }))
    await nextFrame(muted, { type: 'auth.result', label: 'auth.result（静音连接）' })

    const answering = handshake(port, remoteToken)
    const answeringFrame = await answering.result
    assert(answeringFrame.payload && answeringFrame.payload.ok === true, '对照连接握手应成功')
    let answeringPings = 0
    answering.ws.on('ping', () => { answeringPings += 1 })

    const closeCode = await withTimeout(mutedClosed, HEARTBEAT_TERMINATE_WINDOW_MS, '静音连接被 server 断开')
    // 生产节拍 10s：10s 发首个 ping 并置未应答；20s 记第 1 次未应答；30s 记第 2 次 → terminate
    assert(mutedPings >= 2, `静音连接应至少收到 2 次 ping（实际 ${mutedPings}）`)
    assert(answering.ws.readyState === answering.ws.OPEN, '正常回 pong 的连接应保持打开')
    assert(answeringPings >= 2, `正常连接应至少收到 2 次 ping（实际 ${answeringPings}）`)
    step('心跳判死', `静音连接被断开 code=${closeCode} pings=${mutedPings}；正常连接保持 pings=${answeringPings}`)
    answering.ws.close()
  },

  async 'bare-no-hostinfo'(cleanup) {
    const { port, remoteToken } = await bootRuntime(cleanup, { bare: true })
    const { ws, result } = handshake(port, remoteToken)
    const frame = await result
    assert(frame.payload && frame.payload.ok === true, `裸跑握手应成功：${JSON.stringify(frame)}`)
    assertEqual(frame.payload.runtimeId, null, '裸跑 runtimeId 应为 null')
    assert(frame.payload.hostInfo === undefined, '裸跑不应回传 hostInfo（runtimeId 是必填字段，不造残缺形态）')
    step('裸跑握手', 'ok=true runtimeId=null hostInfo=undefined')
    ws.close()
  },
}

const probe = probes[subcommand]
if (!probe) {
  console.error(`未知子命令：${subcommand}`)
  process.exit(2)
}

await runProbe(`runtime-upstream/${subcommand}`, async (cleanup) => {
  await probe(cleanup)
})
