/**
 * 连接成功存档记账单测（archive-connected 纯函数，best-effort 语义）。
 *
 * 覆盖：直连 save=true 的 name 派生（缺省 hostname 的空值回退 host——远端 hostname 可为
 * ''，空 name 落盘会让读侧复检按 all-or-nothing 降级整表，R-复审-2；超长截到
 * REMOTE_LABEL_MAX_LENGTH）与 best-effort 降级（存档写盘失败不传播，仅告警）。
 *
 * 运行：cd apps/electron/main && npx vitest run test/remote-link-archive-connected.test.ts
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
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
    archiveConnectedState(store, () => 1, null, { kind: 'direct', host: 'mini.local', port: 1, token: TOKEN, save: true }, 'mini.local', 1, TOKEN, huge)
    const view = store.listViews()[0]!
    expect(view.name.length).toBe(100)
    // 盘面重载：name 未超上界，读侧复检放行（否则整表降级 = R-复审-2 的同族伤害）
    expect(new RemoteHostStore({ safeStorage: fakeSafeStorage, dataDir }).listViews()).toHaveLength(1)
  })

  it('存档写盘失败不传播（只读目录：仅告警，best-effort 语义）', () => {
    const store = makeStore()
    archiveConnectedState(store, () => 1, null, { kind: 'direct', host: 'h', port: 1, token: TOKEN, save: true }, 'h', 1, TOKEN, 'n')
    // dataDir 从未创建 = 写盘必败；函数不抛（调用方在连接成功路径上）
    const ok = (): void => {
      archiveConnectedState(store, () => 1, null, { kind: 'record', recordId: 'nope' }, 'h', 1, TOKEN, 'n')
    }
    expect(ok).not.toThrow()
  })
})
