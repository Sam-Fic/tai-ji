/**
 * RemoteHostStore 单测（remote-hosts.json 加密存档）。
 *
 * 覆盖：加密 roundtrip（伪 safeStorage）、盘上无明文 token、明文兜底形态
 * （safeStorage 不可用）、损坏容错（非法 JSON / 结构不合法 / 解密失败 / 记录不合法
 * → 空表不 crash；原文件另存副本 remote-hosts.json.corrupt.bak）、非常规文件占位
 * （FIFO：不读取、不阻塞启动）、读侧归位（BOM / 明文文件权限 0600）、写盘失败内存表
 * 不变（只读目录）、新建父目录权限 0700、编辑 token 缺省保留 / 覆盖、未知 id 编辑
 * throw、remove 幂等、recordConnected 落盘、0600 权限、View 永不携带 token。
 *
 * 数据目录注入 mkdtemp tmp 自建自删（红线：禁触真实数据目录）。权限类用例依赖 POSIX
 * 权限语义，win32 不跑；root 不受权限位约束，只读目录用例在 root 下跳过。
 *
 * 运行：cd apps/electron/main && npx vitest run test/remote-link-host-store.test.ts
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { spawnSync } from 'node:child_process'
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync, existsSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RemoteHostStore, REMOTE_HOSTS_FILENAME } from '../remote-link/host-store.js'
import { fakeSafeStorage } from './fake-remote-runtime.js'

const TOKEN_A = 'a'.repeat(64)
const TOKEN_B = 'b'.repeat(64)

/** 内容损坏时原文件的副本文件名（盘上契约，与实现常量对账）。 */
const CORRUPT_BACKUP_FILENAME = `${REMOTE_HOSTS_FILENAME}.corrupt.bak`

/** 权限位掩码：stat.mode 的低 9 位。 */
const PERMISSION_BITS = 0o777

let dataDir: string

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'remote-host-store-'))
})

afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})

function makeStore(overrides: Partial<{ encryptionAvailable: boolean; dataDir: string }> = {}): RemoteHostStore {
  const safeStorage = overrides.encryptionAvailable === false
    ? { ...fakeSafeStorage, isEncryptionAvailable: () => false }
    : fakeSafeStorage
  return new RemoteHostStore({ safeStorage, dataDir: overrides.dataDir ?? dataDir })
}

function filePath(): string {
  return join(dataDir, REMOTE_HOSTS_FILENAME)
}

function permissionBits(path: string): number {
  return statSync(path).mode & PERMISSION_BITS
}

/** 合法明文 envelope（单条记录）。 */
function plaintextEnvelope(): string {
  return JSON.stringify({
    version: 1,
    encrypted: false,
    hosts: [{ id: 'x', name: 'n', host: 'h', port: 1, token: TOKEN_A, createdAt: 1 }],
  })
}

describe('加密 roundtrip', () => {
  it('save 后盘上为 encrypted envelope，不含明文 token；重载读回一致', () => {
    const store = makeStore()
    const view = store.save({ name: '家里 Mac mini', host: 'mini.local', port: 5760, token: TOKEN_A })
    expect('token' in view).toBe(false)
    expect(view.name).toBe('家里 Mac mini')

    const raw = readFileSync(filePath(), 'utf-8')
    expect(raw).toContain('"encrypted": true')
    expect(raw).not.toContain(TOKEN_A)
    expect(raw).not.toContain('mini.local')

    const reloaded = makeStore()
    const views = reloaded.listViews()
    expect(views).toHaveLength(1)
    expect(views[0]).toMatchObject({ id: view.id, name: '家里 Mac mini', host: 'mini.local', port: 5760 })
    expect('token' in views[0]!).toBe(false)
    // main 内部 get 可取完整记录（connect 用），token 在场
    expect(reloaded.get(view.id)?.token).toBe(TOKEN_A)
  })

  it('文件权限 0600（token 等同远程凭据，禁 group/other 读）', () => {
    const store = makeStore()
    store.save({ name: 'n', host: 'h', port: 1, token: TOKEN_A })
    expect(store.fileMode()).toBe(0o600)
  })
})

describe('明文兜底（safeStorage 不可用）', () => {
  it('落盘 plaintext envelope（0600 仍是唯一防线）；下次加密可用保存时转加密', () => {
    const store = makeStore({ encryptionAvailable: false })
    store.save({ name: 'n', host: 'h', port: 1, token: TOKEN_A })
    const raw = readFileSync(filePath(), 'utf-8')
    expect(raw).toContain('"encrypted": false')
    expect(store.fileMode()).toBe(0o600)

    const upgraded = makeStore()
    upgraded.save({ id: upgraded.listViews()[0]!.id, name: 'n2', host: 'h', port: 2 })
    const rawAfter = readFileSync(filePath(), 'utf-8')
    expect(rawAfter).toContain('"encrypted": true')
    expect(rawAfter).not.toContain(TOKEN_A)
  })
})

describe('损坏容错（空表 + 不 crash）', () => {
  it('非法 JSON → 空表，原文件不动', () => {
    writeFileSync(filePath(), '{not json', 'utf-8')
    const store = makeStore()
    expect(store.listViews()).toEqual([])
    expect(readFileSync(filePath(), 'utf-8')).toBe('{not json')
  })

  it('解密失败（keyring 换钥匙）→ 空表', () => {
    writeFileSync(filePath(), JSON.stringify({ version: 1, encrypted: true, payload: Buffer.from('no-prefix').toString('base64') }), 'utf-8')
    expect(makeStore().listViews()).toEqual([])
  })

  it('记录字段不合法（token 非 64-hex）→ all-or-nothing 空表', () => {
    const plaintext = { version: 1, encrypted: false, hosts: [{ id: 'x', name: 'n', host: 'h', port: 1, token: 'short', createdAt: 1 }] }
    writeFileSync(filePath(), JSON.stringify(plaintext), 'utf-8')
    expect(makeStore().listViews()).toEqual([])
  })

  it('记录字段超界（name 101 字符 / host 254 字符超长度上界）→ all-or-nothing 空表', () => {
    const plaintext = {
      version: 1,
      encrypted: false,
      hosts: [{ id: 'x', name: 'n'.repeat(101), host: 'h'.repeat(254), port: 1, token: TOKEN_A, createdAt: 1 }],
    }
    writeFileSync(filePath(), JSON.stringify(plaintext), 'utf-8')
    expect(makeStore().listViews()).toEqual([])
  })

  it('缺文件 → 空表且不产生文件', () => {
    const store = makeStore()
    expect(store.listViews()).toEqual([])
    expect(existsSync(filePath())).toBe(false)
  })

  it('内容损坏：原文件另存副本 remote-hosts.json.corrupt.bak（0600），降级后的首次保存不触及副本', () => {
    const corrupt = '{"version":1,"encrypted":true,"payload":"no-prefix'
    writeFileSync(filePath(), corrupt, 'utf-8')
    const store = makeStore()
    expect(store.listViews()).toEqual([])
    const backupPath = join(dataDir, CORRUPT_BACKUP_FILENAME)
    expect(readFileSync(backupPath, 'utf-8')).toBe(corrupt)
    expect(permissionBits(backupPath)).toBe(0o600)

    // 降级空表后的首次保存整文件覆盖原存档；副本仍是原损坏字节（手工抢救的来源）
    store.save({ name: 'n', host: 'h', port: 1, token: TOKEN_A })
    expect(readFileSync(backupPath, 'utf-8')).toBe(corrupt)
    expect(readFileSync(filePath(), 'utf-8')).not.toBe(corrupt)
    expect(makeStore().listViews()).toHaveLength(1)
  })

  it('再次遇到损坏文件：副本覆盖上一次的', () => {
    const backupPath = join(dataDir, CORRUPT_BACKUP_FILENAME)
    writeFileSync(backupPath, 'stale', 'utf-8')
    writeFileSync(filePath(), '{not json', 'utf-8')
    expect(makeStore().listViews()).toEqual([])
    expect(readFileSync(backupPath, 'utf-8')).toBe('{not json')
  })

  it('副本位是 FIFO：跳过副本不阻塞（copyFileSync 开 FIFO 写端会挂起——R-复审-1）', (ctx) => {
    writeFileSync(filePath(), '{not json', 'utf-8')
    const backupPath = join(dataDir, CORRUPT_BACKUP_FILENAME)
    if (!mkfifoOrSkip(ctx, backupPath)) return
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      // 修复缺席时表现为挂起：copyFileSync 打开 FIFO 写端阻塞到有读取方为止
      expect(makeStore().listViews()).toEqual([])
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('副本位'))
      // FIFO 未被当作副本覆盖（仍是非常规文件，不产生常规文件副本）
      expect(lstatSync(backupPath).isFIFO()).toBe(true)
    } finally {
      warnSpy.mockRestore()
    }
  })
})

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

describe('非常规文件占位（FIFO 不读取，防启动阻塞）', () => {
  // 修复缺席时这两条表现为挂起而不是断言失败：readFileSync 打开 FIFO 后阻塞到有写入方为止
  it('remote-hosts.json 是 FIFO：不读取，降级空表 + 告警', (ctx) => {
    if (!mkfifoOrSkip(ctx, filePath())) return
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      expect(makeStore().listViews()).toEqual([])
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining(`${REMOTE_HOSTS_FILENAME} 不是常规文件`))
    } finally {
      errorSpy.mockRestore()
    }
  })

  it('remote-hosts.json 是指向 FIFO 的符号链接：同样按不是常规文件降级', (ctx) => {
    const fifoPath = join(dataDir, 'fifo')
    if (!mkfifoOrSkip(ctx, fifoPath)) return
    symlinkSync(fifoPath, filePath())
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      expect(makeStore().listViews()).toEqual([])
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining(`${REMOTE_HOSTS_FILENAME} 不是常规文件`))
    } finally {
      errorSpy.mockRestore()
    }
  })
})

describe('读侧归位（BOM / 明文文件权限）', () => {
  it('带 BOM 的合法存档照常读出（不误判为非法 JSON）', () => {
    makeStore().save({ name: 'n', host: 'h', port: 1, token: TOKEN_A })
    writeFileSync(filePath(), `\uFEFF${readFileSync(filePath(), 'utf-8')}`, 'utf-8')
    expect(makeStore().listViews()).toHaveLength(1)
  })

  it('明文存档权限 0644：读后归位 0600', () => {
    writeFileSync(filePath(), plaintextEnvelope(), { mode: 0o644 })
    chmodSync(filePath(), 0o644)
    expect(permissionBits(filePath())).toBe(0o644)
    const store = makeStore({ encryptionAvailable: false })
    expect(store.listViews()).toHaveLength(1)
    expect(store.fileMode()).toBe(0o600)
  })
})

describe('写盘失败与目录权限', () => {
  it('只读目录（0500）：save 新建 / save 编辑 / remove / recordConnected 抛错后，内存表与盘面一致', () => {
    if (process.platform === 'win32') return // POSIX 目录权限语义，win32 不跑本用例
    if (process.getuid?.() === 0) return // root 不受权限位约束，造不出写失败
    const store = makeStore()
    const kept = store.save({ name: 'keep', host: 'h', port: 1, token: TOKEN_A })
    store.save({ name: 'second', host: 'h2', port: 2, token: TOKEN_B })
    chmodSync(dataDir, 0o500)
    try {
      expect(() => store.save({ name: 'new', host: 'h3', port: 3, token: TOKEN_A })).toThrow('EACCES')
      expect(() => store.save({ id: kept.id, name: 'renamed', host: 'h', port: 1 })).toThrow('EACCES')
      expect(() => store.remove(kept.id)).toThrow('EACCES')
      expect(() => store.recordConnected(kept.id, 1700000000000)).toThrow('EACCES')
      expect(store.listViews().map((view) => view.name)).toEqual(['keep', 'second'])
      expect(store.get(kept.id)?.lastConnectedAt).toBeUndefined()
    } finally {
      chmodSync(dataDir, 0o700)
    }
    // 与盘面一致：恢复可写后重载，读回的记录与内存表逐项相同
    expect(makeStore().listViews()).toEqual(store.listViews())
  })

  it('由本 store 新建的存档目录权限 0700（中间层同）；已存在的目录不改权限', () => {
    const nested = join(dataDir, 'nested', 'store')
    makeStore({ dataDir: nested }).save({ name: 'n', host: 'h', port: 1, token: TOKEN_A })
    expect(permissionBits(join(dataDir, 'nested'))).toBe(0o700)
    expect(permissionBits(nested)).toBe(0o700)

    const existing = join(dataDir, 'existing')
    mkdirSync(existing, { mode: 0o755 })
    chmodSync(existing, 0o755)
    makeStore({ dataDir: existing }).save({ name: 'n', host: 'h', port: 1, token: TOKEN_A })
    expect(permissionBits(existing)).toBe(0o755)
  })
})

describe('CRUD', () => {
  it('编辑 token 缺省保留原值；传入新 token 覆盖', () => {
    const store = makeStore()
    const view = store.save({ name: 'n', host: 'h', port: 1, token: TOKEN_A })
    const edited = store.save({ id: view.id, name: 'n2', host: 'h2', port: 2 })
    expect(edited).toMatchObject({ id: view.id, name: 'n2', host: 'h2', port: 2 })
    expect(store.get(view.id)?.token).toBe(TOKEN_A)

    store.save({ id: view.id, name: 'n3', host: 'h', port: 3, token: TOKEN_B })
    expect(store.get(view.id)?.token).toBe(TOKEN_B)
  })

  it('编辑未知 id throw（invoke rejection 显形，不静默转新建）', () => {
    const store = makeStore()
    expect(() => store.save({ id: 'ghost', name: 'n', host: 'h', port: 1 })).toThrow()
    expect(store.listViews()).toHaveLength(0)
  })

  it('remove 幂等（不存在 no-op 不落盘）；recordConnected 落盘且重载可见', () => {
    const store = makeStore()
    const view = store.save({ name: 'n', host: 'h', port: 1, token: TOKEN_A })
    store.remove('ghost')
    store.remove(view.id)
    expect(store.listViews()).toHaveLength(0)

    const view2 = store.save({ name: 'n2', host: 'h', port: 2, token: TOKEN_A })
    store.recordConnected(view2.id, 1700000000000)
    const reloaded = makeStore()
    expect(reloaded.get(view2.id)?.lastConnectedAt).toBe(1700000000000)
  })

  it('listViews 永不携带 token（View 收窄面）', () => {
    const store = makeStore()
    store.save({ name: 'n', host: 'h', port: 1, token: TOKEN_A })
    for (const view of store.listViews()) {
      expect('token' in view).toBe(false)
    }
  })
})
