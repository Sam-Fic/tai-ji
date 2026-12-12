/**
 * 服务端数值越界钳制测试（prune card-06-3）。
 *
 * 覆盖（断言对外可观察行为：引擎产出的窗口值）：
 * - resetSec 越界（remaining=1e20 ms → resetSec≈1e17 s）钳到 100 年边界——下游
 *   expectedResetAt 的 toISOString 不再抛 RangeError（过去该形态让守望 CLI 以「意外失败」
 *   收尾且不写结果文件，回执误导为磁盘问题）；
 * - pct 越界（-50 / 1e308 / percent01to100 与 usedOverLimit 派生链越界）钳到 [0,100]——
 *   唤醒正文不再拼出「已用 -50%」；
 * - 正常值不受钳制影响；缺失路径（null / INFINITE_WIN）语义保持。
 *
 * 运行：cd packages/quota-fetchers && npx vitest run src/__tests__/declarative-clamp.test.ts
 */
import { describe, expect, it } from 'vitest'

import { runDeclarativeFetcher, type DeclarativeFetcherConfig } from '../declarative-engine.js'
import type { QuotaWindow } from '../types.js'

/** 与引擎 RESET_SEC_LIMIT_SEC 一致的钳制边界（100 儒略年，秒）。 */
const RESET_SEC_LIMIT_SEC = 3155760000

function configOf(win: DeclarativeFetcherConfig['windows'][number]): DeclarativeFetcherConfig {
  return {
    label: 'Clamp Probe',
    auth: ['api-key'],
    credential: 'raw',
    requests: [{ name: 'main', url: 'https://quota.test/x' }],
    windows: [win],
  }
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
}

async function fetchWindow(body: unknown, win: DeclarativeFetcherConfig['windows'][number]): Promise<QuotaWindow> {
  const out = await runDeclarativeFetcher(configOf(win), 'credential', undefined, async () => jsonResponse(body))
  if (!out.ok) throw new Error(`expected ok outcome, got ${JSON.stringify(out)}`)
  return out.data.wins[0]
}

describe('resetSec 越界钳制（card-06-3）', () => {
  it('relativeMs remaining=1e20 ms → resetSec 钳到 100 年边界（不再产出 RangeError 形态的 1e17 s）', async () => {
    const fiveHour = await fetchWindow(
      { data: { pct: 50, resetMs: 1e20 } },
      { slot: 'fiveHour', pct: { path: 'data.pct', via: 'direct' }, resetSec: { path: 'data.resetMs', mode: 'relativeMs' } },
    )
    expect(fiveHour).toEqual({ pct: 50, resetSec: RESET_SEC_LIMIT_SEC })
  })

  it('epochMs 越界未来时刻（Date 安全范围外）→ 同样钳到 100 年边界', async () => {
    const fiveHour = await fetchWindow(
      { data: { pct: 50, resetEpochMs: 1e21 } },
      { slot: 'fiveHour', pct: { path: 'data.pct', via: 'direct' }, resetSec: { path: 'data.resetEpochMs', mode: 'epochMs' } },
    )
    expect(fiveHour.resetSec).toBe(RESET_SEC_LIMIT_SEC)
  })

  it('iso 远未来时刻（仍在 Date 范围内的万年尺度）→ 钳到 100 年边界', async () => {
    const fiveHour = await fetchWindow(
      { data: { pct: 50, resetsAt: '9999-12-31T00:00:00Z' } },
      { slot: 'fiveHour', pct: { path: 'data.pct', via: 'direct' }, resetSec: { path: 'data.resetsAt', mode: 'iso' } },
    )
    expect(fiveHour.resetSec).toBe(RESET_SEC_LIMIT_SEC)
  })

  it('正常值不收缩（1 小时窗口保持 3600）；缺失/已过时刻保持 null 语义', async () => {
    const fiveHour = await fetchWindow(
      { data: { pct: 50, resetMs: 3600_000 } },
      { slot: 'fiveHour', pct: { path: 'data.pct', via: 'direct' }, resetSec: { path: 'data.resetMs', mode: 'relativeMs' } },
    )
    expect(fiveHour).toEqual({ pct: 50, resetSec: 3600 })

    const noReset = await fetchWindow(
      { data: { pct: 50, resetMs: -5 } },
      { slot: 'fiveHour', pct: { path: 'data.pct', via: 'direct' }, resetSec: { path: 'data.resetMs', mode: 'relativeMs' } },
    )
    expect(noReset).toEqual({ pct: 50, resetSec: null })
  })
})

describe('pct 越界钳制（card-06-3）', () => {
  const DIRECT: DeclarativeFetcherConfig['windows'][number] = { slot: 'fiveHour', pct: { path: 'data.pct', via: 'direct' } }

  it('direct pct=-50 → 0；pct=1e308 → 100（唤醒正文不再出现 -50%）', async () => {
    expect(await fetchWindow({ data: { pct: -50 } }, DIRECT)).toEqual({ pct: 0, resetSec: null })
    expect(await fetchWindow({ data: { pct: 1e308 } }, DIRECT)).toEqual({ pct: 100, resetSec: null })
  })

  it('percent01to100 派生越界（raw=1e308 → 1e310）→ 钳到 100', async () => {
    const fiveHour = await fetchWindow(
      { data: { rate: 1e308 } },
      { slot: 'fiveHour', pct: { path: 'data.rate', via: 'percent01to100' } },
    )
    expect(fiveHour.pct).toBe(100)
  })

  it('usedOverLimit 派生越界（used≫limit）→ 钳到 100', async () => {
    const fiveHour = await fetchWindow(
      { data: { used: 1e308, limit: 1 } },
      {
        slot: 'fiveHour',
        pct: { path: 'data.used', via: 'usedOverLimit' },
        usedLimit: { used: 'data.used', limit: 'data.limit', unit: 'requests' },
      },
    )
    expect(fiveHour.pct).toBe(100)
  })

  it('正常值逐字保持（50 / 0.78 / 边界 0 与 100）', async () => {
    expect((await fetchWindow({ data: { pct: 50 } }, DIRECT)).pct).toBe(50)
    expect((await fetchWindow({ data: { pct: 0.78 } }, DIRECT)).pct).toBe(0.78)
    expect((await fetchWindow({ data: { pct: 0 } }, DIRECT)).pct).toBe(0)
    expect((await fetchWindow({ data: { pct: 100 } }, DIRECT)).pct).toBe(100)
  })

  it('pct 缺失 → null 语义保持（INFINITE_WIN 判定不受钳制影响）', async () => {
    const fiveHour = await fetchWindow({ data: { resetMs: 600000 } }, DIRECT)
    expect(fiveHour).toEqual({ pct: null, resetSec: null })
  })
})
