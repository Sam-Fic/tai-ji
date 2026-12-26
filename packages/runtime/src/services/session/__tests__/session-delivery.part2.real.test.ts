/** @real-impl src/services/session/notify-claims.ts, src/transport/session-manager-notify-bridge.ts */
/**
 * session-manager-notify-bridge 纯函数族单测（消息域收敛波次的传输映射层）。
 *
 * 覆盖面（对齐增量覆盖文件级门槛——本文件在分支内整体重写：计数从 ClaimLedger 改投递
 * 日志读法）：
 * - countUndeliveredFromDeliveryLog：v2 outbox/ack 清账、v1 遗留形态（notifyId 键）、
 *   custom_message 终态凭据（details.deliveryId）、targetSessionId 过滤、坏行跳过、
 *   文件缺失/undefined → 0（读失败 fail-safe）。
 * - extractSettleOutcomeFor 四步 fail-visible 读链：无 claims / 无 sessionFile / 依据
 *   不可读 / 提取抛错 / 依据损坏（尾行格式坏）→ 'error' 词形，不冒充 completed；
 *   outcome 非 null 透传；全好且 outcome null → null（继续走事件流）。
 * - toWatchRespondPayload：settled（null→completed / done / error / stopped）、aborted、
 *   death（delete→deleted / exit→exited + exitCode/stderrTail 采集项）。
 * - deliverRespondTargets：每 target 恰一次 respond + onRespond boolean 传导（D7①）。
 * - settleClaimsOnDeath：terminated → respond（sessionFilePath/exitCode 采集）+ clearSession。
 * - collectStderrTail：空串缺席 / 超长截尾 400。
 *
 * tmp 唯一名经 randomUUID（非 mkdtemp）：mock 型单测保持默认档收集（同
 * reg-subagent-model-single.test.ts 先例——fs-pool mkdtemp 判据不误收）。
 */

import { mkdtempSync, writeFileSync, rmSync, existsSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  collectStderrTail,
  countUndeliveredFromDeliveryLog,
  deliverRespondTargets,
  extractSettleOutcomeFor,
  settleClaimsOnDeath,
  toWatchRespondPayload,
} from '../../../transport/session-manager-notify-bridge.js'
import { createClaimLedger, type ClaimLedger, type RespondTarget } from '../notify-claims.js'
import type { SessionManagerWatchRespondPayload } from '@zhushanwen/extension-protocol'

const tmpRoots: string[] = []

afterEach(() => {
  for (const root of tmpRoots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})

/** 唯一 tmp 文件写入（mock 型单测：唯一名 + 自建自删，不触碰共享推导路径）。 */
function tmpJsonlFile(lines: string[]): string {
  const dir = mkdtempSync(join(tmpdir(), 'notify-bridge-'))
  tmpRoots.push(dir)
  const file = join(dir, 'session.jsonl')
  if (lines.length > 0) writeFileSync(file, lines.join('\n') + '\n', 'utf-8')
  return file
}

/** JSONL 投递日志行构造（custom 条目 = data 载荷；custom_message = details 载荷）。 */
const v2OutboxLine = (id: string, targetSessionId?: string): string =>
  JSON.stringify({
    type: 'custom',
    customType: 'delivery-port-outbox',
    data: {
      v: 2,
      id,
      ...(targetSessionId !== undefined ? { payload: { details: { sessionId: targetSessionId } } } : {}),
    },
  })
const v2AckLine = (id: string): string =>
  JSON.stringify({ type: 'custom', customType: 'delivery-port-ack', data: { v: 2, id } })
const v1OutboxLine = (notifyId: string): string =>
  JSON.stringify({ type: 'custom', customType: 'subagent-bg-notify-ledger', data: { v: 1, notifyId } })
const v1AckLine = (notifyId: string): string =>
  JSON.stringify({ type: 'custom', customType: 'subagent-bg-notify-ack', data: { notifyId } })
const customMessageLine = (deliveryId: string): string =>
  JSON.stringify({ type: 'custom_message', details: { deliveryId } })

/** ClaimLedger stub（stub 面 = 消费方实际读取的成员；G2 单方法原则的宽形态）。 */
function claimsStub(opts: { hasClaimsOf?: boolean } = {}): ClaimLedger {
  return {
    hasClaimsOf: () => opts.hasClaimsOf ?? true,
  } as unknown as ClaimLedger
}

describe('countUndeliveredFromDeliveryLog（投递日志未送达计数）', () => {
  it('v2 outbox + ack 清账：已 ack 不计、未 ack 计 1', () => {
    const file = tmpJsonlFile([v2OutboxLine('m1'), v2AckLine('m1'), v2OutboxLine('m2')])
    expect(countUndeliveredFromDeliveryLog(file)).toBe(1)
  })

  it('v1 遗留形态（notifyId 键）同族清账', () => {
    const file = tmpJsonlFile([v1OutboxLine('n1'), v1AckLine('n1'), v1OutboxLine('n2')])
    expect(countUndeliveredFromDeliveryLog(file)).toBe(1)
  })

  it('custom_message 终态凭据（details.deliveryId）计入终结集合', () => {
    const file = tmpJsonlFile([v2OutboxLine('m1'), customMessageLine('m1')])
    expect(countUndeliveredFromDeliveryLog(file)).toBe(0)
  })

  it('targetSessionId 过滤：只数 payload.details.sessionId 命中的 outbox 条目', () => {
    const file = tmpJsonlFile([
      v2OutboxLine('m-t1', 't1'),
      v2OutboxLine('m-t2', 't2'),
      v2OutboxLine('m-none'),
    ])
    expect(countUndeliveredFromDeliveryLog(file, 't1')).toBe(1)
    expect(countUndeliveredFromDeliveryLog(file)).toBe(3)
  })

  it('坏行跳过（非 JSON / 非对象 / 非投递域条目不放大不抛错）', () => {
    const file = tmpJsonlFile([
      'not-json-garbage',
      JSON.stringify({ hello: 'world' }),
      JSON.stringify({ type: 'message', message: { role: 'user' } }),
      v2OutboxLine('m1'),
    ])
    expect(countUndeliveredFromDeliveryLog(file)).toBe(1)
  })

  it('文件缺失 / sessionFile undefined → 0（读失败 fail-safe）', () => {
    expect(countUndeliveredFromDeliveryLog(join(tmpdir(), 'notify-bridge-missing', `${randomUUID()}.jsonl`))).toBe(0)
    expect(countUndeliveredFromDeliveryLog(undefined)).toBe(0)
    expect(existsSync(join(tmpdir()))).toBe(true) // 探针有效性（tmp 根真实在场）
  })
})

describe('extractSettleOutcomeFor（四步 fail-visible 读链）', () => {
  const summary = (sessionFile?: string) => (sessionFile === undefined ? undefined : { sessionFile })

  it('无 claims / 无 sessionFile → null（不发声不冒充）', () => {
    expect(extractSettleOutcomeFor(claimsStub({ hasClaimsOf: false }), 's1', summary('/tmp/x'), () => 'done')).toBeNull()
    expect(extractSettleOutcomeFor(claimsStub(), 's1', undefined, () => 'done')).toBeNull()
  })

  it('MF-3-1 重试边沿：settled 带 watch 且 respond 失败留册 → hasClaimsOf 仍放行，读到真实 error outcome', () => {
    const ledger = createClaimLedger()
    ledger.arm({ parentSid: 'p1', notifyId: 'n1', kind: 'claim', sessionId: 's1' })
    ledger.markInjected('p1', 'n1')
    ledger.openWatch('p1', 'n1', 'w1')
    expect(ledger.settle('s1', 'error').targets).toHaveLength(1)
    expect(ledger.onRespond('p1', 'n1', false)).toBe('kept')
    const file = tmpJsonlFile([JSON.stringify({ type: 'session' })])
    expect(extractSettleOutcomeFor(ledger, 's1', summary(file), () => 'error')).toBe('error')
  })

  it('outcome 非 null → 透传（done/error/stopped）', () => {
    const file = tmpJsonlFile([JSON.stringify({ type: 'session' })])
    expect(extractSettleOutcomeFor(claimsStub(), 's1', summary(file), () => 'done')).toBe('done')
    expect(extractSettleOutcomeFor(claimsStub(), 's1', summary(file), () => 'stopped')).toBe('stopped')
  })

  it('extract 抛错 → "error"（notify as failed，不冒充 completed）', () => {
    const file = tmpJsonlFile([JSON.stringify({ type: 'session' })])
    const outcome = extractSettleOutcomeFor(claimsStub(), 's1', summary(file), () => {
      throw new Error('boom')
    })
    expect(outcome).toBe('error')
  })

  it('outcome null 且文件损坏（尾行非 JSONL）→ "error"', () => {
    const file = tmpJsonlFile(['{"type":"session"}', 'truncated-half-line'])
    expect(extractSettleOutcomeFor(claimsStub(), 's1', summary(file), () => null)).toBe('error')
  })

  it('outcome null 且文件完好可开 → null（继续走事件流）', () => {
    const file = tmpJsonlFile([JSON.stringify({ type: 'session' })])
    expect(extractSettleOutcomeFor(claimsStub(), 's1', summary(file), () => null)).toBeNull()
  })

  it('sessionFile 缺失形态（open 探针失败）→ "error"', () => {
    const missing = join(tmpdir(), 'notify-bridge-missing', `${randomUUID()}.jsonl`)
    expect(extractSettleOutcomeFor(claimsStub(), 's1', summary(missing), () => null)).toBe('error')
  })
})

describe('toWatchRespondPayload（state → 协议 reason 词形映射）', () => {
  it('settled：outcome null → completed；done/error/stopped 词形映射；settleSeq/fulfillsN 透传', () => {
    expect(toWatchRespondPayload({ type: 'settled', outcome: null, settleSeq: 1, fulfills: 1 }, 'tgt')).toEqual({
      reason: 'completed',
      sessionId: 'tgt',
      settleSeq: 1,
      fulfillsN: 1,
    })
    expect(toWatchRespondPayload({ type: 'settled', outcome: 'error', settleSeq: 2, fulfills: 1 }, 'tgt')?.reason).toBe('failed')
    expect(toWatchRespondPayload({ type: 'settled', outcome: 'stopped', settleSeq: 3, fulfills: 2 }, 'tgt')?.reason).toBe('stopped')
  })

  it('aborted → cancelled', () => {
    expect(toWatchRespondPayload({ type: 'aborted' }, 'tgt')).toEqual({ reason: 'cancelled', sessionId: 'tgt' })
  })

  it('death：delete→deleted / exit→exited + deathSeq/fulfillsN + exitCode/stderrTail 采集项', () => {
    const death = toWatchRespondPayload(
      { type: 'death', cause: 'delete', deathSeq: 4, fulfills: 1 },
      'tgt',
    )
    expect(death).toEqual({ reason: 'deleted', sessionId: 'tgt', deathSeq: 4, fulfillsN: 1 })
    const exit = toWatchRespondPayload(
      { type: 'death', cause: 'exit', deathSeq: 5, fulfills: 2 },
      'tgt',
      { exitCode: 137, stderrTail: 'boom' },
    )
    expect(exit).toEqual({ reason: 'exited', sessionId: 'tgt', deathSeq: 5, fulfillsN: 2, exitCode: 137, stderrTail: 'boom' })
  })
})

describe('deliverRespondTargets（respond 素材回执循环，D7① boolean 传导）', () => {
  const targets: RespondTarget[] = [
    { parentSid: 'p1', notifyId: 'n1', kind: 'claim', watchId: 'w1', sessionId: 'tgt1', payload: { type: 'aborted' } },
    { parentSid: 'p1', notifyId: 'n2', kind: 'claim', watchId: 'w2', sessionId: 'tgt2', payload: { type: 'settled', outcome: null, settleSeq: 1, fulfills: 1 } },
  ]

  it('每 target 恰回一次 respond + onRespond(true)（写成功传导）', () => {
    const onRespond = vi.fn()
    const respond = vi.fn(() => true)
    deliverRespondTargets({ onRespond } as unknown as ClaimLedger, targets, respond)
    expect(respond).toHaveBeenCalledTimes(2)
    expect(respond.mock.calls[0]).toEqual(['p1', 'w1', { reason: 'cancelled', sessionId: 'tgt1' } satisfies SessionManagerWatchRespondPayload])
    expect(onRespond).toHaveBeenCalledWith('p1', 'n1', true)
    expect(onRespond).toHaveBeenCalledWith('p1', 'n2', true)
  })

  it('respond 写失败 → onRespond(false)（orphaned 转）', () => {
    const onRespond = vi.fn()
    const respond = vi.fn(() => false)
    deliverRespondTargets({ onRespond } as unknown as ClaimLedger, targets.slice(0, 1), respond)
    expect(onRespond).toHaveBeenCalledWith('p1', 'n1', false)
  })
})

describe('settleClaimsOnDeath（终局死亡收尾序列）', () => {
  it('terminated → respond（死亡词形 + sessionFilePath/exitCode 采集）+ clearSession', () => {
    const respond = vi.fn(() => true)
    const onRespond = vi.fn()
    const clearSession = vi.fn()
    const claims = {
      onSessionDeath: () => ({
        deathSeq: 1,
        fulfills: [],
        terminated: [{ parentSid: 'p1', notifyId: 'n1', kind: 'claim', sessionId: 'tgt', state: 'settled' }],
        targets: [{ parentSid: 'p1', notifyId: 'n1', watchId: 'w1', sessionId: 'tgt', payload: { type: 'death', cause: 'exit', deathSeq: 1, fulfills: 1 } }],
      }),
      onRespond,
      clearSession,
    } as unknown as ClaimLedger
    settleClaimsOnDeath(claims, 'tgt', 'exit', respond, () => '/resolved/session.jsonl', { exitCode: 9 })
    expect(respond).toHaveBeenCalledTimes(1)
    expect(onRespond).toHaveBeenCalledTimes(1)
    const payload = (respond.mock.calls[0] as unknown[])[2] as SessionManagerWatchRespondPayload
    expect(payload).toMatchObject({ reason: 'exited', sessionId: 'tgt', exitCode: 9, sessionFilePath: '/resolved/session.jsonl' })
    expect(clearSession).toHaveBeenCalledWith('tgt')
  })

  it('零 terminated → 仅 clearSession（零 respond）', () => {
    const onRespond = vi.fn(() => true)
    const clearSession = vi.fn()
    const claims = {
      onSessionDeath: () => ({ deathSeq: 1, fulfills: [], terminated: [], targets: [] }),
      clearSession,
    } as unknown as ClaimLedger
    settleClaimsOnDeath(claims, 'tgt', 'delete', onRespond, () => undefined)
    expect(onRespond).not.toHaveBeenCalled()
    expect(clearSession).toHaveBeenCalledWith('tgt')
  })
})

describe('collectStderrTail（death 诊断尾部摘要）', () => {
  it('空串 → undefined（缺席不填）', () => {
    expect(collectStderrTail('')).toBeUndefined()
  })

  it('短串原样、超长取末 400 字', () => {
    expect(collectStderrTail('boom')).toBe('boom')
    const long = 'x'.repeat(500)
    expect(collectStderrTail(long)).toBe('x'.repeat(400))
    expect(collectStderrTail(long)!.length).toBe(400)
  })
})
