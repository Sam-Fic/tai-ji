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

import { workflowActionReplyPath } from '@zhushanwen/subagent-core/workflow'

import { WorkflowNextControl, WORKFLOW_NEXT_CONTROL_ACTIONS, modelSelectionToRef, type WorkflowNextControlAction } from '../control.js'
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

describe('动词映射 + 同步回执读取', () => {
  it('stop / discard / resume / setModel → 命令串末尾追加 --__req <uuid>，回执 ok:true 后 resolve {ok:true} 并即删文件', async () => {
    const dataDir = makeTempDataDir()
    const prompts: string[] = []
    const bodies: string[] = []
    const client = {
      prompt: (text: string) => {
        prompts.push(text)
        const [body, reqId] = splitReqCommand(text)
        bodies.push(body)
        const replyPath = workflowActionReplyPath(SESSION, reqId, dataDir)
        writeReceiptAtomic(replyPath, { ok: true, view: { runId: RUN_ID_A } })
        return Promise.resolve('handled')
      },
    }
    const control = new WorkflowNextControl({ getClient: () => client, dataDir, createRequestId: () => REQUEST_ID })
    await expect(control.action(SESSION, 'stop', RUN_ID_A)).resolves.toEqual({ ok: true })
    await expect(control.action(SESSION, 'discard', RUN_ID_A)).resolves.toEqual({ ok: true })
    await expect(control.action(SESSION, 'resume', RUN_ID_A)).resolves.toEqual({ ok: true })
    await expect(control.action(SESSION, 'setModel', RUN_ID_A, { provider: 'p1', modelId: 'm1' })).resolves.toEqual({ ok: true })
    await expect(control.action(SESSION, 'setModel', RUN_ID_A, { provider: 'p1', modelId: 'm1', thinkingLevel: 'high' })).resolves.toEqual({ ok: true })

    expect(bodies).toEqual([
      `/workflows stop ${RUN_ID_A}`,
      `/workflows discard ${RUN_ID_A}`,
      `/workflows resume ${RUN_ID_A}`,
      `/workflows model ${RUN_ID_A} p1/m1`,
      `/workflows model ${RUN_ID_A} p1/m1:high`,
    ])
    expect(prompts.every((p) => splitReqCommand(p)[1].length > 0)).toBe(true)
    for (const p of prompts) {
      expect(existsSync(workflowActionReplyPath(SESSION, splitReqCommand(p)[1], dataDir))).toBe(false)
    }
    expect(modelSelectionToRef({ provider: 'a b', modelId: 'c' })).toBe('a b/c')
  })

  it('prompt resolve 后读回执（不依赖 prompt 期间预写——resolve 前最后一刻落盘也可读到）', async () => {
    const dataDir = makeTempDataDir()
    const client = {
      prompt: (text: string) => {
        const [, reqId] = splitReqCommand(text)
        const replyPath = workflowActionReplyPath(SESSION, reqId, dataDir)
        writeReceiptAtomic(replyPath, { ok: true })
        return Promise.resolve('handled')
      },
    }
    const control = new WorkflowNextControl({ getClient: () => client, dataDir, createRequestId: () => REQUEST_ID })
    await expect(control.action(SESSION, 'stop', RUN_ID_A)).resolves.toEqual({ ok: true })
    expect(existsSync(workflowActionReplyPath(SESSION, REQUEST_ID, dataDir))).toBe(false)
  })

  it('回执 ok:false → reject Error(message) 且透传原 code，回执文件被清理', async () => {
    const dataDir = makeTempDataDir()
    let writtenPath = ''
    const client = {
      prompt: (text: string) => {
        const [, reqId] = splitReqCommand(text)
        writtenPath = workflowActionReplyPath(SESSION, reqId, dataDir)
        writeReceiptAtomic(writtenPath, { ok: false, error: { code: 'already_terminal', message: 'run already settled' } })
        return Promise.resolve('handled')
      },
    }
    const control = new WorkflowNextControl({ getClient: () => client, dataDir, createRequestId: () => REQUEST_ID })
    await expect(control.action(SESSION, 'stop', RUN_ID_A)).rejects.toMatchObject({
      message: 'run already settled',
      code: 'already_terminal',
    })
    expect(existsSync(writtenPath)).toBe(false)
  })

  it('prompt resolve 但不写回执文件 → reject code=workflow_action_reply_missing', async () => {
    const dataDir = makeTempDataDir()
    const client = { prompt: vi.fn(() => Promise.resolve('handled')) }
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
        getClient: () => ({ prompt: () => Promise.resolve('ok') }),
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

describe('错误面（prompt 原错与非活跃硬拒）', () => {
  it('prompt reject → 原 Error 对象原样抛出（不改写 code/message），尽力清理残留回执文件', async () => {
    const dataDir = makeTempDataDir()
    const origErr = Object.assign(new Error('pi rpc transport broken'), { code: 'EPIPE' })
    const replyPath = workflowActionReplyPath(SESSION, REQUEST_ID, dataDir)

    const control = new WorkflowNextControl({
      getClient: () => ({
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

  it('非法 runId 提前拒发：throw 且不触 client', async () => {
    const dataDir = makeTempDataDir()
    const prompt = vi.fn(() => Promise.resolve('ok'))
    const control = new WorkflowNextControl({ getClient: () => ({ prompt }), dataDir })
    await expect(control.action(SESSION, 'stop', '../escape')).rejects.toThrow(/wf-<uuid v4>/)
    await expect(control.action(SESSION, 'stop', 'wf-not-a-uuid')).rejects.toThrow(/wf-<uuid v4>/)
    expect(prompt).not.toHaveBeenCalled()
  })

  it('会话不活跃（getClient undefined 或 client.exited=true）：throw 先例文案，不发 prompt 不建目录', async () => {
    const dataDir = makeTempDataDir()
    const prompt = vi.fn(() => Promise.resolve('ok'))
    const control1 = new WorkflowNextControl({ getClient: () => undefined, dataDir })
    await expect(control1.action(SESSION, 'stop', RUN_ID_A)).rejects.toThrow(`Session ${SESSION} not active`)
    const control2 = new WorkflowNextControl({ getClient: () => ({ prompt, exited: true }), dataDir })
    await expect(control2.action(SESSION, 'stop', RUN_ID_A)).rejects.toThrow(`Session ${SESSION} not active`)
    expect(prompt).not.toHaveBeenCalled()
    expect(existsSync(join(dataDir, 'ext-sessions'))).toBe(false)
  })

  it('setModel 缺 model：先于 getClient / mkdir fail-fast；未知动词抛 invalid_params', async () => {
    const dataDir = makeTempDataDir()
    const getClient = vi.fn(() => ({ prompt: () => Promise.resolve('ok') }))
    const control = new WorkflowNextControl({ getClient, dataDir })
    await expect(control.action(SESSION, 'setModel', RUN_ID_A)).rejects.toThrow(/model is required/)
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
