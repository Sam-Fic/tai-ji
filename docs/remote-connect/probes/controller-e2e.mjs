/**
 * 探针：main 侧 RuntimeLink（RemoteLinkController + LocalProxyServer + RemoteHostStore 真实源码，
 * 经 tsx 在 node 内驱动）对真实 runtime 的端到端行为。
 *
 * 注入的 deps（存档 / 本机快照源 / 广播出口 / 迁移回调 / 时序参数）都是生产装配的注入端口，
 * 不是实现内部的 mock；上游是真实 runtime 构建产物，下游是裸 ws 客户端扮演 renderer。
 * server 是外部系统：版本不兼容 / 协议错误两类用只造首帧的 ws 替身。
 *
 * 子命令：
 *   connect-restart-disconnect  首连四相位 + hostInfo + 存档落盘 + 快照装饰 + 代理下游握手与帧透传
 *                               → runtime.restart → ack → 重连换实例（不触发迁移）→ 断开（迁回、代理关闭、local 零变化）
 *                               → 存档同目录重载（解密分支经重载执行，读回 1 条且 token 一致）
 *   first-connect-failures      auth-rejected / timeout / version-incompatible（含旧 server 无 protocolVersion）/
 *                               protocol-error / closed 五类首连失败的分类终态；不触发迁移、不落存档、不进退避
 *   reconnect-backoff-terminal  断线退避（attempt 递增）+ 上游未就绪的 RPC 显式失败 + 重连中重启不回落本机
 *                               → 重连换实例 → 存档 token 轮换热生效 → 重连遇 auth-rejected 进 failed 终态并迁回
 *   restart-local-delegation    非 remote 活跃时 rl:restart-runtime 委托本机重启（成功 / 失败两形态）
 *   rtt-ping                    心跳 RTT 进状态快照
 *
 * 运行：node --import tsx docs/remote-connect/probes/controller-e2e.mjs <子命令>（cwd = 任务仓根）
 */
import { createServer } from 'node:net'
import WebSocket, { WebSocketServer } from 'ws'
import {
  ProbeError,
  assert,
  assertEqual,
  canConnect,
  freePort,
  hex64,
  makeDataDir,
  nextFrame,
  runProbe,
  standInSafeStorage,
  startRuntime,
  step,
  tsModule,
  waitFor,
  withTimeout,
} from './lib.mjs'

const subcommand = process.argv[2]

if (!subcommand) {
  console.error('用法：node --import tsx docs/remote-connect/probes/controller-e2e.mjs <connect-restart-disconnect|first-connect-failures|reconnect-backoff-terminal|restart-local-delegation|rtt-ping>')
  process.exit(2)
}

const SHARED = await tsModule('packages/shared/src/index.ts')
const { RemoteLinkController } = await tsModule('apps/electron/main/remote-link/controller.ts')
const { RemoteHostStore } = await tsModule('apps/electron/main/remote-link/host-store.ts')

/** 本机 supervisor 快照的替身（main 内部状态源，controller 只读它取 spawn token / runtimeId）。 */
const LOCAL_SNAPSHOT = { seq: 7, runtimeId: 'local-rt', port: 1420, token: hex64() }

/**
 * 组装 controller：真实 RemoteHostStore（临时数据目录 + safeStorage 替身）+ 真实 LocalProxyServer。
 * 时序参数取能证明目标行为的最小值（重连退避 / 心跳节拍 / 握手超时）。
 */
function makeController(cleanup, overrides = {}) {
  const data = makeDataDir('rl-probe-controller-')
  cleanup(data.cleanup)
  const safeStorage = standInSafeStorage()
  const store = new RemoteHostStore({ safeStorage, dataDir: data.dir })
  const events = []
  const state = { migrations: 0, localRestarts: 0 }
  const controller = new RemoteLinkController({
    hosts: store,
    getLocalSnapshot: () => LOCAL_SNAPSHOT,
    restartLocalRuntime: async () => { state.localRestarts += 1 },
    broadcast: (channel, payload) => { events.push({ channel, payload }) },
    onTargetMigration: () => { state.migrations += 1 },
    reconnectDelaysMs: [400, 400, 400],
    pingIntervalMs: 150,
    connectTimeoutMs: 600,
    authTimeoutMs: 3_000,
    restartAckTimeoutMs: 5_000,
    ...overrides,
  })
  cleanup(() => { void controller.dispose() })
  return { controller, store, events, state, safeStorage, dataDir: data.dir }
}

const statusPushes = (events) => events.filter((e) => e.channel === SHARED.RL_STATUS_UPDATED).map((e) => e.payload)
const lastStatus = (events) => statusPushes(events).at(-1)
const connectedTo = (controller, runtimeId) => {
  const status = controller.getStatus()
  return status.phase === 'connected' && status.hostInfo?.runtimeId === runtimeId
}

/** 起真实 runtime 并等端口就绪；token / runtimeId 可指定（模拟 server 端轮换与换实例）。 */
async function bootRuntime(cleanup, { port = null, remoteToken = hex64(), runtimeId = 'remote-rt-A' } = {}) {
  const actualPort = port ?? await freePort()
  const data = makeDataDir('rl-probe-rt-')
  cleanup(data.cleanup)
  const runtime = startRuntime({ port: actualPort, dataDir: data.dir, remoteToken, runtimeId, spawnToken: hex64(), cleanup })
  await waitFor(() => canConnect(actualPort), { label: 'runtime 端口就绪' })
  return { ...runtime, port: actualPort, remoteToken, runtimeId }
}

/** 下游（renderer 角色）连代理：首帧 auth 带 spawn token；关闭事件同步挂好（拒绝路径紧随回执）。 */
function downstreamHandshake(proxyPort, token = LOCAL_SNAPSHOT.token) {
  const ws = new WebSocket(`ws://localhost:${proxyPort}`)
  const closed = new Promise((resolve) => ws.once('close', (code) => resolve(code)))
  const result = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new ProbeError('等待下游 auth.result 超时')), 5_000)
    ws.once('error', (error) => { clearTimeout(timer); reject(new ProbeError(`下游连接失败：${error.message}`)) })
    ws.once('open', () => ws.send(JSON.stringify({ type: 'auth', payload: { token } })))
    ws.on('message', (data) => {
      const frame = JSON.parse(String(data))
      if (frame.type !== 'auth.result') return
      clearTimeout(timer)
      resolve(frame)
    })
  })
  return { ws, result, closed }
}

/** server 替身：对 auth 回指定形态的首帧。protocolVersion 传 null = 旧 server（字段缺失）。 */
async function stubServer(cleanup, { protocolVersion = 2, reply = null } = {}) {
  const port = await freePort()
  const wss = new WebSocketServer({ port })
  const stub = { port, connections: 0 }
  wss.on('connection', (ws) => {
    stub.connections += 1
    ws.on('message', (data) => {
      if (JSON.parse(String(data)).type !== 'auth') return
      if (reply !== null) {
        ws.send(JSON.stringify(reply))
        return
      }
      // 形状对齐真 runtime（F1 契约）：hostInfo 嵌套在 payload.hostInfo；旧 server
      // （protocolVersion: null）的真实形状是完全不回传 hostInfo 字段（裸跑不造残缺）
      if (protocolVersion === null) {
        ws.send(JSON.stringify({ type: 'auth.result', payload: { ok: true, runtimeId: 'stub-rt' } }))
        return
      }
      const hostInfo = {
        hostname: 'stub', platform: 'darwin', osVersion: '1.0', appVersion: '0.0.0-stub', runtimeId: 'stub-rt', startedAt: Date.now(), uptime: 3600,
        protocolVersion,
      }
      ws.send(JSON.stringify({ type: 'auth.result', payload: { ok: true, runtimeId: 'stub-rt', hostInfo } }))
    })
  })
  cleanup(() => { wss.close() })
  return stub
}

/** 只接受 TCP 不应答的端口（ws upgrade 永不完成 → 连接超时分类）。 */
async function silentPort(cleanup) {
  const sockets = new Set()
  const server = createServer((socket) => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)) })
  const port = await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)))
  cleanup(() => { for (const socket of sockets) socket.destroy(); server.close() })
  return port
}

const probes = {
  async 'connect-restart-disconnect'(cleanup) {
    const { controller, store, events, state, safeStorage, dataDir } = makeController(cleanup)
    const remote = await bootRuntime(cleanup)
    const local = { ...LOCAL_SNAPSHOT }
    assertEqual(controller.decorateSnapshot(local), local, '未连远程时快照应原样返回同一引用')
    assert(controller.snapshotDecorator() === null, '未连远程时 send 装饰器应为 null（直通）')

    const outcome = await controller.connect({ kind: 'direct', host: '127.0.0.1', port: remote.port, token: remote.remoteToken, name: 'probe-host', save: true })
    assertEqual(outcome.ok, true, '首连结果')
    const seen = statusPushes(events).map((p) => p.phase)
    for (const phase of ['resolving', 'connecting', 'authenticating', 'loading', 'connected']) {
      assert(seen.includes(phase), `状态推送应包含相位 ${phase}（实际 ${seen.join('>')}）`)
    }
    const status = controller.getStatus()
    assertEqual(status.phase, 'connected', 'getStatus().phase')
    assertEqual(status.hostInfo.runtimeId, 'remote-rt-A', 'getStatus().hostInfo.runtimeId')
    assertEqual(status.target.port, remote.port, 'getStatus().target.port')
    assertEqual(state.migrations, 1, '首连成功应触发一次目标迁移（进入 remote → 窗口重载）')
    step('首连四相位 + hostInfo + 迁入', seen.join(' > '))

    const views = store.listViews()
    assertEqual(views.length, 1, 'save=true 应落一条主机存档')
    assert(!('token' in views[0]), 'renderer 可见视图不得含 token')
    assertEqual(store.get(views[0].id).token, remote.remoteToken, 'main 内部按 id 取记录应含 token')

    const decorated = controller.decorateSnapshot(local)
    assert(decorated !== local, 'remote 活跃期快照应为装饰后的新对象')
    assertEqual(decorated.mode, 'remote-proxy', '装饰 mode')
    assert(decorated.port !== local.port && decorated.port !== remote.port, '装饰 port 应是代理端口（既非本机 runtime 端口也非远端端口）')
    assert(await canConnect(decorated.port), '代理端口应可连接（127.0.0.1 临时端口）')
    assertEqual(decorated.seq, local.seq, 'seq 原样透传（不伪造代数）')
    assertEqual(decorated.runtimeId, local.runtimeId, 'runtimeId 原样透传')
    assertEqual(decorated.token, local.token, 'token 原样透传')
    assertEqual(decorated.hostInfo.runtimeId, 'remote-rt-A', '装饰 hostInfo')
    assertEqual(decorated.linkStatus.phase, 'connected', '装饰 linkStatus')
    const portPush = events.filter((e) => e.channel === SHARED.RUNTIME_PORT).at(-1)?.payload
    assert(portPush && portPush.mode === 'remote-proxy' && portPush.port === decorated.port, '连上后 RUNTIME_PORT 广播应带装饰后的代理端口')
    step('快照装饰 + RUNTIME_PORT 广播', `proxyPort=${decorated.port} seq=${decorated.seq}`)

    const good = downstreamHandshake(decorated.port)
    const goodFrame = await good.result
    assertEqual(goodFrame.payload.ok, true, '下游用 spawn token 握手')
    assertEqual(goodFrame.payload.runtimeId, 'local-rt', '下游 auth 回执 runtimeId = 本机实例（不回传远端 runtimeId）')
    assert(goodFrame.payload.hostInfo === undefined, '下游 auth 回执不带 hostInfo（远端身份归快照装饰面）')
    good.ws.send(JSON.stringify({ type: 'session.list', id: 'rpc-1', payload: {} }))
    // 按 type 过滤：auth 后 runtime 可能先推 app.info 等推送帧，取下一帧会误拿推送
    const reply = await nextFrame(good.ws, { type: 'session.list', label: 'RPC 回包' })
    assertEqual(reply.id, 'rpc-1', 'RPC 回包 id 应与请求一致（帧经代理双向透传到远端 runtime）')
    assertEqual(reply.type, 'session.list', '上游就绪时只读 RPC 应回同名 reply（真实远端 runtime 处理，非代理自答）')
    assert(reply.payload && Array.isArray(reply.payload.groups), 'reply 载荷应为远端 session.list 形态（groups 数组）')
    step('代理下游握手 + 帧透传', `reply type=${reply.type}`)

    const bad = downstreamHandshake(decorated.port, hex64())
    const badFrame = await bad.result
    assertEqual(badFrame.payload.ok, false, '下游错误 spawn token 应被拒')
    assertEqual(await withTimeout(bad.closed, 3_000, '下游拒绝后关闭'), 1008, '下游拒绝关闭码')
    step('代理下游拒绝错误 token', `reason=${badFrame.payload.reason}`)

    const restart = await controller.restartRuntime()
    assertEqual(restart.ok, true, '远程重启请求应被受理')
    assertEqual(controller.getStatus().phase, 'reconnecting', 'ack 后进 reconnecting')
    assertEqual(state.localRestarts, 0, 'remote 活跃时的重启不得回落本机')
    const exit = await withTimeout(remote.exit, 10_000, '远端受控退出')
    assertEqual(exit.code, SHARED.REMOTE_RESTART_EXIT_CODE, '远端受控退出码')
    step('runtime.restart 受理 + 远端受控退出', `ack ok phase=reconnecting exit=${exit.code}`)

    // 探针扮演 server 侧 supervisor：同端口拉起新实例（runtimeId 变化 = 重启完成感知锚）
    await bootRuntime(cleanup, { port: remote.port, remoteToken: remote.remoteToken, runtimeId: 'remote-rt-B' })
    await waitFor(() => connectedTo(controller, 'remote-rt-B'), { timeoutMs: 30_000, label: '重连到新实例' })
    assertEqual(state.migrations, 1, 'remote 内重连往返不得再次触发迁移（不重载窗口）')
    // 下游保持连接（上游断开不关下游——renderer 的 core ws-client 对关闭码置 failed
    // 且不自动重连），重连后透传对下游恢复
    assertEqual(good.ws.readyState, 1, '下游跨上游重启保持 OPEN')
    good.ws.send(JSON.stringify({ type: 'session.list', id: 'rpc-2', payload: {} }))
    const reply2 = await nextFrame(good.ws, { type: 'session.list', label: '重连后 RPC 回包' })
    assertEqual(reply2.id, 'rpc-2', '重连后透传对下游恢复（回包 id 回填）')
    step('重连到新实例', `runtimeId=${controller.getStatus().hostInfo.runtimeId} migrations=${state.migrations}`)

    await controller.disconnect()
    assertEqual(controller.getStatus().phase, 'idle', '断开后 phase')
    assertEqual(Object.keys(controller.getStatus()).join(','), 'phase', '断开后状态快照只剩 phase（无 target/hostInfo 残留）')
    assertEqual(state.migrations, 2, '断开应触发迁回（离开 remote → 窗口重载）')
    assert(!(await canConnect(decorated.port)), '断开后代理端口应关闭')
    assertEqual(controller.decorateSnapshot(local), local, '断开后快照恢复原样返回同一引用')
    assert(controller.snapshotDecorator() === null, '断开后 send 装饰器恢复 null')
    good.ws.close()
    step('断开', 'phase=idle migrations=2 proxy closed local 零变化')

    // 存档往返：同目录新建 store 重载（解密分支只在重载时执行，单实例探针覆盖不到——
    // safeStorage 替身不可往返时这里报「解密失败」读回 0 条）
    const reloaded = new RemoteHostStore({ safeStorage, dataDir })
    assertEqual(reloaded.listViews().length, 1, '存档重载读回记录数')
    assertEqual(reloaded.get(views[0].id).token, remote.remoteToken, '存档重载后 token 与连接时一致')
    step('存档重载', `records=${reloaded.listViews().length}`)
  },

  async 'first-connect-failures'(cleanup) {
    const { controller, store, events, state } = makeController(cleanup)
    const local = { ...LOCAL_SNAPSHOT }

    const remote = await bootRuntime(cleanup)
    const rejected = await controller.connect({ kind: 'direct', host: '127.0.0.1', port: remote.port, token: hex64(), save: true })
    assertEqual(rejected.ok, false, '错误 token 首连应失败')
    assertEqual(rejected.failure, 'auth-rejected', '错误 token 失败分类')
    assertEqual(lastStatus(events).failure.kind, 'auth-rejected', 'failed 推送带 failure.kind')
    assertEqual(store.listViews().length, 0, '首连失败不落存档')
    assertEqual(state.migrations, 0, '首连即失败从未迁入，不触发迁移')
    assertEqual(controller.decorateSnapshot(local), local, 'failed 态快照原样（local 现状）')
    step('auth-rejected', `detail=${rejected.detail}`)

    const timedOut = await controller.connect({ kind: 'direct', host: '127.0.0.1', port: await silentPort(cleanup), token: hex64() })
    assertEqual(timedOut.failure, 'timeout', '无响应端口失败分类')
    step('timeout', `detail=${timedOut.detail}`)

    const newer = await stubServer(cleanup, { protocolVersion: 2 })
    const newerOutcome = await controller.connect({ kind: 'direct', host: '127.0.0.1', port: newer.port, token: hex64() })
    assertEqual(newerOutcome.failure, 'version-incompatible', 'server 协议版本不等的失败分类')
    const old = await stubServer(cleanup, { protocolVersion: null })
    const oldOutcome = await controller.connect({ kind: 'direct', host: '127.0.0.1', port: old.port, token: hex64() })
    assertEqual(oldOutcome.failure, 'version-incompatible', '旧 server（无 protocolVersion）失败分类')
    step('version-incompatible', `newer: ${newerOutcome.detail}`)

    const garbage = await stubServer(cleanup, { reply: { type: 'pong' } })
    const protocolError = await controller.connect({ kind: 'direct', host: '127.0.0.1', port: garbage.port, token: hex64() })
    assertEqual(protocolError.failure, 'protocol-error', '首帧非 auth.result 的失败分类')
    step('protocol-error', `detail=${protocolError.detail}`)

    const closed = await controller.connect({ kind: 'direct', host: '127.0.0.1', port: await freePort(), token: hex64() })
    assertEqual(closed.failure, 'closed', '连接被拒失败分类')
    step('closed', `detail=${closed.detail}`)

    await new Promise((resolve) => setTimeout(resolve, 1_500))
    assertEqual(newer.connections, 1, 'version-incompatible 后不进重连退避（新版本 stub 只收到首连一次）')
    assertEqual(old.connections, 1, '旧 server 形态同样不进重连退避')
    assertEqual(controller.getStatus().phase, 'failed', '终态 failed')
    assertEqual(state.localRestarts, 0, '首连失败路径不得触发本机重启')
    assertEqual(state.migrations, 0, '全部首连失败不触发迁移')
  },

  async 'reconnect-backoff-terminal'(cleanup) {
    const { controller, store, events, state } = makeController(cleanup)
    const local = { ...LOCAL_SNAPSHOT }
    let current = await bootRuntime(cleanup)
    const remote = current
    const view = store.save({ name: 'probe', host: '127.0.0.1', port: remote.port, token: remote.remoteToken })
    const outcome = await controller.connect({ kind: 'record', subagentId: view.id })
    assertEqual(outcome.ok, true, '按存档连')
    assertEqual(controller.getStatus().hostInfo.runtimeId, 'remote-rt-A', '按存档连 hostInfo')
    assert(typeof store.get(view.id).lastConnectedAt === 'number', '连上后回写 lastConnectedAt')

    current.kill()
    await waitFor(() => lastStatus(events)?.phase === 'reconnecting' && lastStatus(events)?.reconnectAttempt >= 3, { timeoutMs: 10_000, label: '退避第 3 次尝试' })
    const attempts = statusPushes(events).filter((p) => p.phase === 'reconnecting').map((p) => p.reconnectAttempt)
    assert(attempts[0] === 1 && attempts.at(-1) >= 3, `重连 attempt 应从 1 递增（实际 ${attempts.join(',')}）`)
    assertEqual(state.migrations, 1, '重连中不触发迁移')
    step('断线退避', `attempts=${attempts.join(',')}`)

    const duringOutage = controller.decorateSnapshot(local)
    assertEqual(duringOutage.mode, 'remote-proxy', '上游断开期间快照仍为 remote-proxy（代理端口持续可用）')
    const proxyPort = duringOutage.port
    assert(await canConnect(proxyPort), '代理 server 不随上游断开而停（下游重连目标稳定）')
    assert(!(await canConnect(remote.port)), 'runtime 端口已无监听')
    step('上游已死、代理仍监听', `proxyPort=${proxyPort}`)

    const restartDuringReconnect = await controller.restartRuntime()
    assertEqual(restartDuringReconnect.ok, false, '重连中（上游未就绪）远端重启应显式失败')
    assertEqual(state.localRestarts, 0, '重连中重启不得回落本机重启')
    step('重连中重启不回落本机', restartDuringReconnect.detail)

    const downstream = downstreamHandshake(proxyPort)
    const frame = await downstream.result
    assertEqual(frame.payload.ok, true, '上游未就绪期间下游仍可用 spawn token 握手')
    downstream.ws.send(JSON.stringify({ type: 'session.list', id: 'pending-1', payload: {} }))
    const unavailable = await nextFrame(downstream.ws, { type: 'error', label: 'upstream_unavailable 回包' })
    assertEqual(unavailable.type, 'error', '上游未就绪的带 id RPC 应回 error envelope')
    assertEqual(unavailable.id, 'pending-1', 'error envelope id 回填')
    assertEqual(unavailable.payload.code, 'upstream_unavailable', '错误码')
    step('上游未就绪 RPC 显式失败', `code=${unavailable.payload.code}`)

    current = await bootRuntime(cleanup, { port: remote.port, remoteToken: remote.remoteToken, runtimeId: 'remote-rt-B' })
    await waitFor(() => connectedTo(controller, 'remote-rt-B'), { timeoutMs: 30_000, label: '重连到新实例' })
    assertEqual(state.migrations, 1, '重连成功不触发迁移')
    step('重连到新实例', 'runtimeId=remote-rt-B')

    // 存档 token 轮换：server 侧换 token（remote-access.json 热读）+ 客户端存档换 token，重连自动用新凭据。
    // 先改存档再拉起 server：拉起后 controller 的任一次重连尝试都必须已能取到新 token。
    current.kill()
    const rotated = hex64()
    store.save({ id: view.id, name: 'probe', host: '127.0.0.1', port: remote.port, token: rotated })
    current = await bootRuntime(cleanup, { port: remote.port, remoteToken: rotated, runtimeId: 'remote-rt-C' })
    await waitFor(() => connectedTo(controller, 'remote-rt-C'), { timeoutMs: 30_000, label: '轮换 token 后重连' })
    step('存档 token 轮换热生效', 'runtimeId=remote-rt-C')

    // 终态：server 换了存档不知道的 token → 重连遇 auth-rejected → failed（重连不可能收敛，不无限重试）
    current.kill()
    await bootRuntime(cleanup, { port: remote.port, remoteToken: hex64(), runtimeId: 'remote-rt-D' })
    await waitFor(() => controller.getStatus().phase === 'failed', { timeoutMs: 30_000, label: 'auth-rejected 终态' })
    assertEqual(controller.getStatus().failure.kind, 'auth-rejected', '已建立会话重连被拒的失败分类')
    assertEqual(state.migrations, 2, '已建立会话的终态失败应迁回（离开 remote → 窗口重载）')
    assert(!(await canConnect(proxyPort)), '终态失败后代理端口关闭')
    assertEqual(controller.decorateSnapshot(local), local, '终态失败后快照恢复原样')
    step('auth-rejected 终态 + 迁回', `migrations=${state.migrations}`)
  },

  async 'restart-local-delegation'(cleanup) {
    const ok = makeController(cleanup)
    const outcome = await ok.controller.restartRuntime()
    assertEqual(outcome.ok, true, 'local 态重启结果')
    assertEqual(ok.state.localRestarts, 1, 'local 态重启委托本机一次')
    assertEqual(ok.controller.getStatus().phase, 'idle', 'local 态重启不改变远程连接相位')
    step('local 态委托本机重启')

    const failing = makeController(cleanup, { restartLocalRuntime: async () => { throw new Error('spawn failed') } })
    const failed = await failing.controller.restartRuntime()
    assertEqual(failed.ok, false, '本机重启失败应透传 ok:false')
    assert(failed.detail.includes('spawn failed'), `detail 应带本机真因（实际 ${failed.detail}）`)
    step('本机重启失败透传', failed.detail)
  },

  async 'rtt-ping'(cleanup) {
    const { controller, events } = makeController(cleanup)
    const remote = await bootRuntime(cleanup)
    const outcome = await controller.connect({ kind: 'direct', host: '127.0.0.1', port: remote.port, token: remote.remoteToken })
    assertEqual(outcome.ok, true, '首连')
    await waitFor(() => typeof controller.getStatus().rttMs === 'number', { timeoutMs: 5_000, label: '首个 RTT 样本' })
    const rtt = controller.getStatus().rttMs
    assert(rtt >= 0 && rtt < 5_000, `rttMs 应为合理非负数（实际 ${rtt}）`)
    // 纯 RTT 推送按 ~5s 节流（生产常量，不可注入）：首个样本落在本连接触发的相位推送之后，须等过节流窗
    await waitFor(() => statusPushes(events).some((p) => typeof p.rttMs === 'number'), { timeoutMs: 10_000, label: 'RTT 状态推送' })
    step('RTT 心跳', `rttMs=${rtt}`)
    await controller.disconnect()
    assert(controller.getStatus().rttMs === undefined, '断开后 rttMs 清空')
  },
}

const probe = probes[subcommand]
if (!probe) {
  console.error(`未知子命令：${subcommand}`)
  process.exit(2)
}

await runProbe(`controller-e2e/${subcommand}`, async (cleanup) => {
  await probe(cleanup)
})
