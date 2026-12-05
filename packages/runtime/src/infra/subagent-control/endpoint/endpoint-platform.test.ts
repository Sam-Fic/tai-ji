/**
 * IPC endpoint 平台选择单测（createIpcEndpoint 平台分派 + getIpcEndpoint 单例 + named-pipe
 * 地址公式 + unix-socket 地址公式 / 104 字节门禁 / probe 真实回环）。
 *
 * 被测缺口：createIpcEndpoint 的 win32 / 不支持平台分支、getIpcEndpoint 单例语义、
 * named-pipe 的 stableDataDirKey 哈希地址 / probe / assertAddressLength、unix-socket 的
 * probeSocketAlive / addressFor / assertAddressLength 此前零覆盖。
 *
 * 形态：同进程 UDS 回环（tmp 目录真 listen，mkdtemp 自建自删；holder-socket 同判，主组可承载）
 * + 事件断言，无 sleep 盲等、无真实挂钟窗。
 *
 * 运行：cd packages/runtime && npx vitest run src/infra/subagent-control/endpoint/endpoint-platform.test.ts
 */
import { afterEach, describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import * as net from 'node:net'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createIpcEndpoint, getIpcEndpoint } from './index.js'
import { namedPipeEndpoint } from './named-pipe.js'
import { UNIX_SOCKET_PATH_MAX_BYTES, probeSocketAlive, unixSocketEndpoint } from './unix-socket.js'

describe('createIpcEndpoint（唯一平台选择点）', () => {
  it('darwin / linux → unix socket 端点；win32 → named pipe 端点', () => {
    expect(createIpcEndpoint('darwin')).toBe(unixSocketEndpoint)
    expect(createIpcEndpoint('linux')).toBe(unixSocketEndpoint)
    expect(createIpcEndpoint('win32')).toBe(namedPipeEndpoint)
  })

  it('不支持的平台 → 显式抛错（fail-fast，不静默降级）', () => {
    expect(() => createIpcEndpoint('sunos')).toThrow('unsupported IPC endpoint platform: sunos')
  })
})

describe('getIpcEndpoint（单例）', () => {
  it('重复调用返回同一实例（当前平台端点，进程内只装配一次）', () => {
    const first = getIpcEndpoint()
    const second = getIpcEndpoint()
    expect(second).toBe(first)
    expect(first).toBe(createIpcEndpoint(process.platform))
  })
})

describe('namedPipeEndpoint（win32 地址公式）', () => {
  it('addressFor(dataDir, family)：地址 = 固定前缀 + sha256(dataDir) 前 8 位（同目录稳定、异目录不同）', () => {
    const keyA = createHash('sha256').update('/data/dir-a').digest('hex').slice(0, 8)
    const keyB = createHash('sha256').update('/data/dir-b').digest('hex').slice(0, 8)

    expect(namedPipeEndpoint.addressFor('/data/dir-a', 'main')).toBe(`\\\\.\\pipe\\taiji-main-${keyA}`)
    // 同一 dataDir 重复推导稳定（哈希输入 = dataDir 原文，无时间/随机因子）
    expect(namedPipeEndpoint.addressFor('/data/dir-a', 'main')).toBe(namedPipeEndpoint.addressFor('/data/dir-a', 'main'))
    expect(namedPipeEndpoint.addressFor('/data/dir-b', 'main')).toBe(`\\\\.\\pipe\\taiji-main-${keyB}`)
    expect(keyA).not.toBe(keyB)
  })

  it('addressFor 携带 instanceKey 时跳过哈希，键原文入地址（同 dataDir 多实例并存）', () => {
    expect(namedPipeEndpoint.addressFor('/data/dir-a', 'main', 'inst-9')).toBe('\\\\.\\pipe\\taiji-main-inst-9')
  })

  it('probe 恒 false（win32 命名管道无文件残留可探）；assertAddressLength 对任意地址不设限（管道名无 unix 路径长度约束）', async () => {
    await expect(namedPipeEndpoint.probe()).resolves.toBe(false)
    expect(() => namedPipeEndpoint.assertAddressLength()).not.toThrow()
  })

  it('leavesFileResidue=false（named pipe 是内核对象名，监听结束无文件残留需清扫）', () => {
    expect(namedPipeEndpoint.leavesFileResidue).toBe(false)
  })
})

describe('unixSocketEndpoint（darwin / linux 地址公式与长度门禁）', () => {
  it('addressFor：地址 = dataDir/run/<family>.sock；携带 instanceKey 追加 -<key>；空串键等同缺省（地址回到跨重启稳定形态）', () => {
    expect(unixSocketEndpoint.addressFor('/data/qa', 'holder')).toBe(join('/data/qa', 'run', 'holder.sock'))
    expect(unixSocketEndpoint.addressFor('/data/qa', 'holder', 'inst-7')).toBe(join('/data/qa', 'run', 'holder-inst-7.sock'))
    expect(unixSocketEndpoint.addressFor('/data/qa', 'holder', '')).toBe(join('/data/qa', 'run', 'holder.sock'))
  })

  it('leavesFileResidue=true（socket 文件监听结束后残留在磁盘，需清扫）', () => {
    expect(unixSocketEndpoint.leavesFileResidue).toBe(true)
  })

  it('assertAddressLength：104 字节边界放行；105 字节抛错并携带字节数与恢复指引', () => {
    const atLimit = '/' + 'a'.repeat(UNIX_SOCKET_PATH_MAX_BYTES - 1)
    expect(Buffer.byteLength(atLimit, 'utf8')).toBe(UNIX_SOCKET_PATH_MAX_BYTES)
    expect(() => unixSocketEndpoint.assertAddressLength(atLimit)).not.toThrow()

    const overLimit = atLimit + 'b'
    expect(() => unixSocketEndpoint.assertAddressLength(overLimit)).toThrow(/socket path too long for unix domain socket/)
    expect(() => unixSocketEndpoint.assertAddressLength(overLimit)).toThrow(new RegExp(`${UNIX_SOCKET_PATH_MAX_BYTES + 1} bytes > ${UNIX_SOCKET_PATH_MAX_BYTES}`))
    expect(() => unixSocketEndpoint.assertAddressLength(overLimit)).toThrow(/Recovery:/)
  })

  it('assertAddressLength 按字节计而非字符数：61 个 CJK 字符（183 字节）超限抛错', () => {
    const cjkPath = '测' + '南'.repeat(60)
    expect(cjkPath.length).toBe(61)
    expect(Buffer.byteLength(cjkPath, 'utf8')).toBe(183)
    expect(() => unixSocketEndpoint.assertAddressLength(cjkPath)).toThrow(/183 bytes > 104/)
  })
})

describe.skipIf(process.platform === 'win32')('probeSocketAlive / unixSocketEndpoint.probe（同进程 UDS 回环）', () => {
  let liveDir: string | null = null
  let liveServer: net.Server | null = null

  afterEach(async () => {
    if (liveServer) await new Promise<void>((resolve) => liveServer!.close(() => resolve()))
    if (liveDir) await rm(liveDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    liveServer = null
    liveDir = null
  })

  /** 在自建 tmp 目录起真 UDS 监听，listen 回调即完成信号（不轮询）；mkdtemp 自建自删。 */
  async function startLiveServer(onConnection: (socket: net.Socket) => void): Promise<string> {
    liveDir = await mkdtemp(join(tmpdir(), 'ipc-endpoint-probe-'))
    const sockPath = join(liveDir, 'probe.sock')
    await new Promise<void>((resolve, reject) => {
      const server = net.createServer(onConnection)
      liveServer = server
      server.once('error', reject)
      server.listen(sockPath, () => resolve())
    })
    return sockPath
  }

  it('存在活跃监听者 → probe true（connect 事件即探活完成信号；端点方法与具名导出同源同判）', async () => {
    const sockPath = await startLiveServer(() => {})
    await expect(unixSocketEndpoint.probe(sockPath)).resolves.toBe(true)
    await expect(probeSocketAlive(sockPath)).resolves.toBe(true)
  })

  it('路径不存在 → probe false（error 事件即「无监听者」判定，ENOENT 不冒泡为异常）', async () => {
    liveDir = await mkdtemp(join(tmpdir(), 'ipc-endpoint-probe-'))
    await expect(unixSocketEndpoint.probe(join(liveDir, 'missing.sock'))).resolves.toBe(false)
  })

  it('连接建立后立即被服务端销毁 → 结论仍为 true（settled 守卫：首个事件定论，不被后续 error 翻转/挂起）', async () => {
    const sockPath = await startLiveServer((conn) => conn.destroy())
    await expect(probeSocketAlive(sockPath)).resolves.toBe(true)
  })
})
