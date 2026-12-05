/**
 * ProcessManager holder 协同单测。
 *
 * 被测缺口：primeHolderResume 登记 / resolveHeldInstance 的 holder 查询路径
 * （listHolderInstances → findHolderInstance）、rethrowSpawnFailure 的 packaged 与 dev
 * 两个转译分支此前零覆盖（既有 process-manager 测试只走 direct spawn 形态）。
 *
 * 形态：同进程 fake holder server（UDS 回环）承载 holder 查询与 resume 通道；spawn 失败
 * 转译经 mock spawn（dev ENOENT 形态）与 stub 打包 env + 不可达 socket（packaged 形态）
 * 两条确定性失败链驱动。
 *
 * 运行：cd packages/runtime && npx vitest run src/infra/pi/__tests__/process-manager-holder.test.ts
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ProcessManager } from '../process-manager.js'
import type { HolderInstanceInfo } from '../holder-process.js'
import { holderInstance, startFakeHolder, waitFor, type FakeHolderServer } from './helpers/fake-holder-server.js'

// pi 路径探测桩：返回固定不存在路径（dev 转译分支的 ENOENT 失败链入口；holder 用例不 spawn）
const findPiMock = vi.hoisted(() => vi.fn((): string => '/mock-tools/pi'))
vi.mock('../find-pi-executable.js', () => ({ findPiExecutable: findPiMock }))

// spawn 桩：同步抛 ENOENT 形态错误（真实 spawn 对不存在二进制同样以 ENOENT 失败收敛）
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  return {
    ...actual,
    spawn: () => {
      throw new Error('spawn /mock-tools/pi ENOENT')
    },
  }
})

let server: FakeHolderServer | null = null
let pm: ProcessManager | null = null
const tmpDirs: string[] = []

function primeInstance(overrides: Partial<HolderInstanceInfo>): HolderInstanceInfo {
  return holderInstance(overrides) as unknown as HolderInstanceInfo
}

afterEach(async () => {
  await pm?.destroyAll()
  pm = null
  await server?.close()
  server = null
  vi.unstubAllEnvs()
  for (const dir of tmpDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  }
})

function makeManager(): ProcessManager {
  const root = mkdtempSync(join(tmpdir(), 'pm-holder-root-'))
  tmpDirs.push(root)
  pm = new ProcessManager(root)
  return pm
}

describe('primeHolderResume / resolveHeldInstance（holder 实例归属解析）', () => {
  it('prime 登记 → createSession 走 resume（resume 帧指向登记实例，零 spawn）', async () => {
    // holder 实例表同样持有 42（resumeViaHolder 以 hello-ok 实例表核对待接管实例）
    const s = await startFakeHolder({ instances: [holderInstance({ instanceId: 42, sessionId: 'sess-primed', pid: 4242, attached: true })] })
    server = s
    vi.stubEnv('TAIJI_PI_HOLDER_SOCKET', s.socketPath)
    const manager = makeManager()
    manager.primeHolderResume('sess-primed', primeInstance({ instanceId: 42, sessionId: 'sess-primed' }))

    const client = await manager.createSession('sess-primed', tmpdir())
    expect(client).toBeDefined()
    await waitFor(() => s.allFrames().some((f) => f.type === 'resume'))
    expect(s.allFrames().find((f) => f.type === 'resume')).toEqual({ type: 'resume', instanceId: 42 })
    expect(s.allFrames().filter((f) => f.type === 'spawn')).toEqual([])
    // 登记（先登记先消费）已被本次 createSession 消费：重复 createSession 不再复用旧登记
    expect(manager.hasClient('sess-primed')).toBe(true)
  })

  it('未 prime → holder 实例表查询命中未 attached 实例（attached 实例跳过）→ resume 该实例', async () => {
    const s = await startFakeHolder({
      instances: [
        holderInstance({ instanceId: 7, sessionId: 'sess-query', pid: 700, attached: false }),
        holderInstance({ instanceId: 9, sessionId: 'sess-query', pid: 900, attached: true }),
      ],
    })
    server = s
    vi.stubEnv('TAIJI_PI_HOLDER_SOCKET', s.socketPath)
    const manager = makeManager()

    const client = await manager.createSession('sess-query', tmpdir())
    expect(client).toBeDefined()
    await waitFor(() => s.allFrames().some((f) => f.type === 'resume'))
    // listHolderInstances 独立连接查询 + resume 通道接管未 attached 的 instanceId 7
    expect(s.allFrames().find((f) => f.type === 'resume')).toEqual({ type: 'resume', instanceId: 7 })
    expect(s.allFrames().filter((f) => f.type === 'spawn')).toEqual([])
  })
})

describe('rethrowSpawnFailure（spawn 失败转译）', () => {
  it('dev 态：spawn ENOENT → 转译为带安装指引的可操作错误', async () => {
    vi.stubEnv('TAIJI_PI_HOLDER_SOCKET', '') // direct 模式（非打包测试 env 缺省即 direct，显式钉死）
    const manager = makeManager()
    await expect(manager.createSession('sess-dev-fail', tmpdir())).rejects.toThrow(
      /Failed to start pi process.*npm i -g @earendil-works\/pi-coding-agent.*Searched: PATH/s,
    )
  })

  it('打包态：holder 通道不可达（socket 不存在）→ 转译为 bundled 安装损坏指引', async () => {
    const unreachableDir = mkdtempSync(join(tmpdir(), 'pm-holder-dead-'))
    tmpDirs.push(unreachableDir)
    vi.stubEnv('TAIJI_AGENT_PACKAGED', '1')
    vi.stubEnv('TAIJI_PI_HOLDER_SOCKET', join(unreachableDir, 'missing.sock'))
    const manager = makeManager()
    // prime 登记跳过 holder 查询（否则查询通道自身先在不可达 socket 上 ENOENT，绕过转译链）
    manager.primeHolderResume('sess-pkg-fail', primeInstance({ instanceId: 5, sessionId: 'sess-pkg-fail' }))
    await expect(manager.createSession('sess-pkg-fail', tmpdir())).rejects.toThrow(
      /Failed to start bundled pi process.*Attempted binary: \/mock-tools\/pi.*ENOENT/s,
    )
  })

  it('非 spawn 类失败：错误原样透传，不改写文案', async () => {
    // 透传分支的确定性失败源：holder 模式（socket env 在场 = holderMode 唯一判据）+
    // prime 实例不在 holder 实例表 → HOLDER_INSTANCE_NOT_FOUND（非 spawn 类）→
    // rethrowSpawnFailure 原样透传。requiredAddress 的 not-set 分支不可作失败源——
    // holderMode 与它同源读同一 env，holder 链路内地址恒非空（打包态兜底判 holder
    // 已退役：attach 失败删 env 后直连必须可达）。
    const s = await startFakeHolder({ instances: [] })
    server = s
    vi.stubEnv('TAIJI_PI_HOLDER_SOCKET', s.socketPath)
    const manager = makeManager()
    manager.primeHolderResume('sess-raw-fail', primeInstance({ instanceId: 6, sessionId: 'sess-raw-fail' }))
    await expect(manager.createSession('sess-raw-fail', tmpdir())).rejects.toThrow(
      'HOLDER_INSTANCE_NOT_FOUND: 6',
    )
  })
})
