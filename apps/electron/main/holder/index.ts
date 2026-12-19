import { chmodSync, mkdirSync, rmSync } from 'node:fs'
import { createConnection, createServer, type Socket } from 'node:net'
import { dirname } from 'node:path'
import { createHash } from 'node:crypto'
import { getIpcEndpoint } from '@taiji/shared/ipc-endpoint'
import { APP_VERSION_ENV, PI_BINARY_SHA256_ENV, MAIN_PID_ENV, HOLDER_BUFFER_MAX_BYTES_ENV } from '@taiji/shared'
import { getProcessTreeOps } from '../supervisor/process-tree/index.js'
import { HolderController } from './controller.js'
import { PidFileWriter } from './pid-file.js'
import { installStdioErrorGuard } from './stdio-guard.js'
import { HOLDER_BUFFER_MAX_BYTES, parseClientFrame, parseEnterFerry, type RuntimeConnection } from './protocol.js'

interface HolderArgs { // oe-exempt:20261201:framework:holder 启动参数契约，单实现为当前 argv 解析器
  socket: string
  pidFile: string
  dataDir: string
}

const ARGV_STEP = 2
const ARGV_PREFIX_LENGTH = 2
// 权限收敛常量（C-proc-33 / G3-C9-4）：run 目录与 socket 仅属主可进/可连，不依赖 umask。
const RUN_DIR_MODE = 0o700
const SOCKET_MODE = 0o600

function parseArgs(argv: string[]): HolderArgs {
  const values = new Map<string, string>()
  for (let i = 0; i < argv.length; i += ARGV_STEP) {
    const key = argv[i]
    const value = argv[i + 1]
    if (!key?.startsWith('--') || value === undefined) throw new Error('usage: --socket <path> --pid-file <path> --data-dir <dir>')
    values.set(key.slice(ARGV_PREFIX_LENGTH), value)
  }
  const socket = values.get('socket')
  const pidFile = values.get('pid-file')
  const dataDir = values.get('data-dir')
  if (!socket || !pidFile || !dataDir) throw new Error('usage: --socket <path> --pid-file <path> --data-dir <dir>')
  return { socket, pidFile, dataDir }
}

function bufferLimit(): number {
  // TAIJI_ 前缀是硬性要求：main spawn holder 经 buildOutboundChildEnv 出站白名单，非
  // TAIJI_ 前缀键被剥除——旋钮必须能从产品 spawn 链透传（溢出实测/降容运维入口）。
  const raw = process.env[HOLDER_BUFFER_MAX_BYTES_ENV]
  if (raw === undefined) return HOLDER_BUFFER_MAX_BYTES
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`${HOLDER_BUFFER_MAX_BYTES_ENV} must be a positive integer`)
  return value
}

async function main(): Promise<void> {
  // 守卫 A（诊断流失败 ≠ 进程失败）：必须先于任何 stderr 写点安装——升级渡口交接后
  // stderr 读端随旧 main 消失，首个未守卫的 stderr 写即 EPIPE exit 1。
  installStdioErrorGuard(process.stdout)
  installStdioErrorGuard(process.stderr)
  const args = parseArgs(process.argv.slice(ARGV_PREFIX_LENGTH))
  const endpoint = getIpcEndpoint()
  endpoint.assertAddressLength(args.socket)
  mkdirSync(dirname(args.pidFile), { recursive: true })
  // 权限收敛（C-proc-33 / G3-C9-4）：路径权限不依赖进程 umask。同用户信任边界成立的前提
  // 是「别的用户进不来」——umask 0 时 run 目录与 socket 会成 777，同机任意用户可连 holder。
  if (endpoint.leavesFileResidue) chmodSync(dirname(args.pidFile), RUN_DIR_MODE)
  const pidFile = new PidFileWriter(args.pidFile)
  const controller = new HolderController({ holderPid: process.pid, socketPath: args.socket,
    appVersion: process.env[APP_VERSION_ENV] ?? 'unknown',
    piBinarySha256: process.env[PI_BINARY_SHA256_ENV] ?? createHash('sha256').update('').digest('hex'),
    mainPid: process.env[MAIN_PID_ENV] === undefined ? undefined : Number(process.env[MAIN_PID_ENV]),
    maxBufferedBytes: bufferLimit(), tree: getProcessTreeOps(), pidFile,
    onShutdownComplete: () => {
      server.close()
      process.exit(process.exitCode ?? 0)
    },
  })
  let controlBuffer = ''
  // 非法控制帧后的通道停用开关。绝不 destroy stdin：'end' 是 main 死亡的唯一判死信号
  // （EOF 生命线，G9「main 崩溃杀光」契约），destroy 后 'end' 永不发射，main 崩溃时
  // holder 与全部 pi 成永久孤儿。非法帧 = 唯一合法写者（main）的协议破坏，记错误 + 停用
  // 渡口通道（后续帧忽略）保生命线完整；holder 正常职能（spawn/转发/接回）不受影响。
  let controlChannelDisabled = false
  process.stdin.on('data', (chunk: Buffer) => {
    if (controlChannelDisabled) return
    controlBuffer += chunk.toString('utf8')
    let newline = controlBuffer.indexOf('\n')
    while (newline >= 0) {
      const line = controlBuffer.slice(0, newline)
      controlBuffer = controlBuffer.slice(newline + 1)
      const frame = parseEnterFerry(line)
      if (!frame) {
        process.stderr.write('[holder] invalid stdin control frame; ferry channel disabled (stdin EOF lifeline preserved)\n')
        controlChannelDisabled = true
        return
      }
      const outcome = controller.enterFerry(frame)
      if (!outcome.ok) process.stderr.write(`[holder] enter-ferry ${outcome.code}\n`)
      newline = controlBuffer.indexOf('\n')
    }
  })
  process.stdin.on('end', () => controller.stdinEof())
  // 外部终止信号（dev 装配器的进程组转发 / 系统 shutdown）→ 与 EOF 同一收尾出口。
  // 不注册 handler 时 Node 默认处置直接杀进程，pid 文件与 socket 残留会违反
  // 「holder 自退前自行删除」契约（主仓 main-new 的启动处置因此要多走一轮
  // 身份门 + kill 链）。
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.on(signal, () => controller.shutdownBySignal())
  }

  // 单实例守护（P7）：pid 文件丢失（用户删 / 回滚残留）时不能靠 unlink 换 socket 抢占——
  // 旧 holder 仍活着且持有 pi，新 holder 把 socket 换走后旧 holder 变成连不上也收不到
  // EOF 的残留（双 holder）。监听前先探旧地址：能连上 = 已有活 holder，本进程拒绝启动；
  // 连不上（ECONNREFUSED / ENOENT）= 死进程遗物，删掉再监听。
  await assertNoLiveHolder(args.socket, endpoint.leavesFileResidue)

  const server = createServer((socket: Socket) => {
    let pending = ''
    const connection: RuntimeConnection = { send(frame) { socket.write(`${JSON.stringify(frame)}\n`) } }
    socket.on('data', (chunk: Buffer) => {
      pending += chunk.toString('utf8')
      let newline = pending.indexOf('\n')
      while (newline >= 0) {
        const line = pending.slice(0, newline)
        pending = pending.slice(newline + 1)
        let frame: ReturnType<typeof parseClientFrame>
        try { frame = parseClientFrame(line) } catch (error) {
          connection.send({ type: 'error', code: 'HOLDER_INVALID_FRAME', message: error instanceof Error ? error.message : String(error) })
          newline = -1
          break
        }
        if (!frame) connection.send({ type: 'error', code: 'HOLDER_UNKNOWN_FRAME', message: 'unknown or malformed frame' })
        else {
          try { controller.handle(connection, frame) } catch (error) {
            connection.send({ type: 'error', code: 'HOLDER_INVALID_FRAME', message: error instanceof Error ? error.message : String(error) })
          }
        }
        newline = pending.indexOf('\n')
      }
    })
    socket.on('error', error => process.stderr.write(`[holder] socket error: ${error.message}\n`))
    socket.on('close', () => controller.connectionClosed(connection))
  })
  server.on('error', error => {
    process.stderr.write(`[holder] listen error: ${error.message}\n`)
    pidFile.remove()
    process.exit(1)
  })
  server.listen(args.socket, () => {
    // socket 文件由内核创建，同样受 umask 影响；监听成功后再收敛为仅属主可连接。
    if (endpoint.leavesFileResidue) {
      try { chmodSync(args.socket, SOCKET_MODE) } catch (error) { process.stderr.write(`[holder] socket chmod failed (best-effort): ${String(error)}\n`) }
    }
    controller.initialize()
  })
}

/** 已有活监听 → 抛 HOLDER_INSTANCE_BUSY；否则清掉死进程残留地址。 */
async function assertNoLiveHolder(socketPath: string, leavesFileResidue: boolean): Promise<void> {
  const live = await new Promise<boolean>((resolve) => {
    const probe = createConnection(socketPath)
    probe.once('connect', () => { probe.destroy(); resolve(true) })
    probe.once('error', () => { probe.destroy(); resolve(false) })
  })
  if (live) throw new Error('HOLDER_INSTANCE_BUSY')
  if (leavesFileResidue) rmSync(socketPath, { force: true })
}

main().catch(error => {
  process.stderr.write(`[holder] ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`)
  process.exit(1)
})
