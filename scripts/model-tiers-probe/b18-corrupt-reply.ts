// scripts/model-tiers-probe/b18-corrupt-reply.ts
//
// B18 损坏文件读回轻量探针（进程内驱动 runtime 档位 handler，假 ws 记录 reply，tmp
// dataDir）：会话文件非法 JSON → session.getModelTiers reply status = invalid（含路径与
// 原因），不抛错；全局文件 schema 外（version ≠ 1）→ config.getModelTiers 同形态；损坏
// 会话表存在时不回落另一张合法表；每次 invalid 读回日志 warn 恰一条。
//
// 运行形态（acceptance.md B18 行）：cd packages/runtime && node --import tsx ../../scripts/model-tiers-probe/b18-corrupt-reply.ts
// 输出契约：PASS/FAIL 行 + RESULT fail=M pass=N 尾行（harness Probe 同款）；exit 0/1。
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ASSEMBLY_FAILURE_EXIT, JSON_PRINT_INDENT, Probe } from './harness.mjs'

const probe = new Probe()

// 环境隔离（B7 同款）：tmp 数据根 + 剥除宿主继承链，env 注入先于 runtime 模块 import。
delete process.env.TAIJI_AGENT_PACKAGED
const dataDir = mkdtempSync(join(tmpdir(), 'mt-b18-data-'))
process.env.TAIJI_AGENT_DATA_DIR = dataDir

const SID = 'b18-probe-session'
const sessionTiersPath = join(dataDir, 'ext-sessions', SID, 'model-tiers.json')
const globalTiersPath = join(dataDir, 'agent', 'config', 'model-tiers.json')

const HANDLER_URL = new URL('../../packages/runtime/src/transport/model-tiers-message-handler.ts', import.meta.url).href

interface ReplyRecord { // oe-exempt:20261220:test:探针本地回执记录类型
  type: string
  payload: { sessionId?: string; view?: { status: string; source: string; tiers: unknown[]; path: string; error?: string } }
}

function makeSessionHarness() {
  const replies: ReplyRecord[] = []
  const errors: Array<{ code: string; message: string }> = []
  const ctx = {
    reply: (_ws: unknown, _id: string | undefined, type: string, payload: ReplyRecord['payload']) => {
      replies.push({ type, payload })
    },
    sendError: (_ws: unknown, code: string, message: string) => {
      errors.push({ code, message })
    },
    nextPushId: () => 'push-b18',
    messageBus: { publish: () => {} },
  }
  return { ctx, replies, errors }
}

function makeConfigHarness() {
  const replies: ReplyRecord[] = []
  const errors: Array<{ code: string; message: string }> = []
  const ctx = {
    reply: (_ws: unknown, _id: string | undefined, type: string, payload: ReplyRecord['payload']) => {
      replies.push({ type, payload })
    },
    sendError: (_ws: unknown, code: string, message: string) => {
      errors.push({ code, message })
    },
    nextPushId: () => 'push-b18',
    broadcast: () => {},
  }
  return { ctx, replies, errors }
}

/** console.warn 捕获窗（handler 的 invalid warn 单一发出点在 model-tiers-store）。 */
function withWarnCapture<T>(fn: () => T): { result: T; warnLines: string[] } {
  const warnLines: string[] = []
  const original = console.warn
  console.warn = (...args: unknown[]) => {
    warnLines.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '))
  }
  try {
    return { result: fn(), warnLines }
  } finally {
    console.warn = original
  }
}

try {
  const { ModelTiersSessionMessageHandler, ModelTiersConfigMessageHandler } = await import(HANDLER_URL)
  const ws = {}

  // ── 场景 1：会话文件非法 JSON + 全局表合法 → session.getModelTiers invalid，不回落全局 ──
  mkdirSync(join(dataDir, 'agent', 'config'), { recursive: true })
  writeFileSync(globalTiersPath, JSON.stringify({ version: 1, tiers: [{ id: 'fast', model: 'mockllm/mock-fast' }] }, null, JSON_PRINT_INDENT))
  mkdirSync(join(dataDir, 'ext-sessions', SID), { recursive: true })
  writeFileSync(sessionTiersPath, '{ not valid json !!')

  {
    const h = makeSessionHarness()
    const handler = new ModelTiersSessionMessageHandler(h.ctx as never)
    const msg = { type: 'session.getModelTiers', id: 'b18-session', payload: { sessionId: SID } }
    const { result, warnLines } = withWarnCapture(() => handler.handle(msg as never, ws as never))
    await result
    const view = h.replies[0]?.payload.view
    const status = view?.status
    console.log(`SESSION_REPLY_STATUS=${status}`)
    const noFallback = status === 'invalid' && view?.source === 'session'
    console.log(`FALLBACK_TO_GLOBAL=${noFallback ? 0 : 1}`)
    const ok =
      h.errors.length === 0 // 不抛错（错误信封零次——invalid 是 reply 内的正常态非传输错误）
      && h.replies.length === 1
      && status === 'invalid'
      && view?.source === 'session'
      && view?.path === sessionTiersPath
      && typeof view?.error === 'string'
      && view.error.length > 0
      && (view?.tiers ?? []).length === 0
    probe.assert('session-corrupt-json', ok, `status=${status} source=${view?.source} pathMatch=${view?.path === sessionTiersPath} error=${view?.error ?? '(none)'}`)
    probe.assert('session-warn-one', warnLines.length === 1 && warnLines[0].includes('invalid'), `warnLines=${warnLines.length} first=${warnLines[0] ?? '(none)'}`)
    probe.assert('session-no-fallback', noFallback, `source=${view?.source}（global 合法表在场，损坏会话表必须不回落）`)
  }

  // ── 场景 2：全局文件 schema 外（合法 JSON 但 version ≠ 1）→ config.getModelTiers invalid ──
  rmSync(sessionTiersPath, { force: true })
  writeFileSync(globalTiersPath, JSON.stringify({ version: 2, tiers: [{ id: 'fast', model: 'mockllm/mock-fast' }] }, null, JSON_PRINT_INDENT))

  {
    const h = makeConfigHarness()
    const handler = new ModelTiersConfigMessageHandler(h.ctx as never)
    const msg = { type: 'config.getModelTiers', id: 'b18-config', payload: {} }
    const { result, warnLines } = withWarnCapture(() => handler.handle(msg as never, ws as never))
    await result
    const view = h.replies[0]?.payload.view
    const status = view?.status
    console.log(`GLOBAL_REPLY_STATUS=${status}`)
    const ok =
      h.errors.length === 0
      && h.replies.length === 1
      && status === 'invalid'
      && view?.source === 'global'
      && view?.path === globalTiersPath
      && typeof view?.error === 'string'
      && view.error.length > 0
      && warnLines.length === 1
    probe.assert('config-schema-out', ok, `status=${status} source=${view?.source} pathMatch=${view?.path === globalTiersPath} error=${view?.error ?? '(none)'} warn=${warnLines.length}`)
  }

  // ── 场景 3：无会话覆盖 + 全局损坏 → session.getModelTiers invalid（不静默当空表）──
  {
    const h = makeSessionHarness()
    const handler = new ModelTiersSessionMessageHandler(h.ctx as never)
    const msg = { type: 'session.getModelTiers', id: 'b18-global-only', payload: { sessionId: SID } }
    const { result } = withWarnCapture(() => handler.handle(msg as never, ws as never))
    await result
    const view = h.replies[0]?.payload.view
    probe.assert('global-corrupt-session-read', view?.status === 'invalid' && view?.source === 'global' && view?.path === globalTiersPath, `status=${view?.status} source=${view?.source} pathMatch=${view?.path === globalTiersPath}`)
  }

  // ── 场景 4：损坏读回后写合法表可恢复（用户自愈路径——损坏恢复纪律的正面验证）──
  {
    writeFileSync(globalTiersPath, JSON.stringify({ version: 1, tiers: [{ id: 'fast', model: 'mockllm/mock-fast' }] }, null, JSON_PRINT_INDENT))
    const h = makeSessionHarness()
    const handler = new ModelTiersSessionMessageHandler(h.ctx as never)
    const msg = { type: 'session.getModelTiers', id: 'b18-recover', payload: { sessionId: SID } }
    await handler.handle(msg as never, ws as never)
    const view = h.replies[0]?.payload.view
    probe.assert('recover-after-repair', view?.status === 'ok' && view?.source === 'global' && (view?.tiers ?? []).length === 1, `status=${view?.status} source=${view?.source} tiers=${(view?.tiers ?? []).length}`)
  }

  const code = probe.finish()
  rmSync(dataDir, { recursive: true, force: true })
  process.exit(code)
} catch (err) {
  console.error('[b18] harness failure:', err instanceof Error ? err.stack : err)
  rmSync(dataDir, { recursive: true, force: true })
  process.exit(ASSEMBLY_FAILURE_EXIT)
}
