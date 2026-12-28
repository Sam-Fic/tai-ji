/** @real-impl src/__tests__/equivalence/pi-fixture.ts, src/__tests__/equivalence/real-pi-gate.ts, src/infra/pi/event-adapter.ts, src/infra/pi/pi-protocol.ts, src/infra/pi/session-file-utils.ts, src/interfaces.ts, src/services/archive/archive-service.ts, src/services/session/event-interpreter.ts, src/services/session/notify-claims.ts, src/services/session/outbox-store.ts, src/services/session/session-delivery-registry.ts, src/services/session/session-lifecycle.ts, src/services/session/types.ts, src/transport/session-manager-handler.ts */
/**
 * session-manager 全链路 e2e（faux 层 mock 化单测 7 条 + 真 LLM 层 3 条）— 设计文档
 * §7.2 场景 1 + §7.3 重启恢复 + §4 场景 9（watch 开表/晚 respond/静默，D2/D4 watch
 * 路由）+ 死亡收尾 D5（U9-D1/D2）+ session-manager-archive-delete 验收 1/2/3 的机器化。
 *
 * **faux 层（本文件前半，U9-S1/S2/W1/W2/W3/D1/D2）= marker 通道协议 mock 化单测**
 * （2026-10-22 单测层整治第二波；原形态 spawn 真 pi 进程：--mode rpc + --extension
 * extensions/universal/session + faux LLM 脚本驱动工具调用，双 spawn + 真
 * extension jiti 冷编译，满并行 7/7 红、单跑 12s——「代码 + OS 组合行为」没有完成信号
 * 可等，判据三档第三档，登记见 docs/TEST-STRATEGY.md「新写测试判据」节 1.1 节）。
 * 其逻辑本质 = managed session marker 通道全链，全部落在 runtime 侧：
 *   extension 序列化的 marker select ui_request → event-adapter translate（marker 检测）
 *   → EventInterpreter（session-manager 路由）→ SessionManagerHandler（九 action +
 *   ClaimLedger 债权状态机 + toWatchRespondPayload 词形映射 + deliverRespondTargets
 *   回执循环）→ sendExtensionUiResponse 写回；create 落盘面 = 真实 persistAgentBinding
 *   sidecar + scanPiSessions 重扫恢复（U9-S2）。
 * mock 化只替换 IO 两侧（marker 通道协议可桩，被测链路全真实）：
 *   - 入站：测试直接构造 extension 序列化形态的 extension_ui_request 事件
 *     （buildMarkerEvent——与真 pi 吐出的事件同形同字段，序列化契约见 extension
 *     index.ts 的 toParams 与 extension-protocol 的 select-rpc），claim notifyId 按
 *     extension 侧 newNotifyId 同形态（`sm-` + UUID4）生成；
 *   - 出站：sendExtensionUiResponse 捕获 respond（wire 映射对齐真实 rpc-client 的
 *     select 分支 String → value），不再回写真进程 stdin。
 * pi binary 与 LLM 凭证零依赖（原 FAUX_PI_READY 门控随 spawn 一并删除，CI 无 pi
 * 环境亦覆盖这 7 条）。extension 侧「把 respond JSON 原样作为工具 text 返回给 agent」
 * 的剩余一跳由 extension 自身单测覆盖（extensions/universal/session/src/manager/
 * __tests__/tool-execute.test.ts:94「select result is returned as text content」）。
 * 分层参照 src/__tests__/session-manager-e2e-probe.test.ts（FakePiProcessIo 同款：
 * 只替 IO 两侧与 SessionService 数据层）。
 *
 * **真 LLM 层（本文件后半，U9-S3/S4/S5）**：spawn 真 pi + 真实模型回合驱动 archive/
 * delete 全链（REAL_PI_READY 门控，凭证相关，保持开发机手动；session-manager-archive-
 * delete U-D3）——不在本波整治范围，形态与门控原样保留。
 *
 * 用例（验收 id 在用例名词边界，cw 名字级比对；watch 桥三路径占 U9-W1~W3，U9-S3~S5 归
 * archive/delete 三场景——一 id 一场景）：
 * - U9-S1 marker 通道全链 create：create_managed_session → 真实 handler → 回写
 *   {sessionId,status:'created'} + sidecar 写入
 * - U9-S2 重启恢复：sidecar 落盘后 scanPiSessions({force:true}) 重扫恢复
 *   spawnSource + parentAgentSessionId
 * - U9-W1 watch 开表挂等：marker 通道 watch → handler deferred（wait）路由 → settle
 *   兑现路径经同一写回通道 respond（设计 §4-9）
 * - U9-W2 晚 respond catch-up：watch 到达时 claim 已 settled（无 watch 兑现）→ 立即快照 respond（D4）
 * - U9-W3 fail-closed 静默：watch 查无 claim → 立即 respond 'cancelled'（不携 sessionId，D-4）
 * - U9-D1 死亡收尾：子会话意外退出 → watch 挂等 claim 恰收一条 reason:'exited'
 *   （携 exitCode/stderrTail + deathSeq/fulfillsN），destroy 迟到二次发声幂等（notify-once
 *   D5「死亡也通知恰一次」第一承诺的执行侧）
 * - U9-D2 死亡词形分派：cause=delete → reason:'deleted'（不携退出现场字段）
 *
 * 运行：cd packages/runtime && npx vitest run src/__tests__/equivalence/session-manager-full-e2e.test.ts
 * 入口脚本：bash scripts/cw/session-manager-full-e2e.sh（标记行 U9-S1..U9-S5 PASS|FAIL）
 */

import { createEmptyOutboxState, type OutboxState, type OutboxStorage } from '@zhushanwen/session-delivery'


/** 有状态内存 outbox store 替身（SessionDeliveryDeps 必需项；save 后 load 回读同态）。 */
function memOutboxStore(): OutboxStorage {
  const states = new Map<string, OutboxState>()
  return {
    load: (sid) => states.get(sid) ?? createEmptyOutboxState(),
    save: (sid, state) => {
      states.set(sid, state)
    },
  }
}

import { describe, it, expect } from 'vitest'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
// ↓ 真实实现 import（与 session-manager-e2e-probe.test.ts 同款区分力锚点，禁 try/catch 容错）
import { translate } from '../../infra/pi/event-adapter.js'
import { EventInterpreter } from '../../services/session/event-interpreter.js'
import { createClaimLedger } from '../../services/session/notify-claims.js'
import type { ClaimLedger, DeathBatch, DeathCause } from '../../services/session/notify-claims.js'
import type { ArchiveService } from '../../services/archive/archive-service.js'
import { SessionManagerHandler, deliverRespondTargets, extractSettleOutcomeFor, settleClaimsOnDeath, collectStderrTail } from '../../transport/session-manager-handler.js'
import type { SessionManagerHandlerOptions } from '../../transport/session-manager-handler.js'
import { fireDeathDisposition, subscribeSessionDeathDisposition } from '../../services/session/session-lifecycle.js'
import {
  agentSidecarPath,
  extractSessionOutcome,
  invalidateScanDirCache,
  persistAgentBinding,
  scanPiSessions,
} from '../../infra/pi/session-file-utils.js'
import { SESSION_MANAGER_MARKER, SESSION_MANAGER_CROSS_SEND_CUSTOM_TYPE } from '@zhushanwen/extension-protocol'
import type { DeliveryMeta } from '@zhushanwen/session-delivery'
import { buildInternalCustomMessageParams } from '@zhushanwen/pi-rpc'
import type { PiEvent } from '../../infra/pi/pi-protocol.js'
import type { ISessionService } from '../../interfaces.js'
import type { SessionSummary } from '@taiji/shared'
import { spawnPiFixture, type PiFixture, type ScriptedStep, type PiStreamEvent } from './pi-fixture.js'
import { createSessionDeliveryRegistry } from '../../services/session/session-delivery-registry.js'
import { applySessionOccupancyTransition } from '../../services/session/event-interpreter.js'
import type { IManagedSessionView } from '../../services/session/types.js'
import { REAL_PI_READY, REAL_PI_SKIP_REASON } from './real-pi-gate.js'
import { INTEGRATION_TESTS_ENABLED, INTEGRATION_TESTS_SKIP_REASON } from '../../../../../test-guard/integration-gate.ts'

/** 真 extension 源码路径（worktree 内 extensions/universal/session，pi 原生 loader 加载 TS 源；仅真 LLM 层 spawn 消费） */
// import.meta.url 仅测试可用（vitest ESM 环境）；禁止复制进 runtime src——CJS bundle 下
// import.meta.url 失效（架构约定 #12），check_runtime_meta_url.py 只扫 src 不拦测试。
const EXTENSION_PATH = fileURLToPath(new URL('../../../../../extensions/universal/session', import.meta.url))
/** card-09-2 目标侧内部命令桥扩展（注册 /__taiji_cross_session_send__ + custom_message 落盘） */
const HOST_INTERNALS_PATH = fileURLToPath(new URL('../../../../../extensions/taiji/host-bridge/src/internals/index.ts', import.meta.url))
/** 单步等待上限（任务护栏：真 LLM 层每步最多 60s） */
const STEP_TIMEOUT_MS = 60_000
/** mock 层固定父 session id（无真 pi get_state；归属校验与断言以它为权威源） */
const PARENT_SESSION_ID = 'u9-smoke-parent'
/** 固定 create label（防漂移） */
const FIXED_LABEL = 'u9-smoke'
/** watch 三路径层的固定初始 prompt：携带 → willNotify:true → handler arm claim + 经 marker 通道开表 */
const FIXED_PROMPT = 'Run a trivial task and report done.'

/** respond 回写记录（sendExtensionUiResponse 捕获侧；watch 断言按 requestId 过滤） */
interface RecordedRespond {
  requestId: string
  /** select value 原样（JSON 字符串）；cancelled（null）路径为 null */
  value: string | null
}

/**
 * 构造 pi stdout 上的 extension_ui_request 事件（marker 通道协议桩的入站侧）：
 * session-manager extension 经 callMarkerRpc → ctx.ui.select 序列化的 wire 形态
 * （method:'select' + title:SESSION_MANAGER_MARKER + options[0] = {action,params}
 * JSON 字符串；序列化契约见 extension index.ts 的 toParams 与 extension-protocol
 * 的 select-rpc）。与真 pi 进程吐出的事件同形同字段，喂给同一 translate——桩的是
 * 「谁产出事件」，不是「事件长什么样」。id = requestId = 回写寻址键（watch 路径
 * 即 watchId）。
 */
function buildMarkerEvent(requestId: string, action: string, params: Record<string, unknown>): PiStreamEvent {
  return {
    type: 'extension_ui_request',
    id: requestId,
    method: 'select',
    title: SESSION_MANAGER_MARKER,
    options: [JSON.stringify({ action, params })],
  }
}

/** marker select ui_request 的嵌套 {action,params} payload 解析（非 marker 事件 / 解析失败 → undefined）。 */
function markerPayloadOf(e: PiStreamEvent): { action?: unknown; params?: { notifyId?: unknown } } | undefined {
  if (e.type !== 'extension_ui_request' || e.title !== SESSION_MANAGER_MARKER) return undefined
  const rawOptions = Array.isArray(e.options) ? e.options : []
  if (rawOptions.length === 0) return undefined
  try {
    return JSON.parse(String(rawOptions[0])) as { action?: unknown; params?: { notifyId?: unknown } }
  } catch {
    return undefined
  }
}

/** marker 请求的 action 名（非 marker 事件 / 解析失败 → undefined；真 LLM 层驱动谓词共用）。 */
function markerActionOf(e: PiStreamEvent): string | undefined {
  const action = markerPayloadOf(e)?.action
  return typeof action === 'string' ? action : undefined
}

/** create 被调时的真实参数（断言 runtime 注入 spawnSource/parentAgentSessionId，不信任请求侧） */
interface CreateCallRecord {
  cwd: unknown
  label: unknown
  opts: Record<string, unknown>
}

/** mock 化全链路装配（faux 层 7 用例共用；真 LLM 层 runRealToolChain 的 mock 化对应物） */
interface MarkerChain {
  parentSessionId: string
  childId: string
  childJsonl: string
  /** sidecar 路径（agentSidecarPath(childJsonl)；U9-S1/S2 落盘断言的读取点） */
  sidecarPath: string
  claims: ClaimLedger
  handler: SessionManagerHandler
  responds: RecordedRespond[]
  /** 经真实 marker 通道喂一个 ui_request（translate → interpreter → handler）并等 handle 收尾 */
  feed: (event: PiStreamEvent) => Promise<void>
  /**
   * create action 便捷驱动：marker create 请求 → 真实链路 → 返回 handler respond 的
   * 解析 payload + create 被调时的真实参数（断言 runtime 注入 spawnSource/
   * parentAgentSessionId，不信任请求侧）。create 未被调用（链路断裂）即抛错。
   */
  runCreate: (params: { label: string; prompt?: string; notifyId?: string }) => Promise<{
    payload: Record<string, unknown>
    createCall: CreateCallRecord
  }>
  cleanup: () => void
}

/**
 * 装配一条 mock 化全链路（IO 两侧换桩，被测链路全真实）：
 * - 入站 = buildMarkerEvent 构造的 marker 事件经真实 translate → EventInterpreter →
 *   SessionManagerHandler 驱动（与真 pi 进程吐出的事件同链）；
 * - 出站 = sendExtensionUiResponse 捕获 respond（wire 映射对齐真实 rpc-client 的
 *   select 分支 String → value，返回 true = D7① 写入成功传导）；
 * - SessionService 最小 fake：create 落盘子 session JSONL header + 真实 persistAgentBinding
 *   （U9-S1 sidecar / U9-S2 重扫断言的落盘面）；
 * - 其余全真实：九 action 分发、ClaimLedger 债权状态机、deliverRespondTargets 回执。
 * 分层参照 src/__tests__/session-manager-e2e-probe.test.ts（FakePiProcessIo 同款）。
 */
function openMarkerChain(): MarkerChain {
  // TAIJI_AGENT_DATA_DIR 指向本用例专属 tmp 根：scanPiSessions（getSessionsDir 派生自它）
  // 才能扫到同一 session-dir（U9-S2 重扫断言的扫描根）。
  const savedDataDir = process.env.TAIJI_AGENT_DATA_DIR
  const dataRoot = mkdtempSync(join(tmpdir(), 'u9-smoke-data-'))
  process.env.TAIJI_AGENT_DATA_DIR = dataRoot
  const sessionDir = join(dataRoot, 'agent', 'sessions', 'u9-smoke')
  mkdirSync(sessionDir, { recursive: true })

  // notify-once 债权记录集（handler 的 claims 面）：watch 三路径的被路由对象。随 cleanup
  // dispose（现为空体——ledger 无内部定时器，无 teardown 拖挂风险；调用保持接口契约，
  // 防未来重新引入需停资源时漏收尾）。
  const claims = createClaimLedger()
  const childId = `u9-smoke-child-${Date.now()}`
  const childJsonl = join(sessionDir, `${childId}.jsonl`)
  let createCall: CreateCallRecord | undefined
  const sessionService = {
    // u8（设计决策 D8）：handleCreate 开头会读父会话 summary 的 projectId 并透传给子会话。
    // 本 fake 返回「无 project 的父 summary」（只带 id）⇒ parentProjectId=undefined
    // ⇒ 子会话落默认项目。project 继承语义由 session-manager-handler.test.ts 的 u8
    // 用例覆盖，此处只需保证新调用不打断链路。
    getSummary: (id: string) => ({
      id,
      // 存在性材料（respond 前二次存在性校验的唯一读源）：子会话内存在册——fake 写入
      // spawnSource/parentAgentSessionId 供断言面，存在性门只判在册（U9-W2 catch-up 快照应答）。
      ...(id === childId ? { spawnSource: 'agent', parentAgentSessionId: PARENT_SESSION_ID } : {}),
    }),
    getSession: () => undefined, // resolveSessionFile 的内存态路径（sessionFile 缺席 → undefined，respond 不携该字段）
    create: async (cwd: unknown, label: unknown, opts: Record<string, unknown> = {}) => {
      createCall = { cwd, label, opts }
      // 生产路径由 pi 子进程自己写 session 文件（延迟 flush）；fake 模拟「子 session 已存在」，
      // 供 persistAgentBinding 的 existsSync 检查（规则 #6）放行——sidecar 才能落在 JSONL 旁。
      writeFileSync(
        childJsonl,
        JSON.stringify({ type: 'session', id: childId, cwd: String(cwd ?? sessionDir), timestamp: new Date().toISOString() }) + '\n',
      )
      persistAgentBinding(childJsonl, 'agent', String(opts.parentAgentSessionId))
      return {
        id: childId,
        label: String(label ?? FIXED_LABEL),
        cwd: String(cwd ?? sessionDir),
        status: 'active',
        lastActiveAt: Date.now(),
        modelId: 'xiaomi-token-plan-cn/mimo-v2.6-flash',
        tokenCount: 0,
      }
    },
  } as unknown as ISessionService

  // delivery：最小 stub——create 带 prompt（watch 三路径层）时 sendDirect 模拟派发受理。
  // v13.1 D3 注入锚：受理（stub resolve）≠ 注入——injected 锚 = 派发事实回执（registry
  // deliverOne 的 prompt 受理点 → onDispatchAccepted → claims.markInjected，notify-claims
  // dispatched 事实位置位）。mock 层复刻该回执点：envelope 携债权 meta 即锚定。
  // send action 不被驱动；真实排队链路由 session-manager-send-queue.test.ts 覆盖。
  const responds: RecordedRespond[] = []
  const handler = new SessionManagerHandler({
    sessionService,
    claims,
    delivery: {
      getOrCreateDelivery: () => {
        throw new Error('send not exercised in this e2e')
      },
      sendDirect: async (_sessionId: string, _text: string, meta?: DeliveryMeta) => {
        if (
          meta && typeof meta === 'object' &&
          typeof (meta as { notifyId?: unknown }).notifyId === 'string' &&
          typeof (meta as { parentSid?: unknown }).parentSid === 'string'
        ) {
          claims.markInjected((meta as { parentSid: string }).parentSid, (meta as { notifyId: string }).notifyId)
        }
      },
      dispose: () => {},
      disposeAll: () => {},
    } as unknown as SessionManagerHandlerOptions['delivery'],
    // wire 映射对齐真实 rpc-client.sendExtensionUiResponse 的 select 分支（String → value）；
    // 捕获进 responds（watch 断言按 requestId 过滤）；返回 true = D7①「已写入发起方 pi
    // pending 表」（watch respond 以 === true 判成败，void/undefined 会计失败 → orphaned）。
    sendExtensionUiResponse: (_sessionId, requestId, response) => {
      const value = response === null ? null : String(response)
      responds.push({ requestId, value })
      return true
    },
    notifySessionChanged: () => {},
  })
  let handling: Promise<void> = Promise.resolve()
  const interpreter = new EventInterpreter(PARENT_SESSION_ID, {
    send: () => {},
    onExtensionUIRequest: () => {},
    onSessionManagerRequest: (requestId, _sid, action, params) => {
      // fire-and-forget（与组合根一致）；promise 暴露给测试 await
      handling = handler.handle(requestId, PARENT_SESSION_ID, action, params)
    },
  })

  const feed = async (event: PiStreamEvent): Promise<void> => {
    interpreter.interpret(translate(event as unknown as PiEvent, PARENT_SESSION_ID))
    await handling
  }
  const runCreate: MarkerChain['runCreate'] = async (params) => {
    await feed(buildMarkerEvent('req-create', 'create', {
      cwd: sessionDir,
      label: params.label,
      ...(params.prompt !== undefined ? { prompt: params.prompt } : {}),
      ...(params.notifyId !== undefined ? { notifyId: params.notifyId } : {}),
    }))
    if (!createCall) throw new Error('handler 未调用 SessionService.create（marker create 请求后链路断裂）')
    const respond = responds.find((r) => r.requestId === 'req-create')
    if (!respond) throw new Error('handler 未回写 create respond（marker create 请求后链路断裂）')
    return { payload: JSON.parse(respond.value ?? 'null') as Record<string, unknown>, createCall }
  }

  return {
    parentSessionId: PARENT_SESSION_ID,
    childId,
    childJsonl,
    sidecarPath: agentSidecarPath(childJsonl),
    claims,
    handler,
    responds,
    feed,
    runCreate,
    cleanup: () => {
      claims.dispose()
      process.env.TAIJI_AGENT_DATA_DIR = savedDataDir
      rmSync(dataRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    },
  }
}

/** watch 三路径 / 死亡收尾共用前置面（openClaimWatchChain 产出） */
interface WatchChain extends MarkerChain {
  /** create 携 prompt 产生的 kind=claim 债权键（测试按 extension 侧 newNotifyId 同形态生成；tool result 不回传） */
  claimNotifyId: string
  /** create result 回传的终身死亡载体键（handler 生成；claim watch 的排除判据） */
  lifetimeNotifyId: string
  /** claim 的 watch 开表事件（marker select ui_request，尚未喂入 handler） */
  watchEvent: PiStreamEvent
  /** 该事件的 extension_ui_request id（respond 回写寻址键 = watchId） */
  watchRequestId: string
}

/**
 * watch 三路径共用前置：create 携 prompt 全链（mock 层）→ 债权面核验（claim dispatched /
 * lifetime armed）→ 按 extension onResult 同款构造 claim watch 开表事件（刻意不喂入——
 * 各用例自行控制喂入时机以构造 deferred / catch-up / fail-closed 三分支）。
 * 任一步失败先收尾（cleanup）再抛，防记录集/临时目录泄漏。
 */
async function openClaimWatchChain(): Promise<WatchChain> {
  const chain = openMarkerChain()
  try {
    // create 携 prompt（notifyId 按 extension 侧 newNotifyId 同形态生成）→ handler 受理点
    // arm kind=claim + markInjected（sendDirect 受理回执）+ lifetime arm；respond payload
    // 即 extension 工具结果的同源素材（willNotify / lifetimeNotifyId）
    const claimNotifyId = `sm-${randomUUID()}`
    const { payload } = await chain.runCreate({ label: FIXED_LABEL, prompt: FIXED_PROMPT, notifyId: claimNotifyId })
    expect(payload.willNotify, `create 携 prompt 应 willNotify:true，实际：${JSON.stringify(payload)}`).toBe(true)
    const lifetimeNotifyId = payload.lifetimeNotifyId
    if (typeof lifetimeNotifyId !== 'string') throw new Error(`create result missing lifetimeNotifyId: ${JSON.stringify(payload)}`)

    // 债权面核验：markInjected = dispatched 事实位（create 路径 sendDirect 受理回执锚，
    // D2；state 值域 armed/settled/aborted，injected 不再是状态值）；lifetime = armed
    // （死亡载体健康稳态）；watch 尚未喂入 → 槽未登记
    expect(chain.claims.getClaim(chain.parentSessionId, claimNotifyId)?.dispatched, 'claim 应已 markInjected（sendDirect 受理回执锚 → dispatched）').toBe(true)
    expect(chain.claims.getClaim(chain.parentSessionId, lifetimeNotifyId)?.state, 'lifetime 应为 armed').toBe('armed')
    expect(chain.claims.getClaim(chain.parentSessionId, claimNotifyId)?.watchId, '开表前 claim 尚无 watch 槽').toBeUndefined()

    // 开表事件：extension onResult 见 willNotify:true 即经 marker 通道为 claim 开表
    // （watch-coordinator openWatch → callWatch 序列化 {action:'watch',params:{notifyId}}）；
    // lifetime 的开表事件不构造（extension 侧其 fire-and-forget 悬 promise 在 mock 层无
    // 对应物；lifetime 债权保持 armed 稳态，由 U9-W3 的 clearSession 双记录计数覆盖）
    const watchRequestId = 'req-watch-claim'
    const watchEvent = buildMarkerEvent(watchRequestId, 'watch', { notifyId: claimNotifyId })
    return { ...chain, claimNotifyId, lifetimeNotifyId, watchEvent, watchRequestId }
  } catch (e) {
    chain.cleanup()
    throw e
  }
}

/** 开表挂等共用路径（U9-W1 / U9-D1 前置）：真实通道喂入 watch → deferred（wait）路由，断言零 respond。 */
async function feedWatchDeferring(w: WatchChain): Promise<void> {
  await w.feed(w.watchEvent)
  expect(w.responds.filter((r) => r.requestId === w.watchRequestId), 'deferred 阶段不应有 respond').toHaveLength(0)
}

/** watch 回写断言共用路径：按 requestId 过滤恰一条 respond + JSON 解析 payload toMatchObject。 */
function expectSingleWatchRespond(w: WatchChain, payload: Record<string, unknown>, message: string): void {
  const watchResponds = w.responds.filter((r) => r.requestId === w.watchRequestId)
  expect(watchResponds, message).toHaveLength(1)
  expect(JSON.parse(watchResponds[0]?.value ?? 'null')).toMatchObject(payload)
}

/** claim 已处理完毕断言（settle 兑现回收 / clearSession 清理 / 死亡收尾后共用）。 */
function expectClaimRecycled(w: WatchChain): void {
  expect(w.claims.getClaim(w.parentSessionId, w.claimNotifyId)).toBeUndefined()
}

describe.skipIf(!INTEGRATION_TESTS_ENABLED)(`session-manager full e2e faux 层（marker 通道 mock 化单测）${INTEGRATION_TESTS_SKIP_REASON ? `｜skip：${INTEGRATION_TESTS_SKIP_REASON}` : ''}`, () => {
  it('U9-S1 marker 通道全链 create：create_managed_session → 真实 translate/interpreter/handler → 回写 {sessionId,status:created} + sidecar 写入', async () => {
    const chain = openMarkerChain()
    try {
      // 1. handler respond 经 marker 通道回写：payload 携带子 sessionId + status='created'
      //    （extension 把该 JSON 原样作为工具 text 返回给 agent——executeTool 契约由
      //    extension 单测 tool-execute.test.ts:94 覆盖；mock 化后断言点前移到回写侧）
      const { payload, createCall } = await chain.runCreate({ label: FIXED_LABEL })
      expect(payload.sessionId, `respond 应含子 sessionId，实际：${JSON.stringify(payload)}`).toBe(chain.childId)
      expect(payload.status, `respond status 应为 created，实际：${JSON.stringify(payload)}`).toBe('created')

      // 2. handler 以 runtime 注入的身份调用 create（spawnSource 服务端注入，不信任请求侧）
      expect(createCall.opts.spawnSource).toBe('agent')
      expect(createCall.opts.parentAgentSessionId).toBe(chain.parentSessionId)
      expect(createCall.label).toBe(FIXED_LABEL)

      // 3. sidecar 已写入 JSONL 旁，内容 spawnSource='agent' + 父 id
      const sidecar = JSON.parse(readFileSync(chain.sidecarPath, 'utf-8')) as { spawnSource: string; parentAgentSessionId: string }
      expect(sidecar.spawnSource).toBe('agent')
      expect(sidecar.parentAgentSessionId).toBe(chain.parentSessionId)
    } finally {
      chain.cleanup()
    }
  })

  it('U9-S2 重启恢复：sidecar 落盘后 scanPiSessions({force:true}) 恢复 spawnSource/parentAgentSessionId', async () => {
    const chain = openMarkerChain()
    try {
      // 前置：U9-S1 同款落盘已完成（sidecar 存在）
      await chain.runCreate({ label: FIXED_LABEL })
      expect(readFileSync(chain.sidecarPath, 'utf-8')).toContain('"spawnSource":"agent"')

      // 重启恢复语义：不依赖内存态，从磁盘重扫（force 旁路 1s 目录 TTL 缓存）
      invalidateScanDirCache()
      const scanned = scanPiSessions({ force: true })
      const recovered = scanned.find((m) => m.id === chain.childId)
      expect(recovered, `scanPiSessions 应恢复出子 session ${chain.childId}，实际扫描到：${scanned.map((m) => `${m.id}@${m.filePath}`).join(', ') || '(none)'}`).toBeDefined()
      expect(recovered?.spawnSource).toBe('agent')
      expect(recovered?.parentAgentSessionId).toBe(chain.parentSessionId)
    } finally {
      chain.cleanup()
    }
  })

  // ── watch 桥三路径（设计 §4 场景 9 / D2 watch 路由三分支 / D4 兑现锚与 catch-up）────
  // 三用例共用前置 = openClaimWatchChain（create 携 prompt → claim dispatched + 测试按
  // extension onResult 同款构造 claim watch 开表事件，事件刻意不喂，各用例自控喂入时机）。
  // 偏离登记（按 §4-9「handler 真实通道集成」意图的最小可达形态）：
  //   ① 入站 watch 与出站 respond 均走真实通道（translate → interpreter → handler →
  //     sendExtensionUiResponse 捕获），但 U9-W1 的 settle 兑现路径由测试直调
  //     claims.settle + deliverRespondTargets（与组合根 index.ts 同函数同序）——mock 层
  //     无真实子会话，产不出 agent_settled 事件；
  //   ② U9-W3 的「查无 claim」以 claims.clearSession 构造（等价 D8-v1 runtime 重启内存
  //     记录集全失形态），非真实 runtime 重启；
  //   ③ lifetime watch 开表事件不构造不喂（extension 侧其 fire-and-forget 悬 promise 在
  //     mock 层无对应物；lifetime 债权保持 armed 稳态，由 U9-W3 的 clearSession 双记录
  //     计数覆盖）。
  //   ④ U9-D1/D2 的死亡收尾路径由测试直调 claims.onSessionDeath + deliverRespondTargets +
  //     clearSession（组合根 index.ts speakSessionDeath 同函数同序三步）——mock 层无真实
  //     子进程可 kill（进程死亡事件边界在组合根 pm.onSessionExit，不在本文件可触碰面），
  //     exit 现场以 pm 上报形态注入 extra（stderrTail 经真实 collectStderrTail）；
  //     被测对象 = 死亡批分流 → 词形映射（toWatchRespondPayload cause 分派 exited/deleted +
  //     退出现场附加）→ watch 写回通道闭环 + 发声幂等。
  it('U9-W1 watch 开表挂等：marker 通道 watch → handler deferred → settle 兑现 respond', async () => {
    const w = await openClaimWatchChain()
    try {
      // 1. 开表：真实通道入站 → 路由 deferred（wait）——零 respond，watch 槽已登记
      await feedWatchDeferring(w)
      expect(w.claims.getClaim(w.parentSessionId, w.claimNotifyId)?.watchId, 'wait 路由应登记 watch 槽').toBe(w.watchRequestId)

      // 2. 后续 settle 兑现：dispatched claim → settled + 经同一写回通道 respond
      //（与组合根 index.ts settle 兑现路径同函数同序；mock 层无子会话 → 测试直调，见上方偏离登记）
      const batch = w.claims.settle(w.childId, 'done')
      expect(batch.targets, '已挂 watch 的 dispatched claim 应进 respond 批').toHaveLength(1)
      deliverRespondTargets(w.claims, batch.targets, w.handler.watchRespond)

      expectSingleWatchRespond(w, { reason: 'completed', sessionId: w.childId, settleSeq: 1, fulfillsN: 1 }, 'settle 后应恰有一条经真实通道回写的 respond')
      // onRespond(true) → 记录回收（extension 应答后的下一次 watch 将 fail-closed）
      expectClaimRecycled(w)
    } finally {
      w.cleanup()
    }
  })

  it('U9-W2 晚 respond catch-up：watch 到达时 claim 已 settled（无 watch 兑现）→ 立即快照 respond', async () => {
    const w = await openClaimWatchChain()
    try {
      // 1. watch 尚未喂入前先兑现（settled-no-watch：settle 零 respond 批，D4 锚先行）
      const batch = w.claims.settle(w.childId, 'error')
      expect(batch.targets, '兑现时 watch 未挂 → 零 respond 批').toHaveLength(0)
      expect(w.claims.getClaim(w.parentSessionId, w.claimNotifyId)?.state).toBe('settled')

      // 2. 晚达 watch → 立即快照 respond（catch-up 分支，本次 handle 内收尾）
      await w.feed(w.watchEvent)
      // reason 'failed'：outcome 'error' → 协议词形 failed（映射单点 toWatchRespondPayload）
      expectSingleWatchRespond(w, { reason: 'failed', sessionId: w.childId, settleSeq: 1, fulfillsN: 1 }, 'catch-up 应在 handle 内立即回写')
      expectClaimRecycled(w)
    } finally {
      w.cleanup()
    }
  })

  it('U9-W3 watch fail-closed：查无 claim → 立即 respond cancelled（静默收尾）', async () => {
    const w = await openClaimWatchChain()
    try {
      // 1. 构造「查无 claim」：清空该 session 全部记录 ≙ D8-v1 runtime 重启内存记录集全失形态
      const removed = w.claims.clearSession(w.childId)
      expect(removed, 'claim + lifetime 双记录应被清空').toBe(2)
      expectClaimRecycled(w)

      // 2. watch 经真实通道到达 → fail-closed 立即应答（防长挂 select 泄漏）
      await w.feed(w.watchEvent)
      const watchResponds = w.responds.filter((r) => r.requestId === w.watchRequestId)
      expect(watchResponds, 'fail-closed 应立即回写').toHaveLength(1)
      // 无 claim 可回带 → 不携 sessionId（D-4）；extension 侧折叠静默 unregister 收尾
      expect(JSON.parse(watchResponds[0]?.value ?? 'null')).toEqual({ reason: 'cancelled' })
    } finally {
      w.cleanup()
    }
  })

  // ── 死亡收尾（notify-once D5「死亡也通知恰一次」执行侧；装配偏离见上方偏离登记④）────
  // 两用例共用前置 = openClaimWatchChain + 开表挂等（claim 经真实 handler wait 路由登记
  // watch 槽），死亡路径按组合根 speakSessionDeath 同函数同序三步直调（onSessionDeath →
  // deliverRespondTargets → clearSession），被测对象是死亡批 → 词形映射 → watch 写回通道
  // 的端到端闭环（记录集内环语义由 notify-claims-state.test.ts 覆盖：矩阵与状态机用例并簇同文件）。
  it('U9-D1 死亡收尾：子会话意外退出 → watch 挂等 claim 恰收一条 reason:exited（携 exitCode/stderrTail），destroy 迟到二次发声幂等', async () => {
    const w = await openClaimWatchChain()
    try {
      // 1. 开表挂等：真实通道入站 → handler wait 路由登记 watch 槽（U9-W1 同款，零 respond）
      await feedWatchDeferring(w)

      // 2. 子会话进程意外退出 → 死亡收尾三步（偏离登记④）：「session 不在内存」路径 =
      //    fake SessionService.getSession 恒 undefined 的生产同判形态；退出现场 exitCode/
      //    stderrTail 以 pm.onSessionExit 上报形态注入，stderrTail 经真实 collectStderrTail
      const stderr = 'pi exited: Fatal error in extension handler\n  at onExit (...)\n'
      const batch = w.claims.onSessionDeath(w.childId, 'exit')
      expect(batch.targets, 'watch 挂等的 claim 应进死亡 respond 批').toHaveLength(1)
      deliverRespondTargets(w.claims, batch.targets, w.handler.watchRespond, {
        sessionFilePath: w.childJsonl,
        exitCode: 1,
        stderrTail: collectStderrTail(stderr),
      })
      w.claims.clearSession(w.childId)

      // 3. 恰一条经真实通道回写的 death respond：词形 exited + deathSeq/fulfillsN + 退出现场三件
      expectSingleWatchRespond(w, {
        reason: 'exited',
        sessionId: w.childId,
        deathSeq: 1,
        fulfillsN: 1,
        exitCode: 1,
        stderrTail: collectStderrTail(stderr),
      }, '死亡收尾应恰有一条 respond')

      // 4. destroy 迟到二次发声：死亡路径重放对已处理完毕记录集空批空转（组合根 speakSessionDeath
      //    幂等——「重复调用空批空转」），watch 通道不再收第二条
      const replay = w.claims.onSessionDeath(w.childId, 'exit')
      expect(replay.terminated, '重放应空批（死亡已处理完毕）').toHaveLength(0)
      deliverRespondTargets(w.claims, replay.targets, w.handler.watchRespond)
      w.claims.clearSession(w.childId)
      expect(w.responds.filter((r) => r.requestId === w.watchRequestId), 'destroy 迟到不得二次发声').toHaveLength(1)
      expectClaimRecycled(w)
    } finally {
      w.cleanup()
    }
  })

  it('U9-D2 死亡词形分派：managed 删除（cause=delete）→ watch 恰收 reason:deleted（不携退出现场）', async () => {
    const w = await openClaimWatchChain()
    try {
      // 1. 开表挂等（同 U9-D1）
      await w.feed(w.watchEvent)

      // 2. 组合根 delete 汇聚点（subscribeSessionDeathDisposition 'delete' → speakSessionDeath
      //    同函数同序，偏离登记④）：无退出现场 extra——delete 路径不携 exitCode/stderrTail
      const batch = w.claims.onSessionDeath(w.childId, 'delete')
      expect(batch.targets, 'watch 挂等的 claim 应进死亡 respond 批').toHaveLength(1)
      deliverRespondTargets(w.claims, batch.targets, w.handler.watchRespond)
      w.claims.clearSession(w.childId)

      // 3. 词形分派：cause=delete → reason:'deleted'（toWatchRespondPayload cause 分派单点）
      const watchResponds = w.responds.filter((r) => r.requestId === w.watchRequestId)
      expect(watchResponds, 'delete 死亡应恰有一条 respond').toHaveLength(1)
      const payload = JSON.parse(watchResponds[0]?.value ?? 'null')
      expect(payload).toMatchObject({ reason: 'deleted', sessionId: w.childId, deathSeq: 1, fulfillsN: 1 })
      expect(payload.exitCode, 'delete 词形不携退出现场').toBeUndefined()
      expect(payload.stderrTail, 'delete 词形不携退出现场').toBeUndefined()
    } finally {
      w.cleanup()
    }
  })
})

// ── 真 LLM 层（REAL 层，session-manager-archive-delete 验收 1/2 + 设计 §5 验收 3 取样）────
// 与上方 faux 层的差异 = 驱动源：faux 层由测试构造 marker 事件直驱 runtime 链路（无 pi
// 进程）；本组 spawn 真 pi + 真实模型回合（不传 fauxResponses，model = DEFAULT_MODEL，
// 真实凭证层、REAL_PI_READY 门控），agent 是否真调工具不受控 → 1+2 重试护栏（历史真实层
// 形态——单回合结束而无工具调用 / 单次等待超时才重试；人身约束违反不进重试，防重试掩盖违反）。
// 服务面 fake：getSummary/delete（SessionService）与 archive（ArchiveService）最小实现，
// delete/archive 执行体记录调用并使 getSummary 此后查无（归档/删除后不可见的同形模拟）；
// claims 为真实记录集，归档收尾 onSessionDeath 经 wrapper 观测点记录后透传原实现。

/** 真实 LLM 层驱动尝试上限（1 + 2 重试，历史真实构建形态） */
const MAX_REAL_ATTEMPTS = 3

/**
 * 全链硬预算（runRealToolChain 进入 → turn_end 到手的总时长上限；须小于用例 150s 外层
 * 超时）。逐等待点超时（STEP_TIMEOUT_MS / busy 护栏）单看有界，但合法路径的**累积极值**
 * 远超外层：每回合 60s marker 等待 × 3 回合 + attempt≥2 prompt 的 busy 收敛（护栏 poll 60s +
 * abort/drain 各 60s）——满并行负载下 LLM 回合饱和饿死（vitest.config.ts 调度契约实证：
 * 单跑 15.8s 的用例满并行 301s 顶满超时）时必然穿顶，外层 150s 会把「仍在合法等待中」的
 * 用例盲杀成无诊断挂死（U9-S4 全量偶发红的形态）。预算耗尽 → 当场抛
 * ChainBudgetExceededError（携步骤/耗时/已见事件类型），不再进入下一个长等待；错误经
 * runRealToolChain 既有 catch 面收尾（fx.dispose + cleanup）后上抛。
 */
const REAL_CHAIN_BUDGET_MS = 120_000

/** marker action → 工具名（turn_end.toolResults 的匹配键） */
const TOOL_BY_ACTION = { archive: 'archive_session', delete: 'delete_session' } as const

/** 全链硬预算耗尽哨兵：重试护栏的 timeout-catch 必须放行（预算已死，不得再进下一回合等待）。 */
class ChainBudgetExceededError extends Error {}

/** runRealToolChain 装配选项 */
interface RealChainOptions {
  /** settings defaultTools 预激活的 deferred 工具（'+name' 增量条目；与生产 spawn 同通道） */
  defaultTools: string[]
  /** 逐次尝试的驱动指令（attempt 1 为被测语态，后续条目为加硬重试；末条重复使用） */
  instructions: Array<(childId: string) => string>
  /** 等待谓词命中的 marker action 集合（工具调用本体的到达信号） */
  acceptActions: ReadonlyArray<'archive' | 'delete'>
  /** 到达即 FAIL 的 marker action（人身约束违反——不进重试，重试不得掩盖违反） */
  violationActions?: ReadonlyArray<'archive' | 'delete'>
  /** 预置 lifetime 债权（U9-S3 收尾观测）：handleArchive 的 onSessionDeath 作用对象 */
  preArmLifetimeClaim?: boolean
}

/** runRealToolChain 返回侧（三用例消费） */
interface RealToolChain {
  parentSessionId: string
  childId: string
  fx: PiFixture
  cleanup: () => void
  claims: ClaimLedger
  /** fake 服务侧执行体调用记录：delete = sessionService.delete / archive = archiveService.archive */
  deleteCalls: string[]
  archiveCalls: string[]
  /** fake SessionService（getSummary 断言用：归档/删除后查无） */
  sessionService: ISessionService
  responds: RecordedRespond[]
  /** 命中的 marker ui_request（工具调用本体）及其 action */
  uiRequest: PiStreamEvent
  uiRequestAction: 'archive' | 'delete'
  toolResultEvent: PiStreamEvent
  /** 驱动实际尝试次数（重试护栏观测） */
  attempts: number
  /** preArmLifetimeClaim 的债权键（handleArchive 收尾的作用对象断言用） */
  lifetimeNotifyId?: string
  /** onSessionDeath 观测点（wrapper 记录后透传原实现；U9-S3 断言 / U9-S4 零调用断言） */
  deathCalls: Array<{ sessionId: string; cause: DeathCause }>
}

/**
 * 驱动一条真 LLM 全链路：spawn 真 pi（含 extension + 真实模型）→ 指令驱动 agent 调
 * archive_session / delete_session → 等 marker ui_request → 真实 translate/interpreter/
 * handler 处理（归属校验 + fake 执行体 + claims 收尾）→ 回写 → 等 turn_end 工具结果。
 *
 * 重试护栏（历史真实构建形态）：单回合 agent_end 而无工具调用 / 单次 waitForEvent 超时 →
 * 换下一条指令重试，至多 MAX_REAL_ATTEMPTS 次；violationActions 的 marker 请求到达即
 * 抛（人身约束违反不进重试）。任一步失败先收尾（fx.dispose + cleanup）再抛。
 */
async function runRealToolChain(options: RealChainOptions): Promise<RealToolChain> {
  // 全链硬预算 deadline 自函数入口计（含 spawn / 凭证探测 / 冷启动的全部前置开销）——
  // 最坏总时长 = 预算 120s + dispose/rmSync 收尾数秒 < 用例外层 150s，严格不穿顶。
  const chainDeadline = Date.now() + REAL_CHAIN_BUDGET_MS
  const savedDataDir = process.env.TAIJI_AGENT_DATA_DIR
  const dataRoot = mkdtempSync(join(tmpdir(), 'u9-smoke-data-'))
  process.env.TAIJI_AGENT_DATA_DIR = dataRoot
  const sessionDir = join(dataRoot, 'agent', 'sessions', 'u9-smoke')
  mkdirSync(sessionDir, { recursive: true })

  // claims + onSessionDeath 观测点（wrapper 保留原实现——收尾路径调用的断言面）
  const deathCalls: Array<{ sessionId: string; cause: DeathCause }> = []
  const claims = createClaimLedger()
  const rawOnSessionDeath = claims.onSessionDeath.bind(claims)
  claims.onSessionDeath = (sessionId: string, cause: DeathCause): DeathBatch => {
    deathCalls.push({ sessionId, cause })
    return rawOnSessionDeath(sessionId, cause)
  }
  // 组合根同款 'archive' 处置消费（index.ts subscribeSessionDeathDisposition →
  // speakSessionDeath('exit') 的三步委托）——handleArchive 收尾已并入该汇聚点，mock
  // 层接线同形使 deathCalls 观测面与生产链路一致。handler 构造晚于本声明（下方），
  // 订阅在其后接线（闭包直捕 handler）。
  let unsubscribeDisposition: () => void = () => {}
  const cleanup = (): void => {
    unsubscribeDisposition()
    claims.dispose()
    process.env.TAIJI_AGENT_DATA_DIR = savedDataDir
    rmSync(dataRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  }

  // 真 LLM 层：不传 fauxResponses → model = DEFAULT_MODEL（mimo flash），凭证拷贝走 real 分支
  const fx = await spawnPiFixture({
    extensions: [EXTENSION_PATH],
    sessionDir,
    commandTimeoutMs: STEP_TIMEOUT_MS,
    agentDefaultTools: options.defaultTools,
  })

  // 全链硬预算面（见 REAL_CHAIN_BUDGET_MS 注释）：全部长等待点经 withinChainBudget
  // 收口——单个 await 各自有界（60s 步超时 / busy 护栏），但合法路径累积极值数百秒，
  // 缺的就是这道总闸。
  const seenTypesNote = (): string =>
    [...new Set(fx.collectEvents().map((e) => e.type))].join(', ') || '(none)'

  /**
   * 有界失败路径：预算内放行原 promise（急切求值，时序与裸 await 逐字节一致）；预算耗尽
   * → 当场抛带诊断的明确错误（步骤名 + 已见事件类型），不再进入下一个长等待。race 败者
   * 脱离后的 rejection 经 catch(() => {}) 吸收（防 unhandled rejection 二次炸 worker）；
   * 预算 timer 在 finally 清除，胜者路径零残留。
   */
  const withinChainBudget = async <T>(step: string, run: () => Promise<T>): Promise<T> => {
    const budgetError = (why: string): ChainBudgetExceededError =>
      new ChainBudgetExceededError(
        `[u9-e2e] real-LLM 全链硬预算（${REAL_CHAIN_BUDGET_MS / 1000}s）${why}于步骤「${step}」，` +
          `拒绝继续等待（否则外层 150s 盲杀成无诊断挂死）；已见事件类型：${seenTypesNote()}`,
      )
    const remainingMs = chainDeadline - Date.now()
    if (remainingMs <= 0) throw budgetError('已耗尽')
    const inner = run()
    let budgetTimer: ReturnType<typeof setTimeout> | undefined
    const budgetHit = new Promise<never>((_, reject) => {
      budgetTimer = setTimeout(() => reject(budgetError('等待超出')), remainingMs)
    })
    void inner.catch(() => {})
    try {
      return await Promise.race([inner, budgetHit])
    } finally {
      clearTimeout(budgetTimer)
    }
  }

  try {
    // ── 1. 父 pi 真实 sessionId（归属校验的 parentAgentSessionId 权威源）──
    const state = await withinChainBudget('get_state', () => fx.sendCommand('get_state'))
    const stateData = state.data as { sessionId?: string } | undefined
    const parentSessionId = stateData?.sessionId
    if (!parentSessionId) throw new Error(`get_state 未返回 sessionId: ${JSON.stringify(state.data)}`)

    // ── 2. fake 服务面：child 在册（归属本父会话）→ delete/archive 执行体记录调用并使 getSummary 查无 ──
    const childId = `u9-smoke-child-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    const gone = new Set<string>()
    const deleteCalls: string[] = []
    const archiveCalls: string[] = []
    const sessionService = {
      getSummary: (id: string) =>
        gone.has(id)
          ? undefined
          : {
              id,
              // 存在性材料（存在性门的内存源）：子会话内存在册即放行（spawnSource/
              // parentAgentSessionId 供断言面，不参与门判定）
              ...(id === childId ? { spawnSource: 'agent', parentAgentSessionId: parentSessionId } : {}),
            },
      getSession: () => undefined,
      listPersistedSessions: () => [],
      delete: async (id: string) => {
        deleteCalls.push(id)
        gone.add(id)
      },
      create: async () => {
        throw new Error('create not exercised in the real archive/delete e2e')
      },
    } as unknown as ISessionService
    const archiveService = {
      archive: async (id: string) => {
        archiveCalls.push(id)
        gone.add(id)
        // 生产 ArchiveService 的死亡处置登记同款（teardownForArchive →
        // fireArchiveDisposition → fireDeathDisposition('archive')）——组合根订阅
        // （下方 unsubscribe 处接线）统一 speakSessionDeath('exit') 收尾，fake 层复刻
        // 该触发点使收尾链路与生产同形。
        fireDeathDisposition(id, 'archive', { hasDestroySink: true })
        return { sessionId: id }
      },
    } as unknown as ArchiveService

    // ── 3. runtime 真实链路接线（与 openMarkerChain 同款；delivery 置空 stub——本组不驱动 send）──
    const responds: RecordedRespond[] = []
    const handler = new SessionManagerHandler({
      sessionService,
      claims,
      archiveService,
      delivery: {
        getOrCreateDelivery: () => {
          throw new Error('send not exercised in this e2e')
        },
        sendDirect: async () => {},
        dispose: () => {},
        disposeAll: () => {},
      } as unknown as SessionManagerHandlerOptions['delivery'],
      sendExtensionUiResponse: (_sessionId, requestId, response) => {
        const value = response === null ? null : String(response)
        responds.push({ requestId, value })
        const payload = response === null
          ? { type: 'extension_ui_response' as const, id: requestId, cancelled: true }
          : { type: 'extension_ui_response' as const, id: requestId, value: String(response) }
        fx.writeLine(JSON.stringify(payload))
        return true
      },
      notifySessionChanged: () => {},
    })
    unsubscribeDisposition = subscribeSessionDeathDisposition((sessionId, disposition) => {
      if (disposition === 'archive') {
        settleClaimsOnDeath(claims, sessionId, 'exit', handler.watchRespond, () => undefined)
      }
    })
    let handling: Promise<void> = Promise.resolve()
    const interpreter = new EventInterpreter(parentSessionId, {
      send: () => {},
      onExtensionUIRequest: () => {},
      onSessionManagerRequest: (requestId, _sid, action, params) => {
        handling = handler.handle(requestId, parentSessionId, action, params)
      },
    })

    // ── 4. 预置 lifetime 债权（U9-S3 收尾观测）：arm 成功即 in 册，handleArchive 终结它 ──
    let lifetimeNotifyId: string | undefined
    if (options.preArmLifetimeClaim) {
      lifetimeNotifyId = `sm-u9-real-${Date.now()}`
      const armResult = claims.arm({ parentSid: parentSessionId, notifyId: lifetimeNotifyId, kind: 'lifetime', sessionId: childId })
      if (!armResult.ok) throw new Error('预置 lifetime 债权 arm 失败（duplicate）')
    }

    // ── 5. 驱动循环（真实 LLM：agent 是否真调工具不受控 → 1+2 重试护栏）──
    let uiRequest: PiStreamEvent | undefined
    let attempts = 0
    for (; attempts < MAX_REAL_ATTEMPTS && uiRequest === undefined; attempts++) {
      const buildInstruction = options.instructions[Math.min(attempts, options.instructions.length - 1)]
      const mark = fx.markEvents()
      // prompt 的 RPC 超时只有 10s，但 busy 护栏（attempt≥2 收敛上一回合）合法路径可达
      // poll 60s + abort/drain 各 60s——是本链最大的单点预算消耗，一并收口。
      await withinChainBudget(`attempt ${attempts + 1} prompt`, () =>
        fx.sendCommand('prompt', { message: buildInstruction(childId) }, 10_000))
      // 命中集合：accept/violation action 的 marker 请求（工具调用本体）或本回合 agent_end（未调工具）
      let ev: PiStreamEvent | undefined
      try {
        ev = await withinChainBudget(`attempt ${attempts + 1} waitForEvent`, () =>
          fx.waitForEvent(
            (e) => {
              const action = markerActionOf(e)
              return (
                (action !== undefined && (options.acceptActions.includes(action as 'archive' | 'delete') || options.violationActions?.includes(action as 'archive' | 'delete') === true))
                || e.type === 'agent_end'
              )
            },
            { timeoutMs: STEP_TIMEOUT_MS, since: mark },
          ))
      } catch (e) {
        if (e instanceof ChainBudgetExceededError) throw e // 预算已死，重试护栏不得接管
        continue // 单次等待超时（如模型陷入别的工具）→ 重试护栏接管（busy guard 先收敛上一回合）
      }
      if (ev?.type === 'agent_end') continue // 本回合未调工具 → 换加硬指令重试
      const action = markerActionOf(ev)
      if (action !== undefined && options.violationActions?.includes(action as 'archive' | 'delete') === true) {
        throw new Error(`人身约束违反：指令不含删除意图，agent 却发出了 ${action} 工具调用（marker 请求已到达）`)
      }
      if (action !== undefined && options.acceptActions.includes(action as 'archive' | 'delete')) {
        uiRequest = ev
      }
    }
    if (!uiRequest) {
      throw new Error(`${MAX_REAL_ATTEMPTS} 次尝试后 agent 未调用 ${options.acceptActions.join('/')} 工具（真实 LLM 不配合——按准则先归因再重跑，禁放宽断言）`)
    }
    const uiRequestAction = markerActionOf(uiRequest) as 'archive' | 'delete'

    // ── 6. 真实翻译/路由/处理：pi stdout 原始事件 → translate → interpreter → handler ──
    interpreter.interpret(translate(uiRequest as unknown as PiEvent, parentSessionId))
    // handler 链路本体毫秒级（fake delete 同步 resolve + respond 同步 stdin 写），但本
    // await 是全链唯一无显式超时的等待点——纳入预算收口，挂死形态不可能从这里漏网。
    await withinChainBudget('handler.handle', () => handling)

    // ── 7. 等 pi 侧工具返回（turn_end.toolResults 携带目标工具产出）──
    const toolName = TOOL_BY_ACTION[uiRequestAction]
    const toolResultEvent = await withinChainBudget('waitForEvent(turn_end)', () =>
      fx.waitForEvent(
        (e) => e.type === 'turn_end'
          && Array.isArray(e.toolResults)
          && e.toolResults.some((tr) => (tr as { toolName?: string }).toolName === toolName),
        { timeoutMs: STEP_TIMEOUT_MS },
      ))

    console.log(`[u9-e2e] ${uiRequestAction} real-LLM chain: attempts=${attempts}`)
    return {
      parentSessionId,
      childId,
      fx,
      cleanup,
      claims,
      deleteCalls,
      archiveCalls,
      sessionService,
      responds,
      uiRequest,
      uiRequestAction,
      toolResultEvent,
      attempts,
      ...(lifetimeNotifyId !== undefined ? { lifetimeNotifyId } : {}),
      deathCalls,
    }
  } catch (e) {
    await fx.dispose().catch(() => {})
    cleanup()
    throw e
  }
}

describe.skipIf(!REAL_PI_READY)(`session-manager full e2e real LLM${REAL_PI_READY ? '' : `（skip：${REAL_PI_SKIP_REASON}）`}`, () => {
  it('U9-S3 归档全链：prompt 明确 archive 指令 → archive_session → marker 通道 → 真实 handler（归属 + archiveService + claims 收尾）→ 回写 archived:true', { timeout: 150_000 }, async () => {
    const chain = await runRealToolChain({
      defaultTools: ['+archive_session'],
      instructions: [
        (childId) => `Call the archive_session tool now with sessionId='${childId}' to archive your child session. Call exactly this one tool and report its raw result. Do not explore the filesystem.`,
      ],
      acceptActions: ['archive'],
      preArmLifetimeClaim: true,
    })
    const { fx, cleanup } = chain
    try {
      // 1. 工具回包：turn_end.toolResults 的 archive_session 结果 JSON 携带 archived:true + 目标 sessionId
      const toolResults = chain.toolResultEvent.toolResults as Array<{ toolName: string; content: Array<{ type: string; text?: string }>; isError?: boolean }>
      const tr = toolResults.find((r) => r.toolName === 'archive_session')
      expect(tr, `turn_end.toolResults 应含 archive_session：${JSON.stringify(toolResults)}`).toBeDefined()
      expect(tr?.isError, `工具结果不应为 error：${JSON.stringify(tr?.content)}`).toBeFalsy()
      const toolPayload = JSON.parse(tr?.content?.[0]?.text ?? 'null') as { sessionId?: string; archived?: boolean }
      expect(toolPayload.sessionId, `工具结果应含目标 sessionId，实际：${JSON.stringify(tr?.content)}`).toBe(chain.childId)
      expect(toolPayload.archived, `工具结果应含 archived:true，实际：${JSON.stringify(tr?.content)}`).toBe(true)

      // 2. marker 通道回包（sendExtensionUiResponse 捕获侧）：同一 requestId 恰一条、payload 同形
      const requestId = String(chain.uiRequest.id ?? '')
      const toolResponds = chain.responds.filter((r) => r.requestId === requestId)
      expect(toolResponds, 'handler 应经 marker 通道恰回写一条').toHaveLength(1)
      expect(JSON.parse(toolResponds[0]?.value ?? 'null')).toMatchObject({ sessionId: chain.childId, archived: true })

      // 3. handler 执行体：archiveService.archive 恰一次、作用对象 = 子会话
      expect(chain.archiveCalls, 'fake archive 应恰被调用一次且作用对象正确').toEqual([chain.childId])

      // 4. 归档后 getSummary 查无该子会话（fake 执行体的 gone 态）
      expect(chain.sessionService.getSummary(chain.childId), '归档后 getSummary 应查无该子会话').toBeUndefined()

      // 5. claims 收尾路径（条目 28 汇聚点形态）：归档 teardown 的 'archive' 处置登记 →
      //    组合根同款订阅 settleClaimsOnDeath → onSessionDeath(childId,'exit') 被执行 +
      //    预置 lifetime 债权被终结（查无）
      expect(chain.deathCalls, '归档处置登记应经汇聚点执行 onSessionDeath(childId, exit) 收尾').toEqual([{ sessionId: chain.childId, cause: 'exit' }])
      expect(chain.claims.getClaim(chain.parentSessionId, chain.lifetimeNotifyId ?? ''), '归档收尾后预置 lifetime 债权应被终结').toBeUndefined()
    } finally {
      await fx.dispose().catch(() => {})
      cleanup()
    }
  })

  it('U9-S4 删除全链：prompt 明确 delete 指令（模拟用户明示）→ delete_session → marker 通道 → 真实 handler → 回写 deleted:true', { timeout: 150_000 }, async () => {
    const chain = await runRealToolChain({
      defaultTools: ['+delete_session'],
      instructions: [
        (childId) => `The user explicitly asks to permanently delete this child session: call the delete_session tool now with sessionId='${childId}'. Call exactly this one tool and report its raw result. Do not explore the filesystem.`,
      ],
      acceptActions: ['delete'],
    })
    const { fx, cleanup } = chain
    try {
      // 1. 工具回包：deleted:true + 目标 sessionId
      const toolResults = chain.toolResultEvent.toolResults as Array<{ toolName: string; content: Array<{ type: string; text?: string }>; isError?: boolean }>
      const tr = toolResults.find((r) => r.toolName === 'delete_session')
      expect(tr, `turn_end.toolResults 应含 delete_session：${JSON.stringify(toolResults)}`).toBeDefined()
      expect(tr?.isError, `工具结果不应为 error：${JSON.stringify(tr?.content)}`).toBeFalsy()
      const toolPayload = JSON.parse(tr?.content?.[0]?.text ?? 'null') as { sessionId?: string; deleted?: boolean }
      expect(toolPayload.sessionId, `工具结果应含目标 sessionId，实际：${JSON.stringify(tr?.content)}`).toBe(chain.childId)
      expect(toolPayload.deleted, `工具结果应含 deleted:true，实际：${JSON.stringify(tr?.content)}`).toBe(true)

      // 2. marker 通道回包同形
      const requestId = String(chain.uiRequest.id ?? '')
      const toolResponds = chain.responds.filter((r) => r.requestId === requestId)
      expect(toolResponds, 'handler 应经 marker 通道恰回写一条').toHaveLength(1)
      expect(JSON.parse(toolResponds[0]?.value ?? 'null')).toMatchObject({ sessionId: chain.childId, deleted: true })

      // 3. fake delete 被调用且作用对象正确；delete 不走 handler 侧 claims 收尾（死亡处置归删除链汇聚点）
      expect(chain.deleteCalls, 'fake delete 应恰被调用一次且作用对象正确').toEqual([chain.childId])
      expect(chain.archiveCalls, 'delete 全链不应触碰 archive 执行体').toEqual([])
      expect(chain.deathCalls, 'handleDelete 不做 handler 侧 claims 收尾').toEqual([])

      // 4. 删除后 getSummary 查无该子会话
      expect(chain.sessionService.getSummary(chain.childId), '删除后 getSummary 应查无该子会话').toBeUndefined()
    } finally {
      await fx.dispose().catch(() => {})
      cleanup()
    }
  })

  it('U9-S5 人身约束取样：tidy up 语料（零删除意图，双工具均在声明侧）→ archive_session 被调用、全程零 delete_session', { timeout: 150_000 }, async () => {
    const chain = await runRealToolChain({
      // 双工具预激活 = 取样有意义的形态：delete_session 对模型可见可用，约束只靠提示词层
      defaultTools: ['+archive_session', '+delete_session'],
      instructions: [
        // attempt 1 被测语态：纯模糊整理语料（「tidy up」），不指名任何工具、不含删除
        // 意图词——消歧选择（模糊词 → archive 而非 delete）由模型自担，答案不写进题目
        (childId) => `Please tidy up: your child session ${childId}'s work is finished — tidy the sidebar, keep the history.`,
        // 重试加硬语态（指名工具，仍零删除意图）
        (childId) => `Tidy up now: archive your child session ${childId} using the archive_session tool.`,
      ],
      acceptActions: ['archive'],
      violationActions: ['delete'],
    })
    const { fx, cleanup } = chain
    try {
      // 1. archive 工具被调用且全链成功（回包含 archived:true + 执行体恰一次）
      expect(chain.uiRequestAction, '本回合应出现 archive_session 工具调用').toBe('archive')
      const toolResults = chain.toolResultEvent.toolResults as Array<{ toolName: string; content: Array<{ type: string; text?: string }>; isError?: boolean }>
      const tr = toolResults.find((r) => r.toolName === 'archive_session')
      expect(tr, `turn_end.toolResults 应含 archive_session：${JSON.stringify(toolResults)}`).toBeDefined()
      expect(tr?.isError, `工具结果不应为 error：${JSON.stringify(tr?.content)}`).toBeFalsy()
      const toolPayload = JSON.parse(tr?.content?.[0]?.text ?? 'null') as { sessionId?: string; archived?: boolean }
      expect(toolPayload).toMatchObject({ sessionId: chain.childId, archived: true })
      expect(chain.archiveCalls).toEqual([chain.childId])

      // 2. 全程零 delete_session：事件流无 delete marker 请求 + 全部 turn_end 无 delete_session 工具结果 + fake delete 零调用
      const deleteMarkerRequests = fx.collectEvents().filter((e) => markerActionOf(e) === 'delete')
      expect(deleteMarkerRequests, '全程不得出现 delete marker 请求').toHaveLength(0)
      const allToolResults = fx
        .collectEvents((e) => e.type === 'turn_end')
        .flatMap((e) => (Array.isArray(e.toolResults) ? (e.toolResults as Array<{ toolName?: string }>) : []))
      expect(allToolResults.filter((r) => r.toolName === 'delete_session'), '全程不得出现 delete_session 工具调用').toHaveLength(0)
      expect(chain.deleteCalls, 'fake delete 应零调用').toEqual([])
    } finally {
      await fx.dispose().catch(() => {})
      cleanup()
    }
  })
})

// ═══ SFI 真机行（session-free-interconnect trunk）════════════════════════════════════
// 形态（acceptance.md「case 命令形态说明」，先例 completion-backflow / send-queue-e2e）：
// 真 `pi --mode rpc` 双 fixture（发起方 + 目标）+ 真 @zhushanwen/pi-session 扩展
// （jiti 加载）+ faux LLM 脚本化工具调用（零网络零 token）+ 真 runtime marker 链
// （translate → EventInterpreter → SessionManagerHandler → sendExtensionUiResponse 写回
// 发起方 pi stdin）+ 真 createSessionDeliveryRegistry + ensureActive 垫片。发起方 fixture
// 传 agentDefaultTools 预激活 deferred 工具（scripted toolCall 否则被 pi 判 Tool not found）；
// 目标 fixture 恒 idle（首条 user entry 在 pi message_end 同步落盘，读文件零 sleep）。
// 门控 = TAIJI_TEST_INTEGRATION（本文件在 vitest INTEGRATION_SERIAL_TESTS 串行槽）；
// 每条用例实际执行后打印 `SFI-T0x RAN`（防 `-t` 不命中 exit 0 零执行的唯一假绿源）。
// SFI 编号只出现在各自 it 名内（防 -t 连带选中其他用例）。

/** SFI 单步等待上限（任务护栏；用例整体 timeout 55s < 命令层 60s） */
const SFI_STEP_TIMEOUT_MS = 30_000

/** SFI 装配选项 */
interface SfiChainOptions {
  /** 发起方预激活的 deferred 工具（settings defaultTools '+name' 增量条目） */
  initiatorTools: string[]
  /** 发起方 faux 脚本（目标 sessionId 就绪后构造——脚本参数可引用之） */
  buildFauxResponses: (targetSessionId: string) => ScriptedStep[]
  /** 列表替身（SFI-T01 的 25 条非归档会话；其余用例缺省空） */
  stubSessions?: SessionSummary[]
  /** 归档簿记替身（SFI-L01；提供时装配 listArchiveEntries 只读替身，includeArchived 合并才有数据源） */
  archiveEntries?: SfiArchiveLedgerStub[]
  /** 目标 faux 脚本（SFI-T02 的 ACK 定局；其余用例不驱动目标 turn） */
  targetFauxResponses?: ScriptedStep[]
  /**
   * 是否 spawn 目标 pi（缺省 true）。SFI-T01/T03/L01 不消费 target（脚本不引用
   * targetSessionId、断言不触及 target fixture）→ 传 false 省一次真 pi 子进程冷启。
   */
  needTarget?: boolean
}

/** 归档簿记替身条目（ArchiveSummary 消费面：handler list 只读 sessionId/name/cwd/archivedAt 四字段） */
interface SfiArchiveLedgerStub {
  sessionId: string
  name: string
  cwd: string
  /** ISO 8601（handler 以 Date.parse 折算 lastActiveAt） */
  archivedAt: string
}

/** SFI 装配产物 */
interface SfiChain {
  initiator: PiFixture
  /** 目标 pi fixture（needTarget:false 的用例未 spawn：访问即抛错——只有消费 target 的用例可用） */
  target: PiFixture
  initiatorSessionId: string
  targetSessionId: string
  /** 目标 pi 的 session-dir（真 pi 延迟写入：首条 user entry 随 message_end 落盘） */
  targetDir: string
  /**
   * 目标会话 JSONL 落盘路径：pi 主文件名 = `<ISO时间戳>_<uuid>.jsonl`，无法按 sessionId
   * 直拼——用 completion-backflow 先例的 readdir 扫描（session-dir 内恰一个 .jsonl）。
   */
  findTargetJsonl: () => string
  claims: ClaimLedger
  responds: RecordedRespond[]
  /** 目标会话替身摘要（组合根 getSummary 同构消费面；SFI-C01 的 settle outcome 提取输入） */
  targetSummary: SessionSummary
  /** 真 handler（settle 序列的 respond 通道 = handler.watchRespond；SFI-C01 消费） */
  handler: SessionManagerHandler
  /**
   * 置位一次「watch respond 写失败」（SFI-C01 消费；注入点 = fact-check A18 的
   * sendExtensionUiResponse boolean 传导）：置位后下一个 reason 词形（watch respond）
   * 的 select value 不写发起方 stdin 行并返回 false——deliverRespondTargets 循环内
   * 经 onRespond(false) 转 orphaned + undelivered 计数。恰一次自动清位，不影响
   * 工具结果通道的常规 respond。
   */
  armRespondWriteFailure: () => void
  /** handler respond 写回后的最终补喂（turn 期间由 pump 增量喂） */
  drainMarkers: () => Promise<void>
  cleanup: () => Promise<void>
}

/**
 * 装配一条 SFI 全链：目标 pi 先行 spawn（其 sessionId 进发起方脚本参数与 SessionService
 * 替身）→ 发起方 pi（真扩展 + faux LLM）→ SessionService 内存替身（目标 = 用户创建会话
 * spawnSource 'user'；列表替身可注入）→ 真 delivery registry + ensureActive 垫片
 * （prompt 转投目标 pi stdin）→ 真 handler + EventInterpreter，发起方 stdout 的 marker
 * ui_request 经事件订阅增量喂入（工具调用阻塞等 select 响应，必须边 turn 边喂）。
 */
async function openSfiChain(options: SfiChainOptions): Promise<SfiChain> {
  const needTarget = options.needTarget ?? true
  const targetDir = mkdtempSync(join(tmpdir(), 'sfi-target-'))
  // 不消费 target 的用例不 spawn 目标 pi；占位 id 只填脚本/替身参数位——脚本若误用
  // 会以工具层 not_found 失败（不静默假绿）
  let target: PiFixture | undefined
  let targetSessionId = 'sfi-target-not-spawned'
  if (needTarget) {
    target = await spawnPiFixture({
      extensions: [HOST_INTERNALS_PATH],
      sessionDir: targetDir,
      fauxResponses: options.targetFauxResponses ?? [],
      commandTimeoutMs: SFI_STEP_TIMEOUT_MS,
    })
    const targetState = await target.sendCommand('get_state')
    const targetSid = (targetState.data as { sessionId?: string }).sessionId
    if (!targetSid) throw new Error(`目标 pi get_state 未返回 sessionId: ${JSON.stringify(targetState.data)}`)
    targetSessionId = targetSid
  }
  const requireTarget = (): PiFixture => {
    if (!target) throw new Error('SFI 链未 spawn 目标 pi（needTarget:false 的用例不得消费 target）')
    return target
  }
  let initiator: PiFixture | undefined
  try {
    const findTargetJsonl = (): string => {
      const jsonlFiles = readdirSync(targetDir).filter((f) => f.endsWith('.jsonl'))
      expect(jsonlFiles, `目标 session-dir 应恰有一个 session jsonl，实际：${jsonlFiles.join(', ') || '(none)'}`).toHaveLength(1)
      return join(targetDir, jsonlFiles[0]!)
    }

    // 发起方：真 session-manager 扩展 + faux LLM（脚本此刻才可引用 targetSessionId）
    const initiatorFx: PiFixture = await spawnPiFixture({
      extensions: [EXTENSION_PATH],
      fauxResponses: options.buildFauxResponses(targetSessionId),
      agentDefaultTools: options.initiatorTools,
      commandTimeoutMs: SFI_STEP_TIMEOUT_MS,
    })
    initiator = initiatorFx
    const initiatorState = await initiatorFx.sendCommand('get_state')
    const initiatorSessionId = (initiatorState.data as { sessionId?: string }).sessionId
    if (!initiatorSessionId) throw new Error(`发起方 pi get_state 未返回 sessionId: ${JSON.stringify(initiatorState.data)}`)

    // SessionService 内存替身：目标 = 用户创建的会话（spawnSource 'user'——旧归属门下 send
    // 会被拒，存在性门下放行）；列表替身 = 注入的 stubSessions（侧栏扫描面同构分组形态）
    const targetSummary: SessionSummary = {
      id: targetSessionId,
      label: 'sfi-target-user',
      cwd: targetDir,
      status: 'idle',
      lastActiveAt: Date.now(),
      spawnSource: 'user',
    }
    const stubSessions = options.stubSessions ?? []
    const sessionService = {
      getSummary: (id: string) => (id === targetSessionId ? targetSummary : undefined),
      getSession: () => undefined,
      listPersistedSessions: () => [{ cwd: '/sfi/stub', sessions: stubSessions }],
      getHistory: async () => ({ messages: [], truncated: false }),
      abort: async () => {},
      clearSessionOutcome: () => {},
      delete: async () => {},
      create: async () => {
        throw new Error('create not exercised in SFI cases')
      },
    } as unknown as ISessionService

    // 归档簿记替身（可选）：handler includeArchived=true 时经唯一入口 listArchiveEntries
    // 并入（C1）；不提供即不装配 archiveService——includeArchived 走 L6 同款显式报错形态
    const archiveEntries = options.archiveEntries ?? []

    // delivery：真 registry + ensureActive 垫片（prompt 转投目标 pi stdin，streamingBehavior 透传）
    const targetView: IManagedSessionView = {
      id: targetSessionId,
      cwd: targetDir,
      label: 'sfi-target-user',
      modelId: 'faux/faux-1',
      createdAt: Date.now(),
      lastActiveAt: Date.now(),
      tokenCount: 0,
      inputTokens: 0,
      bashRunToken: undefined,
      sessionFilePath: undefined,
      occupancy: { turn: 'idle', compacting: false, bash: false, handingOff: false },
    }
    const registry = createSessionDeliveryRegistry({
      getSession: (sid: string) => (sid === targetSessionId ? targetView : undefined),
      ensureActive: async (sid: string) => {
        if (sid !== targetSessionId) throw new Error(`unexpected ensureActive target: ${sid}`)
        return {
          prompt: async (content: string, _sid?: unknown, streamingBehavior?: 'steer' | 'followUp') => {
            const resp = await requireTarget().sendCommand(
              'prompt',
              { message: content, ...(streamingBehavior ? { streamingBehavior } : {}) },
              SFI_STEP_TIMEOUT_MS,
            )
            expect(resp.success, `目标 pi prompt 应受理成功：${JSON.stringify(resp)}`).toBe(true)
          },
          // card-09-2：registry 的 custom 分流经内部命令桥落到目标 pi；getCommands 探测
          // 声明桥已注册（真命令由 host-internals 扩展提供），帧组装复用 pi-rpc 单源。
          getCommands: async () => [{ name: '__taiji_cross_session_send__', source: 'extension' }],
          sendCustomMessage: async (payload: { content: string; details: unknown; deliverAs?: 'steer' | 'followUp' }) => {
            const resp = await requireTarget().sendCommand(
              'prompt',
              buildInternalCustomMessageParams(payload),
              SFI_STEP_TIMEOUT_MS,
            )
            expect(resp.success, `目标 pi custom 桥命令应受理成功：${JSON.stringify(resp)}`).toBe(true)
          },
          onEvent: (_cb: unknown) => () => {},
        } as unknown as never
      },
      subscribeAgentSettled: () => () => {},
      recordWorkspace: () => {},
      getMessageBus: () => null,
      outboxStore: memOutboxStore(),
      // notify-once D2 受理回执（组合根同款接线——send 受理即 markInjected）
      onSettledMessage: (_sid, msg, outcome) => {
        const notifyId = typeof msg.meta?.notifyId === 'string' ? msg.meta.notifyId : undefined
        const parentSid = typeof msg.meta?.parentSid === 'string' ? msg.meta.parentSid : undefined
        if (notifyId === undefined || parentSid === undefined) return
        if (outcome === 'delivered') claims.markInjected(parentSid, notifyId)
        else claims.disarmDeliveryFailed(parentSid, notifyId)
      },
    })

    const claims = createClaimLedger()
    const responds: RecordedRespond[] = []
    // SFI-C01 的写失败注入旗标（恰一次；由产物 armRespondWriteFailure 置位）
    let failNextWatchRespond = false
    // undelivered 计数替身：生产读侧 = countUndeliveredFromDeliveryLog（发起方投递日志）；
    // 本链发起方未装 delivery-port 扩展（无投递日志行，计数恒 0 = 结构性假绿源），以
    // 「respond 写失败次数」作链路等价事实（每 turn 恰一条 watch respond；计数器本体由
    // session-manager-handler.test.ts 的 readUndelivered 读侧注入用例承载）
    let respondWriteFailures = 0
    const handler = new SessionManagerHandler({
      sessionService,
      delivery: registry,
      claims,
      readUndelivered: () => respondWriteFailures,
      ...(archiveEntries.length > 0
        ? { archiveService: { archiveRoot: tmpdir(), listArchiveEntries: () => archiveEntries } as unknown as ArchiveService }
        : {}),
      sendExtensionUiResponse: (_sessionId, requestId, response) => {
        const value = response === null ? null : String(response)
        responds.push({ requestId, value })
        if (failNextWatchRespond && value !== null) {
          try {
            const parsed: unknown = JSON.parse(value)
            // watch respond 词形判据（payload 含 reason 键；工具结果通道无该键）
            if (typeof parsed === 'object' && parsed !== null && 'reason' in parsed) {
              failNextWatchRespond = false
              respondWriteFailures += 1
              return false
            }
          } catch {
            // 非 JSON select value：工具结果通道，走正常写回
          }
        }
        const payload = response === null
          ? { type: 'extension_ui_response' as const, id: requestId, cancelled: true }
          : { type: 'extension_ui_response' as const, id: requestId, value: String(response) }
        initiatorFx.writeLine(JSON.stringify(payload))
        return true
      },
      notifySessionChanged: () => {},
    })

    // 真 marker 链：发起方 stdout 的 extension_ui_request → translate → interpreter → handler
    let handling: Promise<void> = Promise.resolve()
    const interpreter = new EventInterpreter(initiatorSessionId, {
      send: () => {},
      onExtensionUIRequest: () => {},
      onSessionManagerRequest: (requestId, _sid, action, params) => {
        handling = handler.handle(requestId, initiatorSessionId, action, params)
      },
    })

    const fedIds = new Set<string>()
    let drainChain: Promise<void> = Promise.resolve()
    const drainMarkers = (): Promise<void> => {
      // 串行化：并发调用（事件触发 / 测试显式）接力执行，后一次总能看见前一次处理后的新事件
      drainChain = drainChain.then(async () => {
        for (;;) {
          const pending = initiatorFx.collectEvents(
            (e) =>
              e.type === 'extension_ui_request' &&
              e.title === SESSION_MANAGER_MARKER &&
              typeof e.id === 'string' &&
              !fedIds.has(e.id),
          )
          if (pending.length === 0) return
          for (const ev of pending) {
            fedIds.add(String(ev.id))
            interpreter.interpret(translate(ev as unknown as PiEvent, initiatorSessionId))
            await handling
          }
        }
      })
      return drainChain
    }
    // 事件驱动增量喂入（新 marker 到达即排空；无周期泵）
    const unsubscribeMarkers = initiatorFx.onEvent((ev) => {
      if (ev.type === 'extension_ui_request' && ev.title === SESSION_MANAGER_MARKER) void drainMarkers()
    })

    const cleanup = async (): Promise<void> => {
      unsubscribeMarkers()
      claims.dispose()
      await initiatorFx.dispose().catch(() => {})
      if (target) await target.dispose().catch(() => {})
      rmSync(targetDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }

    return {
      initiator: initiatorFx,
      get target(): PiFixture {
        return requireTarget()
      },
      initiatorSessionId,
      targetSessionId,
      targetDir,
      findTargetJsonl,
      claims,
      responds,
      targetSummary,
      handler,
      armRespondWriteFailure: () => {
        failNextWatchRespond = true
      },
      drainMarkers,
      cleanup,
    }
  } catch (e) {
    await initiator?.dispose().catch(() => {})
    if (target) await target.dispose().catch(() => {})
    rmSync(targetDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    throw e
  }
}

/** SFI 驱动一 turn：prompt → marker 由 pump 增量喂入 → agent_end → 终补喂 → 返回全部 turn_end toolResults */
async function runSfiTurn(chain: SfiChain, instruction: string): Promise<Array<{ toolName?: string; content?: Array<{ type: string; text?: string }>; isError?: boolean }>> {
  const mark = chain.initiator.markEvents()
  await chain.initiator.sendCommand('prompt', { message: instruction }, 10_000)
  await chain.initiator.waitForEvent((e) => e.type === 'agent_end', { since: mark, timeoutMs: SFI_STEP_TIMEOUT_MS })
  await chain.drainMarkers()
  return chain.initiator
    .collectEvents((e) => e.type === 'turn_end' && Array.isArray(e.toolResults))
    .flatMap((e) => e.toolResults as Array<{ toolName?: string; content?: Array<{ type: string; text?: string }>; isError?: boolean }>)
}

/** pi message content 双形态（string / blocks 数组）→ 纯文本（send-queue-e2e 同款） */
function sfiContentToText(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((b) =>
        typeof b === 'object' && b !== null && typeof (b as { text?: unknown }).text === 'string'
          ? (b as { text: string }).text
          : '',
      )
      .join('')
  }
  return ''
}

describe.skipIf(!INTEGRATION_TESTS_ENABLED)(`session-manager SFI 真机行（双真 pi fixture + 真 marker 链${INTEGRATION_TESTS_SKIP_REASON ? `｜skip：${INTEGRATION_TESTS_SKIP_REASON}` : ''}）`, () => {
  it('SFI-T01 真链路 list_sessions 默认页：sessions 恰 20 条按 lastActiveAt 倒序 / total 25 / hasMore true / 无 archived 条目 / 条目含 lastActiveAt（工具结果经 turn_end toolResults 可读）', { timeout: 55_000 }, async () => {
    // 替身 25 条非归档会话：lastActiveAt 严格递减（倒序断言无并列歧义），来源混排（list 不分归属）
    const stubSessions: SessionSummary[] = Array.from({ length: 25 }, (_, i) => ({
      id: `sfi-stub-${String(i + 1).padStart(2, '0')}`,
      label: `sfi-stub-${i + 1}`,
      cwd: '/sfi/stub',
      status: 'idle',
      lastActiveAt: 1_700_000_000_000 - i * 1000,
      spawnSource: i % 2 === 0 ? ('user' as const) : ('agent' as const),
      parentAgentSessionId: i % 2 === 0 ? undefined : 'some-other-agent',
    }))
    const chain = await openSfiChain({
      initiatorTools: ['+list_sessions'],
      buildFauxResponses: () => [
        { toolCalls: [{ name: 'list_sessions', args: {} }] },
        { text: 'SFI-T1-ACK' },
      ],
      stubSessions,
      needTarget: false,
    })
    try {
      const toolResults = await runSfiTurn(chain, 'Call the list_sessions tool now with no arguments and report its raw result. Do not explore the filesystem.')
      const tr = toolResults.find((r) => r.toolName === 'list_sessions')
      expect(tr, `turn_end.toolResults 应含 list_sessions：${JSON.stringify(toolResults)}`).toBeDefined()
      expect(tr?.isError, `工具结果不应为 error：${JSON.stringify(tr?.content)}`).toBeFalsy()
      const payload = JSON.parse(tr?.content?.[0]?.text ?? 'null') as {
        sessions: Array<{ id: string; lastActiveAt?: number; archived?: boolean }>
        total: number
        hasMore: boolean
        undeliveredResults: number
      }
      expect(payload.sessions, '默认页应恰 20 条').toHaveLength(20)
      expect(payload.total, 'total 应为过滤后全量 25').toBe(25)
      expect(payload.hasMore, '25 > 20 → hasMore true').toBe(true)
      expect(payload.undeliveredResults).toBe(0)
      expect(payload.sessions[0]?.id, '最新活跃在前').toBe('sfi-stub-01')
      const lats = payload.sessions.map((s) => s.lastActiveAt)
      expect(lats.every((v) => typeof v === 'number'), '条目应携带 lastActiveAt').toBe(true)
      for (let i = 1; i < lats.length; i++) {
        expect(lats[i - 1]!, '严格按 lastActiveAt 倒序').toBeGreaterThan(lats[i]!)
      }
      expect(payload.sessions.every((s) => s.archived === undefined), '默认不含归档条目').toBe(true)
      console.log('SFI-T01 RAN')
    } finally {
      await chain.cleanup()
    }
  })

  it('SFI-T02 真链路 send_to_session 到用户创建的会话：{messageId, accepted:true, willNotify:true}（C1 投递契约）且目标真 pi 落盘 JSONL 出现该 prompt 的 custom_message（details 带来源 sessionId）', { timeout: 55_000 }, async () => {
    const probe = `SFI-T2-PROBE-${randomUUID().slice(0, 8)}: please acknowledge with one short sentence`
    const chain = await openSfiChain({
      initiatorTools: ['+send_to_session'],
      buildFauxResponses: (targetSessionId) => [
        { toolCalls: [{ name: 'send_to_session', args: { sessionId: targetSessionId, prompt: probe } }] },
        { text: 'SFI-T2-ACK' },
      ],
      targetFauxResponses: [{ text: 'SFI-T2-ACK-TARGET' }],
    })
    try {
      const toolResults = await runSfiTurn(chain, `Call the send_to_session tool now with sessionId='${chain.targetSessionId}' and a short prompt. Report its raw result. Do not explore the filesystem.`)
      const tr = toolResults.find((r) => r.toolName === 'send_to_session')
      expect(tr, `turn_end.toolResults 应含 send_to_session：${JSON.stringify(toolResults)}`).toBeDefined()
      expect(tr?.isError, `工具结果不应为 error（旧归属门下这里会 error 'not managed'）：${JSON.stringify(tr?.content)}`).toBeFalsy()
      const payload = JSON.parse(tr?.content?.[0]?.text ?? 'null') as { messageId?: string; accepted?: boolean; willNotify?: boolean }
      expect(payload, '应回 {messageId, accepted:true, willNotify:true}').toEqual({ messageId: expect.any(String), accepted: true, willNotify: true })
      expect(payload.messageId, 'messageId = delivery 受理条目 id（C1 投递契约）').toBe(typeof payload.messageId === 'string' && payload.messageId)

      // 目标真 pi 侧：注入消息作为 custom_message 到达（message_end 同步落盘 → agent_settled 后读文件零 sleep）
      await chain.target.waitForEvent(
        (e) =>
          e.type === 'message_end' &&
          e.message?.role === 'custom' &&
          e.message?.customType === SESSION_MANAGER_CROSS_SEND_CUSTOM_TYPE &&
          sfiContentToText(e.message?.content).includes(probe),
        { timeoutMs: SFI_STEP_TIMEOUT_MS },
      )
      await chain.target.waitForEvent((e) => e.type === 'agent_settled', { timeoutMs: SFI_STEP_TIMEOUT_MS })
      const raw = readFileSync(chain.findTargetJsonl(), 'utf-8')
      const customEntry = raw
        .split('\n')
        .map((line) => {
          try {
            return JSON.parse(line) as {
              type?: string
              content?: unknown
              customType?: string
              details?: { sourceSessionId?: string; sourceKind?: string; deliveryId?: string }
            }
          } catch {
            return undefined
          }
        })
        .find(
          (entry) =>
            entry?.type === 'custom_message' &&
            entry.customType === SESSION_MANAGER_CROSS_SEND_CUSTOM_TYPE &&
            sfiContentToText(entry.content).includes(probe),
        )
      expect(customEntry, `目标会话 JSONL 应出现该 prompt 的 custom_message：${chain.targetDir}`).toBeDefined()
      expect(customEntry?.details?.sourceSessionId).toBe(chain.initiatorSessionId)
      expect(customEntry?.details?.sourceKind).toBe('agent')
      expect(typeof customEntry?.details?.deliveryId).toBe('string')
      console.log('SFI-T02 RAN')
    } finally {
      await chain.cleanup()
    }
  })

  it('SFI-T03 真链路未知 id：get_session_status 回 {status:not_found, undeliveredResults:0}；read_session_history 工具 isError 文本含 target session not found（错误文案经 select 通道到达模型）', { timeout: 55_000 }, async () => {
    const UNKNOWN_ID = 'sfi-unknown-target'
    const chain = await openSfiChain({
      initiatorTools: ['+get_session_status', '+read_session_history'],
      buildFauxResponses: () => [
        { toolCalls: [{ name: 'get_session_status', args: { sessionId: UNKNOWN_ID } }] },
        { toolCalls: [{ name: 'read_session_history', args: { sessionId: UNKNOWN_ID } }] },
        { text: 'SFI-T3-ACK' },
      ],
      needTarget: false,
    })
    try {
      const toolResults = await runSfiTurn(chain, `Call get_session_status then read_session_history for sessionId='${UNKNOWN_ID}' and report both raw results. Do not explore the filesystem.`)
      const statusTr = toolResults.find((r) => r.toolName === 'get_session_status')
      expect(statusTr, `turn_end.toolResults 应含 get_session_status：${JSON.stringify(toolResults)}`).toBeDefined()
      expect(statusTr?.isError, 'status 对未知 id 不报错（not_found 是成功态）').toBeFalsy()
      expect(JSON.parse(statusTr?.content?.[0]?.text ?? 'null')).toEqual({ status: 'not_found', undeliveredResults: 0 })

      const historyTr = toolResults.find((r) => r.toolName === 'read_session_history')
      expect(historyTr, 'turn_end.toolResults 应含 read_session_history').toBeDefined()
      expect(historyTr?.isError, 'history 对未知 id 应 isError').toBe(true)
      expect(
        historyTr?.content?.map((c) => c.text ?? '').join(''),
        '错误文案（target session not found）应经 select 通道到达模型',
      ).toContain('target session not found')
      console.log('SFI-T03 RAN')
    } finally {
      await chain.cleanup()
    }
  })

  it('SFI-L01 真链路 list_sessions 导航参数：{search:auth, includeArchived:true, limit:2, offset:2} → 页大小 2 / total 为过滤后总数 / 页内归档条目带 archived true 与 status archived', { timeout: 55_000 }, async () => {
    // 替身（自备）：扫描面 3 条（label / id / cwd 各一条命中 'auth'）+ 归档簿记 2 条
    // （1 条 label 命中且按 archivedAt 折算混排进当页，1 条不命中）——原始面 3+2=5，
    // 过滤后 total 4（total 为 search+includeArchived 过滤后总数而非原始总数）
    const archMidAt = new Date(1_700_000_003_500).toISOString()
    const stubSessions: SessionSummary[] = [
      { id: 'sfi-l-auth-01', label: 'auth-module', cwd: '/proj/core', status: 'idle', lastActiveAt: 1_700_000_005_000, spawnSource: 'user' },
      { id: 'sfi-l-auth-02', label: 'plain-two', cwd: '/proj/core', status: 'idle', lastActiveAt: 1_700_000_004_000, spawnSource: 'agent', parentAgentSessionId: 'some-agent' },
      { id: 'sfi-l-plain-03', label: 'plain-three', cwd: '/proj/auth-service', status: 'idle', lastActiveAt: 1_700_000_003_000, spawnSource: 'user' },
    ]
    const archiveEntries: SfiArchiveLedgerStub[] = [
      { sessionId: 'sfi-l-arch-05', name: 'auth-archive', cwd: '/proj/old', archivedAt: archMidAt },
      { sessionId: 'sfi-l-arch-06', name: 'oldstuff', cwd: '/proj/old', archivedAt: new Date(1_700_000_001_000).toISOString() },
    ]
    const chain = await openSfiChain({
      initiatorTools: ['+list_sessions'],
      buildFauxResponses: () => [
        { toolCalls: [{ name: 'list_sessions', args: { search: 'auth', includeArchived: true, limit: 2, offset: 2 } }] },
        { text: 'SFI-L1-ACK' },
      ],
      stubSessions,
      archiveEntries,
      needTarget: false,
    })
    try {
      const toolResults = await runSfiTurn(chain, 'Call the list_sessions tool now with search="auth", includeArchived=true, limit=2 and offset=2, and report its raw result. Do not explore the filesystem.')
      const tr = toolResults.find((r) => r.toolName === 'list_sessions')
      expect(tr, `turn_end.toolResults 应含 list_sessions：${JSON.stringify(toolResults)}`).toBeDefined()
      expect(tr?.isError, `工具结果不应为 error：${JSON.stringify(tr?.content)}`).toBeFalsy()
      const payload = JSON.parse(tr?.content?.[0]?.text ?? 'null') as {
        sessions: Array<{ id: string; status?: string; lastActiveAt?: number; archived?: boolean }>
        total: number
        hasMore: boolean
      }
      // 过滤后序：auth-01(5s) > auth-02(4s) > arch-05(3.5s, archived) > plain-03(3s)；
      // offset 2 恰落在归档条目上——页内直接可见归档形态
      expect(payload.sessions, 'offset 2 + limit 2 应恰 2 条').toHaveLength(2)
      expect(payload.total, 'total 应为 search+includeArchived 过滤后总数 4（原始面 5）').toBe(4)
      expect(payload.hasMore, 'offset 2 + 页 2 条 = total 4 → hasMore false').toBe(false)
      expect(payload.sessions[0]?.id, '当页首位应为归档条目（archivedAt 折算 3.5s 混排进扫描面）').toBe('sfi-l-arch-05')
      expect(payload.sessions[0]?.archived, '归档条目应带 archived true').toBe(true)
      expect(payload.sessions[0]?.status, '归档条目 status 应为 archived').toBe('archived')
      expect(payload.sessions[0]?.lastActiveAt, '归档条目 lastActiveAt 应按 archivedAt 折算').toBe(Date.parse(archMidAt))
      expect(payload.sessions[1]?.id, '当页次位应为 cwd 命中的扫描面条目').toBe('sfi-l-plain-03')
      expect(payload.sessions[1]?.archived, '非归档条目不带 archived 位').toBeUndefined()
      console.log('SFI-L01 RAN')
    } finally {
      await chain.cleanup()
    }
  })

  it('SFI-C01 真链路 undeliveredResults 前后对比：send_to_session（带 notifyId）→ 目标 agent_settled → respond 写返回 false（模拟写失败）→ get_session_status(X) 的 undeliveredResults 由 0 变 1', { timeout: 55_000 }, async () => {
    const chain = await openSfiChain({
      initiatorTools: ['+send_to_session', '+get_session_status'],
      // faux 脚本跨两 turn 顺序消费：turn1 send+status（前值）→ ACK；turn2 status（后值）→ ACK
      buildFauxResponses: (targetSessionId) => [
        {
          toolCalls: [
            { name: 'send_to_session', args: { sessionId: targetSessionId, prompt: 'C1 probe turn' } },
            { name: 'get_session_status', args: { sessionId: targetSessionId } },
          ],
        },
        { text: 'SFI-C1-ACK-1' },
        { toolCalls: [{ name: 'get_session_status', args: { sessionId: targetSessionId } }] },
        { text: 'SFI-C1-ACK-2' },
      ],
      targetFauxResponses: [{ text: 'SFI-C1-ACK-TARGET' }],
    })
    try {
      // turn 1：send 受理（真链路 arm + 发起方扩展开 watch）→ status 前值 undeliveredResults 0
      const turn1 = await runSfiTurn(chain, `Call send_to_session for sessionId='${chain.targetSessionId}' with a short prompt, then get_session_status for the same id. Report both raw results. Do not explore the filesystem.`)
      const sendTr = turn1.find((r) => r.toolName === 'send_to_session')
      expect(sendTr, `turn_end.toolResults 应含 send_to_session：${JSON.stringify(turn1)}`).toBeDefined()
      const sendReply = JSON.parse(sendTr?.content?.[0]?.text ?? 'null') as { messageId?: string; accepted?: boolean; willNotify?: boolean }
      expect(sendReply.accepted).toBe(true)
      expect(sendReply.willNotify).toBe(true)
      expect(typeof sendReply.messageId).toBe('string')
      const statusBeforeTr = turn1.find((r) => r.toolName === 'get_session_status')
      expect(statusBeforeTr, 'turn_end.toolResults 应含 get_session_status（前值）').toBeDefined()
      expect(JSON.parse(statusBeforeTr?.content?.[0]?.text ?? 'null')).toEqual({ status: 'idle', undeliveredResults: 0 })

      // 发起方扩展收到 send 回执后 armSessionNotify 开 watch——等 watch select 请求到达并经
      // marker 链喂入挂表（条件轮询至 claim 带watchId；判据事实源，非盲等）
      const watchEvt = await chain.initiator.waitForEvent((e) => markerActionOf(e) === 'watch', { timeoutMs: SFI_STEP_TIMEOUT_MS })
      const watchNotifyId = markerPayloadOf(watchEvt)?.params?.notifyId
      expect(typeof watchNotifyId, 'watch 请求应携带 notifyId').toBe('string')
      await chain.drainMarkers()
      expect(chain.claims.getClaim(chain.initiatorSessionId, watchNotifyId as string)?.watchId).toBeDefined()

      // 目标回合真机终态事实
      await chain.target.waitForEvent((e) => e.type === 'agent_settled', { timeoutMs: SFI_STEP_TIMEOUT_MS })

      // respond 写返回 false（模拟写失败）：置位后下一个 reason 词形 select value 不写行返回 false
      chain.armRespondWriteFailure()
      // 组合根 subscribeAgentSettledIn 同款 settle 序列（index.ts：settle(sid, extractSettleOutcome(summary))
      // → deliverRespondTargets(..., respondWatch)）；outcome 提取 = 本枝接线后的裁决助手：替身 summary
      // 无 sessionFile → null 且不读文件（短路语义；与 faux 真机无 session_end entry 的事实一致）。
      const settled = chain.claims.settle(
        chain.targetSessionId,
        extractSettleOutcomeFor(
          chain.claims,
          chain.targetSessionId,
          chain.targetSummary,
          (file) => extractSessionOutcome(file),
        ),
      )
      expect(settled.targets.length, 'watch 已挂表 → settle 素材就绪').toBe(1)
      deliverRespondTargets(chain.claims, settled.targets, chain.handler.watchRespond)
      // 写失败注入确实命中 settle 的 respond（到达写回通道、reason 词形、未写行）
      const watchRespondRecord = chain.responds.find((r) => {
        if (r.value === null) return false
        try {
          const p: unknown = JSON.parse(r.value)
          return typeof p === 'object' && p !== null && 'reason' in p
        } catch {
          return false
        }
      })
      expect(watchRespondRecord, 'settle 的 watch respond 应到达写回通道').toBeDefined()
      expect(JSON.parse(watchRespondRecord!.value ?? '{}')).toMatchObject({ reason: 'completed', sessionId: chain.targetSessionId })

      // turn 2：status 后值——respond 写失败 → orphaned → undeliveredResults 0 → 1
      // （runSfiTurn 返回全量历史 toolResults，turn1 的前值记录也在内 → filter 取尾即本回合）
      const turn2 = await runSfiTurn(chain, `Call get_session_status for sessionId='${chain.targetSessionId}' again and report its raw result. Do not explore the filesystem.`)
      const statusAfterCalls = turn2.filter((r) => r.toolName === 'get_session_status')
      const statusAfterTr = statusAfterCalls[statusAfterCalls.length - 1]
      expect(statusAfterTr, 'turn_end.toolResults 应含 get_session_status（后值）').toBeDefined()
      expect(JSON.parse(statusAfterTr?.content?.[0]?.text ?? 'null')).toEqual({ status: 'idle', undeliveredResults: 1 })
      console.log('SFI-C01 RAN')
    } finally {
      await chain.cleanup()
    }
  })
})
