/**
 * WorkflowNextControl 单测（P1-1 结果回执 + 非活跃硬拒 + 断连收终）：
 * 四动词命令串与 `--__req <uuid>` 后缀、扩展原子写回执（tmp+rename）→ resolve `{ ok: true }`；
 * 回执 `{ ok:false }` → reject 带 code Error；prompt reject 原错直抛；断连/进程退出 reject；
 * ENOENT 竞态忽略等下一事件；watcher 建立后即时查重防漏；watcher 关闭与回执文件清理。
 *
 * 真实临时目录用 `tmpdir()` 下 randomUUID 子目录（自建自删，禁碰真实数据目录；不用 mkdtemp
 * 以免进 fs-pool 门控排除默认单测收集）。零固定 setTimeout 盲睡——全部事件驱动收终。
 */
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { workflowActionReplyPath } from '@zhushanwen/subagent-core/workflow'

import { WorkflowNextControl, WORKFLOW_NEXT_CONTROL_ACTIONS, modelSelectionToRef, type WorkflowNextControlDeps } from '../control.js'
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

describe('动词映射 + --__req 回执闭环（真实 fs.watch + tmp+rename 原子写）', () => {
  it('stop / discard / resume / setModel → 命令串末尾追加 --__req <uuid>，回执 ok:true 后 resolve 并清理回执', async () => {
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
    const control = new WorkflowNextControl({ getClient: () => client, dataDir })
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
    expect(new Set(prompts.map((p) => splitReqCommand(p)[1])).size).toBe(5)
    for (const p of prompts) {
      const [replyPathCheck] = [workflowActionReplyPath(SESSION, splitReqCommand(p)[1], dataDir)]
      expect(existsSync(replyPathCheck)).toBe(false)
    }
    expect(modelSelectionToRef({ provider: 'a b', modelId: 'c' })).toBe('a b/c')
  })

  it('扩展回执 ok:false → reject Error(message) 且带 code，回执文件被清理', async () => {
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
    const control = new WorkflowNextControl({ getClient: () => client, dataDir })
    const promise = control.action(SESSION, 'stop', RUN_ID_A)
    await expect(promise).rejects.toThrow('run already settled')
    await promise.catch((err: unknown) => {
      expect((err as { code?: string }).code).toBe('already_terminal')
    })
    expect(existsSync(writtenPath)).toBe(false)
  })
})

describe('watcher / 回执事件顺序与竞态（注入 watchDir 确定性驱动）', () => {
  it('watcher 建立后立刻同步检查已存在回执（watch 回调一次不发也能收终）并关闭 watcher、不重发命令', async () => {
    const dataDir = makeTempDataDir()
    const replyPath = workflowActionReplyPath(SESSION, REQUEST_ID, dataDir)
    writeReceiptAtomic(replyPath, { ok: true })
    const closeSpy = vi.fn()
    const watchDir = vi.fn(() => ({ close: closeSpy }))
    const client = { prompt: vi.fn(() => Promise.resolve('handled')) }

    const control = new WorkflowNextControl({
      getClient: () => client,
      dataDir,
      watchDir,
      createRequestId: () => REQUEST_ID,
    })
    await expect(control.action(SESSION, 'stop', RUN_ID_A)).resolves.toEqual({ ok: true })
    expect(watchDir).toHaveBeenCalledTimes(1)
    expect(client.prompt).not.toHaveBeenCalled() // 已收终不再注入命令
    expect(closeSpy).toHaveBeenCalledTimes(1)
    expect(existsSync(replyPath)).toBe(false)
  })

  it('watchDir 建立过程中同步触发目标文件事件：补关晚返回的 watcher 句柄不泄漏、不订阅退出监听', async () => {
    const dataDir = makeTempDataDir()
    const replyPath = workflowActionReplyPath(SESSION, REQUEST_ID, dataDir)
    const closeSpy = vi.fn()
    const clientExitSub = vi.fn()
    const control = new WorkflowNextControl({
      getClient: () => ({
        prompt: () => Promise.resolve('handled'),
        onExit: (cb) => { clientExitSub(cb); return () => {} },
      }),
      dataDir,
      watchDir: (_dir, listener) => {
        writeReceiptAtomic(replyPath, { ok: true })
        listener(`${REQUEST_ID}.json`) // 同步触发（watcher 变量尚未赋回值）
        return { close: closeSpy }
      },
      createRequestId: () => REQUEST_ID,
    })
    await expect(control.action(SESSION, 'stop', RUN_ID_A)).resolves.toEqual({ ok: true })
    expect(closeSpy).toHaveBeenCalledTimes(1)
    expect(clientExitSub).not.toHaveBeenCalled()
    expect(existsSync(replyPath)).toBe(false)
  })

  it('rename 竞态 ENOENT（先触发不存在文件的 watch 事件）忽略并等下一事件收终', async () => {
    const dataDir = makeTempDataDir()
    let fireWatch: ((filename: string | null) => void) | undefined
    let requestIdSeen = ''
    const closeSpy = vi.fn()
    const control = new WorkflowNextControl({
      getClient: () => ({
        prompt: (text: string) => {
          const [, reqId] = splitReqCommand(text)
          requestIdSeen = reqId
          const replyPath = workflowActionReplyPath(SESSION, reqId, dataDir)
          // 第一次触发时文件尚未落盘 → readFileSync ENOENT 不结算不抛。
          fireWatch?.(`${reqId}.json`)
          writeReceiptAtomic(replyPath, { ok: true })
          // tmp 文件名事件过滤忽略；目标文件名事件读成功。
          fireWatch?.(`${reqId}.json.tmp`)
          fireWatch?.(`${reqId}.json`)
          fireWatch?.('other-request.json')
          return Promise.resolve('handled')
        },
      }),
      dataDir,
      watchDir: (_dir, listener) => {
        fireWatch = listener
        return { close: closeSpy }
      },
      createRequestId: () => REQUEST_ID,
    })
    await expect(control.action(SESSION, 'stop', RUN_ID_A)).resolves.toEqual({ ok: true })
    expect(requestIdSeen).toBe(REQUEST_ID)
    expect(closeSpy).toHaveBeenCalledTimes(1)
  })

  it('prompt reject → 立即关 watcher 并抛原 Error 对象（不改写 code/message），清理残留文件', async () => {
    const dataDir = makeTempDataDir()
    const origErr = new Error('pi rpc transport broken')
    const closeSpy = vi.fn()
    const replyPath = workflowActionReplyPath(SESSION, REQUEST_ID, dataDir)

    const control = new WorkflowNextControl({
      getClient: () => ({
        prompt: () => {
          // prompt 执行期间产生部分残留后 reject：fail 路径一并清理本请求回执与 .tmp。
          writeReceiptAtomic(replyPath, { ok: false, error: { code: 'late', message: 'late' } })
          writeFileSync(`${replyPath}.tmp`, 'partial', 'utf8')
          return Promise.reject(origErr)
        },
      }),
      dataDir,
      watchDir: () => ({ close: closeSpy }),
      createRequestId: () => REQUEST_ID,
    })
    await expect(control.action(SESSION, 'stop', RUN_ID_A)).rejects.toBe(origErr)
    expect(closeSpy).toHaveBeenCalledTimes(1)
    expect(existsSync(replyPath)).toBe(false)
    expect(existsSync(`${replyPath}.tmp`)).toBe(false)
  })

  it('会话断连/进程退出（client.onExit 或 deps.onSessionExit）→ reject 带 session_exited code 并清理', async () => {
    const dataDir = makeTempDataDir()
    for (const source of ['client', 'deps'] as const) {
      let clientExit: (() => void) | undefined
      let depsExit: (() => void) | undefined
      let unsubClient = vi.fn()
      let unsubDeps = vi.fn()
      const closeSpy = vi.fn()
      const extraDeps: Partial<WorkflowNextControlDeps> = source === 'deps'
        ? {
            onSessionExit: (_sid, cb) => {
              depsExit = cb
              return () => { unsubDeps() }
            },
          }
        : {}
      const client = {
        prompt: () => new Promise(() => {}), // 永不 resolve，靠退出事件收终
        onExit: (cb: () => void) => {
          clientExit = cb
          return () => { unsubClient() }
        },
      }
      const control = new WorkflowNextControl({
        getClient: () => client,
        dataDir,
        watchDir: () => ({ close: closeSpy }),
        createRequestId: () => REQUEST_ID,
        ...extraDeps,
      })
      const pending = control.action(SESSION, 'resume', RUN_ID_A)
      const assertion = expect(pending).rejects.toMatchObject({ code: 'session_exited' })
      if (source === 'client') clientExit?.()
      else depsExit?.()
      await assertion
      expect(closeSpy).toHaveBeenCalledTimes(1)
      expect(unsubClient).toHaveBeenCalledTimes(1)
      if (source === 'deps') expect(unsubDeps).toHaveBeenCalledTimes(1)
    }
  })

  it('回执 JSON 损坏 / 形状非法 → 显式 reject（code=workflow_action_reply_invalid）并关 watcher', async () => {
    const dataDir = makeTempDataDir()
    const closeSpy = vi.fn()
    const replyPath = workflowActionReplyPath(SESSION, REQUEST_ID, dataDir)
    writeReceiptAtomic(replyPath, { nonsense: true })
    const control = new WorkflowNextControl({
      getClient: () => ({ prompt: () => Promise.resolve('ok') }),
      dataDir,
      watchDir: () => ({ close: closeSpy }),
      createRequestId: () => REQUEST_ID,
    })
    await expect(control.action(SESSION, 'stop', RUN_ID_A)).rejects.toMatchObject({
      code: 'workflow_action_reply_invalid',
    })
    expect(closeSpy).toHaveBeenCalledTimes(1)

    // 非 JSON 文本（非原子写撕裂形态）同样显式 reject
    writeFileSync(replyPath, '{broken-json', 'utf8')
    const closeSpy2 = vi.fn()
    const control2 = new WorkflowNextControl({
      getClient: () => ({ prompt: () => Promise.resolve('ok') }),
      dataDir,
      watchDir: () => ({ close: closeSpy2 }),
      createRequestId: () => REQUEST_ID,
    })
    await expect(control2.action(SESSION, 'stop', RUN_ID_A)).rejects.toMatchObject({
      code: 'workflow_action_reply_invalid',
    })
    expect(closeSpy2).toHaveBeenCalledTimes(1)
  })
})

describe('错误面（runtime 本地前置硬拒）', () => {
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

  it('setModel 缺 model：先于 getClient / mkdir fail-fast', async () => {
    const dataDir = makeTempDataDir()
    const getClient = vi.fn(() => ({ prompt: () => Promise.resolve('ok') }))
    const control = new WorkflowNextControl({ getClient, dataDir })
    await expect(control.action(SESSION, 'setModel', RUN_ID_A)).rejects.toThrow(/model is required/)
    expect(getClient).not.toHaveBeenCalled()
    expect(existsSync(join(dataDir, 'ext-sessions'))).toBe(false)
  })
})

describe('词表', () => {
  it('next 控制动词闭集 = stop / discard / resume / setModel', () => {
    expect(WORKFLOW_NEXT_CONTROL_ACTIONS).toEqual(['stop', 'discard', 'resume', 'setModel'])
  })
})
