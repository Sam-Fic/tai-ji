/** @real-impl src/infra/pi/compiled-bundle.ts, src/infra/pi/process-manager.ts */
/** process-manager × compiled-bundle 接线测试（Pi-Bolt AOT bundled 装配的 spawn 链验证）。
 *  mock 型逻辑测试：RpcClient 以捕获式 mock 替换（不 spawn 真进程），fixture 落 mkdtemp
 *  临时树；断言点 = createSession 传给 RpcClient 的 options（skillPaths/extensionPaths/env）。 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// ── 捕获式 RpcClient mock（vi.mock 工厂经 hoisted 引用） ──────────────────
const rpcMock = vi.hoisted(() => {
  const captured: Record<string, unknown>[] = []
  class RpcClient {
    constructor(options: Record<string, unknown>) {
      captured.push(options)
    }
    async start(): Promise<void> {}
    onExit(_cb: unknown): void {}
  }
  return { captured, RpcClient }
})
vi.mock('../rpc-client.js', () => ({ RpcClient: rpcMock.RpcClient }))

// pi 定位 mock：用例内改写返回值（bundled 伪路径 / 'pi'）
const findPiMock = vi.hoisted(() => ({ result: 'pi' }))
vi.mock('../find-pi-executable.js', () => ({ findPiExecutable: () => findPiMock.result }))

const settingsMock = vi.hoisted(() => ({ corrupted: false }))
vi.mock('../pi-settings-store.js', () => ({
  getSettingsCorruption: () => ({ corrupted: settingsMock.corrupted }),
}))

// holder / control / discovery / engine-roots：零副作用桩（返回空 env、direct 模式）
vi.mock('../holder-process.js', () => ({
  holderMode: () => 'direct',
  findHolderInstance: vi.fn(),
  listHolderInstances: vi.fn(async () => []),
}))
vi.mock('../../subagent-control/control-server.js', () => ({ getControlSpawnEnv: () => ({}) }))
vi.mock('../discovery-store.js', () => ({ getDiscoveryAgentDirsSpawnEnv: () => ({}) }))
vi.mock('../../../services/session/engine-roots.js', () => ({
  getEngineRootsSpawnEnv: () => ({}),
  ensureRuntimeEngineRootsEnv: () => false,
}))
vi.mock('../pi-paths.js', () => ({ getConfigDir: () => join(tmpdir(), 'pi-compiled-bundle-pm-config') }))
vi.mock('../../../utils/runtime-env.js', () => ({ isPackaged: () => false }))

import { ProcessManager } from '../process-manager.js'

let workDir: string

beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), 'pi-compiled-bundle-pm-'))
})

afterEach(() => {
  rmSync(workDir, { recursive: true, force: true, maxRetries: 3 })
  findPiMock.result = 'pi'
  rpcMock.captured.length = 0
  vi.restoreAllMocks()
})

/** 造 dev 形态 staged 包（<projectRoot>/resources/extensions/@zhushanwen/<pkg>）。 */
function makeStagedPkg(projectRoot: string, pkgName: string, withSkills: boolean): string {
  const pkgDir = join(projectRoot, 'resources', 'extensions', '@zhushanwen', pkgName)
  mkdirSync(pkgDir, { recursive: true })
  writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({
    name: `@zhushanwen/${pkgName}`,
    pi: withSkills ? { skills: ['./skills'] } : {},
  }))
  if (withSkills) mkdirSync(join(pkgDir, 'skills'), { recursive: true })
  return pkgDir
}

/** 造 bundled 伪 pi（同目录 build-info.json）并把 findPiMock 指向它。 */
function makeBundledPi(projectRoot: string, plugins: string[]): string {
  const dir = join(projectRoot, 'pi-dist')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'build-info.json'), JSON.stringify({ mode: 'bundle', plugins }))
  const piPath = join(dir, 'pi')
  findPiMock.result = piPath
  return piPath
}

describe('ProcessManager × compiled-bundle 接线', () => {
  it('bundled pi + staged 根在场：extensionPaths 改写 builtin:、包 skills 追加、env 注入 TAIJI_EXTENSIONS_ROOT', async () => {
    const projectRoot = join(workDir, 'apps-a')
    const pkgDir = makeStagedPkg(projectRoot, 'pi-artifact', true)
    makeBundledPi(projectRoot, ['pi-artifact'])

    const pm = new ProcessManager(projectRoot)
    await pm.createSession('sess-compiled', workDir, {
      extensionPaths: [pkgDir, '/elsewhere/pi-goal'],
      skillPaths: ['/user/skills-a'],
    })

    expect(rpcMock.captured).toHaveLength(1)
    const options = rpcMock.captured[0] as {
      extensionPaths?: string[]
      skillPaths?: string[]
      env?: Record<string, string>
    }
    expect(options.extensionPaths).toEqual(['builtin:pi-artifact', '/elsewhere/pi-goal'])
    expect(options.skillPaths).toEqual(['/user/skills-a', join(pkgDir, 'skills')])
    expect(options.env?.TAIJI_EXTENSIONS_ROOT).toBe(join(projectRoot, 'resources', 'extensions', '@zhushanwen'))
  })

  it("piPath='pi'：零行为——extensionPaths 原样、env 无 TAIJI_EXTENSIONS_ROOT", async () => {
    const projectRoot = join(workDir, 'apps-b')
    const pkgDir = makeStagedPkg(projectRoot, 'pi-artifact', true)
    findPiMock.result = 'pi'

    const pm = new ProcessManager(projectRoot)
    await pm.createSession('sess-plain', workDir, { extensionPaths: [pkgDir] })

    const options = rpcMock.captured[0] as { extensionPaths?: string[]; env?: Record<string, string> }
    expect(options.extensionPaths).toEqual([pkgDir])
    expect(options.env?.TAIJI_EXTENSIONS_ROOT).toBeUndefined()
  })

  it('bundled pi 但 staged 根缺失：warn 带恢复提示、不转换、不阻断 spawn', async () => {
    const projectRoot = join(workDir, 'apps-c')
    const pkgDir = join(workDir, 'elsewhere', 'pi-artifact')
    makeBundledPi(projectRoot, ['pi-artifact'])
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})

    const pm = new ProcessManager(projectRoot)
    await pm.createSession('sess-missing-root', workDir, { extensionPaths: [pkgDir] })

    const options = rpcMock.captured[0] as { extensionPaths?: string[]; env?: Record<string, string> }
    expect(options.extensionPaths).toEqual([pkgDir])
    expect(options.env?.TAIJI_EXTENSIONS_ROOT).toBeUndefined()
    expect(warnSpy).toHaveBeenCalledTimes(1)
    const warnText = String(warnSpy.mock.calls[0]?.[0])
    expect(warnText).toContain('staged extensions dir is missing')
    expect(warnText).toContain('Restore the staged extensions tree')
  })
})
