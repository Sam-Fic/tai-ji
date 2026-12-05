/**
 * holder stderr sink 轮转边界回归（writeStderr date / size 双分支 queue-then-rotate）。
 *
 * 被测缺口：writeStderr 的 date / size 两个轮转触发分支此前直接 return——触发轮转的
 * 当前 chunk 既没写进旧流也没入 sinkQueue，与注释宣称的「零丢失」相悖（对照
 * main-logger writeLogEntry 同位置的正确形态：轮转触发前先 pendingLines.push）。
 * 修复后触发 chunk 入队，新流就绪后按序回放。holder 侧 openSinkForDay/writeStderr
 * 此前零用例，本文件补齐两条边界。
 *
 * 形态：fake spawn 同步落盘 pid 走真实 start() 链开 sink（stderr data 经 EventEmitter
 * emit 直驱 writeStderr，零真实子进程；夹具 mkdtemp tmp 自建自删）。
 * - date 边界：白窗注入「昨日」stub 旧流（end 同步 emit close，date 分支无 rename，
 *   聚焦入队/回放语义）+ 预写旧日期文件，断言旧文件保持原状、触发 chunk 落当日新文件；
 * - size 边界：经 TAIJI_LOG_MAX_BYTES 收紧阈值（readMainLogMaxBytes 同源读取，无需
 *   mock node:fs），走真实旧流 close → rename → 新流全链，断言触发 chunk 不写被
 *   rename 的旧流、随队列回放落新文件。
 *
 * 轮转完成判定走确定性完成信号（非定时等待）：date 分支 stub 旧流同步 emit close，
 * 轮转链在一个微任务边界内收尾；size 分支直接锁旧流自身的 'close' 事件（end+flush
 * 完成事实），close 后的 rename/开新流/队列回放在同一同步段完成；落盘断言前经
 * closeSink() 的 end+close 事件确定性冲刷写流缓冲。
 *
 * 运行：cd apps/electron/main && npx vitest run holder/__tests__/supervisor-stderr-sink.test.ts
 */
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, type WriteStream } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { HolderSupervisor } from '../supervisor.js'

vi.mock('electron', () => ({
  app: { isPackaged: true, getVersion: () => '2.0.0', getAppPath: () => tmpdir() },
}))

const dirs: string[] = []
afterEach(() => {
  delete process.env.TAIJI_LOG_MAX_BYTES
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})

function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'supervisor-sink-'))
  dirs.push(dir)
  return dir
}

/** fake holder child：stderr 可 emit data 直驱 writeStderr；stdin 形态满足消费面即可。 */
function fakeHolderChild() {
  const child = new EventEmitter() as EventEmitter & {
    stdin: { destroyed: boolean; writableEnded: boolean }
    stderr: EventEmitter
    exitCode: number | null
    signalCode: string | null
  }
  child.stdin = { destroyed: false, writableEnded: false }
  child.stderr = new EventEmitter()
  child.exitCode = null
  child.signalCode = null
  return child
}

async function makeSpawnedSupervisor(dir: string) {
  const resourcesPath = join(dir, 'res')
  const bundlePath = join(resourcesPath, 'app.asar.unpacked', 'dist', 'pi-holder', 'index.cjs')
  mkdirSync(join(bundlePath, '..'), { recursive: true })
  writeFileSync(bundlePath, '// fake holder bundle')
  const pidFilePath = join(dir, 'run', 'pi-holder.json')
  const child = fakeHolderChild()
  // 同步写 pid（watch-then-check 注册后首查即命中）：与 supervisor-ferry/restart 的 fake 同形
  const fakeSpawn = (() => {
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
  return { supervisor, child }
}

/** 私有 sink 状态/收尾的测试锚（白窗，与 supervisor-ferry dmg-r2-5 用例同形态）。 */
function sinkAnchor(supervisor: HolderSupervisor) {
  return supervisor as unknown as {
    sinkRotating: boolean
    sinkDate: string
    closeSink(): Promise<void>
  }
}

/** 与 writeStderr 同公式的当日键（openSinkForDay 的文件名成分）。 */
const todayKey = () => new Date().toISOString().slice(0, 10)

describe('holder stderr sink 轮转边界（writeStderr queue-then-rotate 回归）', () => {
  it('date 边界：跨天触发轮转时触发 chunk 入队回放落当日文件（不丢），旧日期文件保持原状', async () => {
    const dir = temp()
    const { supervisor, child } = await makeSpawnedSupervisor(dir)
    const logsDir = join(dir, 'logs')
    const oldDayFile = join(logsDir, 'pi-holder-stderr-2000-01-01.log')
    writeFileSync(oldDayFile, 'day-one-evidence\n')
    // 先确定性收尾 start() 开出的当日真实流，再注入 stub（防泄漏 fd 持着同路径文件）
    await sinkAnchor(supervisor).closeSink()

    const stubSink = new EventEmitter() as EventEmitter & { writableEnded: boolean; end(): void }
    stubSink.writableEnded = false
    stubSink.end = () => { stubSink.writableEnded = true; stubSink.emit('close') }
    const inner = supervisor as unknown as { sink: unknown; sinkFile: string; sinkDate: string; sinkBytes: number }
    inner.sink = stubSink
    inner.sinkFile = oldDayFile
    inner.sinkDate = '2000-01-01'
    inner.sinkBytes = 17

    const anchor = sinkAnchor(supervisor)
    child.stderr.emit('data', Buffer.from('cross-midnight-chunk\n'))
    // 确定性完成信号：stub 旧流 end() 同步 emit close → beginSinkRotation 的等待在
    // 微任务内放行，close 之后的开新流 + 队列回放在同一同步段完成；一个微任务边界后
    // 轮转全链已确定性结束（无任何定时等待）
    await Promise.resolve()
    expect(anchor.sinkRotating).toBe(false)
    expect(anchor.sinkDate).toBe(todayKey())
    await anchor.closeSink()

    expect(readFileSync(oldDayFile, 'utf8')).toBe('day-one-evidence\n')
    expect(readFileSync(join(logsDir, `pi-holder-stderr-${todayKey()}.log`), 'utf8')).toContain('cross-midnight-chunk')
    expect(readdirSync(logsDir).some(name => name.endsWith('.1'))).toBe(false)
  })

  it('size 边界：超限触发轮转时触发 chunk 不写旧流、入队回放落新文件（不丢）', async () => {
    process.env.TAIJI_LOG_MAX_BYTES = '100'
    const dir = temp()
    const { supervisor, child } = await makeSpawnedSupervisor(dir)
    const logsDir = join(dir, 'logs')
    const anchor = sinkAnchor(supervisor)

    child.stderr.emit('data', Buffer.from('a'.repeat(80)))
    // 确定性完成信号：锁住当前旧流自身的 'close' 事件（beginSinkRotation end 旧流等
    // flush 的完成事实）；close 后的 rename + 开新流 + 队列回放在同一同步段完成，再
    // 让一个微任务边界确定性放行（无任何定时等待）
    const oldStream = (supervisor as unknown as { sink: WriteStream | null }).sink
    const oldClosed = new Promise<void>(resolve => oldStream!.once('close', () => resolve()))
    child.stderr.emit('data', Buffer.from('b'.repeat(30)))
    await oldClosed
    await Promise.resolve()
    expect(anchor.sinkRotating).toBe(false)
    await anchor.closeSink()

    const todayFile = join(logsDir, `pi-holder-stderr-${todayKey()}.log`)
    expect(readFileSync(`${todayFile}.1`, 'utf8')).toBe('a'.repeat(80))
    expect(readFileSync(todayFile, 'utf8')).toBe('b'.repeat(30))
  })
})
