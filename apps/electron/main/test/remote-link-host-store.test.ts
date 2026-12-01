/**
 * RemoteHostStore 单测（remote-hosts.json 加密存档）。
 *
 * 覆盖：加密 roundtrip（伪 safeStorage）、盘上无明文 token、明文兜底形态
 * （safeStorage 不可用）、损坏容错（非法 JSON / 结构不合法 / 解密失败 / 记录不合法
 * → 空表不 crash）、编辑 token 缺省保留 / 覆盖、未知 id 编辑 throw、remove 幂等、
 * recordConnected 落盘、0600 权限、View 永不携带 token。
 *
 * 数据目录注入 mkdtemp tmp 自建自删（红线：禁触真实数据目录）。
 *
 * 运行：cd apps/electron/main && npx vitest run test/remote-link-host-store.test.ts
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RemoteHostStore, REMOTE_HOSTS_FILENAME } from '../remote-link/host-store.js'
import { fakeSafeStorage } from './fake-remote-runtime.js'

const TOKEN_A = 'a'.repeat(64)
const TOKEN_B = 'b'.repeat(64)

let dataDir: string

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'remote-host-store-'))
})

afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})

function makeStore(overrides: Partial<{ encryptionAvailable: boolean }> = {}): RemoteHostStore {
  const safeStorage = overrides.encryptionAvailable === false
    ? { ...fakeSafeStorage, isEncryptionAvailable: () => false }
    : fakeSafeStorage
  return new RemoteHostStore({ safeStorage, dataDir })
}

function filePath(): string {
  return join(dataDir, REMOTE_HOSTS_FILENAME)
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

  it('缺文件 → 空表且不产生文件', () => {
    const store = makeStore()
    expect(store.listViews()).toEqual([])
    expect(existsSync(filePath())).toBe(false)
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
