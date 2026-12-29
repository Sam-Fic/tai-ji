/** @real-impl src/infra/pi/message-converter.ts, src/infra/pi/pi-paths.ts, src/infra/pi/pi-protocol.ts, src/infra/pi/session-entry-mapper.ts, src/infra/pi/session-model-tail-read.ts, src/infra/pi/turn-index-scanner.ts, src/infra/pi/turn-index-types.ts, src/interfaces.ts, src/services/extension-service.ts, src/services/ports/config.ts, src/services/ports/extension-settings.ts, src/services/ports/installer.ts, src/services/ports/pi-engine.ts, src/services/ports/session.ts, src/services/preset-service.ts, src/services/session-history.ts, src/services/session/launch-params.ts, src/services/session/model-override-query.ts, src/services/session/session-internal.ts, src/services/session/session-lifecycle.ts, src/services/session/session-model-control.ts, src/services/session/session-model-guards.ts, src/services/session/session-state-projection.ts, src/services/session/subagent-engine-history.ts, src/services/session/turn-index-store.ts, src/services/session/types.ts, src/services/workspace/workspace-service.ts, src/utils/errors.ts, src/utils/history-reverse-read.ts, src/utils/path-utils.ts */
/**
 * session-history.part7.real.test.ts（gated）— P5 落盘产物（机械合入）。
 *
 * 来源 units（源文件只读，内容并入本文件）：
 * - src/services/session/__tests__/turn-index-store.test.ts
 * - src/services/session/__tests__/session-model-bundle.test.ts
 * - src/__tests__/model-switch-history.test.ts
 * - src/__tests__/subagent-engine-history.test.ts
 *
 * 合并说明：
 * - 跨目录来源（src/__tests__/）的相对 import / 动态 import / fixture 路径已按本目录重算。
 * - session-model-bundle 的文件级 mock（warmup-pi-slot / pi-paths.getSessionsDir /
 *   path-utils.expandHome）与其余来源互斥：pi-paths 与 path-utils mock 按 bundleMode 分流
 *   （缺省透传 actual），session-model-bundle 段 describe 的 beforeEach/afterEach 切换复位；
 *   subagent-engine-history 的 node:os homedir mock 空串透传 actual（其余段等价无 mock）。
 * - turn-index-store / session-model-bundle / model-switch-history 的顶层 hook / helper
 *   收进各自 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）。
 */

import * as fs from 'node:fs'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync, chmodSync } from 'node:fs'
import * as os from 'node:os'
import { tmpdir } from 'node:os'
import * as path from 'node:path'
import { dirname, join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi, afterAll, beforeAll, type MockInstance } from 'vitest'
import { parseTurnIndexContent, TURN_INDEX_VERSION } from '../../../infra/pi/turn-index-types.js'
import { scanTurnBoundariesForward, verifyTurnBoundaries } from '../../../infra/pi/turn-index-scanner.js'
import { TURN_INDEX_MEMORY_LIMIT, TURN_INDEX_TMP_SUFFIX, TurnIndexStore } from '../turn-index-store.js'
import type { IConfigService, IEventAdapter, IExtensionService } from '../../../interfaces.js'
import { ENGINE_MODEL_MISSING, MODEL_NOT_FOUND, PROVIDER_CREDENTIAL_MISSING, PROVIDER_INSTANCE_NOT_IN_SESSION, SESSION_ACTIVATE_FAILED, SESSION_NOT_FOUND } from '../../../utils/errors.js'
import { ExtensionService } from '../../extension-service.js'
import type { IConfigStore } from '../../ports/config.js'
import type { IExtensionSettings } from '../../ports/extension-settings.js'
import type { IInstaller, IExtensionResolver, DiscoveredExtension } from '../../ports/installer.js'
import type { IPiEngine, IProcessManager } from '../../ports/pi-engine.js'
import type { ISessionStore } from '../../ports/session.js'
import { PresetService, type PresetResolution, type PresetService as PresetServiceType } from '../../preset-service.js'
import type { WorkspaceService } from '../../workspace/workspace-service.js'
import { resolveSkillPaths, resolveExtensionPaths, resolveReplaceSystemPrompt, resolveEffectiveSystemPrompt, resolveAppendSystemPrompt, resolveLaunchPresetOptions, buildPresetFallbackEnv, buildPresetClientOptions, warnLaunchEffectiveMismatch } from '../launch-params.js'
import { createModelOverrideQuery } from '../model-override-query.js'
import type { ILifecycleSessionOps, ISessionRegisterDeps } from '../session-internal.js'
import { SessionLifecycle, setMigrationGate } from '../session-lifecycle.js'
import { SessionModelControl, classifyActivationError, isPiModelNotFoundError } from '../session-model-control.js'
import { isModelInRegistry, providerHasCredential } from '../session-model-guards.js'
import type { SessionReplicatedStates } from '../session-state-projection.js'
import type { IManagedSessionView, ScannedSession } from '../types.js'
import { PRESET_FALLBACK_ENV_KEYS, SUBAGENT_OUTCOME_PLACEHOLDER, type ProviderId, type SessionSummary, type ServerMessage, type Subagent } from '@taiji/shared'
import { SUBAGENT_EVENTS_SUFFIX, getSubagentRecordsDir, subagentEventsPath } from '@zhushanwen/subagent-core'
import { spawnSync } from 'node:child_process'
import { forEachReversedLineChunk } from '../../../utils/history-reverse-read.js'
import { findModelChangeBaselineBefore } from '../../../infra/pi/session-model-tail-read.js'
import { mapSessionEntries } from '../../../infra/pi/session-entry-mapper.js'
import { convertPiHistory, liftHistoryToEntries } from '../../../infra/pi/message-converter.js'
import { convertWindowEntries } from '../../../services/session-history.js'
import type { PiSessionEntry } from '../../../infra/pi/pi-protocol.js'
import { INTEGRATION_TESTS_ENABLED, INTEGRATION_TESTS_SKIP_REASON } from '../../../../../../test-guard/integration-gate.ts'
import { fileURLToPath } from 'node:url'
import { CONTROL_ENV_MAIN_SESSION_ID, CONTROL_ENV_SOCKET } from '@zhushanwen/subagent-engine-sdk'
import { DEFAULT_SUBAGENT_ENGINE, extractRecordEngine, readEngineSubagentHistory, disposeRuntimeEngineClients, resetRuntimeEngineWiringForTests, setRuntimeDiscoveryOptionsForTests } from '../../../services/session/subagent-engine-history.js'

const bundleMode = vi.hoisted(() => ({ value: false }))

// ── 合并 mock（bundleMode 分流：缺省透传 actual，session-model-bundle 段生效）────────

vi.mock('../warmup-pi-slot.js', () => {
  return {
    WARMUP_SLOT_SESSION_ID: 'warmup-pi-slot',
    WarmupPiSlot: class {
      take(): { kind: 'empty' } { return { kind: 'empty' } }
      warm(): void {}
    },
  }
})

vi.mock('../../../infra/pi/pi-paths.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../infra/pi/pi-paths.js')>()
  return { ...actual, getSessionsDir: () => (bundleMode.value ? sessionsDirMock.value : actual.getSessionsDir()) }
})

vi.mock('../../../utils/path-utils.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../utils/path-utils.js')>()
  return {
    ...actual,
    expandHome: (p: string) => (bundleMode.value ? expandHomeMock(p) : actual.expandHome(p)),
  }
})

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>()
  // ref.current 空串 = 未挂装置（其余来源节），透传真实 homedir；装置节 beforeEach 必设 ref
  return { ...actual, homedir: () => osHome.current || actual.homedir() }
})

// ======================================================================
// ← src/services/session/__tests__/turn-index-store.test.ts
// ======================================================================

describe('turn-index-store', () => {
  let root = ''
  let store: TurnIndexStore
  let warnSpy: MockInstance

  /** sessionId → turns.json 推导（测试注入：落 mkdtemp 根，不触 getDataDir 共享树）。 */
  const indexFileOf = (sessionId: string): string => join(root, sessionId, 'history-index', 'turns.json')

  /**
   * 扫描 port 生产同源装配（组合根 index.ts 同款同名函数简写——scanner 经构造注入后，
   * services 层不再 value import infra 实现，测试直 import infra 装配同源行为）。
   */
  const scanner = { scanTurnBoundariesForward, verifyTurnBoundaries }

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'turn-index-store-'))
    store = new TurnIndexStore({ indexFileOf, scanner })
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    warnSpy.mockRestore()
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  function userJson(id: string, content: string): string {
    return JSON.stringify({ type: 'message', id, message: { role: 'user', content } })
  }

  function otherJson(role: string, content: string): string {
    return JSON.stringify({ type: 'message', message: { role, content } })
  }

  function headJson(sid: string): string {
    return JSON.stringify({ type: 'session', id: sid })
  }

  function writeJsonl(sid: string, lines: string[]): string {
    const file = join(root, `${sid}.jsonl`)
    writeFileSync(file, lines.join('\n') + '\n')
    return file
  }

  function appendJsonl(file: string, lines: string[]): void {
    const existing = readFileSync(file, 'utf-8')
    writeFileSync(file, existing + lines.join('\n') + '\n')
  }

  function readPersisted(sid: string): string {
    return readFileSync(indexFileOf(sid), 'utf-8')
  }

  function expectPersistedOk(sid: string): Extract<ReturnType<typeof parseTurnIndexContent>, { ok: true }> {
    const parsed = parseTurnIndexContent(readPersisted(sid))
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) throw new Error('persisted turns.json failed guard — see preceding expect')
    return parsed
  }

  describe('首次建索引与落盘口径（§3.1 存储与格式）', () => {
    it('完整构建落盘：turns.json 逐字段符合设计（version / fileSize / mtimeMs / scannedOffset / turns）', async () => {
      const lines = [
        headJson('s1'),
        userJson('u1', 'first'),
        otherJson('assistant', 'reply-a'),
        userJson('u2', 'second'),
        otherJson('assistant', 'reply-b'),
      ]
      const file = writeJsonl('s1', lines)
      const snapshot = await store.ensureFresh('s1', file)
      expect(snapshot).not.toBeNull()
      const persisted = expectPersistedOk('s1')
      expect(persisted.index.version).toBe(TURN_INDEX_VERSION)
      const st = statSync(file)
      expect(persisted.index.fileSize).toBe(st.size)
      expect(persisted.index.mtimeMs).toBe(st.mtimeMs)
      expect(persisted.index.scannedOffset).toBe(st.size)
      expect(persisted.index.turns.map((t) => t.entryId)).toEqual(['u1', 'u2'])
      // budgetBytes 对齐尾读口径（边界行计入、不含换行）；byteLength 含换行、止于下一边界行首
      expect(persisted.index.turns[0]!.budgetBytes).toBe(
        Buffer.byteLength(lines[1]!, 'utf-8') + Buffer.byteLength(lines[2]!, 'utf-8'),
      )
      expect(persisted.index.turns[0]!.byteOffset + persisted.index.turns[0]!.byteLength).toBe(
        persisted.index.turns[1]!.byteOffset,
      )
      // 快照与落盘一致；紧凑序列化（无空白的 JSON.stringify 形态）
      expect(snapshot!.turns).toEqual(persisted.index.turns)
      expect(snapshot!.fileSize).toBe(persisted.index.fileSize)
      expect(snapshot!.scannedOffset).toBe(persisted.index.scannedOffset)
      expect(readPersisted('s1')).not.toContain(', ')
      expect(warnSpy).not.toHaveBeenCalled()
    })

    it('零 turn 合法落盘（仅 assistant 的文件）且走完整构建路径', async () => {
      const file = writeJsonl('s-empty', [headJson('s-empty'), otherJson('assistant', 'only')])
      const snapshot = await store.ensureFresh('s-empty', file)
      expect(snapshot!.turns).toEqual([])
      expect(snapshot!.scannedOffset).toBe(statSync(file).size)
      const persisted = expectPersistedOk('s-empty')
      expect(persisted.index.turns).toEqual([])
    })

    it('主文件 ENOENT 返回 null（空页语义），不写任何索引文件', async () => {
      const missing = join(root, 'missing.jsonl')
      expect(await store.ensureFresh('s-missing', missing)).toBeNull()
      expect(existsSync(indexFileOf('s-missing'))).toBe(false)
    })
  })

  describe('增量与失效（RL3 / RL2）', () => {
    it('残尾续扫：残尾不产 turn、落盘 scannedOffset < fileSize；补全后从原残尾起点续扫不重复不漏新', async () => {
      const base = [headJson('s-res'), userJson('u1', 'one'), otherJson('assistant', 'r1')]
      const u2Line = userJson('u2', 'two')
      const partial = u2Line.slice(0, 14)
      const file = join(root, 's-res.jsonl')
      writeFileSync(file, base.join('\n') + '\n' + partial)
      const first = await store.ensureFresh('s-res', file)
      expect(first!.turns.map((t) => t.entryId)).toEqual(['u1'])
      expect(first!.scannedOffset).toBeLessThan(statSync(file).size)
      // 补全残行 + 追加 assistant 行，重读：从残尾起点续扫，u2 恰好入账一次
      const full = base.join('\n') + '\n' + u2Line + '\n' + otherJson('assistant', 'r2') + '\n'
      writeFileSync(file, full)
      const second = await store.ensureFresh('s-res', file)
      expect(second!.turns.map((t) => t.entryId)).toEqual(['u1', 'u2'])
      expect(second!.turns[1]!.budgetBytes).toBe(
        Buffer.byteLength(u2Line, 'utf-8') + Buffer.byteLength(otherJson('assistant', 'r2'), 'utf-8'),
      )
      expect(second!.scannedOffset).toBe(Buffer.byteLength(full, 'utf-8'))
      // u1 的记录不被续扫改写
      expect(second!.turns[0]).toEqual(first!.turns[0]!)
    })

    it('追加续扫只更新内存不落盘：末 turn 长度同步延长，磁盘 turns.json 停留上次完整构建快照', async () => {
      const file = writeJsonl('s-append', [headJson('s-append'), userJson('u1', 'one'), otherJson('assistant', 'r1')])
      const first = await store.ensureFresh('s-append', file)
      const persistedBefore = readPersisted('s-append')
      const extra = otherJson('assistant', 'r1-extra')
      appendJsonl(file, [extra])
      const second = await store.ensureFresh('s-append', file)
      expect(second!.turns[0]!.budgetBytes).toBe(first!.turns[0]!.budgetBytes + Buffer.byteLength(extra, 'utf-8'))
      expect(second!.turns[0]!.byteLength).toBe(first!.turns[0]!.byteLength + Buffer.byteLength(extra, 'utf-8') + 1)
      // 写入点全集①：续扫不回写，磁盘字节不变
      expect(readPersisted('s-append')).toBe(persistedBefore)
    })

    it('size 不变而 mtime 变化按 touch 重建：分类计数 + 落盘刷新为新 stat 快照', async () => {
      const file = writeJsonl('s-touch', [headJson('s-touch'), userJson('u1', 'one'), otherJson('assistant', 'aaaa')])
      await store.ensureFresh('s-touch', file)
      // 同尺寸重写（等长替换内容）+ 显式设置新 mtime（确定性 touch 信号）
      writeFileSync(file, [headJson('s-touch'), userJson('u1', 'one'), otherJson('assistant', 'bbbb')].join('\n') + '\n')
      const future = new Date(Date.now() + 5000)
      utimesSync(file, future, future)
      const snapshot = await store.ensureFresh('s-touch', file)
      expect(snapshot!.mtimeMs).toBe(statSync(file).mtimeMs)
      const counters = store.getRebuildCounters('s-touch')!
      expect(counters.rebuilds.touch).toBe(1)
      expect(counters.rebuilds.mismatch).toBeUndefined()
      // touch 重建属完整重建：落盘刷新
      expect(expectPersistedOk('s-touch').index.mtimeMs).toBe(statSync(file).mtimeMs)
    })

    it('size 变小按 mismatch 全量重建：分类计数 + 落盘刷新为新文件形态', async () => {
      const file = writeJsonl('s-shrink', [headJson('s-shrink'), userJson('u1', 'one'), userJson('u2', 'two')])
      await store.ensureFresh('s-shrink', file)
      writeFileSync(file, [headJson('s-shrink'), userJson('u1', 'only')].join('\n') + '\n')
      const snapshot = await store.ensureFresh('s-shrink', file)
      expect(snapshot!.turns.map((t) => t.entryId)).toEqual(['u1'])
      expect(store.getRebuildCounters('s-shrink')!.rebuilds.mismatch).toBe(1)
      expect(expectPersistedOk('s-shrink').index.turns.map((t) => t.entryId)).toEqual(['u1'])
    })

    describe('rebuildAfterMismatch（实际 entryId 校验失败的重建承接，SI4）', () => {
      it('边界行被重写为非 user 对象后全量重建并刷新落盘', async () => {
        const file = writeJsonl('s-role', [headJson('s-role'), userJson('u1', 'one'), otherJson('assistant', 'r1')])
        await store.ensureFresh('s-role', file)
        writeFileSync(file, [headJson('s-role'), otherJson('assistant', 'impostor'), userJson('u2', 'later')].join('\n') + '\n')
        const snapshot = await store.rebuildAfterMismatch('s-role', file, 'verify failed: not-user-boundary at index 0')
        expect(snapshot!.turns.map((t) => t.entryId)).toEqual(['u2'])
        expect(store.getRebuildCounters('s-role')!.rebuilds.mismatch).toBe(1)
        expect(expectPersistedOk('s-role').index.turns.map((t) => t.entryId)).toEqual(['u2'])
        expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('not-user-boundary'))
      })

      it('边界行解析失败（残缺 JSON 重写）同样全量重建', async () => {
        const file = writeJsonl('s-parse', [headJson('s-parse'), userJson('u1', 'one')])
        await store.ensureFresh('s-parse', file)
        writeFileSync(file, '{broken json\n' + userJson('u9', 'still here') + '\n')
        const snapshot = await store.rebuildAfterMismatch('s-parse', file, 'verify failed: parse-failed at index 0')
        // 坏行不再是边界，后续合法 user 行开新 turn
        expect(snapshot!.turns.map((t) => t.entryId)).toEqual(['u9'])
        expect(store.getRebuildCounters('s-parse')!.rebuilds.mismatch).toBe(1)
      })
    })

    it('新实例读合法 sidecar 且 stat 不变：复用不重建（重启后读盘路径）', async () => {
      const file = writeJsonl('s-reuse', [headJson('s-reuse'), userJson('u1', 'one'), otherJson('assistant', 'r1')])
      const builder = new TurnIndexStore({ indexFileOf, scanner })
      const built = await builder.ensureFresh('s-reuse', file)
      const reader = new TurnIndexStore({ indexFileOf, scanner })
      const snapshot = await reader.ensureFresh('s-reuse', file)
      expect(snapshot!.turns).toEqual(built!.turns)
      const counters = reader.getRebuildCounters('s-reuse')!
      expect(counters.reads).toBe(1)
      expect(counters.rebuilds.corrupted).toBeUndefined()
      expect(counters.rebuilds.touch).toBeUndefined()
      expect(warnSpy).not.toHaveBeenCalled()
    })

    it('sidecar 版本不支持按 unsupported-version 分类重建并按当前版本重新落盘', async () => {
      const file = writeJsonl('s-ver', [headJson('s-ver'), userJson('u1', 'one')])
      const builder = new TurnIndexStore({ indexFileOf, scanner })
      await builder.ensureFresh('s-ver', file)
      mkdirSync(dirname(indexFileOf('s-ver')), { recursive: true })
      writeFileSync(indexFileOf('s-ver'), JSON.stringify({ version: 99, fileSize: 1, mtimeMs: 0, scannedOffset: 0, turns: [] }))
      const reader = new TurnIndexStore({ indexFileOf, scanner })
      const snapshot = await reader.ensureFresh('s-ver', file)
      expect(snapshot!.turns.map((t) => t.entryId)).toEqual(['u1'])
      expect(reader.getRebuildCounters('s-ver')!.rebuilds['unsupported-version']).toBe(1)
      expect(expectPersistedOk('s-ver').index.version).toBe(TURN_INDEX_VERSION)
    })

    it.each([
      ['顶层非 object', '[1,2]'],
      ['非 JSON 文本', 'not-json-at-all'],
      ['scannedOffset 越出文件', JSON.stringify({ version: 1, fileSize: 1, mtimeMs: 0, scannedOffset: 5, turns: [] })],
      ['turns 元素字段非法', JSON.stringify({ version: 1, fileSize: 9, mtimeMs: 0, scannedOffset: 9, turns: [{ entryId: '', byteOffset: 0, byteLength: 0, budgetBytes: 0 }] })],
      ['byteOffset 非严格递增', JSON.stringify({ version: 1, fileSize: 9, mtimeMs: 0, scannedOffset: 9, turns: [{ entryId: 'a', byteOffset: 5, byteLength: 1, budgetBytes: 1 }, { entryId: 'b', byteOffset: 5, byteLength: 1, budgetBytes: 1 }] })],
      ['turns 非数组', JSON.stringify({ version: 1, fileSize: 0, mtimeMs: 0, scannedOffset: 0, turns: 'nope' })],
    ])('sidecar 结构损坏（%s）按 corrupted 分类重建并恢复落盘', async (_label, raw) => {
      const file = writeJsonl('s-corrupt', [headJson('s-corrupt'), userJson('u1', 'one')])
      const builder = new TurnIndexStore({ indexFileOf, scanner })
      await builder.ensureFresh('s-corrupt', file)
      writeFileSync(indexFileOf('s-corrupt'), raw)
      const reader = new TurnIndexStore({ indexFileOf, scanner })
      const snapshot = await reader.ensureFresh('s-corrupt', file)
      expect(snapshot!.turns.map((t) => t.entryId)).toEqual(['u1'])
      expect(reader.getRebuildCounters('s-corrupt')!.rebuilds.corrupted).toBe(1)
      expect(expectPersistedOk('s-corrupt').index.turns.map((t) => t.entryId)).toEqual(['u1'])
    })
  })

  describe('残留处置与生命周期（RL5）', () => {
    it('turns.json 缺失而 .tmp 残留时视为无索引：正常构建提交并覆盖残留', async () => {
      const file = writeJsonl('s-tmp', [headJson('s-tmp'), userJson('u1', 'one')])
      mkdirSync(dirname(indexFileOf('s-tmp')), { recursive: true })
      writeFileSync(indexFileOf('s-tmp') + TURN_INDEX_TMP_SUFFIX, 'crash residue')
      const snapshot = await store.ensureFresh('s-tmp', file)
      expect(snapshot).not.toBeNull()
      expect(expectPersistedOk('s-tmp').index.turns.map((t) => t.entryId)).toEqual(['u1'])
      expect(existsSync(indexFileOf('s-tmp') + TURN_INDEX_TMP_SUFFIX)).toBe(false)
    })

    it('onSessionDeleted 后 ensureFresh 返回 null 且无写回（取消标记拒绝无 await 提交段）', async () => {
      const file = writeJsonl('s-del', [headJson('s-del'), userJson('u1', 'one')])
      store.onSessionDeleted('s-del')
      expect(await store.ensureFresh('s-del', file)).toBeNull()
      expect(existsSync(indexFileOf('s-del'))).toBe(false)
      expect(existsSync(indexFileOf('s-del') + TURN_INDEX_TMP_SUFFIX)).toBe(false)
      expect(await store.rebuildAfterMismatch('s-del', file, 'post-delete verify')).toBeNull()
    })

    it('在途构建期间真删除：提交段复检取消标记拒绝写回，请求按空页收尾', async () => {
      const file = writeJsonl('s-race', [headJson('s-race'), userJson('u1', 'one')])
      const pending = store.ensureFresh('s-race', file)
      // 同步落标记：提交段的复检在 await 链之后执行，必然晚于本调用（构造性时序）
      store.onSessionDeleted('s-race')
      expect(await pending).toBeNull()
      expect(existsSync(indexFileOf('s-race'))).toBe(false)
      expect(existsSync(indexFileOf('s-race') + TURN_INDEX_TMP_SUFFIX)).toBe(false)
    })

    it('onSessionDisposed 只清内存不取消读取：构建照常完成并落盘', async () => {
      const file = writeJsonl('s-dispose', [headJson('s-dispose'), userJson('u1', 'one')])
      const pending = store.ensureFresh('s-dispose', file)
      store.onSessionDisposed('s-dispose')
      const snapshot = await pending
      expect(snapshot).not.toBeNull()
      expect(expectPersistedOk('s-dispose').index.turns.map((t) => t.entryId)).toEqual(['u1'])
      expect(store.hasMemoryIndex('s-dispose')).toBe(true)
    })

    it('落盘失败只损失加速能力：快照仍由内存返回且 warn 含恢复动作', async () => {
      const blocker = join(root, 'blocker')
      writeFileSync(blocker, 'occupied by a regular file')
      const file = writeJsonl('s-nowrite', [headJson('s-nowrite'), userJson('u1', 'one')])
      // indexFileOf 落在普通文件之下 → mkdir/write 必失败
      const blocked = new TurnIndexStore({ indexFileOf: () => join(blocker, 'history-index', 'turns.json'), scanner })
      const snapshot = await blocked.ensureFresh('s-nowrite', file)
      expect(snapshot).not.toBeNull()
      expect(snapshot!.turns.map((t) => t.entryId)).toEqual(['u1'])
      expect(blocked.hasMemoryIndex('s-nowrite')).toBe(true)
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('恢复动作'))
    })
  })

  describe('内存 LRU 与在途合并', () => {
    it('LRU 上限 8：第 9 个会话驱逐最旧条目', async () => {
      const files = new Map<string, string>()
      for (let i = 0; i < TURN_INDEX_MEMORY_LIMIT; i++) {
        const sid = `s-lru-${i}`
        files.set(sid, writeJsonl(sid, [headJson(sid), userJson('u1', 'one')]))
      }
      for (const [sid, file] of files) await store.ensureFresh(sid, file)
      expect(store.getMemoryCachedCount()).toBe(TURN_INDEX_MEMORY_LIMIT)
      expect(store.hasMemoryIndex('s-lru-0')).toBe(true)
      files.set('s-lru-9', writeJsonl('s-lru-9', [headJson('s-lru-9'), userJson('u1', 'one')]))
      await store.ensureFresh('s-lru-9', files.get('s-lru-9')!)
      expect(store.getMemoryCachedCount()).toBe(TURN_INDEX_MEMORY_LIMIT)
      expect(store.hasMemoryIndex('s-lru-0')).toBe(false)
      expect(store.hasMemoryIndex('s-lru-1')).toBe(true)
    })

    it('内存命中时不读 sidecar（stat 未变直接复用，坏落盘文件被无视）', async () => {
      const file = writeJsonl('s-hit', [headJson('s-hit'), userJson('u1', 'one')])
      await store.ensureFresh('s-hit', file)
      writeFileSync(indexFileOf('s-hit'), 'corrupted garbage')
      const snapshot = await store.ensureFresh('s-hit', file)
      expect(snapshot!.turns.map((t) => t.entryId)).toEqual(['u1'])
      expect(store.getRebuildCounters('s-hit')!.rebuilds.corrupted).toBeUndefined()
    })

    it('并发 ensureFresh 合并在途编排：两次调用同一结果，reads 只计一次', async () => {
      const file = writeJsonl('s-inflight', [headJson('s-inflight'), userJson('u1', 'one')])
      const [a, b] = await Promise.all([store.ensureFresh('s-inflight', file), store.ensureFresh('s-inflight', file)])
      expect(a).toEqual(b)
      expect(store.getRebuildCounters('s-inflight')!.reads).toBe(1)
    })
  })
})

const sessionsDirMock = vi.hoisted(() => ({ value: '/mock/not-yet-initialized' }))

const expandHomeMock = vi.hoisted(() => vi.fn((p: string) => p))

// ======================================================================
// ← src/services/session/__tests__/session-model-bundle.test.ts
// ======================================================================

describe('session-model-bundle', () => {
  beforeEach(() => {
    bundleMode.value = true
  })
  afterEach(() => {
    bundleMode.value = false
  })

  // 机械合并产物（同目录合并，vi.mock 相对路径不变）；源文件见各节横幅。重名顶层标识符已加 _mN 后缀。

  // ======================================================================
  // ← src/services/session/__tests__/session-model-control.test.ts
  // ======================================================================

  /** 可变 session 视图（断言直写双派生视图）。 */
  function makeSession(): { modelId: string; thinkingLevel: string } & IManagedSessionView {
    return { modelId: 'old/provider-old', thinkingLevel: 'medium' } as unknown as IManagedSessionView & { modelId: string; thinkingLevel: string }
  }

  interface FixtureOptions {  // oe-exempt:20261027:test:
    getStateImpl?: () => Promise<unknown>
    /** session 视图返回（默认 makeSession()）。 */
    session?: unknown
    /** 激活后 Map 仍无条目（内部不变量破坏用例）。 */
    noSession?: boolean
    /** ensureActive 实现（默认立即返回存活 client）。 */
    ensureActiveImpl?: () => Promise<IPiEngine>
    isModelRegistered?: (provider: string, modelId: string) => boolean
    hasProviderCredential?: (provider: string) => boolean
    /** 快照刷新结果覆盖（自愈链用例用；默认返回 refreshed）。 */
    refreshModelSnapshotImpl?: () => Promise<{ kind: 'refreshed' } | { kind: 'channel-missing' } | { kind: 'failed'; message: string }>
    /** provider 是否为 provider 实例（provider-instances K1 分型；缺省非实例）。 */
    isProviderInstance?: (provider: string) => boolean
  }

  function makeFixture(optsOrGetState: FixtureOptions | (() => Promise<unknown>) = {}) {
    // 兼容两种调用风格：对象选项 / 直接传 getState 实现（既有用例写法）
    const opts: FixtureOptions = typeof optsOrGetState === 'function'
      ? { getStateImpl: optsOrGetState }
      : optsOrGetState
    const session = opts.noSession ? undefined : (opts.session ?? makeSession())
    // message-domain 单快照改造：modelId + thinkingLevel 合并 scalars 单快照实例（stub 形态对齐 session-model-virtual.test.ts）
    const markDirty = { scalars: vi.fn(), usage: vi.fn() }
    const states = { scalars: { markDirty: markDirty.scalars }, usage: { markDirty: markDirty.usage } } as unknown as SessionReplicatedStates
    const client = {
      setModel: vi.fn(async () => undefined),
      setThinkingLevel: vi.fn(async () => undefined),
      getState: vi.fn(async () => ({ model: { id: 'effective-m', provider: 'p2' }, thinkingLevel: 'high' } as unknown)),
      exited: false,
    }
    if (opts.getStateImpl) client.getState.mockImplementation(opts.getStateImpl)
    const ensureActive = vi.fn(opts.ensureActiveImpl ?? (async () => client as unknown as IPiEngine))
    const syncTraceEntries = vi.fn()
    const refreshModelSnapshot = vi.fn(opts.refreshModelSnapshotImpl ?? (async () => ({ kind: 'refreshed' as const })))
    const control = new SessionModelControl({
      getSession: vi.fn(() => session as IManagedSessionView),
      getReplicatedStates: vi.fn(() => states),
      syncTraceEntries,
      ensureActive,
      isModelRegistered: opts.isModelRegistered ?? (() => true),
      hasProviderCredential: opts.hasProviderCredential ?? (() => true),
      // provider-instances K1：实例分型判据（缺省非实例）
      isProviderInstance: opts.isProviderInstance ?? (() => false),
      // U3/D9 ②：路由条目分支的扩展装载态（本文件用例不触及聚合 provider，恒已装载）
      isRouteExtensionLoadable: () => true,
      refreshModelSnapshot,
    })
    return { control, session: session as { modelId: string; thinkingLevel: string }, markDirty, client, syncTraceEntries, ensureActive, refreshModelSnapshot }
  }

  // wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
  describe('session-model-control', () => {
  describe('switchModel — 激活前置（U2/D5）', () => {
    it('回收态（session 不在 Map 的等价形态：getSession 先空后非空）仍先 ensureActive 再 setModel', async () => {
      const { control, client, ensureActive, session, markDirty } = makeFixture()
      const result = await control.switchModel('s1', 'p1' as ProviderId, 'requested-m')
      expect(ensureActive).toHaveBeenCalledWith('s1')
      // 顺序：激活先于 set RPC（激活是 set 的前置，不再有「无 client → 假成功」早退）
      expect(ensureActive.mock.invocationCallOrder[0]).toBeLessThan(client.setModel.mock.invocationCallOrder[0])
      expect(result).toBe('p2/effective-m')
      expect(session.modelId).toBe('p2/effective-m')
      expect(markDirty.scalars).toHaveBeenCalledTimes(1)
    })

    it('ensureActive 无码失败 → 包 SESSION_ACTIVATE_FAILED，零 set RPC 零失效', async () => {
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
      try {
        const fixture = makeFixture({
          ensureActiveImpl: async () => { throw new Error('Restore succeeded but client not available') },
        })
        await expect(fixture.control.switchModel('s1', 'p1' as ProviderId, 'm'))
          .rejects.toMatchObject({ code: SESSION_ACTIVATE_FAILED })
        expect(fixture.client.setModel).not.toHaveBeenCalled()
        expect(fixture.markDirty.scalars).not.toHaveBeenCalled()
        expect(fixture.session.modelId).toBe('old/provider-old')
      } finally {
        errors.mockRestore()
      }
    })

    it('ensureActive 既有码（SESSION_NOT_FOUND）原样透传，不重包', async () => {
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
      try {
        const fixture = makeFixture({
          ensureActiveImpl: async () => {
            const e = new Error('session file not found') as Error & { code: string }
            e.code = SESSION_NOT_FOUND
            throw e
          },
        })
        await expect(fixture.control.switchModel('s1', 'p1' as ProviderId, 'm'))
          .rejects.toMatchObject({ code: SESSION_NOT_FOUND, message: 'session file not found' })
      } finally {
        errors.mockRestore()
      }
    })

    it('激活返回已死 client（exited）→ SESSION_ACTIVATE_FAILED，不把死 client 交给 set RPC', async () => {
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
      try {
        const fixture = makeFixture()
        ;(fixture.client as { exited: boolean }).exited = true
        await expect(fixture.control.switchModel('s1', 'p1' as ProviderId, 'm'))
          .rejects.toMatchObject({ code: SESSION_ACTIVATE_FAILED })
        expect(fixture.client.setModel).not.toHaveBeenCalled()
      } finally {
        errors.mockRestore()
      }
    })

    it('激活成功但 Map 仍无条目（内部不变量破坏）→ SESSION_ACTIVATE_FAILED，不静默', async () => {
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
      try {
        const fixture = makeFixture({ noSession: true })
        await expect(fixture.control.switchModel('s1', 'p1' as ProviderId, 'm'))
          .rejects.toMatchObject({ code: SESSION_ACTIVATE_FAILED })
        expect(fixture.client.setModel).not.toHaveBeenCalled()
      } finally {
        errors.mockRestore()
      }
    })
  })
  describe('switchModel — Model not found 三型分型（U2/§3.4）', () => {
    const piError = (): Error => new Error('Model not found: p1/m')

    async function expectCode(opts: FixtureOptions, code: string): Promise<void> {
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
      try {
        const fixture = makeFixture(opts)
        ;(fixture.client.setModel as ReturnType<typeof vi.fn>).mockRejectedValue(piError())
        await expect(fixture.control.switchModel('s1', 'p1' as ProviderId, 'm')).rejects.toMatchObject({ code })
        expect(fixture.markDirty.scalars).not.toHaveBeenCalled()
      } finally {
        errors.mockRestore()
      }
    }

    it('模型不在 taiji 注册表 → MODEL_NOT_FOUND', async () => {
      await expectCode({ isModelRegistered: () => false }, MODEL_NOT_FOUND)
    })

    it('模型在注册表、provider 无凭据 → PROVIDER_CREDENTIAL_MISSING', async () => {
      await expectCode({ isModelRegistered: () => true, hasProviderCredential: () => false }, PROVIDER_CREDENTIAL_MISSING)
    })

    it('模型在注册表、凭据齐备 → ENGINE_MODEL_MISSING（快照未同步或配置坏，双因文案）', async () => {
      await expectCode({ isModelRegistered: () => true, hasProviderCredential: () => true }, ENGINE_MODEL_MISSING)
    })

    it('模型属于 provider 实例、凭据齐备 → PROVIDER_INSTANCE_NOT_IN_SESSION（运行中新增实例：恢复路径 = 新建会话，不落「稍等重试」双因文案）', async () => {
      await expectCode({ isModelRegistered: () => true, hasProviderCredential: () => true, isProviderInstance: () => true }, PROVIDER_INSTANCE_NOT_IN_SESSION)
    })

    it('实例无凭据时仍落 PROVIDER_CREDENTIAL_MISSING（凭据分型先于实例分型）', async () => {
      await expectCode({ isModelRegistered: () => true, hasProviderCredential: () => false, isProviderInstance: () => true }, PROVIDER_CREDENTIAL_MISSING)
    })

    it('非 Model not found 文本错误原样透传（不吞不重包）', async () => {
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
      try {
        const fixture = makeFixture()
        ;(fixture.client.setModel as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('rpc transport down'))
        await expect(fixture.control.switchModel('s1', 'p1' as ProviderId, 'm')).rejects.toThrow('rpc transport down')
      } finally {
        errors.mockRestore()
      }
    })

    it('判定函数单测：前缀匹配 + 激活分型（导出清单，供 PS 探针与上层复用）', () => {
      expect(isPiModelNotFoundError(new Error('Model not found: a/b'))).toBe(true)
      expect(isPiModelNotFoundError(new Error('modelX not found'))).toBe(false)
      const passthrough = Object.assign(new Error('x'), { code: SESSION_NOT_FOUND })
      expect(classifyActivationError(passthrough, 's1')).toBe(passthrough)
      expect((classifyActivationError(new Error('boom'), 's1') as { code: string }).code).toBe(SESSION_ACTIVATE_FAILED)
    })
  })
  describe('switchModel — 快照自愈（刷新 + 重试一次）', () => {
    const piModelNotFound = (): Error => new Error('Model not found: p1/m')

    it('首次 Model not found（注册表有 + 凭据齐备）→ 刷新一次 + 重试成功', async () => {
      const logs: unknown[] = []
      const fixture = makeFixture()
      const setModel = fixture.client.setModel as ReturnType<typeof vi.fn>
      setModel
        .mockRejectedValueOnce(piModelNotFound())
        .mockResolvedValueOnce(undefined)

      await expect(fixture.control.switchModel('s1', 'p1' as ProviderId, 'm')).resolves.toBe('p2/effective-m')

      expect(setModel).toHaveBeenCalledTimes(2)
      expect(fixture.refreshModelSnapshot).toHaveBeenCalledTimes(1)
      // 自愈成功 = 正常收尾（scalars/usage 失效 + 直写生效值）
      expect(fixture.markDirty.scalars).toHaveBeenCalledTimes(1)
      expect(fixture.session.modelId).toBe('p2/effective-m')
      expect(logs).toEqual([])
    })

    it('刷新后仍 Model not found → 恰重试一次（不循环），错误由第二次分型产出', async () => {
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
      try {
        const fixture = makeFixture()
        const setModel = fixture.client.setModel as ReturnType<typeof vi.fn>
        setModel.mockRejectedValue(piModelNotFound())

        await expect(fixture.control.switchModel('s1', 'p1' as ProviderId, 'm')).rejects.toMatchObject({
          code: ENGINE_MODEL_MISSING,
        })
        // 只能两次：首次 + 一次重试
        expect(setModel).toHaveBeenCalledTimes(2)
        expect(fixture.refreshModelSnapshot).toHaveBeenCalledTimes(1)
        // 失败路径不失效（pi 侧未生效，实例保持旧快照）
        expect(fixture.markDirty.scalars).not.toHaveBeenCalled()
      } finally {
        errors.mockRestore()
      }
    })

    it('模型不在 taiji 注册表（MODEL_NOT_FOUND）→ 不刷新、不重试', async () => {
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
      try {
        const fixture = makeFixture({ isModelRegistered: () => false })
        const setModel = fixture.client.setModel as ReturnType<typeof vi.fn>
        setModel.mockRejectedValue(piModelNotFound())

        await expect(fixture.control.switchModel('s1', 'p1' as ProviderId, 'm')).rejects.toMatchObject({
          code: MODEL_NOT_FOUND,
        })
        expect(setModel).toHaveBeenCalledTimes(1)
        expect(fixture.refreshModelSnapshot).not.toHaveBeenCalled()
      } finally {
        errors.mockRestore()
      }
    })

    it('凭据缺失（非 Model not found 文本）→ 不刷新、不重试', async () => {
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
      try {
        const fixture = makeFixture()
        const setModel = fixture.client.setModel as ReturnType<typeof vi.fn>
        setModel.mockRejectedValue(new Error('No API key for p1/m'))

        await expect(fixture.control.switchModel('s1', 'p1' as ProviderId, 'm')).rejects.toMatchObject({
          code: PROVIDER_CREDENTIAL_MISSING,
        })
        expect(setModel).toHaveBeenCalledTimes(1)
        expect(fixture.refreshModelSnapshot).not.toHaveBeenCalled()
      } finally {
        errors.mockRestore()
      }
    })

    it('聚合路由条目 → 不走快照自愈（成因是路由扩展装载/会话内注册，另有专用文案）', async () => {
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
      try {
        const fixture = makeFixture()
        const setModel = fixture.client.setModel as ReturnType<typeof vi.fn>
        setModel.mockRejectedValue(new Error('Model not found: aggregation/route-a'))

        await expect(
          fixture.control.switchModel('s1', 'aggregation' as ProviderId, 'route-a'),
        ).rejects.toMatchObject({ code: 'AGGREGATION_ROUTE_NOT_IN_SESSION' })
        expect(setModel).toHaveBeenCalledTimes(1)
        expect(fixture.refreshModelSnapshot).not.toHaveBeenCalled()
      } finally {
        errors.mockRestore()
      }
    })

    it('provider 实例条目 → 不走快照自愈（实例注册仅 session_start 通道，刷新结构性救不了，另有专用文案）', async () => {
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
      try {
        const fixture = makeFixture({
          isModelRegistered: () => true,
          hasProviderCredential: () => true,
          isProviderInstance: () => true,
        })
        const setModel = fixture.client.setModel as ReturnType<typeof vi.fn>
        setModel.mockRejectedValue(new Error('Model not found: inst-p/m'))

        await expect(fixture.control.switchModel('s1', 'inst-p' as ProviderId, 'm')).rejects.toMatchObject({
          code: PROVIDER_INSTANCE_NOT_IN_SESSION,
        })
        // 不烧自愈预算：零刷新、零重试，直接落 PROVIDER_INSTANCE_NOT_IN_SESSION 专用文案
        expect(setModel).toHaveBeenCalledTimes(1)
        expect(fixture.refreshModelSnapshot).not.toHaveBeenCalled()
      } finally {
        errors.mockRestore()
      }
    })

    it('刷新通道不可用（extension-missing）→ 不重试，保留首次错误的分型', async () => {
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
      try {
        const fixture = makeFixture({ refreshModelSnapshotImpl: async () => ({ kind: 'channel-missing' as const }) })
        const setModel = fixture.client.setModel as ReturnType<typeof vi.fn>
        setModel.mockRejectedValue(piModelNotFound())

        await expect(fixture.control.switchModel('s1', 'p1' as ProviderId, 'm')).rejects.toMatchObject({
          code: ENGINE_MODEL_MISSING,
        })
        // 通道没装 = 重试无意义（重试必然同样失败，只是把延迟翻倍）
        expect(setModel).toHaveBeenCalledTimes(1)
        expect(fixture.refreshModelSnapshot).toHaveBeenCalledTimes(1)
      } finally {
        errors.mockRestore()
      }
    })

    it('刷新失败（failed）→ 不重试，保留首次错误的分型', async () => {
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
      try {
        const fixture = makeFixture({
          refreshModelSnapshotImpl: async () => ({ kind: 'failed' as const, message: 'transport down' }),
        })
        const setModel = fixture.client.setModel as ReturnType<typeof vi.fn>
        setModel.mockRejectedValue(piModelNotFound())

        await expect(fixture.control.switchModel('s1', 'p1' as ProviderId, 'm')).rejects.toMatchObject({
          code: ENGINE_MODEL_MISSING,
        })
        expect(setModel).toHaveBeenCalledTimes(1)
      } finally {
        errors.mockRestore()
      }
    })

    it('自愈成功后走完整收尾链（trace 补充拉取照常触发）', async () => {
      const fixture = makeFixture()
      const setModel = fixture.client.setModel as ReturnType<typeof vi.fn>
      setModel.mockRejectedValueOnce(piModelNotFound()).mockResolvedValueOnce(undefined)

      await fixture.control.switchModel('s1', 'p1' as ProviderId, 'm')

      expect(fixture.syncTraceEntries).toHaveBeenCalledWith('s1', 'set_model')
      expect(fixture.markDirty.usage).toHaveBeenCalledTimes(1)
      expect(fixture.markDirty.scalars).toHaveBeenCalledTimes(1)
    })

    it('同 session 并发切换串行化（刷新副作用不交错，各自拿到自己的结果）', async () => {
      let releaseFirst: (() => void) | undefined
      const fixture = makeFixture()
      const setModel = fixture.client.setModel as ReturnType<typeof vi.fn>
      setModel
        .mockImplementationOnce(() => new Promise<void>((resolve) => { releaseFirst = resolve }))
        .mockResolvedValue(undefined)

      const first = fixture.control.switchModel('s1', 'p1' as ProviderId, 'm1')
      const second = fixture.control.switchModel('s1', 'p1' as ProviderId, 'm2')

      // 第二笔必须等第一笔落定才开始 setModel（否则刷新会交错）。
      // 注意 activate() 是异步链，setModel 不会在微任务首拍即被调——用条件轮询等它落地。
      await vi.waitFor(() => expect(setModel).toHaveBeenCalledTimes(1), { interval: 1 })

      releaseFirst?.()
      await expect(first).resolves.toBe('p2/effective-m')
      await expect(second).resolves.toBe('p2/effective-m')
      expect(setModel).toHaveBeenCalledTimes(2)
    })

    it('同 session ≥3 深并发切换严格串行（循环重读 Map，排队方不并发续跑）', async () => {
      const fixture = makeFixture()
      const setModel = fixture.client.setModel as ReturnType<typeof vi.fn>
      let inFlight = 0
      let maxConcurrent = 0
      let releaseFirst: (() => void) | undefined
      setModel.mockImplementation(async () => {
        inFlight++
        maxConcurrent = Math.max(maxConcurrent, inFlight)
        if (!releaseFirst) {
          // 首笔挂起，制造 B、C 同拍捕获同一个 previous 的深排队窗口
          await new Promise<void>((resolve) => { releaseFirst = resolve })
        }
        inFlight--
      })

      const first = fixture.control.switchModel('s1', 'p1' as ProviderId, 'a')
      const second = fixture.control.switchModel('s1', 'p1' as ProviderId, 'b')
      const third = fixture.control.switchModel('s1', 'p1' as ProviderId, 'c')

      await vi.waitFor(() => expect(setModel).toHaveBeenCalledTimes(1), { interval: 1 })
      releaseFirst?.()
      await expect(first).resolves.toBeDefined()
      await expect(second).resolves.toBeDefined()
      await expect(third).resolves.toBeDefined()
      expect(setModel).toHaveBeenCalledTimes(3)
      // 任意时刻最多一笔在飞 = 深排队不并发（单次快照读实现下 B、C 会同拍续跑，此值变 2）
      expect(maxConcurrent).toBe(1)
    })

    it('前一笔切换失败不污染后一笔（排队方按自己的参数重跑）', async () => {
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
      try {
        const fixture = makeFixture({ isModelRegistered: () => false })
        const setModel = fixture.client.setModel as ReturnType<typeof vi.fn>
        setModel.mockRejectedValue(piModelNotFound())

        const first = fixture.control.switchModel('s1', 'p1' as ProviderId, 'bad')
        const second = fixture.control.switchModel('s1', 'p1' as ProviderId, 'also-bad')

        await expect(first).rejects.toMatchObject({ code: MODEL_NOT_FOUND })
        await expect(second).rejects.toMatchObject({ code: MODEL_NOT_FOUND })
        expect(setModel).toHaveBeenCalledTimes(2)
      } finally {
        errors.mockRestore()
      }
    })
  })

  describe('switchModel — 回执与失效（既有语义）', () => {
    it('回执普查：pattern 换模时返回/直写 get_state 生效值（≠ 请求值）+ scalars/usage 失效 + trace 补充拉取', async () => {
      const { control, session, markDirty, syncTraceEntries, client } = makeFixture()
      const result = await control.switchModel('s1', 'p1' as ProviderId, 'requested-m')
      expect(client.setModel).toHaveBeenCalledWith('p1', 'requested-m')
      expect(result).toBe('p2/effective-m')
      expect(session.modelId).toBe('p2/effective-m')
      expect(markDirty.scalars).toHaveBeenCalledTimes(1)
      expect(markDirty.usage).toHaveBeenCalledTimes(1)
      expect(syncTraceEntries).toHaveBeenCalledWith('s1', 'set_model')
    })

    it('get_state 读回失败：fallback 请求值（不反噬主链路），失效仍发 + 警告行（S2 断言依赖）', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      try {
        const { control, session, markDirty } = makeFixture(async () => { throw new Error('state rpc down') })
        const result = await control.switchModel('s1', 'p1' as ProviderId, 'requested-m')
        expect(result).toBe('p1/requested-m')
        expect(session.modelId).toBe('p1/requested-m')
        expect(markDirty.scalars).toHaveBeenCalledTimes(1)
        expect(warn.mock.calls.some((c) => String(c[0]).includes('switchModel get_state read-back failed'))).toBe(true)
      } finally {
        warn.mockRestore()
      }
    })

    it('setModel 非分型 RPC 失败：不失效不直写（pi 侧未生效，实例保持旧快照）', async () => {
      const error = vi.spyOn(console, 'error').mockImplementation(() => {})
      try {
        const fixture = makeFixture()
        ;(fixture.client.setModel as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('rpc fail'))
        await expect(fixture.control.switchModel('s1', 'p1' as ProviderId, 'm')).rejects.toThrow('rpc fail')
        expect(fixture.markDirty.scalars).not.toHaveBeenCalled()
        expect(fixture.markDirty.usage).not.toHaveBeenCalled()
        expect(fixture.syncTraceEntries).not.toHaveBeenCalled()
        expect(fixture.session.modelId).toBe('old/provider-old')
      } finally {
        error.mockRestore()
      }
    })
  })
  describe('setThinkingLevel — 同激活语义（U2/D7）', () => {
    it('钳制读回：返回 get_state 生效值并直写 session.thinkingLevel + trace 补充拉取', async () => {
      const { control, session, syncTraceEntries, ensureActive } = makeFixture(async () => ({ thinkingLevel: 'high' }))
      const result = await control.setThinkingLevel('s1', 'max')
      expect(ensureActive).toHaveBeenCalledWith('s1')
      expect(result).toBe('high')
      expect(session.thinkingLevel).toBe('high')
      expect(syncTraceEntries).toHaveBeenCalledWith('s1', 'set_thinking_level')
    })

    it('get_state thinkingLevel 非 string：fallback 请求值', async () => {
      const { control, session } = makeFixture(async () => ({ thinkingLevel: undefined }))
      const result = await control.setThinkingLevel('s1', 'low')
      expect(result).toBe('low')
      expect(session.thinkingLevel).toBe('low')
    })

    it('无活跃进程不再「请求值兜底 + 直写」假成功 → 激活失败显性化', async () => {
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
      try {
        const fixture = makeFixture({
          ensureActiveImpl: async () => { throw new Error('no client') },
        })
        await expect(fixture.control.setThinkingLevel('s1', 'medium'))
          .rejects.toMatchObject({ code: SESSION_ACTIVATE_FAILED })
        expect(fixture.session.thinkingLevel).toBe('medium') // 未被本方法改写（保持原值）
        expect(fixture.client.setThinkingLevel).not.toHaveBeenCalled()
      } finally {
        errors.mockRestore()
      }
    })
  })
  });

  // ======================================================================
  // ← src/services/session/__tests__/session-model-guards.test.ts
  // ======================================================================

  /** 被测函数消费的最小 provider 形态（ProviderInfo 的子集，避免构造无关字段）。 */
  interface ProviderStub {  // oe-exempt:20261027:test:
    id: string
    models?: Array<{ id: string }>
    apiKeySet?: boolean
    authMethod?: 'api_key' | 'oauth' | 'env_var' | 'ambient'
  }

  /**
   * 最小 configService stub——只实装被测函数消费的 listProviders()。
   * IConfigService 是大型接口，测试只注入单一依赖范围（与消费方测试的注入风格一致）。
   */
  function makeConfigService(
    providers: ProviderStub[],
    listProvidersImpl?: () => ProviderStub[],
  ): IConfigService {
    return {
      listProviders: listProvidersImpl ?? (() => providers),
    } as unknown as IConfigService
  }

  /** console.warn spy 集中管理（fail-open 路径断言有痕 + 不污染测试输出）。 */
  let warnSpy: ReturnType<typeof vi.spyOn> | undefined

  function stubWarn(): ReturnType<typeof vi.spyOn> {
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    return warnSpy
  }

  // wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
  describe('session-model-guards', () => {
  afterEach(() => {
    warnSpy?.mockRestore()
    warnSpy = undefined
  })
  describe('isModelInRegistry — 注册表派生视图判定', () => {
    it('configService 未注入（null）→ true（fail-open，落双因文案）', () => {
      expect(isModelInRegistry(null, 'p1', 'm1')).toBe(true)
    })

    it('provider 不在 listProviders → false（真不在注册表）', () => {
      const cs = makeConfigService([{ id: 'p2', models: [{ id: 'm2' }] }])
      expect(isModelInRegistry(cs, 'p1', 'm1')).toBe(false)
    })

    it('provider 在但 model 不在 → false', () => {
      const cs = makeConfigService([{ id: 'p2', models: [{ id: 'm2' }, { id: 'm3' }] }])
      expect(isModelInRegistry(cs, 'p2', 'm9')).toBe(false)
    })

    it('provider 与 model 均命中 → true', () => {
      const cs = makeConfigService([{ id: 'p2', models: [{ id: 'm2' }, { id: 'm3' }] }])
      expect(isModelInRegistry(cs, 'p2', 'm3')).toBe(true)
    })

    it('listProviders 抛错 → catch fail-open true，且 console.warn 有痕', () => {
      const warn = stubWarn()
      const cs = makeConfigService([], () => {
        throw new Error('catalog read failed')
      })
      expect(isModelInRegistry(cs, 'p1', 'm1')).toBe(true)
      expect(warn).toHaveBeenCalledTimes(1)
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('model registry check failed (fail-open)'),
      )
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('catalog read failed'))
    })
  })
  describe('providerHasCredential — 凭据齐备判定', () => {
    it('configService 未注入（null）→ true（fail-open）', () => {
      expect(providerHasCredential(null, 'p1')).toBe(true)
    })

    it('provider 缺失 → false', () => {
      const cs = makeConfigService([{ id: 'p2' }])
      expect(providerHasCredential(cs, 'p1')).toBe(false)
    })

    it('apiKeySet=true → true（apiKey 落盘，authMethod 无关）', () => {
      const cs = makeConfigService([{ id: 'p1', apiKeySet: true }])
      expect(providerHasCredential(cs, 'p1')).toBe(true)
    })

    it('apiKeySet=false 但 authMethod=ambient → true（凭据由 pi 运行时解析）', () => {
      const cs = makeConfigService([{ id: 'p1', apiKeySet: false, authMethod: 'ambient' }])
      expect(providerHasCredential(cs, 'p1')).toBe(true)
    })

    it('apiKeySet=false 但 authMethod=env_var → true（$ENV 引用形态）', () => {
      const cs = makeConfigService([{ id: 'p1', apiKeySet: false, authMethod: 'env_var' }])
      expect(providerHasCredential(cs, 'p1')).toBe(true)
    })

    it('apiKeySet=false 且 authMethod 非上述两形态 → false（api_key 形态）', () => {
      const cs = makeConfigService([{ id: 'p1', apiKeySet: false, authMethod: 'api_key' }])
      expect(providerHasCredential(cs, 'p1')).toBe(false)
    })

    it('apiKeySet=false 且 authMethod 未标注 → false', () => {
      const cs = makeConfigService([{ id: 'p1', apiKeySet: false }])
      expect(providerHasCredential(cs, 'p1')).toBe(false)
    })

    it('listProviders 抛错 → catch fail-open true，且 console.warn 有痕', () => {
      const warn = stubWarn()
      const cs = makeConfigService([], () => {
        throw new Error('auth.json unreadable')
      })
      expect(providerHasCredential(cs, 'p1')).toBe(true)
      expect(warn).toHaveBeenCalledTimes(1)
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('credential check failed (fail-open)'),
      )
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('auth.json unreadable'))
    })
  })
  });

  // ======================================================================
  // ← src/services/session/__tests__/model-override-query.test.ts
  // ======================================================================

  let tmpDir: string

  /** 最小 deps：数据根指到测试注入的目录（两域目录都由分区键 sessionId 派生，
   *  [session-store-layout-inversion D2/D3] 无需 sessionStore 定位锚）。 */
  function makeQuery(_scanResult: Array<{ id: string; cwd?: string; filePath?: string }> = []) {
    void _scanResult
    return createModelOverrideQuery({ dataDir: tmpDir })
  }

  /** 事件文件首行头行（与 core toSubagentEventHeader 落盘形态同构；该符号未出 barrel，此处字面同形）。 */
  function recordEventsHeaderLine(subagentId: string): string {
    return JSON.stringify({ type: 'subagent-events', id: subagentId })
  }

  /** 子代理事件文件写入口（头行 + 事件行，与 core createSubagentEventStream 落盘形态同构）。 */
  function writeSubagentEventsFile(recordsDir: string, subagentId: string, events: Array<Record<string, unknown>>): string {
    mkdirSync(recordsDir, { recursive: true })
    const filePath = subagentEventsPath(recordsDir, subagentId)
    const lines = [recordEventsHeaderLine(subagentId), ...events.map((e) => JSON.stringify(e))]
    writeFileSync(filePath, lines.join('\n') + '\n')
    return filePath
  }

  function overrideEvent(seq: number, provider: string, modelId: string, thinkingLevel?: string): Record<string, unknown> {
    return {
      type: 'subagent-model-override',
      seq,
      ts: 1000 + seq,
      ref: { provider, modelId },
      ...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
      setAt: 1000 + seq,
    }
  }

  /** run log 写入口（行 = workflow 事件帧；parser 逐行独立，无头行形态；<runId>.jsonl 新格式单源）。 */
  function writeRunRunLog(runsDir: string, runId: string, lines: Array<Record<string, unknown>>): string {
    mkdirSync(runsDir, { recursive: true })
    const filePath = join(runsDir, `${runId}.jsonl`)
    writeFileSync(filePath, lines.map((l) => JSON.stringify(l)).join('\n') + '\n')
    return filePath
  }

  /** run log 目录（`<root>/<sid>/workflow/runs/`，root = 测试注入的数据根）。 */
  function runRunsDir(dataDir: string, sessionId: string): string {
    return join(dataDir, 'ext-sessions', sessionId, 'workflow', 'runs')
  }

  // wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
  describe('model-override-query', () => {
  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'model-override-query-'))
  })
  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })
  describe('getRecordOverride — chat 域记录覆盖查询', () => {
    it('覆盖帧在场 → wire 状态（canonical ref 串 + thinkingLevel 透传）', () => {
      const cwd = '/w/proj'
      const recordsDir = getSubagentRecordsDir('main-1', tmpDir)
      writeSubagentEventsFile(recordsDir, 'sa-1', [
        { type: 'subagent-created', seq: 1, ts: 1, id: 'sa-1', agent: 'w', task: 't', slug: 'w', origin: 'tool', mainSessionId: 'main-1', depth: 0, mode: 'background', startedAt: 1 },
        overrideEvent(2, 'p-new', 'm-new', 'high'),
      ])
      const query = makeQuery([{ id: 'main-1', cwd }])
      expect(query.getRecordOverride('main-1', 'sa-1')).toEqual({ model: 'p-new/m-new', thinkingLevel: 'high' })
    })

    it('多条覆盖帧 → 尾向最新胜出（后写整替，不变量 2）', () => {
      const cwd = '/w/proj'
      const recordsDir = getSubagentRecordsDir('main-1', tmpDir)
      writeSubagentEventsFile(recordsDir, 'sa-1', [
        overrideEvent(1, 'p-a', 'm-a'),
        overrideEvent(2, 'p-b', 'm-b'),
        overrideEvent(3, 'p-c', 'm-c'),
      ])
      const query = makeQuery([{ id: 'main-1', cwd }])
      expect(query.getRecordOverride('main-1', 'sa-1')).toEqual({ model: 'p-c/m-c' })
    })

    it('无覆盖帧（事件文件只有 created）→ undefined（不造键）', () => {
      const cwd = '/w/proj'
      const recordsDir = getSubagentRecordsDir('main-1', tmpDir)
      writeSubagentEventsFile(recordsDir, 'sa-1', [
        { type: 'subagent-created', seq: 1, ts: 1, id: 'sa-1', agent: 'w', task: 't', slug: 'w', origin: 'tool', mainSessionId: 'main-1', depth: 0, mode: 'background', startedAt: 1 },
      ])
      const query = makeQuery([{ id: 'main-1', cwd }])
      expect(query.getRecordOverride('main-1', 'sa-1')).toBeUndefined()
    })

    it('事件文件不存在（覆盖从未下达）→ undefined', () => {
      const query = makeQuery([{ id: 'main-1', cwd: '/w/never' }])
      expect(query.getRecordOverride('main-1', 'sa-404')).toBeUndefined()
    })

    it('session 不在扫描结果 → undefined（定位锚缺席）', () => {
      const query = makeQuery([])
      expect(query.getRecordOverride('ghost', 'sa-1')).toBeUndefined()
    })

    it('尾部半写残行（无换行结尾）按坏行跳过，命中更早的合法覆盖帧', () => {
      const cwd = '/w/proj'
      const recordsDir = getSubagentRecordsDir('main-1', tmpDir)
      const filePath = subagentEventsPath(recordsDir, 'sa-1')
      mkdirSync(recordsDir, { recursive: true })
      const lines = [
        recordEventsHeaderLine('sa-1'),
        JSON.stringify(overrideEvent(1, 'p-ok', 'm-ok')),
        '{"type":"subagent-model-override","seq":2,"ts":10', // 半写行（无尾随换行）
      ]
      writeFileSync(filePath, lines.join('\n'))
      const query = makeQuery([{ id: 'main-1', cwd }])
      expect(query.getRecordOverride('main-1', 'sa-1')).toEqual({ model: 'p-ok/m-ok' })
    })
  })
  });

  // ======================================================================
  // ← src/services/session/__tests__/mode-prompt-spawn-options.test.ts
  // ======================================================================

  // getSessionsDir 指向测试 tmp（fork 产物真实写入；不碰真实数据目录）

  // [session-cold-switch-perf §3.3-2] restoreSession 消费预热槽：槽空回退现状 spawn 链时
  // 「顺带补位」会经同一构造链再调一次 pm.createSession（后台），使 spawnOptions 的
  // toHaveBeenCalledTimes(1) 与 mock.calls[0] 取值错位。槽本体由
  // src/__tests__/session-lifecycle-restore-seeding.test.ts（warmup-pi-slot 节）覆盖，此处 mock 恒空槽（take 恒 empty、零补位）。

  /** 全局替换系统提示词（与三条路径的模式文本全部不同——模式生效时必须压掉它）。 */
  const GLOBAL_REPLACE = 'GLOBAL_REPLACE'

  const CREATE_MODE = 'CREATE_REPLACE'

  const CREATE_APPEND = 'CREATE_APPEND'

  const RESTORE_MODE = 'RESTORE_REPLACE'

  const RESTORE_APPEND = 'RESTORE_APPEND'

  const FORK_MODE = 'FORK_REPLACE'

  const FORK_APPEND = 'FORK_APPEND'

  /** 构造两通道皆启用的模式 resolution（仅 prompt 面参与本组断言）。 */
  function modeResolution(replace: string, append: string): PresetResolution {
    return {
      skillPaths: undefined,
      extensionPaths: [],
      toolArgs: {},
      flags: { noSkills: false, noContextFiles: false },
      prompt: {
        replace: { enabled: true, prompt: replace },
        append: { enabled: true, prompt: append },
      },
    }
  }

  function makeSummary(id: string): SessionSummary {
    return { id, label: 'test', cwd: '/tmp', status: 'idle', lastActiveAt: Date.now() }
  }

  /** 会话文件行集：header + u1 + a1（fork 树回溯用）。 */
  function makeLines(cwd: string): string[] {
    return [
      JSON.stringify({ type: 'session', version: 3, id: 'sess-src', timestamp: '2026-09-01T00:00:00.000Z', cwd }),
      JSON.stringify({ type: 'message', id: 'u1', parentId: null, timestamp: '2026-09-01T00:00:01.000Z', message: { role: 'user', content: [{ type: 'text', text: 'hi' }] } }),
      JSON.stringify({ type: 'message', id: 'a1', parentId: 'u1', timestamp: '2026-09-01T00:00:02.000Z', message: { role: 'assistant', content: [{ type: 'text', text: 'hello' }] } }),
    ]
  }

  interface EnvOptions {  // oe-exempt:20261027:test:
    resolutions: Record<string, PresetResolution>
    scanned?: ScannedSession
  }

  function makeEnv(opts: EnvOptions) {
    const resolveCalls: Array<{ presetId: string; cwd: string }> = []
    const client = {
      getState: vi.fn(async () => ({ sessionId: 'pi-s1' })),
      switchSession: vi.fn(async () => undefined),
      setSessionName: vi.fn(async () => undefined),
      abort: vi.fn(async () => undefined),
    }
    const createSession = vi.fn(async () => client)
    const svc: ILifecycleSessionOps = {
      getExtensionPaths: vi.fn(async () => [] as string[]),
      getSkillPaths: vi.fn(() => [] as string[]),
      getReplaceSystemPrompt: vi.fn(() => GLOBAL_REPLACE),
      getLaunchPresetOptions: vi.fn(async (presetId: string, cwd: string) => {
        resolveCalls.push({ presetId, cwd })
        return opts.resolutions[presetId]
      }),
      toSummary: vi.fn((s: IManagedSessionView): SessionSummary => makeSummary(s.id)),
      notifySessionCreated: vi.fn(),
      findScannedSession: vi.fn(() => opts.scanned),
      removeSessionEntry: vi.fn(),
      fetchAndBroadcastContext: vi.fn(async () => undefined),
      getActiveSummaries: vi.fn(() => []),
    }
    const pm = {
      createSession,
      destroySession: vi.fn(async () => undefined),
      getClient: vi.fn(() => undefined),
      rekey: vi.fn(),
    } as unknown as IProcessManager
    const configStore = {
      getDefaultModel: vi.fn(() => ({ provider: 'p', modelId: 'm' })),
    } as unknown as IConfigStore
    const sessionStore = {
      refreshAll: vi.fn(),
      invalidateScanCache: vi.fn(),
      persistPresetBinding: vi.fn(),
      persistProjectBinding: vi.fn(),
      persistAgentBinding: vi.fn(),
      trash: vi.fn(async () => undefined),
      invalidateMetaCache: vi.fn(),
    } as unknown as ISessionStore
    const workspaceService = { record: vi.fn() } as unknown as WorkspaceService
    const registerDeps: ISessionRegisterDeps = {
      adapterFactory: () => ({ attach: vi.fn(), detach: vi.fn() }) as unknown as IEventAdapter,
      getMessageBus: () => null,
      broadcastGlobal: () => {},
    }
    const lifecycle = new SessionLifecycle(svc, pm, configStore, sessionStore, workspaceService, registerDeps)
    return { lifecycle, svc, pm, createSession, resolveCalls }
  }

  /** 取本路径 spawn pi 时传入的 options（createSession 第三参）。 */
  function spawnOptions(createSession: ReturnType<typeof vi.fn>): Record<string, unknown> {
    expect(createSession).toHaveBeenCalledTimes(1)
    return createSession.mock.calls[0]![2] as Record<string, unknown>
  }

  // wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
  describe('mode-prompt-spawn-options', () => {
  describe('模式提示词两通道：三条 spawn 路径各自接对 resolution', () => {
    let dir: string

    beforeEach(() => {
      setMigrationGate(Promise.resolve())
      dir = mkdtempSync(join(tmpdir(), 'mode-prompt-spawn-'))
      sessionsDirMock.value = dir
    })

    afterEach(() => {
      setMigrationGate(Promise.resolve())
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    })

    it('create：options.presetId 解析出的 resolution → systemPrompt=模式文本（压掉全局）/ appendSystemPrompt 透传', async () => {
      const env = makeEnv({ resolutions: { 'mode-create': modeResolution(CREATE_MODE, CREATE_APPEND) } })
      await env.lifecycle.create(dir, 't', { presetId: 'mode-create' })

      const opts = spawnOptions(env.createSession)
      // replace 通道走 D3 优先级：模式文本压掉全局替换提示词（≠ GLOBAL_REPLACE 即证）
      expect(opts.systemPrompt).toBe(CREATE_MODE)
      expect(opts.systemPrompt).not.toBe(GLOBAL_REPLACE)
      // append 通道只有模式一段
      expect(opts.appendSystemPrompt).toBe(CREATE_APPEND)
      // 解析来源 = options.presetId
      expect(env.resolveCalls).toEqual([{ presetId: 'mode-create', cwd: dir }])
    })

    it('restore：target.launchPresetId 解析出的 resolution → 两通道取该 resolution（≠ 全局 / ≠ create）', async () => {
      const filePath = join(dir, 'sess-restore.jsonl')
      writeFileSync(filePath, makeLines(dir).join('\n') + '\n', 'utf-8')
      const scanned: ScannedSession = {
        id: 'sess-restore', filePath, cwd: dir, timestamp: '2026-09-01T00:00:00.000Z',
        name: 'target', lastModified: Date.now(), size: 0, outcome: null, launchPresetId: 'mode-restore',
        origin: { kind: 'direct' }, originSource: 'meta',
      }
      const env = makeEnv({ resolutions: { 'mode-restore': modeResolution(RESTORE_MODE, RESTORE_APPEND) }, scanned })

      await env.lifecycle.restoreSession('sess-restore')

      const opts = spawnOptions(env.createSession)
      expect(opts.systemPrompt).toBe(RESTORE_MODE)
      expect(opts.systemPrompt).not.toBe(GLOBAL_REPLACE)
      expect(opts.appendSystemPrompt).toBe(RESTORE_APPEND)
      // 解析来源 = target.launchPresetId（不是 builtin:full 兜底）
      expect(env.resolveCalls).toEqual([{ presetId: 'mode-restore', cwd: dir }])
    })

    it('fork：源 session 继承的 forkPresetId 解析出的 **forkResolution** → 两通道取该 resolution（最易漏路径）', async () => {
      const sourceFile = join(dir, 'src.jsonl')
      writeFileSync(sourceFile, makeLines(dir).join('\n') + '\n', 'utf-8')
      const source: ScannedSession = {
        id: 'src', filePath: sourceFile, cwd: dir, timestamp: '2026-09-01T00:00:00.000Z',
        name: 'src', lastModified: Date.now(), size: 0, outcome: null, launchPresetId: 'mode-fork',
        origin: { kind: 'direct' }, originSource: 'meta',
      }
      const env = makeEnv({ resolutions: { 'mode-fork': modeResolution(FORK_MODE, FORK_APPEND) }, scanned: source })

      await env.lifecycle.forkSession('src', 'a1', true, 'forked')

      const opts = spawnOptions(env.createSession)
      // fork 用的是 resolveForkLaunch 返回的 forkResolution（不是 create/restore 的 resolution）
      expect(opts.systemPrompt).toBe(FORK_MODE)
      expect(opts.systemPrompt).not.toBe(GLOBAL_REPLACE)
      expect(opts.appendSystemPrompt).toBe(FORK_APPEND)
      // 解析来源 = 源 session 继承的 preset（resolveForkInheritedBindings → source.launchPresetId）
      expect(env.resolveCalls).toEqual([{ presetId: 'mode-fork', cwd: dir }])
    })

    it('反例锁：三条路径的模式文本互不相同——assertion 不会因「某处硬编码同一值」假绿', () => {
      const texts = [CREATE_MODE, RESTORE_MODE, FORK_MODE, CREATE_APPEND, RESTORE_APPEND, FORK_APPEND]
      expect(new Set(texts).size).toBe(texts.length)
    })
  })
  });

  // ======================================================================
  // ← src/services/session/__tests__/launch-params.test.ts
  // ======================================================================

  function makeConfigStore(paths: string[]): IConfigStore {
    return { getSkillPaths: () => paths } as unknown as IConfigStore
  }

  function makePresetService(presets: Record<string, unknown>, resolveImpl?: (preset: unknown, cwd: string) => PresetResolution): PresetServiceType {
    const impl = resolveImpl ?? ((preset: unknown) => preset as PresetResolution)
    return {
      getPreset: (id: string) => presets[id],
      // 真实 PresetService.resolve 是 async：fake 必须同为 async。同步 fake 会让
      // resolveLaunchPresetOptions 里「漏 await」不可观测（回落分支 `{ ...resolution }`
      // 展开 Promise 得空壳、静默丢字段，而本文件仍全绿）[HISTORICAL]
      resolve: async (preset: unknown, cwd: string) => impl(preset, cwd),
    } as unknown as PresetServiceType
  }

  /** L2 探针 create 链测试环境：SessionLifecycle + mock pi client（getState 可编程）。 */
  function makeL2Env() {
    const svc: ILifecycleSessionOps = {
      getExtensionPaths: vi.fn(async () => []),
      getSkillPaths: vi.fn(() => []),
      getReplaceSystemPrompt: vi.fn(() => undefined),
      getLaunchPresetOptions: vi.fn(async () => undefined),
      toSummary: vi.fn((s: IManagedSessionView): SessionSummary => ({
        id: s.id, label: 'test', cwd: '/tmp', status: 'idle', lastActiveAt: Date.now(),
      })),
      notifySessionCreated: vi.fn(),
      findScannedSession: vi.fn(() => undefined),
      removeSessionEntry: vi.fn(),
      fetchAndBroadcastContext: vi.fn(async () => undefined),
      getActiveSummaries: vi.fn(() => []),
    }
    const getState = vi.fn(async (): Promise<Record<string, unknown>> => ({ sessionId: 'sess-1', sessionFile: undefined }))
    const client = {
      getState,
      setSessionName: vi.fn(async () => undefined),
      // 对齐真实 rpc-client 形态：lifecycle attach 需 onEvent 挂载 output-stall guard，
      // 缺位会触发降级留痕 warn 而污染本 describe 的 warn 次数断言。
      onEvent: vi.fn(),
    }
    const createSession = vi.fn(async (_id: string, _cwd: string, _opts?: unknown) => client)
    const pm = {
      createSession,
      rekey: vi.fn(),
      destroySession: vi.fn(async () => undefined),
    } as unknown as IProcessManager
    const configStore = {
      getDefaultModel: vi.fn(() => ({ provider: 'test-provider', modelId: 'test-model' })),
    } as unknown as IConfigStore
    const sessionStore = {
      refreshAll: vi.fn(),
      persistPresetBinding: vi.fn(),
      persistProjectBinding: vi.fn(),
      persistAgentBinding: vi.fn(),
    } as unknown as ISessionStore
    const workspaceService = { record: vi.fn() } as unknown as WorkspaceService
    const registerDeps: ISessionRegisterDeps = {
      adapterFactory: () => ({ attach: vi.fn(), detach: vi.fn() }) as unknown as IEventAdapter,
      getMessageBus: () => null,
      broadcastGlobal: () => {},
    }
    const lifecycle = new SessionLifecycle(svc, pm, configStore, sessionStore, workspaceService, registerDeps)
    return { lifecycle, getState }
  }

  // ── ⛔ 探针 P2（D3 前提，state-truth-sync U3）─────────────────────────

  /**
   * P2 探针环境：真实 PresetService（真实 pi-presets.json 读盘 + mergePresets）+
   * 真实 ExtensionService（真实 resolveExtensions/dedupe/applyPresetMode 过滤链，仅
   * resolver/extSettings 两个数据 port fake）+ SessionLifecycle 真实 resolveCreateLaunch
   * 编排——spawn 参数经 mock pm.createSession 捕获，持久化路径经 fake sessionStore 捕获。
   *
   * 扩展布局（真实目录 + 真实 package.json，让 readPkgMeta/tier/loadable 推导真跑）：
   *   normal-a（settings 源，可加载）/ normal-b（settings 源，disabled）/ normal-c（discovery 源）
   * → 预期 loadable 列表 = [normal-a, normal-c]（顺序 = discovered 顺序）。
   */
  function makeP2Env(userPresetsFile?: unknown) {
    const root = mkdtempSync(join(tmpdir(), 'p2-env-'))
    const configDir = join(root, 'config')
    mkdirSync(configDir)
    if (userPresetsFile !== undefined) {
      writeFileSync(join(configDir, 'pi-presets.json'), JSON.stringify(userPresetsFile))
    }
    // 真实扩展目录
    const makeExt = (name: string): string => {
      const dir = join(root, name)
      mkdirSync(dir)
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ name }))
      return dir
    }
    const extA = makeExt('normal-a')
    const extB = makeExt('normal-b')
    const extC = makeExt('normal-c')
    const discovered: DiscoveredExtension[] = [
      { path: extA, source: 'settings' },
      { path: extB, source: 'settings' },
      { path: extC, source: 'discovery' },
    ]
    // 数据 port fake：resolver 只注入发现的目录集合（过滤链真实），settings 注入 disabled 名单
    const resolver = {
      resolve: () => ({ extensionDirs: discovered }),
      isValidPiExtension: () => true,
    } as unknown as IExtensionResolver
    const extSettings = {
      getPackages: () => [],
      getDisabled: () => ['npm:normal-b'],
    } as unknown as IExtensionSettings
    const extService = new ExtensionService({
      settingsDir: configDir,
      projectRoot: root,
      packaged: false,
      installer: {} as IInstaller,
      resolver,
      extensionSettings: extSettings,
      extensionsDir: join(root, 'ext-user'),
      npmDir: join(root, 'ext-npm'),
      tmpDir: join(root, 'ext-tmp'),
    })
    const presetService = new PresetService(
      { getConfigDir: () => configDir } as unknown as IConfigStore,
      extService,
    )
    // skill 目录（真实存在，resolveSkillPaths 存在性过滤真跑）
    const skillDir = join(root, 'skills')
    mkdirSync(skillDir)
    const configStore = {
      getDefaultModel: () => ({ provider: 'test-provider', modelId: 'test-model' }),
      getSkillPaths: () => [skillDir],
    } as unknown as IConfigStore
    // 真实存在的 pi session 文件（P2 探针环境模拟已 flush 的 session；persistPresetBinding
    // 经 sessionStore mock 注入，真实文件仅为环境真实性——V9-④ 从根源修复后 create 路径已放行
    // existsSync 检查，不再依赖文件存在性）
    const sessionFile = join(root, 'pi-session.jsonl')
    writeFileSync(sessionFile, '{"type":"session"}\n')
    // svc 三方法委托真实实现链（resolveCreateLaunch 编排真实执行）
    const svc: ILifecycleSessionOps = {
      getLaunchPresetOptions: (presetId: string, cwd: string) => resolveLaunchPresetOptions(presetService, presetId, cwd),
      getExtensionPaths: (cwd: string) => resolveExtensionPaths(extService, cwd),
      getSkillPaths: (cwd: string) => resolveSkillPaths(configStore, cwd),
      getReplaceSystemPrompt: () => undefined,
      toSummary: (s: IManagedSessionView): SessionSummary => ({
        id: s.id, label: 'test', cwd: s.cwd, status: 'idle', lastActiveAt: Date.now(),
        // launchPresetId 已收编进 IManagedSessionView（types.ts），直接读
        launchPresetId: s.launchPresetId,
      }),
      notifySessionCreated: vi.fn(),
      findScannedSession: () => undefined,
      removeSessionEntry: vi.fn(),
      fetchAndBroadcastContext: vi.fn(async () => undefined),
      getActiveSummaries: vi.fn(() => []),
    }
    const getState = vi.fn(async () => ({ sessionId: 'sess-p2', sessionFile }))
    const client = { getState, setSessionName: vi.fn(async () => undefined) }
    const createSession = vi.fn(async (_id: string, _cwd: string, _opts?: unknown) => client)
    const pm = {
      createSession,
      rekey: vi.fn(),
      destroySession: vi.fn(async () => undefined),
    } as unknown as IProcessManager
    const sessionStore = {
      refreshAll: vi.fn(),
      persistPresetBinding: vi.fn(),
      persistProjectBinding: vi.fn(),
      persistAgentBinding: vi.fn(),
    } as unknown as ISessionStore
    const workspaceService = { record: vi.fn() } as unknown as WorkspaceService
    const registerDeps: ISessionRegisterDeps = {
      adapterFactory: () => ({ attach: vi.fn(), detach: vi.fn() }) as unknown as IEventAdapter,
      getMessageBus: () => null,
      broadcastGlobal: () => {},
    }
    const lifecycle = new SessionLifecycle(svc, pm, configStore, sessionStore, workspaceService, registerDeps)
    return {
      lifecycle,
      createSession,
      persistPresetBinding: sessionStore.persistPresetBinding as ReturnType<typeof vi.fn>,
      cwd: root,
      skillDir,
      extA,
      extC,
      sessionFile,
      presetService,
    }
  }

  // wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
  describe('launch-params', () => {
  describe('resolveSkillPaths', () => {
    beforeEach(() => { expandHomeMock.mockImplementation((p: string) => p) })

    it('相对路径按 session cwd resolve 成绝对路径，不存在路径过滤掉', () => {
      const dir = mkdtempSync(join(tmpdir(), 'launch-params-test-'))
      mkdirSync(join(dir, 'project-skills'))
      const result = resolveSkillPaths(
        makeConfigStore(['./project-skills', './missing-skill']),
        dir,
      )
      expect(result).toEqual([resolve(dir, 'project-skills')])
    })

    it('绝对路径直通（不与 cwd resolve）', () => {
      const dir = mkdtempSync(join(tmpdir(), 'launch-params-test-'))
      mkdirSync(join(dir, 'global-skills'))
      const absolute = join(dir, 'global-skills')
      const result = resolveSkillPaths(makeConfigStore([absolute]), '/other/cwd')
      expect(result).toEqual([absolute])
    })

    it('~ 前缀先 expandHome 展开再判绝对性（R1：相对 cwd 错位修复）', () => {
      const home = mkdtempSync(join(tmpdir(), 'fake-home-'))
      mkdirSync(join(home, 'agents-skills')) // 展开后的绝对路径真实存在（存在性过滤真跑）
      expandHomeMock.mockImplementation((p: string) => (p.startsWith('~/') ? join(home, p.slice(2)) : p))
      const result = resolveSkillPaths(makeConfigStore(['~/agents-skills']), '/session/cwd')
      // 展开后是绝对路径，不再 resolve(cwd, ...) 错位
      expect(result).toEqual([join(home, 'agents-skills')])
    })
  })
  describe('resolveExtensionPaths', () => {
    it('正常透传 ExtensionService 结果', async () => {
      const ext = { getExtensionPaths: vi.fn(async () => ['/a', '/b']) } as unknown as IExtensionService
      await expect(resolveExtensionPaths(ext, '/cwd')).resolves.toEqual(['/a', '/b'])
      expect(ext.getExtensionPaths).toHaveBeenCalledWith('/cwd')
    })

    it('打包产物断链（BUILTIN_EXTENSIONS_MISSING）rethrow 不降级（fail-fast）', async () => {
      const err = Object.assign(new Error('builtin staged dir missing'), { code: 'BUILTIN_EXTENSIONS_MISSING' })
      const ext = { getExtensionPaths: vi.fn(async () => { throw err }) } as unknown as IExtensionService
      await expect(resolveExtensionPaths(ext)).rejects.toBe(err)
    })

    it('「无可装扩展」（resolve 出空列表）保持 no-op 返回 []（合法两态之一）', async () => {
      const ext = { getExtensionPaths: vi.fn(async () => []) } as unknown as IExtensionService
      await expect(resolveExtensionPaths(ext)).resolves.toEqual([])
    })

    it('[RT-4#5] 装载器异常 rethrow（与 BUILTIN_MISSING 同族 fail-fast），消息带恢复指引', async () => {
      const cause = new Error('EACCES: discovery dir unreadable')
      const ext = { getExtensionPaths: vi.fn(async () => { throw cause }) } as unknown as IExtensionService
      const rejection = await resolveExtensionPaths(ext).then(
        () => { throw new Error('should reject') },
        (e: unknown) => e,
      )
      // 不可与「无可装扩展」（上例 no-op []）同形：错误冒泡 + 原始异常保留 + 恢复指引内嵌
      expect(rejection).toBeInstanceOf(Error)
      const msg = (rejection as Error).message
      expect(msg).toContain('extension loader failed')
      expect(msg).toContain('recovery:')
      expect((rejection as Error).cause).toBe(cause)
    })
  })
  describe('resolveReplaceSystemPrompt', () => {
    it('未注入 ConfigService → undefined（pi 走默认系统提示词）', () => {
      expect(resolveReplaceSystemPrompt(null)).toBeUndefined()
      expect(resolveReplaceSystemPrompt(undefined)).toBeUndefined()
    })

    it('注入时委托 ConfigService.getReplaceSystemPrompt', () => {
      const config = { getReplaceSystemPrompt: () => 'custom prompt' } as unknown as IConfigService
      expect(resolveReplaceSystemPrompt(config)).toBe('custom prompt')
    })
  })
  describe('resolveEffectiveSystemPrompt / resolveAppendSystemPrompt（D3 优先级取值 helper）', () => {
    /**
     * 最小 resolution 形状（仅 prompt 面参与本组断言）。
     *
     * flags 两个必填字段显式补全（不用 `as` 断言）：`flags: {}` 会让字面量类型与
     * PresetResolution 的重叠不足 → TS2352，而补全后字面量**本就**可赋给 PresetResolution
     * （skillPaths 可为 undefined / toolArgs 全可选 / prompt 可选）——去掉断言让 fixture 保留
     * 对真实类型的编译期强度，不用 `as` 绕过。
     */
    function resolution(prompt?: PresetResolution['prompt']): PresetResolution {
      return { skillPaths: undefined, extensionPaths: [], toolArgs: {}, flags: { noSkills: false, noContextFiles: false }, prompt }
    }

    it('模式 replace 启用且非空 → 返回模式文本（全局值被压）', () => {
      const r = resolution({ replace: { enabled: true, prompt: '模式替换' } })
      expect(resolveEffectiveSystemPrompt(r, '全局替换')).toBe('模式替换')
    })

    it('模式 replace 未启用 / 文本空白 / 未配置 / resolution 缺失 → 回落全局值', () => {
      expect(resolveEffectiveSystemPrompt(resolution({ replace: { enabled: false, prompt: '模式替换' } }), '全局替换')).toBe('全局替换')
      expect(resolveEffectiveSystemPrompt(resolution({ replace: { enabled: true, prompt: '   \n ' } }), '全局替换')).toBe('全局替换')
      expect(resolveEffectiveSystemPrompt(resolution({}), '全局替换')).toBe('全局替换')
      expect(resolveEffectiveSystemPrompt(undefined, '全局替换')).toBe('全局替换')
    })

    it('模式 replace 启用且非空但全局未配置 → 模式文本；两侧皆无 → undefined（pi 默认）', () => {
      expect(resolveEffectiveSystemPrompt(resolution({ replace: { enabled: true, prompt: '模式替换' } }), undefined)).toBe('模式替换')
      expect(resolveEffectiveSystemPrompt(resolution({}), undefined)).toBeUndefined()
      expect(resolveEffectiveSystemPrompt(undefined, undefined)).toBeUndefined()
    })

    it('模式 append 启用且非空 → 文本；未启用 / 空白 / 未配置 / resolution 缺失 → undefined（无全局对手）', () => {
      expect(resolveAppendSystemPrompt(resolution({ append: { enabled: true, prompt: '模式追加' } }))).toBe('模式追加')
      expect(resolveAppendSystemPrompt(resolution({ append: { enabled: false, prompt: '模式追加' } }))).toBeUndefined()
      expect(resolveAppendSystemPrompt(resolution({ append: { enabled: true, prompt: '  \n ' } }))).toBeUndefined()
      expect(resolveAppendSystemPrompt(resolution({}))).toBeUndefined()
      expect(resolveAppendSystemPrompt(undefined)).toBeUndefined()
    })

    it('append 与 replace 互不影响：仅 append 启用时替换仍回落全局', () => {
      const r = resolution({ append: { enabled: true, prompt: '追加' } })
      expect(resolveEffectiveSystemPrompt(r, '全局替换')).toBe('全局替换')
      expect(resolveAppendSystemPrompt(r)).toBe('追加')
    })

    it('取值阶段不加 \\n 前缀（前缀统一落在 spawn-args argv 拼装处，两条通道同处覆盖）', () => {
      expect(resolveEffectiveSystemPrompt(resolution({ replace: { enabled: true, prompt: 'AGENTS.md' } }), undefined)).toBe('AGENTS.md')
      expect(resolveAppendSystemPrompt(resolution({ append: { enabled: true, prompt: 'AGENTS.md' } }))).toBe('AGENTS.md')
    })
  })
  describe('resolveLaunchPresetOptions', () => {
    it('presetService 未注入 → undefined', async () => {
      await expect(resolveLaunchPresetOptions(null, 'p1', '/cwd')).resolves.toBeUndefined()
    })

    it('preset 存在 → PresetService.resolve(preset, cwd)', async () => {
      const resolution = {} as PresetResolution
      const resolveSpy = vi.fn(() => resolution)
      const svc = makePresetService({ 'builtin:minimal': { id: 'builtin:minimal' } }, resolveSpy)
      await expect(resolveLaunchPresetOptions(svc, 'builtin:minimal', '/cwd')).resolves.toBe(resolution)
      expect(resolveSpy).toHaveBeenCalledWith({ id: 'builtin:minimal' }, '/cwd')
    })

    it('preset 被删/失效 → fallback builtin:full（全工具模式兜底，§4.3）+ 回落事实随 resolution 上抛（F1/E4）', async () => {
      const full = { id: 'builtin:full' }
      const resolveSpy = vi.fn((preset: unknown) => preset as PresetResolution)
      const svc = makePresetService({ 'builtin:full': full }, resolveSpy)
      const resolution = await resolveLaunchPresetOptions(svc, 'deleted-preset', '/cwd')
      // 回落事实（原悬空 id）——restore 路径据此置 SessionSummary.launchPresetFallbackTo 披露
      expect(resolution?.fellBackFromPresetId).toBe('deleted-preset')
      // 其余字段仍是 builtin:full 的 resolve 产物（回落语义不变）
      expect(resolution).toMatchObject(full)
      expect(resolveSpy).toHaveBeenCalledWith(full, '/cwd')
    })

    it('preset 存在 → 不附回落事实（fellBackFromPresetId undefined，且保持 resolve 对象同一性）', async () => {
      const resolution = {} as PresetResolution
      const resolveSpy = vi.fn(() => resolution)
      const svc = makePresetService({ 'mode-live': { id: 'mode-live' } }, resolveSpy)
      const result = await resolveLaunchPresetOptions(svc, 'mode-live', '/cwd')
      expect(result?.fellBackFromPresetId).toBeUndefined()
      // 无回落不新建对象（既有 .toBe 身份断言与调用方不变）
      expect(result).toBe(resolution)
    })

    it('builtin:full 也取不到（理论不可达）→ undefined', async () => {
      const svc = makePresetService({})
      await expect(resolveLaunchPresetOptions(svc, 'p1', '/cwd')).resolves.toBeUndefined()
    })
  })
  describe('buildPresetFallbackEnv（F1b：回落事实 → pi 出站 env）', () => {
    it('回落 → FROM=原悬空 id / TO=builtin:full（两键齐备，trace 据此记 presetFallback）', () => {
      const resolution = { fellBackFromPresetId: 'custom:gone-uuid' } as PresetResolution
      expect(buildPresetFallbackEnv(resolution)).toEqual({
        [PRESET_FALLBACK_ENV_KEYS.FROM]: 'custom:gone-uuid',
        [PRESET_FALLBACK_ENV_KEYS.TO]: 'builtin:full',
      })
    })

    it('未回落 / resolution undefined → 两键写空串（显式清除父 env 可能继承的陈旧值，防假披露）', () => {
      const empty = {
        [PRESET_FALLBACK_ENV_KEYS.FROM]: '',
        [PRESET_FALLBACK_ENV_KEYS.TO]: '',
      }
      expect(buildPresetFallbackEnv(undefined)).toEqual(empty)
      expect(buildPresetFallbackEnv({} as PresetResolution)).toEqual(empty)
    })

    it('键名与 shared SSOT 一致（写读两侧字面量镜像的权威端）', () => {
      expect(PRESET_FALLBACK_ENV_KEYS.FROM).toBe('TAIJI_PRESET_FALLBACK_FROM')
      expect(PRESET_FALLBACK_ENV_KEYS.TO).toBe('TAIJI_PRESET_FALLBACK_TO')
    })
  })
  describe('buildPresetClientOptions', () => {
    /** 最小 resolution 形状（消费方字段）。 */
    function resolution(overrides: Partial<PresetResolution> = {}): PresetResolution {
      return {
        skillPaths: [],
        extensionPaths: [],
        toolArgs: {},
        flags: {},
        ...overrides,
      } as PresetResolution
    }

    it('resolution 与 override 全空 → 空对象（仅 override 生效语义的边界）', () => {
      expect(buildPresetClientOptions(undefined, undefined, undefined)).toEqual({})
    })

    it('preset 字段条件 spread：undefined/false 不出现（空数组是 truthy，按现状会透传）', () => {
      const result = buildPresetClientOptions(resolution({
        toolArgs: { tools: ['bash'], excludeTools: [] },
        flags: { noSkills: true, noContextFiles: false },
      }), undefined, undefined)
      expect(result).toEqual({ tools: ['bash'], excludeTools: [], noSkills: true })
      expect('noContextFiles' in result).toBe(false)
    })

    it('C-RL-6 优先序：Landing override > preset 同名字段', () => {
      const result = buildPresetClientOptions(
        resolution({ modelOverride: 'preset/model', thinkingLevel: 'high' } as Partial<PresetResolution>),
        'landing/model',
        'low',
      )
      expect(result.model).toBe('landing/model')
      expect(result.thinkingLevel).toBe('low')
    })

    it('override 缺省时继承 preset 字段', () => {
      const result = buildPresetClientOptions(
        resolution({ modelOverride: 'preset/model', thinkingLevel: 'high' } as Partial<PresetResolution>),
        undefined,
        undefined,
      )
      expect(result.model).toBe('preset/model')
      expect(result.thinkingLevel).toBe('high')
    })

    it('S-RT-5：非法 thinking 值（override 或 preset 侧）warn 后忽略（不透传，pi 对非法档位不报错只 warning）', () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      try {
        // override 侧非法值
        const fromOverride = buildPresetClientOptions(undefined, undefined, 'ultra-max' as never)
        expect(fromOverride.thinkingLevel).toBeUndefined()
        expect(fromOverride).toEqual({})
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('invalid thinking level'))
        // preset 侧非法值（Landing 未传 override 时 preset 字段直达本函数）
        warn.mockClear()
        const fromPreset = buildPresetClientOptions(
          { toolArgs: {}, flags: {}, thinkingLevel: 'ultra-max' } as unknown as PresetResolution,
          undefined,
          undefined,
        )
        expect(fromPreset.thinkingLevel).toBeUndefined()
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('invalid thinking level'))
      } finally {
        warn.mockRestore()
      }
    })

    it('空串 thinking 值 → 不落字段（不在词表，同走非法值路径）', () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      try {
        const result = buildPresetClientOptions(undefined, undefined, '' as never)
        expect(result.thinkingLevel).toBeUndefined()
      } finally {
        warn.mockRestore()
      }
    })

    it('noTools 真值映射为 true（flag 布尔语义）', () => {
      const result = buildPresetClientOptions(resolution({
        toolArgs: { noTools: true },
      }), undefined, undefined)
      expect(result.noTools).toBe(true)
    })
  })
  // ── L2 对账探针（D7/E6，state-truth-sync U3）──────────────────────────

  describe('warnLaunchEffectiveMismatch（L2 探针纯函数）', () => {
    it('两字段皆不一致 → warn 恰一次，格式含 requested/effective 两侧值', () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      try {
        warnLaunchEffectiveMismatch(
          { model: 'p/m1', thinkingLevel: 'high' },
          { modelId: 'p/m2', thinkingLevel: 'low' },
        )
        expect(warn).toHaveBeenCalledTimes(1)
        expect(warn).toHaveBeenCalledWith(
          '[launch-config] effective mismatch: requested=p/m1,high effective=p/m2,low',
        )
      } finally {
        warn.mockRestore()
      }
    })

    it('两字段皆一致 → 无 warn', () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      try {
        warnLaunchEffectiveMismatch(
          { model: 'p/m', thinkingLevel: 'high' },
          { modelId: 'p/m', thinkingLevel: 'high' },
        )
        expect(warn).not.toHaveBeenCalled()
      } finally {
        warn.mockRestore()
      }
    })

    it('仅 thinking 不一致 → warn（model 一致不拦触发）', () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      try {
        warnLaunchEffectiveMismatch(
          { model: 'p/m', thinkingLevel: 'high' },
          { modelId: 'p/m', thinkingLevel: 'low' },
        )
        expect(warn).toHaveBeenCalledTimes(1)
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('requested=p/m,high'))
      } finally {
        warn.mockRestore()
      }
    })

    it('requested 字段 undefined 跳过该字段（create 未传 override 不比，agent-managed 形态）', () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      try {
        warnLaunchEffectiveMismatch({}, { modelId: 'pi/default', thinkingLevel: 'off' })
        expect(warn).not.toHaveBeenCalled()
      } finally {
        warn.mockRestore()
      }
    })

    it('读回侧缺失（undefined）不判 mismatch——无法断定漂移不记', () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      try {
        warnLaunchEffectiveMismatch(
          { model: 'p/m', thinkingLevel: 'high' },
          { modelId: undefined, thinkingLevel: undefined },
        )
        expect(warn).not.toHaveBeenCalled()
      } finally {
        warn.mockRestore()
      }
    })
  })
  describe('L2 探针 create 链（readBackCreateState 消费）', () => {
    beforeEach(() => { setMigrationGate(Promise.resolve()) })

    it('读回值 ≠ create 入参 override → warn 单行结构化（requested=入参 effective=读回）', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      try {
        const { lifecycle, getState } = makeL2Env()
        getState.mockResolvedValue({
          sessionId: 'sess-1', sessionFile: undefined,
          model: { provider: 'p', id: 'other' }, thinkingLevel: 'low',
        })
        const cwd = mkdtempSync(join(tmpdir(), 'l2-mismatch-'))
        await lifecycle.create(cwd, 't', { modelOverride: 'p/m', thinkingOverride: 'high' })
        expect(warn).toHaveBeenCalledTimes(1)
        expect(warn).toHaveBeenCalledWith(
          '[launch-config] effective mismatch: requested=p/m,high effective=p/other,low',
        )
      } finally {
        warn.mockRestore()
        setMigrationGate(Promise.resolve())
      }
    })

    it('读回值 = create 入参 → 无 warn（正常路径零噪音）', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      try {
        const { lifecycle, getState } = makeL2Env()
        getState.mockResolvedValue({
          sessionId: 'sess-1', sessionFile: undefined,
          model: { provider: 'p', id: 'm' }, thinkingLevel: 'high',
        })
        const cwd = mkdtempSync(join(tmpdir(), 'l2-match-'))
        await lifecycle.create(cwd, 't', { modelOverride: 'p/m', thinkingOverride: 'high' })
        expect(warn).not.toHaveBeenCalled()
      } finally {
        warn.mockRestore()
        setMigrationGate(Promise.resolve())
      }
    })

    it('不传 override（agent-managed create 形态）→ 无 warn（requested 侧跳过）', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      try {
        const { lifecycle, getState } = makeL2Env()
        getState.mockResolvedValue({
          sessionId: 'sess-1', sessionFile: undefined,
          model: { provider: 'p', id: 'default-model' }, thinkingLevel: 'off',
        })
        const cwd = mkdtempSync(join(tmpdir(), 'l2-nooverride-'))
        await lifecycle.create(cwd, 't', {})
        expect(warn).not.toHaveBeenCalled()
      } finally {
        warn.mockRestore()
        setMigrationGate(Promise.resolve())
      }
    })
  })
  describe('⛔ 探针 P2（D3 前提）：出厂 builtin:full 与无 preset 路径 launch surface 等价', () => {
    beforeEach(() => { setMigrationGate(Promise.resolve()) })

    /**
     * 两存储场景（merge 路径真实，非 DEFAULT fixture 直用）：
     * 1. pi-presets.json 不存在 → loadPresetsFile 空骨架 + mergePresets 全 DEFAULT
     * 2. 用户保存过 builtin:full 副本（launch 字段=出厂值）+ 混入自定义预设 →
     *    mergePresets 字段级合并路径真实执行（覆写人群空转通过的反面场景）
     */
    const scenarios: Array<[string, unknown]> = [
      ['存储空（纯 DEFAULT merge）', undefined],
      ['用户覆写副本字段=出厂 + 混入自定义预设', {
        presets: [
          {
            id: 'builtin:full', name: '全工具模式', description: '所有工具和扩展可用，适合大部分任务',
            builtin: true, order: 0, toolMode: 'all', extensionMode: 'all',
          },
          {
            id: 'custom-1', name: '我的预设', builtin: false, order: 5,
            toolMode: 'denylist', deniedTools: ['bash'], extensionMode: 'all',
          },
        ],
      }],
    ]

    it.each(scenarios)('%s：带 override 组 spawn options 全字段相等', async (_name, userFile) => {
      try {
        // 同一 env 两次 create（路径同源可比；双 env 的 mkdtemp 前缀不同会让绝对路径面误红）
        const env = makeP2Env(userFile)
        await env.lifecycle.create(env.cwd, 't', { presetId: 'builtin:full', modelOverride: 'p/m', thinkingOverride: 'high' })
        await env.lifecycle.create(env.cwd, 't', { modelOverride: 'p/m', thinkingOverride: 'high' })

        const presetOpts = env.createSession.mock.calls[0][2] as Record<string, unknown>
        const bareOpts = env.createSession.mock.calls[1][2] as Record<string, unknown>
        // 完整 launch surface 一次对比：presetClientOptions 全字段（出厂 full 应无 tools 族字段，
        // model/thinkingLevel 来自 override）+ extensionPaths（含顺序，disabled 过滤后 [a, c]）
        // + skillPaths + systemPrompt
        expect(presetOpts).toEqual(bareOpts)
        expect(presetOpts.extensionPaths).toEqual([env.extA, env.extC])
        expect(presetOpts.skillPaths).toEqual([env.skillDir])
        expect(presetOpts.model).toBe('p/m')
        expect(presetOpts.thinkingLevel).toBe('high')
      } finally {
        setMigrationGate(Promise.resolve())
      }
    })

    it.each(scenarios)('%s：无 override 组 spawn options 全字段相等（preset 档全空）', async (_name, userFile) => {
      try {
        const env = makeP2Env(userFile)
        await env.lifecycle.create(env.cwd, 't', { presetId: 'builtin:full' })
        await env.lifecycle.create(env.cwd, 't', {})

        const presetOpts = env.createSession.mock.calls[0][2] as Record<string, unknown>
        const bareOpts = env.createSession.mock.calls[1][2] as Record<string, unknown>
        expect(presetOpts).toEqual(bareOpts)
        // 出厂 full 的 toolMode='all' → 无 tools/excludeTools/noTools 字段；
        // 无 modelOverride/thinkingLevel → 不透传 model/thinkingLevel（pi 走全局默认）
        expect(presetOpts.model).toBeUndefined()
        expect(presetOpts.thinkingLevel).toBeUndefined()
      } finally {
        setMigrationGate(Promise.resolve())
      }
    })

    it('merge 后 builtin:full 的 resolution 与无 preset 路径逐面直比（纯数据范围）', async () => {
      const env = makeP2Env()
      // 路径 A：merge 后 getPreset('builtin:full')（真实存储态）→ resolve 展开
      const preset = env.presetService.getPreset('builtin:full')
      expect(preset).toBeDefined()
      const resolution = await env.presetService.resolve(preset!, env.cwd)
      const presetClientOptions = buildPresetClientOptions(resolution, 'p/m', 'high')
      // 路径 B：无 preset
      const bareClientOptions = buildPresetClientOptions(undefined, 'p/m', 'high')

      // 面 1：presetClientOptions 全字段（出厂 full 无 tools/flags 字段，仅 override 透出）
      expect(presetClientOptions).toEqual(bareClientOptions)
      expect(presetClientOptions).toEqual({ model: 'p/m', thinkingLevel: 'high' })
      // 面 2：extensionPaths（含顺序）——preset 链 applyPresetMode('all') vs getExtensionPaths
      expect(resolution.extensionPaths).toEqual([env.extA, env.extC])
      // 面 3：skillPaths——出厂 full noSkills 未设 → resolution.skillPaths=undefined（create 侧
      // `resolution?.skillPaths ?? getSkillPaths(cwd)` 与无 preset 路径同一 fallback 表达式）
      expect(resolution.skillPaths).toBeUndefined()
    })

    it('持久化路径：唯一差异 = launchPresetId meta + .preset.json sidecar（D3 声明侧，无第三差异）', async () => {
      try {
        const presetEnv = makeP2Env()
        const presetSummary = await presetEnv.lifecycle.create(presetEnv.cwd, 't', { presetId: 'builtin:full' })
        const bareEnv = makeP2Env()
        const bareSummary = await bareEnv.lifecycle.create(bareEnv.cwd, 't', {})

        // meta 面：preset 路径 launchPresetId='builtin:full'，无 preset 路径 undefined；
        // 其余 meta（modelId/thinkingLevel）两路径一致（全局默认播种）——W3 起三状态
        // 字段不在 SessionSummary 上，同值断言改读 lifecycle 注册表记录（双写缓存同源）。
        expect(presetSummary.launchPresetId).toBe('builtin:full')
        expect(bareSummary.launchPresetId).toBeUndefined()
        const presetRecord = presetEnv.lifecycle.get(presetSummary.id)
        const bareRecord = bareEnv.lifecycle.get(bareSummary.id)
        expect(presetRecord?.modelId).toBe(bareRecord?.modelId)
        expect(presetRecord?.thinkingLevel).toBe(bareRecord?.thinkingLevel)
        // sidecar 面：.preset.json 写入条件 = presetId 存在（preset 写 / bare 不写）；
        // V9-④ 从根源修复后 create 路径携 skipJsonlExistsGuard 放行检查（.jsonl 未 flush 也落盘）
        expect(presetEnv.persistPresetBinding).toHaveBeenCalledWith(presetEnv.sessionFile, 'builtin:full', { skipJsonlExistsGuard: true })
        expect(bareEnv.persistPresetBinding).not.toHaveBeenCalled()
      } finally {
        setMigrationGate(Promise.resolve())
      }
    })
  })
  });
})

// ======================================================================
// ← src/__tests__/model-switch-history.test.ts
// ======================================================================

describe('model-switch-history', () => {
  const dirs: string[] = []
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  let clock = 0
  const stamp = () => new Date(Date.UTC(2026, 10, 27, 0, 0, 0, (clock += 1000))).toISOString()
  // header 不在 PiSessionEntry 联合内（pi 类型层的已知盲区）：真实文件首行就是它，convertWindowEntries 运行时剥除
  const header = () => ({ type: 'session', version: 3, id: 'sess-1', timestamp: stamp(), cwd: '/p' }) as unknown as PiSessionEntry
  const modelChange = (id: string, parentId: string | null, modelId: string): PiSessionEntry => ({
    type: 'model_change',
    id,
    parentId,
    timestamp: stamp(),
    provider: 'faux',
    modelId,
  })
  // custom 记录的键序照 pi 落盘：customType / data 在前，id / parentId 在行尾
  const dataEntry = (id: string, parentId: string): PiSessionEntry => ({ type: 'custom', customType: 'x', data: { v: 1 }, id, parentId, timestamp: stamp() })
  const user = (id: string, parentId: string, text: string): PiSessionEntry => ({
    type: 'message',
    id,
    parentId,
    timestamp: stamp(),
    message: { role: 'user', content: [{ type: 'text', text }], timestamp: Date.now() },
  })

  /** 写一个会话文件，返回 { file, entries, offsetOf }；offsetOf(i) = 第 i 条 entry 的行首字节。 */
  function writeSession(entries: PiSessionEntry[]) {
    const dir = mkdtempSync(join(tmpdir(), 'msw-history-'))
    dirs.push(dir)
    const file = join(dir, 's.jsonl')
    const lines = entries.map((e) => JSON.stringify(e))
    writeFileSync(file, lines.join('\n') + '\n')
    const offsetOf = (i: number) => Buffer.byteLength(lines.slice(0, i).join('\n') + (i > 0 ? '\n' : ''))
    return { file, entries, offsetOf }
  }

  const storeWith = (convertHistory: ISessionStore['convertHistory']) => ({ convertHistory }) as unknown as ISessionStore
  const switchRows = (messages: ReturnType<typeof convertPiHistory>) => messages.filter((m) => m.modelSwitch !== undefined)

  describe('model_change entry 到达 reducer 的链路', () => {
    it('mapSessionEntries：model_change → wire 伪角色 modelChange，entryIds 对齐', () => {
      const entry = modelChange('mc1', 'p0', 'faux-1-reasoning')
      const { messages, entryIds } = mapSessionEntries([entry])
      expect(messages).toEqual([{ role: 'modelChange', provider: 'faux', modelId: 'faux-1-reasoning', timestamp: Date.parse(entry.timestamp) }])
      expect(entryIds).toEqual(['mc1'])
    })

    it('liftHistoryToEntries：伪角色 modelChange 还原成专用 model_change entry（id / 时间 / 模型）', () => {
      const entries = liftHistoryToEntries([{ role: 'modelChange', provider: 'faux', modelId: 'faux-1-b', timestamp: 1_700_000_000_000 }], ['mc9'])
      expect(entries).toEqual([
        { type: 'model_change', id: 'mc9', parentId: null, timestamp: new Date(1_700_000_000_000).toISOString(), provider: 'faux', modelId: 'faux-1-b' },
      ])
    })

    it('整条链：初始记录不出行，真实切换出行，同模型重复不出行', () => {
      const raw = mapSessionEntries([modelChange('mc0', null, 'faux-1'), modelChange('mc1', 'mc0', 'faux-1-reasoning'), modelChange('mc2', 'mc1', 'faux-1-reasoning')])
      const rows = switchRows(convertPiHistory(raw.messages, raw.entryIds))
      expect(rows).toHaveLength(1)
      expect(rows[0].content).toBe('faux-1 → faux-1-reasoning')
      expect(rows[0].modelSwitch).toEqual({ provider: 'faux', modelId: 'faux-1-reasoning', previousProvider: 'faux', previousModelId: 'faux-1' })
    })
  })

  describe('convertWindowEntries：窗口不含文件头时补模型基线', () => {
    // 会话：初始 faux-1 → 第 1 回合后切到 faux-1-reasoning → 第 2 回合后切到 faux-1-b → 第 3 回合
    const fullSession = () => [
      header(),
      modelChange('mc0', null, 'faux-1'),
      user('u1', 'mc0', '1'),
      dataEntry('c1', 'u1'),
      modelChange('mc1', 'c1', 'faux-1-reasoning'),
      user('u2', 'mc1', '2'),
      dataEntry('c2', 'u2'),
      modelChange('mc2', 'c2', 'faux-1-b'),
      user('u3', 'mc2', '3'),
      dataEntry('c3', 'u3'),
    ]

    // 下标：0 header，1 mc0，2 u1，3 c1，4 mc1，5 u2，6 c2，7 mc2，8 u3，9 c3
    // 窗口 = [u2, c2, mc2, u3, c3]（下标 5 起）：切换记录 mc2 之前，窗口里没有更早的 model_change
    const WINDOW_START = 5

    it('传了窗口来源：切换行出行，上一模型 = 窗口起点处的生效模型', () => {
      const { file, entries, offsetOf } = writeSession(fullSession())
      const rows = switchRows(convertWindowEntries(entries.slice(WINDOW_START), storeWith(convertPiHistory), null, undefined, { filePath: file, endOffset: offsetOf(WINDOW_START) }))
      expect(rows).toHaveLength(1)
      expect(rows[0].content).toBe('faux-1-reasoning → faux-1-b')
      expect(rows[0].modelSwitch).toEqual({ provider: 'faux', modelId: 'faux-1-b', previousProvider: 'faux', previousModelId: 'faux-1-reasoning' })
    })

    it('不传窗口来源：窗口内首条切换记录被记成基线，不出行（补基线之前的行为）', () => {
      const { entries } = writeSession(fullSession())
      const messages = convertWindowEntries(entries.slice(WINDOW_START), storeWith(convertPiHistory))
      expect(switchRows(messages)).toHaveLength(0)
      expect(messages.map((m) => m.role)).toEqual(['user', 'user'])
    })

    it('窗口含文件头：初始记录就在窗口里，两条切换行都出行', () => {
      const { file, entries } = writeSession(fullSession())
      const rows = switchRows(convertWindowEntries(entries, storeWith(convertPiHistory), null, undefined, { filePath: file }))
      expect(rows.map((m) => m.content)).toEqual(['faux-1 → faux-1-reasoning', 'faux-1-reasoning → faux-1-b'])
    })

    it('窗口里没有切换记录：不读文件（给不存在的路径也不抛），不产出任何消息', () => {
      // [u1, c1]：没有任何 model_change
      const { entries } = writeSession(fullSession())
      const missing = join(tmpdir(), 'msw-not-exist', 's.jsonl')
      const messages = convertWindowEntries(entries.slice(2, 4), storeWith(convertPiHistory), null, undefined, { filePath: missing })
      expect(messages.map((m) => m.role)).toEqual(['user'])
    })
  })

  describe('findModelChangeBaselineBefore：从窗口第一条的父亲沿父链回溯', () => {
    it('线性会话：取起点之前最近一条切换记录', () => {
      const { file } = writeSession([
        header(),
        modelChange('mc0', null, 'faux-1'),
        user('u1', 'mc0', '1'),
        modelChange('mc1', 'u1', 'faux-1-reasoning'),
        user('u2', 'mc1', '2'),
        modelChange('mc2', 'u2', 'faux-1-b'),
        user('u3', 'mc2', '3'),
      ])
      expect(findModelChangeBaselineBefore(file, 'mc2')).toEqual({ provider: 'faux', modelId: 'faux-1-b' })
      expect(findModelChangeBaselineBefore(file, 'mc1')).toEqual({ provider: 'faux', modelId: 'faux-1-reasoning' })
      expect(findModelChangeBaselineBefore(file, 'mc0')).toEqual({ provider: 'faux', modelId: 'faux-1' })
    })

    it('被撤子树里的切换记录不在父链上，不会被当成基线', () => {
      // a1 之后分叉：mcB → u2old 是被撤分支；u2 是当前分支，父亲仍是 a1
      const { file } = writeSession([
        header(),
        modelChange('mc0', null, 'faux-1'),
        user('u1', 'mc0', '1'),
        dataEntry('a1', 'u1'),
        modelChange('mcB', 'a1', 'faux-1-b'),
        user('u2old', 'mcB', 'old'),
        user('u2', 'a1', '2'),
      ])
      expect(findModelChangeBaselineBefore(file, 'a1')).toEqual({ provider: 'faux', modelId: 'faux-1' })
    })

    it('endOffset：只读终点之前的内容（起点在窗口内时读不到它）', () => {
      const { file, offsetOf } = writeSession([
        header(),
        modelChange('mc0', null, 'faux-1'),
        user('u1', 'mc0', '1'),
        modelChange('mc1', 'u1', 'faux-1-reasoning'),
        user('u2', 'mc1', '2'),
      ])
      // 终点 = mc1 的行首：mc1 读不到，窗口第一条 u2 的父亲 mc1 不在已读范围 → 无基线
      expect(findModelChangeBaselineBefore(file, 'mc1', offsetOf(3))).toBeUndefined()
      // 终点 = u2 的行首：mc1 在已读范围内
      expect(findModelChangeBaselineBefore(file, 'mc1', offsetOf(4))).toEqual({ provider: 'faux', modelId: 'faux-1-reasoning' })
    })

    it('文件不存在 / 起点不是合法 id → undefined，不抛', () => {
      expect(findModelChangeBaselineBefore(join(tmpdir(), 'msw-not-exist', 's.jsonl'), 'mc1')).toBeUndefined()
      const { file } = writeSession([header(), modelChange('mc0', null, 'faux-1')])
      expect(findModelChangeBaselineBefore(file, null)).toBeUndefined()
      expect(findModelChangeBaselineBefore(file, undefined)).toBeUndefined()
    })

    it('非常规文件占位：目录与 FIFO 都按无值降级，不抛不挂（G2-1/G2-2 回归）', () => {
      const dir = mkdtempSync(join(tmpdir(), 'msw-odd-file-'))
      dirs.push(dir)
      // 目录占位（readSync EISDIR 族）
      const asDir = join(dir, 's.jsonl')
      mkdirSync(asDir)
      expect(findModelChangeBaselineBefore(asDir, 'mc1')).toBeUndefined()
      // FIFO 占位（openSync 阻塞族）——mkfifo 后立刻调用，挂起会被 vitest 超时暴露
      const asFifo = join(dir, 'f.jsonl')
      spawnSync('mkfifo', [asFifo])
      expect(findModelChangeBaselineBefore(asFifo, 'mc1')).toBeUndefined()
    })
  })

  describe('forEachReversedLineChunk：endOffset 只向前读到指定位置', () => {
    it('终点落在行首：只交付终点之前的完整行', () => {
      const lines = ['{"n":1}', '{"n":2}', '{"n":3}', '{"n":4}']
      const dir = mkdtempSync(join(tmpdir(), 'msw-reverse-'))
      dirs.push(dir)
      const file = join(dir, 'r.jsonl')
      writeFileSync(file, lines.join('\n') + '\n')
      const endOffset = Buffer.byteLength(lines.slice(0, 2).join('\n') + '\n')
      const got: string[] = []
      const summary = forEachReversedLineChunk(file, { endOffset, chunkBytes: 3 }, (chunk) => {
        got.unshift(...chunk.lines)
      })
      expect(got).toEqual(lines.slice(0, 2))
      expect(summary.sawStart).toBe(true)
      expect(summary.fullyScanned).toBe(true)
    })

    it('终点为 0：无行可交付，视为已读完整段', () => {
      const dir = mkdtempSync(join(tmpdir(), 'msw-reverse-'))
      dirs.push(dir)
      const file = join(dir, 'r.jsonl')
      writeFileSync(file, '{"n":1}\n')
      let visited = 0
      const summary = forEachReversedLineChunk(file, { endOffset: 0 }, () => {
        visited += 1
      })
      expect(visited).toBe(0)
      expect(summary).toMatchObject({ fullyScanned: true, totalBytesRead: 0 })
    })
  })
})

const osHome = vi.hoisted(() => ({ current: '' }))

// ======================================================================
// ← src/__tests__/subagent-engine-history.test.ts
// ======================================================================

describe('subagent-engine-history', () => {
/**
 * subagent-engine-history 薄调用冒烟测试（dual-track-convergence D1）。
 *
 * 读取链本体（两级降级编排：①协议 read → outcome-only + 派生视图 + registry 分发）
 * 的守护测试在 core 侧 session-view-service.test.ts。本文件只断言 runtime 薄层的路由段契约：
 * - pi record → []（A1 守护：pi 历史走调用方 JSONL 直读链）
 * - 非 pi 子代理缺 handle → core 编排层防御式降级③级（结构兼容 shared Message）
 * - extractRecordEngine 路由判定（缺省 pi / 非空透传）
 */

function makeRecord(overrides: Partial<Subagent> = {}): Subagent {
  return {
    subagentId: 'sub-1',
    sessionFile: null,
    agent: 'general-purpose',
    slug: '',
    task: 'do the thing',
    status: 'running',
    startedAt: 1_000,
    ...overrides,
  } as Subagent
}

describe('extractRecordEngine（子代理路由段）', () => {
  it('engine 缺失 / 非 string / 空串 → 缺省 pi（存量子代理零迁移）', () => {
    expect(extractRecordEngine(makeRecord())).toBe(DEFAULT_SUBAGENT_ENGINE)
    expect(extractRecordEngine(makeRecord({ engine: '' } as Partial<Subagent>))).toBe('pi')
    expect(
      extractRecordEngine(makeRecord({ engine: 1 } as unknown as Partial<Subagent>)),
    ).toBe('pi')
  })

  it('非空 string 透传', () => {
    expect(extractRecordEngine(makeRecord({ engine: 'zcode' } as Partial<Subagent>))).toBe(
      'zcode',
    )
  })

  it('有原生引擎锚却缺 engine → 抛身份域错误（不按 pi 走直读链）', () => {
    const damaged = makeRecord({
      engine: undefined,
      engineHandle: {
        sessionRef: { sessionId: 'z-1', dbPath: '/tmp/zcode.sqlite' },
        poolKey: 'shared',
      },
    } as unknown as Partial<Subagent>)
    let thrown: unknown
    try {
      extractRecordEngine(damaged)
    } catch (err) {
      thrown = err
    }
    expect(thrown).toBeInstanceOf(Error)
    expect((thrown as { code?: string }).code).toBe('record_engine_identity_missing')
    expect((thrown as Error).message).toContain('sub-1')
  })
})

describe('readEngineSubagentHistory（薄调用 core 单一实现）', () => {
  it('pi record → []（pi 历史不走本链，调用方走 JSONL 直读）', async () => {
    expect(await readEngineSubagentHistory(makeRecord(), '/tmp')).toEqual([])
  })

  it('zcode 子代理缺 engineHandle → outcome-only（永不空数组，结构兼容 Message）', async () => {
    const messages = await readEngineSubagentHistory(
      makeRecord({
        engine: 'zcode',
        result: 'final answer',
        endedAt: 2_000,
      } as Partial<Subagent>),
      '/tmp',
    )
    expect(messages).toHaveLength(2)
    expect(messages[0]).toMatchObject({
      role: 'user',
      content: 'do the thing',
      status: 'complete',
      timestamp: 1_000,
    })
    expect(messages[1]).toMatchObject({
      role: 'assistant',
      content: 'final answer',
      status: 'complete',
      timestamp: 2_000,
    })
  })

  it('未来引擎（无 reader 注册）→ outcome-only 保底，不抛崩溃', async () => {
    const messages = await readEngineSubagentHistory(
      makeRecord({ engine: 'kimi', error: 'boom' } as Partial<Subagent>),
      '/tmp',
    )
    expect(messages).toHaveLength(2)
    expect(messages[1]).toMatchObject({ content: 'boom', status: 'error', error: 'boom' })
  })
})
})

describe('subagent-engine-history-protocol', () => {
// subagent-engine-history 协议客户端接线测试（W8 宿主接线，impl-plan §2.8 验收）。
//
// 覆盖范围（真实 spawn fake 引擎 CLI——协议 IO 全真，fake 只是引擎实现替身）：
// ① 三级发现消费（L1 TAIJI_AGENT_ENGINE_ROOTS → manifest 自注册 → 按需 spawn）；
// ② read 走协议（native reader 覆盖后 core 链①级 = 协议 read，派生视图复用）；
// ③ 协议失败降 outcome-only / 引擎未发现降 outcome-only（GUI source 标注的
//    数据源契约 = SessionView.source，降级事实 warn 留痕；引擎运行日志退役后无②级）；
// [ADR-0122 退役登记] ④ idle 5min 复用窗口与 ⑤ dispose 聚合上界用例已随机制删除
// （引擎实例进程级自持，复用语义改为「同实例恒复用直至 shutdown dispose」）。

// 产物挪目录修正：fixtures 资源锚点按产物位置重写（原节位于 session/__tests__）
const FIXTURE_CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures/fake-engine-cli.mjs')

const FAKE_CAPABILITIES = {
  schemaEnforcement: 'emulated',
  steer: 'unsupported',
  conversation: 'unsupported',
  personaInjection: 'prompt',
  eventGranularity: 'coarse',
  sandbox: 'none',
  sessionRead: 'full',
  resume: 'cold',
  interrupt: 'kill-only',
  permissionMode: 'ignored',
  maxTurns: false,
}

let tmpDir: string
let rootsDir: string
let dataDir: string
let spawnLog: string
const savedEnv = new Map<string, string | undefined>()

function setEnv(key: string, value: string | undefined): void {
  if (!savedEnv.has(key)) savedEnv.set(key, process.env[key])
  if (value === undefined) delete process.env[key]
  else process.env[key] = value
}

/** 在发现根写一个 fake 引擎包（manifest + 可执行 bin），返回包目录。 */
function makeFakeEnginePkg(engineId: string, modeArgs: string[] = []): string {
  const pkgDir = path.join(rootsDir, `${engineId}-subagent-cli`)
  const binDir = path.join(pkgDir, 'bin')
  fs.mkdirSync(binDir, { recursive: true })
  const pkg = {
    name: `@zhushanwen/${engineId}-subagent-cli`,
    version: '0.0.0',
    bin: { [`${engineId}-subagent-cli`]: 'bin/cli.mjs' },
    'taiji': {
      subagentEngine: {
        id: engineId,
        bin: `${engineId}-subagent-cli`,
        protocol: 1,
        capabilities: FAKE_CAPABILITIES,
        envPrefixes: ['FAKE_'],
        displayName: engineId,
      },
    },
  }
  fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify(pkg, null, 2))
  // fixture 自带 shebang（直接执行形态与 cliPath 形态共用同一份）。
  const body = fs.readFileSync(FIXTURE_CLI, 'utf8')
  fs.writeFileSync(path.join(binDir, 'cli.mjs'), body)
  fs.chmodSync(path.join(binDir, 'cli.mjs'), 0o755)
  void modeArgs
  return pkgDir
}

function makeRecord(overrides: Partial<Record<string, unknown>> = {}): Subagent {
  return {
    subagentId: 'sub-1',
    task: 'demo task',
    agent: 'worker',
    model: 'test-model',
    mode: 'background',
    slug: 'demo',
    startedAt: Date.now(),
    engine: 'fake',
    engineHandle: { sessionRef: { sessionId: 's-1' }, poolKey: 'shared' },
    ...overrides,
  } as unknown as Subagent
}

function spawnLogPids(): string[] {
  try {
    return fs.readFileSync(spawnLog, 'utf8').split('\n').filter((l) => l.trim() !== '')
  } catch {
    return []
  }
}

function truncateSpawnLog(): void {
  fs.writeFileSync(spawnLog, '')
}

beforeAll(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'w8-engine-history-'))
  rootsDir = path.join(tmpDir, 'roots')
  dataDir = path.join(tmpDir, 'data')
  fs.mkdirSync(path.join(dataDir, 'engines', 'fake', 'shared'), { recursive: true })
  spawnLog = path.join(tmpDir, 'spawn.log')
  makeFakeEnginePkg('fake')
  setEnv('TAIJI_AGENT_ENGINE_ROOTS', rootsDir)
  setEnv('TAIJI_AGENT_DATA_DIR', dataDir)
  setEnv('FAKE_SPAWN_LOG', spawnLog)
  setEnv('TAIJI_AGENT_ENGINE_NODE', undefined)
  // 托管态隔离：TaiJi 托管 env（runtime 注入的 control env）下跑测会让协议客户端误选
  // runtime transport——引擎改由外层 runtime spawn，FAKE_* env 丢失（read 恒成功、spawn
  // 日志缺席、FAKE_READ_MODE=error 不生效）。本套件锚定本地 spawn 语义（fake 引擎由
  // 测试进程直启），剥除 control env（键名 = SDK 单源常量）；standalone 态剥除为 no-op。
  setEnv(CONTROL_ENV_SOCKET, undefined)
  setEnv(CONTROL_ENV_MAIN_SESSION_ID, undefined)
})

afterEach(() => {
  resetRuntimeEngineWiringForTests()
  // env 泄漏防护：每个用例结束时恢复发现根与 CLI 模式（用例内只允许短暂改写）。
  setEnv('TAIJI_AGENT_ENGINE_ROOTS', rootsDir)
  setEnv('FAKE_READ_MODE', 'ok')
  setEnv('FAKE_DISPOSE_MODE', 'ok')
})

afterAll(async () => {
  await disposeRuntimeEngineClients()
  for (const [key, value] of savedEnv) setEnv(key, value)
  fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})

describe.skipIf(!INTEGRATION_TESTS_ENABLED)(
  `W8 runtime 协议客户端接线（subagent-engine-history）${INTEGRATION_TESTS_SKIP_REASON ? `｜skip：${INTEGRATION_TESTS_SKIP_REASON}` : ''}`,
  () => {
  it('①+② 三级发现消费 + read 走协议：L1 env 根的 fake 引擎被 spawn，①级内容来自协议 read', async () => {
    const messages = await readEngineSubagentHistory(makeRecord(), dataDir)
    // 'fake turn' 只可能来自 fake CLI 的协议 read 应答——内建 reader 链对该 id 落
    // outcome-only（"(no outcome recorded)"），协议链生效即此断言成立。
    const assistant = messages.find((m) => m.role === 'assistant')
    expect(assistant?.content).toBe('fake turn')
    // user task 前置派生视图（core 派生视图链复用）。
    expect(messages[0]?.role).toBe('user')
    expect(messages[0]?.content).toBe('demo task')
    expect(spawnLogPids()).toHaveLength(1)
  })

  it('④ 实例复用：多次 read 零新 spawn（引擎实例自持直至 shutdown dispose）', async () => {
    truncateSpawnLog()
    await readEngineSubagentHistory(makeRecord(), dataDir)
    await readEngineSubagentHistory(makeRecord(), dataDir)
    await readEngineSubagentHistory(makeRecord(), dataDir)
    expect(spawnLogPids()).toHaveLength(1) // 同引擎实例恒复用
  }, 20_000)

  it('③ 协议 read 失败 → outcome-only（引擎运行日志退役，无②级重放）', async () => {
    setEnv('FAKE_READ_MODE', 'error')
    const messages = await readEngineSubagentHistory(
      makeRecord({ result: 'sub-agent outcome', engineHandle: { sessionRef: { sessionId: 's-1' } } }),
      dataDir,
    )
    const assistant = messages.find((m) => m.role === 'assistant')
    expect(assistant?.content).toBe('sub-agent outcome')
    setEnv('FAKE_READ_MODE', 'ok')
  }, 20_000)

  it('③ 引擎未发现降 outcome-only：零发现根时返回摘要卡内容', async () => {
    setEnv('TAIJI_AGENT_ENGINE_ROOTS', path.join(tmpDir, 'empty-roots'))
    const messages = await readEngineSubagentHistory(makeRecord({ engine: 'missing' }), dataDir)
    const assistant = messages.find((m) => m.role === 'assistant')
    expect(assistant?.content).toBe('(no outcome recorded)')
  })

})
})

describe('subagent-extractor-engine', () => {
/**
 * P5 分协议历史读取链单测（设计 D6 三级降级；W8 协议化反转后 runtime ①级 = 协议 read）。
 *
 * 覆盖：
 * 1. 子代理路由段：engine 缺省 pi（存量零迁移）/ zcode / 畸形值防御
 * 2. zcode 子代理两级降级：①=协议 read，不可达 → outcome-only（[W8] 反转：db fixture
 *    存在也不被 runtime 读，发现被阻断（nodeModuleRoots: [] + 空 env）时确定落
 *    outcome-only；白名单与 shared reader 守护随逻辑留 core）
 * 3. pi 子代理 → 空数组（调用方走现有 JSONL 直读链的契约，A1 守护）
 *
 * engine/engineHandle 字段按并行任务契约防御式构造（shared Subagent 字段由该
 * 任务写入，落地前类型上不存在——测试用交叉类型模拟写侧产物）。
 */
// Mock node:os — keep all real exports, override homedir（宿主 db（存量兼容）用例的
// 受控宿主 HOME；缺省占位值不影响其余用例——它们不经绝对 dbPath 分支的白名单比对）

/** 写侧契约形状（record.engine / record.engineHandle——防御式消费的镜像构造）。 */
type EngineAwareRecord = Subagent & { engine?: string; engineHandle?: unknown }

interface EngineHandleShape { // oe-exempt:20261224:test:测试内 fixture 形态类型（单实现为当前测试形态，非生产扩展点）
  sessionRef: Record<string, string>
  poolKey: string
}

let dataDir: string

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'sa-engine-reader-'))
})

afterEach(() => {
  setRuntimeDiscoveryOptionsForTests(undefined) // 恢复缺省发现推导（防 override 跨用例残留）
  rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})

function zcodeRecord(handle: EngineHandleShape | undefined, engine = 'zcode'): EngineAwareRecord {
  const base: Subagent = {
    subagentId: 'bg-1-test',
    sessionFile: null,
    agent: 'reviewer',
    slug: 'rev',
    task: 'review the code',
    status: 'idle', // [U6] closed legacy 值已收窄出类型——终态 fixture 用归一后的两态词
    startedAt: 1756000000000,
    endedAt: 1756000005000,
    result: 'LGTM outcome text',
  }
  return { ...base, engine, ...(handle !== undefined ? { engineHandle: handle } : {}) }
}

const POOL_KEY = 'reviewer'
const DB_RELATIVE = '.zcode/cli/db/db.sqlite'
const SESSION_ID = 'sess-target'

/** 池目录布局与 extension 写侧同源（paths.ts SSOT 的消费镜像）。 */
function poolDir(): string {
  return join(dataDir, 'engines', 'zcode', POOL_KEY)
}

/** 建出与 zcode 0.16.5 同形的三表最小 schema（zcode reader ①级的真实读侧）。
 * dbFile 缺省落池目录；宿主 db（存量兼容）用例显式传入 <home>/.zcode/cli/db/db.sqlite，
 * 隔离库（现役）用例显式传入 <dataDir>/engines/zcode/session-db/db.sqlite。 */
async function createPoolDb(sessionId: string, dbFile = join(poolDir(), DB_RELATIVE)): Promise<void> {
  mkdirSync(join(dbFile, '..'), { recursive: true })
  const { DatabaseSync } = (await import('node:sqlite')) as { DatabaseSync: new (p: string) => unknown }
  type Db = {
    exec: (s: string) => void
    prepare: (s: string) => { run: (...a: unknown[]) => void }
    close: () => void
  }
  const db = new DatabaseSync(dbFile) as unknown as Db
  db.exec(
    'CREATE TABLE session (id TEXT PRIMARY KEY, time_created INTEGER);' +
      'CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, sequence INTEGER, data TEXT);' +
      'CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, sequence INTEGER, data TEXT);',
  )
  const insertSession = db.prepare('INSERT INTO session (id, time_created) VALUES (?, ?)')
  const insertMessage = db.prepare('INSERT INTO message (id, session_id, sequence, data) VALUES (?, ?, ?, ?)')
  const insertPart = db.prepare('INSERT INTO part (id, message_id, session_id, sequence, data) VALUES (?, ?, ?, ?, ?)')

  insertSession.run(sessionId, 2000)
  // user prompt（不进 turns——SessionView 是 assistant 视角）
  insertMessage.run('msg_user', sessionId, 0, JSON.stringify({ role: 'user' }))
  insertPart.run('p_u', 'msg_user', sessionId, 0, JSON.stringify({ type: 'text', text: 'the task' }))

  // assistant：turn1 = reasoning + tool + step-finish(usage)，turn2 = text + step-finish(usage)
  insertMessage.run('msg_asst', sessionId, 1, JSON.stringify({ role: 'assistant' }))
  insertPart.run('p0', 'msg_asst', sessionId, 0, JSON.stringify({ type: 'step-start' }))
  insertPart.run('p1', 'msg_asst', sessionId, 1, JSON.stringify({ type: 'reasoning', text: 'thinking hard' }))
  insertPart.run(
    'p2',
    'msg_asst',
    sessionId,
    2,
    JSON.stringify({
      type: 'tool',
      tool: 'Bash',
      state: JSON.stringify({ status: 'completed', input: { command: 'ls' }, output: 'file-a' }),
    }),
  )
  insertPart.run(
    'p3',
    'msg_asst',
    sessionId,
    3,
    JSON.stringify({ type: 'step-finish', tokens: { input: 10, output: 5, cache: { read: 1, write: 2 } } }),
  )
  insertPart.run('p4', 'msg_asst', sessionId, 4, JSON.stringify({ type: 'text', text: 'done text' }))
  insertPart.run(
    'p5',
    'msg_asst',
    sessionId,
    5,
    JSON.stringify({ type: 'step-finish', tokens: { input: 1, output: 1, cache: { read: 0, write: 0 } } }),
  )
  db.close()
}

describe('extractRecordEngine（子代理路由段）', () => {
  it('routes records without engine field to pi (存量零迁移)', () => {
    const record = zcodeRecord(undefined, undefined)
    delete (record as { engine?: string }).engine
    expect(extractRecordEngine(record)).toBe('pi')
    expect(DEFAULT_SUBAGENT_ENGINE).toBe('pi')
  })

  it('routes zcode records by engine field', () => {
    expect(extractRecordEngine(zcodeRecord(undefined))).toBe('zcode')
  })

  it('treats malformed engine values as pi（防御式检查）', () => {
    expect(extractRecordEngine(zcodeRecord(undefined, 42 as never))).toBe('pi')
    expect(extractRecordEngine(zcodeRecord(undefined, ''))).toBe('pi')
  })
})

describe.skipIf(!INTEGRATION_TESTS_ENABLED)(
  `readEngineSubagentHistory（zcode 两级降级）${INTEGRATION_TESTS_SKIP_REASON ? `｜skip：${INTEGRATION_TESTS_SKIP_REASON}` : ''}`,
  () => {
  it('W8 反转：runtime ①级走协议 read，隔离库 dbPath 在白名单内也不再直读——协议不可达落 outcome-only', async () => {
    // [W8 D9 反转] runtime 不再 import 引擎实现直读 sqlite：①级 = 协议 read（spawn
    // 引擎 CLI）。db fixture 存在且路径在白名单集合内也不被 runtime 消费——本用例
    // 以「发现确定性为零」（nodeModuleRoots: [] + 空 env）阻断协议 read，断言降
    // outcome-only（db 白名单/shared reader 的守护已随逻辑留在 core）。
    setRuntimeDiscoveryOptionsForTests({ nodeModuleRoots: [], env: {} })
    const isolatedDb = join(dataDir, 'engines', 'zcode', 'session-db', 'db.sqlite')
    await createPoolDb(SESSION_ID, isolatedDb)
    const messages = await readEngineSubagentHistory(
      zcodeRecord({
        sessionRef: { dbPath: isolatedDb, sessionId: SESSION_ID },
        poolKey: POOL_KEY,
      }),
      dataDir,
    )
    expect(messages).toHaveLength(2)
    expect(messages[0]?.role).toBe('user')
    expect(messages[1]?.role).toBe('assistant')
    expect(messages[1]?.content).toBe('LGTM outcome text')
  })

  it('W8 反转：宿主库存量 dbPath 同样不直读——落 outcome-only', async () => {
    setRuntimeDiscoveryOptionsForTests({ nodeModuleRoots: [], env: {} })
    // homedir mock 指向 tmp 构造的宿主 HOME，db 建在 <home>/.zcode/cli/db/db.sqlite
    // （存量子代理的绝对 dbPath 形态）——db 存在也未被读取：runtime 零 sqlite 通道
    const hostHome = mkdtempSync(join(tmpdir(), 'sa-host-home-'))
    osHome.current = hostHome
    try {
      const hostDb = join(hostHome, DB_RELATIVE)
      await createPoolDb(SESSION_ID, hostDb)
      const messages = await readEngineSubagentHistory(
        zcodeRecord({ sessionRef: { dbPath: hostDb, sessionId: SESSION_ID }, poolKey: POOL_KEY }),
        dataDir,
      )
      // ③级 outcome（db 不被读）
      expect(messages).toHaveLength(2)
      expect(messages[1]?.content).toBe('LGTM outcome text')
      expect(JSON.stringify(messages)).not.toContain('done text')
    } finally {
      osHome.current = ''
      rmSync(hostHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('W8 反转：池内相对 dbPath 同理不直读——落 outcome-only', async () => {
    setRuntimeDiscoveryOptionsForTests({ nodeModuleRoots: [], env: {} })
    await createPoolDb(SESSION_ID)
    const messages = await readEngineSubagentHistory(
      zcodeRecord({ sessionRef: { dbPath: DB_RELATIVE, sessionId: SESSION_ID }, poolKey: POOL_KEY }),
      dataDir,
    )

    // db 存在但 runtime 不直读（①级已外移引擎协议范围）→ ③级
    expect(messages).toHaveLength(2)
    expect(messages[1]?.content).toBe('LGTM outcome text')
    expect(JSON.stringify(messages)).not.toContain('thinking hard')
  })

  it('outcome-only: projects task + outcome when protocol read unavailable', async () => {
    const messages = await readEngineSubagentHistory(
      zcodeRecord({ sessionRef: { dbPath: DB_RELATIVE, sessionId: SESSION_ID }, poolKey: POOL_KEY }),
      dataDir,
    )

    expect(messages).toHaveLength(2)
    expect(messages[0]?.role).toBe('user')
    expect(messages[0]?.content).toBe('review the code')
    expect(messages[1]?.role).toBe('assistant')
    expect(messages[1]?.content).toBe('LGTM outcome text')
    expect(messages[1]?.status).toBe('complete')
  })

  it('tier3 error shape: error text without result', async () => {
    const base = zcodeRecord({ sessionRef: {}, poolKey: POOL_KEY })
    const record: EngineAwareRecord = { ...base, result: undefined, error: 'engine_run_failed: boom' }
    const messages = await readEngineSubagentHistory(record, dataDir)
    expect(messages[1]?.content).toBe('engine_run_failed: boom')
    expect(messages[1]?.status).toBe('error')
  })

  it('rejects db path escaping the pool dir (①级白名单)', async () => {
    // 绝对路径形态落在池外（/tmp 下）——resolve 后不在 poolDir 内必须被拒绝
    const outsideDb = join(dataDir, 'outside.sqlite')
    const messages = await readEngineSubagentHistory(
      zcodeRecord({
        sessionRef: { dbPath: outsideDb, sessionId: SESSION_ID },
        poolKey: POOL_KEY,
      }),
      dataDir,
    )
    // ①级拒绝 → outcome-only
    expect(messages[1]?.content).toBe('LGTM outcome text')
  })

  it('degrades to outcome-only when engineHandle is missing (空值防御)', async () => {
    const messages = await readEngineSubagentHistory(zcodeRecord(undefined), dataDir)
    expect(messages[1]?.content).toBe('LGTM outcome text')
  })

  it('degrades to outcome-only for unknown engines (未来引擎保底)', async () => {
    const messages = await readEngineSubagentHistory(zcodeRecord(undefined, 'claude-code'), dataDir)
    expect(messages[1]?.content).toBe('LGTM outcome text')
  })

  it('tier1 defined-empty view → 非空壳派生视图，占位 content === shared 常量（D6 契约钉子）', async () => {
    // ①级 defined-empty：db 存在且 session 可读，但 send 后、首个 assistant content
    // 持久化前——collectTurns 只收 assistant 消息 → {turns: [], source: 'native'}。
    // db 建到池内相对路径（createPoolDb 同款 schema），仅插 user prompt。
    const dbFile = join(poolDir(), DB_RELATIVE)
    mkdirSync(join(dbFile, '..'), { recursive: true })
    const { DatabaseSync } = (await import('node:sqlite')) as { DatabaseSync: new (p: string) => unknown }
    type Db = {
      exec: (s: string) => void
      prepare: (s: string) => { run: (...a: unknown[]) => void }
      close: () => void
    }
    const db = new DatabaseSync(dbFile) as unknown as Db
    db.exec(
      'CREATE TABLE session (id TEXT PRIMARY KEY, time_created INTEGER);' +
        'CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, sequence INTEGER, data TEXT);' +
        'CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, sequence INTEGER, data TEXT);',
    )
    db.prepare('INSERT INTO session (id, time_created) VALUES (?, ?)').run(SESSION_ID, 2000)
    db.prepare('INSERT INTO message (id, session_id, sequence, data) VALUES (?, ?, ?, ?)').run(
      'msg_user',
      SESSION_ID,
      0,
      JSON.stringify({ role: 'user' }),
    )
    db.close()

    // fixture 约束（设计 D6）：result 与 error 必须双缺——:450 三选一
    // (result ?? error ?? 占位)，带任一则断言走不到占位分支、守护空转。
    // 无协议 reader → outcome-only 占位派生视图。
    const base = zcodeRecord({ sessionRef: { dbPath: DB_RELATIVE, sessionId: SESSION_ID }, poolKey: POOL_KEY })
    const record: EngineAwareRecord = { ...base, result: undefined, error: undefined }

    const messages = await readEngineSubagentHistory(record, dataDir)
    // 非空壳：≥2 条（task + 占位 assistant），不再返回「仅 task」
    expect(messages.length).toBeGreaterThanOrEqual(2)
    expect(messages[0]?.role).toBe('user')
    expect(messages[0]?.content).toBe('review the code')
    const placeholder = messages.find((m) => m.role === 'assistant')
    expect(placeholder).toBeDefined()
    // 同值钉子：core outcome-only 本地常量若与 shared 权威值漂移，此处翻红
    expect(placeholder?.content).toBe(SUBAGENT_OUTCOME_PLACEHOLDER)
  })
})

describe('readEngineSubagentHistory（pi 契约）', () => {
  it('returns empty array for pi records — caller keeps existing JSONL chain (A1)', async () => {
    const record = zcodeRecord(undefined, 'pi')
    delete (record as { engineHandle?: unknown }).engineHandle
    await expect(readEngineSubagentHistory(record, dataDir)).resolves.toEqual([])
  })
})
})
