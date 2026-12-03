import * as fs from 'node:fs'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AGGREGATION_PROVIDER_ID, type ProviderId, type ProviderInstance } from '@taiji/shared'
import { isWellFormedInstanceId, ProviderInstancesStore } from '../provider-instances-store.js'

// 三档判据：同步逻辑（函数进、返回值出）+ 确定性完成信号（await promise）——单测层常态。
// 临时目录 mkdtempSync 自建自删（fs-guard 白名单），禁触碰真实数据目录。

let dir: string
let filePath: string
let store: ProviderInstancesStore

const baseInstance: ProviderInstance = { id: 'anthropic', instanceOf: 'anthropic' as ProviderId }

/** 捕获 console.warn 输出（损坏告警 / 回收告警的断言面），fn 的返回值原样透出。 */
function captureWarn<T>(fn: () => T): { result: T; lines: string[] } {
  const lines: string[] = []
  const warn = vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
    lines.push(args.map(String).join(' '))
  })
  try {
    return { result: fn(), lines }
  } finally {
    warn.mockRestore()
  }
}

/** 目录内的 tmp 家族残留（原子写成功后应为空）。 */
function tmpLeftovers(): string[] {
  return readdirSync(dir).filter(name => name.includes('.tmp'))
}

/** 必然无进程的 pid（超过各平台 pid 上限：Linux pid_max ≤ 2^22，macOS 99999）：kill(pid, 0) 恒 ESRCH，等价「写方进程已死」。 */
const NO_SUCH_PID = 2147483647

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

  // ── 损坏告警脱敏：文件含明文 apiKey，日志只记定位信息 ──────────────────────

  it('损坏告警不含文件内容快照（明文 key 不进日志），且每次读盘仍带定位原因与路径（fail-visible 不静默）', () => {
    const KEY = 'sk-LEAK-CANARY-0123456789'
    const cases: Array<{ raw: string; reason: string }> = [
      // 条目缺 instanceOf（条目键序 id、apiKey → 旧的 120 字符快照必含 key 前段）
      { raw: JSON.stringify({ version: 1, instances: [{ id: 'anthropic-2', apiKey: KEY }] }), reason: 'instances[0] shape' },
      // 实例 id 重复（完整条目带 key）
      {
        raw: JSON.stringify({ version: 1, instances: [{ id: 'a', instanceOf: 'anthropic', apiKey: KEY }, { id: 'a', instanceOf: 'anthropic' }] }),
        reason: 'instances[1].id duplicates',
      },
      // 顶层形态不符（顶层是数组，整段内容曾被快照打印）
      { raw: JSON.stringify([{ id: 'anthropic', instanceOf: 'anthropic', apiKey: KEY }]), reason: 'top-level shape' },
    ]
    for (const { raw, reason } of cases) {
      writeFileSync(filePath, raw)
      // 损坏态下一轮 config.providers 帧装配 = 多次读盘（listSync / isCorruptedSync / getSync）
      const { result, lines } = captureWarn(() => ({
        ids: new ProviderInstancesStore(filePath).listSync().map(i => i.id),
        corrupted: store.isCorruptedSync(),
        single: store.getSync('anthropic'),
      }))
      expect(result).toEqual({ ids: [], corrupted: true, single: undefined })
      expect(lines.length).toBeGreaterThanOrEqual(3)
      for (const line of lines) {
        expect(line).toContain('损坏')
        expect(line).toContain(reason)
        expect(line).toContain(filePath)
        expect(line).not.toContain(KEY)
        expect(line).not.toContain('sk-LEAK')
        expect(line).not.toContain('snapshot=')
      }
      // 原文件字节不动（fail-visible 原位保留）
      expect(readFileSync(filePath, 'utf-8')).toBe(raw)
    }
  })

  // ── 读侧 schema 判定：身份键与可选字段（手改文件是第二条写入路径）────────────

  it('读侧判损坏：id 撞保留字 / id 或 instanceOf 含控制字符 / 可选字段类型错（含 null）→ 空实例 + corrupted，原因里不带出条目值', () => {
    const badEntries: unknown[] = [
      { id: AGGREGATION_PROVIDER_ID, instanceOf: 'anthropic', apiKey: 'k' },
      { id: 'evil\n[provider-live-sync] FORGED level=error', instanceOf: 'anthropic', apiKey: 'k' },
      { id: 'anthropic-2', instanceOf: 'anthropic\r\nFORGED', apiKey: 'k' },
      { id: 'anthropic-2', instanceOf: 'anthropic', baseUrl: null },
      { id: 'anthropic-2', instanceOf: 'anthropic', baseUrl: 123 },
      { id: 'anthropic-2', instanceOf: 'anthropic', name: { a: 1 } },
      { id: 'anthropic-2', instanceOf: 'anthropic', apiKey: 123 },
      { id: 'anthropic-2', instanceOf: 'anthropic', headers: 'x' },
      { id: 'anthropic-2', instanceOf: 'anthropic', headers: { 'x-a': 1 } },
      { id: 'anthropic-2', instanceOf: 'anthropic', authHeader: 'false' },
      { id: 'anthropic-2', instanceOf: 'anthropic', enabled: 'false' },
    ]
    for (const bad of badEntries) {
      const raw = JSON.stringify({ version: 1, instances: [{ id: 'ok', instanceOf: 'anthropic' }, bad] })
      writeFileSync(filePath, raw)
      const { result, lines } = captureWarn(() => ({
        list: store.listSync(),
        corrupted: store.isCorruptedSync(),
      }))
      expect(result).toEqual({ list: [], corrupted: true })
      // listSync 与 isCorruptedSync 各读盘一次，各记一条告警
      expect(lines).toHaveLength(2)
      for (const line of lines) {
        expect(line).toContain('instances[1]')
        expect(line).not.toContain('evil\n')
        expect(line).not.toContain('FORGED level')
      }
      expect(readFileSync(filePath, 'utf-8')).toBe(raw)
    }
  })

  it('isWellFormedInstanceId（身份键字符集判据，读侧与写侧生成 id 复核共用）：非空、无控制字符、非保留字', () => {
    expect(isWellFormedInstanceId('anthropic-2')).toBe(true)
    expect(isWellFormedInstanceId('')).toBe(false)
    expect(isWellFormedInstanceId('a\nb')).toBe(false)
    expect(isWellFormedInstanceId('a\u007Fb')).toBe(false)
    expect(isWellFormedInstanceId(AGGREGATION_PROVIDER_ID)).toBe(false)
    expect(isWellFormedInstanceId(7)).toBe(false)
  })

  it('宽容读边界不变：缺字段 = 默认值、未知字段忽略、models 非数组沿用宽容 → 不判损坏', () => {
    writeFileSync(filePath, JSON.stringify({
      version: 1,
      instances: [
        { id: 'anthropic', instanceOf: 'anthropic' },
        { id: 'anthropic-2', instanceOf: 'anthropic', apiKey: 'k', baseUrl: '', name: '', headers: {}, authHeader: false, enabled: false, customField: 'keep', models: 'garbage' },
      ],
    }))
    const { lines } = captureWarn(() => store.isCorruptedSync())
    expect(lines).toEqual([])
    expect(store.isCorruptedSync()).toBe(false)
    expect(store.getSync('anthropic-2')).toMatchObject({ enabled: false, authHeader: false, customField: 'keep', models: 'garbage' })
  })

  // ── 原子写：唯一名 tmp + fsync + 失败清理 + 崩溃残留回收 ───────────────────

  it('原子写：tmp 名带 pid + 随机段（两次写互不相同）、fsync 先于 rename、写后目录无 tmp 残留', async () => {
    const originalRename = fs.renameSync
    const tmpPaths: string[] = []
    const fsyncCallsBeforeRename: number[] = []
    const fsync = vi.spyOn(fs, 'fsyncSync')
    const rename = vi.spyOn(fs, 'renameSync').mockImplementation(((from: fs.PathLike, to: fs.PathLike) => {
      tmpPaths.push(String(from))
      fsyncCallsBeforeRename.push(fsync.mock.calls.length)
      return originalRename(from, to)
    }) as typeof fs.renameSync)
    try {
      await store.add({ ...baseInstance, apiKey: 'sk-a' })
      await store.update('anthropic', { name: 'renamed' })
    } finally {
      rename.mockRestore()
      fsync.mockRestore()
    }
    expect(tmpPaths).toHaveLength(2)
    for (const tmpPath of tmpPaths) {
      expect(tmpPath).toMatch(new RegExp(`^${filePath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\.tmp-${process.pid}-[0-9a-f]{12}$`))
    }
    expect(tmpPaths[0]).not.toBe(tmpPaths[1])
    // 每次写：rename 之前本进程至少新增一次 fsync（第 1 次写 ≥1，第 2 次写 > 第 1 次写）
    expect(fsyncCallsBeforeRename[0]).toBeGreaterThanOrEqual(1)
    expect(fsyncCallsBeforeRename[1]).toBeGreaterThan(fsyncCallsBeforeRename[0])
    expect(tmpLeftovers()).toEqual([])
    expect(store.getSync('anthropic')).toMatchObject({ apiKey: 'sk-a', name: 'renamed' })
  })

  it('原子写任一步失败：删除本次 tmp 再上抛（不留含明文凭据的半成品），正式文件字节不变', async () => {
    await store.add({ ...baseInstance, apiKey: 'sk-committed' })
    const before = readFileSync(filePath, 'utf-8')
    const rename = vi.spyOn(fs, 'renameSync').mockImplementation(() => {
      throw new Error('ENOSPC: no space left on device')
    })
    try {
      await expect(store.add({ id: 'anthropic-2', instanceOf: 'anthropic' as ProviderId, apiKey: 'sk-UNCOMMITTED-KEY' }))
        .rejects.toThrow('ENOSPC')
    } finally {
      rename.mockRestore()
    }
    expect(readFileSync(filePath, 'utf-8')).toBe(before)
    expect(tmpLeftovers()).toEqual([])
  })

  it('构造时回收写中途崩溃残留的 tmp（含未提交的明文凭据）：写方进程已死 / pid 段非法 / 固定名遗留 → 删除；写方仍活的在途 tmp 与他文件 tmp 不动', async () => {
    await store.add({ ...baseInstance, apiKey: 'sk-committed' })
    const before = readFileSync(filePath, 'utf-8')
    const staleDeadWriter = `${filePath}.tmp-${NO_SUCH_PID}-0123456789ab`
    const staleMalformedPid = `${filePath}.tmp-0-0123456789ab`
    const staleLegacy = `${filePath}.tmp`
    // 写方仍活的在途 tmp：另一个存活进程（测试进程的父进程）与本进程各一个
    const inFlightOtherProcess = `${filePath}.tmp-${process.ppid}-0123456789ab`
    const inFlightOwnProcess = `${filePath}.tmp-${process.pid}-0123456789ab`
    const unrelated = join(dir, 'quota-cache.json.tmp-1-abcdef')
    for (const tmpPath of [staleDeadWriter, staleMalformedPid, staleLegacy, inFlightOtherProcess, inFlightOwnProcess, unrelated]) {
      writeFileSync(tmpPath, JSON.stringify({ apiKey: 'sk-ORPHAN-KEY-123' }), { mode: 0o600 })
    }

    const { result, lines } = captureWarn(() => new ProviderInstancesStore(filePath).listSync())
    expect(existsSync(staleDeadWriter)).toBe(false)
    expect(existsSync(staleMalformedPid)).toBe(false)
    expect(existsSync(staleLegacy)).toBe(false)
    // 写方仍活 = 写入在途：不回收；别的进程的在途 tmp 未回收出一行告警（可见），本进程的安静
    expect(existsSync(inFlightOtherProcess)).toBe(true)
    expect(lines.some(line => line.includes('按写入在途未回收') && line.includes(inFlightOtherProcess))).toBe(true)
    expect(existsSync(inFlightOwnProcess)).toBe(true)
    expect(lines.some(line => line.includes(inFlightOwnProcess))).toBe(false)
    expect(existsSync(unrelated)).toBe(true)
    expect(lines.some(line => line.includes('已回收 3 个'))).toBe(true)
    expect(lines.join('\n')).not.toContain('sk-ORPHAN-KEY-123')
    expect(result.map(i => i.id)).toEqual(['anthropic'])
    expect(readFileSync(filePath, 'utf-8')).toBe(before)
    expect(tmpLeftovers()).toEqual([inFlightOtherProcess.slice(dir.length + 1), inFlightOwnProcess.slice(dir.length + 1), unrelated.slice(dir.length + 1)])
  })

  it('构造时目录尚不存在：无残留可回收，不物化任何文件', () => {
    const nested = join(dir, 'nested', 'provider-instances.json')
    const { lines } = captureWarn(() => new ProviderInstancesStore(nested).listSync())
    expect(lines).toEqual([])
    expect(existsSync(join(dir, 'nested'))).toBe(false)
  })
})
