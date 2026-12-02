/**
 * 连接成功存档记账单测（archive-connected 纯函数，best-effort 语义）。
 *
 * 覆盖：直连 save=true 的 name 派生（缺省 hostname 的空值回退 host——远端 hostname 可为
 * ''，空 name 落盘会让读侧复检按 all-or-nothing 降级整表，R-复审-2；超长截到
 * REMOTE_LABEL_MAX_LENGTH）与 best-effort 降级（存档写盘失败不传播，仅告警）。
 *
 * 运行：cd apps/electron/main && npx vitest run test/remote-link-archive-connected.test.ts
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { chmodSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { archiveConnectedState } from '../remote-link/archive-connected.js'
import { RemoteHostStore } from '../remote-link/host-store.js'
import { fakeSafeStorage } from './fake-remote-runtime.js'

const TOKEN = 'c'.repeat(64)

describe('archiveConnectedState', () => {
  let dataDir: string

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'remote-link-archive-'))
  })

  afterEach(() => {
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  function makeStore(): RemoteHostStore {
    return new RemoteHostStore({ safeStorage: fakeSafeStorage, dataDir })
  }

  it('hostname 为空串 / 纯空白：name 回退 host（空 name 落盘 = 读侧 all-or-nothing 降级整表）', () => {
    const store = makeStore()
    archiveConnectedState(store, () => 1, null, { kind: 'direct', host: 'fallback.local', port: 5760, token: TOKEN, save: true }, 'fallback.local', 5760, TOKEN, '')
    expect(store.listViews()[0]?.name).toBe('fallback.local')

    const dir2 = mkdtempSync(join(tmpdir(), 'remote-link-archive-ws-'))
    try {
      const store2 = new RemoteHostStore({ safeStorage: fakeSafeStorage, dataDir: dir2 })
      archiveConnectedState(store2, () => 1, null, { kind: 'direct', host: 'ws.local', port: 5760, token: TOKEN, save: true }, 'ws.local', 5760, TOKEN, '   ')
      expect(store2.listViews()[0]?.name).toBe('ws.local')
    } finally {
      rmSync(dir2, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('超长 hostname 截到 REMOTE_LABEL_MAX_LENGTH；重载可读回（读侧复检不降级）', () => {
    const store = makeStore()
    const huge = 'h'.repeat(500)
    const createdId = archiveConnectedState(store, () => 1, null, { kind: 'direct', host: 'mini.local', port: 1, token: TOKEN, save: true }, 'mini.local', 1, TOKEN, huge)
    const view = store.listViews()[0]!
    expect(view.name.length).toBe(100)
    expect(createdId).toBe(view.id)
    // 盘面重载：name 未超上界，读侧复检放行（否则整表降级 = R-复审-2 的同族伤害）
    expect(new RemoteHostStore({ safeStorage: fakeSafeStorage, dataDir }).listViews()).toHaveLength(1)
  })

  it('返回值 = 直连 save=true 新建的记录 id（调用方回写 activeRecordId）；record / save=false 为 null', () => {
    const store = makeStore()
    // direct+save：返回落档记录 id（与 listViews 同一条，重载后 id 持久一致）
    const newId = archiveConnectedState(store, () => 1, null, { kind: 'direct', host: 'a.local', port: 1, token: TOKEN, save: true }, 'a.local', 1, TOKEN, 'n')
    expect(newId).not.toBeNull()
    expect(store.listViews()[0]!.id).toBe(newId)
    expect(new RemoteHostStore({ safeStorage: fakeSafeStorage, dataDir }).listViews()[0]!.id).toBe(newId)

    // 按存档连：只回写 lastConnectedAt，无新建 → null
    const view = store.save({ name: 'x', host: '127.0.0.1', port: 2, token: TOKEN })
    expect(archiveConnectedState(store, () => 2, view.id, { kind: 'record', recordId: view.id }, '127.0.0.1', 2, TOKEN, 'n')).toBeNull()

    // 直连 save=false：不落档 → null
    expect(archiveConnectedState(store, () => 3, null, { kind: 'direct', host: 'b.local', port: 3, token: TOKEN, save: false }, 'b.local', 3, TOKEN, 'n')).toBeNull()
    expect(store.listViews()).toHaveLength(2)
  })

  it('存档写盘失败不传播（真只读目录：仅告警，best-effort 语义——R2-复审-2 修正前提）', () => {
    // 真只读目录（R2-复审-2：mkdtemp 出来的目录可写，save 会成功，「失败不传播」是空洞断言）：
    // chmod 0500 后 recordConnected → commit → persist 必抛 EACCES；摘掉 chmod 行本断言红
    const roDir = mkdtempSync(join(tmpdir(), 'remote-link-archive-ro2-'))
    chmodSync(roDir, 0o500)
    const store = new RemoteHostStore({ safeStorage: fakeSafeStorage, dataDir: roDir })
    expect(() => store.save({ name: 'x', host: '127.0.0.1', port: 1, token: TOKEN })).toThrow()
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      let failedId: string | null = 'sentinel'
      const ok = (): void => {
        failedId = archiveConnectedState(store, () => 1, null, { kind: 'direct', host: 'h', port: 1, token: TOKEN, save: true }, 'h', 1, TOKEN, 'n')
      }
      expect(ok).not.toThrow()
      // 落盘失败返回 null：无记录可标（调用方 activeRecordId 保持原状）
      expect(failedId).toBeNull()
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('存档回写失败'))
    } finally {
      warnSpy.mockRestore()
      chmodSync(roDir, 0o700)
      rmSync(roDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })
})
