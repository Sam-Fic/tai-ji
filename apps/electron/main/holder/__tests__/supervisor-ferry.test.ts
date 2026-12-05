/**
 * HolderSupervisor.enterFerry 分诊降级信号（dmg-r2-3）+ close() adopted 分支 sink
 * 同口径收尾（dmg-r2-5）回归测试。
 *
 * 被测缺口（dmg-r2-3）：attach 接管形态（adoptedConnection 在场、child 恒 null）下
 * isRunning 恒 false → enterFerry 恒 false → update-handlers 把 false 当
 * 「执行层不可用」throw → scheduleQuit 不执行，连续第二次升级安装必报错被阻断。
 * 修复后 enterFerry 返回可分诊降级信号（not-stdin-commandable），升级链据信号显式
 * 回落全量重启支。
 *
 * 被测缺口（dmg-r2-5）：close() 的 adoptedConnection 分支不经过 closeSink——
 * restart() 在接管形态走该分支后经 attachIfNeeded→start()→openSink 重建 sink，
 * 旧流未 end 即被置换引用，fd 泄漏至 GC/app 退出且 sink 状态未复位。
 *
 * 形态：spawn 形态经 fake child（零真实子进程）；attach 接管形态经真实 net 服务器 +
 * 真实 connectHolder 走完整 disposeHolderAtStartup 链（连接固定在 supervisor 自推导
 * 的 socketPath 上）。close() 的 sink 断言需触达私有字段（fd 泄漏本身是私有流状态），
 * 经结构化 cast 注入 stub 流——白窗回归锚点。
 *
 * 运行：cd apps/electron/main && npx vitest run holder/__tests__/supervisor-ferry.test.ts
 */
import { EventEmitter } from 'node:events'
import type { Server, Socket } from 'node:net'
import { createServer } from 'node:net'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { HolderSupervisor } from '../supervisor.js'

vi.mock('electron', () => ({
  app: { isPackaged: true, getVersion: () => '2.0.0', getAppPath: () => tmpdir() },
}))

const dirs: string[] = []
const servers: Server[] = []
afterEach(() => {
  for (const server of servers.splice(0)) server.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  vi.restoreAllMocks()
})

function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'supervisor-ferry-'))
  dirs.push(dir)
  return dir
}

/** fake holder child：stdin.write 捕获渡口帧；stdin.end() 视作 EOF → emit exit。 */
function fakeHolderChild() {
  const writes: string[] = []
  const child = new EventEmitter() as EventEmitter & {
    stdin: { destroyed: boolean; writableEnded: boolean; write(chunk: string): boolean; end(): void }
    stderr: EventEmitter
    exitCode: number | null
    signalCode: string | null
  }
  child.stdin = {
    destroyed: false,
    writableEnded: false,
    write: (chunk: string) => { writes.push(chunk); return true },
    end: () => {
      child.stdin.writableEnded = true
      queueMicrotask(() => { child.exitCode = 0; child.emit('exit', 0) })
    },
  }
  child.stderr = new EventEmitter()
  child.exitCode = null
  child.signalCode = null
  return { child, writes }
}

/** spawn 形态装配：fake spawn 落盘 pid 文件模拟 holder 就绪，attachIfNeeded 走 fresh→start。 */
async function makeSpawnedSupervisor(dir: string) {
  const resourcesPath = join(dir, 'res')
  const bundlePath = join(resourcesPath, 'app.asar.unpacked', 'dist', 'pi-holder', 'index.cjs')
  mkdirSync(join(bundlePath, '..'), { recursive: true })
  writeFileSync(bundlePath, '// fake holder bundle')
  const pidFilePath = join(dir, 'run', 'pi-holder.json')
  const { child, writes } = fakeHolderChild()
  const fakeSpawn = (() => {
    // 同步写 pid（watch-then-check 首查即命中，不依赖 watcher 事件）：生产时序是 holder
    // spawn 后数百 ms 才落 pid，本用例断言的是 enterFerry 语义，异步 microtask 写入不是
    // 生产形态且曾撞进 check-then-watch 的登记窗口造成事件丢失挂死。
    mkdirSync(join(pidFilePath, '..'), { recursive: true })
    writeFileSync(pidFilePath, JSON.stringify({ holderPid: process.pid + 10000, instances: [] }))
    return child
  }) as unknown as typeof import('node:child_process').spawn
  const supervisor = new HolderSupervisor({
    dataDir: dir,
    packaged: true,
    resourcesPath,
    appVersion: '2.0.0',
    piBinarySha256: 'a'.repeat(64),
    spawn: fakeSpawn,
  })
  await supervisor.attachIfNeeded()
  return { supervisor, writes, pidFilePath }
}

/** attach 接管形态装配：真实 socket 服务器扮演渡口态 holder，attach-ok 交给 supervisor。 */
async function makeAdoptedSupervisor(dir: string) {
  const pidFilePath = join(dir, 'run', 'pi-holder.json')
  mkdirSync(join(pidFilePath, '..'), { recursive: true })
  writeFileSync(pidFilePath, JSON.stringify({ holderPid: 9, instances: [] }))
  mkdirSync(join(dir, 'update'), { recursive: true })
  // attach 身份凭据：update-result 完成 + 版本与 supervisor 自报一致
  writeFileSync(join(dir, 'update', 'update-result.json'), JSON.stringify({ status: 'done', version: '2.0.0' }))
  const server = createServer((socket: Socket) => {
    let buffer = ''
    // lifeline 断开 = holder 收尾事实（kill pi + 删 pid 文件自退）的最小模拟，
    // close() 的 waitForFileRemoval 依赖它收敛。
    socket.on('close', () => rmSync(pidFilePath, { force: true }))
    socket.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8')
      let newline = buffer.indexOf('\n')
      while (newline >= 0) {
        const frame = JSON.parse(buffer.slice(0, newline)) as { type?: string }
        buffer = buffer.slice(newline + 1)
        if (frame.type === 'hello') socket.write(`${JSON.stringify({ type: 'hello-ok', holderPid: 9, state: 'ferry', instances: [] })}\n`)
        if (frame.type === 'attach') socket.write(`${JSON.stringify({ type: 'attach-ok', instances: [] })}\n`)
        newline = buffer.indexOf('\n')
      }
    })
  })
  servers.push(server)
  const supervisor = new HolderSupervisor({
    dataDir: dir,
    packaged: true,
    resourcesPath: join(dir, 'res'),
    appVersion: '2.0.0',
    piBinarySha256: 'b'.repeat(64),
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(supervisor.socketPath, () => resolve())
  })
  const disposition = await (async () => {
    await supervisor.attachIfNeeded()
    // attach-if-needed 的 disposition 不外露；pid 文件仍在 + 无 spawn 即 attached 的可观测面
    return existsSync(pidFilePath)
  })()
  return { supervisor, pidFilePath, attached: disposition }
}

describe('HolderSupervisor.enterFerry 分诊降级信号（dmg-r2-3）', () => {
  it('spawn 形态：stdin 写入渡口帧返回 ok=true，stdinCommandable 如实为 true', async () => {
    const dir = temp()
    const { supervisor, writes } = await makeSpawnedSupervisor(dir)
    expect(supervisor.stdinCommandable).toBe(true)

    await expect(supervisor.enterFerry({ toVersion: '3.0.0' })).resolves.toEqual({ ok: true })
    expect(writes).toHaveLength(1)
    expect(JSON.parse(writes[0])).toMatchObject({ type: 'enter-ferry', expected: { toAppVersion: '3.0.0' } })
    // 已进渡口：重复注入幂等 ok 且不重写帧（holder 侧同 expected duplicate 同语义）
    await expect(supervisor.enterFerry({ toVersion: '3.0.0' })).resolves.toEqual({ ok: true })
    expect(writes).toHaveLength(1)

    await supervisor.close()
  })

  it('stdin 已毁 / 已收尾：分诊为 stdin-unwritable，不置 ferryEntered', async () => {
    const dir = temp()
    const { supervisor, writes } = await makeSpawnedSupervisor(dir)
    const inner = supervisor as unknown as { child: { stdin: { destroyed: boolean } } }
    inner.child.stdin.destroyed = true

    await expect(supervisor.enterFerry({ toVersion: '3.0.0' })).resolves.toEqual({ ok: false, reason: 'stdin-unwritable' })
    expect(writes).toHaveLength(0)
    // 未置位 → 修复 stdin 后可重试（ferryEntered 仍 false）
    inner.child.stdin.destroyed = false
    await expect(supervisor.enterFerry({ toVersion: '3.0.0' })).resolves.toEqual({ ok: true })

    await supervisor.close()
  })

  it('holder 缺位（未 spawn）：分诊为 not-stdin-commandable，不抛错', async () => {
    const dir = temp()
    const supervisor = new HolderSupervisor({
      dataDir: dir,
      packaged: true,
      resourcesPath: join(dir, 'res'),
      appVersion: '2.0.0',
      piBinarySha256: 'a'.repeat(64),
    })
    expect(supervisor.stdinCommandable).toBe(false)
    await expect(supervisor.enterFerry({ toVersion: '3.0.0' })).resolves.toEqual({ ok: false, reason: 'not-stdin-commandable' })
  })

  it('attach 接管形态（child 恒 null）：分诊为 not-stdin-commandable（连续第二次升级回归锚点）', async () => {
    const dir = temp()
    const { supervisor, pidFilePath, attached } = await makeAdoptedSupervisor(dir)
    expect(attached).toBe(true)
    expect(supervisor.isRunning).toBe(false)
    expect(supervisor.stdinCommandable).toBe(false)

    // 修复前：恒 false → 调用方 throw COMPAT_EXECUTION_LAYER_UNAVAILABLE，安装被阻断；
    // 修复后：可分诊降级信号，升级链据信号回落全量重启支。
    await expect(supervisor.enterFerry({ toVersion: '3.0.0' })).resolves.toEqual({ ok: false, reason: 'not-stdin-commandable' })
    expect(readFileSync(pidFilePath, 'utf8')).toContain('"holderPid":9')
  })
})

describe('HolderSupervisor.close() adopted 分支 sink 同口径收尾（dmg-r2-5）', () => {
  it('接管形态 close()：旧 sink end+close 且 sink 状态复位（fd 泄漏回归锚点）', async () => {
    const dir = temp()
    const { supervisor } = await makeAdoptedSupervisor(dir)
    // 白窗注入 stub sink：fd 泄漏本身就是私有流状态，公开面无法观测 end+close
    const fakeSink = new EventEmitter() as EventEmitter & { writableEnded: boolean; end(): void }
    fakeSink.writableEnded = false
    fakeSink.end = () => { fakeSink.writableEnded = true; fakeSink.emit('close') }
    const inner = supervisor as unknown as { sink: unknown; sinkFile: string; sinkBytes: number }
    inner.sink = fakeSink
    inner.sinkFile = 'stub.log'
    inner.sinkBytes = 42

    await supervisor.close()

    expect(fakeSink.writableEnded).toBe(true)
    expect(inner.sink).toBeNull()
    expect(inner.sinkFile).toBe('')
    expect(inner.sinkBytes).toBe(0)
  })
})
