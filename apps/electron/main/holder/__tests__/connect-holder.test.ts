/**
 * connectHolder 收口语义单测（dmg-r1-2 回归）。
 *
 * 被测缺口：request 只等单一 reply.type 且 promise 无 reject 通道——attach-rejected 帧
 * 不匹配等待者被静默丢弃、socket close/error 不接 pending，await connection.attach()
 * 永不收口 → main 启动链挂死。本文件经**真实 net 服务器 + 真实 connectHolder** 验证：
 * ① 任意 reply 帧即收口（attach-rejected 可分诊，startup-disposition 拒绝分支不再是死代码）；
 * ② 对端断连 → pending 显式 reject（失败可见，不再无限等待）。
 *
 * 运行：cd apps/electron/main && npx vitest run holder/__tests__/connect-holder.test.ts
 */
import { createServer, type Server, type Socket } from 'node:net'
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { connectHolder } from '../supervisor.js'
import { disposeHolderAtStartup } from '../startup-disposition.js'

vi.mock('electron', () => ({
  app: { isPackaged: true, getVersion: () => '2.0.0', getAppPath: () => tmpdir() },
}))

const dirs: string[] = []
const servers: Server[] = []
afterEach(() => {
  for (const server of servers.splice(0)) server.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})

function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'connect-holder-'))
  dirs.push(dir)
  return dir
}

/** 应答脚本驱动的最小 holder 服务器（LF 分帧 JSON，按帧类型逐条回写应答；
 *  closeOn 中的帧类型收到后直接断连不回帧，模拟 holder 死亡形态；rawOnConnect
 *  在连接建立后先写原始行（不等请求），模拟 holder 推坏帧形态）。 */
function scriptedServer(responses: Record<string, unknown[]>, closeOn: string[] = [], rawOnConnect: string[] = []) {
  const server = createServer((socket: Socket) => {
    for (const line of rawOnConnect) socket.write(line)
    let buffer = ''
    socket.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8')
      let newline = buffer.indexOf('\n')
      while (newline >= 0) {
        const frame = JSON.parse(buffer.slice(0, newline)) as { type?: string }
        buffer = buffer.slice(newline + 1)
        const type = frame.type ?? ''
        if (closeOn.includes(type)) { socket.destroy(); return }
        const reply = responses[type]?.shift()
        if (reply !== undefined) socket.write(`${JSON.stringify(reply)}\n`)
        newline = buffer.indexOf('\n')
      }
    })
  })
  servers.push(server)
  return new Promise<string>((resolve) => {
    // 路径长度：unix domain socket 104 字节上限，临时目录 + 短文件名保持余量
    const path = join(temp(), 's.sock')
    server.listen(path, () => resolve(path))
  })
}

describe('connectHolder 收口语义（经真实 socket）', () => {
  it('ferry 态 attach-rejected 帧即收口（不再被单一 type 等待者静默丢弃）', async () => {
    const socketPath = await scriptedServer({
      hello: [{ type: 'hello-ok', holderPid: 9, state: 'ferry', instances: [] }],
      attach: [{ type: 'attach-rejected', reason: 'version-mismatch' }],
    })
    const connection = await connectHolder(socketPath)
    const hello = await connection.hello()
    expect(hello.type).toBe('hello-ok')
    // 拒绝帧原样交付调用方分诊——修复前该 promise 永不收口，这里是挂死回归断言
    const reply = await connection.attach('3.0.0', 'a'.repeat(64))
    expect(reply.type).toBe('attach-rejected')
    expect(reply.reason).toBe('version-mismatch')
    connection.close()
  })

  it('对端断连 → pending 显式 reject（失败可见，不无限等待）', async () => {
    const socketPath = await scriptedServer({
      hello: [{ type: 'hello-ok', holderPid: 9, state: 'ferry', instances: [] }],
    }, ['attach'])
    const connection = await connectHolder(socketPath)
    await connection.hello()
    await expect(connection.attach('3.0.0', 'a'.repeat(64))).rejects.toThrow('holder socket closed')
    connection.close()
  })

  it('holder 单帧非法 JSON → 跳过坏帧不逸出，后续合法应答仍收口（dmg-r2-6）', async () => {
    const socketPath = await scriptedServer({
      hello: [{ type: 'hello-ok', holderPid: 9, state: 'normal', instances: [] }],
    }, [], ['{broken json\n'])
    const connection = await connectHolder(socketPath)
    // 修复前：坏帧 JSON.parse 异常从 data handler 逸出为 uncaughtException，
    // 当前 data 事件中断、在途 hello 等待者永不 settle（vitest 记 Unhandled Error 判红）；
    // 修复后：坏帧被消费边界跳过并留痕，在途请求照常收口。
    const hello = await connection.hello()
    expect(hello.type).toBe('hello-ok')
    connection.close()
  })

  it('ferry + 完成凭据 + 拒绝帧 → disposeHolderAtStartup 落 stale-killed（拒绝分支经真实 connectHolder 活通）', async () => {
    const dir = temp()
    const socketPath = await scriptedServer({
      // holderAppVersion 高于版本门地板（3.0.0）：本用例测的是 attach 层 sha-mismatch 拒绝分支，
      // 版本门必须放行才能抵达原语义
      hello: [{ type: 'hello-ok', holderPid: 9, state: 'ferry', instances: [], holderAppVersion: '3.0.0' }],
      attach: [{ type: 'attach-rejected', reason: 'sha-mismatch' }],
    })
    mkdirSync(join(dir, 'run'), { recursive: true })
    writeFileSync(join(dir, 'run', 'pi-holder.json'), JSON.stringify({ holderPid: 9, instances: [] }))
    writeFileSync(join(dir, 'update-result.json'), JSON.stringify({ status: 'done', version: '3.0.0' }))
    let connection: Awaited<ReturnType<typeof connectHolder>> | undefined
    const rejected: string[] = []
    const killed: number[] = []
    const disposition = await disposeHolderAtStartup({
      pidFilePath: join(dir, 'run', 'pi-holder.json'),
      socketPath,
      appVersion: '3.0.0',
      piBinarySha256: 'b'.repeat(64),
      updateResultPath: join(dir, 'update-result.json'),
      ackFlagPath: join(dir, 'update', 'pi-holder-ferry-ack'),
      connect: async (path) => { connection = await connectHolder(path); return connection },
      processIdentity: () => 'node /bundle/dist/pi-holder/index.cjs --socket x',
      kill: (pid) => {
        killed.push(pid)
        connection?.socket.destroy()
      },
      onRejected: reason => rejected.push(reason),
    })
    // 身份门放行（fixture 自报 pi-holder 身份）→ 异常渡口杀 holder 自退；拒绝原因如实上报
    expect(disposition).toBe('stale-killed')
    expect(rejected).toEqual(['sha-mismatch'])
    expect(killed).toEqual([9])
  })
})
