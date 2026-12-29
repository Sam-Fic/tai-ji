/** @real-impl src/infra/installers/extension-resolver.ts, src/infra/installers/npm-git-installer.ts, src/infra/model-api-discoverer.ts, src/infra/pi/event-adapter.ts, src/infra/pi/pi-config-store.ts, src/infra/pi/pi-extension-settings.ts, src/infra/pi/pi-protocol.ts, src/interfaces.ts, src/services/archive/archive-service.ts, src/services/background-task/background-task-service.ts, src/services/canvas/canvas-service.ts, src/services/config-service.ts, src/services/extension-service.ts, src/services/model-service.ts, src/services/ports/git-info.ts, src/services/ports/provider-credential-resolver.ts, src/services/project/project-store.ts, src/services/quota-providers/index.ts, src/services/quota-service.ts, src/services/session/event-interpreter.ts, src/services/session/import-service.ts, src/services/session/session-service.ts, src/services/session/session-state-query.ts, src/services/ui-preferences-helper.ts, src/transport/canvas-message-handler.ts, src/transport/config-preferences-message-handler.ts, src/transport/model-message-handler.ts, src/transport/oauth-message-handler.ts, src/transport/project-message-handler.ts, src/transport/provider-message-handler.ts, src/transport/quota-message-handler.ts, src/transport/server.ts, src/transport/session-message-handler.ts, src/transport/settings-message-handler.ts, src/transport/subagent-message-handler.ts */
/**
 * transport 域合并测试文件（part 7/7）
 *
 * 成员节（横幅标原路径）：
 * - transport-bundle-2（session-message-handler-archive / -background-task / -get-state / -import /
 *   -message-count / -plan / subagent-message-handler）
 * - handler-misc-bundle（canvas-message-handler / config-preferences-message-handler /
 *   model-message-handler / oauth-message-handler-mirror / project-message-handler /
 *   provider-message-handler / provider-message-handler-mirror / quota-message-handler）
 * - server-extension（RuntimeServer extension 消息路由 + timeout mechanism）
 *
 * 合并注意：server-extension 的 vi.mock 为文件级（hoist 到顶部，作用于全文件），
 * 其中 model-service / event-adapter 两处改为 spread actual 后只覆盖被测类，
 * 保留 handler-misc 节对 PROVIDER_CONNECTION_TEST_ERRORS / translate 的真实依赖。
 */
import {
  createMockSessionServiceClass,
  createMockConfigServiceClass,
  createMockModelServiceClass,
  createMockProcessManagerClass,
  createMockEventAdapterClass,
  createMockSkillScannerModule,
  createMockAgentScannerModule,
  mockPiProviderStoreModule,
  mockSessionFileUtilsModule,
  mockPiPathsModule,
  createMockTrashModule,
} from '../../../test/helpers/service-mocks.js'

import { WebSocket } from 'ws'
import type { IGitInfoReader } from '../../services/ports/git-info.js'
import { INTEGRATION_TESTS_ENABLED, INTEGRATION_TESTS_SKIP_REASON } from '../../../../../test-guard/integration-gate.ts'
import { RuntimeServer } from '../../transport/server.js'
import { SessionService } from '../../services/session/session-service.js'
import { ConfigService } from '../../services/config-service.js'
import { PiConfigStore } from '../../infra/pi/pi-config-store.js'
import { ModelApiDiscoverer } from '../../infra/model-api-discoverer.js'
import { ModelService } from '../../services/model-service.js'
import { ExtensionService } from '../../services/extension-service.js'
import { createHostDialogBundle } from '../../services/host-dialog-queue.js'
import { NpmGitInstaller } from '../../infra/installers/npm-git-installer.js'
import { ExtensionResolver } from '../../infra/installers/extension-resolver.js'
import { PiExtensionSettings } from '../../infra/pi/pi-extension-settings.js'

import type { ISessionService } from '../../interfaces.js';
import { ArchiveError } from '../../services/archive/archive-service.js';
import { BackgroundTaskService, type BackgroundTaskServiceDeps } from '../../services/background-task/background-task-service.js';
import { ImportServiceError, type ImportService } from '../../services/session/import-service.js';
import { SessionNotFoundError, SessionStateQuery, _resetSessionStateQueryForTest, bindSessionStateQuery, type SessionStateQueryDeps } from '../../services/session/session-state-query.js';
import { OUTPUT_TAIL_MAX_REQUEST_BYTES, SessionMessageHandler, type ArchiveRpcPort, type SessionHandlerContext } from '../session-message-handler.js';
import { SubagentMessageHandler } from '../subagent-message-handler.js';
import type { ArchiveSummary, ClientMessage, SessionPurgeArchiveBatchReply, SessionSummary } from '@taiji/shared';
import { getDataDir } from '@taiji/shared/paths';
import type { BackgroundTaskRegistryEntry } from '@zhushanwen/extension-protocol';
import { zcodeImportDbAllowlist } from '@zhushanwen/zcode-session-source';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WebSocket as WsType } from 'ws';

// 机械合并产物（同目录合并，vi.mock 相对路径不变）；源文件见各节横幅。重名顶层标识符已加 _mN 后缀。

// ======================================================================
// ← src/transport/__tests__/session-message-handler-archive.test.ts
// ======================================================================

import type { SubagentModelSwitchGateway } from '../../interfaces.js';
import type { SubagentHandlerContext } from '../subagent-message-handler.js';
import type { ImportCandidatesReply, ImportReply, PlanStateView, SubagentSetModelReply } from '@taiji/shared';
const SID = 'sess-archive-1'


/** unarchive reply 的恢复后 SessionSummary 桩（handler 只透传不解读字段）。 */
const RESTORED_SUMMARY = { id: SID, label: 'restored' } as unknown as SessionSummary


function mockWs() {
  return { send: vi.fn(), readyState: 1 } as unknown as import('ws').WebSocket
}


function mockContext(sessionService: ISessionService, archiveService?: ArchiveRpcPort): SessionHandlerContext {
  return {
    send: vi.fn(),
    sendError: vi.fn(),
    reply: vi.fn(),
    sessionService,
    archiveService,
    nextPushId: vi.fn(() => 'push-1'),
    notifySessionChanged: vi.fn(),
    notifySessionRemoved: vi.fn(),
    notifySessionsRemoved: vi.fn(),
    broadcast: vi.fn(),
    invalidatePendingUiRequests: vi.fn(),
  }
}


/** sessionService 桩：归档域 case 只读 listPersistedSessions（config.sessions 响应用）。 */
function fakeSessionService(listPersistedSessions: () => unknown[] = () => []): ISessionService {
  return { listPersistedSessions } as unknown as ISessionService
}


/** archiveService 桩：vi.fn 默认值可被单测 mockResolvedValueOnce/mockRejectedValueOnce 覆写。 */
function fakeArchiveService(archives: ArchiveSummary[] = []): ArchiveRpcPort {
  return {
    archive: vi.fn(async (sessionId: string) => ({ sessionId })),
    unarchive: vi.fn(async (sessionId: string) => ({ sessionId, session: RESTORED_SUMMARY })),
    purgeArchive: vi.fn(async (sessionId: string) => ({ sessionId })),
    purgeArchiveBatch: vi.fn(async (sessionIds: readonly string[]) => ({
      results: sessionIds.map((sessionId) => ({ sessionId, outcome: 'purged' as const })),
      archiveCount: archives.length,
    })),
    listArchiveEntries: vi.fn(() => archives),
  }
}


function msg(type: string, payload: Record<string, unknown> = {}, id = 'msg-1'): ClientMessage {
  return { type, payload, id } as unknown as ClientMessage
}

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('session-message-handler-archive', () => {
afterEach(() => {
  vi.restoreAllMocks()
})
// ── handles 清单 ────────────────────────────────────────────────

describe('SessionMessageHandler.handles（归档域）', () => {
  it('认领 session.archive / session.unarchive / session.purgeArchive / session.purgeArchiveBatch / config.archives 五消息', () => {
    const handler = new SessionMessageHandler(mockContext(fakeSessionService()))
    expect(handler.handles).toContain('session.archive')
    expect(handler.handles).toContain('session.unarchive')
    expect(handler.handles).toContain('session.purgeArchive')
    expect(handler.handles).toContain('session.purgeArchiveBatch')
    expect(handler.handles).toContain('config.archives')
  })
})
// ── 端口缺省防御分支 ────────────────────────────────────────────

describe('SessionMessageHandler archive 端口缺省', () => {
  it('archiveService 未注入 → 四 RPC + config.archives 均 archive_unsupported envelope', async () => {
    const ctx = mockContext(fakeSessionService(), undefined)
    const handler = new SessionMessageHandler(ctx)
    const ws = mockWs()

    await handler.handleSessionMessage(msg('session.archive', { sessionId: SID }), ws)
    await handler.handleSessionMessage(msg('session.unarchive', { sessionId: SID }), ws)
    await handler.handleSessionMessage(msg('session.purgeArchive', { sessionId: SID }), ws)
    await handler.handleSessionMessage(msg('session.purgeArchiveBatch', { sessionIds: [SID] }), ws)
    await handler.handleSessionMessage(msg('config.archives', {}), ws)

    expect(ctx.sendError).toHaveBeenCalledTimes(5)
    for (const call of vi.mocked(ctx.sendError).mock.calls) {
      expect(call[1]).toBe('archive_unsupported')
    }
    // 带 sessionId 的三 RPC envelope 携带 sessionId；批量与 config.archives 无单条 id 不带
    expect(vi.mocked(ctx.sendError).mock.calls[0][4]).toEqual({ sessionId: SID })
    expect(vi.mocked(ctx.sendError).mock.calls[3][4]).toBeUndefined()
    expect(vi.mocked(ctx.sendError).mock.calls[4][4]).toBeUndefined()
    expect(ctx.reply).not.toHaveBeenCalled()
  })
})
// ── wire 预检 ──────────────────────────────────────────────────

describe('SessionMessageHandler archive invalid_payload', () => {
  it.each([
    ['空串', { sessionId: '' }],
    ['非 string', { sessionId: 42 }],
    ['缺失', {}],
  ])('session.archive sessionId %s → invalid_payload，不触达 service', async (_label, payload) => {
    const svc = fakeArchiveService()
    const ctx = mockContext(fakeSessionService(), svc)
    const handler = new SessionMessageHandler(ctx)
    const ws = mockWs()

    await handler.handleSessionMessage(msg('session.archive', payload), ws)

    expect(ctx.sendError).toHaveBeenCalledTimes(1)
    expect(vi.mocked(ctx.sendError).mock.calls[0][1]).toBe('invalid_payload')
    expect(vi.mocked(ctx.sendError).mock.calls[0][2]).toContain('sessionId')
    expect(vi.mocked(ctx.sendError).mock.calls[0][3]).toBe('msg-1')
    expect(svc.archive).not.toHaveBeenCalled()
  })
})
// ── session.archive ────────────────────────────────────────────

describe('SessionMessageHandler session.archive', () => {
  it('成功 → reply session.archive { sessionId }（ack 型）；handler 不重复广播', async () => {
    const svc = fakeArchiveService()
    const ctx = mockContext(fakeSessionService(), svc)
    const handler = new SessionMessageHandler(ctx)
    const ws = mockWs()

    await handler.handleSessionMessage(msg('session.archive', { sessionId: SID }), ws)

    expect(svc.archive).toHaveBeenCalledWith(SID)
    expect(ctx.reply).toHaveBeenCalledWith(ws, 'msg-1', 'session.archive', { sessionId: SID })
    // 摘要增量由 service 步骤自理（fake service 不发帧——断言 handler 层零重复边沿）
    expect(ctx.notifySessionChanged).not.toHaveBeenCalled()
    expect(ctx.notifySessionRemoved).not.toHaveBeenCalled()
    expect(ctx.sendError).not.toHaveBeenCalled()
  })

  it('[v13.1 D1] registry 装配 → closeTarget 分流：pending 随 reply 携带；忙时拒绝映射 archive_generating', async () => {
    const svc = fakeArchiveService()
    const ctx = mockContext(fakeSessionService(), svc)
    const ws = mockWs()
    const closeCalls: Array<{ force?: boolean }> = []
    let busy = false
    ;(ctx as unknown as { deliveryRegistry: unknown }).deliveryRegistry = {
      closeTarget: async (_sid: string, opts?: { force?: boolean }) => {
        closeCalls.push(opts ?? {})
        return busy
          ? { closed: false, running: true, hint: 'wait for execution to settle, or force:true' }
          : { closed: true, pending: 2 }
      },
    }
    const handler = new SessionMessageHandler(ctx)

    await handler.handleSessionMessage(msg('session.archive', { sessionId: SID }), ws)
    // closeTarget 内部经组合根注入的 archiveTarget 归档——handler 不重复调 service
    expect(svc.archive).not.toHaveBeenCalled()
    expect(ctx.reply).toHaveBeenCalledWith(ws, 'msg-1', 'session.archive', { sessionId: SID, pending: 2 })

    busy = true
    await handler.handleSessionMessage(msg('session.archive', { sessionId: SID, force: true }, 'msg-2'), ws)
    const errors = vi.mocked(ctx.sendError).mock.calls
    expect(errors.map((c) => c[1])).toEqual(['archive_generating'])
    expect(errors[0][2]).toContain('wait for execution to settle, or force:true')
    expect(closeCalls).toEqual([{ force: false }, { force: true }])
  })

  it('前置三门领域码（archive_generating / archive_already_archived）→ envelope code 透传 + sessionId 携带', async () => {
    const svc = fakeArchiveService()
    vi.mocked(svc.archive)
      .mockRejectedValueOnce(new ArchiveError('archive_generating', '会话正在生成中'))
      .mockRejectedValueOnce(new ArchiveError('archive_already_archived', '已有归档记录'))
    const ctx = mockContext(fakeSessionService(), svc)
    const handler = new SessionMessageHandler(ctx)
    const ws = mockWs()

    await handler.handleSessionMessage(msg('session.archive', { sessionId: SID }), ws)
    await handler.handleSessionMessage(msg('session.archive', { sessionId: SID }, 'msg-2'), ws)

    const calls = vi.mocked(ctx.sendError).mock.calls
    expect(calls.map((c) => c[1])).toEqual(['archive_generating', 'archive_already_archived'])
    expect(calls[0][2]).toBe('会话正在生成中')
    expect(calls[0][4]).toEqual({ sessionId: SID })
    expect(ctx.reply).not.toHaveBeenCalled()
  })
})
// ── session.unarchive ──────────────────────────────────────────

describe('SessionMessageHandler session.unarchive', () => {
  it('成功 → reply session.unarchive { sessionId, session }（恢复后 SessionSummary 透传）', async () => {
    const svc = fakeArchiveService()
    const ctx = mockContext(fakeSessionService(), svc)
    const handler = new SessionMessageHandler(ctx)
    const ws = mockWs()

    await handler.handleSessionMessage(msg('session.unarchive', { sessionId: SID }), ws)

    expect(svc.unarchive).toHaveBeenCalledWith(SID)
    expect(ctx.reply).toHaveBeenCalledWith(ws, 'msg-1', 'session.unarchive', { sessionId: SID, session: RESTORED_SUMMARY })
  })

  it('冲突/损坏领域码（archive_restore_conflict / archive_corrupted）→ envelope 透传', async () => {
    const svc = fakeArchiveService()
    vi.mocked(svc.unarchive)
      .mockRejectedValueOnce(new ArchiveError('archive_restore_conflict', '原路径已存在同名主文件'))
      .mockRejectedValueOnce(new ArchiveError('archive_corrupted', 'sha256 校验不匹配'))
    const ctx = mockContext(fakeSessionService(), svc)
    const handler = new SessionMessageHandler(ctx)
    const ws = mockWs()

    await handler.handleSessionMessage(msg('session.unarchive', { sessionId: SID }), ws)
    await handler.handleSessionMessage(msg('session.unarchive', { sessionId: SID }, 'msg-2'), ws)

    expect(vi.mocked(ctx.sendError).mock.calls.map((c) => c[1])).toEqual(['archive_restore_conflict', 'archive_corrupted'])
  })
})
// ── session.purgeArchive ───────────────────────────────────────

describe('SessionMessageHandler session.purgeArchive', () => {
  it('干净删除 → reply 不携带 keptSubagentsDir（缺省 = 无保留说明）', async () => {
    const svc = fakeArchiveService()
    const ctx = mockContext(fakeSessionService(), svc)
    const handler = new SessionMessageHandler(ctx)
    const ws = mockWs()

    await handler.handleSessionMessage(msg('session.purgeArchive', { sessionId: SID }), ws)

    expect(svc.purgeArchive).toHaveBeenCalledWith(SID)
    expect(ctx.reply).toHaveBeenCalledWith(ws, 'msg-1', 'session.purgeArchive', { sessionId: SID })
  })

  it('keep-all 保守分支 → reply 携带 keptSubagentsDir（失败显式上报，D5 步骤 7）', async () => {
    const svc = fakeArchiveService()
    vi.mocked(svc.purgeArchive).mockResolvedValueOnce({
      sessionId: SID,
      keptSubagentsDir: '/tmp/root/subagents',
    })
    const ctx = mockContext(fakeSessionService(), svc)
    const handler = new SessionMessageHandler(ctx)
    const ws = mockWs()

    await handler.handleSessionMessage(msg('session.purgeArchive', { sessionId: SID }), ws)

    expect(ctx.reply).toHaveBeenCalledWith(ws, 'msg-1', 'session.purgeArchive', {
      sessionId: SID,
      keptSubagentsDir: '/tmp/root/subagents',
    })
  })

  it('簿记存在性门拒绝 → archive_not_found envelope（拒绝时零副作用语义由 service 承载）', async () => {
    const svc = fakeArchiveService()
    vi.mocked(svc.purgeArchive).mockRejectedValueOnce(new ArchiveError('archive_not_found', '归档记录不存在'))
    const ctx = mockContext(fakeSessionService(), svc)
    const handler = new SessionMessageHandler(ctx)
    const ws = mockWs()

    await handler.handleSessionMessage(msg('session.purgeArchive', { sessionId: SID }), ws)

    expect(ctx.sendError).toHaveBeenCalledTimes(1)
    expect(ctx.sendError).toHaveBeenCalledWith(
      ws,
      'archive_not_found',
      '归档记录不存在',
      'msg-1',
      { sessionId: SID },
    )
  })
})
// ── session.purgeArchiveBatch ───────────────────────────────

describe('SessionMessageHandler session.purgeArchiveBatch', () => {
  it('批量透传：入参去重后调 service，reply 原样携带 results + archiveCount', async () => {
    const svc = fakeArchiveService()
    const ctx = mockContext(fakeSessionService(), svc)
    const handler = new SessionMessageHandler(ctx)
    const ws = mockWs()
    const reply = {
      results: [
        { sessionId: SID, outcome: 'purged' },
        { sessionId: 's2', outcome: 'failed', errorCode: 'archive_io_error', errorMessage: 'io' },
      ],
      archiveCount: 1,
    } satisfies SessionPurgeArchiveBatchReply
    vi.mocked(svc.purgeArchiveBatch).mockResolvedValueOnce(reply)

    await handler.handleSessionMessage(msg('session.purgeArchiveBatch', { sessionIds: [SID, 's2', SID] }), ws)

    expect(svc.purgeArchiveBatch).toHaveBeenCalledWith([SID, 's2']) // 同 id 双条目去重
    expect(ctx.reply).toHaveBeenCalledWith(ws, 'msg-1', 'session.purgeArchiveBatch', reply)
  })

  it.each([
    ['非数组', { sessionIds: 'not-array' }],
    ['含空串', { sessionIds: [SID, ''] }],
    ['含非 string 成员', { sessionIds: [SID, 42] }],
  ])('wire 预检 invalid_payload：%s', async (_label, payload) => {
    const svc = fakeArchiveService()
    const ctx = mockContext(fakeSessionService(), svc)
    const handler = new SessionMessageHandler(ctx)
    const ws = mockWs()

    await handler.handleSessionMessage(msg('session.purgeArchiveBatch', payload), ws)

    expect(svc.purgeArchiveBatch).not.toHaveBeenCalled()
    expect(ctx.sendError).toHaveBeenCalledTimes(1)
    expect(vi.mocked(ctx.sendError).mock.calls[0][1]).toBe('invalid_payload')
  })

  it('整批级意外失败 → archive_failed envelope（无单条 sessionId 可附，details 不带）', async () => {
    const svc = fakeArchiveService()
    vi.mocked(svc.purgeArchiveBatch).mockRejectedValueOnce(new Error('boom'))
    const ctx = mockContext(fakeSessionService(), svc)
    const handler = new SessionMessageHandler(ctx)
    const ws = mockWs()

    await handler.handleSessionMessage(msg('session.purgeArchiveBatch', { sessionIds: [SID] }), ws)

    expect(ctx.sendError).toHaveBeenCalledTimes(1)
    expect(vi.mocked(ctx.sendError).mock.calls[0][1]).toBe('archive_failed')
    expect(vi.mocked(ctx.sendError).mock.calls[0][4]).toBeUndefined()
  })
})
// ── 错误码词表守门（envelope code 不泄漏系统码）─────────────────

describe('SessionMessageHandler archive 错误码词表守门', () => {
  it('词表外 string code（fs 系统码 ENOENT）不透传 → archive_failed', async () => {
    const svc = fakeArchiveService()
    const enoent = Object.assign(new Error('ENOENT: no such file'), { code: 'ENOENT' })
    vi.mocked(svc.archive).mockRejectedValueOnce(enoent)
    const ctx = mockContext(fakeSessionService(), svc)
    const handler = new SessionMessageHandler(ctx)

    await handler.handleSessionMessage(msg('session.archive', { sessionId: SID }), mockWs())

    expect(ctx.sendError).toHaveBeenCalledTimes(1)
    expect(vi.mocked(ctx.sendError).mock.calls[0][1]).toBe('archive_failed')
  })

  it('无 code 的意外 throw → archive_failed', async () => {
    const svc = fakeArchiveService()
    vi.mocked(svc.unarchive).mockRejectedValueOnce(new Error('unexpected'))
    const ctx = mockContext(fakeSessionService(), svc)
    const handler = new SessionMessageHandler(ctx)

    await handler.handleSessionMessage(msg('session.unarchive', { sessionId: SID }), mockWs())

    expect(vi.mocked(ctx.sendError).mock.calls[0][1]).toBe('archive_failed')
  })
})
// ── config.archives ────────────────────────────────────────────

describe('SessionMessageHandler config.archives', () => {
  it('成功 → reply config.archives { archives } 全量透传（.restoring 过滤在 service）', async () => {
    const archives = [
      { sessionId: SID, status: 'staging', summary: null },
    ] as unknown as ArchiveSummary[]
    const svc = fakeArchiveService(archives)
    const ctx = mockContext(fakeSessionService(), svc)
    const handler = new SessionMessageHandler(ctx)
    const ws = mockWs()

    await handler.handleSessionMessage(msg('config.archives', {}), ws)

    expect(svc.listArchiveEntries).toHaveBeenCalledTimes(1)
    expect(ctx.reply).toHaveBeenCalledWith(ws, 'msg-1', 'config.archives', { archives })
  })
})
// ── archiveCount 进 config.sessions 响应 ───────────────────────

describe('SessionMessageHandler config.sessions archiveCount', () => {
  it('注入 archiveService → 响应携带 archiveCount = 归档条目数（角标与归档列表同数据源）', async () => {
    const archives = [
      { sessionId: 'a-1', status: 'staging', summary: null },
      { sessionId: 'a-2', status: 'archived', summary: { turns: [] } },
    ] as unknown as ArchiveSummary[]
    const svc = fakeArchiveService(archives)
    const ctx = mockContext(fakeSessionService(() => [{ id: 'g1' }]), svc)
    const handler = new SessionMessageHandler(ctx)
    const ws = mockWs()

    await handler.handleSessionMessage(msg('config.sessions', {}), ws)

    expect(ctx.reply).toHaveBeenCalledWith(ws, 'msg-1', 'config.sessions', {
      groups: [{ id: 'g1' }],
      archiveCount: 2,
    })
  })

  it('未注入 archiveService → archiveCount 字段缺省（协议 optional，消费方按 0 隐藏角标）', async () => {
    const ctx = mockContext(fakeSessionService(() => []), undefined)
    const handler = new SessionMessageHandler(ctx)
    const ws = mockWs()

    await handler.handleSessionMessage(msg('config.sessions', {}), ws)

    expect(ctx.reply).toHaveBeenCalledWith(ws, 'msg-1', 'config.sessions', { groups: [] })
  })
})
});

// ======================================================================
// ← src/transport/__tests__/session-message-handler-background-task.test.ts
// ======================================================================

// ── fixtures / 装置（对齐 background-task-service.test.ts 形状）──────

const SID_m2 = 'sess-bg-1'

const SID_OTHER = 'sess-bg-2'

const TASK_ID = 'bt-1789-test'

const TASK_PID = 53241

const OWNER_PID = 40001

const STARTED_AT = 1_700_000_000_000


let dataDir: string

let agentDir: string


// [session-store-layout-inversion 域 5] registry 布局 = <dataDir>/ext-sessions/<sid>/
// background-tasks/registry.json；agentDir（pi agentDir，service 注入基址）= <dataDir>/agent
// ——fixture 与 BackgroundTaskService 经同一 dirname 换算推导，树随 dataDir 整体清理。
function registryPath(sessionId: string = SID_m2): string {
  return join(dataDir, 'ext-sessions', sessionId, 'background-tasks', 'registry.json')
}


function makeEntry(overrides: Partial<BackgroundTaskRegistryEntry> = {}): BackgroundTaskRegistryEntry {
  return {
    taskId: TASK_ID,
    pid: TASK_PID,
    command: 'pnpm test',
    outputFile: join(dataDir, 'ext-sessions', SID_m2, 'background-tasks', `${TASK_ID}.log`),
    startedAt: STARTED_AT,
    state: 'running',
    ownerPiPid: OWNER_PID,
    sessionId: SID_m2,
    ...overrides,
  }
}


/** 按契约形状写 registry（JSON indent 2 + 尾部换行；tmp 自建自删）。 */
function writeRegistry(entries: BackgroundTaskRegistryEntry[], sessionId: string = SID_m2): void {
  mkdirSync(dirname(registryPath(sessionId)), { recursive: true })
  writeFileSync(registryPath(sessionId), `${JSON.stringify({ version: 1, entries }, null, 2)}\n`, 'utf8')
}


/** deps：按 pid 路由判活 + 探测/处置 spy（降级档恒过，对齐 svc 测试 makeDeps 缺省）。 */
function makeDeps(): BackgroundTaskServiceDeps {
  return {
    isPidAlive: vi.fn((pid: number) => pid === TASK_PID || pid === OWNER_PID),
    killProcessTree: vi.fn(),
    probeProcessStartTimeMs: vi.fn(async () => STARTED_AT),
  }
}


/** 真实 BackgroundTaskService（tmp piAgentDir + 注入原语；不 start 轮询）。 */
function makeService(onTasksChanged = vi.fn(), deps: BackgroundTaskServiceDeps = makeDeps()): BackgroundTaskService {
  return new BackgroundTaskService({ onTasksChanged, piAgentDir: agentDir, deps })
}


// ── handler ctx 装置（仿 session-message-handler-import.test.ts）────

function mockWs_m2() {
  return { send: vi.fn(), readyState: 1 } as any
}


function mockContext_m2(sessionService: ISessionService): SessionHandlerContext {
  return {
    send: vi.fn(),
    sendError: vi.fn(),
    reply: vi.fn(),
    sessionService,
    nextPushId: vi.fn(() => 'push-1'),
    notifySessionChanged: vi.fn(),
    notifySessionRemoved: vi.fn(),
    notifySessionsRemoved: vi.fn(),
    broadcast: vi.fn(),
    invalidatePendingUiRequests: vi.fn(),
  }
}


/** sessionService 桩：仅 backgroundTasks 端口被本域 case 消费（交叉可选属性缺失即防御分支形态）。 */
function fakeSessionService_m2(backgroundTasks?: BackgroundTaskService): ISessionService {
  return (backgroundTasks ? { backgroundTasks } : {}) as unknown as ISessionService
}


function msg_m2(type: string, payload: Record<string, unknown> = {}, id = 'msg-1'): ClientMessage {
  return { type, payload, id } as unknown as ClientMessage
}

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('session-message-handler-background-task', () => {
beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'bg-task-rpc-'))
  agentDir = join(dataDir, 'agent')
})
afterEach(() => {
  vi.restoreAllMocks()
  rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})
// ── handles 清单 ────────────────────────────────────────────────

describe('SessionMessageHandler.handles（backgroundTask 域）', () => {
  it('认领 backgroundTask.list / output / kill 三消息', () => {
    const handler = new SessionMessageHandler(mockContext_m2(fakeSessionService_m2()))
    expect(handler.handles).toContain('backgroundTask.list')
    expect(handler.handles).toContain('backgroundTask.output')
    expect(handler.handles).toContain('backgroundTask.kill')
  })
})
// ── 端口缺省防御分支 ────────────────────────────────────────────

describe('SessionMessageHandler backgroundTask 端口缺省', () => {
  it('backgroundTasks 未组装 → background_task_unsupported error envelope（sessionId 必带）', async () => {
    const ctx = mockContext_m2(fakeSessionService_m2(undefined))
    const handler = new SessionMessageHandler(ctx)
    const ws = mockWs_m2()

    await handler.handleSessionMessage(msg_m2('backgroundTask.list', { sessionId: SID_m2 }), ws)
    await handler.handleSessionMessage(msg_m2('backgroundTask.output', { sessionId: SID_m2, taskId: TASK_ID }), ws)
    await handler.handleSessionMessage(msg_m2('backgroundTask.kill', { sessionId: SID_m2, taskId: TASK_ID }), ws)

    expect(ctx.sendError).toHaveBeenCalledTimes(3)
    for (const call of vi.mocked(ctx.sendError).mock.calls) {
      expect(call[1]).toBe('background_task_unsupported')
      expect(call[4]).toEqual({ sessionId: SID_m2 })
    }
    expect(ctx.reply).not.toHaveBeenCalled()
  })
})
// ── backgroundTask.list ─────────────────────────────────────────

describe('SessionMessageHandler backgroundTask.list', () => {
  it('reply backgroundTask.tasks 形状：sessionId 必带 + registry 全量派生视图 + corrupted:false 正常拍；markWatched 基线不广播', async () => {
    writeRegistry([makeEntry(), makeEntry({ taskId: 'bt-1789-other', state: 'exited', exitCode: 0 })])
    const onTasksChanged = vi.fn()
    const svc = makeService(onTasksChanged)
    const ctx = mockContext_m2(fakeSessionService_m2(svc))
    const handler = new SessionMessageHandler(ctx)
    const ws = mockWs_m2()

    await handler.handleSessionMessage(msg_m2('backgroundTask.list', { sessionId: SID_m2 }), ws)

    expect(ctx.reply).toHaveBeenCalledTimes(1)
    expect(ctx.reply).toHaveBeenCalledWith(ws, 'msg-1', 'backgroundTask.tasks', {
      sessionId: SID_m2,
      tasks: [
        expect.objectContaining({ taskId: TASK_ID, state: 'running' }),
        expect.objectContaining({ taskId: 'bt-1789-other', state: 'exited', exitCode: 0 }),
      ],
      corrupted: false,
    })
    // markWatched 基线语义：拉取时点即已见状态，list 本身不触发变更回调
    expect(onTasksChanged).not.toHaveBeenCalled()
  })

  it('list 拉取加入 watched（D8③）：list 后 registry 变更 → checkForChanges 触发 onTasksChanged', async () => {
    writeRegistry([makeEntry()])
    const onTasksChanged = vi.fn()
    const svc = makeService(onTasksChanged)
    const ctx = mockContext_m2(fakeSessionService_m2(svc))
    const handler = new SessionMessageHandler(ctx)
    const ws = mockWs_m2()

    await handler.handleSessionMessage(msg_m2('backgroundTask.list', { sessionId: SID_m2 }), ws)
    expect(onTasksChanged).not.toHaveBeenCalled()

    // list 之后的状态迁移（running → exited）：watched 集合命中，变更检测回调触发
    writeRegistry([makeEntry({ state: 'exited', exitCode: 1 })])
    svc.checkForChanges()
    expect(onTasksChanged).toHaveBeenCalledTimes(1)
    expect(onTasksChanged).toHaveBeenCalledWith(SID_m2)
  })

  it('损坏 registry（非法 JSON）→ reply corrupted=true + 空表（S7 错误条依据，.corrupt 隔离保留现场）', async () => {
    mkdirSync(dirname(registryPath()), { recursive: true })
    writeFileSync(registryPath(), '{ broken json', 'utf8')
    const svc = makeService()
    const ctx = mockContext_m2(fakeSessionService_m2(svc))
    const handler = new SessionMessageHandler(ctx)
    const ws = mockWs_m2()

    await handler.handleSessionMessage(msg_m2('backgroundTask.list', { sessionId: SID_m2 }), ws)

    expect(ctx.reply).toHaveBeenCalledWith(ws, 'msg-1', 'backgroundTask.tasks', {
      sessionId: SID_m2,
      tasks: [],
      corrupted: true,
    })
    // D1 语义：损坏现场隔离为 .corrupt（人工恢复入口）
    expect(existsSync(`${registryPath()}.corrupt`)).toBe(true)
  })

  it('损坏后自愈（重新写入合法 registry）→ 后续 list 拍 corrupted=false（审查修复验收②）', async () => {
    mkdirSync(dirname(registryPath()), { recursive: true })
    writeFileSync(registryPath(), '{ broken json', 'utf8')
    const svc = makeService()
    const ctx = mockContext_m2(fakeSessionService_m2(svc))
    const handler = new SessionMessageHandler(ctx)
    const ws = mockWs_m2()

    // 损坏拍
    await handler.handleSessionMessage(msg_m2('backgroundTask.list', { sessionId: SID_m2 }, 'msg-corrupt'), ws)
    expect(ctx.reply).toHaveBeenCalledWith(ws, 'msg-corrupt', 'backgroundTask.tasks', {
      sessionId: SID_m2,
      tasks: [],
      corrupted: true,
    })

    // 自愈：合法 registry 重新落盘（extension 空表重建/AI 新任务路径）→ 后续拍恢复
    writeRegistry([makeEntry()])
    await handler.handleSessionMessage(msg_m2('backgroundTask.list', { sessionId: SID_m2 }, 'msg-healed'), ws)
    expect(ctx.reply).toHaveBeenCalledWith(ws, 'msg-healed', 'backgroundTask.tasks', {
      sessionId: SID_m2,
      tasks: [expect.objectContaining({ taskId: TASK_ID, state: 'running' })],
      corrupted: false,
    })
  })

  it('目录/文件不存在（垃圾 sid）→ 空数组回执 + corrupted:false（非损坏，常态空表），不抛错', async () => {
    const svc = makeService()
    const ctx = mockContext_m2(fakeSessionService_m2(svc))
    const handler = new SessionMessageHandler(ctx)
    const ws = mockWs_m2()

    await handler.handleSessionMessage(msg_m2('backgroundTask.list', { sessionId: 'nonexistent-sid' }), ws)

    expect(ctx.reply).toHaveBeenCalledWith(ws, 'msg-1', 'backgroundTask.tasks', {
      sessionId: 'nonexistent-sid',
      tasks: [],
      corrupted: false,
    })
    expect(ctx.sendError).not.toHaveBeenCalled()
  })
})
// ── backgroundTask.output ───────────────────────────────────────

describe('SessionMessageHandler backgroundTask.output', () => {
  it('输出文件可读 → tail 形状 { sessionId, taskId, text, truncated:false, lost:false }', async () => {
    const entry = makeEntry()
    writeRegistry([entry])
    mkdirSync(dirname(entry.outputFile), { recursive: true })
    writeFileSync(entry.outputFile, 'line-1\nline-2\nline-3\n', 'utf8')
    const svc = makeService()
    const ctx = mockContext_m2(fakeSessionService_m2(svc))
    const handler = new SessionMessageHandler(ctx)
    const ws = mockWs_m2()

    await handler.handleSessionMessage(msg_m2('backgroundTask.output', { sessionId: SID_m2, taskId: TASK_ID }), ws)

    expect(ctx.reply).toHaveBeenCalledWith(ws, 'msg-1', 'backgroundTask.outputResult', {
      sessionId: SID_m2,
      taskId: TASK_ID,
      text: 'line-1\nline-2\nline-3\n',
      truncated: false,
      lost: false,
    })
  })

  it('条目不存在（registry 缺失）→ lost 降级：text 空串 + truncated false + lost true', async () => {
    const svc = makeService()
    const ctx = mockContext_m2(fakeSessionService_m2(svc))
    const handler = new SessionMessageHandler(ctx)
    const ws = mockWs_m2()

    await handler.handleSessionMessage(msg_m2('backgroundTask.output', { sessionId: SID_m2, taskId: TASK_ID }), ws)

    expect(ctx.reply).toHaveBeenCalledWith(ws, 'msg-1', 'backgroundTask.outputResult', {
      sessionId: SID_m2,
      taskId: TASK_ID,
      text: '',
      truncated: false,
      lost: true,
    })
    expect(ctx.sendError).not.toHaveBeenCalled()
  })

  it('maxBytes 超 1MB → clamp 到 OUTPUT_TAIL_MAX_REQUEST_BYTES（D6 #1/BG-4）；缺省不传透传 undefined（service 默认 32KB）', async () => {
    const entry = makeEntry()
    writeRegistry([entry])
    mkdirSync(dirname(entry.outputFile), { recursive: true })
    writeFileSync(entry.outputFile, 'x'.repeat(64), 'utf8')
    const svc = makeService()
    const tailSpy = vi.spyOn(svc, 'getOutputTail')
    const ctx = mockContext_m2(fakeSessionService_m2(svc))
    const handler = new SessionMessageHandler(ctx)

    // 客户端声明 100MB 窗口 → 钳到 1MB（readOutputTail 按窗口 alloc，无上界即内存失控面）
    await handler.handleSessionMessage(
      msg_m2('backgroundTask.output', { sessionId: SID_m2, taskId: TASK_ID, maxBytes: 100 * 1024 * 1024 }),
      mockWs_m2(),
    )
    expect(tailSpy).toHaveBeenCalledWith(SID_m2, TASK_ID, OUTPUT_TAIL_MAX_REQUEST_BYTES)

    // 合法小窗口原样透传（clamp 只剪上界，不改写正常请求）
    await handler.handleSessionMessage(
      msg_m2('backgroundTask.output', { sessionId: SID_m2, taskId: TASK_ID, maxBytes: 1024 }, 'msg-2'),
      mockWs_m2(),
    )
    expect(tailSpy).toHaveBeenLastCalledWith(SID_m2, TASK_ID, 1024)

    // 缺省不传 → undefined 透传（service 层默认 32KB 生效，不被 clamp 改写为 1MB）
    await handler.handleSessionMessage(
      msg_m2('backgroundTask.output', { sessionId: SID_m2, taskId: TASK_ID }, 'msg-3'),
      mockWs_m2(),
    )
    expect(tailSpy).toHaveBeenLastCalledWith(SID_m2, TASK_ID, undefined)
  })
})
// ── backgroundTask.kill ─────────────────────────────────────────

describe('SessionMessageHandler backgroundTask.kill', () => {
  it('D6 分支①（pid 活 + 身份过 + 属主活）→ 回执 { killed:true, reason:"killed" }，registry 预写 killing', async () => {
    writeRegistry([makeEntry()])
    const deps = makeDeps()
    const svc = makeService(vi.fn(), deps)
    const ctx = mockContext_m2(fakeSessionService_m2(svc))
    const handler = new SessionMessageHandler(ctx)
    const ws = mockWs_m2()

    await handler.handleSessionMessage(msg_m2('backgroundTask.kill', { sessionId: SID_m2, taskId: TASK_ID }), ws)

    expect(ctx.reply).toHaveBeenCalledWith(ws, 'msg-1', 'backgroundTask.killResult', {
      sessionId: SID_m2,
      taskId: TASK_ID,
      killed: true,
      reason: 'killed',
    })
    expect(ctx.sendError).not.toHaveBeenCalled()
    // 锁内预写 killing + 发信号（D6 分支①动作序），service 侧矩阵细节由 svc 域单测覆盖
    expect(deps.killProcessTree).toHaveBeenCalledWith(TASK_PID)
  })

  it('条目不存在 → 回执 { killed:false, reason:"already-exited" }，无信号', async () => {
    const deps = makeDeps()
    const svc = makeService(vi.fn(), deps)
    const ctx = mockContext_m2(fakeSessionService_m2(svc))
    const handler = new SessionMessageHandler(ctx)
    const ws = mockWs_m2()

    await handler.handleSessionMessage(msg_m2('backgroundTask.kill', { sessionId: SID_m2, taskId: 'bt-missing' }), ws)

    expect(ctx.reply).toHaveBeenCalledWith(ws, 'msg-1', 'backgroundTask.killResult', {
      sessionId: SID_m2,
      taskId: 'bt-missing',
      killed: false,
      reason: 'already-exited',
    })
    expect(deps.killProcessTree).not.toHaveBeenCalled()
  })
})
// ── P6 session 分区（handler 层：list 的 watched 按入参 sid 定向）──

describe('SessionMessageHandler backgroundTask 分区（P6 handler 侧）', () => {
  it('list(sid=A) 的 watched 与回执只含 A；B 的 registry 变更不触发 A 的变更回调', async () => {
    writeRegistry([makeEntry()], SID_m2)
    writeRegistry([makeEntry({ sessionId: SID_OTHER })], SID_OTHER)
    const onTasksChanged = vi.fn()
    const svc = makeService(onTasksChanged)
    const ctx = mockContext_m2(fakeSessionService_m2(svc))
    const handler = new SessionMessageHandler(ctx)
    const ws = mockWs_m2()

    // 只拉取 A
    await handler.handleSessionMessage(msg_m2('backgroundTask.list', { sessionId: SID_m2 }), ws)
    expect(ctx.reply).toHaveBeenCalledWith(ws, 'msg-1', 'backgroundTask.tasks', expect.objectContaining({ sessionId: SID_m2 }))

    // B 变更：A/B 的 watched 集合独立——B 未被 list 过，不触发；A 的 mtime 未变也不触发
    writeRegistry([makeEntry({ sessionId: SID_OTHER, state: 'exited', exitCode: 0 })], SID_OTHER)
    svc.checkForChanges()
    expect(onTasksChanged).not.toHaveBeenCalled()
  })
})
});

// ======================================================================
// ← src/transport/__tests__/session-message-handler-get-state.test.ts
// ======================================================================

const SID_m3 = 'sess-state-1'


function mockWs_m3(): WsType {
  return { send: vi.fn(), readyState: 1 } as unknown as WsType
}


function mockContext_m3(sessionService: ISessionService = {} as unknown as ISessionService): SessionHandlerContext {
  return {
    send: vi.fn(),
    sendError: vi.fn(),
    reply: vi.fn(),
    sessionService,
    nextPushId: vi.fn(() => 'push-1'),
    notifySessionChanged: vi.fn(),
    notifySessionRemoved: vi.fn(),
    notifySessionsRemoved: vi.fn(),
    broadcast: vi.fn(),
    invalidatePendingUiRequests: vi.fn(),
  }
}


function msg_m3(type: string, payload: Record<string, unknown> = {}, id = 'msg-1'): ClientMessage {
  return { type, payload, id } as unknown as ClientMessage
}


/** 装配一个可操控 reply 的查询服务并绑进模块槽，返回 getState spy */
function bindQuery(reply: unknown): ReturnType<typeof vi.fn> {
  const getState = vi.fn(async () => reply)
  const deps: SessionStateQueryDeps = {
    getClient: () => undefined,
    getReplicatedStates: () => undefined,
    locateMainSessionFileFromCache: () => undefined,
    locateMainSessionFileFromDisk: () => ({ filePath: undefined, scannedDirCount: 0 }),
    locateBtwLineFile: () => undefined,
    locateBtwLineFileByLayout: () => ({ filePath: undefined, scannedDirCount: 0 }),
  }
  // 直接替换实例方法（查询服务本体行为由 session-state-query.test.ts 锁定，本文件只测接线）
  const query = new SessionStateQuery(deps)
  vi.spyOn(query, 'getState').mockImplementation(getState as never)
  bindSessionStateQuery(query)
  return getState
}

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('session-message-handler-get-state', () => {
afterEach(() => {
  _resetSessionStateQueryForTest()
  vi.restoreAllMocks()
})
describe('SessionMessageHandler.handles（权威拉取与冷读）', () => {
  it('认领 session.getState', () => {
    const handler = new SessionMessageHandler(mockContext_m3())
    expect(handler.handles).toContain('session.getState')
  })
})
describe('SessionMessageHandler session.getState', () => {
  it('透传：调 SessionStateQuery.getState + reply 同名 { sessionId, modelId?, thinkingLevel? }', async () => {
    const getState = bindQuery({ sessionId: SID_m3, modelId: 'prov-a/model-a', thinkingLevel: 'high' })
    const ctx = mockContext_m3()
    const handler = new SessionMessageHandler(ctx)

    await handler.handleSessionMessage(msg_m3('session.getState', { sessionId: SID_m3 }), mockWs_m3())

    expect(getState).toHaveBeenCalledTimes(1)
    expect(getState).toHaveBeenCalledWith(SID_m3)
    expect(ctx.reply).toHaveBeenCalledTimes(1)
    expect(ctx.reply).toHaveBeenCalledWith(expect.anything(), 'msg-1', 'session.getState', {
      sessionId: SID_m3,
      modelId: 'prov-a/model-a',
      thinkingLevel: 'high',
    })
    expect(ctx.sendError).not.toHaveBeenCalled()
  })

  it('快照未就绪 / 冷文件无模型记录：字段缺省正常 reply 非错误（显式未知）', async () => {
    bindQuery({ sessionId: SID_m3 })
    const ctx = mockContext_m3()
    const handler = new SessionMessageHandler(ctx)

    await handler.handleSessionMessage(msg_m3('session.getState', { sessionId: SID_m3 }), mockWs_m3())

    expect(ctx.reply).toHaveBeenCalledWith(expect.anything(), 'msg-1', 'session.getState', { sessionId: SID_m3 })
    expect(ctx.sendError).not.toHaveBeenCalled()
  })

  it('会话不存在 → SESSION_NOT_FOUND 结构化错误 envelope（sessionId 必带，不 reply 空对象）', async () => {
    const getState = vi.fn(async () => {
      throw new SessionNotFoundError(SID_m3)
    })
    const deps: SessionStateQueryDeps = {
      getClient: () => undefined,
      getReplicatedStates: () => undefined,
      locateMainSessionFileFromCache: () => undefined,
      locateMainSessionFileFromDisk: () => ({ filePath: undefined, scannedDirCount: 0 }),
      locateBtwLineFile: () => undefined,
    locateBtwLineFileByLayout: () => ({ filePath: undefined, scannedDirCount: 0 }),
    }
    const query = new SessionStateQuery(deps)
    vi.spyOn(query, 'getState').mockImplementation(getState as never)
    bindSessionStateQuery(query)

    const ctx = mockContext_m3()
    const handler = new SessionMessageHandler(ctx)
    await handler.handleSessionMessage(msg_m3('session.getState', { sessionId: SID_m3 }), mockWs_m3())

    expect(ctx.reply).not.toHaveBeenCalled()
    expect(ctx.sendError).toHaveBeenCalledTimes(1)
    expect(ctx.sendError).toHaveBeenCalledWith(
      expect.anything(),
      'SESSION_NOT_FOUND',
      expect.any(String),
      'msg-1',
      { sessionId: SID_m3 },
    )
  })

  it('读失败（非 SESSION_NOT_FOUND）→ session_get_state_failed envelope', async () => {
    const getState = vi.fn(async () => {
      throw new Error('EACCES: permission denied')
    })
    const deps: SessionStateQueryDeps = {
      getClient: () => undefined,
      getReplicatedStates: () => undefined,
      locateMainSessionFileFromCache: () => undefined,
      locateMainSessionFileFromDisk: () => ({ filePath: undefined, scannedDirCount: 0 }),
      locateBtwLineFile: () => undefined,
    locateBtwLineFileByLayout: () => ({ filePath: undefined, scannedDirCount: 0 }),
    }
    const query = new SessionStateQuery(deps)
    vi.spyOn(query, 'getState').mockImplementation(getState as never)
    bindSessionStateQuery(query)

    const ctx = mockContext_m3()
    const handler = new SessionMessageHandler(ctx)
    await handler.handleSessionMessage(msg_m3('session.getState', { sessionId: SID_m3 }), mockWs_m3())

    expect(ctx.reply).not.toHaveBeenCalled()
    expect(ctx.sendError).toHaveBeenCalledWith(
      expect.anything(),
      'session_get_state_failed',
      expect.any(String),
      'msg-1',
      { sessionId: SID_m3 },
    )
  })

  it('查询服务未装配（模块槽未绑定，仅测试最小 mock 形态）→ session_state_query_unavailable', async () => {
    const ctx = mockContext_m3()
    const handler = new SessionMessageHandler(ctx)

    await handler.handleSessionMessage(msg_m3('session.getState', { sessionId: SID_m3 }), mockWs_m3())

    expect(ctx.reply).not.toHaveBeenCalled()
    expect(ctx.sendError).toHaveBeenCalledWith(
      expect.anything(),
      'session_state_query_unavailable',
      expect.any(String),
      'msg-1',
      { sessionId: SID_m3 },
    )
  })
})
});

// ======================================================================
// ← src/transport/__tests__/session-message-handler-import.test.ts
// ======================================================================

// ── mock helpers（对齐 worktree-message-handler.test.ts 风格）──────────────

function mockWs_m4() {
  return { send: vi.fn(), readyState: 1 } as any
}


/** import case 不触碰 sessionService，最小占位（不为未覆盖方法造无断言价值的 mock）。 */
function mockContext_m4(overrides?: Partial<SessionHandlerContext>): SessionHandlerContext {
  return {
    send: vi.fn(),
    sendError: vi.fn(),
    reply: vi.fn(),
    sessionService: {} as ISessionService,
    nextPushId: vi.fn(() => 'push-1'),
    notifySessionChanged: vi.fn(),
    notifySessionRemoved: vi.fn(),
    notifySessionsRemoved: vi.fn(),
    broadcast: vi.fn(),
    invalidatePendingUiRequests: vi.fn(),
    ...overrides,
  }
}


/** 仅含被测两方法的 mock：listCandidates / importSession 由各用例注入实现。 */
function mockImportService(): { listCandidates: ReturnType<typeof vi.fn>; importSession: ReturnType<typeof vi.fn> } {
  return {
    listCandidates: vi.fn(),
    importSession: vi.fn(),
  }
}


function msg_m4(type: string, payload: Record<string, unknown> = {}, id = 'msg-1'): ClientMessage {
  return { type, payload, id } as unknown as ClientMessage
}

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('session-message-handler-import', () => {
afterEach(() => {
  vi.restoreAllMocks()
})
// ── handles 清单 ────────────────────────────────────────────

describe('SessionMessageHandler.handles（import）', () => {
  it('认领 session.importCandidates 与 session.import', () => {
    const handler = new SessionMessageHandler(mockContext_m4())
    expect(handler.handles).toContain('session.importCandidates')
    expect(handler.handles).toContain('session.import')
  })
})
// ── session.importCandidates ────────────────────────────────

describe('SessionMessageHandler session.importCandidates', () => {
  it('成功 → listCandidates 收到完整 payload，reply 同名类型 + service 返回值原样透传', async () => {
    const svc = mockImportService()
    const reply: ImportCandidatesReply = {
      total: 2,
      items: [
        {
          sessionId: '01a020full-uuid',
          name: '日线数据迁移',
          cwd: '/Users/x/Stock',
          sourcePath: '/ext/sessions/--x--/2026-08-27_01a020.jsonl',
          lastModified: 1759300000000,
          size: 8100000,
          dirLabel: '--x--',
          alreadyImported: false,
          cwdExists: true,
        },
      ],
      dirs: [{ label: '--x--', count: 1 }],
    }
    svc.listCandidates.mockResolvedValue(reply)
    const ctx = mockContext_m4({ importService: svc as unknown as ImportService })
    const handler = new SessionMessageHandler(ctx)
    const ws = mockWs_m4()
    const payload = { rootDir: '/ext/sessions', query: '01a020', limit: 100 }

    await handler.handleSessionMessage(msg_m4('session.importCandidates', payload), ws)

    expect(svc.listCandidates).toHaveBeenCalledWith(payload)
    expect(svc.listCandidates).toHaveBeenCalledTimes(1)
    expect(ctx.reply).toHaveBeenCalledWith(ws, 'msg-1', 'session.importCandidates', reply)
    expect(ctx.sendError).not.toHaveBeenCalled()
  })

  it('ImportServiceError → code 透传 error envelope（import_dir_unreadable）', async () => {
    const svc = mockImportService()
    svc.listCandidates.mockRejectedValue(new ImportServiceError('import_dir_unreadable', '无法读取该目录：/ext'))
    const ctx = mockContext_m4({ importService: svc as unknown as ImportService })
    const handler = new SessionMessageHandler(ctx)
    const ws = mockWs_m4()
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    await handler.handleSessionMessage(msg_m4('session.importCandidates', { rootDir: '/ext' }), ws)

    expect(ctx.sendError).toHaveBeenCalledWith(ws, 'import_dir_unreadable', '无法读取该目录：/ext', 'msg-1')
    expect(ctx.reply).not.toHaveBeenCalled()
    expect(errSpy).toHaveBeenCalledOnce()
  })

  it('importService 缺席 → sendError import_unsupported', async () => {
    const ctx = mockContext_m4()
    const handler = new SessionMessageHandler(ctx)
    const ws = mockWs_m4()

    await handler.handleSessionMessage(msg_m4('session.importCandidates', {}), ws)

    // candidates payload 契约无 sessionId 字段（ImportCandidatesRequest）→ envelope 无从带
    expect(ctx.sendError).toHaveBeenCalledWith(ws, 'import_unsupported', 'import service not available', 'msg-1')
    expect(ctx.reply).not.toHaveBeenCalled()
  })

  it('payload 携带 source 等多源字段 → 原样透传（handler 对源零分支，路由在 ImportService）', async () => {
    // 多源 §3.7：source 在 ImportCandidatesRequest/ImportRequest 两契约内；sessionId/dbPath
    // 仅在 ImportRequest——candidates 用例塞 dbPath 是验证 handler 透传不裁剪的测试手段
    // 而非契约字段。本用例锁「新增源字段不经 handler 本地分支」的接线形态
    //（service mock 直接消费 payload，字段值用 zcode 形态验证透传不被吞/改）。
    const svc = mockImportService()
    svc.listCandidates.mockResolvedValue({ total: 0, items: [], dirs: [] })
    const ctx = mockContext_m4({ importService: svc as unknown as ImportService })
    const handler = new SessionMessageHandler(ctx)
    const ws = mockWs_m4()
    const payload = { source: 'zcode', query: 'refactor', dbPath: '/tmp/fixture/db.sqlite' }

    await handler.handleSessionMessage(msg_m4('session.importCandidates', payload), ws)

    expect(svc.listCandidates).toHaveBeenCalledWith(payload)
    expect(svc.listCandidates).toHaveBeenCalledTimes(1)
    expect(ctx.reply).toHaveBeenCalledWith(ws, 'msg-1', 'session.importCandidates', { total: 0, items: [], dirs: [] })
    expect(ctx.sendError).not.toHaveBeenCalled()
  })
})
// ── session.import ──────────────────────────────────────────

describe('SessionMessageHandler session.import', () => {
  it('成功 → importSession 收到完整 payload，reply session.import + notifySessionChanged 被调', async () => {
    const svc = mockImportService()
    const result: ImportReply = { sessionId: '01a020full-uuid', targetPath: '/taiji/sessions/--x--/2026-08-27_01a020.jsonl' }
    svc.importSession.mockResolvedValue(result)
    // 持有 reply 原始 mock（ctx 类型里 reply 是具体签名，.mock 不可达）——「reply 先于广播」
    // 用 vitest mock 的 invocationCallOrder 全局单调序断言（worktree 失效时序同法）。
    const reply = vi.fn()
    const ctx = mockContext_m4({
      importService: svc as unknown as ImportService,
      reply: reply as unknown as SessionHandlerContext['reply'],
    })
    const handler = new SessionMessageHandler(ctx)
    const ws = mockWs_m4()
    const payload = { sourcePath: '/ext/sessions/--x--/2026-08-27_01a020.jsonl', projectId: 'proj-stock' }

    await handler.handleSessionMessage(msg_m4('session.import', payload), ws)

    expect(svc.importSession).toHaveBeenCalledWith(payload)
    expect(svc.importSession).toHaveBeenCalledTimes(1)
    expect(reply).toHaveBeenCalledWith(ws, 'msg-1', 'session.import', result)
    expect(ctx.notifySessionChanged).toHaveBeenCalledTimes(1)
    expect(ctx.notifySessionChanged).toHaveBeenCalledWith(result.sessionId)
    // P-notify 时序：reply 先于 upsert（对齐 session.create/setProject 惯例——前端 pending
    // 先 resolve，随后摘要增量携带新会话）。
    const replyOrder = reply.mock.invocationCallOrder[0]
    const notifyOrder = (ctx.notifySessionChanged as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0]
    expect(replyOrder).toBeDefined()
    expect(notifyOrder).toBeDefined()
    expect(replyOrder).toBeLessThan(notifyOrder)
  })

  it('成功带 warning（sidecar_failed）→ 仍走成功 reply 原样透传，不走 error envelope', async () => {
    const svc = mockImportService()
    const result: ImportReply = {
      sessionId: 's1',
      targetPath: '/taiji/sessions/--x--/a.jsonl',
      warning: 'sidecar_failed',
    }
    svc.importSession.mockResolvedValue(result)
    const ctx = mockContext_m4({ importService: svc as unknown as ImportService })
    const handler = new SessionMessageHandler(ctx)
    const ws = mockWs_m4()

    await handler.handleSessionMessage(msg_m4('session.import', { sourcePath: '/ext/a.jsonl', projectId: 'p1' }), ws)

    expect(ctx.reply).toHaveBeenCalledWith(ws, 'msg-1', 'session.import', result)
    expect(ctx.sendError).not.toHaveBeenCalled()
    expect(ctx.notifySessionChanged).toHaveBeenCalledTimes(1)
  })

  it('ImportServiceError → code 透传 error envelope（import_invalid_session）', async () => {
    const svc = mockImportService()
    svc.importSession.mockRejectedValue(
      new ImportServiceError('import_invalid_session', '不是有效的 pi session 文件（首行缺少合法 session header）：/Users/x/notes.txt'),
    )
    const ctx = mockContext_m4({ importService: svc as unknown as ImportService })
    const handler = new SessionMessageHandler(ctx)
    const ws = mockWs_m4()
    vi.spyOn(console, 'error').mockImplementation(() => {})

    await handler.handleSessionMessage(msg_m4('session.import', { sourcePath: '/Users/x/notes.txt', projectId: 'p1' }), ws)

    expect(ctx.sendError).toHaveBeenCalledWith(
      ws,
      'import_invalid_session',
      '不是有效的 pi session 文件（首行缺少合法 session header）：/Users/x/notes.txt',
      'msg-1',
    )
    expect(ctx.reply).not.toHaveBeenCalled()
    // 失败路径不广播（列表未变）
    expect(ctx.notifySessionChanged).not.toHaveBeenCalled()
  })

  it('ImportServiceError → code 透传 error envelope（import_already_imported）', async () => {
    const svc = mockImportService()
    svc.importSession.mockRejectedValue(new ImportServiceError('import_already_imported', '该会话已在太极中'))
    const ctx = mockContext_m4({ importService: svc as unknown as ImportService })
    const handler = new SessionMessageHandler(ctx)
    const ws = mockWs_m4()
    vi.spyOn(console, 'error').mockImplementation(() => {})

    await handler.handleSessionMessage(msg_m4('session.import', { sourcePath: '/ext/a.jsonl', projectId: 'p1' }), ws)

    expect(ctx.sendError).toHaveBeenCalledWith(ws, 'import_already_imported', '该会话已在太极中', 'msg-1')
  })

  it('非预期无 code 错误 → 归 import_failed 兜底', async () => {
    const svc = mockImportService()
    svc.importSession.mockRejectedValue(new Error('unexpected'))
    const ctx = mockContext_m4({ importService: svc as unknown as ImportService })
    const handler = new SessionMessageHandler(ctx)
    const ws = mockWs_m4()
    vi.spyOn(console, 'error').mockImplementation(() => {})

    await handler.handleSessionMessage(msg_m4('session.import', { sourcePath: '/ext/a.jsonl', projectId: 'p1' }), ws)

    expect(ctx.sendError).toHaveBeenCalledWith(ws, 'import_failed', 'unexpected', 'msg-1')
    expect(ctx.notifySessionChanged).not.toHaveBeenCalled()
  })

  it('非 string code（number 形态）→ 不透传，归 import_failed 兜底', async () => {
    const svc = mockImportService()
    svc.importSession.mockRejectedValue(Object.assign(new Error('numeric code'), { code: 123 }))
    const ctx = mockContext_m4({ importService: svc as unknown as ImportService })
    const handler = new SessionMessageHandler(ctx)
    const ws = mockWs_m4()
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    await handler.handleSessionMessage(msg_m4('session.import', { sourcePath: '/ext/a.jsonl', projectId: 'p1' }), ws)

    expect(ctx.sendError).toHaveBeenCalledWith(ws, 'import_failed', 'numeric code', 'msg-1')
    expect(ctx.notifySessionChanged).not.toHaveBeenCalled()
    expect(errSpy).toHaveBeenCalledOnce()
  })

  it('importService 缺席 → sendError import_unsupported', async () => {
    const ctx = mockContext_m4()
    const handler = new SessionMessageHandler(ctx)
    const ws = mockWs_m4()

    await handler.handleSessionMessage(msg_m4('session.import', { sourcePath: '/ext/a.jsonl', projectId: 'p1' }), ws)

    // C-comm-05：error envelope 第 5 参 details.sessionId 条件传递（本用例 payload 无
    // sessionId——pi 源可不带 → 收到 undefined，与「有则必带」的实现形态锁定）
    expect(ctx.sendError).toHaveBeenCalledWith(ws, 'import_unsupported', 'import service not available', 'msg-1', undefined)
    expect(ctx.reply).not.toHaveBeenCalled()
    expect(ctx.notifySessionChanged).not.toHaveBeenCalled()
  })

  it('payload 携带 source/sessionId/dbPath（白名单内）→ 原样透传（zcode 形态，handler 零分支）', async () => {
    const svc = mockImportService()
    const result: ImportReply = { sessionId: 'normalized-id', targetPath: '/taiji/sessions/--x--/2026-01-01_normalized-id.jsonl' }
    svc.importSession.mockResolvedValue(result)
    const ctx = mockContext_m4({ importService: svc as unknown as ImportService })
    const handler = new SessionMessageHandler(ctx)
    const ws = mockWs_m4()
    // zcode 源形态：sourcePath 是 db 路径占位、以 sessionId + dbPath 定位（契约注释语义）；
    // dbPath 取白名单集合内值（隔离库，进程内同函数推导——测试 env 的 dataDir 被 test-guard
    // 固定为 tmp，不触真实数据目录）
    const allowedDbPath = zcodeImportDbAllowlist(getDataDir())[0]
    const payload = {
      sourcePath: allowedDbPath,
      projectId: 'p1',
      source: 'zcode',
      sessionId: 'sess_0199abc',
      dbPath: allowedDbPath,
    }

    await handler.handleSessionMessage(msg_m4('session.import', payload), ws)

    expect(svc.importSession).toHaveBeenCalledWith(payload)
    expect(svc.importSession).toHaveBeenCalledTimes(1)
    expect(ctx.reply).toHaveBeenCalledWith(ws, 'msg-1', 'session.import', result)
    expect(ctx.notifySessionChanged).toHaveBeenCalledTimes(1)
    expect(ctx.notifySessionChanged).toHaveBeenCalledWith('normalized-id')
  })

  it('dbPath 白名单集合外 → sendError import_db_path_forbidden，service 不被调不广播（MF-3-1）', async () => {
    const svc = mockImportService()
    const ctx = mockContext_m4({ importService: svc as unknown as ImportService })
    const handler = new SessionMessageHandler(ctx)
    const ws = mockWs_m4()
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const payload = {
      sourcePath: '/elsewhere/db.sqlite',
      projectId: 'p1',
      source: 'zcode',
      sessionId: 'sess_0199abc',
      dbPath: '/elsewhere/db.sqlite',
    }

    await handler.handleSessionMessage(msg_m4('session.import', payload), ws)

    expect(ctx.sendError).toHaveBeenCalledWith(
      ws,
      'import_db_path_forbidden',
      expect.stringContaining('dbPath 不在允许的会话库路径集合内'),
      'msg-1',
      { sessionId: 'sess_0199abc' },
    )
    expect(svc.importSession).not.toHaveBeenCalled()
    expect(ctx.reply).not.toHaveBeenCalled()
    expect(ctx.notifySessionChanged).not.toHaveBeenCalled()
    expect(errSpy).not.toHaveBeenCalled()
  })

  it('dbPath 非 string 形态（wire 不可信数据侧）→ sendError import_db_path_forbidden（MF-3-1）', async () => {
    const svc = mockImportService()
    const ctx = mockContext_m4({ importService: svc as unknown as ImportService })
    const handler = new SessionMessageHandler(ctx)
    const ws = mockWs_m4()
    const payload = {
      sourcePath: '/x/db.sqlite',
      projectId: 'p1',
      source: 'zcode',
      sessionId: 'sess_0199abc',
      dbPath: 42,
    }

    await handler.handleSessionMessage(msg_m4('session.import', payload as Record<string, unknown>), ws)

    expect(ctx.sendError).toHaveBeenCalledWith(
      ws,
      'import_db_path_forbidden',
      expect.stringContaining('dbPath 不在允许的会话库路径集合内'),
      'msg-1',
      { sessionId: 'sess_0199abc' },
    )
    expect(svc.importSession).not.toHaveBeenCalled()
  })
})
});

// ======================================================================
// ← src/transport/__tests__/session-message-handler-message-count.test.ts
// ======================================================================

const SID_m4 = 'sess-count-1'


function mockWs_m5(): WsType {
  return { send: vi.fn(), readyState: 1 } as unknown as WsType
}


function mockContext_m5(sessionService: ISessionService): SessionHandlerContext {
  return {
    send: vi.fn(),
    sendError: vi.fn(),
    reply: vi.fn(),
    sessionService,
    nextPushId: vi.fn(() => 'push-1'),
    notifySessionChanged: vi.fn(),
    notifySessionRemoved: vi.fn(),
    notifySessionsRemoved: vi.fn(),
    broadcast: vi.fn(),
    invalidatePendingUiRequests: vi.fn(),
  }
}


function msg_m5(type: string, payload: Record<string, unknown> = {}, id = 'msg-1'): ClientMessage {
  return { type, payload, id } as unknown as ClientMessage
}


// ── session.getMessageCount（通道 2 按需拉取）────────────────────


/** getMessageCount 用例驱动单源：mockContext_m5 装配 + handler 挂端口 + 单条消息调用，返回 ctx。 */
async function handleGetMessageCount(getMessageCount: ReturnType<typeof vi.fn>) {
  const ctx = mockContext_m5({ getMessageCount } as unknown as ISessionService)
  const handler = new SessionMessageHandler(ctx)
  await handler.handleSessionMessage(msg_m5('session.getMessageCount', { sessionId: SID_m4 }), mockWs_m5())
  return ctx
}

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('session-message-handler-message-count', () => {
// ── handles 清单 ────────────────────────────────────────────────

describe('SessionMessageHandler.handles（消息计数）', () => {
  it('认领 session.getMessageCount', () => {
    const handler = new SessionMessageHandler(mockContext_m5({} as unknown as ISessionService))
    expect(handler.handles).toContain('session.getMessageCount')
  })
})
describe('SessionMessageHandler session.getMessageCount', () => {
  it('透传：调 sessionService.getMessageCount + reply 同名 { sessionId, count } 形状', async () => {
    const getMessageCount = vi.fn(async () => 42)
    const ctx = await handleGetMessageCount(getMessageCount)

    expect(getMessageCount).toHaveBeenCalledTimes(1)
    expect(getMessageCount).toHaveBeenCalledWith(SID_m4)
    expect(ctx.reply).toHaveBeenCalledTimes(1)
    expect(ctx.reply).toHaveBeenCalledWith(expect.anything(), 'msg-1', 'session.getMessageCount', {
      sessionId: SID_m4,
      count: 42,
    })
    expect(ctx.sendError).not.toHaveBeenCalled()
  })

  it('count 0（文件缺失 pi 延迟写入窗口 / 空会话）正常 reply 非错误', async () => {
    const getMessageCount = vi.fn(async () => 0)
    const ctx = await handleGetMessageCount(getMessageCount)

    expect(ctx.reply).toHaveBeenCalledWith(expect.anything(), 'msg-1', 'session.getMessageCount', {
      sessionId: SID_m4,
      count: 0,
    })
    expect(ctx.sendError).not.toHaveBeenCalled()
  })

  it('端口缺省（SessionService 未组装转发）→ message_count_unsupported error envelope（sessionId 必带）', async () => {
    const ctx = mockContext_m5({} as unknown as ISessionService)
    const handler = new SessionMessageHandler(ctx)

    await handler.handleSessionMessage(msg_m5('session.getMessageCount', { sessionId: SID_m4 }), mockWs_m5())

    expect(ctx.sendError).toHaveBeenCalledTimes(1)
    expect(ctx.sendError).toHaveBeenCalledWith(
      expect.anything(),
      'message_count_unsupported',
      expect.any(String),
      'msg-1',
      { sessionId: SID_m4 },
    )
    expect(ctx.reply).not.toHaveBeenCalled()
  })

  it('读失败（service throw，非 ENOENT 类）→ message_count_failed error envelope，不 reply', async () => {
    const getMessageCount = vi.fn(async () => {
      throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' })
    })
    const ctx = mockContext_m5({ getMessageCount } as unknown as ISessionService)
    const handler = new SessionMessageHandler(ctx)

    await handler.handleSessionMessage(
      msg_m5('session.getMessageCount', { sessionId: SID_m4 }, 'msg-err'),
      mockWs_m5(),
    )

    expect(ctx.sendError).toHaveBeenCalledTimes(1)
    expect(ctx.sendError).toHaveBeenCalledWith(
      expect.anything(),
      'message_count_failed',
      expect.stringContaining('EACCES'),
      'msg-err',
      { sessionId: SID_m4 },
    )
    expect(ctx.reply).not.toHaveBeenCalled()
  })
})
});

// ======================================================================
// ← src/transport/__tests__/session-message-handler-plan.test.ts
// ======================================================================

const SID_m5 = 'sess-plan-1'


function mockWs_m6(): WsType {
  return { send: vi.fn(), readyState: 1 } as unknown as WsType
}


function mockContext_m6(sessionService: ISessionService): SessionHandlerContext {
  return {
    send: vi.fn(),
    sendError: vi.fn(),
    reply: vi.fn(),
    sessionService,
    nextPushId: vi.fn(() => 'push-1'),
    notifySessionChanged: vi.fn(),
    notifySessionRemoved: vi.fn(),
    notifySessionsRemoved: vi.fn(),
    broadcast: vi.fn(),
    invalidatePendingUiRequests: vi.fn(),
  }
}


function msg_m6(type: string, payload: Record<string, unknown> = {}, id = 'msg-1'): ClientMessage {
  return { type, payload, id } as unknown as ClientMessage
}


const ACTIVE_VIEW: PlanStateView = {
  isActive: true,
  planFilePath: '/tmp/.taiji-harness/some-slug/plan.md',
  requirement: '重构 auth 模块',
  templateName: null,
  skills: ['tech-design', 'dev-flow'],
  state: 'reviewing',
}

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('session-message-handler-plan', () => {
// ── handles 清单 ────────────────────────────────────────────────

describe('SessionMessageHandler.handles（plan 域）', () => {
  it('认领 session.getPlanState / session.abortPlan', () => {
    const handler = new SessionMessageHandler(mockContext_m6({} as unknown as ISessionService))
    expect(handler.handles).toContain('session.getPlanState')
    expect(handler.handles).toContain('session.abortPlan')
  })
})
// ── session.getPlanState（D1⑥ 冷启动首次拉取）───────────────────────

describe('SessionMessageHandler session.getPlanState', () => {
  it('冷路径透传：调 sessionService.getPlanState（SessionRecords 冷路径消费口）+ reply session.planState 形状', async () => {
    const getPlanState = vi.fn(async () => ACTIVE_VIEW)
    const ctx = mockContext_m6({ getPlanState } as unknown as ISessionService)
    const handler = new SessionMessageHandler(ctx)

    await handler.handleSessionMessage(msg_m6('session.getPlanState', { sessionId: SID_m5 }), mockWs_m6())

    expect(getPlanState).toHaveBeenCalledTimes(1)
    expect(getPlanState).toHaveBeenCalledWith(SID_m5)
    expect(ctx.reply).toHaveBeenCalledTimes(1)
    // reply 复用 session.planState 广播 payload（shared 协议同 getSubagents → session.subagents 复用形态）
    expect(ctx.reply).toHaveBeenCalledWith(expect.anything(), 'msg-1', 'session.planState', {
      sessionId: SID_m5,
      planState: ACTIVE_VIEW,
    })
    expect(ctx.sendError).not.toHaveBeenCalled()
  })

  it('端口缺省（SessionService 未组装转发）→ plan_state_unsupported error envelope（sessionId 必带）', async () => {
    const ctx = mockContext_m6({} as unknown as ISessionService)
    const handler = new SessionMessageHandler(ctx)

    await handler.handleSessionMessage(msg_m6('session.getPlanState', { sessionId: SID_m5 }), mockWs_m6())

    expect(ctx.sendError).toHaveBeenCalledTimes(1)
    expect(ctx.sendError).toHaveBeenCalledWith(
      expect.anything(),
      'plan_state_unsupported',
      expect.any(String),
      'msg-1',
      { sessionId: SID_m5 },
    )
    expect(ctx.reply).not.toHaveBeenCalled()
  })
})
// ── session.abortPlan（D5/E9 横幅退出命令）──────────────────────

describe('SessionMessageHandler session.abortPlan', () => {
  // MF-1-7 编排下沉后 handler 契约 = 纯透传：调 sessionService.abortPlan，resolve →
  // reply message.status ack；throw → abort_plan_failed error envelope。ensureActive→prompt
  // 顺序 / '/plan abort' 字面量 / 失效回调上抛等编排语义的断言迁 service 层
  // （src/services/session/__tests__/session-service-abort-plan.test.ts）。

  it('① abortPlan resolve → message.status ack + 失效链不经 handler（单一出口在 server.ts）', async () => {
    const abortPlan = vi.fn(async () => {})
    const ctx = mockContext_m6({ abortPlan } as unknown as ISessionService)
    const handler = new SessionMessageHandler(ctx)

    await handler.handleSessionMessage(msg_m6('session.abortPlan', { sessionId: SID_m5 }), mockWs_m6())

    expect(abortPlan).toHaveBeenCalledTimes(1)
    expect(abortPlan).toHaveBeenCalledWith(SID_m5)
    expect(ctx.reply).toHaveBeenCalledWith(expect.anything(), 'msg-1', 'message.status', {
      sessionId: SID_m5,
      status: 'sent',
    })
    // 失效链消费已下沉（server.setServices 注册 setOnPlanAborted），handler ctx 不再触碰
    expect(ctx.invalidatePendingUiRequests).not.toHaveBeenCalled()
    expect(ctx.sendError).not.toHaveBeenCalled()
  })

  it('② abortPlan throw（恢复失败 / 直发失败，E9）→ abort_plan_failed error envelope，不 reply', async () => {
    const abortPlan = vi.fn(async () => {
      throw new Error('Session file corrupted')
    })
    const ctx = mockContext_m6({ abortPlan } as unknown as ISessionService)
    const handler = new SessionMessageHandler(ctx)

    await handler.handleSessionMessage(msg_m6('session.abortPlan', { sessionId: SID_m5 }, 'msg-err'), mockWs_m6())

    expect(ctx.sendError).toHaveBeenCalledTimes(1)
    expect(ctx.sendError).toHaveBeenCalledWith(
      expect.anything(),
      'abort_plan_failed',
      expect.stringContaining('Session file corrupted'),
      'msg-err',
      { sessionId: SID_m5 },
    )
    expect(ctx.reply).not.toHaveBeenCalled()
  })
})
// ── message.abort 失效链（D6，S15 锚定）────────────────────────

describe('SessionMessageHandler message.abort（D6 失效链：invalidate 前置 + try/finally）', () => {
  it('S15：invalidatePendingUiRequests 先于 sessionService.abort 调用', async () => {
    const callOrder: string[] = []
    const abort = vi.fn(async () => {
      callOrder.push('abort')
    })
    const ctx = mockContext_m6({ abort } as unknown as ISessionService)
    ctx.invalidatePendingUiRequests = vi.fn(() => {
      callOrder.push('invalidate')
    })
    const handler = new SessionMessageHandler(ctx)

    await handler.handleSessionMessage(msg_m6('message.abort', { sessionId: SID_m5 }), mockWs_m6())

    expect(ctx.invalidatePendingUiRequests).toHaveBeenCalledWith(SID_m5, 'turn-aborted')
    expect(abort).toHaveBeenCalledWith(SID_m5)
    // 顺序断言：失效帧前置（旧序 abort→invalidate 时 callOrder[0]==='abort'，本断言即红）
    expect(callOrder[0]).toBe('invalidate')
    // ack 契约不变（D round5-must-fix-1）
    expect(ctx.reply).toHaveBeenCalledWith(expect.anything(), 'msg-1', 'message.status', {
      sessionId: SID_m5,
      status: 'aborted',
    })
  })

  it('S15：sessionService.abort 抛错时失效帧仍发布（必达 = 前置路径保证，finally 此时空转）', async () => {
    const abort = vi.fn(async () => {
      // F4① 实锤形态：pi 不在活跃表时 dispatcher getClientOrThrow 直接 throw（abort 的 try 之外）
      throw new Error('pi not in active table')
    })
    const ctx = mockContext_m6({ abort } as unknown as ISessionService)
    const handler = new SessionMessageHandler(ctx)

    // abort 极端失败行为不变（D6）：异常继续传播，不 reply ack
    await expect(
      handler.handleSessionMessage(msg_m6('message.abort', { sessionId: SID_m5 }), mockWs_m6()),
    ).rejects.toThrow('pi not in active table')

    // 失效帧仍必达（renderer 据此摘除挂起请求，不留僵尸 ready）——归因 = 前置路径
    // （同步先于 await abort 执行，抛错时帧已发布；finally 在本形态对帧无增量）。
    // 本用例锁前置序；finally 路径的独有行为由下方两条判别用例锁定（删 finally 本用例照绿）。
    expect(ctx.invalidatePendingUiRequests).toHaveBeenCalledWith(SID_m5, 'turn-aborted')
    expect(abort).toHaveBeenCalledWith(SID_m5)
    expect(ctx.reply).not.toHaveBeenCalled()
  })

  // ── finally 路径判别断言（无 finally 时以下用例即红，锁 finally 存在性）────────

  it('finally 路径判别：前置 invalidate 自身抛错时 finally 仍发布失效帧', async () => {
    let invalidateCalls = 0
    const invalidatePendingUiRequests = vi.fn(() => {
      invalidateCalls += 1
      if (invalidateCalls === 1) throw new Error('bus publish failed') // 前置路径自身失败
    })
    const abort = vi.fn(async () => {})
    const ctx = mockContext_m6({ abort } as unknown as ISessionService)
    ctx.invalidatePendingUiRequests = invalidatePendingUiRequests
    const handler = new SessionMessageHandler(ctx)

    // 前置路径异常传播（行为不变），abort 未被触达
    await expect(
      handler.handleSessionMessage(msg_m6('message.abort', { sessionId: SID_m5 }), mockWs_m6()),
    ).rejects.toThrow('bus publish failed')

    // finally 路径重试并发布失效帧——唯一来源 = finally（无 finally 时只有 1 次失败调用）
    expect(invalidatePendingUiRequests).toHaveBeenCalledTimes(2)
    expect(invalidatePendingUiRequests).toHaveBeenNthCalledWith(2, SID_m5, 'turn-aborted')
    expect(abort).not.toHaveBeenCalled()
  })

  it('finally 路径判别：abort 在途窗口内新到挂起被追加摘除（invalidate 在 abort 完成后再执行一次）', async () => {
    // 迷你 pending 注册表（仿 server.invalidatePendingUiRequests 摘除语义：摘空后再调
    // 空清单不发布，零成本）
    const pending = new Set<string>()
    const removedSnapshots: string[][] = []
    const invalidatePendingUiRequests = vi.fn(() => {
      removedSnapshots.push([...pending])
      pending.clear()
    })
    const abort = vi.fn(async () => {
      // abort 在途窗口（如 cascade 解散期间）新登记的挂起——前置路径已执行，管不到它
      pending.add('req-window-1')
    })
    const ctx = mockContext_m6({ abort } as unknown as ISessionService)
    ctx.invalidatePendingUiRequests = invalidatePendingUiRequests
    const handler = new SessionMessageHandler(ctx)

    await handler.handleSessionMessage(msg_m6('message.abort', { sessionId: SID_m5 }), mockWs_m6())

    // 第二次（finally）调用摘掉了窗口内新到挂起（无 finally 时 removedSnapshots=[[]]，
    // req-window-1 残留成挂起注册表孤儿）
    expect(removedSnapshots).toEqual([[], ['req-window-1']])
    expect(ctx.reply).toHaveBeenCalledWith(expect.anything(), 'msg-1', 'message.status', {
      sessionId: SID_m5,
      status: 'aborted',
    })
  })
})
});

// ======================================================================
// ======================================================================
// ← src/transport/__tests__/subagent-message-handler.test.ts
// ======================================================================

// ── mock helpers ─────────────────────────────────────────────

function mockWs_m8(): WsType {
  return {} as WsType
}


function setModelMsg(payload: Record<string, unknown>, id = 'req-1'): ClientMessage {
  return { type: 'subagent.setModel', payload, id } as unknown as ClientMessage
}


/** mock 宿主网关：setModel 应答/拒绝与 sessionId 解析由测试注入。 */
function mockGateway(overrides?: Partial<SubagentModelSwitchGateway>): SubagentModelSwitchGateway {
  return {
    setModel: vi.fn(async () => ({ kind: 'recorded', note: '已记录，下次执行生效' }) satisfies SubagentSetModelReply),
    resolveSessionId: vi.fn(() => 'main-session-1'),
    ...overrides,
  }
}


function mockCtx(gateway: SubagentModelSwitchGateway | undefined): {
  ctx: SubagentHandlerContext
  reply: ReturnType<typeof vi.fn>
  sendError: ReturnType<typeof vi.fn>
} {
  const reply = vi.fn()
  const sendError = vi.fn()
  const ctx: SubagentHandlerContext = {
    send: vi.fn(),
    sendError,
    reply,
    ...(gateway !== undefined ? { modelSwitchGateway: gateway } : {}),
  }
  return { ctx, reply, sendError }
}


/** 断言助手：整个用例零 sendError 调用（显式失败信息优于隐式 toHaveBeenCalledTimes）。 */
function sendErrorNever(ctx: SubagentHandlerContext): Error | undefined {
  const calls = (ctx.sendError as ReturnType<typeof vi.fn>).mock.calls
  return calls.length > 0 ? new Error(`unexpected sendError: ${JSON.stringify(calls[0])}`) : undefined
}

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('subagent-message-handler', () => {
// ── 回执范式（应答到达才写状态，应答值原样透传）──────────────────

describe('SubagentMessageHandler — subagent.setModel 回执范式', () => {
  it('chat 域已生效型：reply 透传 mock 宿主应答的生效值（生效模型 + 生效档位）', async () => {
    const gateway = mockGateway({
      setModel: vi.fn(async () => ({
        kind: 'effective',
        effectiveModel: { provider: 'zai-coding-cn', modelId: 'glm-5.3-flash' },
        effectiveThinkingLevel: 'high',
      }) satisfies SubagentSetModelReply),
    })
    const { ctx, reply } = mockCtx(gateway)
    const handler = new SubagentMessageHandler(ctx)

    await handler.handleSubagentMessage(
      setModelMsg({ subagentId: 'sa-1', provider: 'zai-coding-cn', modelId: 'glm-5.3-flash' }),
      mockWs_m8(),
    )

    expect(gateway.setModel).toHaveBeenCalledWith({
      subagentId: 'sa-1',
      provider: 'zai-coding-cn',
      modelId: 'glm-5.3-flash',
    })
    expect(reply).toHaveBeenCalledWith(
      expect.anything(),
      'req-1',
      'subagent.modelSet',
      expect.objectContaining({ kind: 'effective', effectiveThinkingLevel: 'high' }),
    )
    // 回执值 = 宿主应答值（handler 不改写——回执写状态范式的前端前提）
    const payload = reply.mock.calls[0]?.[3] as { effectiveModel: { modelId: string } }
    expect(payload.effectiveModel.modelId).toBe('glm-5.3-flash')
    expect(sendErrorNever(ctx)).toBeUndefined()
  })

  it('chat 域已记账型：不携带档位值的应答原样回执', async () => {
    const { ctx, reply } = mockCtx(mockGateway())
    const handler = new SubagentMessageHandler(ctx)

    await handler.handleSubagentMessage(
      setModelMsg({ subagentId: 'sa-1', provider: 'p', modelId: 'm' }),
      mockWs_m8(),
    )

    const payload = reply.mock.calls[0]?.[3] as { kind: string; note?: string; effectiveThinkingLevel?: string }
    expect(payload.kind).toBe('recorded')
    expect(payload.effectiveThinkingLevel).toBeUndefined()
  })

  it('runId 目标（单给或双给）：invalid_payload 拒绝且指向 workflowAction，不触达 gateway', async () => {
    for (const payload of [
      { runId: 'wf-1', provider: 'p', modelId: 'm' },
      { subagentId: 'sa-1', runId: 'wf-1', provider: 'p', modelId: 'm' },
    ]) {
      const gateway = mockGateway()
      const { ctx, sendError } = mockCtx(gateway)
      const handler = new SubagentMessageHandler(ctx)
      await handler.handleSubagentMessage(setModelMsg(payload), mockWs_m8())
      expect(gateway.setModel).not.toHaveBeenCalled()
      expect(sendError.mock.calls[0]?.[1]).toBe('invalid_payload')
    }
  })

  it('gateway 应答前不回执（无乐观回执——应答到达才写状态的 runtime 半边）', async () => {
    let resolveSetModel: (reply: SubagentSetModelReply) => void = () => {}
    const gateway = mockGateway({
      setModel: vi.fn(
        () =>
          new Promise<SubagentSetModelReply>((resolve) => {
            resolveSetModel = resolve
          }),
      ),
    })
    const { ctx, reply } = mockCtx(gateway)
    const handler = new SubagentMessageHandler(ctx)

    const pending = handler.handleSubagentMessage(
      setModelMsg({ subagentId: 'sa-1', provider: 'p', modelId: 'm' }),
      mockWs_m8(),
    )
    // 宿主应答未到达：零回执零错误（前端状态保持旧真值的前提）
    expect(reply).not.toHaveBeenCalled()
    resolveSetModel({ kind: 'effective', effectiveModel: { provider: 'p', modelId: 'm' }, effectiveThinkingLevel: 'low' })
    await pending
    expect(reply).toHaveBeenCalledTimes(1)
  })
})
// ── 错误分型 + 会话隔离红线 ───────────────────────────────────

describe('SubagentMessageHandler — 错误分型与 sessionId 信封', () => {
  it('gateway 分型错误：code 透传 + sendError 带 resolveSessionId 解析的 sessionId', async () => {
    const gateway = mockGateway({
      setModel: vi.fn(async () => {
        const err = new Error('模型 X 缺少 API key，切换未生效，当前执行未受影响') as Error & { code?: string }
        err.code = 'engine_credential_missing'
        throw err
      }),
    })
    const { ctx, sendError } = mockCtx(gateway)
    const handler = new SubagentMessageHandler(ctx)

    await handler.handleSubagentMessage(
      setModelMsg({ subagentId: 'sa-1', provider: 'p', modelId: 'm' }),
      mockWs_m8(),
    )

    expect(sendError).toHaveBeenCalledTimes(1)
    const [ws, code, message, id, details] = sendError.mock.calls[0] as unknown as [
      WsType,
      string,
      string,
      string,
      { sessionId?: string },
    ]
    expect(code).toBe('engine_credential_missing')
    expect(message).toContain('API key')
    expect(id).toBe('req-1')
    // 会话隔离红线：payload 无 sessionId 的域消息，错误信封必须补齐 sessionId
    expect(details.sessionId).toBe('main-session-1')
    expect(ws).toBeDefined()
  })

  it('resolveSessionId 解析不到（undefined）：信封缺省 details 而非带空 sessionId', async () => {
    const gateway = mockGateway({
      setModel: vi.fn(async () => {
        throw new Error('目标不存在')
      }),
      resolveSessionId: vi.fn(() => undefined),
    })
    const { ctx, sendError } = mockCtx(gateway)
    const handler = new SubagentMessageHandler(ctx)

    await handler.handleSubagentMessage(
      setModelMsg({ subagentId: 'sa-unknown', provider: 'p', modelId: 'm' }),
      mockWs_m8(),
    )

    const details = sendError.mock.calls[0]?.[4]
    expect(details).toBeUndefined()
  })
})
// ── 检查与未接线形态 ─────────────────────────────────────────

describe('SubagentMessageHandler — 目标检查与未接线', () => {
  it('缺 subagentId：invalid_payload，不触达 gateway', async () => {
    const gateway = mockGateway()
    const { ctx, sendError } = mockCtx(gateway)
    const handler = new SubagentMessageHandler(ctx)

    await handler.handleSubagentMessage(setModelMsg({ provider: 'p', modelId: 'm' }), mockWs_m8())

    expect(gateway.setModel).not.toHaveBeenCalled()
    expect(sendError.mock.calls[0]?.[1]).toBe('invalid_payload')
  })

  it('gateway 未注入（组合根未接线）：subagent_model_switch_unwired 可操作错误', async () => {
    const { ctx, sendError } = mockCtx(undefined)
    const handler = new SubagentMessageHandler(ctx)

    await handler.handleSubagentMessage(
      setModelMsg({ subagentId: 'sa-1', provider: 'p', modelId: 'm' }),
      mockWs_m8(),
    )

    const [ws, code, message] = sendError.mock.calls[0] as unknown as [WsType, string, string]
    expect(code).toBe('subagent_model_switch_unwired')
    expect(message).toContain('U2/U5')
    expect(ws).toBeDefined()
  })

  it('handles 清单只认领 subagent.setModel（中央分发表 disjoint 约束）', () => {
    const { ctx } = mockCtx(undefined)
    const handler = new SubagentMessageHandler(ctx)
    expect(handler.handles).toEqual(['subagent.setModel'])
  })
})
});

import { translate } from '../../infra/pi/event-adapter.js';
import type { PiEvent } from '../../infra/pi/pi-protocol.js';
import { CanvasService } from '../../services/canvas/canvas-service.js';
import type { IProviderCredentialResolver, ResolvedProviderCredential } from '../../services/ports/provider-credential-resolver.js';
import { ProjectStore, ProjectCommandError } from '../../services/project/project-store.js';
import type { QuotaService } from '../../services/quota-service.js';
import { EventInterpreter } from '../../services/session/event-interpreter.js';
import { readUiPreferences } from '../../services/ui-preferences-helper.js';
import { CanvasMessageHandler, canvasNotifyText } from '../canvas-message-handler.js';
import { ConfigPreferencesMessageHandler } from '../config-preferences-message-handler.js';
import { ModelMessageHandler } from '../model-message-handler.js';
import { OauthMessageHandler } from '../oauth-message-handler.js';
import { ProjectMessageHandler, type ProjectHandlerContext } from '../project-message-handler.js';
import { ProviderMessageHandler } from '../provider-message-handler.js';
import { QuotaMessageHandler, type QuotaHandlerContext } from '../quota-message-handler.js';
import { SettingsMessageHandler, type SettingsHandlerContext } from '../settings-message-handler.js';
import { CANVAS_MARKER, type CanvasMutateReply, type CanvasState } from '@zhushanwen/extension-protocol';

// 机械合并产物（同目录合并，vi.mock 相对路径不变）；源文件见各节横幅。重名顶层标识符已加 _mN 后缀。

// ======================================================================
// ← src/transport/canvas-message-handler.test.ts
// ======================================================================

// ── 测试基建 ──────────────────────────────────────────────────────

import type { CanvasServiceDeps } from '../../services/canvas/canvas-service.js';
import type { CanvasHandlerContext } from '../canvas-message-handler.js';
import type { ProjectStoreState, ServerMessage, ProjectCommandReply } from '@taiji/shared';
/** marker 应答收集槽（pi stdin 的 extension_ui_response wire 形态）。 */
interface SentResponse { // oe-exempt:20261015:framework:画布域类型契约（数据形状/端口/测试 harness，非抽象接口单实现）
  sessionId: string
  requestId: string
  value: string
  method?: string
}


/** fake pi client：回推 prompt 的终点（exited 模拟进程死亡）。 */
function makeFakeClient(overrides: { exited?: boolean } = {}): { prompt: ReturnType<typeof vi.fn>; exited: boolean } {
  return { prompt: vi.fn().mockResolvedValue({}), exited: overrides.exited ?? false }
}


interface Harness { // oe-exempt:20261015:framework:画布域类型契约（数据形状/端口/测试 harness，非抽象接口单实现）
  dataDir: string
  canvasService: CanvasService
  handler: CanvasMessageHandler
  sentResponses: SentResponse[]
  broadcast: ReturnType<typeof vi.fn>
  reply: ReturnType<typeof vi.fn>
  sendError: ReturnType<typeof vi.fn>
  getRpcClient: ReturnType<typeof vi.fn>
  clients: Map<string, ReturnType<typeof makeFakeClient>>
  /** marker 全链：extension_ui_request JSONL 行 → 真实 translate → 真实 interpret → handler.handle 完成 */
  dispatch(rawLine: string): Promise<void>
}


/**
 * 组装被测链。接线与组合根一致（interpreter.onCanvasRequest → handler.handle
 * fire-and-forget；server.ts 的 sendExtensionUiResponse sessionId 直发语义），只把
 * pi 子进程 IO 与 ISessionService 换成收集数组与 fake。
 */
function makeHarness(agentSessionId = 'sid-agent'): Harness {
  const dataDir = mkdtempSync(join(tmpdir(), 'canvas-transport-'))
  // 广播接线与 server.ts 装配一致（service.onUpdated → handler.broadcastUpdated）；闭包晚绑定
  //（service 先构造，handler 构造后即接线完成，mutate 只发生在测试体内）。
  let broadcastUpdated: CanvasServiceDeps['onUpdated'] = undefined
  const canvasService = new CanvasService({ dataDir, onUpdated: (u) => broadcastUpdated?.(u) })
  const sentResponses: SentResponse[] = []
  const broadcast = vi.fn()
  const reply = vi.fn()
  const sendError = vi.fn()
  const clients = new Map<string, ReturnType<typeof makeFakeClient>>()
  const getRpcClient = vi.fn((sid: string) => clients.get(sid))
  const sessionService = { getRpcClient } as unknown as ISessionService
  const handler = new CanvasMessageHandler({
    send: () => {},
    reply: reply as unknown as CanvasHandlerContext['reply'],
    sendError: sendError as unknown as CanvasHandlerContext['sendError'],
    sessionService,
    canvasService,
    sendExtensionUiResponse: (sessionId, requestId, response, method) => {
      sentResponses.push({ sessionId, requestId, value: String(response), method })
      return true
    },
    broadcast: broadcast as unknown as CanvasHandlerContext['broadcast'],
    nextPushId: () => 'push_test_1',
  })
  broadcastUpdated = (u) => handler.broadcastUpdated(u)
  let handling: Promise<void> = Promise.resolve()
  const interpreter = new EventInterpreter(agentSessionId, {
    send: () => {},
    onCanvasRequest: (requestId, sessionId, action, params) => {
      // fire-and-forget 委托（与 server.handleCanvasRequest 一致）；promise 暴露给测试 await
      handling = handler.handle(requestId, sessionId, action, params)
    },
  })
  return {
    dataDir,
    canvasService,
    handler,
    sentResponses,
    broadcast,
    reply,
    sendError,
    getRpcClient,
    clients,
    async dispatch(rawLine: string): Promise<void> {
      interpreter.interpret(translate(JSON.parse(rawLine) as PiEvent, agentSessionId))
      await handling
    },
  }
}


/** 构造 canvas marker 的 extension_ui_request JSONL 行（pi-canvas callCanvas 序列化形态）。 */
function canvasRequestLine(requestId: string, action: string, params: Record<string, unknown>): string {
  return JSON.stringify({
    type: 'extension_ui_request',
    id: requestId,
    method: 'select',
    title: CANVAS_MARKER,
    options: [JSON.stringify({ action, params })],
  })
}


/** 读取指定 requestId 的唯一应答并解析（多于一条即 fail）。 */
function readSingleResponse<T>(sent: SentResponse[], requestId: string, sessionId = 'sid-agent'): T {
  const found = sent.filter((r) => r.requestId === requestId && r.sessionId === sessionId)
  expect(found, `expected exactly 1 response for ${requestId}, got: ${JSON.stringify(sent)}`).toHaveLength(1)
  return JSON.parse(found[0].value) as T
}


/** WS canvas.* 请求消息构造。 */
function canvasWsMsg<T extends ClientMessage['type']>(type: T, payload: unknown): Extract<ClientMessage, { type: T }> {
  return { type, id: 'rpc-1', payload } as unknown as Extract<ClientMessage, { type: T }>
}


/** marker 通道固定发起会话（makeHarness 的 agentSessionId；服务调用归属参数同值）。 */
const CANVAS_SID = 'sid-agent'


const ws = {} as WsType


/** 收尾：画布目录自建自删 + service 摘除模块级登记。 */
const activeDirs: string[] = []

function trackDir(dir: string): void {
  activeDirs.push(dir)
}


/** 经 marker 通道 create 一个画布（默认绑定到 sid-agent），返回 canvasId。 */
async function createBoundCanvas(h: Harness, requestId = 'req-create-setup'): Promise<string> {
  await h.dispatch(canvasRequestLine(requestId, 'create', {
    statement: '多引擎支持怎么落地',
    criterias: ['方向 MECE', '每节点可证伪'],
    scopeExclusions: ['不做自底向上'],
  }))
  const replyBody = readSingleResponse<Extract<CanvasMutateReply, { ok: true }> & { canvasId: string }>(h.sentResponses, requestId)
  expect(replyBody.ok).toBe(true)
  return replyBody.canvasId
}

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('canvas-message-handler', () => {
afterEach(() => {
  for (const dir of activeDirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})
// ── ① marker 往返翻译（含畸形 payload 结构化错误应答）──────────────

describe('marker 往返翻译（CANVAS_MARKER select 通道）', () => {
  it('create 全链：marker request → 真实 handler 创建画布 + owner 即回推对象（归属即路径）+ 应答回 select 通道', async () => {
    const h = makeHarness()
    trackDir(h.dataDir)

    await h.dispatch(canvasRequestLine('req-1', 'create', {
      statement: '多引擎支持怎么落地',
      criterias: ['方向 MECE'],
      scopeExclusions: [],
    }))

    // 应答回 marker 通道（select value），成功腿两态信封 + canvasId
    const body = readSingleResponse<Extract<CanvasMutateReply, { ok: true }> & { canvasId: string }>(h.sentResponses, 'req-1')
    expect(h.sentResponses[0].method).toBe('select')
    expect(body.ok).toBe(true)
    expect(body.evType).toBe('CanvasCreated')
    expect(body.canvasId).toMatch(/^cvs-/)
    // create 即建立回推通道（owner = 发起会话——归属即路径，无 enter 登记语义）
    expect(h.canvasService.getBoundSessions(body.canvasId)).toEqual(['sid-agent'])
  })

  it('enter 打开形态：读全量 CanvasState + owner 即回推对象（enter 只读不登记）', async () => {
    const h = makeHarness()
    trackDir(h.dataDir)
    const canvasId = await createBoundCanvas(h)

    await h.dispatch(canvasRequestLine('req-enter', 'enter', { canvasId }))
    const state = readSingleResponse<CanvasState>(h.sentResponses, 'req-enter')
    expect(state.canvasId).toBe(canvasId)
    expect(state.root.statement).toBe('多引擎支持怎么落地')
    // owner 即回推对象（enter 只读不登记——归属持久在落盘路径）
    expect(h.canvasService.getBoundSessions(canvasId)).toEqual(['sid-agent'])
  })

  it('translate 层：canvas-ui kind 强类型透传，不发前端广播帧（内部通道不降级对话框）', () => {
    const line = canvasRequestLine('req-2', 'read', { canvasId: 'cvs-x' })
    const events = translate(JSON.parse(line) as PiEvent, 'sid-agent')
    const canvasEvent = events.find((e) => e.kind === 'canvas-ui')
    expect(canvasEvent).toBeDefined()
    // 强类型 action/params 透传（session-manager-ui 同款）
    if (canvasEvent?.kind !== 'canvas-ui') return
    expect(canvasEvent.action).toBe('read')
    expect(canvasEvent.params).toEqual({ canvasId: 'cvs-x' })
    // 不产前端帧：marker 请求由 handler 消化，extension.dialog 广播会把 marker title 渲染成对话框（session-manager 修复同款回归锁）
    expect(events.some((e) => e.kind === 'message')).toBe(false)
    expect(events.some((e) => e.kind === 'extension-ui')).toBe(false)
  })

  it('畸形 payload：非法 JSON → __malformed__ → 结构化错误应答（不降级普通对话框、不走 error envelope）', async () => {
    const h = makeHarness()
    trackDir(h.dataDir)
    const malformedLine = JSON.stringify({
      type: 'extension_ui_request', id: 'req-bad', method: 'select', title: CANVAS_MARKER, options: ['not json'],
    })

    await h.dispatch(malformedLine)

    const body = readSingleResponse<Extract<CanvasMutateReply, { ok: false }>>(h.sentResponses, 'req-bad')
    expect(body.ok).toBe(false)
    expect(body.error.code).toBe('invalid_params')
    expect(body.error.recover).not.toBe('')
    // 不降级：翻译层无前端帧（translate 内折叠，本应答链路不产生 message kind）
    const events = translate(JSON.parse(malformedLine) as PiEvent, 'sid-agent')
    expect(events.some((e) => e.kind === 'message')).toBe(false)
  })

  it('畸形 payload：action 词表外 → 结构化错误应答（unknown 领域动作不进 service）', async () => {
    const h = makeHarness()
    trackDir(h.dataDir)

    await h.dispatch(canvasRequestLine('req-bad-action', 'self-destruct', { canvasId: 'cvs-x' }))

    const body = readSingleResponse<Extract<CanvasMutateReply, { ok: false }>>(h.sentResponses, 'req-bad-action')
    expect(body.ok).toBe(false)
    expect(body.error.code).toBe('invalid_params')
    // service 未被触达（无画布被创建/查询副作用）：翻译层折叠，未到 dispatch
    expect(h.canvasService.listCanvases(CANVAS_SID).canvases).toHaveLength(0)
  })

  it('marker 通道表外动作（agent 权限外）：decide-direction → actor_not_allowed 结构化拒绝', async () => {
    const h = makeHarness()
    trackDir(h.dataDir)
    const canvasId = await createBoundCanvas(h)

    // decide-direction 仅 user（矩阵）——marker 通道恒 agent，表外组合 fail-fast
    await h.dispatch(canvasRequestLine('req-forbidden', 'decide-direction', {
      canvasId, direction: 'top-down', reason: 'agent 越权拍板',
    }))
    const body = readSingleResponse<Extract<CanvasMutateReply, { ok: false }>>(h.sentResponses, 'req-forbidden')
    expect(body.ok).toBe(false)
    expect(body.error.code).toBe('actor_not_allowed')
    expect(body.error.recover).toContain('权限矩阵')
  })
})
// ── ② 回推防回环（actor 维度）＋ 回推派发 ─────────────────────────

describe('回推派发（actor=user 成功腿；防回环 actor 维度）', () => {
  it('WS mutate actor=user → 绑定 session 的现成 client 收到「画布事件通知」回推', async () => {
    const h = makeHarness()
    trackDir(h.dataDir)
    const canvasId = await createBoundCanvas(h)
    const client = makeFakeClient()
    h.clients.set('sid-agent', client)
    const state = h.canvasService.readState(canvasId, CANVAS_SID)

    const msg = canvasWsMsg('canvas.mutate', {
      actor: 'user', sessionId: 'sid-agent', action: 'patch',
      params: { canvasId, nodeId: state.root.nodeId, content: '多引擎支持怎么落地（用户改写）', reason: '用户澄清陈述' },
    })
    await h.handler.handleCanvasMessage(msg, ws)

    // mutate reply 两态信封成功腿
    expect(h.reply).toHaveBeenCalledWith(ws, 'rpc-1', 'canvas.mutate', expect.objectContaining({ ok: true }))
    // 回推：绑定 session 的 prompt 收到通知文本（模板锁定：领域摘要 + 「画布事件通知」标注 +
    // canvas_read 响应协议指引 + 画布 id——A3 验收「通知与用户输入可区分」的锚点）
    expect(client.prompt).toHaveBeenCalledTimes(1)
    const text = client.prompt.mock.calls[0][0] as string
    expect(text).toBe(canvasNotifyText(
      '节点「多引擎支持怎么落地（用户改写）」已更新（内容）：用户澄清陈述',
      canvasId,
    ))
    expect(text).toContain('画布事件通知')
    expect(text).toContain('canvas_read')
    expect(text).toContain(canvasId)
    // streamingBehavior='followUp' 显式排队（pi 1.0.0 契约：占线且缺省直接 throw——
    // D3-A3 v6 实证连续裁决高频路径回推静默丢失；followUp = 完成当前响应后依次消化）
    expect(client.prompt.mock.calls[0][2]).toBe('followUp')
  })

  it('防回环：marker 通道（agent actor）mutate 成功 → prompt 零调用', async () => {
    const h = makeHarness()
    trackDir(h.dataDir)
    const canvasId = await createBoundCanvas(h)
    const client = makeFakeClient()
    h.clients.set('sid-agent', client)
    const state = h.canvasService.readState(canvasId, CANVAS_SID)

    // agent 自己 grow（绑定在册、mutate 成功）——不回推（构造性：marker 通道恒 agent）
    await h.dispatch(canvasRequestLine('req-grow', 'grow', {
      canvasId,
      batch: [{ id: 'n-1', type: 'question', content: 'q1 引擎边界怎么拆', attachTo: state.root.nodeId, edge: 'decompose' }],
      reason: '按 MECE 分解',
    }))

    expect(client.prompt).not.toHaveBeenCalled()
  })

  it('防回环：review-append（review actor）成功写回 → prompt 零调用', async () => {
    const h = makeHarness()
    trackDir(h.dataDir)
    const canvasId = await createBoundCanvas(h)
    const client = makeFakeClient()
    h.clients.set('sid-agent', client)
    const state = h.canvasService.readState(canvasId, CANVAS_SID)

    // reviewer 报告写回（actor=review，唯一合法格）——成功腿也不回推；契约每条 entry 自带 round
    await h.dispatch(canvasRequestLine('req-append', 'review-append', {
      canvasId,
      round: 1,
      entries: [{ id: 'rev-1', round: 1, dimension: 'completeness', severity: 'must-fix', targetId: state.root.nodeId, note: '判据缺少量化口径' }],
    }))
    const body = readSingleResponse<Extract<CanvasMutateReply, { ok: true }>>(h.sentResponses, 'req-append')
    expect(body.ok).toBe(true)
    expect(client.prompt).not.toHaveBeenCalled()
  })

  it('回推存活过滤：绑定 session 的 pi 已退出 → prompt 零调用（不经 ensureActive 拉活）', async () => {
    const h = makeHarness()
    trackDir(h.dataDir)
    const canvasId = await createBoundCanvas(h)
    const deadClient = makeFakeClient({ exited: true })
    h.clients.set('sid-agent', deadClient)
    const state = h.canvasService.readState(canvasId, CANVAS_SID)

    const msg = canvasWsMsg('canvas.mutate', {
      actor: 'user', sessionId: 'sid-agent', action: 'patch',
      params: { canvasId, nodeId: state.root.nodeId, content: '改', reason: '用户改写' },
    })
    await h.handler.handleCanvasMessage(msg, ws)

    expect(h.reply).toHaveBeenCalledWith(ws, 'rpc-1', 'canvas.mutate', expect.objectContaining({ ok: true }))
    expect(deadClient.prompt).not.toHaveBeenCalled()
  })

  it('回推通道（owner 语义）：GUI create 带 sessionId → owner 即回推对象，patch 成功腿回推 owner', async () => {
    const h = makeHarness()
    trackDir(h.dataDir)
    // GUI 托盘新建走 WS 通道：create 落 owner（payload.sessionId），回推通道随创建建立
    const msgCreate = canvasWsMsg('canvas.mutate', {
      actor: 'user', sessionId: 'sid-agent', action: 'create',
      params: { statement: 'S', criterias: ['C1'], scopeExclusions: [] },
    })
    await h.handler.handleCanvasMessage(msgCreate, ws)
    const canvasId = (h.reply.mock.calls[0][3] as Extract<CanvasMutateReply, { ok: true }> & { canvasId: string }).canvasId
    const state = h.canvasService.readState(canvasId, CANVAS_SID)
    const client = makeFakeClient()
    h.clients.set('sid-agent', client)

    const msgPatch = canvasWsMsg('canvas.mutate', {
      actor: 'user', sessionId: 'sid-agent', action: 'patch',
      params: { canvasId, nodeId: state.root.nodeId, content: '改', reason: '用户改写' },
    })
    await h.handler.handleCanvasMessage(msgPatch, ws)

    // owner 持久在落盘路径（D4）：回推对象 = 归属会话本身
    expect(h.canvasService.getBoundSessions(canvasId)).toEqual(['sid-agent'])
    expect(client.prompt).toHaveBeenCalledTimes(1)
    expect(h.reply).toHaveBeenCalledWith(ws, 'rpc-1', 'canvas.mutate', expect.objectContaining({ ok: true }))
  })

  it('归属校验拒绝：B 会话 WS mutate A 的画布 → forbidden 失败腿（D4 隔离）', async () => {
    const h = makeHarness()
    trackDir(h.dataDir)
    const canvasId = await createBoundCanvas(h)
    const state = h.canvasService.readState(canvasId, CANVAS_SID)

    const msg = canvasWsMsg('canvas.mutate', {
      actor: 'user', sessionId: 'sid-other', action: 'patch',
      params: { canvasId, nodeId: state.root.nodeId, content: '越会话改写', reason: 'r' },
    })
    await h.handler.handleCanvasMessage(msg, ws)
    const failReply = h.reply.mock.calls[0][3] as Extract<CanvasMutateReply, { ok: false }>
    expect(failReply.ok).toBe(false)
    expect(failReply.error.code).toBe('forbidden')
    expect(failReply.error.recover).toContain('归属会话')
  })

  it('payload 缺 sessionId → invalid_params 结构化拒绝（破坏性协议：schema 层拒绝缺失）', async () => {
    const h = makeHarness()
    trackDir(h.dataDir)
    const msg = canvasWsMsg('canvas.mutate', {
      actor: 'user', action: 'create',
      params: { statement: 'S', criterias: ['C1'], scopeExclusions: [] },
    })
    await h.handler.handleCanvasMessage(msg, ws)
    const failReply = h.reply.mock.calls[0][3] as Extract<CanvasMutateReply, { ok: false }>
    expect(failReply.ok).toBe(false)
    expect(failReply.error.code).toBe('invalid_params')
    expect(failReply.error.message).toContain('sessionId')
    // 未触服务（零画布落盘）
    expect(h.canvasService.listCanvases('sid-agent').canvases).toHaveLength(0)
  })

  it('canvas.list 按 sessionId 过滤：A 的画布不出现在 B 的清单（D4 裁决 3）', async () => {
    const h = makeHarness()
    trackDir(h.dataDir)
    const canvasId = await createBoundCanvas(h)

    await h.handler.handleCanvasMessage(canvasWsMsg('canvas.list', { sessionId: 'sid-agent' }), ws)
    expect(h.reply).toHaveBeenCalledWith(ws, 'rpc-1', 'canvas.list', {
      canvases: [expect.objectContaining({ canvasId, ownerSessionId: 'sid-agent' })],
    })

    h.reply.mockClear()
    await h.handler.handleCanvasMessage(canvasWsMsg('canvas.list', { sessionId: 'sid-other' }), ws)
    expect(h.reply).toHaveBeenCalledWith(ws, 'rpc-1', 'canvas.list', { canvases: [] })
  })
})
// ── ③ 广播 payload 形状（canvas.updated 含 evType + 归属 sessionId）──

describe('广播 payload 形状（canvas.updated 全局通道，payload 带归属 sessionId）', () => {
  it('marker create 成功 → broker 全局广播帧：payload 五键（canvasId/sessionId/evType/eventId/summary），sessionId = 归属会话', async () => {
    const h = makeHarness()
    trackDir(h.dataDir)

    await h.dispatch(canvasRequestLine('req-1', 'create', {
      statement: 'S', criterias: ['C1'], scopeExclusions: [],
    }))

    expect(h.broadcast).toHaveBeenCalledTimes(1)
    const frame = h.broadcast.mock.calls[0][0] as { type: string; id: string; payload: Record<string, unknown> }
    expect(frame.type).toBe('canvas.updated')
    expect(frame.id).toBe('push_test_1')
    expect(frame.payload).toEqual({
      canvasId: expect.any(String),
      sessionId: 'sid-agent',
      evType: 'CanvasCreated',
      eventId: expect.any(String),
      summary: expect.any(String),
    })
  })

  it('每次 mutate 成功一条广播：后续 grow 的 evType = NodeCreated（evType 随事件类型分流）', async () => {
    const h = makeHarness()
    trackDir(h.dataDir)
    const canvasId = await createBoundCanvas(h)
    const state = h.canvasService.readState(canvasId, CANVAS_SID)
    h.broadcast.mockClear()

    await h.dispatch(canvasRequestLine('req-grow', 'grow', {
      canvasId,
      batch: [{ id: 'n-1', type: 'question', content: 'q1', attachTo: state.root.nodeId, edge: 'decompose' }],
      reason: '分解',
    }))

    expect(h.broadcast).toHaveBeenCalledTimes(1)
    const frame = h.broadcast.mock.calls[0][0] as { payload: { evType: string; canvasId: string } }
    expect(frame.payload.evType).toBe('NodeCreated')
    expect(frame.payload.canvasId).toBe(canvasId)
  })
})
// ── WS RPC 面（canvas.list / canvas.get / mutate 失败腿）─────────

describe('canvas.* RPC 面', () => {
  it('canvas.list → CanvasListReply；canvas.get → CanvasState（含 activeBindings 绑定徽标派生）；get 未知画布 → canvas_not_found error envelope（hint 恢复动作）', async () => {
    const h = makeHarness()
    trackDir(h.dataDir)
    const canvasId = await createBoundCanvas(h)

    await h.handler.handleCanvasMessage(canvasWsMsg('canvas.list', { sessionId: 'sid-agent' }), ws)
    expect(h.reply).toHaveBeenCalledWith(ws, 'rpc-1', 'canvas.list', {
      canvases: [expect.objectContaining({ canvasId, converged: false })],
    })

    h.reply.mockClear()
    await h.handler.handleCanvasMessage(canvasWsMsg('canvas.get', { canvasId, sessionId: 'sid-agent' }), ws)
    const state = h.reply.mock.calls[0][3] as CanvasState
    expect(state.canvasId).toBe(canvasId)
    expect(state.root.statement).toBe('多引擎支持怎么落地')
    // 绑定在册（sid-agent）但 client 不存在 → 活跃交集 0（徽标「当前无 agent 在响应」
    // 的数据源——绑定记录 ∩ 存活 session，设计 §3.1(3)）
    expect(state.activeBindings).toBe(0)
    // 收敛阻断清单（导出面板门禁区②格逐项呈现数据源，CanvasState.convergenceBlockers
    // 契约注释）：新画布根悬空 + 无执行叶子 → 两类阻断在列
    expect(state.convergenceBlockers).toEqual(
      expect.arrayContaining([expect.stringContaining('就绪递归未成立'), expect.stringContaining('没有执行叶子')]),
    )
    // 查询侧派生只落在 WS get 附加层：domain 产物（service readState）不含该字段
    // ——落盘与 marker 工具结果均不携带（契约注释「optional = marker 通道不携带」）
    expect('convergenceBlockers' in h.canvasService.readState(canvasId, CANVAS_SID)).toBe(false)

    h.reply.mockClear()
    h.sendError.mockClear()
    await h.handler.handleCanvasMessage(canvasWsMsg('canvas.get', { canvasId: 'cvs-missing', sessionId: 'sid-agent' }), ws)
    expect(h.reply).not.toHaveBeenCalled()
    expect(h.sendError).toHaveBeenCalledWith(ws, 'canvas_not_found', expect.any(String), 'rpc-1', expect.objectContaining({ hint: expect.stringContaining('canvas_list') }))
  })

  it('canvas.get activeBindings 派生：owner 存活计 1 / exited 不计 / session 真删除后画布不可达', async () => {
    const h = makeHarness()
    trackDir(h.dataDir)
    const canvasId = await createBoundCanvas(h)

    // 存活 client 在册 → 活跃交集 1（owner 即回推对象）
    h.clients.set('sid-agent', makeFakeClient())
    h.reply.mockClear()
    await h.handler.handleCanvasMessage(canvasWsMsg('canvas.get', { canvasId, sessionId: 'sid-agent' }), ws)
    expect((h.reply.mock.calls[0][3] as CanvasState).activeBindings).toBe(1)

    // pi 已退出（exited）→ owner 在册不等于活跃：排除（生死二态，无宽限窗）
    h.clients.set('sid-agent', makeFakeClient({ exited: true }))
    h.reply.mockClear()
    await h.handler.handleCanvasMessage(canvasWsMsg('canvas.get', { canvasId, sessionId: 'sid-agent' }), ws)
    expect((h.reply.mock.calls[0][3] as CanvasState).activeBindings).toBe(0)

    // session 真删除 → 内存镜像摘除（磁盘树随 ext-sessions 整树回收归 u-deletion）：
    // 画布对该会话不可达（canvas_not_found error envelope）
    h.canvasService.unbindSession('sid-agent')
    h.sendError.mockClear()
    await h.handler.handleCanvasMessage(canvasWsMsg('canvas.get', { canvasId, sessionId: 'sid-agent' }), ws)
    expect(h.sendError).toHaveBeenCalledWith(ws, 'canvas_not_found', expect.any(String), 'rpc-1', expect.objectContaining({ hint: expect.any(String) }))
  })

  it('canvas.mutate 领域拒绝 → reply 失败腿结构化错误（selection_conflict：一问双选定）', async () => {
    const h = makeHarness()
    trackDir(h.dataDir)
    const canvasId = await createBoundCanvas(h)
    const state = h.canvasService.readState(canvasId, CANVAS_SID)
    // 两张候选方案（同属根问题）
    await h.dispatch(canvasRequestLine('req-grow', 'grow', {
      canvasId,
      batch: [
        { id: 'opt-a', type: 'option', content: '方案 A', attachTo: state.root.nodeId, edge: 'resolve' },
        { id: 'opt-b', type: 'option', content: '方案 B', attachTo: state.root.nodeId, edge: 'resolve' },
      ],
      reason: '候选并存',
    }))

    const msg = canvasWsMsg('canvas.mutate', {
      actor: 'user', sessionId: 'sid-agent', action: 'select',
      params: { canvasId, questionId: state.root.nodeId, optionId: 'opt-a', reason: '先选 A' },
    })
    await h.handler.handleCanvasMessage(msg, ws)
    expect(h.reply).toHaveBeenCalledWith(ws, 'rpc-1', 'canvas.mutate', expect.objectContaining({ ok: true }))

    h.reply.mockClear()
    const msgAgain = canvasWsMsg('canvas.mutate', {
      actor: 'user', sessionId: 'sid-agent', action: 'select',
      params: { canvasId, questionId: state.root.nodeId, optionId: 'opt-b', reason: '未走 replace 迁移直接换选' },
    })
    await h.handler.handleCanvasMessage(msgAgain, ws)
    const failReply = h.reply.mock.calls[0][3] as Extract<CanvasMutateReply, { ok: false }>
    expect(failReply.ok).toBe(false)
    expect(failReply.error.code).toBe('selection_conflict')
    expect(failReply.error.recover).toContain('replace')
  })
})
});

// ======================================================================
// ← src/transport/config-preferences-message-handler.test.ts
// ======================================================================

const WS = {} as never


function miscMockCtx() {
  const replies: ServerMessage[] = []
  const configService = {
    // ④b 用例：非偏好组消息经主 switch 命中未迁移的既有 case（getAutoRenameEnabled）所需 stub
    getAutoRenameEnabled: vi.fn(() => false),
    // 偏好组转发所需 stub（worktree 目录 / setup 脚本 / 裸仓脚本 / 默认基分支）
    // 写 stub 返回 {ok:true}（M4/RT-7#1：setter 返回 {ok, code, error}，失败走 sendError）
    getWorktreeRootDir: vi.fn(() => '/wt'),
    setWorktreeRootDir: vi.fn().mockReturnValue({ ok: true }),
    getSetupScript: vi.fn(() => 'custom-hooks/setup-worktree.sh'),
    setSetupScript: vi.fn().mockReturnValue({ ok: true }),
    getBareSetupScript: vi.fn(() => 'custom-hooks/bare-setup.sh'),
    setBareSetupScript: vi.fn().mockReturnValue({ ok: true }),
    getDefaultBaseBranch: vi.fn(() => 'main'),
    setDefaultBaseBranch: vi.fn().mockReturnValue({ ok: true }),
    // u-locale-channel：config.setUiLocale 写盘经 configService.getConfigDir() 推导（用例内覆盖为 tmp 目录）
    getConfigDir: vi.fn(() => '/nonexistent-ui-prefs'),
  }
  const ctx = {
    send: vi.fn(),
    sendError: vi.fn(),
    reply: vi.fn((_ws: unknown, id: string | undefined, type: string, payload: unknown) => {
      replies.push({ type, id, payload } as unknown as ServerMessage)
    }),
    configService,
    sessionService: {},
    modelService: {},
    authService: {},
    skillRegistry: {},
    projectRoot: '/test',
    nextPushId: vi.fn(() => 'push_1'),
    broadcast: vi.fn(),
    broadcastProviderList: vi.fn(),
    broadcastSkillList: vi.fn(),
    broadcastSkillCacheInvalidated: vi.fn(),
    broadcastAgentList: vi.fn(),
    broadcastSkillDirs: vi.fn(),
    broadcastAgentDirs: vi.fn(),
    broadcastExtensionDirs: vi.fn(),
    // D-21 端口化：ctx connectionTester 构造必需——本文件用例不走 mode=test，vi.fn 替身即可
    connectionTester: { supports: vi.fn(), test: vi.fn() },
  }
  return { ctx: ctx as unknown as SettingsHandlerContext, replies, configService }
}

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('config-preferences-message-handler', () => {
describe('ConfigPreferencesMessageHandler · 偏好组转发参数化（S15：12 条转发 case 零断言补测）', () => {
  it.each([
    {
      name: '⑤ config.getWorktreeRootDir 读取转发',
      msg: { type: 'config.getWorktreeRootDir', payload: {} },
      replyType: 'config.worktreeRootDir',
      payload: { dir: '/wt' },
      setter: undefined,
    },
    {
      name: '⑥ config.setWorktreeRootDir 写转发（原值透传 + 生效值 reply）',
      msg: { type: 'config.setWorktreeRootDir', payload: { dir: '/new-wt' } },
      replyType: 'config.worktreeRootDir',
      payload: { dir: '/wt' },
      setter: { fn: 'setWorktreeRootDir', arg: '/new-wt' },
    },
    {
      name: '⑦ config.getDefaultBaseBranch 读取转发',
      msg: { type: 'config.getDefaultBaseBranch', payload: {} },
      replyType: 'config.defaultBaseBranch',
      payload: { baseBranch: 'main' },
      setter: undefined,
    },
    {
      name: '⑧ config.setDefaultBaseBranch 写转发（原值透传 + 生效值 reply）',
      msg: { type: 'config.setDefaultBaseBranch', payload: { baseBranch: 'develop' } },
      replyType: 'config.defaultBaseBranch',
      payload: { baseBranch: 'main' },
      setter: { fn: 'setDefaultBaseBranch', arg: 'develop' },
    },
    {
      name: '⑨ config.setSetupScript 写转发（原值透传 + 生效值 reply）',
      msg: { type: 'config.setSetupScript', payload: { script: 'hooks/init.sh' } },
      replyType: 'config.setupScript',
      payload: { script: 'custom-hooks/setup-worktree.sh' },
      setter: { fn: 'setSetupScript', arg: 'hooks/init.sh' },
    },
    {
      name: '⑩ config.getSetupScript 读取转发',
      msg: { type: 'config.getSetupScript', payload: {} },
      replyType: 'config.setupScript',
      payload: { script: 'custom-hooks/setup-worktree.sh' },
      setter: undefined,
    },
    {
      name: '⑪ config.setBareSetupScript 写转发（原值透传 + 生效值 reply）',
      msg: { type: 'config.setBareSetupScript', payload: { script: 'hooks/bare.sh' } },
      replyType: 'config.bareSetupScript',
      payload: { script: 'custom-hooks/bare-setup.sh' },
      setter: { fn: 'setBareSetupScript', arg: 'hooks/bare.sh' },
    },
    {
      name: '⑫ config.getBareSetupScript 读取转发',
      msg: { type: 'config.getBareSetupScript', payload: {} },
      replyType: 'config.bareSetupScript',
      payload: { script: 'custom-hooks/bare-setup.sh' },
      setter: undefined,
    },
  ])('$name', async ({ msg, replyType, payload, setter }) => {
    const { ctx, replies, configService } = miscMockCtx()
    const handler = new ConfigPreferencesMessageHandler(ctx)
    const handled = await handler.handle({ ...msg, id: 's1' } as unknown as ClientMessage, WS)
    expect(handled).toBe(true)
    expect(ctx.sendError).not.toHaveBeenCalled()
    expect(replies).toHaveLength(1)
    expect(replies[0]).toMatchObject({ type: replyType, id: 's1' })
    expect(replies[0].payload).toEqual(payload)
    if (setter) {
      // it.each 表格字面量推宽 fn 为 string；收窄回 mock 对象键集合（TS7053，无 any 断言）
      expect(configService[setter.fn as keyof typeof configService]).toHaveBeenCalledWith(setter.arg)
    }
  })
})
describe('ConfigPreferencesMessageHandler · config.setUiLocale（u-locale-channel）', () => {
  let root: string

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'ui-locale-handler-'))
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  it('写盘成功：回 ack 型 config.uiLocaleSet（空 payload）+ 文件落 zh-CN', async () => {
    const { ctx, replies, configService } = miscMockCtx()
    configService.getConfigDir.mockReturnValue(root)
    const handler = new ConfigPreferencesMessageHandler(ctx)
    const handled = await handler.handle(
      { type: 'config.setUiLocale', payload: { locale: 'zh-CN' }, id: 'loc1' } as unknown as ClientMessage,
      WS,
    )
    expect(handled).toBe(true)
    expect(ctx.sendError).not.toHaveBeenCalled()
    expect(replies).toHaveLength(1)
    expect(replies[0]).toMatchObject({ type: 'config.uiLocaleSet', id: 'loc1', payload: {} })
    expect(readUiPreferences(root)).toBe('zh-CN')
  })

  it('同值重复推送：短路不重写（updatedAt 保持）且仍回 ack', async () => {
    const { ctx, replies, configService } = miscMockCtx()
    configService.getConfigDir.mockReturnValue(root)
    const handler = new ConfigPreferencesMessageHandler(ctx)
    const msg = { type: 'config.setUiLocale', payload: { locale: 'en-US' }, id: 'loc2' } as unknown as ClientMessage
    await handler.handle(msg, WS)
    const first = readUiPreferences(root)
    await handler.handle({ ...msg, id: 'loc3' } as unknown as ClientMessage, WS)
    expect(replies).toHaveLength(2)
    expect(replies.every((r) => r.type === 'config.uiLocaleSet')).toBe(true)
    expect(readUiPreferences(root)).toBe(first)
  })

  it('写盘失败：错误信封（不 reply ack 假成功）', async () => {
    const { ctx, replies, configService } = miscMockCtx()
    // configDir 指向一个已存在的文件 → mkdir/写盘失败
    const notADir = join(root, 'not-a-dir')
    writeFileSync(notADir, 'x', 'utf-8')
    configService.getConfigDir.mockReturnValue(notADir)
    const handler = new ConfigPreferencesMessageHandler(ctx)
    const handled = await handler.handle(
      { type: 'config.setUiLocale', payload: { locale: 'zh-CN' }, id: 'loc4' } as unknown as ClientMessage,
      WS,
    )
    expect(handled).toBe(true)
    expect(replies).toHaveLength(0)
    expect(ctx.sendError).toHaveBeenCalledWith(WS, 'ui_preferences_io_error', expect.any(String), 'loc4')
  })
})
describe('ConfigPreferencesMessageHandler · 兜底与不串扰', () => {
  it('④ 子 handler 对未知 type 返回 false 且零 reply/零 ConfigService 调用', async () => {
    const { ctx, replies, configService } = miscMockCtx()
    const handler = new ConfigPreferencesMessageHandler(ctx)
    const handled = await handler.handle(
      { type: 'config.setRetryConfig', payload: {}, id: 'm5' } as unknown as ClientMessage,
      WS,
    )
    expect(handled).toBe(false)
    expect(replies).toHaveLength(0)
    expect(ctx.sendError).not.toHaveBeenCalled()
    expect(configService.getAutoRenameEnabled).not.toHaveBeenCalled()
  })

  it('④b 非偏好组消息经主入口仍由既有 case 消化（偏好组前置委托不吞消息）', async () => {
    const { ctx, replies } = miscMockCtx()
    const handler = new SettingsMessageHandler(ctx)
    // config.getAutoRenameEnabled 仍在主 switch（未迁移），子 handler 返回 false 后主 switch 命中
    const handled = await handler.handleSettingsMessage(
      { type: 'config.getAutoRenameEnabled', payload: {}, id: 'm6' } as unknown as ClientMessage,
      WS,
    )
    expect(handled).toBe(true)
    expect(replies[0]).toMatchObject({ type: 'config.autoRenameEnabled', id: 'm6' })
  })

  it('④c 未知 type 经主入口走 default 兜底 false（unknown_type 由 server 层处理）', async () => {
    const { ctx, replies } = miscMockCtx()
    const handler = new SettingsMessageHandler(ctx)
    const handled = await handler.handleSettingsMessage(
      { type: 'config.nonExistent', payload: {}, id: 'm7' } as unknown as ClientMessage,
      WS,
    )
    expect(handled).toBe(false)
    expect(replies).toHaveLength(0)
  })
})
});

// ======================================================================
// ← src/transport/model-message-handler.test.ts
// ======================================================================

function makeCtx(resolved: Promise<ResolvedProviderCredential | undefined>) {
  const discoverFromApi = vi.fn(async () => [{ id: 'm-1', name: 'M1' }])
  const testConnections = vi.fn(async () => ({ success: true, results: [] }))
  const resolver: IProviderCredentialResolver = {
    hasProviderCredential: () => false,
    listCredentialBackedProviderIds: () => new Set<string>(),
    resolveProviderCredential: () => resolved,
    resolveProviderApiKeyRaw: async () => undefined,
    resolveProviderBaseUrl: () => undefined,
  }
  const ctx = {
    reply: vi.fn(),
    sendError: vi.fn(),
    modelService: { discoverModelsFromApi: discoverFromApi, testProviderConnections: testConnections },
    providerCredentialResolver: resolver,
    connectionTester: { supports: () => true, test: vi.fn(async () => ({ api: 'a', modelId: 'm', ok: true })) },
  }
  return { ctx: ctx as unknown as SettingsHandlerContext, discoverFromApi, testConnections, reply: ctx.reply }
}


const ws_m2 = {} as WsType


function discoverMsg(mode: 'discover' | 'test'): Extract<ClientMessage, { type: 'config.discoverModels' }> {
  return {
    type: 'config.discoverModels',
    id: 'req-1',
    payload: { baseUrl: 'https://api.example.com', providerId: 'p1', mode },
  } as Extract<ClientMessage, { type: 'config.discoverModels' }>
}


/** handler 的 handle 同步返回（promise 链在后台），flush 微任务后断言 reply。 */
const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('model-message-handler', () => {
describe('RT-7#4：unsupported 凭据形态在发请求前拦截（禁止下发 HTTP）', () => {
  it('discover 链：resolver 返回 { unsupported: "command" } → reply 失败中文文案，discoverModelsFromApi 零调用', async () => {
    const { ctx, discoverFromApi, reply } = makeCtx(Promise.resolve({ unsupported: 'command' }))
    const handler = new ModelMessageHandler(ctx)

    expect(handler.handle(discoverMsg('discover'), ws_m2)).toBe(true)
    await flush()

    expect(discoverFromApi).not.toHaveBeenCalled()
    expect(reply).toHaveBeenCalledWith(ws_m2, 'req-1', 'config.discoveredModels', {
      models: [],
      success: false,
      error: expect.stringContaining('command 形态'),
    })
  })

  it('discover 链：unresolved-env → 同拦，文案指向环境变量', async () => {
    const { ctx, discoverFromApi, reply } = makeCtx(Promise.resolve({ unsupported: 'unresolved-env' }))
    const handler = new ModelMessageHandler(ctx)

    expect(handler.handle(discoverMsg('discover'), ws_m2)).toBe(true)
    await flush()

    expect(discoverFromApi).not.toHaveBeenCalled()
    expect(reply).toHaveBeenCalledWith(ws_m2, 'req-1', 'config.discoveredModels', {
      models: [],
      success: false,
      error: expect.stringContaining('环境变量'),
    })
  })

  it('test 链：resolver 返回 unsupported → reply 顶层失败，testProviderConnections 零调用', async () => {
    const { ctx, testConnections, reply } = makeCtx(Promise.resolve({ unsupported: 'command' }))
    const handler = new ModelMessageHandler(ctx)

    expect(handler.handle(discoverMsg('test'), ws_m2)).toBe(true)
    await flush()

    expect(testConnections).not.toHaveBeenCalled()
    expect(reply).toHaveBeenCalledWith(ws_m2, 'req-1', 'config.discoveredModels', {
      models: [],
      success: false,
      error: expect.stringContaining('command 形态'),
      results: [],
    })
  })

  it('对照：resolver 返回明文 key → discover 正常发请求（拦截不误伤正常路径）', async () => {
    const { ctx, discoverFromApi, reply } = makeCtx(Promise.resolve({ key: 'sk-ok', source: 'auth.json', kind: 'api_key' }))
    const handler = new ModelMessageHandler(ctx)

    expect(handler.handle(discoverMsg('discover'), ws_m2)).toBe(true)
    await flush()

    expect(discoverFromApi).toHaveBeenCalledWith('https://api.example.com', 'sk-ok', undefined)
    expect(reply).toHaveBeenCalledWith(ws_m2, 'req-1', 'config.discoveredModels', {
      models: [{ id: 'm-1', name: 'M1' }],
      success: true,
    })
  })
})
});

// ======================================================================
// ← src/transport/oauth-message-handler-mirror.test.ts
// ======================================================================

const WS_m2 = {} as never


function miscMockCtx_m2(options: {
  providersMutatedSync?: () => Promise<void>
  loginStarted?: boolean
  logoutThrows?: boolean
} = {}) {
  const replies: Array<{ type: string; id?: string; payload: unknown }> = []
  const providersMutatedSync = options.providersMutatedSync ?? vi.fn(async () => {})
  const authService = {
    login: vi.fn((_providerId: string, onAuthenticated?: () => void) => {
      // 模拟流程终态：started 时异步回调（真实实装由 runFlow 在 auth.success 后调用）
      if (options.loginStarted !== false) onAuthenticated?.()
      return options.loginStarted === false
        ? { started: false, error: 'provider "x" 不支持 OAuth' }
        : { started: true }
    }),
    cancel: vi.fn(() => ({ cancelled: false })),
    hasOAuth: vi.fn(async () => false),
    logout: vi.fn(async () => {
      if (options.logoutThrows) throw new Error('EACCES')
    }),
  }
  const ctx = {
    send: vi.fn(),
    sendError: vi.fn(),
    reply: vi.fn((_ws: unknown, id: string | undefined, type: string, payload: unknown) => {
      replies.push({ type, id, payload })
    }),
    authService,
    providersMutatedSync,
  }
  return { ctx: ctx as unknown as SettingsHandlerContext, replies, authService, providersMutatedSync }
}


function miscMsg(type: string, payload: Record<string, unknown>): ClientMessage {
  return { type, id: 'm1', payload } as unknown as ClientMessage
}

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('oauth-message-handler-mirror', () => {
afterEach(() => {
  vi.restoreAllMocks()
})
describe('OauthMessageHandler · 凭据域变更触发 zcode provider 镜像（MF-2）', () => {
  it('config.oauthLogin 成功（flow 终态回调）→ providersMutatedSync 恰被调用一次', async () => {
    const { ctx, providersMutatedSync, replies } = miscMockCtx_m2()
    const handler = new OauthMessageHandler(ctx)

    const handled = await handler.handle(miscMsg('config.oauthLogin', { providerId: 'anthropic' }), WS_m2)

    expect(handled).toBe(true)
    expect(replies.some(r => r.type === 'config.oauthLoginReply')).toBe(true)
    expect(providersMutatedSync).toHaveBeenCalledTimes(1)
  })

  it('config.oauthLogin started:false（无 oauthConfig / 已有 flow）→ 回调不触发、无镜像调用', async () => {
    const { ctx, providersMutatedSync } = miscMockCtx_m2({ loginStarted: false })
    const handler = new OauthMessageHandler(ctx)

    await handler.handle(miscMsg('config.oauthLogin', { providerId: 'anthropic' }), WS_m2)

    expect(providersMutatedSync).not.toHaveBeenCalled()
  })

  it('config.oauthLogout 成功 → 凭据域变更触发一次镜像', async () => {
    const { ctx, providersMutatedSync, replies } = miscMockCtx_m2()
    const handler = new OauthMessageHandler(ctx)

    const handled = await handler.handle(miscMsg('config.oauthLogout', { providerId: 'anthropic' }), WS_m2)

    expect(handled).toBe(true)
    expect(replies.some(r => r.type === 'config.oauthLogoutReply' && (r.payload as { ok?: boolean }).ok === true)).toBe(true)
    expect(providersMutatedSync).toHaveBeenCalledTimes(1)
  })

  it('config.oauthLogout 失败（凭据可能仍在）→ 不触发镜像', async () => {
    const { ctx, providersMutatedSync } = miscMockCtx_m2({ logoutThrows: true })
    const handler = new OauthMessageHandler(ctx)

    await handler.handle(miscMsg('config.oauthLogout', { providerId: 'anthropic' }), WS_m2)

    expect(providersMutatedSync).not.toHaveBeenCalled()
  })

  it('ctx 未注入 providersMutatedSync（存量测试装配形态）→ 登录/退出照常应答、不炸', async () => {
    const { ctx, replies } = miscMockCtx_m2()
    delete (ctx as { providersMutatedSync?: unknown }).providersMutatedSync
    const handler = new OauthMessageHandler(ctx)

    await handler.handle(miscMsg('config.oauthLogin', { providerId: 'anthropic' }), WS_m2)
    await handler.handle(miscMsg('config.oauthLogout', { providerId: 'anthropic' }), WS_m2)

    expect(replies.map(r => r.type)).toEqual(['config.oauthLoginReply', 'config.oauthLogoutReply'])
  })

  it('镜像 reject → catch 只 console.warn（fire-and-forget，不阻断 OAuth 应答）', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { ctx, replies } = miscMockCtx_m2({
      providersMutatedSync: vi.fn(async () => { throw new Error('mirror boom') }),
    })
    const handler = new OauthMessageHandler(ctx)

    await handler.handle(miscMsg('config.oauthLogout', { providerId: 'anthropic' }), WS_m2)
    await vi.waitFor(() => expect(warn).toHaveBeenCalledWith(
      '[oauth-message-handler] zcode provider mirror sync failed:',
      'mirror boom',
    ), { interval: 1 })

    expect(replies.some(r => r.type === 'config.oauthLogoutReply')).toBe(true)
  })

  it('镜像同步 throw（同步异常形态）→ logout 应答仍是单份 ok:true，不回第二份 ok:false（S-8）', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { ctx, replies } = miscMockCtx_m2({
      // 同步 throw 而非 rejected promise：挪出主 try 前会走 catch 对同一 msg.id 回
      // 第二份 ok:false；挪出后由 mirrorAfterCredentialMutation 内部捕获只 warn
      providersMutatedSync: vi.fn((): Promise<void> => { throw new Error('sync throw') }),
    })
    const handler = new OauthMessageHandler(ctx)

    const handled = await handler.handle(miscMsg('config.oauthLogout', { providerId: 'anthropic' }), WS_m2)

    expect(handled).toBe(true)
    const logoutReplies = replies.filter(r => r.type === 'config.oauthLogoutReply')
    expect(logoutReplies).toHaveLength(1)
    expect((logoutReplies[0].payload as { ok?: boolean }).ok).toBe(true)
    expect(warn).toHaveBeenCalledWith(
      '[oauth-message-handler] zcode provider mirror sync failed:',
      'sync throw',
    )
  })
})
});

// ======================================================================
// ← src/transport/project-message-handler.test.ts
// ======================================================================

// ProjectMessageHandler 测试（PR #175 R1 S-12：D14 handler 补直接测试；命令通道
// connection-datasync-ssot §6.6/u6a 扩展）。对齐 sibling 惯例：mock Context + 部分实现
// ProjectStore（transport 零业务，只 ctx.reply / sendError / 广播，业务在 ProjectStore）。
// 命令通道的串行队列/归一化/revision 真行为在 services/project/project-store.test.ts
// （真 store + tmp 目录）；本段锚定 handler 编排契约：回执形态 / 拒绝转 error envelope /
// project.changed 广播时机 / 并发到达端到端保序。核心契约锚点：「失败不悬挂」——命令拒绝
// 走 error envelope（pending reject），与 load 恒 reply 同属 RPC 契约；legacy 整表写端点
// 已随命令化拆除（§6.6③），本段不再覆盖其校验分支。

// ── mock helpers ─────────────────────────────────────────────

function miscMockWs(): WsType {
  return { send: vi.fn(), readyState: 1 } as unknown as WsType
}


/** store.load() 返回的全量状态（模拟磁盘现状；命令 mock 不改返回值）。 */
const diskState: ProjectStoreState = {
  projects: [{ id: 'proj-1', name: 'demo', lastUsedAt: 100 }],
  activeProjectId: 'proj-1',
}


/**
 * 部分实现 mock：handler 只调 load/getRevision 与四命令入口，全接口 mock 无断言价值
 * （与 worktree-message-handler.test.ts 的 mockGitService 同策略）。
 */
function mockProjectStore() {
  return {
    load: vi.fn((): ProjectStoreState => diskState),
    getRevision: vi.fn((): number => 0),
  }
}


function miscMockContext(overrides?: Partial<ProjectHandlerContext>): ProjectHandlerContext {
  return {
    send: vi.fn(),
    sendError: vi.fn(),
    reply: vi.fn(),
    projectStore: mockProjectStore() as unknown as ProjectStore,
    broadcastProjectChanged: vi.fn(),
    ...overrides,
  }
}


/**
 * 构造 ClientMessage（payload 用 unknown：校验失败分支需传入不合法结构，
 * 经 as unknown 收窄绕过 protocol payload 类型，被测的正是运行时结构校验）。
 */
function miscMsg_m2(
  type:
    | 'project.load'
    | 'project.createProject'
    | 'project.renameProject'
    | 'project.removeProject'
    | 'project.setActiveProject',
  payload: unknown,
  id = 'msg-1',
): ClientMessage {
  return { type, payload, id } as unknown as ClientMessage
}

/** 真 store + tmp 目录（命令通道并发/端到端用例；fs-guard 白名单 = tmpdir 自建自删）。 */
function realStore(): { store: ProjectStore; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'u6a-handler-'))
  return { store: new ProjectStore(dir), dir }
}

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('project-message-handler', () => {
// ── handles 清单 ────────────────────────────────────────────

describe('ProjectMessageHandler.handles', () => {
  it('认领 load 与四写命令（§6.6；legacy 整表写端点已拆除）', () => {
    const handler = new ProjectMessageHandler(miscMockContext())
    expect(handler.handles).toEqual([
      'project.load',
      'project.createProject',
      'project.renameProject',
      'project.removeProject',
      'project.setActiveProject',
    ])
  })
})
// ── project.load ────────────────────────────────────────────

describe('ProjectMessageHandler project.load', () => {
  it('reply project.loaded 携带 store.load() 全量 + revision，不触发 sendError / 广播', async () => {
    const ctx = miscMockContext()
    const handler = new ProjectMessageHandler(ctx)
    const ws = miscMockWs()

    await handler.handleProjectMessage(miscMsg_m2('project.load', {}), ws)

    expect(ctx.projectStore.load).toHaveBeenCalledTimes(1)
    expect(ctx.reply).toHaveBeenCalledWith(ws, 'msg-1', 'project.loaded', { ...diskState, revision: 0 })
    expect(ctx.sendError).not.toHaveBeenCalled()
    expect(ctx.broadcastProjectChanged).not.toHaveBeenCalled()
  })

  it('reply 携带请求原 id（多请求并发时不串线）', async () => {
    const ctx = miscMockContext()
    const handler = new ProjectMessageHandler(ctx)
    const ws = miscMockWs()

    await handler.handleProjectMessage(miscMsg_m2('project.load', {}, 'msg-42'), ws)

    expect(ctx.reply).toHaveBeenCalledWith(ws, 'msg-42', 'project.loaded', { ...diskState, revision: 0 })
  })
})

// ── 命令通道（§6.6/u6a）：回执 / 拒绝 / project.changed 广播 ──────────

describe('ProjectMessageHandler 命令通道成功路径（mock store）', () => {
  const commandReply: ProjectCommandReply = {
    state: {
      projects: [
        { id: 'proj-default', name: '', lastUsedAt: 0 },
        { id: 'proj-1', name: 'demo', lastUsedAt: 100 },
      ],
      activeProjectId: 'proj-1',
    },
    revision: 1,
  }

  function commandContext(method: keyof ProjectStore) {
    const store = mockProjectStore()
    Object.assign(store, {
      [method]: vi.fn(() => Promise.resolve(commandReply)),
    })
    const ctx = miscMockContext({ projectStore: store as unknown as ProjectStore })
    return { ctx, store }
  }

  it.each([
    ['project.createProject', 'createProject', { name: 'demo', revision: 0 }, ['demo', 0]] as const,
    [
      'project.renameProject',
      'renameProject',
      { projectId: 'proj-1', name: 'renamed', revision: 0 },
      ['proj-1', 'renamed', 0],
    ] as const,
    ['project.removeProject', 'removeProject', { projectId: 'proj-1', revision: 0 }, ['proj-1', 0]] as const,
    [
      'project.setActiveProject',
      'setActiveProject',
      { projectId: 'proj-1', revision: 0 },
      ['proj-1', 0],
    ] as const,
  ])('%s：回执同名 type + 完整新状态与 revision 新值，并广播 project.changed', async (type, method, payload, args) => {
    const { ctx, store } = commandContext(method as keyof ProjectStore)
    const handler = new ProjectMessageHandler(ctx)
    const ws = miscMockWs()

    await handler.handleProjectMessage(miscMsg_m2(type, payload), ws)

    expect(store[method as keyof typeof store]).toHaveBeenCalledWith(...args)
    // reply type 与 request 同名（payload 消费型同名模式），payload = ProjectCommandReply 原样
    expect(ctx.reply).toHaveBeenCalledTimes(1)
    expect(ctx.reply).toHaveBeenCalledWith(ws, 'msg-1', type, commandReply)
    // 失效信号：空负载（每命令恰好一次，不带数据——交错判据走回执 revision）
    expect(ctx.broadcastProjectChanged).toHaveBeenCalledTimes(1)
    expect(ctx.broadcastProjectChanged).toHaveBeenCalledWith()
    expect(ctx.sendError).not.toHaveBeenCalled()
  })
})

describe('ProjectMessageHandler 命令通道拒绝（ProjectCommandError → error envelope）', () => {
  it('revision 失配：sendError 携带 code + 请求 id，不 reply、不广播（pending reject，不悬挂）', async () => {
    const store = mockProjectStore()
    Object.assign(store, {
      setActiveProject: vi.fn(() =>
        Promise.reject(
          new ProjectCommandError(
            'project_revision_mismatch',
            'revision 失配：当前 1，命令携带 0——重新 project.load 取最新状态与 revision 后重试',
          ),
        ),
      ),
    })
    const ctx = miscMockContext({ projectStore: store as unknown as ProjectStore })
    const handler = new ProjectMessageHandler(ctx)
    const ws = miscMockWs()

    await handler.handleProjectMessage(miscMsg_m2('project.setActiveProject', { projectId: 'x', revision: 0 }, 'cmd-9'), ws)

    expect(ctx.sendError).toHaveBeenCalledTimes(1)
    expect(ctx.sendError).toHaveBeenCalledWith(
      ws,
      'project_revision_mismatch',
      expect.stringContaining('revision 失配'),
      'cmd-9',
    )
    expect(ctx.reply).not.toHaveBeenCalled()
    expect(ctx.broadcastProjectChanged).not.toHaveBeenCalled()
  })

  it('语义拒绝（默认项保护/不存在/空名）同样走 error envelope，code 透传', async () => {
    const store = mockProjectStore()
    Object.assign(store, {
      removeProject: vi.fn(() =>
        Promise.reject(new ProjectCommandError('project_default_protected', '默认项目不可删除（未归类会话的兜底聚合）')),
      ),
    })
    const ctx = miscMockContext({ projectStore: store as unknown as ProjectStore })
    const handler = new ProjectMessageHandler(ctx)
    const ws = miscMockWs()

    await handler.handleProjectMessage(
      miscMsg_m2('project.removeProject', { projectId: 'proj-default', revision: 0 }),
      ws,
    )

    expect(ctx.sendError).toHaveBeenCalledWith(
      ws,
      'project_default_protected',
      expect.any(String),
      'msg-1',
    )
    expect(ctx.broadcastProjectChanged).not.toHaveBeenCalled()
  })

  it('非 ProjectCommandError 的意外异常向上抛（上层 handler_error 兜底，不伪装成命令拒绝）', async () => {
    const store = mockProjectStore()
    Object.assign(store, {
      createProject: vi.fn(() => Promise.reject(new Error('unexpected disk failure'))),
    })
    const ctx = miscMockContext({ projectStore: store as unknown as ProjectStore })
    const handler = new ProjectMessageHandler(ctx)
    const ws = miscMockWs()

    await expect(
      handler.handleProjectMessage(miscMsg_m2('project.createProject', { name: 'x', revision: 0 }), ws),
    ).rejects.toThrow('unexpected disk failure')
    expect(ctx.sendError).not.toHaveBeenCalled()
    expect(ctx.reply).not.toHaveBeenCalled()
    expect(ctx.broadcastProjectChanged).not.toHaveBeenCalled()
  })
})

describe('ProjectMessageHandler 命令通道并发到达（真 store + 串行队列端到端）', () => {
  it('两条命令并发 fire（不依序 await）→ 依到达顺序串行执行，回执 revision 连续递增', async () => {
    const { store } = realStore()
    const ctx = miscMockContext({ projectStore: store })
    const handler = new ProjectMessageHandler(ctx)
    const ws = miscMockWs()

    // 受控 promise 构造：Promise.all 并发派发（第一条未 await 即发第二条——模拟消息
    // 异步 fire-and-forget 到达）；第二条携带 revision=1（= 第一条执行后的值），只有
    // 第一条已完整执行它才可能通过校验——成功即证明串行时序。
    const first = handler.handleProjectMessage(miscMsg_m2('project.createProject', { name: 'A', revision: 0 }, 'cmd-a'), ws)
    const second = handler.handleProjectMessage(miscMsg_m2('project.createProject', { name: 'B', revision: 1 }, 'cmd-b'), ws)
    await Promise.all([first, second])

    const replies = (ctx.reply as ReturnType<typeof vi.fn>).mock.calls
    expect(replies).toHaveLength(2)
    // reply 顺序 = 到达顺序（cmd-a 先于 cmd-b），revision 依次 1、2
    expect(replies[0][2]).toBe('project.createProject')
    expect(replies[1][2]).toBe('project.createProject')
    const replyA = replies[0][3] as ProjectCommandReply
    const replyB = replies[1][3] as ProjectCommandReply
    expect(replyA.revision).toBe(1)
    expect(replyB.revision).toBe(2)
    // 第二条看到第一条的完整效果（A、B 均在，B 为活跃）
    expect(replyB.state.projects.map((p) => p.name)).toContain('A')
    expect(replyB.state.projects.map((p) => p.name)).toContain('B')
    expect(replyB.state.activeProjectId).toBe(replyB.state.projects.find((p) => p.name === 'B')?.id)
    // 广播与命令一一对应（失效信号每条命令一次）
    expect(ctx.broadcastProjectChanged).toHaveBeenCalledTimes(2)
    store.flushAll()
  })

  it('并发到达时第二条 revision 基于旧水位 → 第一条执行后按新水位拒绝（过时窗口保护端到端）', async () => {
    const { store } = realStore()
    const ctx = miscMockContext({ projectStore: store })
    const handler = new ProjectMessageHandler(ctx)
    const ws = miscMockWs()

    const first = handler.handleProjectMessage(miscMsg_m2('project.createProject', { name: 'A', revision: 0 }, 'cmd-a'), ws)
    // 第二条携带过时 revision=0（窗口内并发双写形态）→ 排队执行时校验失败
    const second = handler.handleProjectMessage(miscMsg_m2('project.createProject', { name: 'B', revision: 0 }, 'cmd-b'), ws)
    await Promise.all([first, second])

    expect(ctx.reply).toHaveBeenCalledTimes(1)
    expect(ctx.sendError).toHaveBeenCalledWith(
      ws,
      'project_revision_mismatch',
      expect.stringContaining('revision 失配'),
      'cmd-b',
    )
    // 拒绝不广播失效信号
    expect(ctx.broadcastProjectChanged).toHaveBeenCalledTimes(1)
    store.flushAll()
  })
})
});

// ======================================================================
// ← src/transport/provider-message-handler.test.ts
// ======================================================================

// ── mock 域依赖（quota presets 注册表）──

const { listQuotaPresetsMock } = vi.hoisted(() => ({
  listQuotaPresetsMock: vi.fn(),
}))


vi.mock('../../services/quota-providers/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/quota-providers/index.js')>()
  return { ...actual, listQuotaPresets: listQuotaPresetsMock, }
})

const PRESETS = [
  { fetcher: 'zhipu', label: 'Zhipu Coding Plan', auth: ['api-key'], match: { baseUrlPattern: 'bigmodel.cn', namePattern: 'zhipu' } },
] as never


function miscMockWs_m2(): WsType {
  return { send: vi.fn(), readyState: 1 } as unknown as WsType
}


/** 最小 ctx（被测路由只消费 reply / broadcastProviderList；其余接口成员零消费不 mock）。 */
function miscMockContext_m2(): SettingsHandlerContext {
  return {
    reply: vi.fn(),
    sendError: vi.fn(),
    broadcastProviderList: vi.fn(),
    configService: {
      refreshProviderCatalogs: vi.fn().mockResolvedValue({ refreshed: [], failed: [], corrupt: [] }),
      refreshRemoteProviders: vi.fn().mockResolvedValue({ updatedProviders: [] }),
    },
  } as unknown as SettingsHandlerContext
}


const WS_m3 = miscMockWs_m2()


function miscMsg_m3(type: string, payload: Record<string, unknown> = {}, id = 'msg-1'): ClientMessage {
  return { type, payload, id } as unknown as ClientMessage
}

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('provider-message-handler', () => {
beforeEach(() => {
  listQuotaPresetsMock.mockReset().mockReturnValue(PRESETS)
})
describe('config.listQuotaPresets（W3c quota presets 下发）', () => {
  it('reply config.quotaPresets 携带注册表合并视图，返回 true', async () => {
    const ctx = miscMockContext_m2()
    const handler = new ProviderMessageHandler(ctx)
    const handled = await handler.handle(miscMsg_m3('config.listQuotaPresets'), WS_m3)

    expect(handled).toBe(true)
    expect(listQuotaPresetsMock).toHaveBeenCalledTimes(1)
    expect(ctx.reply).toHaveBeenCalledTimes(1)
    expect(ctx.reply).toHaveBeenCalledWith(WS_m3, 'msg-1', 'config.quotaPresets', { presets: PRESETS })
  })

  // 回归：RPC 曾只登记进 ProviderMessageHandler 子表、漏登记 SettingsCaseRoutes
  // 外层转发表，经 server 分发即 unknown_type（子表直测测不到该层，必须走外层入口）。
  it('外层 SettingsCaseRoutes 转发可达（config.listQuotaPresets）', async () => {
    const ctx = miscMockContext_m2()
    const handler = new SettingsMessageHandler(ctx)
    const handled = await handler.handleSettingsMessage(miscMsg_m3('config.listQuotaPresets'), WS_m3)
    expect(handled).toBe(true)
    expect(ctx.reply).toHaveBeenCalledWith(WS_m3, 'msg-1', 'config.quotaPresets', { presets: PRESETS })
  })
})
describe('config.refreshProviderCatalogs（远程目录刷新 + 顺带 remote-config 同步）', () => {
  it('reply 成功 envelope + 广播一次，返回 true', async () => {
    const ctx = miscMockContext_m2()
    const handler = new ProviderMessageHandler(ctx)
    const handled = await handler.handle(miscMsg_m3('config.refreshProviderCatalogs'), WS_m3)

    expect(handled).toBe(true)
    expect(ctx.reply).toHaveBeenCalledTimes(1)
    expect(ctx.reply).toHaveBeenCalledWith(WS_m3, 'msg-1', 'config.providerCatalogsRefreshed', {
      refreshed: [], failed: [], corrupt: [],
    })
    expect(ctx.broadcastProviderList).toHaveBeenCalledTimes(1)
  })

  it('远程同步有 provider 合并写盘 → 再广播一次', async () => {
    const ctx = miscMockContext_m2()
    ;(ctx.configService.refreshRemoteProviders as ReturnType<typeof vi.fn>).mockResolvedValue({ updatedProviders: ['p1'] })
    const handler = new ProviderMessageHandler(ctx)
    const handled = await handler.handle(miscMsg_m3('config.refreshProviderCatalogs'), WS_m3)

    expect(handled).toBe(true)
    expect(ctx.broadcastProviderList).toHaveBeenCalledTimes(2)
  })

  it('远程同步失败 → 降级为 warn 留痕、不上抛（reply 已发成功 envelope，不得对同一 msg.id 补发 error）', async () => {
    const ctx = miscMockContext_m2()
    ;(ctx.configService.refreshRemoteProviders as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('sync boom'))
    const handler = new ProviderMessageHandler(ctx)
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})

    // 关键断言：handle 不 reject —— 异常若冒泡到 server.ts handleMessage 的 catch，
    // 会对同一 msg_m3.id 补发 error envelope，形成「成功 reply + error」双回复。
    const handled = await handler.handle(miscMsg_m3('config.refreshProviderCatalogs'), WS_m3)

    expect(handled).toBe(true)
    expect(ctx.reply).toHaveBeenCalledTimes(1)
    expect(ctx.reply).toHaveBeenCalledWith(WS_m3, 'msg-1', 'config.providerCatalogsRefreshed', {
      refreshed: [], failed: [], corrupt: [],
    })
    expect(ctx.sendError).not.toHaveBeenCalled()
    expect(ctx.broadcastProviderList).toHaveBeenCalledTimes(1)
    expect(warnSpy).toHaveBeenCalledWith('[remote-config] refresh remote providers failed:', 'sync boom')
    warnSpy.mockRestore()
  })
})
});


// ======================================================================
// ← src/transport/provider-message-handler-mirror.test.ts
// ======================================================================

const WS_m4 = {} as never


function miscMockCtx_m3(options: { providersMutatedSync?: () => Promise<void> } = {}) {
  const replies: Array<{ type: string; id?: string; payload: unknown }> = []
  const configService = {
    listProviders: vi.fn(() => []),
    getScopedModels: vi.fn(() => []),
    isModelsStoreCorrupted: vi.fn(() => false),
    isInstancesStoreCorrupted: vi.fn(() => false),
    getDefaultModel: vi.fn(() => null),
    refreshProviderCatalogs: vi.fn(async () => ({ updated: 0, failed: [] as string[] })),
    setProvider: vi.fn(async () => ({ newDefault: undefined, quotaAutoEnabled: false })),
    deleteProvider: vi.fn(async () => ({ removed: true, newDefault: undefined })),
    toggleProviderEnabled: vi.fn(() => ({ newDefault: undefined })),
    removeProviderByKind: vi.fn(async () => ({ removed: true, newDefault: undefined })),
    applyImportProviders: vi.fn(async () => ({
      result: { imported: 1, skipped: 0 } satisfies { imported: number; skipped: number },
    })),
  }
  const providersMutatedSync = options.providersMutatedSync ?? vi.fn(async () => {})
  const ctx = {
    send: vi.fn(),
    sendError: vi.fn(),
    reply: vi.fn((_ws: unknown, id: string | undefined, type: string, payload: unknown) => {
      replies.push({ type, id, payload })
    }),
    configService,
    sessionService: {},
    modelService: {},
    authService: {},
    skillRegistry: {},
    projectRoot: '/test',
    nextPushId: vi.fn(() => 'push_1'),
    broadcast: vi.fn(),
    broadcastProviderList: vi.fn(),
    broadcastSkillList: vi.fn(),
    broadcastSkillCacheInvalidated: vi.fn(),
    broadcastAgentList: vi.fn(),
    broadcastSkillDirs: vi.fn(),
    broadcastAgentDirs: vi.fn(),
    broadcastExtensionDirs: vi.fn(),
    connectionTester: { supports: vi.fn(), test: vi.fn() },
    providersMutatedSync,
  }
  return { ctx: ctx as unknown as SettingsHandlerContext, replies, configService, providersMutatedSync }
}


function miscMsg_m4(type: string, payload: Record<string, unknown>): ClientMessage {
  return { type, id: 'm1', payload } as unknown as ClientMessage
}

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('provider-message-handler-mirror', () => {
afterEach(() => {
  vi.restoreAllMocks()
})
describe('ProviderMessageHandler · mirrorAfterMutation write-through 触发链（ADR-0142）', () => {
  it.each([
    {
      name: 'config.setProvider',
      message: miscMsg_m4('config.setProvider', { providerId: 'stepfun', name: 'StepFun' }),
      serviceFn: 'setProvider' as const,
    },
    {
      name: 'config.deleteProvider',
      message: miscMsg_m4('config.deleteProvider', { providerId: 'stepfun' }),
      serviceFn: 'deleteProvider' as const,
    },
    {
      name: 'config.toggleProviderEnabled',
      message: miscMsg_m4('config.toggleProviderEnabled', { providerId: 'stepfun', enabled: false }),
      serviceFn: 'toggleProviderEnabled' as const,
    },
    {
      name: 'config.removeProviderByKind',
      message: miscMsg_m4('config.removeProviderByKind', { providerId: 'stepfun', kind: 'custom' }),
      serviceFn: 'removeProviderByKind' as const,
    },
    {
      name: 'config.refreshProviderCatalogs',
      message: miscMsg_m4('config.refreshProviderCatalogs', {}),
      serviceFn: 'refreshProviderCatalogs' as const,
    },
  ])('$name 处理成功 → providersMutatedSync 恰被调用一次', async ({ message, serviceFn }) => {
    const { ctx, providersMutatedSync, configService } = miscMockCtx_m3()
    const handler = new ProviderMessageHandler(ctx)

    const handled = await handler.handle(message, WS_m4)

    expect(handled).toBe(true)
    expect(configService[serviceFn]).toHaveBeenCalled()
    expect(providersMutatedSync).toHaveBeenCalledTimes(1)
  })

  it('config.applyImportProviders 成功分支：同步触发 + 目录刷新 .then 回调再触发（共两次）', async () => {
    const { ctx, providersMutatedSync, configService, replies } = miscMockCtx_m3()
    const handler = new ProviderMessageHandler(ctx)

    const handled = await handler.handle(
      miscMsg_m4('config.applyImportProviders', { importId: 'imp-1', selectedIds: ['stepfun'] }),
      WS_m4,
    )

    expect(handled).toBe(true)
    expect(replies.some(r => r.type === 'config.providersImported')).toBe(true)
    // 同步一次（mutation 落盘后）+ refreshProviderCatalogs resolve 后 .then 一次
    await vi.waitFor(() => expect(providersMutatedSync).toHaveBeenCalledTimes(2), { interval: 1 })
    expect(configService.applyImportProviders).toHaveBeenCalledWith('imp-1', ['stepfun'])
  })

  it('镜像同步 reject → catch 只 warn，不上抛不阻断 handler（fire-and-forget 语义）', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { ctx, providersMutatedSync } = miscMockCtx_m3({
      providersMutatedSync: vi.fn(async () => {
        throw new Error('mirror write failed')
      }),
    })
    const handler = new ProviderMessageHandler(ctx)

    const handled = await handler.handle(miscMsg_m4('config.setProvider', { providerId: 'stepfun' }), WS_m4)

    expect(handled).toBe(true)
    await vi.waitFor(() => expect(warnSpy).toHaveBeenCalled(), { interval: 1 })
    const warnText = warnSpy.mock.calls.map(args => args.map(String).join(' ')).join('\n')
    expect(warnText).toContain('[provider-message-handler] zcode provider mirror sync failed')
    expect(warnText).toContain('mirror write failed')
  })

  it('镜像同步 throw（同步异常形态）→ handler 正常返回、配置写入应答照常（S-8 同族）', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { ctx, replies } = miscMockCtx_m3({
      // 同步 throw 而非 rejected promise：触发点均在 reply 之后，未防护时会冒泡到
      // server 层对同一 msg_m4.id 补发 error envelope（成功 + 失败双回复）
      providersMutatedSync: vi.fn((): Promise<void> => { throw new Error('sync throw') }),
    })
    const handler = new ProviderMessageHandler(ctx)

    const handled = await handler.handle(miscMsg_m4('config.setProvider', { providerId: 'stepfun' }), WS_m4)

    expect(handled).toBe(true)
    expect(replies.filter(r => r.type === 'config.providerUpdated')).toHaveLength(1)
    expect(warnSpy).toHaveBeenCalledWith(
      '[provider-message-handler] zcode provider mirror sync failed:',
      'sync throw',
    )
  })

  it('ctx 未注入（undefined，存量测试装配形态）→ 不调用不炸，配置写入照常应答', async () => {
    const { ctx, replies } = miscMockCtx_m3()
    delete (ctx as { providersMutatedSync?: unknown }).providersMutatedSync
    const handler = new ProviderMessageHandler(ctx)

    const handled = await handler.handle(miscMsg_m4('config.setProvider', { providerId: 'stepfun' }), WS_m4)

    expect(handled).toBe(true)
    expect(replies.some(r => r.type === 'config.providerUpdated')).toBe(true)
  })
})
});

// ======================================================================
// ← src/transport/quota-message-handler.test.ts
// ======================================================================

function miscMockContext_m3(quotaService: Partial<QuotaService>): QuotaHandlerContext {
  return {
    send: vi.fn(),
    sendError: vi.fn(),
    reply: vi.fn(),
    quotaService: quotaService as QuotaService,
    broadcastProviderList: vi.fn(),
  }
}


function miscMsg_m5(type: string, payload: Record<string, unknown> = {}, id = 'm1'): ClientMessage {
  return { type, payload, id } as unknown as ClientMessage
}

const WS_m5 = {} as never

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('quota-message-handler', () => {
describe('QuotaMessageHandler · quota.configure await 竞态（A1-5）', () => {
  it('configure 落盘完成（pending）期间 reply 不发出；resolve 后 reply 携带真实结果', async () => {
    // 可控 deferred：configure 返回 pending promise，resolve 时机由测试掌握
    let resolveConfigure!: (v: { ok: boolean }) => void
    const configure = vi.fn().mockImplementation(
      () => new Promise<{ ok: boolean }>(resolve => { resolveConfigure = resolve }),
    )
    const ctx = miscMockContext_m3({ configure })
    const handler = new QuotaMessageHandler(ctx)

    const pending = handler.handleQuotaMessage(
      miscMsg_m5('quota.configure', { providerId: 'zai-coding-cn', enabled: true }), WS_m5,
    )

    // 排空全部微任务 + 一个宏任务周期：若 handler 去掉 await（回归形态），reply 会在
    // configure 仍 pending 时先行发出——此处即红（时序判别点 1）
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(ctx.reply).not.toHaveBeenCalled()

    resolveConfigure({ ok: true })
    await pending
    // reply 携带 resolve 后的真实结果，不是未决 Promise（时序判别点 2：
    // 回归形态下 payload 是 Promise 对象，toEqual 深比较不匹配）
    expect(ctx.reply).toHaveBeenCalledTimes(1)
    expect(ctx.reply).toHaveBeenCalledWith(WS_m5, 'm1', 'quota.configure:result', { ok: true })
  })

  it('configure 返回 ok:false → reply 原样携带错误范围', async () => {
    const ctx = miscMockContext_m3({ configure: vi.fn().mockResolvedValue({ ok: false, error: 'boom' }) })
    const handler = new QuotaMessageHandler(ctx)

    await handler.handleQuotaMessage(
      miscMsg_m5('quota.configure', { providerId: 'zai-coding-cn', enabled: false }), WS_m5,
    )
    expect(ctx.reply).toHaveBeenCalledWith(WS_m5, 'm1', 'quota.configure:result', { ok: false, error: 'boom' })
    // 失败未落盘，providers.json 无变化 → 不广播（广播旧列表无意义）
    expect(ctx.broadcastProviderList).not.toHaveBeenCalled()
  })

  it('configure 成功 → 广播 provider 列表（renderer providers 快照即时刷新，不依赖重启）', async () => {
    const ctx = miscMockContext_m3({ configure: vi.fn().mockResolvedValue({ ok: true }) })
    const handler = new QuotaMessageHandler(ctx)

    await handler.handleQuotaMessage(
      miscMsg_m5('quota.configure', { providerId: 'zai-coding-cn', enabled: true }), WS_m5,
    )
    expect(ctx.broadcastProviderList).toHaveBeenCalledTimes(1)
  })

  it('configure 分支整对象透传 wire payload（含 handler 当期不消费的字段，不被逐字段裁剪）', async () => {
    // 防的回归：handler 退回逐参调用（configure(providerId, enabled, cookie, …)）时，上方
    // 3 条用例仍全绿——它们只断 reply/广播时序，不检查入参形状，透传正确性此前仅靠 tsc 的
    // 单参签名强制。payload 里放一个 handler 当期不消费的额外字段（workspace），逐字段解构
    // 重组会把它丢掉或改写形状，两条断言互补可证伪（分工见下方 ①②）。
    const configure = vi.fn().mockResolvedValue({ ok: true })
    const ctx = miscMockContext_m3({ configure })
    const handler = new QuotaMessageHandler(ctx)
    const payload = {
      providerId: 'zai-coding-cn',
      enabled: true,
      credentialSource: 'exclusive',
      workspace: 'https://wrk.example.com',
    }

    await handler.handleQuotaMessage(miscMsg_m5('quota.configure', payload), WS_m5)

    expect(configure).toHaveBeenCalledTimes(1)
    // ① 关心字段逐一到位（漏传任一字段即红）
    expect(configure).toHaveBeenCalledWith(expect.objectContaining({
      providerId: 'zai-coding-cn',
      enabled: true,
      credentialSource: 'exclusive',
      workspace: 'https://wrk.example.com',
    }))
    // ② 整对象深比较：handler 凭空补字段（如归一化后再传）同样红——① 对此不变红，
    //    两者可证伪的 mutation 不同，故不互为冗余
    expect(configure).toHaveBeenCalledWith(payload)
  })
})
describe('QuotaMessageHandler · providerId 防御（W3）', () => {
  it.each(['quota.fetch', 'quota.refresh', 'quota.getCached', 'quota.configure'] as const)(
    '%s 缺 providerId → sendError invalid_payload，不触达 service',
    async (type) => {
      const service = {
        fetch: vi.fn(),
        refresh: vi.fn(),
        getCached: vi.fn(),
        configure: vi.fn(),
      }
      const ctx = miscMockContext_m3(service)
      const handler = new QuotaMessageHandler(ctx)

      await handler.handleQuotaMessage(miscMsg_m5(type, { enabled: true }), WS_m5)

      expect(ctx.sendError).toHaveBeenCalledWith(WS_m5, 'invalid_payload', 'providerId required', 'm1')
      expect(ctx.reply).not.toHaveBeenCalled()
      expect(service.fetch).not.toHaveBeenCalled()
      expect(service.refresh).not.toHaveBeenCalled()
      expect(service.getCached).not.toHaveBeenCalled()
      expect(service.configure).not.toHaveBeenCalled()
    },
  )
})
});


// IGitInfoReader 桩：SessionService 被 vi.mock 整体替换（构造参数不被使用），仅满足构造签名。
const noopGitInfoReader: IGitInfoReader = { readGitInfo: () => undefined, pruneStaleCache: () => {} }

/**
 * Task 3 tests: Server extension UI response routing.
 *
 * Test strategy:
 * - Basic routing (ui_response, list, toggle) uses real timers via WS
 * - Timeout mechanism tested directly via registerExtensionTimeout + cleanupExtensionTimeout
 * - Session cleanup tested via clearExtensionTimeoutsForSession
 */

// ── Mocks ────────────────────────────────────────────────────────

const mockSendCommand = vi.fn().mockResolvedValue({ success: true })
const mockSendExtensionUiResponse = vi.fn()
const mockSendRaw = vi.fn()

// getRpcClient 返回的 mock client 引用了文件级 mockSendCommand / mockSendExtensionUiResponse /
// mockSendRaw（测试需断言），因此 getRpcClientImpl 在文件内定义、传给工厂。
function getRpcClientImpl() {
  return {
    sendCommand: mockSendCommand,
    sendExtensionUiResponse: mockSendExtensionUiResponse,
    sendRaw: mockSendRaw,
    onEvent: vi.fn().mockReturnValue(() => {}),
    onExit: vi.fn(),
    exited: false,
    kill: vi.fn(),
    start: vi.fn(),
  }
}

vi.mock('../../services/session/session-service.js', () => ({
  SessionService: createMockSessionServiceClass({ getRpcClientImpl }),
}))

vi.mock('../../services/config-service.js', () => ({
  ConfigService: createMockConfigServiceClass(),
}))

vi.mock('../../services/model-service.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/model-service.js')>()),
  ModelService: createMockModelServiceClass(),
}))

vi.mock('../../infra/pi/process-manager.js', () => ({
  ProcessManager: createMockProcessManagerClass(),
}))

vi.mock('../../infra/pi/event-adapter.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../infra/pi/event-adapter.js')>()),
  EventAdapter: createMockEventAdapterClass(),
}))

vi.mock('../../services/scanners/skill-scanner.js', () => createMockSkillScannerModule())
vi.mock('../../services/scanners/agent-scanner.js', () => createMockAgentScannerModule())

// pi-config-bridge 已拆分：model/settings → pi-provider-store，session 扫描 → session-file-utils，
// 路径 → pi-paths。按实际 import 来源 mock 各符号（其余实现保留原模块）。
// 注意：vi.mock 第二参数必须是内联箭头（不能直接传导入的函数引用或其调用结果——
// hoist 时 imports 尚未初始化会触发 TDZ）。箭头 body 在模块首次 import 时执行，此时安全。
// 本文件 pi-paths 有额外 getConfigDir / getPiAgentDir 覆盖（保留）。
vi.mock('../../infra/pi/pi-provider-store.js', async (importOriginal) =>
  mockPiProviderStoreModule(await importOriginal<Record<string, unknown>>()),
)
vi.mock('../../infra/pi/session-file-utils.js', async (importOriginal) =>
  mockSessionFileUtilsModule(await importOriginal<Record<string, unknown>>()),
)
vi.mock('../../infra/pi/pi-paths.js', async (importOriginal) => ({
  ...mockPiPathsModule(await importOriginal<Record<string, unknown>>()),
  getConfigDir: () => '/mock/config',
  getPiAgentDir: () => '/mock/agent',
}))

const mockInstallLocalDirectory = vi.fn().mockResolvedValue({
  tempDir: '/tmp/ext-scan-test',
  candidates: [
    { name: 'pi-test-ext', version: '1.0.0', description: 'Test', path: '/tmp/test', enabled: true, source: 'user-installed' as const },
  ],
})
const mockInstallGitRepository = vi.fn().mockResolvedValue({
  tempDir: '/tmp/ext-scan-git',
  candidates: [
    { name: 'pi-git-ext', version: '0.5.0', description: 'Git', path: '/tmp/git', enabled: true, source: 'user-installed' as const },
  ],
})
// RT-6#1 后 finishInstall 契约 = 失败清单聚合返回（空数组 = 全部成功）
const mockFinishInstall = vi.fn().mockResolvedValue([])
const mockInstallExtension = vi.fn().mockResolvedValue(undefined)
const mockCancelInstall = vi.fn().mockResolvedValue(undefined)

vi.mock('../../services/extension-service.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/extension-service.js')>()
  return {
    ...actual,
    ExtensionService: class MockExtensionService {
      scanExtensions = vi.fn().mockResolvedValue([])
      getEnabledExtensions = vi.fn().mockResolvedValue([])
      toggleExtension = vi.fn().mockResolvedValue(undefined)
      getExtensionPaths = vi.fn().mockResolvedValue([])
      installLocalDirectory = mockInstallLocalDirectory
      installGitRepository = mockInstallGitRepository
      finishInstall = mockFinishInstall
      installExtension = mockInstallExtension
      cancelInstall = mockCancelInstall
    },
  }
})

vi.mock('../../infra/system/trash.js', () => createMockTrashModule())


function waitForMessage(ws: WebSocket, type: string, timeout = 2000): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.off('message', handler)
      reject(new Error(`Timed out waiting for message type "${type}"`))
    }, timeout)
    const handler = (data: Buffer) => {
      try {
        const msg = JSON.parse(data.toString())
        if (msg.type === type) {
          clearTimeout(timer)
          ws.off('message', handler)
          resolve(msg)
        }
      } catch { /* skip */ }
    }
    ws.on('message', handler)
  })
}

// ── Tests with real timers (basic routing) ────────────────────────

/** S1-W1：真实 WS 测试统一 token（ConnectionManager auth 握手，见 ws-listen-hardening.test.ts） */
const TEST_WS_TOKEN = 'test-ws-token-extension'

// 集成门控（TAIJI_TEST_INTEGRATION，SSOT = test-guard/integration-gate.ts）：本组每条用例
// 起真 RuntimeServer（127.0.0.1 真端口 + 真 WS auth 握手 + 消息推送等待窗），等待窗无完成
// 信号保证（waitForMessage 2s / vi.waitFor 2s），CPU 满载下无稳定上界（本文件曾有满载
// flake，见 connectClient 注释）——按判据归集成组：门关本地默认跳过，CI / 按改动范围
// 设 TAIJI_TEST_INTEGRATION=1 真跑。文件级集成组登记（vitest.config INTEGRATION_TESTS +
// e2e-map E2E-INTEG）随后续波次处置；下方「extension timeout mechanism」组为 fake timers
// 纯逻辑，留默认组不门控。
describe.skipIf(!INTEGRATION_TESTS_ENABLED)(`RuntimeServer: extension message routing${INTEGRATION_TESTS_SKIP_REASON ? `｜skip：${INTEGRATION_TESTS_SKIP_REASON}` : ''}`, () => {
  let server: RuntimeServer
  let port: number
  let ws: WebSocket
  let sessionService: SessionService

  beforeEach(async () => {
    mockSendCommand.mockClear()
    mockSendExtensionUiResponse.mockClear()
    mockSendRaw.mockClear()
    mockInstallLocalDirectory.mockClear()
    mockInstallGitRepository.mockClear()
    mockFinishInstall.mockClear()
    // listen(0) 由内核分配空闲端口（无 TOCTOU 取号竞态），实际端口经 server.listeningPort 读回。
    const s = new RuntimeServer(0, '/tmp/test-project', TEST_WS_TOKEN)
    sessionService = new SessionService({} as never, {} as never, {} as never, '/tmp', {} as never, {} as never, {} as never, noopGitInfoReader, {} as never)
    s.setServices(
      sessionService,
      new ConfigService('/tmp', new PiConfigStore()),
      new ModelService(new ModelApiDiscoverer()),
      {
        hostDialog: createHostDialogBundle(),
        extension: new ExtensionService({
          settingsDir: new PiConfigStore().getPiAgentDir(),
          installer: new NpmGitInstaller(),
          resolver: new ExtensionResolver({ settingsDir: new PiConfigStore().getPiAgentDir() }),
          extensionSettings: new PiExtensionSettings(new PiConfigStore().getPiAgentDir()),
        }),
      },
    )
    await s.start()
    server = s
    port = s.listeningPort
  })

  afterEach(async () => {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.close()
    }
    // server.stop() 内部 httpServer.close 等全部连接结束才 resolve（close 握手毫秒级，
    // 2s force 兜底）——teardown 的等待原语是事件（server close 落定），无固定 sleep。
    await server.stop()
  })

  function connectClient(): Promise<WebSocket> {
    return new Promise((resolve, reject) => {
      // 127.0.0.1 显式直连：server 只绑 127.0.0.1（ConnectionManager.start 的 listen 参数）。
      // 禁止写 ws://localhost——Node happy-eyeballs 对 localhost 竞速 ::1，机器上任一
      // [::1]:<port> 的 v6only listener（dev Vite、各类本地工具 server）与本测试
      // listen(0) 取到的端口号撞号时（v6only 与 127.0.0.1 同端口可合法共存，kernel 不互斥），连接会
      // 错连到外部进程并被 RST（实测复现：error [ECONNRESET] read ECONNRESET）——满载下
      // 端口 churn 放大撞号率，单跑近零，即本文件曾发的满载 flake。
      ws = new WebSocket(`ws://127.0.0.1:${port}`)
      ws.on('open', () => {
        // S1-W1：首条消息 auth，等 auth.result ok 后连接才可用
        ws.send(JSON.stringify({ type: 'auth', payload: { token: TEST_WS_TOKEN } }))
      })
      let authed = false
      ws.on('message', (data) => {
        try {
          const msg = JSON.parse(String(data))
          if (msg.type === 'auth.result' && msg.payload?.ok === true) {
            authed = true
          }
          // auth 通过后 server 会 fire-and-forget 推送 initial state（broker.sendInitialState，
          // 末段 config.extensions 为 async 扫描结果）。等它送达再 resolve：下游 waitForMessage
          // 按 type 过滤，推送若晚于 attach 会被误认成显式请求的响应（extension.list/toggle 等
          // 对 config.extensions 有 id 断言）。此前用 setTimeout 100ms 硬等——满载下推送可晚于
          // 100ms，竞态仍在；改为事件驱动（server 发送序保证 auth.result 先于推送段）。
          if (authed && msg.type === 'config.extensions') {
            resolve(ws)
          }
        } catch { /* skip */ }
      })
      ws.on('error', reject)
    })
  }

  // ── extension.ui_response ────────────────────────────────────────

  describe('extension.ui_response', () => {
    it('forwards ui_response to pi via sendExtensionUiResponse with confirm format', async () => {
      const client = await connectClient()
      server.registerExtensionTimeout('sess-1', 'req-1', 'confirm', {})

      ws.send(JSON.stringify({
        type: 'extension.ui_response',
        id: 'resp-1',
        payload: {
          sessionId: 'sess-1',
          requestId: 'req-1',
          method: 'confirm',
          result: true,
        },
      }))

      // Wait for server to process the message
      await vi.waitFor(() => {
        expect(sessionService.getRpcClient).toHaveBeenCalledWith('sess-1')
      }, { interval: 1 })

      expect(sessionService.getRpcClient).toHaveBeenCalledWith('sess-1')
      // W2 收尾后转发走 sendExtensionUiResponse(id, result, method)
      // confirm + true → pi 鸭子类型字段 {id, confirmed:true}
      expect(mockSendExtensionUiResponse).toHaveBeenCalledWith('req-1', true, 'confirm')
    })

    it('handles string result as value format (select/input/editor)', async () => {
      await connectClient()
      server.registerExtensionTimeout('sess-1', 'req-2', 'select', {})

      ws.send(JSON.stringify({
        type: 'extension.ui_response',
        id: 'resp-2',
        payload: {
          sessionId: 'sess-1',
          requestId: 'req-2',
          method: 'select',
          result: 'selected-value',
        },
      }))

      // Wait for server to process the message
      await vi.waitFor(() => {
        expect(mockSendExtensionUiResponse).toHaveBeenCalledWith('req-2', 'selected-value', 'select')
      }, { interval: 1 })

      // select + string → pi 鸭子类型字段 {id, value:'selected-value'}
      expect(mockSendExtensionUiResponse).toHaveBeenCalledWith('req-2', 'selected-value', 'select')
    })

    it('handles null result as cancelled format', async () => {
      await connectClient()
      server.registerExtensionTimeout('sess-1', 'req-3', 'select', {})

      ws.send(JSON.stringify({
        type: 'extension.ui_response',
        id: 'resp-3',
        payload: {
          sessionId: 'sess-1',
          requestId: 'req-3',
          method: 'select',
          result: null,
        },
      }))

      // Wait for server to process the message
      await vi.waitFor(() => {
        expect(mockSendExtensionUiResponse).toHaveBeenCalledWith('req-3', null, 'select')
      }, { interval: 1 })

      // null → pi 鸭子类型字段 {id, cancelled:true}（sendExtensionUiResponse 收到 null 走取消分支）
      expect(mockSendExtensionUiResponse).toHaveBeenCalledWith('req-3', null, 'select')
    })

    it('sends error when RpcClient not found', async () => {
      vi.mocked(sessionService.getRpcClient).mockReturnValueOnce(undefined)
      await connectClient()

      const errorPromise = waitForMessage(ws, 'error')

      ws.send(JSON.stringify({
        type: 'extension.ui_response',
        id: 'resp-err',
        payload: {
          sessionId: 'unknown-session',
          requestId: 'req-err',
          result: true,
        },
      }))

      const errMsg = await errorPromise
      // MF-5 重排后 miss 判定前置：req-err 未在挂起表登记 → unknown_request（mobile-pending-
      // reconcile 根修语义——迟到提交显式回错，优先于 client 在场判定）。
      expect(errMsg.payload).toMatchObject({
        code: 'extension_response_unknown_request',
        sessionId: 'unknown-session',
      })
    })
  })

  // ── sendInitialState → config.extensions ─────────────────────────

  describe('sendInitialState pushes config.extensions', () => {
    it('client receives config.extensions on connect (已安装列表初始数据源)', async () => {
      // sendInitialState 在 ws.onConnect（S1-W1 后 = auth 通过）时推，config.extensions 段
      // 是 fire-and-forget（scanExtensions async，.then 后 send）。必须在 ws 'open' 之前
      // attach 'message' handler，否则会漏掉 auth 后触发的 initial state 推送。
      // 127.0.0.1 直连原因同 connectClient（localhost 双栈竞速会错连 [::1]:port 外部进程）。
      const collected: Record<string, unknown>[] = []
      await new Promise<void>((resolve, reject) => {
        ws = new WebSocket(`ws://127.0.0.1:${port}`)
        ws.on('message', (data: Buffer) => {
          try {
            const msg = JSON.parse(data.toString()) as Record<string, unknown>
            collected.push(msg)
            if (msg.type === 'auth.result' && (msg.payload as { ok?: boolean } | undefined)?.ok === true) {
              // auth.result 即 resolve；initial state 推送由下方 vi.waitFor 轮询等待
              // （config.extensions 段是 async fire-and-forget，固定 sleep 硬等压不住满载延迟）。
              resolve()
            }
          } catch { /* skip */ }
        })
        ws.on('open', () => {
          // S1-W1：首条消息 auth
          ws.send(JSON.stringify({ type: 'auth', payload: { token: TEST_WS_TOKEN } }))
        })
        ws.on('error', reject)
      })

      // scanExtensions 是 async fire-and-forget，config.extensions 可能晚于同步段到达。
      // 用 vi.waitFor 轮询，等 collected 里出现 config.extensions。
      await vi.waitFor(() => {
        const hasExt = collected.some(m => m.type === 'config.extensions')
        expect(hasExt).toBe(true)
      }, { timeout: 2000, interval: 1 })

      const extMsg = collected.find(m => m.type === 'config.extensions')!
      expect(extMsg.payload).toHaveProperty('extensions')
      expect(Array.isArray((extMsg.payload as { extensions: unknown[] }).extensions)).toBe(true)
    })
  })

  // ── extension.list ───────────────────────────────────────────────

  describe('extension.list', () => {
    it('returns extension list from ExtensionService', async () => {
      await connectClient()

      const responsePromise = waitForMessage(ws, 'config.extensions')

      ws.send(JSON.stringify({
        type: 'extension.list',
        id: 'ext-list-1',
        payload: {},
      }))

      const msg = await responsePromise
      expect(msg.id).toBe('ext-list-1')
      expect(msg.payload).toMatchObject({ extensions: [] })
    })
  })

  // ── extension.toggle ─────────────────────────────────────────────

  describe('extension.toggle', () => {
    it('calls toggleExtension and returns updated list', async () => {
      await connectClient()

      const responsePromise = waitForMessage(ws, 'config.extensions')

      ws.send(JSON.stringify({
        type: 'extension.toggle',
        id: 'ext-toggle-1',
        payload: { name: 'my-ext', enabled: true },
      }))

      const msg = await responsePromise
      expect(msg.id).toBe('ext-toggle-1')
      expect(msg.payload).toMatchObject({ extensions: [] })
    })
  })

  // ── extension.installDir (Task 5) ───────────────────────────────

  describe('extension.installDir', () => {
    it('calls installLocalDirectory and returns discovered extensions', async () => {
      await connectClient()

      const responsePromise = waitForMessage(ws, 'extension.discovered')

      ws.send(JSON.stringify({
        type: 'extension.installDir',
        id: 'ext-dir-1',
        payload: { path: '/path/to/local/dir' },
      }))

      const msg = await responsePromise
      expect(msg.id).toBe('ext-dir-1')
      expect(mockInstallLocalDirectory).toHaveBeenCalledWith('/path/to/local/dir')
      expect(msg.payload).toMatchObject({
        tempDir: '/tmp/ext-scan-test',
        candidates: expect.arrayContaining([
          expect.objectContaining({ name: 'pi-test-ext' }),
        ]),
      })
    })

    it('sends installError when installLocalDirectory throws', async () => {
      mockInstallLocalDirectory.mockRejectedValueOnce(new Error('Source path does not exist'))
      await connectClient()

      const responsePromise = waitForMessage(ws, 'error')

      ws.send(JSON.stringify({
        type: 'extension.installDir',
        id: 'ext-dir-err',
        payload: { path: '/nonexistent' },
      }))

      const msg = await responsePromise
      expect(msg.id).toBe('ext-dir-err')
      expect(msg.payload).toMatchObject({
        code: 'install_failed',
        message: expect.stringContaining('Source path does not exist'),
      })
    })
  })

  // ── extension.installGit (Task 5) ───────────────────────────────

  describe('extension.installGit', () => {
    it('calls installGitRepository and returns discovered extensions', async () => {
      await connectClient()

      const responsePromise = waitForMessage(ws, 'extension.discovered')

      ws.send(JSON.stringify({
        type: 'extension.installGit',
        id: 'ext-git-1',
        payload: { url: 'https://github.com/user/repo.git' },
      }))

      const msg = await responsePromise
      expect(msg.id).toBe('ext-git-1')
      expect(mockInstallGitRepository).toHaveBeenCalledWith('https://github.com/user/repo.git')
      expect(msg.payload).toMatchObject({
        tempDir: '/tmp/ext-scan-git',
        candidates: expect.arrayContaining([
          expect.objectContaining({ name: 'pi-git-ext' }),
        ]),
      })
    })

    it('sends installError when installGitRepository throws', async () => {
      mockInstallGitRepository.mockRejectedValueOnce(new Error('git clone failed: not found'))
      await connectClient()

      const responsePromise = waitForMessage(ws, 'error')

      ws.send(JSON.stringify({
        type: 'extension.installGit',
        id: 'ext-git-err',
        payload: { url: 'https://github.com/bad/repo.git' },
      }))

      const msg = await responsePromise
      expect(msg.payload).toMatchObject({
        code: 'install_failed',
        message: expect.stringContaining('git clone failed'),
      })
    })
  })

  // ── extension.install ─────────────────────────────────────────

  describe('extension.install', () => {
    it('calls installExtension with source and returns extension list', async () => {
      await connectClient()

      const responsePromise = waitForMessage(ws, 'config.extensions')

      ws.send(JSON.stringify({
        type: 'extension.install',
        id: 'ext-install-1',
        payload: { source: 'npm:pi-test-pkg' },
      }))

      const msg = await responsePromise
      expect(msg.id).toBe('ext-install-1')
      expect(mockInstallExtension).toHaveBeenCalledWith('npm:pi-test-pkg')
      expect(msg.payload).toMatchObject({ extensions: [] })
    })

    it('sends installError when installExtension throws', async () => {
      mockInstallExtension.mockRejectedValueOnce(new Error('npm install failed: 404'))
      await connectClient()

      const responsePromise = waitForMessage(ws, 'error')

      ws.send(JSON.stringify({
        type: 'extension.install',
        id: 'ext-install-err',
        payload: { source: 'npm:nonexistent-pkg' },
      }))

      const msg = await responsePromise
      expect(msg.payload).toMatchObject({
        code: 'install_failed',
        message: expect.stringContaining('npm install failed'),
      })
    })
  })

  // ── extension.cancelInstall ─────────────────────────────────────

  describe('extension.cancelInstall', () => {
    it('calls cancelInstall with tempDir and returns installCancelled', async () => {
      await connectClient()

      const responsePromise = waitForMessage(ws, 'extension.installCancelled')

      ws.send(JSON.stringify({
        type: 'extension.cancelInstall',
        id: 'ext-cancel-1',
        payload: { tempDir: '/tmp/ext-cancel-test' },
      }))

      const msg = await responsePromise
      expect(msg.id).toBe('ext-cancel-1')
      expect(mockCancelInstall).toHaveBeenCalledWith('/tmp/ext-cancel-test')
    })

    it('sends error when cancelInstall throws', async () => {
      mockCancelInstall.mockRejectedValueOnce(new Error('invalid temp directory'))
      await connectClient()

      const responsePromise = waitForMessage(ws, 'error')

      ws.send(JSON.stringify({
        type: 'extension.cancelInstall',
        id: 'ext-cancel-err',
        payload: { tempDir: '/etc/malicious' },
      }))

      const msg = await responsePromise
      expect(msg.type).toBe('error')
      expect((msg.payload as { message?: string }).message).toContain('invalid temp directory')
    })
  })

  // ── extension.finishInstall (Task 5) ────────────────────────────

  describe('extension.finishInstall', () => {
    it('calls finishInstall and returns updated extension list', async () => {
      await connectClient()

      const responsePromise = waitForMessage(ws, 'config.extensions')

      ws.send(JSON.stringify({
        type: 'extension.finishInstall',
        id: 'ext-finish-1',
        payload: { tempDir: '/tmp/ext-scan-test', selected: ['pi-test-ext'] },
      }))

      const msg = await responsePromise
      expect(msg.id).toBe('ext-finish-1')
      expect(mockFinishInstall).toHaveBeenCalledWith('/tmp/ext-scan-test', ['pi-test-ext'])
      expect(msg.payload).toMatchObject({ extensions: [] })
    })

    it('sends error when finishInstall throws', async () => {
      mockFinishInstall.mockRejectedValueOnce(new Error('not found in temp directory'))
      await connectClient()

      const responsePromise = waitForMessage(ws, 'error')

      ws.send(JSON.stringify({
        type: 'extension.finishInstall',
        id: 'ext-finish-err',
        payload: { tempDir: '/tmp/nonexistent', selected: ['missing'] },
      }))

      const msg = await responsePromise
      expect(msg.payload).toMatchObject({
        code: 'install_failed',
        message: expect.stringContaining('not found in temp directory'),
      })
    })

    it('RT-6#1: 部分失败聚合透传 finish_partial_failed（code + hint），不回假成功列表', async () => {
      // RT-6#1 后服务层逐包隔离：失败清单非空 → ExtensionInstallError('finish_partial_failed')
      // 经 sendInstallError 透传（含 hint），前端 catch 显示而非假成功
      mockFinishInstall.mockResolvedValueOnce([{ dirName: 'ext-broken', error: 'ENOTEMPTY: boom' }])
      await connectClient()

      const responsePromise = waitForMessage(ws, 'error')

      ws.send(JSON.stringify({
        type: 'extension.finishInstall',
        id: 'ext-finish-partial',
        payload: { tempDir: '/tmp/ext-scan-test', selected: ['ext-broken'] },
      }))

      const msg = await responsePromise
      // hint 经 sendError 的 details.hint 透传（sendHandlerError → ExtensionInstallError.hint）
      expect(msg.payload).toMatchObject({
        code: 'finish_partial_failed',
        message: expect.stringContaining('ext-broken'),
        details: { hint: expect.any(String) },
      })
    })
  })
})

// ── Tests with fake timers (timeout mechanism) ────────────────────

describe('RuntimeServer: extension timeout mechanism', () => {
  let server: RuntimeServer
  let sessionService: SessionService

  beforeEach(() => {
    vi.useFakeTimers()
    mockSendCommand.mockClear()
    mockSendExtensionUiResponse.mockClear()
    mockSendRaw.mockClear()
    server = new RuntimeServer(0, '/tmp/test-project')
    sessionService = new SessionService({} as never, {} as never, {} as never, '/tmp', {} as never, {} as never, {} as never, noopGitInfoReader, {} as never)
    // 超时路径调 getRpcClient(sessionId) → client.sendExtensionUiResponse。
    // SessionService 用 {} 占位构造，getRpcClient 返回 undefined → mock 返回带 sendExtensionUiResponse 的假 client。
    vi.spyOn(sessionService, 'getRpcClient').mockReturnValue({
      sendCommand: mockSendCommand,
      sendExtensionUiResponse: mockSendExtensionUiResponse,
      sendRaw: mockSendRaw,
    } as never)
    server.setServices(
      sessionService,
      new ConfigService('/tmp', new PiConfigStore()),
      new ModelService(new ModelApiDiscoverer()),
      {
        hostDialog: createHostDialogBundle(),
        extension: new ExtensionService({
          settingsDir: new PiConfigStore().getPiAgentDir(),
          installer: new NpmGitInstaller(),
          resolver: new ExtensionResolver({ settingsDir: new PiConfigStore().getPiAgentDir() }),
          extensionSettings: new PiExtensionSettings(new PiConfigStore().getPiAgentDir()),
        }),
      },
    )
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  // [2026-07-16] extension UI 超时已取消（confirm/select/input/editor/ask-user 统一不超时，
  // block 等待用户决策）。原「triggers default response after timeout」× 3 + 「clears all
  // timeouts for a session」共 4 个用例断言超时触发 sendExtensionUiResponse，行为已移除，
  // 测试随之删除。clearForSession 的 session 级清理由 bridge timeout exclusion 用例覆盖。

  it('does NOT trigger timeout if cleared by ui_response', () => {
    server.registerExtensionTimeout('sess-1', 'req-clear-1', 'confirm', {})

    server.clearExtensionTimeout('req-clear-1')

    vi.advanceTimersByTime(300_000)

    expect(mockSendExtensionUiResponse).not.toHaveBeenCalled()
  })

  it('notify method does not register timeout', () => {
    server.registerExtensionTimeout('sess-1', 'req-notify', 'notify', {})

    vi.advanceTimersByTime(300_000)

    expect(mockSendExtensionUiResponse).not.toHaveBeenCalled()
  })
})
