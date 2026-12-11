/**
 * runtime remote token 读路径防线单测（C5-2 修复跟随）：
 * - lstat isFile 前置：remote-access.json 被置换为 FIFO / 目录时不打开文件（读 FIFO 会
 *   阻塞到有写入方为止——本函数每次 WS auth 握手热读、双态恒装配，阻塞即 runtime 事件
 *   循环冻结全部会话停摆），走既有 reportRemoteReadFailure 频控通道 fail-closed 返回 null；
 * - 频控语义跟随：同因（not-regular-file）重复失败降 debug、首次响亮——防线挂在既有
 *   频控出口上，不另设日志通道；
 * - 常规文件照常读回：lstat 前置对既有 happy path 零影响。
 *
 * 真文件系统协作测试（mkdtemp tmp 树 fixture）→ test-guard/integration-fs-pool 登记，
 * 门控关闭时不收集（TAIJI_TEST_INTEGRATION=1 真跑）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { execSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { REMOTE_ACCESS_FILENAME } from '@taiji/shared'
import { _resetRemoteReadGateForTest, parseRemoteAccessToken, readRemoteAccessToken } from '../remote-access.js'

const VALID_TOKEN = 'a'.repeat(64)

/** 建 FIFO fixture（Node fs 无 mkfifoSync，经系统 mkfifo 命令；tmp 树内自建自删）。 */
function makeFifo(path: string): void {
  execSync(`mkfifo ${JSON.stringify(path)}`)
}

describe('runtime remote token 读路径防线（C5-2 lstat 前置）', () => {
  let dataDir: string
  let errorSpy: ReturnType<typeof vi.spyOn>
  let debugSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'remote-access-runtime-read-'))
    vi.stubEnv('TAIJI_AGENT_DATA_DIR', dataDir)
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    debugSpy = vi.spyOn(console, 'debug').mockImplementation(() => {})
    _resetRemoteReadGateForTest()
  })

  afterEach(() => {
    errorSpy.mockRestore()
    debugSpy.mockRestore()
    _resetRemoteReadGateForTest()
    vi.unstubAllEnvs()
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  it('FIFO 置换：不打开文件立即 fail-closed 返回 null（首次响亮 error）——读路径不因特殊 inode 挂起', () => {
    makeFifo(join(dataDir, REMOTE_ACCESS_FILENAME))
    expect(readRemoteAccessToken()).toBeNull()
    expect(errorSpy.mock.calls.join('\n')).toContain('不是常规文件')
  })

  it('目录置换：同型 fail-closed（lstat isFile 不命中，不触发 EISDIR 读失败路径）', () => {
    mkdirSync(join(dataDir, REMOTE_ACCESS_FILENAME))
    expect(readRemoteAccessToken()).toBeNull()
    expect(errorSpy.mock.calls.join('\n')).toContain('不是常规文件')
  })

  it('同因重复失败降 debug：not-regular-file 挂既有频控通道（首次响亮后同因不刷屏）', () => {
    mkdirSync(join(dataDir, REMOTE_ACCESS_FILENAME))
    expect(readRemoteAccessToken()).toBeNull()
    expect(readRemoteAccessToken()).toBeNull()
    // 首次响亮一次；第二次同因走频控降 debug（error 只一次，debug 非零）
    expect(errorSpy).toHaveBeenCalledTimes(1)
    expect(debugSpy).toHaveBeenCalled()
    expect(debugSpy.mock.calls.join('\n')).toContain('同因失败重复发生')
  })

  it('常规文件既有行为不回归：合法配置照常读回 token（lstat 前置零影响）', () => {
    writeFileSync(
      join(dataDir, REMOTE_ACCESS_FILENAME),
      JSON.stringify({ enabled: true, token: VALID_TOKEN, createdAt: '2026-12-10T00:00:00.000Z' }),
      'utf-8',
    )
    expect(readRemoteAccessToken()).toBe(VALID_TOKEN)
    expect(errorSpy).not.toHaveBeenCalled()
  })

  it('BOM+合法配置：runtime 读点 stripBom 后认得（与 main store 双读点语义一致，token 不变）', () => {
    const config = { enabled: true, token: VALID_TOKEN, createdAt: '2026-12-10T00:00:00.000Z' }
    // 读路径（readRemoteAccessToken）：BOM 文件不误判 bad-json，fail-closed 分叉消除
    writeFileSync(join(dataDir, REMOTE_ACCESS_FILENAME), '\uFEFF' + JSON.stringify(config), 'utf-8')
    expect(readRemoteAccessToken()).toBe(VALID_TOKEN)
    expect(errorSpy).not.toHaveBeenCalled()
    // 解析纯函数同源语义（main 侧对称断言在 remote-access-handlers.test.ts 的 store 读路径防线段）
    expect(parseRemoteAccessToken('\uFEFF' + JSON.stringify(config))).toBe(VALID_TOKEN)
  })

  it('缺文件常态不回归：undefined（throwIfNoEntry=false）走既有 read-ENOENT 频控分支', () => {
    expect(readRemoteAccessToken()).toBeNull()
    expect(errorSpy.mock.calls.join('\n')).toContain('ENOENT')
    expect(errorSpy.mock.calls.join('\n')).not.toContain('不是常规文件')
  })
})
