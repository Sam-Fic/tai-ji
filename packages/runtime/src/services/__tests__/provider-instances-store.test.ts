import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ProviderInstancesStore } from '../provider-instances-store.js'
import type { ProviderId, ProviderInstance } from '@taiji/shared'

// 三档判据：同步逻辑（函数进、返回值出）+ 确定性完成信号（await promise）——单测层常态。
// 临时目录 mkdtempSync 自建自删（fs-guard 白名单），禁触碰真实数据目录。

let dir: string
let filePath: string
let store: ProviderInstancesStore

const baseInstance: ProviderInstance = { id: 'anthropic', instanceOf: 'anthropic' as ProviderId }

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'pinst-store-'))
  filePath = join(dir, 'provider-instances.json')
  store = new ProviderInstancesStore(filePath)
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})

describe('ProviderInstancesStore', () => {
  it('空文件（不存在）读为空 + 非损坏 + 不物化文件', () => {
    expect(store.listSync()).toEqual([])
    expect(store.isCorruptedSync()).toBe(false)
    expect(existsSync(filePath)).toBe(false)
  })

  it('add → listSync 往返；getSync 命中', async () => {
    await store.add({ ...baseInstance, apiKey: 'sk-test' })
    expect(store.listSync()).toHaveLength(1)
    expect(store.getSync('anthropic')?.apiKey).toBe('sk-test')
    expect(store.getSync('nope')).toBeUndefined()
  })

  it('add 撞同 id 拒绝（写侧防线 R2）且零文件变更', async () => {
    await store.add({ ...baseInstance })
    await expect(store.add({ ...baseInstance, apiKey: 'x' })).rejects.toThrow(/已存在同 id 实例/)
    const raw = readFileSync(filePath, 'utf-8')
    expect(JSON.parse(raw).instances).toHaveLength(1)
    expect(JSON.parse(raw).instances[0].apiKey).toBeUndefined()
  })

  it('update merge 已知字段；undefined patch 值删除字段；未知字段保留（宽容演进）', async () => {
    await store.add({ ...baseInstance, apiKey: 'sk-old', name: '旧名' })
    writeFileSync(filePath, JSON.stringify({
      version: 1,
      instances: [{ id: 'anthropic', instanceOf: 'anthropic', apiKey: 'sk-old', customField: 'keep-me' }],
    }, null, 2))
    const updated = await store.update('anthropic', { name: '新名', apiKey: undefined })
    expect(updated).toBe(true)
    const entry = JSON.parse(readFileSync(filePath, 'utf-8')).instances[0]
    expect(entry.name).toBe('新名')
    expect(entry.apiKey).toBeUndefined()
    expect(entry.customField).toBe('keep-me')
  })

  it('update 目标不存在返回 false 不写；remove 幂等 + 文件不存在返回 false', async () => {
    expect(await store.update('ghost', { name: 'x' })).toBe(false)
    expect(await store.remove('ghost')).toBe(false)
    await store.add({ ...baseInstance })
    expect(await store.remove('anthropic')).toBe(true)
    expect(await store.remove('anthropic')).toBe(false)
    expect(store.listSync()).toEqual([])
  })

  it('文件权限 0600（写路径 ensure + 原子写双施）', async () => {
    await store.add({ ...baseInstance, apiKey: 'sk-test' })
    // ensureFileExists 物化（锁前）与 writeFileAtomic（rename + chmod）后均应 0600
    expect(statSync(filePath).mode & 0o777).toBe(0o600)
    const store2 = new ProviderInstancesStore(join(dir, 'nested', 'pinst.json'))
    await store2.add({ ...baseInstance })
    expect(statSync(join(dir, 'nested', 'pinst.json')).mode & 0o777).toBe(0o600)
  })

  it('损坏 fail-visible（R6）：非法 JSON → corrupted 置位 + 空实例 + 原文件字节不动（不隔离不清空）', async () => {
    const broken = '{"version":1,"instances":[{"id":"anthropic"'
    writeFileSync(filePath, broken)
    expect(store.listSync()).toEqual([])
    expect(store.isCorruptedSync()).toBe(true)
    expect(readFileSync(filePath, 'utf-8')).toBe(broken)
  })

  it('损坏 fail-visible：schema 不符（条目缺 instanceOf / instances 非数组 / 顶层非对象）→ corrupted 置位 + 原文件保留', async () => {
    const cases = [
      '{"version":1,"instances":[{"id":"anthropic"}]}',
      '{"version":1,"instances":"nope"}',
      '"just-a-string"',
    ]
    for (const raw of cases) {
      writeFileSync(filePath, raw)
      expect(store.listSync()).toEqual([])
      expect(store.isCorruptedSync()).toBe(true)
      expect(readFileSync(filePath, 'utf-8')).toBe(raw)
    }
  })

  it('实例 id 重复（R2 唯一性被手工编辑破坏）→ schema 不符按损坏 fail-visible，不静默取其一', async () => {
    const dup = JSON.stringify({
      version: 1,
      instances: [
        { id: 'anthropic-2', instanceOf: 'anthropic', apiKey: 'k1' },
        { id: 'anthropic-2', instanceOf: 'anthropic', apiKey: 'k2' },
      ],
    })
    writeFileSync(filePath, dup)
    expect(store.listSync()).toEqual([])
    expect(store.isCorruptedSync()).toBe(true)
    expect(readFileSync(filePath, 'utf-8')).toBe(dup)
    // 写路径同样拒绝（损坏即拒绝，不基于空列表写回）
    await expect(store.add({ id: 'anthropic-3', instanceOf: 'anthropic' as ProviderId })).rejects.toThrow(/拒绝写入/)
    expect(readFileSync(filePath, 'utf-8')).toBe(dup)
  })

  it('写路径遇损坏拒绝写入（不基于空列表写回覆盖用户凭据）', async () => {
    writeFileSync(filePath, '{"version":1,"instances":[{"id":"anthropic"}]}')
    await expect(store.add({ id: 'anthropic-2', instanceOf: 'anthropic' as ProviderId })).rejects.toThrow(/拒绝写入/)
    expect(readFileSync(filePath, 'utf-8')).toBe('{"version":1,"instances":[{"id":"anthropic"}]}')
  })

  it('version 恒写 1；instances 缺失 = 空数组宽容读', () => {
    writeFileSync(filePath, '{"instances":[]}')
    expect(store.listSync()).toEqual([])
    expect(store.isCorruptedSync()).toBe(false)
  })
})
