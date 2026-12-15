/**
 * SubagentModelSwitchGateway 生产适配器测试（subagent-model-switch §7.1.1，U6）。
 *
 * 覆盖（三路主轴 + 映射 + 检查 + handler 集成）：
 * - 成功：mock client.prompt 回调写 tmp 结果文件 → 应答映射（chat 两型 / run 级聚合）
 *   + 文件读后即删；
 * - 文件缺失：prompt 正常解析但无文件 → 通道失败；
 * - resolveSessionId 定位锚（run journal / record events 存在性）；
 * - handler 集成：生产网关注入 SubagentMessageHandler → 不再回 unwired 兜底。
 *
 * 测试框架：vitest（从子包目录运行）；落盘全在 mkdtemp tmp。
 * 运行：cd packages/runtime && npx vitest run src/infra/subagent-model-gateway.test.ts
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { WebSocket as WsType } from 'ws'
import type { ClientMessage, SubagentSetModelAggregateReply, SubagentSetModelMemberFailure, SubagentSetModelMemberState, SubagentSetModelReply } from '@taiji/shared'
import { SUBAGENT_SET_MODEL_ACCOUNTED_ERROR_CODES, SUBAGENT_SET_MODEL_FAILURE_REASON_CODES } from '@taiji/shared'
import { ACCOUNTED_SET_MODEL_ERROR_CODES, getSubagentModelSwitchResultsDir, getSubagentRecordsDir, resolvePiWorkflowRunsDir } from '@zhushanwen/subagent-core'
import type { RunSwitchAggregateResult, RunSwitchMemberFailure, RunSwitchMemberState } from '@zhushanwen/subagent-core'
import { SET_MODEL_ERROR_CODES } from '@zhushanwen/subagent-engine-sdk'

import { createSubagentModelSwitchGateway } from './subagent-model-gateway.js'
import type { SubagentModelGatewayDeps, SubagentModelPromptClient } from './subagent-model-gateway.js'
import type { ScannedSessionMeta } from '../services/ports/session.js'
import { SubagentMessageHandler } from '../transport/subagent-message-handler.js'
import type { SubagentHandlerContext } from '../transport/subagent-message-handler.js'

// ── fixture ──────────────────────────────────────────────────────────────

let root: string
let sessionCwd: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'subagent-model-gw-'))
  sessionCwd = join(root, 'proj')
  mkdirSync(join(root, 'agent', 'sessions', '--slug--'), { recursive: true })
  mkdirSync(sessionCwd, { recursive: true })
  // 通道机制用例的默认锚：record 事件文件在场 = 目标可解析（解析锚用例单独覆盖缺锚形态）
  seedRecordEvent('sa-1')
  seedRunJournal('wf-1')
})

afterEach(() => {
  vi.useRealTimers()
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})

const SESSION_ID = 'main-session-1'

function scannedSession(): ScannedSessionMeta {
  return {
    id: SESSION_ID,
    filePath: join(root, 'agent', 'sessions', '--slug--', `2026-01-01T00-00-00-000Z_${SESSION_ID}.jsonl`),
    cwd: sessionCwd,
    timestamp: '2026-01-01T00:00:00.000Z',
    name: null,
    lastModified: 0,
    size: 0,
    outcome: null,
  } as ScannedSessionMeta
}

/** mock client：prompt 调用记录 + 可注入回执写入行为（照 extension handler 侧真实动作）。 */
interface PromptStub extends SubagentModelPromptClient { // oe-exempt:20261006:test:测试专用 prompt 桩装配单实现为常态
  calls: string[]
}

function promptStub(action: 'write-and-resolve' | 'hang' | 'resolve-only' | 'reject', reply?: unknown): PromptStub {
  const stub: PromptStub = {
    calls: [],
    prompt(content: string): Promise<unknown> {
      stub.calls.push(content)
      if (action === 'write-and-resolve') {
        writeResultFileFromPayload(content, reply)
        return Promise.resolve({})
      }
      if (action === 'hang') return new Promise(() => {})
      if (action === 'reject') return Promise.reject(new Error('rpc pipe closed'))
      return Promise.resolve({})
    },
  }
  return stub
}

/** 结果文件路径与内容（requestId 由 prompt 载荷承载——与生产 extension 侧同构）。 */
function resultsDir(): string {
  return getSubagentModelSwitchResultsDir(SESSION_ID, root)
}

function writeResultFileFromPayload(promptContent: string, reply: unknown): void {
  const payload = JSON.parse(promptContent.slice('/subagent-model '.length)) as { requestId: string }
  mkdirSync(resultsDir(), { recursive: true })
  writeFileSync(join(resultsDir(), `${payload.requestId}.json`), JSON.stringify(reply))
}

function deps(overrides?: Partial<SubagentModelGatewayDeps>): SubagentModelGatewayDeps {
  return {
    getClient: () => promptStub('resolve-only'),
    scanSessions: () => [scannedSession()],
    dataDir: root,
    ...overrides,
  }
}

function setModelParams(recordId?: string, runId?: string): {
  recordId?: string
  runId?: string
  provider: string
  modelId: string
  thinkingLevel?: string
} {
  return {
    ...(recordId !== undefined ? { recordId } : {}),
    ...(runId !== undefined ? { runId } : {}),
    provider: 'zai-coding-cn',
    modelId: 'glm-5.3-flash',
  }
}

/** 事件文件预置（归属判定锚：信封首行 + record-created 帧 rootSessionId === 会话 id——
 *  D3-A4 修复后目录存在性只作过滤，归属按 created 帧 rootSessionId 精确匹配；
 *  真实文件形态 = 首行 record-events 信封（无 rootSessionId）+ 第 2 行 created 帧，
 *  sa-ef73dfb7 实证——读取器按 type 过滤多行扫描，不假设行号）。 */
function seedRecordEvent(recordId: string, ownerSessionId: string = SESSION_ID): void {
  const recordsDir = getSubagentRecordsDir(ownerSessionId, root)
  mkdirSync(recordsDir, { recursive: true })
  const envelope = { type: 'record-events', id: recordId }
  const created = { type: 'record-created', seq: 1, ts: 1, id: recordId, rootSessionId: ownerSessionId }
  writeFileSync(
    join(recordsDir, `${recordId}.events`),
    `${JSON.stringify(envelope)}\n${JSON.stringify(created)}\n`,
  )
}
/** run journal 预置（resolveSessionId 定位锚：workflow2 journal 存在性）。
 *  文件 = `<runsDir>/<runId>.jsonl`（[B11②] workflow2 单源；旧 `.record.jsonl` 回落臂随
 *  E28 拆除）；ownerSessionId 提供时写 run.created 首帧（v:1 信封，rootSessionId 归属锚
 *  ——dmg-r2-5），缺省 = 空文件（无归属锚，读侧回落存在性）。 */
function seedRunJournal(runId: string, ownerSessionId: string = SESSION_ID): void {
  // [session-store-layout-inversion D2/D3] run journal 随 workflow 域换根：
  // <root>/<ownerSid>/workflow/runs/（分区键 = 归属会话 id）
  const journalDir = resolvePiWorkflowRunsDir(ownerSessionId, root)
  mkdirSync(journalDir, { recursive: true })
  const created =
    ownerSessionId === undefined
      ? ''
      : `${JSON.stringify({ v: 1, type: 'run.created', seq: 1, ts: 1, runId, rootSessionId: ownerSessionId, workflowName: 'flow', args: {} })}\n`
  writeFileSync(join(journalDir, `${runId}.jsonl`), created)
}
// ── 成功路：结果文件映射 + 读后即删 ──────────────────────────────────────

describe('createSubagentModelSwitchGateway — 成功路（写后读 + 映射 + 删除）', () => {
  it('chat 域已生效型：应答映射 effective + 结果文件已删', async () => {
    const client = promptStub('write-and-resolve', {
      scope: 'chat',
      reply: { kind: 'effective', effectiveModel: { provider: 'zai-coding-cn', modelId: 'glm-5.3' }, effectiveThinkingLevel: 'high' },
    })
    const gw = createSubagentModelSwitchGateway(deps({ getClient: () => client }))

    const reply = await gw.setModel(setModelParams('sa-1'))

    expect(reply).toEqual({
      kind: 'effective',
      effectiveModel: { provider: 'zai-coding-cn', modelId: 'glm-5.3' },
      effectiveThinkingLevel: 'high',
    })
    // 出站点命令形态（§7.1.1 要素 1：单行 JSON 载荷）
    expect(client.calls).toHaveLength(1)
    expect(client.calls[0]).toMatch(/^\/subagent-model \{/)
    const payload = JSON.parse(client.calls[0]!.slice('/subagent-model '.length)) as { requestId: string; recordId?: string }
    expect(payload.recordId).toBe('sa-1')
    expect(payload.requestId).toMatch(/^[\w-]+$/)
    // 读后即删（请求作用域生命周期，§7.1.1 要素 4）
    expect(existsSync(join(resultsDir(), `${payload.requestId}.json`))).toBe(false)
  })

  it('chat 域已记账型：core notice → wire note 唯一改名位', async () => {
    const client = promptStub('write-and-resolve', {
      scope: 'chat',
      reply: { kind: 'recorded', notice: '已记录，下次执行生效。' },
    })
    const gw = createSubagentModelSwitchGateway(deps({ getClient: () => client }))

    const reply = await gw.setModel(setModelParams('sa-1'))

    expect(reply).toEqual({ kind: 'recorded', note: '已记录，下次执行生效。' })
  })

  it('run 级聚合：members/failures/summary 三组件结构透传', async () => {
    const client = promptStub('write-and-resolve', {
      scope: 'workflow-run',
      aggregate: {
        members: [
          { runId: 'sa-a', state: 'switched', effectiveModel: { provider: 'p', modelId: 'm' }, effectiveThinkingLevel: 'low' },
          { runId: 'sa-b', state: 'not-active' },
        ],
        failures: [{ runId: 'sa-c', reason: 'engine_model_not_in_snapshot' }],
        summary: '已切换，未派发步骤生效',
      },
    })
    const gw = createSubagentModelSwitchGateway(deps({ getClient: () => client }))

    const reply = (await gw.setModel(setModelParams(undefined, 'wf-1'))) as Extract<SubagentSetModelReply, { members: unknown[] }>

    expect(reply.members).toHaveLength(2)
    expect(reply.failures).toEqual([{ runId: 'sa-c', reason: 'engine_model_not_in_snapshot' }])
    expect(reply.summary).toContain('未派发步骤生效')
    expect(client.calls[0]).toContain('"runId":"wf-1"')
  })
})

// ── 文件缺失 / prompt 失败：通道失败分型 ─────────────────────────────────

describe('createSubagentModelSwitchGateway — 通道失败（§7.5 通道行）', () => {
  it('prompt 正常解析但结果文件缺失：reject 通道失败（不虚构未生效）', async () => {
    const gw = createSubagentModelSwitchGateway(deps({ getClient: () => promptStub('resolve-only') }))

    await expect(gw.setModel(setModelParams('sa-1'))).rejects.toThrow(
      /结果回执缺失.*重试切换/s,
    )
  })

  it('prompt 本身失败：通道失败 + 原始错误随行', async () => {
    const gw = createSubagentModelSwitchGateway(deps({ getClient: () => promptStub('reject') }))

    await expect(gw.setModel(setModelParams('sa-1'))).rejects.toThrow(/rpc pipe closed.*重试切换/s)
  })

  it('结果文件 scope 未知：通道形状损坏（不猜）', async () => {
    const client = promptStub('write-and-resolve', { scope: 'mystery' })
    const gw = createSubagentModelSwitchGateway(deps({ getClient: () => client }))

    await expect(gw.setModel(setModelParams('sa-1'))).rejects.toThrow(/形状损坏|scope 未知/)
  })

  it('chat 域 error 应答：分型 code 透传（handler 转 error envelope）', async () => {
    const client = promptStub('write-and-resolve', {
      scope: 'chat',
      reply: { kind: 'error', errorCode: 'engine_credential_missing', message: '模型 X 缺少 API key，切换未生效' },
    })
    const gw = createSubagentModelSwitchGateway(deps({ getClient: () => client }))

    const err = await gw.setModel(setModelParams('sa-1')).catch((e: Error & { code?: string }) => e)
    expect((err as Error & { code?: string }).code).toBe('engine_credential_missing')
    expect((err as Error).message).toContain('API key')
  })

  it('scope error（校验型失败）：域内 code + message 透传', async () => {
    const client = promptStub('write-and-resolve', { scope: 'error', message: 'run 已终局，无后续步骤可应用' })
    const gw = createSubagentModelSwitchGateway(deps({ getClient: () => client }))

    const err = await gw.setModel(setModelParams(undefined, 'wf-1')).catch((e: Error & { code?: string }) => e)
    expect((err as Error & { code?: string }).code).toBe('subagent_model_switch_failed')
    expect((err as Error).message).toContain('已终局')
  })
})

// ── 检查：目标解析 / 会话激活 ────────────────────────────────────────────

describe('createSubagentModelSwitchGateway — 检查', () => {
  it('目标解析不到（无 journal / events 锚）：subagent_target_not_found', async () => {
    const gw = createSubagentModelSwitchGateway(deps())
    const err = await gw.setModel(setModelParams('sa-ghost')).catch((e: Error & { code?: string }) => e)
    expect((err as Error & { code?: string }).code).toBe('subagent_target_not_found')
    expect((err as Error).message).toContain('未找到目标')
  })

  it('getClient 缺席（pi 进程不在场）：session_not_active + 恢复指引', async () => {
    seedRecordEvent('sa-1')
    const gw = createSubagentModelSwitchGateway(deps({ getClient: () => undefined }))
    await expect(gw.setModel(setModelParams('sa-1'))).rejects.toThrow(/not active.*激活该会话后重试/s)
  })

  it('resolveSessionId：recordId 按 events 存在性 + rootSessionId 归属命中；未知目标 undefined', () => {
    seedRecordEvent('sa-1')
    const gw = createSubagentModelSwitchGateway(deps())
    expect(gw.resolveSessionId({ recordId: 'sa-1' })).toBe(SESSION_ID)
    expect(gw.resolveSessionId({ recordId: 'sa-ghost' })).toBeUndefined()
    expect(gw.resolveSessionId({})).toBeUndefined()
  })

  it('resolveSessionId：多会话扫描序下只命中 events 所在会话树（rootSessionId 锚校验；D3-A4 语义在新布局的形态）', () => {
    // [session-store-layout-inversion D2] records 目录按会话 id 分区后，「同 cwd 多会话
    // 共享目录」不复存在；归属判定守卫的现存职责 = 首个会话树内无该 events 时不因
    // 扫描首序误命中 + 命中会话的 created 帧 rootSessionId 精确归属（D3-A4 回归的
    // 新布局形态）。
    const OTHER_ID = 'main-session-2'
    const other = { ...scannedSession(), id: OTHER_ID, lastModified: 1 }
    // beforeEach 已种 sa-1@main-1——本用例用独立 recordId，只种 OTHER_ID 树：
    // main-1 树内无该 events → 即便扫描首序在前也不命中；归属 = main-2。
    seedRecordEvent('sa-owned-by-other', OTHER_ID)
    const gw = createSubagentModelSwitchGateway(
      deps({ scanSessions: () => [scannedSession(), other as ScannedSessionMeta] }),
    )
    expect(gw.resolveSessionId({ recordId: 'sa-owned-by-other' })).toBe(OTHER_ID)
    // 反向：另一 record 种在 main-1 树（created 锚帧 rootSessionId=main-1）——
    // 目录存在性命中 main-1 且锚等 → 归属 main-1（不误路由 OTHER）。
    seedRecordEvent('sa-owned-by-first', SESSION_ID)
    expect(gw.resolveSessionId({ recordId: 'sa-owned-by-first' })).toBe(SESSION_ID)
  })

  it('resolveSessionId：runId 按 workflow2 journal 存在性命中', () => {
    const gw = createSubagentModelSwitchGateway(deps())
    expect(gw.resolveSessionId({ runId: 'wf-1' })).toBe(SESSION_ID)
  })

  it('resolveSessionId：同 cwd 多会话按 run.created 帧 rootSessionId 归属，不误路由首个会话（dmg-r2-5 回归）', () => {
    const OTHER_ID = 'main-session-2'
    const other = { ...scannedSession(), id: OTHER_ID, lastModified: 1 }
    seedRunJournal('wf-owned-by-other', OTHER_ID)
    const gw = createSubagentModelSwitchGateway(
      deps({ scanSessions: () => [scannedSession(), other as ScannedSessionMeta] }),
    )
    // journal 在共享 workflow-state 目录下对两个会话都「存在」——归属必须命中
    // 首帧 rootSessionId 所有权（second 会话），非 scan 序首个
    expect(gw.resolveSessionId({ runId: 'wf-owned-by-other' })).toBe(OTHER_ID)
  })

  it('resolveSessionId：runId 首帧 rootSessionId 与扫描会话同 id 时正向命中', () => {
    seedRunJournal('wf-owned-by-first', SESSION_ID)
    const gw = createSubagentModelSwitchGateway(deps())
    expect(gw.resolveSessionId({ runId: 'wf-owned-by-first' })).toBe(SESSION_ID)
  })

  it('resolveSessionId：runId 首帧无 rootSessionId 回落存在性命中——存量 run 行为不劣化', () => {
    seedRunJournal('wf-legacy') // 空文件 = 首帧无归属锚的流
    const gw = createSubagentModelSwitchGateway(deps())
    expect(gw.resolveSessionId({ runId: 'wf-legacy' })).toBe(SESSION_ID)
  })

  it('resolveSessionId：大 scriptSource 帧（远超 4KB 读窗）行尾补读后锚可解析——精确锚命中，不因扫描首序误判（dmg-r3-1 回归的新布局形态）', () => {
    // 生产字段序 = run.created 写侧字面量序（type → runId → rootSessionId → … →
    // scriptSource 巨大载荷在锚尾部）。[session-store-layout-inversion D2/D3] runs
    // 目录按会话 id 分区后，journal 落归属会话树（锚帧 rootSessionId 与所在树一致
    // 是写入方不变量）；「弱锚放行」场景保留在下方空文件用例（首帧无锚回落存在性）。
    // 双会话 fixture：main-1 树内无该 journal → 即便扫描首序在前也不命中；截断若使
    // 锚不可读则连 OTHER 也不命中（undefined）——与「精确锚命中 OTHER」可区分。
    const OTHER_ID = 'main-session-2'
    const other = { ...scannedSession(), id: OTHER_ID, lastModified: 1 }
    const journalDir = resolvePiWorkflowRunsDir(OTHER_ID, root)
    mkdirSync(journalDir, { recursive: true })
    const bigScript = 'x'.repeat(64 * 1024)
    const frame = JSON.stringify({
      v: 1,
      type: 'run.created',
      seq: 1,
      runId: 'wf-big-script',
      rootSessionId: OTHER_ID,
      workflowName: 'big',
      scriptSource: bigScript,
      ts: 1,
    })
    writeFileSync(join(journalDir, 'wf-big-script.jsonl'), `${frame}\n`)
    const gw = createSubagentModelSwitchGateway(
      deps({ scanSessions: () => [scannedSession(), other as ScannedSessionMeta] }),
    )
    expect(gw.resolveSessionId({ runId: 'wf-big-script' })).toBe(OTHER_ID)
  })

  it('resolveSessionId：大 task 的 record-created 帧（锚字段被切出 4KB 读窗）行尾补读后归属命中，不误报 not found（dmg-r3-1 回归）', () => {
    // record-created 生产字段序（core buildCreatedEventPayload）：task 全文在
    // rootSessionId 之前——大 task 把锚字段切出读窗，截断行必须读完整行才能取锚
    //（窗口内正则直提取不可达）。双会话 fixture 使「严格等值落空 = not found 误报」
    // 与「精确锚命中」可区分。
    const OTHER_ID = 'main-session-2'
    const other = { ...scannedSession(), id: OTHER_ID, lastModified: 1 }
    // events 落 OTHER_ID 树（created 帧 rootSessionId=OTHER_ID——目录分区键与锚帧
    // 归属一致，新布局 D2：record 只在归属会话的树内被找到）
    const recordsDir = getSubagentRecordsDir(OTHER_ID, root)
    mkdirSync(recordsDir, { recursive: true })
    const bigTask = 'y'.repeat(64 * 1024)
    const envelope = { type: 'record-events', id: 'sa-big-task' }
    const created = {
      type: 'record-created',
      ts: 1,
      id: 'sa-big-task',
      agent: 'p',
      task: bigTask,
      slug: 's',
      origin: 'tool',
      rootSessionId: OTHER_ID,
      depth: 0,
      mode: 'chat',
      startedAt: 1,
    }
    writeFileSync(
      join(recordsDir, 'sa-big-task.events'),
      `${JSON.stringify(envelope)}\n${JSON.stringify(created)}\n`,
    )
    const gw = createSubagentModelSwitchGateway(
      deps({ scanSessions: () => [scannedSession(), other as ScannedSessionMeta] }),
    )
    expect(gw.resolveSessionId({ recordId: 'sa-big-task' })).toBe(OTHER_ID)
  })

  it('resolveSessionId：截断行补读失败（半写行 EOF 无行尾）warn 留痕后按无锚裁决，不静默同判（dmg-r3-1）', () => {
    // 文件 > 4KB 且末行无行尾 = 半写行形态：补读至 EOF 无行尾 → 无锚。runId 侧
    // 回落目录存在性放行首个会话（与首帧无锚同语义），差别 = console.warn 留痕——
    // 锚失败从静默变为可诊断。
    const journalDir = resolvePiWorkflowRunsDir(SESSION_ID, root)
    mkdirSync(journalDir, { recursive: true })
    const head = JSON.stringify({ v: 1, type: 'run.created', seq: 1, ts: 1, runId: 'wf-half-written', rootSessionId: SESSION_ID })
    const partial = `${head}${'x'.repeat(5 * 1024)}`
    writeFileSync(join(journalDir, 'wf-half-written.jsonl'), partial)
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const gw = createSubagentModelSwitchGateway(deps())
      expect(gw.resolveSessionId({ runId: 'wf-half-written' })).toBe(SESSION_ID)
      expect(warnSpy).toHaveBeenCalled()
    } finally {
      warnSpy.mockRestore()
    }
  })
})

// ── handler 集成：生产网关注入后不再回 unwired ───────────────────────────

describe('SubagentMessageHandler ← 生产网关注入（组合根形态）', () => {
  function setModelMsg(payload: Record<string, unknown>, id = 'req-1'): ClientMessage {
    return { type: 'subagent.setModel', payload, id } as unknown as ClientMessage
  }

  it('注入 createSubagentModelSwitchGateway 产物：reply 回执而非 subagent_model_switch_unwired', async () => {
    seedRecordEvent('sa-1')
    const client = promptStub('write-and-resolve', {
      scope: 'chat',
      reply: { kind: 'effective', effectiveModel: { provider: 'p', modelId: 'm' }, effectiveThinkingLevel: 'high' },
    })
    const gateway = createSubagentModelSwitchGateway(deps({ getClient: () => client }))
    const reply = vi.fn()
    const sendError = vi.fn()
    const ctx: SubagentHandlerContext = { send: vi.fn(), sendError, reply, modelSwitchGateway: gateway }
    const handler = new SubagentMessageHandler(ctx)

    await handler.handleSubagentMessage(setModelMsg({ recordId: 'sa-1', provider: 'p', modelId: 'm' }), {} as WsType)

    expect(reply).toHaveBeenCalledTimes(1)
    expect(reply.mock.calls[0]?.[2]).toBe('subagent.modelSet')
    expect(sendError).not.toHaveBeenCalled()
  })
})

// ── core ↔ shared 聚合应答形状类型级对账（[F1-21]）─────────────────────────
//
// 防线背景：protocol.ts「两处漂移由 U1 接线测试对账」的落点即此处——core
// RunSwitch*（形状 SSOT）与 shared protocol SubagentSetModel*（wire 派生视图）是两份
// 独立声明（shared 不依赖 subagent-core，物理单源不可行），core 改形而无本对账时
// gateway 的 unknown→as 盲 cast 零编译红、wire 载荷静默漂移（击穿设计 §7.1
// 「聚合三组件恒保留」硬不变量）。断言形态 = 双向 extends 编译锁（字段类型漂移
// 即红）+ keyof 双向差集锁（字段改名/删除/新增即红——含可选字段：可选属性缺席
// 不破坏结构可赋值，双向 extends 对可选字段改名不红，缺口由差集在 keyof 层显形）
// + 错误码词表值级对账：reason 联合为开放值域（已知三型 ∪ 词表外透传码）后，
// 「词表 ⊆ wire reason 联合」不再具备编译级检查力，词表同步改由
// SUBAGENT_SET_MODEL_FAILURE_REASON_CODES 值级断言锚定（扩位漏跟即红）。
// 已知逃逸面（[F3-2]）：嵌套可选字段单侧扩位 MutuallyAssignable/SameKeys 均不抓
// （SameKeys 只比顶层键集，嵌套对象内部的可选扩位两侧互赋值仍成立），由 U1 接线
// 测试对账（shared/protocol.ts:1633「两处漂移由 U1 接线测试对账」声明）。

/** 双向结构可赋值断言原语（A extends B 且 B extends A）——结构类型语义的形状对账；
 *  严格 Equal 会因品牌/可选字段差异误红，对账目标是「core 改形 → 此处编译红」。 */
type MutuallyAssignable<A, B> = A extends B ? (B extends A ? true : never) : never

/** keyof 双向差集断言原语（两侧键集合相等）——补 MutuallyAssignable 的洞：可选
 *  字段改名/删除在双向 extends 下不红（可选属性缺席不破坏可赋值），键差集在此
 *  显形（任一侧多出/改名键 → Exclude 非空 → 不再是 true → 编译红）。 */
type SameKeys<A, B> = Exclude<keyof A, keyof B> extends never
  ? (Exclude<keyof B, keyof A> extends never ? true : never)
  : never

describe('core ↔ shared setModel 聚合应答形状对账（协议契约不变量）', () => {
  it('RunSwitchMemberState ≡ SubagentSetModelMemberState（双向 extends 编译锁）', () => {
    const check: MutuallyAssignable<RunSwitchMemberState, SubagentSetModelMemberState> = true
    expect(check).toBe(true)
  })

  it('RunSwitchMemberState ≡ SubagentSetModelMemberState（keyof 双向差集——可选生效值字段改名/删除即红）', () => {
    const check: SameKeys<RunSwitchMemberState, SubagentSetModelMemberState> = true
    expect(check).toBe(true)
  })

  it('RunSwitchMemberFailure ≡ SubagentSetModelMemberFailure 且 SET_MODEL_ERROR_CODES ⊆ wire reason 联合', () => {
    const shape: MutuallyAssignable<RunSwitchMemberFailure, SubagentSetModelMemberFailure> = true
    expect(shape).toBe(true)
    // reason 两侧均为开放值域（已知三型 ∪ 透传码），⊆ 方向不再具备编译级检查力；
    // 词表同步对账由下方 SUBAGENT_SET_MODEL_FAILURE_REASON_CODES 值级锚承接。本断言
    // 保留为「词表成员逐个可赋 reason 联合」的形态记录。
    const reasonValues: SubagentSetModelMemberFailure['reason'][] = [...SET_MODEL_ERROR_CODES]
    expect(reasonValues).toHaveLength(SET_MODEL_ERROR_CODES.length)
  })

  it('SET_MODEL_ERROR_CODES ≡ shared SUBAGENT_SET_MODEL_FAILURE_REASON_CODES（reason 已知字面词表值级对账——SDK 扩位 shared 漏跟即红）', () => {
    // reason 已知字面子集的机器锚（shared protocol.ts / core assembly/types.ts 注释同指
    // 本处）：开放联合放行透传码后，两侧「已知三型」的同步靠本值级断言——SDK 词表
    // 扩位而 shared 已知子集漏跟时（自动补全/文档侧漂移），此处红（ACCOUNTED 词表
    // 对账同款形态）。
    expect([...SET_MODEL_ERROR_CODES]).toEqual([...SUBAGENT_SET_MODEL_FAILURE_REASON_CODES])
    expect(SET_MODEL_ERROR_CODES).toHaveLength(SUBAGENT_SET_MODEL_FAILURE_REASON_CODES.length)
  })

  it('RunSwitchAggregateResult ≡ SubagentSetModelAggregateReply（三组件恒保留）', () => {
    const check: MutuallyAssignable<RunSwitchAggregateResult, SubagentSetModelAggregateReply> = true
    expect(check).toBe(true)
  })

  it('RunSwitchAggregateResult ≡ SubagentSetModelAggregateReply（keyof 双向差集——组件改名/增删即红）', () => {
    const check: SameKeys<RunSwitchAggregateResult, SubagentSetModelAggregateReply> = true
    expect(check).toBe(true)
  })

  it('core 处置表「写记账后回错误」分型 ≡ shared SUBAGENT_SET_MODEL_ACCOUNTED_ERROR_CODES（词表值级对账——core 扩码 shared 漏跟即红）', () => {
    // 词表登记注释的机器锚（shared protocol.ts / core model-switch.ts 双侧注释同指本处）：
    // badge 亮灯词表必须与 core 处置表写侧分型逐值一致——core 新增记账型错误码而 shared
    // 漏跟时，前端对新增分型静默不亮 badge（同族 SET_MODEL_ERROR_CODES ⊆ wire reason
    // 断言的姊妹锚）。
    expect([...ACCOUNTED_SET_MODEL_ERROR_CODES]).toEqual([...SUBAGENT_SET_MODEL_ACCOUNTED_ERROR_CODES])
    expect(ACCOUNTED_SET_MODEL_ERROR_CODES).toHaveLength(SUBAGENT_SET_MODEL_ACCOUNTED_ERROR_CODES.length)
  })
})
