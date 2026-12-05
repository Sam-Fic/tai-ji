/**
 * IPC endpoint 平台选择单测（createIpcEndpoint 平台分派 + getIpcEndpoint 单例 + named-pipe
 * 地址公式）。
 *
 * 被测缺口：createIpcEndpoint 的 win32 / 不支持平台分支、getIpcEndpoint 单例语义、
 * named-pipe 的 stableDataDirKey 哈希地址 / probe / assertAddressLength 此前零覆盖。
 *
 * 运行：cd packages/runtime && npx vitest run src/infra/subagent-control/endpoint/endpoint-platform.test.ts
 */
import { describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { createIpcEndpoint, getIpcEndpoint } from './index.js'
import { namedPipeEndpoint } from './named-pipe.js'
import { unixSocketEndpoint } from './unix-socket.js'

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
})
