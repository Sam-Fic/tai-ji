/** @real-impl src/services/provider-instances-store.ts */
import * as fs from 'node:fs'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, rmdirSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AGGREGATION_PROVIDER_ID, type ProviderId, type ProviderInstance } from '@taiji/shared'
import { INTEGRATION_TESTS_ENABLED } from '../../../../../test-guard/integration-gate.ts'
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

/** 手工 fixture 按契约权限 0600 落盘：默认 0644 会在首次读盘触发权限收敛告警，混进只断言损坏告警的用例。 */
function writePrivate(path: string, raw: string): void {
  writeFileSync(path, raw, { mode: 0o600 })
  chmodSync(path, 0o600)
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
  it('空文件（不存在）读为空 + 非损坏 + 不落盘文件', () => {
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
    // ensureFileExists 落盘（锁前）与 writeFileAtomic（rename + chmod）后均应 0600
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
      writePrivate(filePath, raw)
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
      { id: 'anthropic-2', instanceOf: 'anthropic', name: { a: 1 } },
      { id: 'anthropic-2', instanceOf: 'anthropic', apiKey: 123 },
      { id: 'anthropic-2', instanceOf: 'anthropic', enabled: 'false' },
    ]
    for (const bad of badEntries) {
      const raw = JSON.stringify({ version: 1, instances: [{ id: 'ok', instanceOf: 'anthropic' }, bad] })
      writePrivate(filePath, raw)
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

  it('存量端点三键（baseUrl / headers / authHeader，含类型错）不判损坏：已知但忽略、不进解析输出（2026-12-04 设计修订）', () => {
    const legacyEntries: unknown[] = [
      { id: 'anthropic-2', instanceOf: 'anthropic', baseUrl: null },
      { id: 'anthropic-2', instanceOf: 'anthropic', baseUrl: 123 },
      { id: 'anthropic-2', instanceOf: 'anthropic', headers: 'x' },
      { id: 'anthropic-2', instanceOf: 'anthropic', headers: { 'x-a': 1 } },
      { id: 'anthropic-2', instanceOf: 'anthropic', authHeader: 'false' },
      { id: 'anthropic-2', instanceOf: 'anthropic', baseUrl: 'https://gw.example/v1', headers: { 'x-a': 'b' }, authHeader: true, models: [{ id: 'm1', enabled: true, baseUrl: 'https://model-gw.example/v1' }] },
    ]
    for (const legacy of legacyEntries) {
      writePrivate(filePath, JSON.stringify({ version: 1, instances: [legacy] }))
      const { lines } = captureWarn(() => store.isCorruptedSync())
      expect(lines).toEqual([])
      expect(store.isCorruptedSync()).toBe(false)
      // 解析输出剥除三键；models override 条目的 baseUrl 同步剥除
      const seen = store.getSync('anthropic-2') as unknown as Record<string, unknown>
      const hasModels = Array.isArray((legacy as { models?: unknown }).models)
      expect(seen).toEqual({
        id: 'anthropic-2',
        instanceOf: 'anthropic',
        ...(hasModels ? { models: [{ id: 'm1', enabled: true }] } : {}),
      })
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

  it('宽容读边界不变：缺字段 = 默认值、未知字段忽略、models 非数组沿用宽容 → 不判损坏；存量端点键剥除', () => {
    writePrivate(filePath, JSON.stringify({
      version: 1,
      instances: [
        { id: 'anthropic', instanceOf: 'anthropic' },
        { id: 'anthropic-2', instanceOf: 'anthropic', apiKey: 'k', baseUrl: '', name: '', headers: {}, authHeader: false, enabled: false, customField: 'keep', models: 'garbage' },
      ],
    }))
    const { lines } = captureWarn(() => store.isCorruptedSync())
    expect(lines).toEqual([])
    expect(store.isCorruptedSync()).toBe(false)
    expect(store.getSync('anthropic-2')).toMatchObject({ enabled: false, customField: 'keep', models: 'garbage' })
    // 存量端点三键剥除（不进解析输出），其余未知键保留
    expect(store.getSync('anthropic-2')).not.toHaveProperty('baseUrl')
    expect(store.getSync('anthropic-2')).not.toHaveProperty('headers')
    expect(store.getSync('anthropic-2')).not.toHaveProperty('authHeader')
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
      expect(tmpPath).toMatch(new RegExp(`^${filePath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\.tmp[_-]${process.pid}-[0-9a-f]{12}$`))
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
    // 残留 = 两个在途 tmp + 他文件 tmp，断言的是集合：目录条目的先后由文件系统按文件名决定
    //（不是创建次序），tmp 名内嵌 pid / ppid，两者的先后随每次运行的进程号变化——按固定次序
    // 断言会随进程号取值偶发失败
    expect(tmpLeftovers().sort()).toEqual(
      [inFlightOtherProcess, inFlightOwnProcess, unrelated].map(path => path.slice(dir.length + 1)).sort(),
    )
  })

  it('构造时目录尚不存在：无残留可回收，不落盘任何文件', () => {
    const nested = join(dir, 'nested', 'provider-instances.json')
    const { lines } = captureWarn(() => new ProviderInstancesStore(nested).listSync())
    expect(lines).toEqual([])
    expect(existsSync(join(dir, 'nested'))).toBe(false)
  })
})

// ── addWithId：占用判定在落盘锁内（创建编排的落盘点）────────────────────────────

describe('ProviderInstancesStore addWithId', () => {
  it('占用集 = 锁内实例 id ∪ externalOccupied 读法的返回值；assign 据此定 id，返回实际落盘 id', async () => {
    await store.add({ ...baseInstance })
    const id = await store.addWithId(() => ['openai', 'anthropic-2'], occupied => {
      expect([...occupied].sort()).toEqual(['anthropic', 'anthropic-2', 'openai'])
      return { id: 'anthropic-3', instanceOf: 'anthropic' as ProviderId }
    })
    expect(id).toBe('anthropic-3')
    expect(store.listSync().map(i => i.id)).toEqual(['anthropic', 'anthropic-3'])
  })

  it('外部源在锁内取值：锁被另一写方占用时不取锁直接 ELOCKED，读法零调用（锁外取值 = 后进锁的创建拿着旧快照判占用）', async () => {
    mkdirSync(`${filePath}.lock`)
    const externalOccupied = vi.fn(() => ['openai'])
    try {
      await expect(store.addWithId(externalOccupied, () => ({ ...baseInstance }))).rejects.toMatchObject({ code: 'ELOCKED' })
      expect(externalOccupied).not.toHaveBeenCalled()
    } finally {
      rmdirSync(`${filePath}.lock`)
    }
    // 锁释放后读法在锁内被取到：占用集含外部源
    expect(await store.addWithId(externalOccupied, occupied => {
      expect(occupied.has('openai')).toBe(true)
      return { ...baseInstance }
    })).toBe('anthropic')
    expect(externalOccupied).toHaveBeenCalledTimes(1)
  })

  it('assign 无视占用集给出已存在 id → 纵深防御拒重（零文件变更）', async () => {
    await store.add({ ...baseInstance, apiKey: 'sk-keep' })
    const before = readFileSync(filePath, 'utf-8')
    await expect(store.addWithId(() => [], () => ({ ...baseInstance, apiKey: 'sk-clobber' }))).rejects.toThrow(/已存在同 id 实例: anthropic/)
    expect(readFileSync(filePath, 'utf-8')).toBe(before)
  })
})

// ── runIfIdNotInstance：通用写通道的占用裁决（开关表 R8「占用是双向的」的落盘点）────────
// setProvider / 导入 / 远程同步往 auth.json 写凭据之前经此进实例文件锁：id 已被实例占用即拒绝，
// 未占用才在同一临界区内落盘——与创建的占用判定（addWithId）互斥，两条写通道不会各留一条同 id 记录。

describe('ProviderInstancesStore runIfIdNotInstance（通用写通道占用裁决）', () => {
  it('id 已被实例占用 → 以 instance_id_occupied 拒绝，write 零执行、实例文件字节不变', async () => {
    await store.add({ ...baseInstance, apiKey: 'sk-instance' })
    const before = readFileSync(filePath, 'utf-8')
    const write = vi.fn(async () => 'written')
    await expect(store.runIfIdNotInstance('anthropic', write)).rejects.toMatchObject({
      code: 'instance_id_occupied',
      message: expect.stringContaining('已被 provider 实例占用'),
    })
    expect(write).not.toHaveBeenCalled()
    expect(readFileSync(filePath, 'utf-8')).toBe(before)
    expect(existsSync(`${filePath}.lock`)).toBe(false)
  })

  it('id 未被实例占用 → write 执行并透传结果；不落盘实例文件，锁目录用后即删', async () => {
    const write = vi.fn(async () => 'written')
    await expect(store.runIfIdNotInstance('openai', write)).resolves.toBe('written')
    expect(write).toHaveBeenCalledTimes(1)
    expect(existsSync(filePath)).toBe(false)
    expect(existsSync(`${filePath}.lock`)).toBe(false)
  })

  it('与创建互斥：裁决持锁期间到达的创建不落盘（ELOCKED，零文件变更），裁决结束后创建可重试', async () => {
    let locked!: () => void
    const inLock = new Promise<void>(resolve => { locked = resolve })
    let release!: () => void
    const hold = new Promise<void>(resolve => { release = resolve })
    // write 在锁内执行：它开始即裁决已持锁（事件驱动，不靠等待时长猜锁何时拿到）
    const admission = store.runIfIdNotInstance('openai', async () => { locked(); await hold })
    await inLock
    await expect(store.add({ ...baseInstance })).rejects.toMatchObject({ code: 'ELOCKED' })
    expect(store.listSync()).toEqual([])
    release()
    await expect(admission).resolves.toBeUndefined()
    await expect(store.add({ ...baseInstance })).resolves.toBeUndefined()
  })

  it('write 抛错原样上抛，锁照常释放（后续写入不被卡死）', async () => {
    const boom = new Error('auth.json write failed')
    await expect(store.runIfIdNotInstance('openai', async () => { throw boom })).rejects.toBe(boom)
    expect(existsSync(`${filePath}.lock`)).toBe(false)
    await expect(store.add({ ...baseInstance })).resolves.toBeUndefined()
  })

  it('实例文件损坏 / 不可读：fail-closed 拒绝（空实例集证明不了 id 未被占用，放行落盘的通用凭据在文件修复那一刻遮蔽同 id 实例），write 零执行、文件原样', async () => {
    for (const place of ['corrupt', 'directory'] as const) {
      rmSync(filePath, { force: true, recursive: true, maxRetries: 5, retryDelay: 20 })
      if (place === 'corrupt') writePrivate(filePath, '{truncated')
      else mkdirSync(filePath)
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const write = vi.fn(async () => 'written')
      try {
        await expect(store.runIfIdNotInstance('anthropic', write)).rejects.toThrow(
          /provider-instances\.json (损坏|不可读)，拒绝写入（.+恢复：/,
        )
        expect(write).not.toHaveBeenCalled()
      } finally {
        warn.mockRestore()
      }
      expect(existsSync(`${filePath}.lock`)).toBe(false)
    }
  })
})

// ── 不可读态（R6）：读不到与读到的不是合法内容同一处置 ──────────────────────────
// 路径被非常规文件占位或读取报错时：读侧降级（空实例 + corrupted 置位，不抛原始 errno），
// 告警带路径 + 原因 + 恢复指引；写侧拒写（不改写、不替换该路径），同样带指引。

/** 造 FIFO 占位；平台不支持（win32 无 mkfifo / mkfifo 不可用）时跳过当前用例并返回 false。 */
function mkfifoOrSkip(ctx: { skip(reason?: string): void }, path: string): boolean {
  if (process.platform === 'win32') {
    ctx.skip('win32 没有 mkfifo')
    return false
  }
  const made = spawnSync('mkfifo', [path])
  if (made.status !== 0) {
    ctx.skip(`mkfifo 不可用：${String(made.error ?? made.stderr)}`)
    return false
  }
  return true
}

// ── 降级态定位信息（corruptionSync）：设置页损坏提示的数据源——路径 + 原因 + 恢复指引 ──
// 提示只说「文件损坏，修复后重启」时用户无从下手：不知道改哪个文件、哪里不对，而读侧每次
// 读盘重新判定、并不需要重启。定位信息与同一时刻的降级告警出自同一次判定（warnCorrupt /
// unreadableRead 同一收口），两处不会各说各话。

describe('ProviderInstancesStore corruptionSync（降级态定位信息）', () => {
  const LEAK_CANARY = 'sk-LEAK-CANARY-0123456789'

  it('正常态 / 文件缺失 = null，零告警', async () => {
    expect(captureWarn(() => store.corruptionSync())).toEqual({ result: null, lines: [] })
    await store.add({ ...baseInstance, apiKey: 'sk-keep' })
    expect(captureWarn(() => store.corruptionSync())).toEqual({ result: null, lines: [] })
  })

  it.each([
    { name: '非法 JSON', raw: '{"version":1,"instances":[{', prefix: '非法 JSON（', warn: '损坏（非法 JSON）' },
    {
      name: 'schema 不符',
      raw: JSON.stringify({ version: 1, instances: [{ id: 'anthropic-2', instanceOf: 'anthropic', apiKey: LEAK_CANARY }, { instanceOf: 'anthropic' }] }),
      prefix: 'schema 不符（',
      warn: 'schema 不符: instances[1] shape (expect { id, instanceOf }): id must be a non-empty string',
    },
  ])('$name → 路径 + kind corrupt + 原因 + 恢复指引；原因与降级告警同源且不含条目值；修复后下一次查询即恢复', ({ raw, prefix, warn }) => {
    writePrivate(filePath, raw)
    const { result, lines } = captureWarn(() => ({ corruption: store.corruptionSync(), corrupted: store.isCorruptedSync() }))
    expect(result.corrupted).toBe(true)
    expect(result.corruption).toMatchObject({ path: filePath, kind: 'corrupt' })
    const reason = result.corruption?.reason ?? ''
    expect(reason.startsWith(prefix)).toBe(true)
    expect(reason.endsWith('）')).toBe(true)
    expect(result.corruption?.recovery).toContain('修复后无需重启')
    expect(result.corruption?.recovery).not.toContain('重启应用')
    // 定位到的判定在降级告警里同样可见（同一次判定；两个查询各读盘一次、各出一行）——
    // 非法 JSON 的解析错误消息是告警的第二个实参，schema 类原因内嵌在告警行里；
    // 定位信息进设置页 DOM，不带明文 key
    const located = reason.slice(prefix.length, -1)
    expect(located).not.toBe('')
    expect(lines).toHaveLength(2)
    for (const line of lines) {
      expect(line).toContain(warn)
      expect(line).toContain(located)
      expect(line).toContain(filePath)
    }
    expect(JSON.stringify(result.corruption)).not.toContain(LEAK_CANARY)

    writePrivate(filePath, JSON.stringify({ version: 1, instances: [] }))
    expect(store.corruptionSync()).toBeNull()
  })

  it('路径是目录（不可读）→ kind unreadable，原因陈述文件形态，恢复指引指向移除占位', () => {
    mkdirSync(filePath)
    const { result } = captureWarn(() => store.corruptionSync())
    expect(result).toEqual({
      path: filePath,
      kind: 'unreadable',
      reason: '路径是非常规文件（目录），同步读取会阻塞进程',
      recovery: '请移除该路径上的目录，恢复为普通文件；修复后无需重启，设置页重新打开即恢复',
    })
  })

  it('写侧拒写错误同样带定位到的原因（与读侧提示同一次判定的措辞）', async () => {
    writePrivate(filePath, '{"version":1,"instances":[{')
    await expect(store.add({ id: 'anthropic-2', instanceOf: 'anthropic' as ProviderId })).rejects.toThrow(/损坏，拒绝写入（非法 JSON（/)
    writePrivate(filePath, '{"version":1,"instances":{}}')
    await expect(store.update('anthropic', { name: 'x' })).rejects.toThrow(/损坏，拒绝写入（schema 不符（instances must be an array）/)
  })

  it('BOM 开头的合法 JSON 不判损坏：实例可见、corruptionSync = null、零告警；下一次经 store 写入的文件不带 BOM', async () => {
    writePrivate(filePath, `\uFEFF${JSON.stringify({ version: 1, instances: [{ ...baseInstance, apiKey: 'sk-bom' }] })}`)
    const { result, lines } = captureWarn(() => ({
      list: store.listSync(),
      corrupted: store.isCorruptedSync(),
      corruption: store.corruptionSync(),
    }))
    expect(result).toEqual({ list: [{ ...baseInstance, apiKey: 'sk-bom' }], corrupted: false, corruption: null })
    expect(lines).toEqual([])

    await store.update('anthropic', { name: 'renamed' })
    expect(readFileSync(filePath, 'utf-8').charCodeAt(0)).not.toBe(0xFEFF)
    expect(store.getSync('anthropic')).toMatchObject({ name: 'renamed', apiKey: 'sk-bom' })
  })

  it('BOM 开头的非法 JSON 仍判损坏（只剥 BOM，不掩盖内容问题）', () => {
    writePrivate(filePath, '\uFEFF{ not json')
    expect(captureWarn(() => ({ corrupted: store.isCorruptedSync(), corruption: store.corruptionSync() })).result).toMatchObject({
      corrupted: true,
      corruption: { path: filePath, kind: 'corrupt' },
    })
  })
})

describe('ProviderInstancesStore 不可读态', () => {
  it('路径是目录 → 读前判常规文件即降级：不抛、空实例、corrupted 置位；告警带路径 + 形态 + 恢复指引，目录不动', () => {
    mkdirSync(filePath)
    const { result, lines } = captureWarn(() => ({ list: store.listSync(), corrupted: store.isCorruptedSync() }))
    expect(result).toEqual({ list: [], corrupted: true })
    expect(lines).toHaveLength(2)
    for (const line of lines) {
      expect(line).toContain(filePath)
      expect(line).toContain('非常规文件（目录）')
      // 恢复指引不要求重启：读侧每次读盘重新判定
      expect(line).toContain('恢复为普通文件；修复后无需重启')
      expect(line).not.toContain('重启应用')
    }
    expect(lstatSync(filePath).isDirectory()).toBe(true)
  })

  it('符号链接（指向普通文件）→ lstat 不跟随：按非常规文件降级，不读链接目标', () => {
    const target = join(dir, 'elsewhere.json')
    writeFileSync(target, JSON.stringify({ version: 1, instances: [{ ...baseInstance, apiKey: 'sk-TARGET-KEY' }] }))
    symlinkSync(target, filePath)
    const { result, lines } = captureWarn(() => store.listSync())
    expect(result).toEqual([])
    expect(lines.join('\n')).toContain('非常规文件（symlink）')
    expect(lines.join('\n')).not.toContain('sk-TARGET-KEY')
    expect(lstatSync(filePath).isSymbolicLink()).toBe(true)
    expect(readFileSync(target, 'utf-8')).toContain('sk-TARGET-KEY')
  })

  it('符号链接（指向普通文件）→ 写侧拒写：四个写入口都不替换链接，目标字节不变', async () => {
    const target = join(dir, 'elsewhere.json')
    const targetBytes = JSON.stringify({ version: 1, instances: [{ ...baseInstance, apiKey: 'sk-TARGET-KEY' }] })
    writeFileSync(target, targetBytes)
    symlinkSync(target, filePath)
    const writes = [
      () => store.add({ id: 'anthropic-2', instanceOf: 'anthropic' as ProviderId, apiKey: 'sk-NEW' }),
      () => store.addWithId(() => [], () => ({ id: 'anthropic-3', instanceOf: 'anthropic' as ProviderId, apiKey: 'sk-NEW' })),
      () => store.update('anthropic', { name: 'renamed' }),
      () => store.remove('anthropic'),
    ]
    for (const write of writes) {
      await expect(write()).rejects.toThrow(/不可读，拒绝写入（路径是非常规文件（symlink）/)
    }
    // 首写被替换的形态不出现：路径上仍是链接，用户维护的那份目标文件原样
    expect(lstatSync(filePath).isSymbolicLink()).toBe(true)
    expect(readFileSync(target, 'utf-8')).toBe(targetBytes)
    expect(existsSync(`${filePath}.lock`)).toBe(false)
  })

  it('悬空符号链接 → 写侧不在链接目标位置凭空建文件：拒写、链接原样、目标仍不存在', async () => {
    // 目标父目录存在（加密卷 / dotfiles 托管形态）：existsSync 跟随链接判「不存在」，
    // 旧实现在这里沿链接 writeFileSync 建出目标文件
    const vaultDir = join(dir, 'vault')
    mkdirSync(vaultDir)
    const target = join(vaultDir, 'real.json')
    symlinkSync(target, filePath)
    await expect(store.add({ id: 'anthropic-2', instanceOf: 'anthropic' as ProviderId, apiKey: 'sk-NEW' })).rejects.toThrow(
      /不可读，拒绝写入（路径是非常规文件（symlink）/,
    )
    await expect(store.addWithId(() => [], () => ({ id: 'anthropic-3', instanceOf: 'anthropic' as ProviderId }))).rejects.toThrow(/非常规文件（symlink）/)
    await expect(store.update('anthropic-2', { name: 'x' })).rejects.toThrow(/非常规文件（symlink）/)
    expect(existsSync(target)).toBe(false)
    expect(lstatSync(filePath).isSymbolicLink()).toBe(true)
    expect(readdirSync(vaultDir)).toEqual([])
    expect(existsSync(`${filePath}.lock`)).toBe(false)
  })

  it('权限不足（mode 000）→ 读侧降级不抛 EACCES，告警带路径 + 错误码 + 恢复指引；写侧拒写带指引且文件不动；权限恢复后原内容读回', async (ctx) => {
    if (process.getuid?.() === 0) ctx.skip('root 无视权限位：mode 000 也读得到，构不成 EACCES')
    await store.add({ ...baseInstance, apiKey: 'sk-keep' })
    const committed = readFileSync(filePath, 'utf-8')
    chmodSync(filePath, 0o000)
    try {
      const { result, lines } = captureWarn(() => ({ list: store.listSync(), corrupted: store.isCorruptedSync() }))
      expect(result).toEqual({ list: [], corrupted: true })
      expect(lines.length).toBeGreaterThanOrEqual(2)
      for (const line of lines) {
        expect(line).toContain(filePath)
        expect(line).toContain('EACCES（权限不足）')
        expect(line).toContain('修复后无需重启')
        expect(line).not.toContain('重启应用')
        expect(line).not.toContain('sk-keep')
      }
      // 定位信息（设置页提示的数据源）：kind unreadable + OS 错误码，权限恢复后下一次查询即 null
      expect(captureWarn(() => store.corruptionSync()).result).toEqual({
        path: filePath,
        kind: 'unreadable',
        reason: '读取失败（EACCES（权限不足））',
        recovery: expect.stringContaining('修复后无需重启'),
      })
      await expect(store.add({ id: 'anthropic-2', instanceOf: 'anthropic' as ProviderId })).rejects.toThrow(
        /不可读，拒绝写入（读取失败（EACCES（权限不足））；原文件原位保留。恢复：/,
      )
      expect(statSync(filePath).mode & 0o777).toBe(0o000)
      expect(existsSync(`${filePath}.lock`)).toBe(false)
    } finally {
      chmodSync(filePath, 0o600)
    }
    expect(readFileSync(filePath, 'utf-8')).toBe(committed)
    expect(store.listSync()).toEqual([{ ...baseInstance, apiKey: 'sk-keep' }])
    expect(store.isCorruptedSync()).toBe(false)
  })

  // mkfifo 是造 FIFO 占位的唯一手段（node:fs 没有建 FIFO 的 API）：真子进程调用挂集成门控。
  // 守卫行（读前判常规文件）在目录 / symlink 用例已守住；FIFO 是唯一让同步读挂起而不报错
  // 的形态，单独留一档证明「不挂起」本身。
  describe.skipIf(!INTEGRATION_TESTS_ENABLED)('路径是 FIFO', () => {
    it('同步读在 readFileSync 上永久阻塞（runtime 主进程随之冻结）→ 读前判定即降级', (ctx) => {
      if (!mkfifoOrSkip(ctx, filePath)) return
      // 守卫缺失时下面这次同步读阻塞到 vitest 超时
      const { result, lines } = captureWarn(() => store.listSync())
      expect(result).toEqual([])
      expect(lines.join('\n')).toContain('非常规文件（FIFO）')
    })
  })
})

// ── 权限收敛：既存宽权限文件（手工创建 / 备份还原的 0644）读路径收紧到 0600 ──────────
// 0600 契约此前只落在写路径（写入 mode + chmod）；不经 store 写出的宽权限文件在首次写入前
// 对同机其他用户可读。读路径发现即收紧；收紧失败只告警不阻断读。

describe('ProviderInstancesStore 权限收敛', () => {
  const modeOf = () => (statSync(filePath).mode & 0o777).toString(8)
  const handmade = (mode: number) => {
    writeFileSync(filePath, JSON.stringify({ version: 1, instances: [{ ...baseInstance, apiKey: 'sk-handmade' }] }))
    chmodSync(filePath, mode)
  }

  // Windows 的 mode 位不表达访问控制（常规文件恒报 0666），收敛在产品侧不做，断言面同样不成立
  describe.skipIf(process.platform === 'win32')('POSIX 权限位', () => {
    it.each(['644', '640', '604', '666'] as const)('手工 %s 文件 → 读到实例且收紧为 600；一行告警可观测，之后的读不再告警', (mode) => {
      handmade(Number.parseInt(mode, 8))
      const first = captureWarn(() => ({ list: store.listSync(), mode: modeOf() }))
      expect(first.result).toEqual({ list: [{ ...baseInstance, apiKey: 'sk-handmade' }], mode: '600' })
      expect(first.lines).toHaveLength(1)
      expect(first.lines[0]).toContain('权限过宽')
      expect(first.lines[0]).toContain(mode)
      expect(first.lines[0]).toContain('已收紧为 0600')
      expect(first.lines[0]).toContain(filePath)
      expect(first.lines[0]).not.toContain('sk-handmade')
      expect(captureWarn(() => [store.listSync(), store.isCorruptedSync(), store.getSync('anthropic')]).lines).toEqual([])
    })

    it('收紧失败（EPERM：属主不是当前用户）→ 不阻断读：实例照常可见，告警带路径 + 原因 + 恢复指引，权限保持原样', async () => {
      handmade(0o644)
      const chmod = vi.spyOn(fs, 'chmodSync').mockImplementation(() => {
        throw Object.assign(new Error(`EPERM: operation not permitted, chmod '${filePath}'`), { code: 'EPERM' })
      })
      try {
        const { result, lines } = captureWarn(() => ({ list: store.listSync(), corrupted: store.isCorruptedSync(), mode: modeOf() }))
        expect(result).toEqual({ list: [{ ...baseInstance, apiKey: 'sk-handmade' }], corrupted: false, mode: '644' })
        expect(lines).toHaveLength(2)
        for (const line of lines) {
          expect(line).toContain('权限过宽')
          expect(line).toContain('收紧失败')
          expect(line).toContain('EPERM')
          expect(line).toContain('chmod 600')
          expect(line).toContain(filePath)
          expect(line).not.toContain('sk-handmade')
        }
        expect(await store.getSync('anthropic')).toEqual({ ...baseInstance, apiKey: 'sk-handmade' })
      } finally {
        chmod.mockRestore()
      }
    })

    it('chmod 不报错但权限位不变（文件系统不认权限位，如 Windows 恒报 0666）→ 无可收敛：不告警、不阻断读', () => {
      handmade(0o644)
      const chmod = vi.spyOn(fs, 'chmodSync').mockImplementation(() => {})
      try {
        const { result, lines } = captureWarn(() => ({ list: store.listSync(), mode: modeOf() }))
        expect(result).toEqual({ list: [{ ...baseInstance, apiKey: 'sk-handmade' }], mode: '644' })
        expect(chmod).toHaveBeenCalledTimes(1)
        expect(lines).toEqual([])
      } finally {
        chmod.mockRestore()
      }
    })
  })

  it.each(['600', '400'] as const)('仅属主权限位（%s）不触碰：零告警、mode 不变', (mode) => {
    handmade(Number.parseInt(mode, 8))
    const { result, lines } = captureWarn(() => ({ ids: store.listSync().map(i => i.id), mode: modeOf() }))
    expect(result).toEqual({ ids: ['anthropic'], mode })
    expect(lines).toEqual([])
  })
})

// ── 锁冲突回执：锁冲突即拒绝（不等待不重试），文案只陈述取锁失败方能判定的事实 ──

describe('ProviderInstancesStore 锁冲突回执', () => {
  it('同拍并发写：撞锁方 ELOCKED——文案说「另一写方可能仍在临界区」并指引先重试，不判定对方崩溃、不直接指引删锁；被拒方零文件变更', async () => {
    const writers = 12
    const settled = await Promise.allSettled(Array.from({ length: writers }, (_, i) =>
      store.add({ id: `p-${i}`, instanceOf: 'anthropic' as ProviderId, apiKey: `k-${i}` }),
    ))
    const rejections = settled.flatMap(r => (r.status === 'rejected' ? [r.reason as NodeJS.ErrnoException] : []))
    // 12 路在同一拍取锁：首路持锁期间其余路取锁必撞
    expect(rejections.length).toBeGreaterThan(0)
    for (const err of rejections) {
      expect(err.code).toBe('ELOCKED')
      expect(err.message).toContain('另一写方可能仍在临界区，本次写入未执行')
      expect(err.message).toContain('稍后重试本次写入')
      expect(err.message).not.toContain('已崩溃')
      expect(err.message).not.toContain('确认无并发写入方后删除')
    }
    expect(store.listSync()).toHaveLength(writers - rejections.length)
    expect(existsSync(`${filePath}.lock`)).toBe(false)
  })
})

// ── 删除中断登记（恢复记录）：实例文件同目录的旁挂文件，记「清理步还欠哪些」 ──

describe('ProviderInstancesStore 删除中断登记（恢复记录）', () => {
  const runLogPath = (): string => `${filePath}.delete-pending.json`
  const modeOf = (): string => (statSync(runLogPath()).mode & 0o777).toString(8)
  const firstInstanceRecord = { id: 'anthropic', firstInstance: true, oldDefault: { provider: 'anthropic', modelId: 'claude-sonnet-4-5' } }

  it('无登记：读为空数组、零告警、不落盘文件；清除不存在的登记同样不落盘', () => {
    const { result, lines } = captureWarn(() => store.listInterruptedDeletes())
    expect(result).toEqual([])
    expect(lines).toEqual([])
    store.clearInterruptedDelete('anthropic-2')
    expect(existsSync(runLogPath())).toBe(false)
  })

  it('登记落盘 → 回读同值（同目录旁挂文件、0600、只含 id 与 default 基准不含凭据）；同 id 覆盖、多 id 并存；清除末条即删文件', () => {
    const secondRecord = { id: 'anthropic-2', firstInstance: false, oldDefault: null }
    const { lines } = captureWarn(() => {
      store.recordInterruptedDelete(firstInstanceRecord)
      store.recordInterruptedDelete(secondRecord)
    })
    expect(lines).toEqual([])
    expect(runLogPath()).toBe(join(dir, 'provider-instances.json.delete-pending.json'))
    expect(modeOf()).toBe('600')
    expect(JSON.parse(readFileSync(runLogPath(), 'utf-8'))).toEqual({ version: 1, deletes: [firstInstanceRecord, secondRecord] })
    expect(readFileSync(runLogPath(), 'utf-8')).not.toContain('apiKey')

    // 同 id 覆盖（首删与续删失败登记的是同一条删除）
    const secondResumed = { ...secondRecord, oldDefault: { provider: 'anthropic-2', modelId: 'claude-fable-5' } }
    store.recordInterruptedDelete(secondResumed)
    expect(store.listInterruptedDeletes()).toEqual([firstInstanceRecord, secondResumed])

    store.clearInterruptedDelete('anthropic')
    expect(store.listInterruptedDeletes()).toEqual([secondResumed])
    store.clearInterruptedDelete('anthropic-2')
    expect(existsSync(runLogPath())).toBe(false)
    expect(tmpLeftovers()).toEqual([])
  })

  it('损坏（非法 JSON / 形态不符）→ 按无登记处理 + 告警带路径、原因与恢复动作；之后的新登记可落盘（恢复记录可用）', () => {
    writePrivate(runLogPath(), '{"version":1,"deletes":[{"id":"anthropic-2","firstInstance":"yes","oldDefault":null}]}')
    const shape = captureWarn(() => store.listInterruptedDeletes())
    expect(shape.result).toEqual([])
    expect(shape.lines).toHaveLength(1)
    expect(shape.lines[0]).toContain('删除中断登记损坏')
    expect(shape.lines[0]).toContain('deletes[0] firstInstance must be a boolean')
    expect(shape.lines[0]).toContain('不会自动续删')
    expect(shape.lines[0]).toContain(runLogPath())

    writePrivate(runLogPath(), '{"version":1,"deletes":[{')
    const illegal = captureWarn(() => store.listInterruptedDeletes())
    expect(illegal.result).toEqual([])
    expect(illegal.lines[0]).toContain('非法 JSON')

    // 损坏的登记被新登记覆盖（恢复记录重新可用）：覆盖前的那次读照常出一行损坏告警，写入本身零告警
    const { lines } = captureWarn(() => store.recordInterruptedDelete(firstInstanceRecord))
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain('删除中断登记损坏')
    const after = captureWarn(() => store.listInterruptedDeletes())
    expect(after.result).toEqual([firstInstanceRecord])
    expect(after.lines).toEqual([])
  })

  it('路径被目录占位 → 读侧按无登记处理 + 告警；登记写不下即上抛（登记先于删除链 ① 写就，写不下登记删除不得开始）；清除仍只告警（登记留在盘上只会多跑一遍幂等清理）', () => {
    mkdirSync(runLogPath())
    const read = captureWarn(() => store.listInterruptedDeletes())
    expect(read.result).toEqual([])
    expect(read.lines.some(line => line.includes('删除中断登记不可读') && line.includes('目录') && line.includes(runLogPath()))).toBe(true)
    expect(() => store.recordInterruptedDelete(firstInstanceRecord)).toThrow(
      /删除中断登记落盘失败（EISDIR（目标是目录）），删除未开始。恢复：/,
    )
    expect(statSync(runLogPath()).isDirectory()).toBe(true)
    const clear = captureWarn(() => store.clearInterruptedDelete('anthropic'))
    expect(statSync(runLogPath()).isDirectory()).toBe(true)
    expect(clear.lines.filter(line => line.includes('删除中断登记清除失败'))).toHaveLength(1)
    expect(tmpLeftovers()).toEqual([])
  })

  it('原子写失败上抛、删除不得开始（登记先于删除链 ① 写就，写不下登记就没有「中断后可续删」的凭据）；不留 tmp', () => {
    const originalRename = fs.renameSync
    const rename = vi.spyOn(fs, 'renameSync').mockImplementation(() => {
      throw new Error('ENOSPC: no space left on device')
    })
    try {
      expect(() => store.recordInterruptedDelete(firstInstanceRecord)).toThrow(/删除中断登记落盘失败.*删除未开始/)
    } finally {
      rename.mockRestore()
    }
    expect(originalRename).toBeInstanceOf(Function)
    expect(existsSync(runLogPath())).toBe(false)
    expect(tmpLeftovers()).toEqual([])
  })

  it('构造时回收登记文件 tmp 家族的崩溃残留（不含凭据：告警文案不提明文凭据）；写方仍活的在途 tmp 不动', () => {
    const staleDeadWriter = `${runLogPath()}.tmp-${NO_SUCH_PID}-0123456789ab`
    const inFlightOwnProcess = `${runLogPath()}.tmp-${process.pid}-0123456789ab`
    writeFileSync(staleDeadWriter, '{}')
    writeFileSync(inFlightOwnProcess, '{}')

    const { result, lines } = captureWarn(() => new ProviderInstancesStore(filePath).listInterruptedDeletes())
    expect(result).toEqual([])
    expect(existsSync(staleDeadWriter)).toBe(false)
    expect(existsSync(inFlightOwnProcess)).toBe(true)
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain('已回收 1 个')
    expect(lines[0]).toContain('不含凭据')
    expect(lines[0]).not.toContain('明文凭据')
  })
})
