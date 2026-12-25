/**
 * HolderSupervisor.restart() 回归测试（dmg-r1-1）。
 *
 * 被测缺口：pi-only 升级链 restartPi 只 close() 不重开——supervisor 的 started 置位后
 * 永不复位、attachIfNeeded 首行早退，新 runtime 继承的 TAIJI_PI_HOLDER_SOCKET 指向同一
 * socket 路径却无监听者 → 新 runtime 首次 holder 接触 holderFatal → shutdown（ADR-0190
 * 禁自动重启，应用不可用直到整个 app 重启）。本测试验证：close 后 restart() 必须重新
 * spawn holder（pid 文件重新就位 = runtime 继承的 socket 地址有活监听者）。
 *
 * 形态：HolderSupervisorOptions 全注入（dataDir / resourcesPath / spawn / appVersion），
 * spawn 为 fake child（pid 文件由 fake spawn 落盘模拟 holder 就绪），零真实子进程。
 *
 * 运行：cd apps/electron/main && npx vitest run holder/__tests__/supervisor-restart.test.ts
 */
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { HolderSupervisor } from '../supervisor.js'

vi.mock('electron', () => ({
  app: { isPackaged: true, getVersion: () => '2.0.0', getAppPath: () => tmpdir() },
}))

const dirs: string[] = []
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }) })

function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'supervisor-restart-'))
  dirs.push(dir)
  return dir
}

/** fake holder child：stdin.end() 即认为 holder 收到 EOF → SIGTERM pi 后自退（emit exit）。 */
function fakeHolderChild(onStdinEnd: () => void) {
  const child = new EventEmitter() as EventEmitter & {
    stdin: { destroyed: boolean; writableEnded: boolean; end(): void }
    stderr: EventEmitter
    exitCode: number | null
    signalCode: string | null
  }
  child.stdin = { destroyed: false, writableEnded: false, end: () => { child.stdin.writableEnded = true; onStdinEnd() } }
  child.stderr = new EventEmitter()
  child.exitCode = null
  child.signalCode = null
  return child
}

async function makeSupervisor(dir: string) {
  // fake bundle：start() 只做 existsSync 门禁，不执行 bundle
  const resourcesPath = join(dir, 'res')
  const bundlePath = join(resourcesPath, 'app.asar.unpacked', 'dist', 'pi-holder', 'index.cjs')
  mkdirSync(join(bundlePath, '..'), { recursive: true })
  writeFileSync(bundlePath, '// fake holder bundle')
  const pidFilePath = join(dir, 'run', 'pi-holder.json')
  const spawnCalls: number[] = []
  // fake spawn（HolderSupervisorOptions.spawn 注入位）：签名强转绕开 typeof spawn 重载族，
  // fake child 结构性满足 supervisor 内部消费面（stdin/stderr/exit 事件）。
  const fakeSpawn = (() => {
    spawnCalls.push(spawnCalls.length + 1)
    const child = fakeHolderChild(() => queueMicrotask(() => {
      child.exitCode = 0
      child.emit('exit', 0)
    }))
    // holder 就绪信号 = pid 文件落盘（waitForHolderReady 的事件源）；同步写让
    // watch-then-check 注册后首查即命中（生产时序本就是 holder 数百 ms 后才写 pid，
    // microtask 异步写入不是生产形态，曾撞进登记窗口造成事件丢失挂死）。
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
  return { supervisor, spawnCalls, pidFilePath }
}

describe('HolderSupervisor.restart（pi-only 升级链重开 holder 回归）', () => {
  it('close 后 attachIfNeeded 早退（旧行为），restart 必须重新 spawn 出活 holder', async () => {
    const dir = temp()
    const { supervisor, spawnCalls, pidFilePath } = await makeSupervisor(dir)
    await supervisor.attachIfNeeded()
    expect(spawnCalls).toHaveLength(1)
    expect(existsSync(pidFilePath)).toBe(true)

    await supervisor.close()
    expect(existsSync(pidFilePath)).toBe(false)

    // 旧行为回归锚点：close 后 attachIfNeeded 因 started 早退，不会再 spawn——
    // 新 runtime 将继承一个无监听者的 socket 地址（holderFatal 崩溃循环根因）。
    await supervisor.attachIfNeeded()
    expect(spawnCalls).toHaveLength(1)

    // restart = close + 重置 started + attachIfNeeded：pid 文件重新就位，runtime 重启前
    // 继承的 socket 地址有活监听者。
    await supervisor.restart()
    expect(spawnCalls).toHaveLength(2)
    expect(existsSync(pidFilePath)).toBe(true)
    expect(supervisor.ferry).toBe(false)
  })
})

describe('HolderSupervisor stderr 日志不可用降级（dmg-r1-4）', () => {
  it('logs 目录不可创建时 holder 仍 spawn（降级 stdio ignore），不拖垮核心能力', async () => {
    const dir = temp()
    const resourcesPath = join(dir, 'res')
    const bundlePath = join(resourcesPath, 'app.asar.unpacked', 'dist', 'pi-holder', 'index.cjs')
    mkdirSync(join(bundlePath, '..'), { recursive: true })
    writeFileSync(bundlePath, '// fake holder bundle')
    // 阻断 logs 目录：同名普通文件占位 → mkdirSync(logsDir, recursive) 抛 EEXIST（对齐 EACCES 类不可用形态）
    writeFileSync(join(dir, 'logs'), 'blocker')
    const pidFilePath = join(dir, 'run', 'pi-holder.json')
    const spawnStdio: unknown[] = []
    const fakeSpawn = ((_cmd: string, _args: string[], options: { stdio: unknown[] }) => {
      spawnStdio.push(options.stdio)
      const child = fakeHolderChild(() => queueMicrotask(() => {
        child.exitCode = 0
        child.emit('exit', 0)
      }))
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
    expect(spawnStdio).toHaveLength(1)
    expect((spawnStdio[0] as unknown[])[2]).toBe('ignore')
    expect(supervisor.isSpawnedRunning).toBe(true)
  })
})
