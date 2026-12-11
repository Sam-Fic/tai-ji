/**
 * remote-access store 读路径防线单测（C5-1 / C5-3 修复跟随）：
 * - lstat isFile 前置：remote-access.json 被置换为 FIFO / 目录时不打开文件（读 FIFO 会
 *   阻塞到有写入方为止——main IPC handler 与 spawn 路径同步调用，阻塞即事件循环冻结），
 *   fail-closed 告警 + 降级关态空 token 配置；
 * - stripBom：UTF-8 with BOM 的合法存档正常载入（不触发 E10 静默重建轮换 token）；
 *   BOM + 真损坏内容仍走既有 E10 重建（防线不因 stripBom 放宽）。
 *
 * 真文件系统协作测试（mkdtemp tmp 树 fixture）→ test-guard/integration-fs-pool 登记，
 * 门控关闭时不收集（TAIJI_TEST_INTEGRATION=1 真跑）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { execSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { REMOTE_ACCESS_FILENAME } from '@taiji/shared'
import { readRemoteAccessConfig, writeRemoteAccessConfig } from '../remote-access/store.js'

const VALID_TOKEN = 'a'.repeat(64)

/** 建 FIFO fixture（Node fs 无 mkfifoSync，经系统 mkfifo 命令；tmp 树内自建自删）。 */
function makeFifo(path: string): void {
  execSync(`mkfifo ${JSON.stringify(path)}`)
}

describe('remote-access store 读路径防线（C5-1 lstat 前置 / C5-3 stripBom）', () => {
  let dataDir: string
  let errorSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'remote-access-store-read-'))
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
  })

  afterEach(() => {
    errorSpy.mockRestore()
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  it('FIFO 置换：不打开文件立即降级（关态空 token + 响亮告警）——main 读路径不因特殊 inode 挂起', () => {
    const fifoPath = join(dataDir, REMOTE_ACCESS_FILENAME)
    makeFifo(fifoPath)
    const config = readRemoteAccessConfig(dataDir)
    expect(config.enabled).toBe(false)
    expect(config.token).toBe('')
    expect(errorSpy.mock.calls.join('\n')).toContain('不是常规文件')
    // 原文件未被改动（仍是 FIFO，不是被重建写回的常规文件）
    expect(readRemoteAccessConfig(dataDir).token).toBe('')
  })

  it('目录置换：lstat isFile 不命中，同型降级（不触发 EISDIR 读失败路径的差异文案）', () => {
    mkdirSync(join(dataDir, REMOTE_ACCESS_FILENAME))
    const config = readRemoteAccessConfig(dataDir)
    expect(config.enabled).toBe(false)
    expect(config.token).toBe('')
    expect(errorSpy.mock.calls.join('\n')).toContain('不是常规文件')
  })

  it('UTF-8 with BOM 的合法存档：stripBom 后正常载入（不触发 E10 静默轮换 token）', () => {
    const config = { enabled: true, token: VALID_TOKEN, createdAt: '2026-12-10T00:00:00.000Z' }
    writeFileSync(join(dataDir, REMOTE_ACCESS_FILENAME), '\uFEFF' + JSON.stringify(config), 'utf-8')
    const loaded = readRemoteAccessConfig(dataDir)
    expect(loaded.enabled).toBe(true)
    expect(loaded.token).toBe(VALID_TOKEN)
    // 无 E10 重建告警（BOM 形态不是损坏）
    expect(errorSpy.mock.calls.join('\n')).not.toContain('内容损坏')
    // 未被重建写回（token 未轮换）
    expect(readFileSync(join(dataDir, REMOTE_ACCESS_FILENAME), 'utf-8').charCodeAt(0)).toBe(0xfeff)
  })

  it('BOM + 真损坏内容：仍走既有 E10 重建（stripBom 不放宽损坏判据，新 token 写回）', () => {
    writeFileSync(join(dataDir, REMOTE_ACCESS_FILENAME), '\uFEFF{not json', 'utf-8')
    const rebuilt = readRemoteAccessConfig(dataDir)
    expect(rebuilt.enabled).toBe(false)
    expect(rebuilt.token).not.toBe('')
    expect(rebuilt.token).toMatch(/^[0-9a-f]{64}$/)
    expect(errorSpy.mock.calls.join('\n')).toContain('内容损坏')
  })

  it('常规文件既有行为不回归：合法存档照常载入（lstat 前置零影响）', () => {
    const config = { enabled: true, token: VALID_TOKEN, createdAt: '2026-12-10T00:00:00.000Z' }
    writeRemoteAccessConfig(config, dataDir)
    const loaded = readRemoteAccessConfig(dataDir)
    expect(loaded).toEqual(config)
    expect(errorSpy).not.toHaveBeenCalled()
  })
})
