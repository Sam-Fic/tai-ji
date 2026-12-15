/**
 * SessionService 投影读口薄转发直测（E 程序 M2/F12/G4 读侧补线）：
 * - setPendingUiCountSource（G4）：注入挂起待答计数源 → toSummary 消费点携带
 *   pendingUiRequests；未注入 = 字段缺省（wire 兼容旧消费方）。
 * - listAllSidebarSummaries（F12 flushAll 读源）：分组列表平铺为侧栏全量 summary。
 * - findScannedSummary（E 程序 scanned 路径读口）：scanner.summaryOf 薄转发，查无条目
 *   返回 undefined。
 *
 * mock 边界：构造期零 IO（同 session-service-abort-plan 装置形态），scanner 经 spy/stub
 * 替换，不触真实 session 文件与 pi 进程。
 *
 * 运行：cd packages/runtime && npx vitest run src/services/session/__tests__/session-service-projection-reads.test.ts
 */
import { describe, expect, it, vi } from 'vitest'
import { tmpdir } from 'node:os'
import { PiConfigStore } from '../../../infra/pi/pi-config-store.js'
import { PiSessionStore } from '../../../infra/pi/session-store.js'
import type { IExtensionService } from '../../../interfaces.js'
import type { IProcessManager } from '../../../services/ports/pi-engine.js'
import type { WorkspaceService } from '../../workspace/workspace-service.js'
import { SessionService } from '../session-service.js'
import type { IManagedSessionView } from '../types.js'
import type { SessionGroup, SessionSummary } from '@taiji/shared'

function makeView(id: string): IManagedSessionView {
  return {
    id,
    cwd: '/tmp/fake-cwd',
    label: id,
    modelId: 'test-model',
    createdAt: Date.now(),
    lastActiveAt: Date.now(),
    tokenCount: 0,
    inputTokens: 0,
    bashRunToken: undefined,
  }
}

function createService(): SessionService {
  return new SessionService(
    // pm：构造期只注册 onSessionExit 回调（其余不触达）
    { onSessionExit: vi.fn(), getClient: vi.fn(), hasClient: vi.fn(() => false), destroyAll: vi.fn() } as unknown as IProcessManager,
    // broker
    { send: vi.fn(), broadcast: vi.fn(), sendError: vi.fn() },
    // adapterFactory：桩（本域不附着 session）
    () => ({ attach: vi.fn(), detach: vi.fn() }),
    // dataDir：os.tmpdir()（构造期零 IO，同既有 session-service 测试装置）
    tmpdir(),
    { getExtensionPaths: vi.fn().mockResolvedValue([]) } as unknown as IExtensionService,
    // configStore / sessionStore：真实实例（构造期零 IO，同既有 session-service 测试范式）
    new PiConfigStore(),
    new PiSessionStore(),
    { readGitInfo: vi.fn(() => undefined), pruneStaleCache: vi.fn() },
    { record: vi.fn(), list: vi.fn(() => []) } as unknown as WorkspaceService,
  )
}

describe('SessionService 投影读口（setPendingUiCountSource / listAllSidebarSummaries / findScannedSummary）', () => {
  it('setPendingUiCountSource：注入后 toSummary 携带 pendingUiRequests（per-sid 读数透传）', () => {
    const svc = createService()
    svc.setPendingUiCountSource((sid) => (sid === 's-ask' ? 3 : 0))
    const summary = svc.toSummary(makeView('s-ask'))
    expect(summary.pendingUiRequests).toBe(3)
    // 另一会话走同一 source（闭包动态解析，非固定值）
    expect(svc.toSummary(makeView('s-other')).pendingUiRequests).toBe(0)
  })

  it('pendingUiCountSource 未注入 → toSummary 不携带 pendingUiRequests 字段（wire 兼容缺省）', () => {
    const svc = createService()
    expect('pendingUiRequests' in svc.toSummary(makeView('s1'))).toBe(false)
  })

  it('listAllSidebarSummaries：listPersistedSessions 分组列表平铺为侧栏全量 summary（F12 flushAll 读源）', () => {
    const svc = createService()
    const inGroup: SessionSummary[] = [
      { id: 'a', label: 'a', cwd: '/tmp', status: 'idle', lastActiveAt: 1 },
      { id: 'b', label: 'b', cwd: '/tmp', status: 'done', lastActiveAt: 2 },
    ]
    const groups = [{ id: 'g1', cwd: '/tmp', sessions: inGroup }] as unknown as SessionGroup[]
    const listSpy = vi.spyOn(svc, 'listPersistedSessions').mockReturnValue(groups)
    expect(svc.listAllSidebarSummaries()).toEqual(inGroup)
    expect(listSpy).toHaveBeenCalledTimes(1)
  })

  it('findScannedSummary：scanner.summaryOf 薄转发（命中返回 summary；查无条目 undefined）', () => {
    const svc = createService()
    const scanned: SessionSummary = { id: 'cold', label: 'cold', cwd: '/tmp', status: 'stopped', lastActiveAt: 5 }
    const summaryOf = vi.fn((sid: string) => (sid === 'cold' ? scanned : undefined))
    ;(svc as unknown as { scanner: { summaryOf: (sid: string) => SessionSummary | undefined } }).scanner = { summaryOf }
    expect(svc.findScannedSummary('cold')).toEqual(scanned)
    expect(svc.findScannedSummary('no-such')).toBeUndefined()
    expect(summaryOf).toHaveBeenCalledWith('cold')
    expect(summaryOf).toHaveBeenCalledWith('no-such')
  })
})
