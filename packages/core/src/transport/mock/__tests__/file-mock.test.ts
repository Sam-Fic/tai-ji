/**
 * file mock 域单测（remote-host-parity mock 对等面，与 real api/domains/file 同接口）：
 * - listDir：单层目录视图（MOCK_TREE 伪根列举）；
 * - readBinary：固定字节 + 稳定 sha256（同 path 哈希恒等）；
 * - readBinaryIfChanged：哈希短路（同哈希 unchanged:true 无字节；异哈希完整载荷）。
 *
 * 纯 mock 逻辑（无 fs / 无真实进程）；TIMING.ack 经 __setMockFileAck(0) 消除等待。
 * 运行：cd packages/core && npx vitest run src/transport/mock/__tests__/file-mock.test.ts
 */
import { describe, expect, it, beforeEach } from 'vitest'
import { file, __setMockFileAck } from '../file.js'

const SID = '0199aaaa-aaaa-7aaa-8aaa-aaaaaaaaaaaa'

beforeEach(() => {
  __setMockFileAck(0)
})

describe('file mock — listDir（单层目录视图）', () => {
  it('回显 path + MOCK_TREE 顶层单层条目（name/type/size 三元）+ truncated:false', async () => {
    const result = await file.listDir('/remote/cwd')
    expect(result.path).toBe('/remote/cwd')
    expect(result.truncated).toBe(false)
    expect(result.entries.length).toBeGreaterThan(0)
    for (const entry of result.entries) {
      expect(typeof entry.name).toBe('string')
      expect(entry.type === 'dir' || entry.type === 'file').toBe(true)
      // size 可选（DirListEntry.size?: number——dir 节点无 size）
      expect(entry.size === undefined || typeof entry.size === 'number').toBe(true)
    }
    // 伪根 = MOCK_TREE 顶层（首个条目为 src 目录 fixture，与 git mock 状态树对齐）
    expect(result.entries[0]!.name).toBe('src')
    expect(result.entries[0]!.type).toBe('dir')
  })
})

describe('file mock — readBinary（固定字节 + 稳定哈希）', () => {
  it('ok:true + 路径回显 + 64 位 hex sha256 + base64 解码回原字节', async () => {
    const result = await file.readBinary(SID, '/remote/img.png')
    expect(result.ok).toBe(true)
    expect(result.path).toBe('/remote/img.png')
    expect(result.sha256).toMatch(/^[0-9a-f]{64}$/)
    expect(result.size).toBeGreaterThan(0)
    expect(atob(result.base64)).toBe(`mock-binary:/remote/img.png`)
  })

  it('同 path 两次读取哈希恒等（IfChanged 短路 mock 自洽的前提）', async () => {
    const first = await file.readBinary(SID, '/remote/img.png')
    const second = await file.readBinary(SID, '/remote/img.png')
    expect(second.sha256).toBe(first.sha256)
  })
})

describe('file mock — readBinaryIfChanged（哈希短路）', () => {
  it('同哈希 → unchanged:true 无字节（仅 ok/sha256）', async () => {
    const full = await file.readBinary(SID, '/remote/img.png')
    const result = await file.readBinaryIfChanged(SID, '/remote/img.png', full.sha256)
    expect(result).toEqual({ ok: true, unchanged: true, sha256: full.sha256 })
  })

  it('异哈希 → unchanged:false + 完整载荷（path/sha256/size/base64），字节与 readBinary 一致', async () => {
    const full = await file.readBinary(SID, '/remote/img.png')
    const result = await file.readBinaryIfChanged(SID, '/remote/img.png', 'deadbeef'.repeat(8))
    expect(result.ok).toBe(true)
    expect(result.unchanged).toBe(false)
    if (result.unchanged) throw new Error('unreachable: 短路分支已由上一用例覆盖')
    expect(result.path).toBe('/remote/img.png')
    expect(result.sha256).toBe(full.sha256)
    expect(result.size).toBe(full.size)
    expect(result.base64).toBe(full.base64)
  })
})
