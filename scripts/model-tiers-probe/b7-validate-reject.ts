// scripts/model-tiers-probe/b7-validate-reject.ts
//
// B7 写侧校验轻量探针（进程内驱动 runtime 档位 handler，假 ws 记录 reply / broadcast /
// 错误信封，tmp dataDir）：九种非法表（七种非法名 + model 带 `:level` 后缀 + thinkingLevel
// 不在枚举）→ sendError set_model_tiers_failed 逐条原因、文件零写入、广播零次；合法表 →
// 落盘 + reply + 广播读回终态（roundtrip）。
//
// 运行形态（acceptance.md B7 行）：cd packages/runtime && node --import tsx ../../scripts/model-tiers-probe/b7-validate-reject.ts
// 输出契约：PASS/FAIL 行 + RESULT fail=M pass=N 尾行（harness Probe 同款）；exit 0/1。
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ASSEMBLY_FAILURE_EXIT, Probe } from './harness.mjs'

const probe = new Probe()

// 环境隔离：tmp 数据根 + 剥除宿主继承链（探针可能跑在 taiji 会话派发的 bash 里，env
// 带 TAIJI_AGENT_PACKAGED / 真实数据目录——C-proc-26 的非打包进程持 prod 值会 throw，
// 显式重置为 tmp 值即合法 dev 树形态）。env 注入先于 runtime 模块 import（paths 每次
// 读 env，此时序是防御性声明，不依赖实现细节）。
delete process.env.TAIJI_AGENT_PACKAGED
const dataDir = mkdtempSync(join(tmpdir(), 'mt-b7-data-'))
process.env.TAIJI_AGENT_DATA_DIR = dataDir

const SID = 'b7-probe-session'
const sessionTiersPath = join(dataDir, 'ext-sessions', SID, 'model-tiers.json')
const globalTiersPath = join(dataDir, 'agent', 'config', 'model-tiers.json')

// 非法 id 边界用例：档位 id 形态上限 24 字符（extension-protocol validateTierEntry 正则
// /^[a-z][a-z0-9_-]{1,23}$/），25 = 越界一位（case 名 length-25）。
const OVER_LIMIT_ID_LENGTH = 25

/** 合法 session 域档位表夹具（写 → 落盘 → view 读回三处一致性断言共用同一事实源）。 */
const SESSION_TIERS = [
  { id: 'fast', model: 'mockllm/mock-fast', thinkingLevel: 'medium' },
  { id: 'deep', model: 'mockllm/mock-deep' },
]

/** runtime 模块绝对 URL（tsx 经 workspace exports 解析 workspace 包 import）。 */
const HANDLER_URL = new URL('../../packages/runtime/src/transport/model-tiers-message-handler.ts', import.meta.url).href

interface ReplyRecord { // oe-exempt:20261220:test:探针本地回执记录类型
  type: string
  payload: { sessionId?: string; view?: { status: string; source: string; tiers: unknown[]; path: string; error?: string } }
}

function makeSessionHarness() {
  const replies: ReplyRecord[] = []
  const errors: Array<{ code: string; message: string }> = []
  const published: Array<{ sid: string; type: string }> = []
  const ctx = {
    reply: (_ws: unknown, _id: string | undefined, type: string, payload: ReplyRecord['payload']) => {
      replies.push({ type, payload })
    },
    sendError: (_ws: unknown, code: string, message: string) => {
      errors.push({ code, message })
    },
    nextPushId: () => 'push-b7',
    messageBus: {
      publish: (sid: string, message: { type: string }) => {
        published.push({ sid, type: message.type })
      },
    },
  }
  return { ctx, replies, errors, published }
}

function makeConfigHarness() {
  const replies: ReplyRecord[] = []
  const errors: Array<{ code: string; message: string }> = []
  const broadcasts: Array<{ type: string }> = []
  const ctx = {
    reply: (_ws: unknown, _id: string | undefined, type: string, payload: ReplyRecord['payload']) => {
      replies.push({ type, payload })
    },
    sendError: (_ws: unknown, code: string, message: string) => {
      errors.push({ code, message })
    },
    nextPushId: () => 'push-b7',
    broadcast: (message: { type: string }) => {
      broadcasts.push({ type: message.type })
    },
  }
  return { ctx, replies, errors, broadcasts }
}

/** 九种非法表（acceptance B7 行全称句）：返回 [用例名, tiers 载荷]。 */
function invalidTables(): Array<[string, unknown]> {
  const good = { id: 'fast', model: 'mockllm/mock-fast' }
  return [
    ['first-char-not-lowercase', [{ ...good, id: 'Fast' }]],
    ['contains-slash', [{ ...good, id: 'a/b' }]],
    ['contains-colon', [{ ...good, id: 'a:b' }]],
    ['uppercase', [{ ...good, id: 'LITE' }]],
    ['length-25', [{ ...good, id: 'a'.repeat(OVER_LIMIT_ID_LENGTH) }]],
    ['duplicate-ids', [good, { id: 'fast', model: 'mockllm/mock-deep' }]],
    ['empty-id', [{ ...good, id: '' }]],
    ['model-level-suffix', [{ ...good, model: 'mockllm/mock-fast:medium' }]],
    ['thinking-level-not-in-enum', [{ ...good, thinkingLevel: 'ultra' }]],
  ]
}

try {
  const { ModelTiersSessionMessageHandler, ModelTiersConfigMessageHandler } = await import(HANDLER_URL)
  const ws = {}

  // ── 九种非法表：sendError 信封 + 文件零写入 + 广播零次 ──
  let rejected = 0
  let writtenOnInvalid = 0
  let broadcastsOnInvalid = 0
  for (const [label, tiers] of invalidTables()) {
    const h = makeSessionHarness()
    const handler = new ModelTiersSessionMessageHandler(h.ctx as never)
    const msg = { type: 'session.setModelTiers', id: `b7-${label}`, payload: { sessionId: SID, tiers } }
    await handler.handle(msg as never, ws as never)
    const err = h.errors[0]
    const okEnvelope =
      h.errors.length === 1
      && err.code === 'set_model_tiers_failed'
      && typeof err.message === 'string'
      && err.message.length > 0
    const zeroWrite = !existsSync(sessionTiersPath)
    const zeroBroadcast = h.published.length === 0
    probe.assert(`reject:${label}`, okEnvelope && zeroWrite && zeroBroadcast, `envelope=${okEnvelope} zeroWrite=${zeroWrite} zeroBroadcast=${zeroBroadcast} msg=${err?.message ?? '(none)'}`)
    if (okEnvelope) rejected += 1
    if (!zeroWrite) writtenOnInvalid += 1
    if (!zeroBroadcast) broadcastsOnInvalid += 1
    // 清场：万一某形态落了盘，复位零基线（不影响零写入断言——那断言先于此执行）。
    if (existsSync(sessionTiersPath)) rmSync(sessionTiersPath, { force: true })
  }
  console.log(`INVALID_REJECTED=${rejected}`)
  console.log(`FILE_WRITTEN_ON_INVALID=${writtenOnInvalid}`)
  console.log(`BROADCASTS_ON_INVALID=${broadcastsOnInvalid}`)
  probe.assert('invalid-summary', rejected === invalidTables().length && writtenOnInvalid === 0 && broadcastsOnInvalid === 0, `rejected=${rejected} written=${writtenOnInvalid} broadcasts=${broadcastsOnInvalid}`)

  // ── config 域非法表同形态（同错误信封通道）──
  {
    const h = makeConfigHarness()
    const handler = new ModelTiersConfigMessageHandler(h.ctx as never)
    const msg = { type: 'config.setModelTiers', id: 'b7-config-invalid', payload: { tiers: [{ id: 'Bad', model: 'mockllm/mock-fast' }] } }
    await handler.handle(msg as never, ws as never)
    const ok = h.errors.length === 1 && h.errors[0].code === 'set_model_tiers_failed' && !existsSync(globalTiersPath) && h.broadcasts.length === 0
    probe.assert('reject:config-domain', ok, `envelope=${h.errors.length === 1} zeroWrite=${!existsSync(globalTiersPath)} zeroBroadcast=${h.broadcasts.length === 0}`)
  }

  // ── 合法表（session 域）：落盘 + reply + publish 读回终态 roundtrip ──
  {
    const h = makeSessionHarness()
    const handler = new ModelTiersSessionMessageHandler(h.ctx as never)
    const msg = { type: 'session.setModelTiers', id: 'b7-valid', payload: { sessionId: SID, tiers: SESSION_TIERS } }
    await handler.handle(msg as never, ws as never)
    const reply = h.replies[0]
    const fileOnDisk = existsSync(sessionTiersPath)
    let diskMatches = false
    if (fileOnDisk) {
      const disk = JSON.parse(readFileSync(sessionTiersPath, 'utf-8')) as { version?: number; tiers?: Array<Record<string, unknown>> }
      diskMatches = disk.version === 1
        && Array.isArray(disk.tiers)
        && disk.tiers.length === SESSION_TIERS.length
        && disk.tiers[0].thinkingLevel === 'medium'
        && !('thinkingLevel' in disk.tiers[1])
    }
    const view = reply?.payload.view
    const roundtrip =
      h.errors.length === 0
      && h.replies.length === 1
      && reply?.type === 'session.modelTiers'
      && reply?.payload.sessionId === SID
      && view?.status === 'ok'
      && view?.source === 'session'
      && Array.isArray(view?.tiers)
      && (view?.tiers ?? []).length === SESSION_TIERS.length
      && (view?.tiers ?? [])[1]?.id === 'deep'
      && !('thinkingLevel' in ((view?.tiers ?? [])[1] as Record<string, unknown>))
      && h.published.length === 1
      && h.published[0].sid === SID
      && h.published[0].type === 'session.modelTiers'
      && diskMatches
    probe.assert('valid:session-write', roundtrip, `reply=${h.replies.length} status=${view?.status} source=${view?.source} publish=${h.published.length} disk=${diskMatches}`)
    if (roundtrip) console.log('VALID_WRITE_ROUNDTRIP=ok')
  }

  // ── 合法表（config 域）：落盘 + reply + broadcast ──
  {
    const h = makeConfigHarness()
    const handler = new ModelTiersConfigMessageHandler(h.ctx as never)
    const tiers = [{ id: 'fast', model: 'mockllm/mock-fast' }]
    const msg = { type: 'config.setModelTiers', id: 'b7-config-valid', payload: { tiers } }
    await handler.handle(msg as never, ws as never)
    const reply = h.replies[0]
    const view = reply?.payload.view
    const ok =
      h.errors.length === 0
      && h.replies.length === 1
      && reply?.type === 'config.modelTiers'
      && view?.status === 'ok'
      && view?.source === 'global'
      && (view?.tiers ?? []).length === 1
      && h.broadcasts.length === 1
      && h.broadcasts[0].type === 'config.modelTiers'
      && existsSync(globalTiersPath)
    probe.assert('valid:config-write', ok, `reply=${h.replies.length} status=${view?.status} source=${view?.source} broadcast=${h.broadcasts.length} disk=${existsSync(globalTiersPath)}`)
  }

  // ── get 读回：合法落盘后 view 与盘一致（reply 终态读回链）──
  {
    const h = makeSessionHarness()
    const handler = new ModelTiersSessionMessageHandler(h.ctx as never)
    const msg = { type: 'session.getModelTiers', id: 'b7-get', payload: { sessionId: SID } }
    await handler.handle(msg as never, ws as never)
    const view = h.replies[0]?.payload.view
    probe.assert('get:session-roundtrip', h.replies.length === 1 && view?.status === 'ok' && view?.source === 'session' && (view?.tiers ?? []).length === SESSION_TIERS.length, `status=${view?.status} source=${view?.source} tiers=${(view?.tiers ?? []).length}`)
  }

  const code = probe.finish()
  rmSync(dataDir, { recursive: true, force: true })
  process.exit(code)
} catch (err) {
  console.error('[b7] harness failure:', err instanceof Error ? err.stack : err)
  rmSync(dataDir, { recursive: true, force: true })
  process.exit(ASSEMBLY_FAILURE_EXIT)
}
