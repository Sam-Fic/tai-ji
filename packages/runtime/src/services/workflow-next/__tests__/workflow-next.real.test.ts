/** @real-impl src/infra/workflow-next/action-reply-io.ts, src/infra/workflow-next/projection-io.ts */
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { WorkflowRunView } from '@taiji/shared/workflow-next'
import {
  decodeWorkflowModelArg,
  readSpillEnvelope,
  workflowActionReplyPath,
  workflowRunLogPath,
  workflowRunSpillDir,
  workflowRunsDir,
  type WorkflowRunEvent,
} from '@zhushanwen/subagent-core/workflow'

import { logger } from '../../../infra/logger.js'
import { createWorkflowNextActionReplyIo } from '../../../infra/workflow-next/action-reply-io.js'
import { createWorkflowNextProjectionIo } from '../../../infra/workflow-next/projection-io.js'
import {
  WorkflowNextControl,
  type WorkflowNextControlAction,
  type WorkflowNextControlDeps,
  type WorkflowNextPromptClient,
} from '../control.js'
import { WorkflowNextProjection } from '../run-projection.js'
import {
  InMemoryRunLogStore,
  LEGACY_WF2_RUN_ID,
  RUN_ID_A,
  runCreated,
  runInterrupted,
  standardLog,
  stepStarted,
} from './helpers/in-memory-run-store.js'

const SESSION = 'sess-1'
const tempDirs: string[] = []

function makeTempDataDir(): string {
  const dir = join(tmpdir(), `taiji-wf-test-${randomUUID()}`)
  mkdirSync(dir, { recursive: true })
  tempDirs.push(dir)
  return dir
}

/** 控制面构造 helper：回执 IO 端口注入 infra fs 实装（与组合根同源；services 层零 node:fs）。 */
function makeControl(deps: Omit<WorkflowNextControlDeps, 'replyIo'>): WorkflowNextControl {
  return new WorkflowNextControl({ ...deps, replyIo: createWorkflowNextActionReplyIo() })
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  }
  vi.restoreAllMocks()
})

// ======================================================================
// ← src/services/workflow-next/__tests__/control.test.ts（真实 tmpdir fs 段）
// ======================================================================

const REQUEST_ID = '11111111-2222-4333-8444-555555555555'

function writeReceiptAtomic(replyPath: string, payload: unknown): void {
  mkdirSync(dirname(replyPath), { recursive: true })
  const tmp = `${replyPath}.tmp`
  writeFileSync(tmp, JSON.stringify(payload), 'utf8')
  renameSync(tmp, replyPath)
}

/** 提取 prompt 命令串末尾 `--__req <id>`（剥离后返回 [命令主体, requestId]）。 */
function splitReqCommand(text: string): [string, string] {
  const marker = ' --__req '
  const idx = text.lastIndexOf(marker)
  if (idx < 0) throw new Error(`prompt missing --__req suffix: ${text}`)
  return [text.slice(0, idx), text.slice(idx + marker.length)]
}

function mockPromptClient(prompt: WorkflowNextPromptClient['prompt']): WorkflowNextPromptClient {
  return { getCommands: async () => [{ name: 'workflows' }], prompt }
}

describe('动词映射 + 同步回执读取', () => {
  it('stop / discard / resume / setModel → 命令串末尾追加 --__req <uuid>，回执 ok:true 后 resolve {ok:true} 并即删文件', async () => {
    const dataDir = makeTempDataDir()
    const prompts: string[] = []
    const bodies: string[] = []
    const client = mockPromptClient((text) => {
      prompts.push(text)
      const [body, reqId] = splitReqCommand(text)
      bodies.push(body)
      const replyPath = workflowActionReplyPath(SESSION, reqId, dataDir)
      writeReceiptAtomic(replyPath, { ok: true, view: { runId: RUN_ID_A } })
      return Promise.resolve({ disposition: 'handled' })
    })
    const control = makeControl({ getClient: () => client, dataDir, createRequestId: () => REQUEST_ID })
    await expect(control.action(SESSION, 'stop', RUN_ID_A)).resolves.toEqual({ ok: true })
    await expect(control.action(SESSION, 'discard', RUN_ID_A)).resolves.toEqual({ ok: true })
    await expect(control.action(SESSION, 'resume', RUN_ID_A)).resolves.toEqual({ ok: true })
    const m1 = { provider: 'p1', modelId: 'm1' }
    const m2 = { provider: 'p1', modelId: 'm1', thinkingLevel: 'high' }
    await expect(control.action(SESSION, 'setModel', RUN_ID_A, m1)).resolves.toEqual({ ok: true })
    await expect(control.action(SESSION, 'setModel', RUN_ID_A, m2)).resolves.toEqual({ ok: true })

    expect(bodies[0]).toBe(`/workflows stop ${RUN_ID_A}`)
    expect(bodies[1]).toBe(`/workflows discard ${RUN_ID_A}`)
    expect(bodies[2]).toBe(`/workflows resume ${RUN_ID_A}`)
    const modelPrefix = `/workflows model ${RUN_ID_A} --__model `
    expect(bodies[3]?.startsWith(modelPrefix)).toBe(true)
    expect(bodies[4]?.startsWith(modelPrefix)).toBe(true)
    expect(decodeWorkflowModelArg(bodies[3]!.slice(modelPrefix.length))).toEqual(m1)
    expect(decodeWorkflowModelArg(bodies[4]!.slice(modelPrefix.length))).toEqual(m2)
    expect(prompts.every((p) => splitReqCommand(p)[1].length > 0)).toBe(true)
    for (const p of prompts) {
      expect(existsSync(workflowActionReplyPath(SESSION, splitReqCommand(p)[1], dataDir))).toBe(false)
    }
  })

  it('prompt resolve 后读回执（不依赖 prompt 期间预写——resolve 前最后一刻落盘也可读到）', async () => {
    const dataDir = makeTempDataDir()
    const client = mockPromptClient((text) => {
      const [, reqId] = splitReqCommand(text)
      const replyPath = workflowActionReplyPath(SESSION, reqId, dataDir)
      writeReceiptAtomic(replyPath, { ok: true })
      return Promise.resolve('handled')
    })
    const control = makeControl({ getClient: () => client, dataDir, createRequestId: () => REQUEST_ID })
    await expect(control.action(SESSION, 'stop', RUN_ID_A)).resolves.toEqual({ ok: true })
    expect(existsSync(workflowActionReplyPath(SESSION, REQUEST_ID, dataDir))).toBe(false)
  })

  it('回执 ok:false → reject Error(message) 且透传原 code，回执文件被清理', async () => {
    const dataDir = makeTempDataDir()
    let writtenPath = ''
    const client = mockPromptClient((text) => {
      const [, reqId] = splitReqCommand(text)
      writtenPath = workflowActionReplyPath(SESSION, reqId, dataDir)
      writeReceiptAtomic(writtenPath, { ok: false, error: { code: 'already_terminal', message: 'run already settled' } })
      return Promise.resolve('handled')
    })
    const control = makeControl({ getClient: () => client, dataDir, createRequestId: () => REQUEST_ID })
    await expect(control.action(SESSION, 'stop', RUN_ID_A)).rejects.toMatchObject({
      message: 'run already settled',
      code: 'already_terminal',
    })
    expect(existsSync(writtenPath)).toBe(false)
  })

  it('prompt resolve 但不写回执文件 → reject code=workflow_action_reply_missing', async () => {
    const dataDir = makeTempDataDir()
    const client = { getCommands: async () => [{ name: 'workflows' }], prompt: vi.fn(() => Promise.resolve('handled')) }
    const control = makeControl({ getClient: () => client, dataDir, createRequestId: () => REQUEST_ID })
    await expect(control.action(SESSION, 'resume', RUN_ID_A)).rejects.toMatchObject({
      code: 'workflow_action_reply_missing',
    })
    expect(client.prompt).toHaveBeenCalledWith(`/workflows resume ${RUN_ID_A} --__req ${REQUEST_ID}`)
  })

  it('回执非合法 JSON / 形状非法（含 error:null 畸形）→ reject code=workflow_action_reply_invalid 且文件清理', async () => {
    const dataDir = makeTempDataDir()
    const replyPath = workflowActionReplyPath(SESSION, REQUEST_ID, dataDir)
    const cases: Array<'raw' | unknown> = [
      '{broken-json',
      { nonsense: true },
      { ok: 'yes' },
      null,
      { ok: false },
      { ok: false, error: null },
      { ok: false, error: { code: 123, message: 'bad code type' } },
    ]
    for (const payload of cases) {
      writeReceiptAtomic(replyPath, { placeholder: true }) // 先确保目录在
      if (payload === '{broken-json') writeFileSync(replyPath, payload, 'utf8')
      else writeFileSync(replyPath, JSON.stringify(payload), 'utf8')
      const control = makeControl({
        getClient: () => mockPromptClient(() => Promise.resolve('ok')),
        dataDir,
        createRequestId: () => REQUEST_ID,
      })
      await expect(control.action(SESSION, 'stop', RUN_ID_A)).rejects.toMatchObject({
        code: 'workflow_action_reply_invalid',
      })
      expect(existsSync(replyPath)).toBe(false)
    }
  })
})
describe('错误面（带码错误、命令注册门控与非活跃硬拒）', () => {
  it('prompt reject（带 code）→ 原 Error 对象原样抛出（透传 code），尽力清理残留回执与 .tmp', async () => {
    const dataDir = makeTempDataDir()
    const origErr = Object.assign(new Error('pi rpc transport broken'), { code: 'EPIPE' })
    const replyPath = workflowActionReplyPath(SESSION, REQUEST_ID, dataDir)

    const control = makeControl({
      getClient: () => ({
        getCommands: async () => [{ name: 'workflows' }],
        prompt: () => {
          writeReceiptAtomic(replyPath, { ok: false, error: { code: 'late', message: 'late' } })
          writeFileSync(`${replyPath}.tmp`, 'partial', 'utf8')
          return Promise.reject(origErr)
        },
      }),
      dataDir,
      createRequestId: () => REQUEST_ID,
    })
    await expect(control.action(SESSION, 'stop', RUN_ID_A)).rejects.toBe(origErr)
    await expect(control.action(SESSION, 'stop', RUN_ID_A)).rejects.toMatchObject({ code: 'EPIPE', message: 'pi rpc transport broken' })
    expect(existsSync(replyPath)).toBe(false)
    expect(existsSync(`${replyPath}.tmp`)).toBe(false)
  })

  it('prompt reject（无 code 裸 Error）→ 包装 workflow_action_prompt_failed 保留原因文本，并清理 replyPath 与 .tmp', async () => {
    const dataDir = makeTempDataDir()
    const replyPath = workflowActionReplyPath(SESSION, REQUEST_ID, dataDir)
    const control = makeControl({
      getClient: () => ({
        getCommands: async () => [{ name: 'workflows' }],
        prompt: () => {
          writeReceiptAtomic(replyPath, { ok: true })
          writeFileSync(`${replyPath}.tmp`, 'partial', 'utf8')
          return Promise.reject(new Error('pi stdin EPIPE broken pipe'))
        },
      }),
      dataDir,
      createRequestId: () => REQUEST_ID,
    })
    await expect(control.action(SESSION, 'stop', RUN_ID_A)).rejects.toMatchObject({
      code: 'workflow_action_prompt_failed',
      message: 'pi stdin EPIPE broken pipe',
    })
    expect(existsSync(replyPath)).toBe(false)
    expect(existsSync(`${replyPath}.tmp`)).toBe(false)
  })

  it('getCommands 不含 workflows → reject workflow_next_command_unavailable 且 prompt 零调用、不建目录', async () => {
    const dataDir = makeTempDataDir()
    const prompt = vi.fn(() => Promise.resolve({ disposition: 'handled' }))
    const control = makeControl({
      getClient: () => ({ getCommands: async () => [{ name: 'compact' }, { name: 'goal' }], prompt }),
      dataDir,
      createRequestId: () => REQUEST_ID,
    })
    await expect(control.action(SESSION, 'stop', RUN_ID_A)).rejects.toMatchObject({
      code: 'workflow_next_command_unavailable',
    })
    expect(prompt).not.toHaveBeenCalled()
    expect(existsSync(join(dataDir, 'ext-sessions'))).toBe(false)
  })

  it('getCommands 自身 reject → 包装 workflow_next_command_unavailable 且保留原因文本，prompt 零调用', async () => {
    const dataDir = makeTempDataDir()
    const prompt = vi.fn(() => Promise.resolve({ disposition: 'handled' }))
    const control = makeControl({
      getClient: () => ({ getCommands: () => Promise.reject(new Error('rpc get_commands timed out')), prompt }),
      dataDir,
      createRequestId: () => REQUEST_ID,
    })
    await expect(control.action(SESSION, 'stop', RUN_ID_A)).rejects.toMatchObject({
      code: 'workflow_next_command_unavailable',
    })
    await expect(control.action(SESSION, 'stop', RUN_ID_A)).rejects.toThrow(/rpc get_commands timed out/)
    expect(prompt).not.toHaveBeenCalled()
  })

  it('prompt resolve { disposition: started }（未按 slash 命令同步处理）→ reject workflow_next_command_unavailable 并清理回执', async () => {
    const dataDir = makeTempDataDir()
    const replyPath = workflowActionReplyPath(SESSION, REQUEST_ID, dataDir)
    const control = makeControl({
      getClient: () => ({
        getCommands: async () => [{ name: 'workflows' }],
        prompt: () => {
          writeReceiptAtomic(replyPath, { ok: true })
          return Promise.resolve({ disposition: 'started' })
        },
      }),
      dataDir,
      createRequestId: () => REQUEST_ID,
    })
    await expect(control.action(SESSION, 'stop', RUN_ID_A)).rejects.toMatchObject({
      code: 'workflow_next_command_unavailable',
    })
    expect(existsSync(replyPath)).toBe(false)
  })

  it('非法 runId 提前拒发：code=invalid_params 且不触 client', async () => {
    const dataDir = makeTempDataDir()
    const prompt = vi.fn(() => Promise.resolve('ok'))
    const control = makeControl({ getClient: () => mockPromptClient(prompt), dataDir })
    await expect(control.action(SESSION, 'stop', '../escape')).rejects.toMatchObject({ code: 'invalid_params' })
    await expect(control.action(SESSION, 'stop', '../escape')).rejects.toThrow(/wf-<uuid v4>/)
    await expect(control.action(SESSION, 'stop', 'wf-not-a-uuid')).rejects.toMatchObject({ code: 'invalid_params' })
    expect(prompt).not.toHaveBeenCalled()
  })

  it('会话不活跃（getClient undefined 或 client.exited=true）：code=session_not_active，不发 prompt 不建目录', async () => {
    const dataDir = makeTempDataDir()
    const prompt = vi.fn(() => Promise.resolve('ok'))
    const control1 = makeControl({ getClient: () => undefined, dataDir })
    await expect(control1.action(SESSION, 'stop', RUN_ID_A)).rejects.toMatchObject({ code: 'session_not_active' })
    await expect(control1.action(SESSION, 'stop', RUN_ID_A)).rejects.toThrow(`Session ${SESSION} not active`)
    const control2 = makeControl({ getClient: () => ({ getCommands: async () => [{ name: 'workflows' }], prompt, exited: true }), dataDir })
    await expect(control2.action(SESSION, 'stop', RUN_ID_A)).rejects.toMatchObject({ code: 'session_not_active' })
    expect(prompt).not.toHaveBeenCalled()
    expect(existsSync(join(dataDir, 'ext-sessions'))).toBe(false)
  })

  it('setModel 缺 model 或 model 含空白/空 provider：code=invalid_params，先于 getClient / prompt fail-fast', async () => {
    const dataDir = makeTempDataDir()
    const getClient = vi.fn(() => mockPromptClient(() => Promise.resolve('ok')))
    const control = makeControl({ getClient, dataDir })
    await expect(control.action(SESSION, 'setModel', RUN_ID_A)).rejects.toMatchObject({ code: 'invalid_params' })
    await expect(control.action(SESSION, 'setModel', RUN_ID_A)).rejects.toThrow(/model is required/)
    await expect(control.action(SESSION, 'setModel', RUN_ID_A, { provider: 'p 1', modelId: 'm1' })).rejects.toMatchObject({ code: 'invalid_params' })
    await expect(control.action(SESSION, 'setModel', RUN_ID_A, { provider: '', modelId: 'm1' })).rejects.toMatchObject({ code: 'invalid_params' })
    await expect(control.action(SESSION, 'bogus' as WorkflowNextControlAction, RUN_ID_A)).rejects.toMatchObject({ code: 'invalid_params' })
    expect(getClient).not.toHaveBeenCalled()
    expect(existsSync(join(dataDir, 'ext-sessions'))).toBe(false)
  })
})
// ======================================================================
// ← src/services/workflow-next/__tests__/run-projection.test.ts（真实 tmpdir fs 段）
// ======================================================================

/** 单 run 读取辅助（走 listViews 拉取通道，顺带触发磁盘 size 水位收敛）。 */
function viewOf(projection: WorkflowNextProjection, sessionId: string, runId: string): WorkflowRunView | undefined {
  return projection.listViews(sessionId).find((v) => v.runId === runId)
}
describe('WorkflowNextProjection：P1-8 默认 IO 回落（真实 fs 读空）', () => {
  it('P1-8：默认 IO 未显式传 dataDir 时回落 getDataDir()（读空不抛 core_host_not_configured；只读 env 不污染共享池）', () => {
    // 测试防线已将 TAIJI_AGENT_DATA_DIR 固定在 tmp 隔离目录，只读不改写（zero-mock-pool 禁 envWrite）。
    expect(process.env.TAIJI_AGENT_DATA_DIR).toBeTruthy()
    const projection = new WorkflowNextProjection({ io: createWorkflowNextProjectionIo() }) // 不显式传 dataDir，走缺省 getDataDir() 路径推导
    const sid = `nonexistent-p18-proj-${process.pid}`
    expect(projection.listViews(sid)).toEqual([])
  })
})
describe('projection-io 真实 fs 实装（readdir/stat/readRunLogEventsWithBytes）', () => {
  it('目录枚举按 isWorkflowRunId 白名单过滤；readEvents/statSize 读真实 run log；缺目录返回空/undefined', () => {
    const base = makeTempDataDir()
    const sid = 'sess-proj-io'
    const io = createWorkflowNextProjectionIo(base)
    expect(io.listRunIds(sid)).toEqual([])
    expect(typeof io.statSize).toBe('function')
    expect(io.statSize?.(sid, RUN_ID_A)).toBeUndefined()

    const runsDir = workflowRunsDir(sid, base)
    mkdirSync(runsDir, { recursive: true })
    const events = standardLog(RUN_ID_A, sid)
    const text = events.map((e) => JSON.stringify(e)).join('\n') + '\n'
    writeFileSync(workflowRunLogPath(sid, RUN_ID_A, base), text, 'utf8')
    writeFileSync(join(runsDir, 'notes.txt'), 'x', 'utf8')
    writeFileSync(join(runsDir, `${LEGACY_WF2_RUN_ID}.jsonl`), '', 'utf8')
    writeFileSync(join(runsDir, 'wf-not-a-uuid.jsonl'), '', 'utf8')

    expect(io.listRunIds(sid)).toEqual([RUN_ID_A])
    const cold = io.readEvents(sid, RUN_ID_A)
    expect(cold.events).toEqual(events)
    expect(cold.consumedBytes).toBe(Buffer.byteLength(text, 'utf8'))
    expect(io.statSize?.(sid, RUN_ID_A)).toBe(Buffer.byteLength(text, 'utf8'))
  })

  it('非 ENOENT（路径中间是文件）：listRunIds warn 并抛出，statSize warn 后降级 undefined', () => {
    const base = makeTempDataDir()
    const blocker = join(base, 'not-a-dir')
    writeFileSync(blocker, 'x', 'utf8')
    const io = createWorkflowNextProjectionIo(blocker)
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {})

    expect(() => io.listRunIds(SESSION)).toThrow()
    expect(warn).toHaveBeenCalled()
    warn.mockClear()
    expect(io.statSize?.(SESSION, RUN_ID_A)).toBeUndefined()
    expect(warn).toHaveBeenCalled()
  })
})
describe('WorkflowNextProjection：视图派生（真实 fs spill 校验）', () => {
  it('settledReplayable：spill 指针缺失/文件不可读 → replay_unavailable；完整内联 result → 放行', () => {
    const dataDir = makeTempDataDir()
    const envelope = { ok: true, value: { big: 'x'.repeat(20) }, rawText: 'raw' }
    const bytes = Buffer.from(JSON.stringify(envelope), 'utf8')
    const sha256 = createHash('sha256').update(bytes).digest('hex')
    const spillRef = 'wf-test-spill-1.json'
    const spillDir = workflowRunSpillDir(SESSION, dataDir)
    mkdirSync(spillDir, { recursive: true })
    writeFileSync(join(spillDir, spillRef), bytes)

    const stepWithSpill: WorkflowRunEvent = {
      type: 'step.settled',
      seq: 3,
      ts: 1020,
      stepIndex: 0,
      attempt: 1,
      outcome: 'done',
      spill: { ref: spillRef, sha256 },
    }
    const makeStore = (settled: WorkflowRunEvent) => {
      const s = new InMemoryRunLogStore()
      s.seed(SESSION, RUN_ID_A, [runCreated(1, RUN_ID_A, SESSION), stepStarted(2, 0, 1010), settled, runInterrupted(4, 1030)])
      return s
    }

    const okProj = new WorkflowNextProjection({ io: makeStore(stepWithSpill), dataDir })
    expect(viewOf(okProj, SESSION, RUN_ID_A)?.resumable).toEqual({ resumable: true })

    const wrongHash: WorkflowRunEvent = { ...stepWithSpill, spill: { ref: spillRef, sha256: '0'.repeat(64) } }
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {})
    const badHashProj = new WorkflowNextProjection({ io: makeStore(wrongHash), dataDir })
    expect(viewOf(badHashProj, SESSION, RUN_ID_A)?.resumable).toEqual({ resumable: false, code: 'replay_unavailable' })
    expect(viewOf(badHashProj, SESSION, RUN_ID_A)?.ops.resume.allowed).toBe(false)

    const missingFile: WorkflowRunEvent = { ...stepWithSpill, spill: { ref: 'nonexistent-spill.json', sha256 } }
    const missingProj = new WorkflowNextProjection({ io: makeStore(missingFile), dataDir })
    expect(viewOf(missingProj, SESSION, RUN_ID_A)?.resumable).toEqual({ resumable: false, code: 'replay_unavailable' })

    expect(warnSpy).toHaveBeenCalled()
  })
})
describe('WorkflowNextProjection：外置 spill 缓存（真实 fs）', () => {
  it('外置 spill 内容寻址缓存：多次 listViews 的 spill 读取/校验次数不随次数线性增长；dropSession 释放缓存', () => {
    const dataDir = makeTempDataDir()
    const envelope = { ok: true, value: { big: 'x'.repeat(20) }, rawText: 'raw' }
    const bytes = Buffer.from(JSON.stringify(envelope), 'utf8')
    const sha256 = createHash('sha256').update(bytes).digest('hex')
    const spillRef = 'wf-test-spill-cache.json'
    const spillDir = workflowRunSpillDir(SESSION, dataDir)
    mkdirSync(spillDir, { recursive: true })
    writeFileSync(join(spillDir, spillRef), bytes)

    const stepWithSpill: WorkflowRunEvent = {
      type: 'step.settled', seq: 3, ts: 1020, stepIndex: 0, attempt: 1, outcome: 'done', spill: { ref: spillRef, sha256 },
    }
    const store = new InMemoryRunLogStore()
    store.seed(SESSION, RUN_ID_A, [runCreated(1, RUN_ID_A, SESSION), stepStarted(2, 0, 1010), stepWithSpill, runInterrupted(4, 1030)])

    let verifyCalls = 0
    const projection = new WorkflowNextProjection({
      io: store,
      dataDir,
      verifySpill: (spill, dir) => {
        verifyCalls += 1
        readSpillEnvelope(spill, dir)
      },
    })
    for (let i = 0; i < 6; i++) {
      expect(viewOf(projection, SESSION, RUN_ID_A)?.resumable).toEqual({ resumable: true })
    }
    expect(verifyCalls).toBe(1) // 同 (artifactsDir, ref, sha256) 只校验一次，与 listViews 次数无关

    projection.dropSession(SESSION)
    expect(viewOf(projection, SESSION, RUN_ID_A)?.resumable).toEqual({ resumable: true })
    expect(verifyCalls).toBe(2) // dropSession 清理缓存后重拉重新校验
  })
})
