/** @real-impl src/infra/pi/find-pi-executable.ts */
/**
 * findPiExecutable 打包态查找分支单测（findPackagedPi：runtime-cache → PATH → 抛错指引）。
 *
 * 被测缺口：findPackagedPi 三个分支（缓存命中 / PATH 兜底 / 双缺失抛错）此前零覆盖——
 * 该函数只在 isPackaged() 为真时可达（stub TAIJI_AGENT_PACKAGED 驱动）。
 *
 * 隔离面：execSync 桩控 PATH 探测结果、homedir 桩隔离真实 ~/.nvm（本机 nvm 树内有真实 pi，
 * 不桩会让「应抛错」分支被 nvm 命中劫走）；其余走真实文件系统（缓存命中写 tmp 内真实文件）。
 *
 * 运行：cd packages/runtime && npx vitest run src/infra/pi/__tests__/pi-rpc.part4.real.test.ts
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir, tmpdir } from 'node:os'
import { findPiExecutable } from '../find-pi-executable.js'
import { getPiRuntimeCacheDir } from '@taiji/shared/paths'
import { PI_VERSION, piBinaryName } from '@taiji/shared'

const execSyncMock = vi.hoisted(() => vi.fn((): string => {
  throw new Error('which pi: command not found (mock default)')
}))

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  return { ...actual, execSync: execSyncMock }
})

// homedir 桩：指向无 .nvm / 无 bin/pi 的 tmp 目录（隔离本机 nvm 树内真实 pi 与 ~/bin/pi）
const fakeHome = vi.hoisted(() => ({ dir: '' }))
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>()
  return { ...actual, homedir: () => fakeHome.dir }
})

const tmpDirs: string[] = []

// runtime-cache 树在每个用例前清空：同 worker 内各用例共享 TAIJI_AGENT_DATA_DIR（tmp），
// 缓存命中用例写入的二进制会泄漏到后续用例（应缺失的分支被缓存命中劫走）。
beforeEach(() => {
  rmSync(getPiRuntimeCacheDir(undefined, PI_VERSION), { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})

afterEach(() => {
  vi.unstubAllEnvs()
  execSyncMock.mockImplementation(() => {
    throw new Error('which pi: command not found (mock default)')
  })
  for (const dir of tmpDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  }
  fakeHome.dir = ''
})

function newTmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tmpDirs.push(dir)
  return dir
}

function stubPackaged(): void {
  vi.stubEnv('TAIJI_AGENT_PACKAGED', '1')
  fakeHome.dir = newTmp('find-pi-home-') // 无 .nvm、无 bin/pi
}

// 期望二进制名与 findPiExecutable 的平台归一同源推导（CI linux-x64 / 本机 darwin-arm64
// 都要成立）：不硬编码 darwin/arm64，否则非 mac 机器上写盘与断言都落在错误槽位
function currentBinaryName(): string {
  return piBinaryName(
    process.platform === 'win32' ? 'win32' : process.platform === 'linux' ? 'linux' : 'darwin',
    process.arch === 'x64' ? 'x64' : 'arm64',
  )
}

describe('findPiExecutable · findPackagedPi（打包态）', () => {
  it('runtime-cache 命中：返回数据目录版本缓存内的二进制路径', () => {
    stubPackaged()
    const binaryPath = join(getPiRuntimeCacheDir(undefined, PI_VERSION), currentBinaryName())
    mkdirSync(dirname(binaryPath), { recursive: true })
    writeFileSync(binaryPath, '#!/bin/sh\n', { mode: 0o755 })

    expect(findPiExecutable('/irrelevant/project-root')).toBe(binaryPath)
  })

  it('缓存缺失 + PATH 探测命中：返回 which/where 结果首行（存在的路径）', () => {
    stubPackaged()
    const onPathBinary = join(newTmp('find-pi-path-'), 'pi')
    writeFileSync(onPathBinary, '#!/bin/sh\n', { mode: 0o755 })
    execSyncMock.mockImplementation(() => `${onPathBinary}\n/elsewhere/pi\n`)

    // PATH 兜底取首行且必须真实存在（existsSync 校验）
    expect(findPiExecutable('/irrelevant/project-root')).toBe(onPathBinary)
    expect(execSyncMock).toHaveBeenCalledWith('which pi', expect.objectContaining({ encoding: 'utf-8' }))
  })

  it('缓存与 PATH 双缺失：抛错并携带 runtime-cache 期望路径与安装指引', () => {
    stubPackaged()
    execSyncMock.mockImplementation(() => {
      throw new Error('which pi exited 1')
    })

    const expectedCacheBinary = join(getPiRuntimeCacheDir(undefined, PI_VERSION), currentBinaryName())
    let thrown: unknown
    try {
      findPiExecutable('/irrelevant/project-root')
    } catch (e) {
      thrown = e
    }
    const message = (thrown as Error).message
    expect(message).toContain('pi binary not found in runtime-cache at ')
    expect(message).toContain(expectedCacheBinary)
    expect(message).toContain(`Expected runtime-cache binary: ${currentBinaryName()}`)
    expect(message).toContain('Open pi setup guidance to retry the download.')
  })

  it('PATH 探测返回不存在的路径 → 不采信（existsSync 校验拒绝幻影路径）', () => {
    stubPackaged()
    execSyncMock.mockImplementation(() => '/nonexistent/ghost-pi\n')

    // 双缺失（缓存空、PATH 幻影、nvm/common 无命中）→ 抛错而非返回幻影路径
    expect(() => findPiExecutable('/irrelevant/project-root')).toThrow('pi binary not found in runtime-cache')
  })

  it('非打包态：不走 findPackagedPi（dev 查找链不触达 execSync 的 packaged 分支）', () => {
    vi.stubEnv('TAIJI_AGENT_PACKAGED', '')
    fakeHome.dir = newTmp('find-pi-home-dev-')
    execSyncMock.mockImplementation(() => '/nonexistent/ghost-pi\n')

    // dev 链：resources/pi 缺失 → PATH 探测（桩返回幻影路径不采信）→ nvm/common 无 → 兜底 'pi'
    expect(findPiExecutable('/irrelevant/project-root')).toBe('pi')
    expect(homedir()).toBe(fakeHome.dir)
  })
})
