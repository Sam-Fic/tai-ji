/**
 * observeCwd 定位源同源单测（prune-attacks card08 P3-10）。
 *
 * mock 型（零真实 fs）：createObserveCwd 必须与 file/git 纯读链同源——经
 * resolveSessionContext 两级解析（内存活跃表 → 磁盘会话 header cwd），而不是只看内存
 * 活跃表（getSummary）。磁盘段定位函数经 vi.mock 注入返回面：
 * - 冷读态（lookupActiveCwd 无值 + 磁盘定位命中）→ observe(sid, 磁盘 cwd)
 * - 活跃态 → observe(sid, 活跃 cwd)（优先于磁盘）
 * - 磁盘未命中 / btw-line / not-found → 不 observe
 * 另锁 index.ts 组合根接线：observeCwd 由 createObserveCwd 装配（不再直接 getSummary）。
 *
 * 运行：cd packages/runtime && npx vitest run test/cwd-observe-cold-session.test.ts
 */
import { readFileSync } from 'node:fs'
import { describe, it, expect, vi, beforeEach } from 'vitest'

const { findScannedSessionFileById, findBtwLineFileByLayout } = vi.hoisted(() => ({
  findScannedSessionFileById: vi.fn(),
  findBtwLineFileByLayout: vi.fn(),
}))

vi.mock('../src/infra/pi/session-file-locator.js', () => ({
  findScannedSessionFileById,
  findBtwLineFileByLayout,
}))

import { createObserveCwd } from '../src/services/file-service.js'

beforeEach(() => {
  findScannedSessionFileById.mockReset()
  findBtwLineFileByLayout.mockReset()
  findScannedSessionFileById.mockReturnValue({ filePath: undefined, cwd: undefined })
  findBtwLineFileByLayout.mockReturnValue({ filePath: undefined })
})

describe('createObserveCwd：两级解析同源（P3-10）', () => {
  it('冷读态（内存活跃表查无 + 磁盘 header 命中）→ observe(sid, 磁盘 cwd)', () => {
    findScannedSessionFileById.mockReturnValue({ filePath: '/data/agent/sessions/s1.jsonl', cwd: '/work/cold' })
    const observe = vi.fn()
    const observeCwd = createObserveCwd({ lookupActiveCwd: () => undefined, observe })
    observeCwd('s1')
    expect(observe).toHaveBeenCalledWith('s1', '/work/cold')
  })

  it('活跃态 → observe(sid, 活跃 cwd)（第一级优先，不查磁盘）', () => {
    const observe = vi.fn()
    const observeCwd = createObserveCwd({ lookupActiveCwd: () => '/work/active', observe })
    observeCwd('s1')
    expect(observe).toHaveBeenCalledWith('s1', '/work/active')
    expect(findScannedSessionFileById).not.toHaveBeenCalled()
  })

  it('磁盘未命中 / 不存在的 session → 不 observe', () => {
    const observe = vi.fn()
    const observeCwd = createObserveCwd({ lookupActiveCwd: () => undefined, observe })
    observeCwd('ghost')
    expect(observe).not.toHaveBeenCalled()
  })

  it('btw-line（两级 miss + 布局命中）→ 不 observe（无受信 cwd）', () => {
    findBtwLineFileByLayout.mockReturnValue({ filePath: '/data/ext-sessions/s1/btw/line.jsonl' })
    const observe = vi.fn()
    const observeCwd = createObserveCwd({ lookupActiveCwd: () => undefined, observe })
    observeCwd('line')
    expect(observe).not.toHaveBeenCalled()
  })

  it('index.ts 组合根接线：observeCwd 经 createObserveCwd 装配（不再直接 getSummary 单级）', () => {
    const src = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8')
    expect(src).toContain('observeCwd: createObserveCwd({')
    expect(src).toContain('lookupActiveCwd: (sid) => sessionService.getSummary(sid)?.cwd')
  })
})
