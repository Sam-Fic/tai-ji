/**
 * T1（acceptance.md case 表）：真机——holder 以旧 main 形态（stderr 管道）由探针 spawn，
 * 探针关闭读端（等价旧 main 退出、读端被内核关闭），经 socket spawn pi-sim 并令其写
 * stderr → holder 转发写入已死管道（controller.ts onStderr：先 process.stderr.write，
 * 以 `stderr` 帧为写入已发生的确定性信号）→ holder 仍存活且后续 hello 应答 hello-ok。
 *
 * 绿信号：stderr-eof-survived=ok + hello-after-stderr-write=ok（exit 0）。
 * pre-fix 形态（无守卫 bundle）下 EPIPE 未捕获异常会让 holder 在 stderr 帧后数个事件
 * 循环轮转内 exit 1——本探针的后续帧等待即红（红→绿信号）。
 * env 卫生：数据目录为探针自建 tmp（selfCleanEnv），不触碰真实 ~/.taiji。
 */
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { cleanup, isAlive, selfCleanEnv, until, waitExit } from './lib/probe-env.mjs'
import { buildHolderBundle, electronBinary } from './lib/probe-build.mjs'
import { HolderRpc, PI_SIM_PATH, spawnHolder, waitHolderReady } from './lib/probe-holder.mjs'

const STDERR_MARKER = 'PROBE-EOF-STDERR-MARKER'

async function run() {
  const dataDir = selfCleanEnv('holder-stderr-eof-probe-')
  const socketPath = join(dataDir, 'holder.sock')
  const pidFilePath = join(dataDir, 'holder.json')
  const bundle = buildHolderBundle()
  const child = spawnHolder({ bundle, socketPath, pidFilePath, dataDir, electronBin: electronBinary() })
  const holderPid = child.pid
  let rpc

  try {
    await waitHolderReady(child, pidFilePath)

    // 等价旧 main 退出：读端在探针进程内（child.stderr），销毁 = 内核关闭读端。
    child.stderr.destroy()

    rpc = await HolderRpc.connect(socketPath)
    const before = await rpc.hello({ timeoutMs: 10_000 })
    if (before.holderPid !== holderPid) throw new Error(`hello-ok holderPid ${before.holderPid} != child pid ${holderPid}`)

    const spawned = await rpc.request(
      {
        type: 'spawn',
        sessionId: 'sess_probe_stderr_eof_0001',
        cmd: electronBinary(),
        args: [PI_SIM_PATH],
        cwd: dataDir,
        env: { ELECTRON_RUN_AS_NODE: '1' },
        sessionLogPath: join(dataDir, 'ext-sessions', 'sess_probe_stderr_eof_0001', 'logs', 'tee.log'),
      },
      (f) => f.type === 'spawned',
      { timeoutMs: 20_000, label: 'spawned ack' },
    )
    const { instanceId } = spawned

    // 令 pi-sim 写 stderr → holder onStderr：process.stderr.write（写入已死管道）+
    // attachedTo.send(stderr 帧)。收到该帧 = 写入已发生的确定性信号。
    rpc.send({ type: 'stdin', instanceId, data: `${JSON.stringify({ type: 'write-stderr', text: `${STDERR_MARKER}\n` })}\n` })
    await rpc.nextFrame(
      (f) => f.type === 'stderr' && f.instanceId === instanceId && f.text.includes(STDERR_MARKER),
      { timeoutMs: 15_000, label: 'stderr frame (forward into dead pipe happened)' },
    )

    // 事件驱动给 EPIPE error 发射留出通道（不盲等固定时长）：pi-sim 退出 → holder
    // 逐层回收并回 exit 帧——pre-fix 形态下 holder 活不到这一步。
    rpc.send({ type: 'stdin', instanceId, end: true })
    await rpc.nextFrame((f) => f.type === 'exit' && f.instanceId === instanceId,
      { timeoutMs: 20_000, label: 'instance exit frame (holder still dispatching frames)' })

    if (!isAlive(holderPid)) throw new Error('holder process died after writing into dead stderr pipe')
    const after = await rpc.hello({ timeoutMs: 10_000 })
    if (after.holderPid !== holderPid) throw new Error('hello-ok after stderr write mismatched holderPid')

    console.log('stderr-eof-survived=ok')
    console.log('hello-after-stderr-write=ok')

    // 收尾：生命线 EOF → holder 走 beginShutdown 正常退出链（pid/socket 自清）。
    rpc.close()
    child.stdin.end()
    await waitExit(child, { timeoutMs: 20_000, label: 'holder shutdown after stdin EOF' })
    await until(() => !existsSync(pidFilePath), { timeoutMs: 5_000, label: 'pid file removed on shutdown' })
    return 0
  } catch (error) {
    console.error(`PROBE-FAIL: ${error instanceof Error ? error.message : String(error)}`)
    console.error(`facts: holderAlive=${isAlive(holderPid)} childExitCode=${child.exitCode} childSignal=${child.signalCode}`)
    return 1
  } finally {
    if (isAlive(holderPid)) {
      try { child.kill('SIGTERM') } catch { /* 已退出 */ }
    }
    rpc?.close()
    await until(() => !isAlive(holderPid), { timeoutMs: 5_000, label: 'holder reaped on cleanup' }).catch(() => {})
    cleanup(dataDir)
  }
}

process.exit(await run())
