import { chmodSync, mkdirSync, rmSync } from 'node:fs'
import { createConnection, createServer, type Socket } from 'node:net'
import { dirname } from 'node:path'
import { createHash } from 'node:crypto'
import { getIpcEndpoint } from '../../../../packages/runtime/src/infra/subagent-control/endpoint/index.js'
import { getProcessTreeOps } from '../supervisor/process-tree/index.js'
import { HolderController } from './controller.js'
import { PidFileWriter } from './pid-file.js'
import { HOLDER_BUFFER_MAX_BYTES, parseClientFrame, parseEnterFerry, type RuntimeConnection } from './protocol.js'

interface HolderArgs { // oe-exempt:20261201:framework:holder 启动参数契约，单实现为当前 argv 解析器
  socket: string
  pidFile: string
  dataDir: string
}

const ARGV_STEP = 2
const ARGV_PREFIX_LENGTH = 2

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
  const raw = process.env.HOLDER_BUFFER_MAX_BYTES
  if (raw === undefined) return HOLDER_BUFFER_MAX_BYTES
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error('HOLDER_BUFFER_MAX_BYTES must be a positive integer')
  return value
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(ARGV_PREFIX_LENGTH))
  const endpoint = getIpcEndpoint()
  endpoint.assertAddressLength(args.socket)
  mkdirSync(dirname(args.pidFile), { recursive: true })
  // 权限收敛（C-proc-31 / G3-C9-4）：路径权限不依赖进程 umask。同用户信任边界成立的前提
  // 是「别的用户进不来」——umask 0 时 run 目录与 socket 会成 777，同机任意用户可连 holder。
  if (endpoint.leavesFileResidue) chmodSync(dirname(args.pidFile), 0o700)
  const pidFile = new PidFileWriter(args.pidFile)
  const controller = new HolderController({ holderPid: process.pid, socketPath: args.socket,
    appVersion: process.env.TAIJI_APP_VERSION ?? 'unknown',
    piBinarySha256: process.env.TAIJI_PI_BINARY_SHA256 ?? createHash('sha256').update('').digest('hex'),
    mainPid: process.env.TAIJI_MAIN_PID === undefined ? undefined : Number(process.env.TAIJI_MAIN_PID),
    maxBufferedBytes: bufferLimit(), tree: getProcessTreeOps(), pidFile,
    onShutdownComplete: () => {
      server.close()
          process.exit(process.exitCode ?? 0)
    },
  })
  let controlBuffer = ''
  process.stdin.on('data', (chunk: Buffer) => {
    controlBuffer += chunk.toString('utf8')
    let newline = controlBuffer.indexOf('\n')
    while (newline >= 0) {
      const line = controlBuffer.slice(0, newline)
      controlBuffer = controlBuffer.slice(newline + 1)
      const frame = parseEnterFerry(line)
      if (!frame) {
        process.stderr.write('[holder] invalid stdin control frame\n')
        process.exitCode = 1
        process.stdin.destroy()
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
    if (endpoint.leavesFileResidue) { try { chmodSync(args.socket, 0o600) } catch { /* best-effort：文件可能已被替换 */ } }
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
