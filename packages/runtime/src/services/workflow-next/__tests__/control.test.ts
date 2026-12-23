/**
 * WorkflowNextControl 单测（同步回执 + 非活跃硬拒）：
 * 四动词命令串与 `--__req <uuid>` 后缀、prompt resolve 后同步读回执并即删；
 * 回执缺失（`workflow_action_reply_missing`）/ 回执畸形（`workflow_action_reply_invalid`）/
 * `{ ok:false }`（原 code/message）/ prompt reject 原错直抛。
 *
 * 真实临时目录用 `tmpdir()` 下 randomUUID 子目录（自建自删，禁碰真实数据目录；不用 mkdtemp
 * 以免进 fs-pool 门控排除默认单测收集）。零定时器、零 fs.watch、零盲等。
 */
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { decodeWorkflowModelArg, workflowActionReplyPath } from '@zhushanwen/subagent-core/workflow'

import { WorkflowNextControl, WORKFLOW_NEXT_CONTROL_ACTIONS, type WorkflowNextControlAction, type WorkflowNextPromptClient } from '../control.js'
import { RUN_ID_A } from './helpers/in-memory-run-store.js'

const SESSION = 'sess-1'
const REQUEST_ID = '11111111-2222-4333-8444-555555555555'

const tempDirs: string[] = []

function makeTempDataDir(): string {
  const dir = join(tmpdir(), `taiji-wf-ctrl-test-${randomUUID()}`)
  mkdirSync(dir, { recursive: true })
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  }
  vi.restoreAllMocks()
})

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
    const control = new WorkflowNextControl({ getClient: () => client, dataDir, createRequestId: () => REQUEST_ID })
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
    const control = new WorkflowNextControl({ getClient: () => client, dataDir, createRequestId: () => REQUEST_ID })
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
    const control = new WorkflowNextControl({ getClient: () => client, dataDir, createRequestId: () => REQUEST_ID })
    await expect(control.action(SESSION, 'stop', RUN_ID_A)).rejects.toMatchObject({
      message: 'run already settled',
      code: 'already_terminal',
    })
    expect(existsSync(writtenPath)).toBe(false)
  })

  it('prompt resolve 但不写回执文件 → reject code=workflow_action_reply_missing', async () => {
    const dataDir = makeTempDataDir()
    const client = { getCommands: async () => [{ name: 'workflows' }], prompt: vi.fn(() => Promise.resolve('handled')) }
    const control = new WorkflowNextControl({ getClient: () => client, dataDir, createRequestId: () => REQUEST_ID })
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
      const control = new WorkflowNextControl({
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

    const control = new WorkflowNextControl({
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
    const control = new WorkflowNextControl({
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
    const control = new WorkflowNextControl({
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
    const control = new WorkflowNextControl({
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
    const control = new WorkflowNextControl({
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
    const control = new WorkflowNextControl({ getClient: () => mockPromptClient(prompt), dataDir })
    await expect(control.action(SESSION, 'stop', '../escape')).rejects.toMatchObject({ code: 'invalid_params' })
    await expect(control.action(SESSION, 'stop', '../escape')).rejects.toThrow(/wf-<uuid v4>/)
    await expect(control.action(SESSION, 'stop', 'wf-not-a-uuid')).rejects.toMatchObject({ code: 'invalid_params' })
    expect(prompt).not.toHaveBeenCalled()
  })

  it('会话不活跃（getClient undefined 或 client.exited=true）：code=session_not_active，不发 prompt 不建目录', async () => {
    const dataDir = makeTempDataDir()
    const prompt = vi.fn(() => Promise.resolve('ok'))
    const control1 = new WorkflowNextControl({ getClient: () => undefined, dataDir })
    await expect(control1.action(SESSION, 'stop', RUN_ID_A)).rejects.toMatchObject({ code: 'session_not_active' })
    await expect(control1.action(SESSION, 'stop', RUN_ID_A)).rejects.toThrow(`Session ${SESSION} not active`)
    const control2 = new WorkflowNextControl({ getClient: () => ({ getCommands: async () => [{ name: 'workflows' }], prompt, exited: true }), dataDir })
    await expect(control2.action(SESSION, 'stop', RUN_ID_A)).rejects.toMatchObject({ code: 'session_not_active' })
    expect(prompt).not.toHaveBeenCalled()
    expect(existsSync(join(dataDir, 'ext-sessions'))).toBe(false)
  })

  it('setModel 缺 model 或 model 含空白/空 provider：code=invalid_params，先于 getClient / prompt fail-fast', async () => {
    const dataDir = makeTempDataDir()
    const getClient = vi.fn(() => mockPromptClient(() => Promise.resolve('ok')))
    const control = new WorkflowNextControl({ getClient, dataDir })
    await expect(control.action(SESSION, 'setModel', RUN_ID_A)).rejects.toMatchObject({ code: 'invalid_params' })
    await expect(control.action(SESSION, 'setModel', RUN_ID_A)).rejects.toThrow(/model is required/)
    await expect(control.action(SESSION, 'setModel', RUN_ID_A, { provider: 'p 1', modelId: 'm1' })).rejects.toMatchObject({ code: 'invalid_params' })
    await expect(control.action(SESSION, 'setModel', RUN_ID_A, { provider: '', modelId: 'm1' })).rejects.toMatchObject({ code: 'invalid_params' })
    await expect(control.action(SESSION, 'bogus' as WorkflowNextControlAction, RUN_ID_A)).rejects.toMatchObject({ code: 'invalid_params' })
    expect(getClient).not.toHaveBeenCalled()
    expect(existsSync(join(dataDir, 'ext-sessions'))).toBe(false)
  })
})

describe('词表', () => {
  it('next 控制动词闭集 = stop / discard / resume / setModel', () => {
    expect(WORKFLOW_NEXT_CONTROL_ACTIONS).toEqual(['stop', 'discard', 'resume', 'setModel'])
  })
})
