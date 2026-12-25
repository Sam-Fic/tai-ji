/**
 * SubagentModelSwitchGateway 生产适配器测试（subagent-model-switch §7.1.1，U6）。
 *
 * 覆盖（主轴 + 映射 + 检查 + handler 集成）：
 * - 成功：mock client.prompt 回调写 tmp 结果文件 → chat 两型应答映射 + 文件读后即删；
 * - 文件缺失 / prompt 失败 / scope 未知 / 错误信封：分型错误透传；
 * - resolveSessionId 定位锚（子代理 events 存在性 + created 帧 mainSessionId 精确归属）；
 * - handler 集成：生产网关注入 SubagentMessageHandler → 回执而非 unwired。
 *
 * 测试框架：vitest（从子包目录运行）；落盘全在 mkdtemp tmp。
 * 运行：cd packages/runtime && npx vitest run src/infra/subagent-model-gateway.test.ts
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { WebSocket as WsType } from 'ws'
import type { ClientMessage } from '@taiji/shared'
import { SUBAGENT_SET_MODEL_ACCOUNTED_ERROR_CODES } from '@taiji/shared'
import {
  ACCOUNTED_SET_MODEL_ERROR_CODES,
  getSubagentModelSwitchResultsDir,
  getSubagentRecordsDir,
} from '@zhushanwen/subagent-core'

import { createSubagentModelSwitchGateway } from './subagent-model-gateway.js'
import type { SubagentModelGatewayDeps, SubagentModelPromptClient } from './subagent-model-gateway.js'
import type { ScannedSessionMeta } from '../services/ports/session.js'
import { SubagentMessageHandler } from '../transport/subagent-message-handler.js'
import type { SubagentHandlerContext } from '../transport/subagent-message-handler.js'

let root: string
let sessionCwd: string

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

async function captureError(promise: Promise<unknown>): Promise<Error & { code?: string }> {
  try {
    await promise
  } catch (err) {
    if (err instanceof Error) return err as Error & { code?: string }
    throw err
  }
  throw new Error('expected promise to reject')
}

function setModelParams(subagentId: string): {
  subagentId: string
  provider: string
  modelId: string
  thinkingLevel?: string
} {
  return {
    subagentId,
    provider: 'zai-coding-cn',
    modelId: 'glm-5.3-flash',
  }
}

/** 事件文件预置（首行信封无 mainSessionId + 第二行 subagent-created 帧携带 mainSessionId）。 */
function seedSubagentEvent(subagentId: string, ownerSessionId: string = SESSION_ID): void {
  const recordsDir = getSubagentRecordsDir(ownerSessionId, root)
  mkdirSync(recordsDir, { recursive: true })
  const envelope = { type: 'subagent-events', id: subagentId }
  const created = { type: 'subagent-created', seq: 1, ts: 1, id: subagentId, mainSessionId: ownerSessionId }
  writeFileSync(
    join(recordsDir, `${subagentId}.events`),
    `${JSON.stringify(envelope)}\n${JSON.stringify(created)}\n`,
  )
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'subagent-model-gw-'))
  sessionCwd = join(root, 'proj')
  mkdirSync(join(root, 'agent', 'sessions', '--slug--'), { recursive: true })
  mkdirSync(sessionCwd, { recursive: true })
  seedSubagentEvent('sa-1')
})

afterEach(() => {
  vi.useRealTimers()
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})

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
    expect(client.calls).toHaveLength(1)
    expect(client.calls[0]).toMatch(/^\/subagent-model \{/)
    const payload = JSON.parse(client.calls[0]!.slice('/subagent-model '.length)) as { requestId: string; subagentId?: string; runId?: string }
    expect(payload.subagentId).toBe('sa-1')
    expect(payload.runId).toBeUndefined()
    expect(payload.requestId).toMatch(/^[\w-]+$/)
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
})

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

  it('结果文件 scope 未知（含旧 workflow-run 聚合 scope）：通道形状损坏（不猜）', async () => {
    for (const scope of ['mystery', 'workflow-run']) {
      const client = promptStub('write-and-resolve', { scope })
      const gw = createSubagentModelSwitchGateway(deps({ getClient: () => client }))
      await expect(gw.setModel(setModelParams('sa-1'))).rejects.toThrow(/形状损坏|scope 未知/)
    }
  })

  it('chat 域 error 应答：分型 code 透传（handler 转 error envelope）', async () => {
    const client = promptStub('write-and-resolve', {
      scope: 'chat',
      reply: { kind: 'error', errorCode: 'engine_credential_missing', message: '模型 X 缺少 API key，切换未生效' },
    })
    const gw = createSubagentModelSwitchGateway(deps({ getClient: () => client }))

    const err = await captureError(gw.setModel(setModelParams('sa-1')))
    expect(err.code).toBe('engine_credential_missing')
    expect(err.message).toContain('API key')
  })

  it('scope error（校验型失败）：域内 code + message 透传', async () => {
    const client = promptStub('write-and-resolve', { scope: 'error', message: '子代理记录不存在' })
    const gw = createSubagentModelSwitchGateway(deps({ getClient: () => client }))

    const err = await captureError(gw.setModel(setModelParams('sa-1')))
    expect(err.code).toBe('subagent_model_switch_failed')
    expect(err.message).toContain('子代理记录不存在')
  })
})

describe('createSubagentModelSwitchGateway — 检查', () => {
  it('目标解析不到（无 events 锚）：subagent_target_not_found', async () => {
    const gw = createSubagentModelSwitchGateway(deps())
    const err = await captureError(gw.setModel(setModelParams('sa-ghost')))
    expect(err.code).toBe('subagent_target_not_found')
    expect(err.message).toContain('未找到目标')
  })

  it('getClient 缺席（pi 进程不在场）：session_not_active + 恢复指引', async () => {
    const gw = createSubagentModelSwitchGateway(deps({ getClient: () => undefined }))
    await expect(gw.setModel(setModelParams('sa-1'))).rejects.toThrow(/not active.*激活该会话后重试/s)
  })

  it('resolveSessionId：subagentId 按 events 存在性 + mainSessionId 归属命中；未知目标 undefined', () => {
    const gw = createSubagentModelSwitchGateway(deps())
    expect(gw.resolveSessionId({ subagentId: 'sa-1' })).toBe(SESSION_ID)
    expect(gw.resolveSessionId({ subagentId: 'sa-ghost' })).toBeUndefined()
    expect(gw.resolveSessionId({})).toBeUndefined()
    expect(gw.resolveSessionId({ subagentId: 'bad/id' })).toBeUndefined()
  })

  it('resolveSessionId：多会话扫描序下只命中 events 所在会话树（mainSessionId 精确归属）', () => {
    const OTHER_ID = 'main-session-2'
    const other = { ...scannedSession(), id: OTHER_ID, lastModified: 1 }
    seedSubagentEvent('sa-owned-by-other', OTHER_ID)
    const gw = createSubagentModelSwitchGateway(
      deps({ scanSessions: () => [scannedSession(), other as ScannedSessionMeta] }),
    )
    expect(gw.resolveSessionId({ subagentId: 'sa-owned-by-other' })).toBe(OTHER_ID)
    seedSubagentEvent('sa-owned-by-first', SESSION_ID)
    expect(gw.resolveSessionId({ subagentId: 'sa-owned-by-first' })).toBe(SESSION_ID)
  })

  it('resolveSessionId：大 task 的 subagent-created 帧（锚字段被切出 4KB 读窗）行尾补读后归属命中', () => {
    const OTHER_ID = 'main-session-2'
    const other = { ...scannedSession(), id: OTHER_ID, lastModified: 1 }
    const recordsDir = getSubagentRecordsDir(OTHER_ID, root)
    mkdirSync(recordsDir, { recursive: true })
    const bigTask = 'y'.repeat(64 * 1024)
    const envelope = { type: 'subagent-events', id: 'sa-big-task' }
    const created = {
      type: 'subagent-created',
      ts: 1,
      id: 'sa-big-task',
      agent: 'p',
      task: bigTask,
      slug: 's',
      origin: 'tool',
      mainSessionId: OTHER_ID,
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
    expect(gw.resolveSessionId({ subagentId: 'sa-big-task' })).toBe(OTHER_ID)
  })
})

describe('SubagentMessageHandler ← 生产网关注入（组合根形态）', () => {
  function setModelMsg(payload: Record<string, unknown>, id = 'req-1'): ClientMessage {
    return { type: 'subagent.setModel', payload, id } as unknown as ClientMessage
  }

  it('注入 createSubagentModelSwitchGateway 产物：reply 回执而非 subagent_model_switch_unwired', async () => {
    const client = promptStub('write-and-resolve', {
      scope: 'chat',
      reply: { kind: 'effective', effectiveModel: { provider: 'p', modelId: 'm' }, effectiveThinkingLevel: 'high' },
    })
    const gateway = createSubagentModelSwitchGateway(deps({ getClient: () => client }))
    const reply = vi.fn()
    const sendError = vi.fn()
    const ctx: SubagentHandlerContext = { send: vi.fn(), sendError, reply, modelSwitchGateway: gateway }
    const handler = new SubagentMessageHandler(ctx)

    await handler.handleSubagentMessage(setModelMsg({ subagentId: 'sa-1', provider: 'p', modelId: 'm' }), {} as WsType)

    expect(reply).toHaveBeenCalledTimes(1)
    expect(reply.mock.calls[0]?.[2]).toBe('subagent.modelSet')
    expect(sendError).not.toHaveBeenCalled()
  })
})

describe('core ↔ shared setModel 记账错误码词表对账', () => {
  it('core 处置表「写记账后回错误」分型 ≡ shared SUBAGENT_SET_MODEL_ACCOUNTED_ERROR_CODES（core 扩码 shared 漏跟即红）', () => {
    expect([...ACCOUNTED_SET_MODEL_ERROR_CODES]).toEqual([...SUBAGENT_SET_MODEL_ACCOUNTED_ERROR_CODES])
    expect(ACCOUNTED_SET_MODEL_ERROR_CODES).toHaveLength(SUBAGENT_SET_MODEL_ACCOUNTED_ERROR_CODES.length)
  })
})
