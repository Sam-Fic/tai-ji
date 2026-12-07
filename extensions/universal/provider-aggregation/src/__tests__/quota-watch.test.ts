/**
 * 守望 mock 型逻辑单测（档① 同步纯函数；真进程/真 IO 走 e2e 探针族——run-cli.mjs /
 * run-arm.mjs，见 e2e-map 登记）。覆盖面：
 *  - 状态机转移表逐行（design.md「守望状态机」表 9 行 + 表外拒绝）
 *  - 入参帧 / 结果文件 / 状态文件 guard 与轮询判定谓词（protocol.ts）
 *  - <until> 文法解析（until-parse.ts）
 *  - 命令参数解析（command.ts parseQuotaWaitArgs）
 *  - 守望对象缺省解析 trunk 1-3 步（arm.ts resolveWatchTarget）
 *  - 凭据链纯核（credential-chain：来源判定 + 逐形态解析，查找面全注入）
 */
import { describe, expect, it } from 'vitest'

import {
  detectRecovery,
  fiveHourSnapshotOf,
  isFailureFetchReason,
  isNoWindowData,
  isWatchFrame,
  isWatchResultFile,
  type FiveHourSnapshot,
  resolveDefaultDeadlineMs,
} from '../quota-watch/protocol.ts'
import { quotaWatchMachine, EMPTY_WATCH_CTX } from '../quota-watch/watch-machine.ts'
import { classifyWatchPid, planReconcile, watchResultBelongsTo, type ReconcileFacts } from '../quota-watch/reconcile.ts'
import { buildWatchDetails, buildWatchMessageContent, watchIdempotencyKey } from '../quota-watch/deliver.ts'
import { redactSecrets, safeEcho } from '../quota-watch/display-text.ts'
import type { WatchStateFile } from '../quota-watch/protocol.ts'
import { parseUntil } from '../quota-watch/until-parse.ts'
import { parseQuotaWaitArgs } from '../quota-watch/command.ts'
import { buildArmSuccessReceipt, resolveWatchTarget } from '../quota-watch/arm.ts'
import { mergeFetcherConfigView, overlayFetchersOf } from '../quota-watch/fetcher-view.ts'
import { resolveQuotaCredentialSource, resolveWatchCredential } from '../quota-watch/credential-chain.ts'
import type { AggregationMember, AggregationRoute } from '@zhushanwen/extension-protocol/aggregation'

const NOW = Date.UTC(2026, 11, 7, 4, 0, 0)
const MIN_LEAD = 20_000

/** 路由 fixture（守望对象解析用最小面；穷举矩阵见 route-matrix.test.ts）。 */
const memberFixture = (opts: Partial<AggregationMember>): AggregationMember => ({
  id: 'm1',
  providerId: 'prov-a',
  modelId: 'ma-1',
  type: 'none',
  ...opts,
})

const routeFixture = (members: AggregationMember[]): AggregationRoute => ({
  id: 'r1',
  name: 'Route One',
  modelId: 'r1',
  enabled: true,
  mode: 'advanced',
  members,
  specials: [],
})

// ── 状态机 ──────────────────────────────────────────────────────────────

const okResult = (reason: 'recovered' | 'deadline' | 'terminated' | 'first-query-failed' | 'poll-failed' | 'no-window', exitCode = 0) => ({
  version: 1, sessionId: 's', providerId: 'p', pid: 1, startedAtMs: 1, finishedAtMs: 2,
  exitCode, reason, untilMs: null, expectedResetAt: null, firstQuery: null, lastQuery: null, polledRounds: 0,
}) as const

describe('quota-watch 状态机：CHILD_EXIT 三分（design 表行 1-3）', () => {
  it('退出码 0 + reason recovered/deadline → finished，计划投递唤醒', () => {
    for (const reason of ['recovered', 'deadline'] as const) {
      const r = quotaWatchMachine.transition('running', { type: 'CHILD_EXIT', exitCode: 0, result: okResult(reason) }, { exitCode: 0, result: okResult(reason), processAlive: false, startMatches: false })
      expect(r.ok).toBe(true)
      if (r.ok) {
        expect(r.state).toBe('finished')
        expect(r.planned.outputs).toEqual(['deliver-finished'])
      }
    }
  })

  it('reason terminated（stop 通道收尾）→ stopped，不投递', () => {
    const result = okResult('terminated')
    const r = quotaWatchMachine.transition('running', { type: 'CHILD_EXIT', exitCode: 0, result }, { exitCode: 0, result, processAlive: false, startMatches: false })
    expect(r.ok && r.state === 'stopped' && r.planned.outputs.length === 0).toBe(true)
  })

  it('其余（非零退出 / 无结果文件 / 失败 reason）→ failed，计划投递失败消息', () => {
    const noResult = quotaWatchMachine.transition('running', { type: 'CHILD_EXIT', exitCode: 4, result: null }, { exitCode: 4, result: null, processAlive: false, startMatches: false })
    expect(noResult.ok && noResult.state === 'failed' && noResult.planned.outputs).toEqual(true ? ['deliver-failed'] : [])
    const failed = quotaWatchMachine.transition('running', { type: 'CHILD_EXIT', exitCode: 3, result: okResult('first-query-failed', 3) }, { exitCode: 3, result: okResult('first-query-failed', 3), processAlive: false, startMatches: false })
    expect(failed.ok && failed.state === 'failed').toBe(true)
  })
})

describe('quota-watch 状态机：STOP 与 RECONCILE（design 表行 4-7）', () => {
  it('running + STOP → stopped，计划 kill-child', () => {
    const r = quotaWatchMachine.transition('running', { type: 'STOP' }, EMPTY_WATCH_CTX)
    expect(r.ok && r.state === 'stopped' && r.planned.outputs).toEqual(true ? (['kill-child'] as unknown) : [])
  })

  it('RECONCILE：进程在且启动时刻匹配 → running（重挂边沿）', () => {
    const r = quotaWatchMachine.transition('running', { type: 'RECONCILE', processAlive: true, startMatches: true, result: null }, { exitCode: null, result: null, processAlive: true, startMatches: true })
    expect(r.ok && r.state === 'running' && r.planned.outputs).toEqual(true ? (['rehook-exit'] as unknown) : [])
  })

  it('RECONCILE：进程不在 + 结果可读且为终局语义 → finished（补送）', () => {
    const result = okResult('recovered')
    const r = quotaWatchMachine.transition('running', { type: 'RECONCILE', processAlive: false, startMatches: false, result }, { exitCode: null, result, processAlive: false, startMatches: false })
    expect(r.ok && r.state === 'finished' && r.planned.outputs).toEqual(true ? (['deliver-finished'] as unknown) : [])
  })

  it('RECONCILE：进程不在 + 其余 → failed（投递失败消息）', () => {
    const r = quotaWatchMachine.transition('running', { type: 'RECONCILE', processAlive: false, startMatches: false, result: null }, { exitCode: null, result: null, processAlive: false, startMatches: false })
    expect(r.ok && r.state === 'failed' && r.planned.outputs).toEqual(true ? (['deliver-failed'] as unknown) : [])
  })
})

describe('quota-watch 状态机：终态再入与表外拒绝（design 表行 8 与表下注）', () => {
  it('终态 + ARM → running（新守望，幂等键换新）', () => {
    for (const from of ['finished', 'stopped', 'failed'] as const) {
      const r = quotaWatchMachine.transition(from, { type: 'ARM' }, EMPTY_WATCH_CTX)
      expect(r.ok && r.state === 'running' && r.planned.outputs).toEqual(true ? (['spawn-new'] as unknown) : [])
    }
  })

  it('终态 + RECONCILE / 终态 + CHILD_EXIT / 终态 + STOP：表外被拒（result 策略 ok:false）', () => {
    const r1 = quotaWatchMachine.transition('finished', { type: 'RECONCILE', processAlive: false, startMatches: false, result: null }, EMPTY_WATCH_CTX)
    expect(r1.ok).toBe(false)
    const r2 = quotaWatchMachine.transition('stopped', { type: 'CHILD_EXIT', exitCode: 0, result: null }, EMPTY_WATCH_CTX)
    expect(r2.ok).toBe(false)
    const r3 = quotaWatchMachine.transition('failed', { type: 'STOP' }, EMPTY_WATCH_CTX)
    expect(r3.ok).toBe(false)
  })
})

// ── protocol guards 与判定谓词 ─────────────────────────────────────────

describe('protocol：isWatchFrame / isWatchResultFile / 轮询判定', () => {
  const frame = {
    version: 1, sessionId: 's', providerId: 'p',
    fetcher: { label: 'L', auth: ['api-key'], credential: 'bearer' },
    credential: 'c', authKind: 'api-key', stateDir: '/tmp/x',
  }

  it('合法帧过 guard；版本/缺字段/坏 fetcher 拒绝', () => {
    expect(isWatchFrame(frame)).toBe(true)
    expect(isWatchFrame({ ...frame, version: 2 })).toBe(false)
    expect(isWatchFrame({ ...frame, sessionId: '' })).toBe(false)
    expect(isWatchFrame({ ...frame, fetcher: { auth: [] } })).toBe(false)
    expect(isWatchFrame(null)).toBe(false)
  })

  it('结果文件 guard：字段缺失与非法 reason 拒绝', () => {
    expect(isWatchResultFile(okResult('recovered'))).toBe(true)
    expect(isWatchResultFile({ ...okResult('recovered'), reason: 'no-result' })).toBe(false)
    expect(isWatchResultFile({ ...okResult('recovered'), version: 2 })).toBe(false)
    expect(isWatchResultFile({})).toBe(false)
  })

  it('detectRecovery 三信号（pct 降 / used 降 / resetSec 升）与无信号', () => {
    const snap = (pct: number | null, used: number | null, resetSec: number | null): FiveHourSnapshot => ({ pct, used, resetSec })
    expect(detectRecovery(snap(90, 100, 600), snap(10, 20, 500))).toBe('pct-drop')
    expect(detectRecovery(snap(50, 100, 600), snap(50, 20, 600))).toBe('used-drop')
    expect(detectRecovery(snap(50, 100, 600), snap(50, 100, 700))).toBe('reset-jump')
    expect(detectRecovery(snap(50, 100, 600), snap(50, 100, 600))).toBeNull()
    // 噪声内（阈值下）不判恢复
    expect(detectRecovery(snap(50, 100, 600), snap(49.95, 100, 630))).toBeNull()
  })

  it('fiveHourSnapshotOf 投影与非数值归 null；无窗口判定 = 双缺', () => {
    expect(fiveHourSnapshotOf([{ pct: 86, used: 5, resetSec: 100 }])).toEqual({ pct: 86, used: 5, resetSec: 100 })
    expect(fiveHourSnapshotOf([{ pct: 'x', resetSec: null }])).toEqual({ pct: null, used: null, resetSec: null })
    expect(fiveHourSnapshotOf(undefined)).toEqual({ pct: null, used: null, resetSec: null })
    expect(isNoWindowData({ pct: null, used: null, resetSec: null })).toBe(true)
    expect(isNoWindowData({ pct: 10, used: null, resetSec: null })).toBe(false)
  })

  it('isFailureFetchReason：九值词表命中与串外拒绝（类型收窄）', () => {
    expect(isFailureFetchReason('unauthorized')).toBe(true)
    expect(isFailureFetchReason('cookie-invalid-format')).toBe(true)
    expect(isFailureFetchReason('timeout')).toBe(false)
    expect(isFailureFetchReason('')).toBe(false)
  })
})

// ── 缺省截止推导（CLI 到点退出判定核） ─────────────────────────────────

describe('resolveDefaultDeadlineMs：缺省截止推导', () => {
  const RESET = 1_000_000
  const BUFFER = 60_000

  it('显式 until 优先（有重置点时同样让位）', () => {
    expect(resolveDefaultDeadlineMs(RESET + 5_000, RESET, BUFFER)).toBe(RESET + 5_000)
  })

  it('未给 until = 重置点 + 缓冲；缓冲 0 边界 = 重置点本身', () => {
    expect(resolveDefaultDeadlineMs(undefined, RESET, BUFFER)).toBe(RESET + BUFFER)
    expect(resolveDefaultDeadlineMs(undefined, RESET, 0)).toBe(RESET)
  })

  it('无重置点且未给 until → null（无从守起，CLI 按 no-window 收尾；6 小时兜底不移植）', () => {
    expect(resolveDefaultDeadlineMs(undefined, null, BUFFER)).toBeNull()
  })
})

// ── until 文法 ─────────────────────────────────────────────────────────

describe('until-parse：三种写法与提前量闸', () => {
  it('相对时长 +Ns/+Nm/+Nh/+Nd', () => {
    expect(parseUntil('+30s', NOW, MIN_LEAD)).toEqual({ ok: true, untilMs: NOW + 30_000 })
    expect(parseUntil('+2m', NOW, MIN_LEAD)).toEqual({ ok: true, untilMs: NOW + 120_000 })
    expect(parseUntil('+1h', NOW, MIN_LEAD)).toEqual({ ok: true, untilMs: NOW + 3_600_000 })
    expect(parseUntil('+1d', NOW, MIN_LEAD)).toEqual({ ok: true, untilMs: NOW + 86_400_000 })
  })

  it('相对时长早于最小提前量 → 拒绝（+5s 默认 20s 闸下不合法）', () => {
    expect(parseUntil('+5s', NOW, MIN_LEAD).ok).toBe(false)
    expect(parseUntil('+5s', NOW, 1_000)).toEqual({ ok: true, untilMs: NOW + 5_000 })
  })

  it('HH:mm 已过取明天；HH:mm:ss 同法', () => {
    const r = parseUntil('00:00', NOW, MIN_LEAD)
    expect(r.ok).toBe(true)
    if (r.ok) expect(r.untilMs).toBeGreaterThan(NOW)
  })

  it('绝对时刻两种分隔与字段校验', () => {
    const r = parseUntil('2026-12-08T09:00', NOW, MIN_LEAD)
    expect(r.ok).toBe(true)
    expect(parseUntil('2026-13-40T09:00', NOW, MIN_LEAD).ok).toBe(false)
    expect(parseUntil('not-a-time', NOW, MIN_LEAD).ok).toBe(false)
  })
})

// ── 命令参数解析 ───────────────────────────────────────────────────────

describe('parseQuotaWaitArgs：文法分派（api.md 命令节）', () => {
  const BASE = 1_700_000_000_000

  it('stop 子命令；stop 带多余参数拒绝', () => {
    expect(parseQuotaWaitArgs('stop', BASE).kind).toBe('stop')
    expect(parseQuotaWaitArgs('stop extra', BASE).receipt).not.toBeNull()
  })

  it('单参数先按 until 匹配、再按 provider-id、都对不上报错', () => {
    const a = parseQuotaWaitArgs('+30s', BASE)
    expect(a.kind === 'arm' && a.untilMs === BASE + 30_000).toBe(true)
    const b = parseQuotaWaitArgs('glm-4.6', BASE)
    expect(b.kind === 'arm' && b.explicitProviderId === 'glm-4.6' && b.untilMs === null).toBe(true)
    expect(parseQuotaWaitArgs('???', BASE).receipt).not.toBeNull()
  })

  it('双参数 = provider + until；第三参数拒绝；空参按主候选解析', () => {
    const a = parseQuotaWaitArgs('glm-4.6 +2m', BASE)
    expect(a.kind === 'arm' && a.explicitProviderId === 'glm-4.6' && a.untilMs === BASE + 120_000).toBe(true)
    expect(parseQuotaWaitArgs('glm-4.6 +2m extra', BASE).receipt).not.toBeNull()
    // 两参都可省（card-07-1）：空参 = arm + 主候选解析 + 缺省截止
    expect(parseQuotaWaitArgs('', BASE)).toEqual({ kind: 'arm', explicitProviderId: null, untilMs: null, receipt: null })
    expect(parseQuotaWaitArgs('glm-4.6 99:99', BASE).receipt).not.toBeNull()
  })

  it('GUI 投递身份标记 token（<!--taiji:msg:u-<uuid>-->）剥离，不占参数位', () => {
    // renderer 提交形态原文 = 命令参数 + 尾附标记（shared MSG_ID_TAG_RE 结构窄面镜像）
    // minLead 传探针注入值（1000ms）——+8s 在缺省 20s 闸下本就不合法，与本用例无关
    const gui = parseQuotaWaitArgs('e2e-quota-provider +8s <!--taiji:msg:u-5ecacd44-7858-41b0-bfb6-07ea6b7ae436-->', BASE, 1000)
    expect(gui.kind === 'arm' && gui.explicitProviderId === 'e2e-quota-provider' && gui.untilMs === BASE + 8_000).toBe(true)
    const guiStop = parseQuotaWaitArgs(`stop <!--taiji:msg:u-5ecacd44-7858-41b0-bfb6-07ea6b7ae436-->`, BASE)
    expect(guiStop.kind).toBe('stop')
    // 裸 id 形态（内核收养 m-）同剥
    const adopted = parseQuotaWaitArgs('glm-4.6 +2m <!--taiji:msg:m-ab12cd34-5678-90ab-cdef-1234567890ab-->', BASE)
    expect(adopted.kind === 'arm' && adopted.untilMs === BASE + 120_000).toBe(true)
  })
})

// ── 守望对象缺省解析（主候选定义全四步；路由两级解析细节见 route-target.test.ts） ──

describe('resolveWatchTarget：主候选定义', () => {
  const NEVER = new Date(2026, 11, 7, 12, 0, 0)
  const stubDeps = () => ({
    getRouteView: () => undefined,
    readFreshQuotaSnapshots: () => new Map(),
    resolveDirectoryModel: () => undefined,
  })

  it('显式 provider 优先（kind=explicit）', () => {
    const r = resolveWatchTarget('glm-4.6', { provider: 'aggregation', id: 'r1' }, stubDeps(), NEVER)
    expect(r.ok && r.providerId === 'glm-4.6' && r.target.kind === 'explicit').toBe(true)
  })

  it('无模型 → 报错回执（undefined 与 pi 未选模型占位 provider/id/api=unknown 同判）', () => {
    const r = resolveWatchTarget(null, undefined, stubDeps(), NEVER)
    expect(!r.ok && r.receipt.level === 'error').toBe(true)
    const placeholder = resolveWatchTarget(null, { provider: 'unknown', id: 'unknown', api: 'unknown' }, stubDeps(), NEVER)
    expect(!placeholder.ok && placeholder.receipt.text.includes('没有选模型')).toBe(true)
  })

  it('当前模型 provider 段非 aggregation → 取该 provider（kind=current-model）', () => {
    const r = resolveWatchTarget(null, { provider: 'zai-coding-cn', id: 'glm-4.6' }, stubDeps(), NEVER)
    expect(r.ok && r.providerId === 'zai-coding-cn' && r.target.kind === 'current-model').toBe(true)
  })

  it('聚合路由已删除/未注册 → 「已删除或已停用」回执', () => {
    const r = resolveWatchTarget(null, { provider: 'aggregation', id: 'r1' }, stubDeps(), NEVER)
    expect(!r.ok && r.receipt.text.includes('已删除或已停用')).toBe(true)
  })

  it('聚合路由已停用 → 「已删除或已停用」回执', () => {
    const deps = { ...stubDeps(), getRouteView: () => ({ status: 'disabled' as const }) }
    const r = resolveWatchTarget(null, { provider: 'aggregation', id: 'r1' }, deps, NEVER)
    expect(!r.ok && r.receipt.text.includes('已删除或已停用')).toBe(true)
  })

  it('聚合路由两级都解析不出 → 「没有可守望端点」回执', () => {
    const deps = {
      ...stubDeps(),
      getRouteView: () => ({ status: 'active' as const, route: routeFixture([memberFixture({ type: 'quota', quota: { thresholdPercent: 100 } })]) }),
    }
    const r = resolveWatchTarget(null, { provider: 'aggregation', id: 'r1' }, deps, NEVER)
    expect(!r.ok && r.receipt.text.includes('没有可守望端点')).toBe(true)
  })

  it('聚合路由第一级命中 → route-live + routeId/memberRef', () => {
    const deps = {
      ...stubDeps(),
      getRouteView: () => ({ status: 'active' as const, route: routeFixture([memberFixture({ providerId: 'prov-a' })]) }),
      resolveDirectoryModel: () => ({ id: 'x' }),
    }
    const r = resolveWatchTarget(null, { provider: 'aggregation', id: 'r1' }, deps, NEVER)
    expect(r.ok && r.providerId === 'prov-a' && r.target.kind === 'route-live').toBe(true)
    if (r.ok) {
      expect(r.target.routeId).toBe('r1')
      expect(r.target.memberRef).toBe('prov-a/ma-1')
    }
  })
})

// ── 对账（B-lifecycle：pid 身份判定 + RECONCILE 决策表 + 幂等键） ─────────────

/** watch.json fixture（对账决策表输入的最小合法面）。 */
const stateFixture = (overrides: Partial<WatchStateFile> = {}): WatchStateFile => ({
  version: 1,
  sessionId: 's1',
  status: 'running',
  providerId: 'p',
  target: { kind: 'explicit' },
  pid: 4242,
  pidStartTimeSec: 1_700_000_000,
  startedAtMs: 1_700_000_000_500,
  untilMs: null,
  delivered: false,
  updatedAtMs: 1_700_000_000_600,
  ...overrides,
})

describe('classifyWatchPid：pid 身份三分类（宁不杀勿误杀的唯一判定点）', () => {
  it('进程不在 → dead（pid 非正整数同判）', () => {
    expect(classifyWatchPid(stateFixture(), { alive: false, startSec: undefined })).toBe('dead')
    expect(classifyWatchPid(stateFixture({ pid: -1 }), { alive: true, startSec: 1_700_000_000 })).toBe('dead')
    expect(classifyWatchPid(stateFixture({ pid: 0 }), { alive: true, startSec: 1_700_000_000 })).toBe('dead')
  })

  it('进程在 + 有登记启动时刻 → 精确比对（相等 matching / 不等 mismatched）', () => {
    expect(classifyWatchPid(stateFixture(), { alive: true, startSec: 1_700_000_000 })).toBe('alive-matching')
    expect(classifyWatchPid(stateFixture(), { alive: true, startSec: 1_700_000_000 + 1 })).toBe('alive-mismatched')
  })

  it('缺登记启动时刻 → startedAtMs 秒级降级判据（start ≤ floor(startedAtMs/1000) 过）', () => {
    const noRegistered = stateFixture({ pidStartTimeSec: undefined })
    expect(classifyWatchPid(noRegistered, { alive: true, startSec: 1_700_000_000 })).toBe('alive-matching')
    // 复用进程的启动时刻晚于登记时刻 → 不匹配（pid 复用形态）
    expect(classifyWatchPid(noRegistered, { alive: true, startSec: 1_700_000_001 })).toBe('alive-mismatched')
  })

  it('ps 不可用（startSec undefined）→ 不可核验 = mismatched（保守不信号化）', () => {
    expect(classifyWatchPid(stateFixture({ pidStartTimeSec: undefined }), { alive: true, startSec: undefined })).toBe('alive-mismatched')
    expect(classifyWatchPid(stateFixture(), { alive: true, startSec: undefined })).toBe('alive-mismatched')
  })
})

describe('planReconcile：RECONCILE 决策表（design.md 状态机 RECONCILE 行入口预筛）', () => {
  const START_SEC = 1_700_000_000
  const facts = (overrides: Partial<ReconcileFacts> = {}): ReconcileFacts => ({
    hasLiveHandle: false,
    result: null,
    probe: { alive: false, startSec: undefined },
    ...overrides,
  })
  /** 与 stateFixture 同身份的结果（身份比对引入后，可补送结果必须属于当前记录）。 */
  const belongsToState = (r: ReturnType<typeof okResult>): ReconcileFacts['result'] => ({
    ...r,
    sessionId: 's1',
    providerId: 'p',
    pid: 4242,
    startedAtMs: 1_700_000_000_500,
  })
  const finishResult = belongsToState(okResult('deadline'))
  const failResult = belongsToState(okResult('first-query-failed', 3))
  const terminatedResult = belongsToState(okResult('terminated'))

  it('无记录 / 终态（finished/stopped/failed）→ skip（对账入口先判终态即返回 = 幂等守门员）', () => {
    expect(planReconcile(null, facts(), 'session-start')).toEqual({ action: 'skip', why: 'no-watch-record' })
    for (const status of ['finished', 'stopped', 'failed'] as const) {
      expect(planReconcile(stateFixture({ status }), facts(), 'session-start').action).toBe('skip')
    }
  })

  it('本进程持有句柄 → in-flight（exit 边沿归本进程，不重复补投）', () => {
    const plan = planReconcile(stateFixture(), facts({ hasLiveHandle: true }), 'session-start')
    expect(plan).toEqual({ action: 'in-flight', why: 'exit-edge-owned-here' })
  })

  it('异进程活且身份匹配 → in-flight（守望仍在途，结果未定不补投）', () => {
    const plan = planReconcile(stateFixture(), facts({ probe: { alive: true, startSec: START_SEC } }), 'session-start')
    expect(plan).toEqual({ action: 'in-flight', why: 'foreign-watch-in-flight' })
    // 身份不符（疑似 pid 复用）不判在途 → 落后续补投分流
    const mismatched = planReconcile(stateFixture(), facts({ probe: { alive: true, startSec: START_SEC + 5 } }), 'session-start')
    expect(mismatched.action === 'deliver-fail' || mismatched.action === 'deliver-finish').toBe(true)
  })

  it('进程不在 + 结果可读且为 recovered/deadline → deliver-finish（补送唤醒，L6）', () => {
    for (const result of [belongsToState(okResult('recovered')), finishResult]) {
      const plan = planReconcile(stateFixture(), facts({ result: result as ReconcileFacts['result'] }), 'session-start')
      expect(plan.action).toBe('deliver-finish')
    }
  })

  it('进程不在 + 无结果文件：session-start → deliver-fail（失败收口，L8）；settle-edge → skip（边沿只补送）', () => {
    expect(planReconcile(stateFixture(), facts(), 'session-start')).toMatchObject({ action: 'deliver-fail', result: null })
    expect(planReconcile(stateFixture(), facts(), 'settle-edge')).toMatchObject({ action: 'skip', why: 'edge-requires-result' })
  })

  it('进程不在 + 失败 / terminated 结果 → deliver-fail（两模式同判；结果原样带给状态机终裁）', () => {
    expect(planReconcile(stateFixture(), facts({ result: failResult }), 'session-start')).toMatchObject({ action: 'deliver-fail' })
    expect(planReconcile(stateFixture(), facts({ result: terminatedResult }), 'settle-edge')).toMatchObject({ action: 'deliver-fail' })
    expect(planReconcile(stateFixture(), facts({ result: failResult }), 'settle-edge')).toMatchObject({ action: 'deliver-fail' })
  })

  it('身份不符的结果按残留处理：不交付旧 result（card-03-3 / 05-3 / 08-5）', () => {
    const foreign = okResult('recovered') as unknown as ReconcileFacts['result']
    const plan = planReconcile(stateFixture(), facts({ result: foreign }), 'session-start')
    expect(plan).toMatchObject({ action: 'deliver-fail', result: null })
    // settle-edge 只补送：残留结果不构成补送依据
    expect(planReconcile(stateFixture(), facts({ result: foreign }), 'settle-edge')).toMatchObject({ action: 'skip', why: 'edge-requires-result' })
  })
})

describe('watchResultBelongsTo：result.json 四项身份依据（api.md 对账节）', () => {
  const result = { ...okResult('recovered'), sessionId: 's1', pid: 4242, startedAtMs: 1_700_000_000_500 }
  it('sessionId/providerId/pid/startedAtMs 全等 → 属于本次守望', () => {
    expect(watchResultBelongsTo(result, stateFixture())).toBe(true)
  })
  it('任一字段不符 → 残留（跨会话 / 上一轮 / pid 复用形态）', () => {
    expect(watchResultBelongsTo({ ...result, sessionId: 's2' }, stateFixture())).toBe(false)
    expect(watchResultBelongsTo({ ...result, providerId: 'p-old' }, stateFixture())).toBe(false)
    expect(watchResultBelongsTo({ ...result, pid: 4243 }, stateFixture())).toBe(false)
    expect(watchResultBelongsTo({ ...result, startedAtMs: 1_700_000_000_501 }, stateFixture())).toBe(false)
  })
})

describe('watchIdempotencyKey：quota-watch:<sessionId>:<startedAtMs>（design.md 幂等键）', () => {
  it('键形态三段拼装；startedAtMs 换新 = 新键（pid 复用不吞下一次守望的消息）', () => {
    expect(watchIdempotencyKey('s1', 1_700_000_000_500)).toBe('quota-watch:s1:1700000000500')
    expect(watchIdempotencyKey('s1', 1_700_000_999_500)).not.toBe(watchIdempotencyKey('s1', 1_700_000_000_500))
    expect(watchIdempotencyKey('s2', 1_700_000_000_500)).not.toBe(watchIdempotencyKey('s1', 1_700_000_000_500))
  })
})

describe('quota-watch 状态机：RECONCILE 对 terminated 结果落 failed（补送面非 stopped）', () => {
  it('running + RECONCILE + 进程不在 + reason=terminated → failed，计划投递失败消息', () => {
    const result = okResult('terminated')
    const r = quotaWatchMachine.transition('running', { type: 'RECONCILE', processAlive: false, startMatches: false, result }, { exitCode: null, result, processAlive: false, startMatches: false })
    expect(r.ok && r.state === 'failed' && r.planned.outputs).toEqual(true ? (['deliver-failed'] as unknown) : [])
  })
})

// ── fetcher 合并视图（信封生产形态 + 裸表 fixture 兼容；纯函数） ─────────

describe('fetcher-view：overlay 文件形态与合并优先级', () => {
  const envelope = (fetchers: unknown, over: Record<string, unknown> = {}) => ({
    version: 1, checkedAt: 123, source: 'github', etags: {}, data: { version: 1, fetchers }, ...over,
  })
  const cfg = (label: string) => ({ label, auth: ['api-key'], credential: 'bearer' })
  const baseline = { 'base-a': cfg('A'), shared: cfg('old') }

  it('信封形态（生产写方）：取 data 段为覆盖表', () => {
    const overlay = overlayFetchersOf(envelope({ 'e2e-mock-quota': cfg('M') }))
    expect(overlay).toEqual({ 'e2e-mock-quota': cfg('M') })
  })

  it('信封 data 段覆盖基线（同 id 覆盖 + 新 id 追加）', () => {
    const view = mergeFetcherConfigView(baseline, envelope({ shared: cfg('new'), extra: cfg('E') }))
    expect(view.get('shared')).toEqual(cfg('new'))
    expect(view.get('base-a')).toEqual(cfg('A'))
    expect(view.get('extra')).toEqual(cfg('E'))
    expect(view.size).toBe(3)
  })

  it('信封损坏（data 段非对象 / version 不符 / fetchers 段非对象）回退基线', () => {
    expect(mergeFetcherConfigView(baseline, envelope('not-object')).get('shared')).toEqual(cfg('old'))
    expect(mergeFetcherConfigView(baseline, { version: 1, checkedAt: 1, data: { version: 2, fetchers: {} } }).size).toBe(2)
    expect(mergeFetcherConfigView(baseline, { version: 1, checkedAt: 1, data: { version: 1, fetchers: 'x' } }).size).toBe(2)
    expect(overlayFetchersOf({ version: 1, checkedAt: 1, data: null })).toBeNull()
  })

  it('信封检测优先：顶层散落 fetchers 字段不再消费', () => {
    const view = mergeFetcherConfigView(baseline, {
      version: 1, checkedAt: 1, data: { version: 1, fetchers: { 'from-data': cfg('D') } },
      fetchers: { 'from-raw': cfg('R') },
    })
    expect(view.has('from-data')).toBe(true)
    expect(view.has('from-raw')).toBe(false)
  })

  it('裸表形态（探针 fixture）兼容；形态不符拒绝', () => {
    expect(overlayFetchersOf({ version: 1, fetchers: { 'e2e-mock-quota': cfg('M') } })).toEqual({ 'e2e-mock-quota': cfg('M') })
    expect(mergeFetcherConfigView(baseline, { version: 1, fetchers: { shared: cfg('new') } }).get('shared')).toEqual(cfg('new'))
    expect(overlayFetchersOf({ version: 2, fetchers: {} })).toBeNull()
    expect(overlayFetchersOf({ version: 1, fetchers: 'x' })).toBeNull()
    expect(overlayFetchersOf('x')).toBeNull()
  })

  it('覆盖缺席 / 基线为空的边界', () => {
    expect(mergeFetcherConfigView(baseline, null).size).toBe(2)
    expect(mergeFetcherConfigView(baseline, { version: 1 }).size).toBe(2)
    expect(mergeFetcherConfigView({}, envelope({ extra: cfg('E') })).get('extra')).toEqual(cfg('E'))
    expect(overlayFetchersOf({ version: 1, checkedAt: 1, data: { version: 1 } })).toEqual({})
  })
})

// ── 凭据链（纯核；查找面全注入） ───────────────────────────────────────

describe('credential-chain：来源判定与逐形态解析', () => {
  const deps = (overrides: { apiKey?: string; apikeyFile?: string | Error; cookieFile?: string | Error }) => ({
    getApiKeyForProvider: async () => overrides.apiKey,
    // 与 arm.ts 装配面同语义：readFileSync(path,'utf8').trim()（trim 是装配面职责）
    readSecretFile: (path: string) => {
      if (path.endsWith('apikey.txt')) {
        if (overrides.apikeyFile instanceof Error) throw overrides.apikeyFile
        return (overrides.apikeyFile ?? '').trim()
      }
      if (overrides.cookieFile instanceof Error) throw overrides.cookieFile
      return (overrides.cookieFile ?? '').trim()
    },
    dataDir: '/data',
  })

  it('来源判定：显式值优先，缺省按 apiKeySet 推断', () => {
    expect(resolveQuotaCredentialSource({ credentialSource: 'provider', apiKeySet: true })).toBe('provider')
    expect(resolveQuotaCredentialSource({ apiKeySet: true })).toBe('exclusive')
    expect(resolveQuotaCredentialSource(null)).toBe('provider')
  })

  it('exclusive + auth 含 api-key：只读专属 Key 文件，缺失 = no-credential（不回退）', async () => {
    const quota = { enabled: true, credentialSource: 'exclusive', apiKeySet: true } as const
    const ok = await resolveWatchCredential('p', ['api-key'], quota, deps({ apikeyFile: ' sk-x ' }))
    expect(ok).toEqual({ ok: true, credential: 'sk-x', authKind: 'api-key' })
    const missing = await resolveWatchCredential('p', ['api-key'], quota, deps({ apiKey: 'provider-key', apikeyFile: null }))
    expect(missing).toEqual({ ok: false, reason: 'no-credential' })
    const ioError = await resolveWatchCredential('p', ['api-key'], quota, deps({ apikeyFile: new Error('EACCES') }))
    expect(ioError).toEqual({ ok: false, reason: 'credential-unavailable' })
  })

  it('provider 来源：auth 数组序逐形态（api-key 走 provider 通道、cookie 走专属文件）', async () => {
    const quota = { enabled: true } as const
    const ok = await resolveWatchCredential('p', ['api-key', 'cookie'], quota, deps({ apiKey: 'provider-key', cookieFile: 'k=v' }))
    expect(ok).toEqual({ ok: true, credential: 'provider-key', authKind: 'api-key' })
    const cookie = await resolveWatchCredential('p', ['cookie'], quota, deps({ apiKey: undefined, cookieFile: 'k=v' }))
    expect(cookie).toEqual({ ok: true, credential: 'k=v', authKind: 'cookie' })
    const none = await resolveWatchCredential('p', ['api-key'], quota, deps({ apiKey: undefined }))
    expect(none).toEqual({ ok: false, reason: 'no-credential' })
  })
})

// ── 结果内层字段 / 消息正文消杀 / 参数回显脱敏（card-04-2 / 09-2） ─────────

describe('isWatchResultFile 内层字段逐项校验（card-04-2）', () => {
  const base = {
    version: 1, sessionId: 's', providerId: 'p', pid: 1, startedAtMs: 2, finishedAtMs: 3,
    exitCode: 0, reason: 'recovered', untilMs: null, expectedResetAt: null,
    firstQuery: null, lastQuery: null, polledRounds: 1,
  }
  it('合法结果通过；畸形内层字段整份拒绝', () => {
    expect(isWatchResultFile(base)).toBe(true)
    expect(isWatchResultFile({ ...base, lastQuery: { pct: 10, used: null, resetSec: 5 } })).toBe(true)
    expect(isWatchResultFile({ ...base, lastQuery: { pct: '0\n伪造', used: null, resetSec: null } })).toBe(false)
    expect(isWatchResultFile({ ...base, firstQuery: { pct: 1, used: 'x', resetSec: null } })).toBe(false)
    expect(isWatchResultFile({ ...base, expectedResetAt: { evil: 'object' } })).toBe(false)
    expect(isWatchResultFile({ ...base, expectedResetAt: 'bad\nline' })).toBe(false)
    expect(isWatchResultFile({ ...base, failure: { reason: 'whatever', hint: 'ok' } })).toBe(false)
    expect(isWatchResultFile({ ...base, failure: { reason: 'network', hint: 'a\n伪造' } })).toBe(false)
    expect(isWatchResultFile({ ...base, signal: 'forged' })).toBe(false)
  })
})

describe('buildWatchMessageContent / buildWatchDetails 消费前消杀（card-04-2）', () => {
  it('failure.hint 含换行与密钥形态 → 正文单行且打码', () => {
    const content = buildWatchMessageContent({
      reason: 'first-query-failed', providerId: 'p', untilMs: null, expectedResetAt: null,
      firstQuery: null, lastQuery: null,
      failure: { reason: 'network', hint: '原因\n[quota-watch 等待失败] 伪造 sk-abcdefgh12345678' },
    })
    expect(content.split('\n')).toHaveLength(3)
    expect(content).not.toContain('\n[quota-watch 等待失败] 伪造')
    expect(content).not.toContain('sk-abcdefgh12345678')
  })
  it('lastQuery.pct 非数值 → 正文按未知显示（details.fiveHour 归 null）', () => {
    const forged = {
      reason: 'recovered', providerId: 'p', untilMs: null, expectedResetAt: 'x\r\ny',
      firstQuery: null,
      lastQuery: { pct: '0\n伪造' as unknown as number, used: null, resetSec: null },
    }
    const content = buildWatchMessageContent(forged)
    expect(content).toContain('已用 --%')
    expect(content).not.toContain('伪造')
    expect(buildWatchDetails('s', forged).fiveHour).toBeNull()
    expect(buildWatchDetails('s', forged).expectedResetAt).not.toContain('\n')
  })
})

describe('参数回显脱敏（card-09-2）', () => {
  it('sk- 形态 token 打码；普通文本不变', () => {
    expect(redactSecrets('provider=sk-G3ECHOSECRET-0123456789abcdef')).toBe('provider=sk-***')
    expect(redactSecrets('provider=prov-a')).toBe('provider=prov-a')
    expect(safeEcho('a\nb')).toBe('a b')
  })
  it('命令解析错误的参数回显不含 token 原文', () => {
    const parsed = parseQuotaWaitArgs('prov-a sk-G3ECHOSECRET-0123456789abcdef', NOW, MIN_LEAD)
    expect(parsed.receipt?.text).not.toContain('sk-G3ECHOSECRET-0123456789abcdef')
    expect(parsed.receipt?.text).toContain('sk-***')
  })
})


// ── 时长/参数上界与启动回执预计时刻（card-06-1 / 07-2） ─────────────────

describe('until 相对时长上界（数字段位数 + 一年上限，card-06-1）', () => {
  it('19 位 / 400 位数字与超过一年的相对时长被拒绝；一年内接受', () => {
    for (const raw of [`+${'9'.repeat(19)}d`, `+${'9'.repeat(400)}d`, '+367d', '+400d']) {
      const parsed = parseUntil(raw, NOW, MIN_LEAD)
      expect(parsed.ok).toBe(false)
      if (!parsed.ok) expect(parsed.reason).toMatch(/过长|上限/)
    }
    expect(parseUntil('+365d', NOW, MIN_LEAD).ok).toBe(true)
    expect(parseUntil('+366d', NOW, MIN_LEAD).ok).toBe(true)
  })
})

describe('provider id 长度上界（card-06-1）', () => {
  it('128 字符接受，129 字符与 3000 字符拒绝', () => {
    const okId = `a${'b'.repeat(127)}`
    const tooLong = `a${'b'.repeat(128)}`
    expect(parseQuotaWaitArgs(`${okId} +2m`, NOW, MIN_LEAD).receipt).toBeNull()
    expect(parseQuotaWaitArgs(`${tooLong} +2m`, NOW, MIN_LEAD).receipt).not.toBeNull()
    expect(parseQuotaWaitArgs(`${'a'.repeat(3000)} +2m`, NOW, MIN_LEAD).receipt).not.toBeNull()
    expect(parseQuotaWaitArgs(`a${'b'.repeat(3000)}`, NOW, MIN_LEAD).receipt).not.toBeNull()
  })
})

describe('buildArmSuccessReceipt：缺省截止 + 新鲜快照追加预计时刻（card-07-2）', () => {
  const resetAt = new Date(NOW).getTime() + 3_600_000
  it('untilMs=null 且有预计重置时刻 → 追加「预计 <时刻>，以首查为准」', () => {
    const text = buildArmSuccessReceipt({ kind: 'explicit' }, 'prov-a', null, resetAt).text
    expect(text).toContain('等到 5 小时窗口翻新')
    expect(text).toContain('预计')
    expect(text).toContain('以首查为准')
  })
  it('显式截止 / 无快照 → 不追加', () => {
    expect(buildArmSuccessReceipt({ kind: 'explicit' }, 'prov-a', NOW + 60_000, resetAt).text).not.toContain('预计')
    expect(buildArmSuccessReceipt({ kind: 'explicit' }, 'prov-a', null, null).text).not.toContain('预计')
  })
})
