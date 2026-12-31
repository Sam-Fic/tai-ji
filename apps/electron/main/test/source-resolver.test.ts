/**
 * u-source-resolver 单测：auto 模式源顺序决策表（update-multi-source D4）。
 *
 * 覆盖验收条款：
 *   ① 三偏好映射（github / gitcode / auto）
 *   ② 代理短路：auto + 代理 URL → [github, gitcode]，断言未发起探测请求
 *   ③ 双探测可达排序：仅 github 可达 / 仅 gitcode 可达 / 均可达 tie-break github /
 *      均不可达回退 [github, gitcode]
 *   ④ 双引擎等价判定：undici resolve 与 curl 非 2xx CurlFetchError（携带
 *      httpStatusCode）均判可达；无 httpStatusCode 的连接错误判不可达
 *   ⑤ disableFlagPersistence 传参断言（D5：探测不参与引擎偏好置位）
 *
 * Mock 策略（对齐既有测试风格）：
 *   - upgrade-fetch：vi.mock + importOriginal（保留真实 CurlFetchError /
 *     isCurlHttpStatusError，仅替换 upgradeFetch）——禁止真实网络请求
 *   - proxy-config：vi.spyOn（对齐 release-checker-proxy.test.ts 先例）
 *
 * mock 路径必须落 runtime 真实模块（source-resolver 经 main shell re-export 自
 * runtime，其内部 import 的是 runtime 同层 download/proxy-config 与
 * download/upgrade-fetch——mock main 侧同名文件打不到该模块实例）。
 *
 * 运行：cd apps/electron/main && npx vitest run test/source-resolver.test.ts
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import * as proxyConfig from '../../../../packages/runtime/src/services/update/download/proxy-config.js'

vi.mock('../../../../packages/runtime/src/services/update/download/upgrade-fetch.js', async (importOriginal) => {
  const actual = await importOriginal<
    typeof import('../../../../packages/runtime/src/services/update/download/upgrade-fetch.js')
  >()
  // 仅替换 upgradeFetch 入口；CurlFetchError / isCurlHttpStatusError 保持真实实现
  return { ...actual, upgradeFetch: vi.fn() }
})

import {
  resolveSourceOrder,
  resetSourceOrderCacheForTest,
  getLastProbeOutcome,
  type SourceOrder,
} from '../update/source-resolver.js'
import { upgradeFetch, CurlFetchError } from '../../../../packages/runtime/src/services/update/download/upgrade-fetch.js'
import type { UpgradeFetchResult } from '../../../../packages/runtime/src/services/update/download/upgrade-fetch.js'
import { RELEASE_SOURCE_HOSTS } from '../update/release-sources.js'

const upgradeFetchMock = vi.mocked(upgradeFetch)

/** 与 source-resolver.ts 同源派生的探测 URL（域常量单一来源 = release-sources，R1-U3 断言锚点） */
const GITHUB_PROBE_URL = `https://${RELEASE_SOURCE_HOSTS.githubDownload}`
const GITCODE_PROBE_URL = `https://${RELEASE_SOURCE_HOSTS.gitcodeDownload}`
const EXPECTED_PROBE_TIMEOUT_MS = 3_000

/** 探测成功返回形态（undici 引擎任何 resolve 即可达，不看 ok/status） */
function okProbe(status = 206): UpgradeFetchResult {
  return { ok: true, status, headers: {}, bodyText: '', usedEngine: 'undici' }
}

/** curl 引擎 exit 22（-f）形态：携带 httpStatusCode = 服务器已响应 → 可达 */
function curlHttpStatusError(status: number): CurlFetchError {
  return new CurlFetchError({
    kind: 'http-error',
    exitCode: 22,
    stderr: `curl: (22) The requested URL returned error: ${status}`,
    httpStatusCode: status,
  })
}

/** curl 引擎 exit 7 形态：连接错误，无 httpStatusCode → 不可达 */
function curlConnectError(): CurlFetchError {
  return new CurlFetchError({
    kind: 'connection-failed',
    exitCode: 7,
    stderr: 'curl: (7) Failed to connect to github.com',
  })
}

type ProbeBehavior = UpgradeFetchResult | Error

/**
 * 按探测域名分流设置 upgradeFetch 行为；未指定域默认成功。
 * Error → reject（超时/连接错误/curl 非 2xx 形态），其余 → resolve。
 */
function setProbeBehavior(behavior: { github?: ProbeBehavior; gitcode?: ProbeBehavior }): void {
  const settle = (b: ProbeBehavior): Promise<UpgradeFetchResult> =>
    b instanceof Error ? Promise.reject(b) : Promise.resolve(b)
  upgradeFetchMock.mockImplementation(((url: string) => {
    if (url === GITHUB_PROBE_URL) {
      return settle(behavior.github ?? okProbe())
    }
    return settle(behavior.gitcode ?? okProbe())
  }) as typeof upgradeFetch)
}

describe('source-resolver: auto 模式源顺序决策表（D4）', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    resetSourceOrderCacheForTest()
    // 默认无代理（mode=disabled → resolveProxyUrl undefined）；各用例按需覆写
    vi.spyOn(proxyConfig, 'readProxyConfig').mockReturnValue({ mode: 'disabled' })
    vi.spyOn(proxyConfig, 'resolveProxyUrl').mockReturnValue(undefined)
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  describe('显式偏好直接映射（零探测）', () => {
    it('github 偏好 → [github, gitcode]，不发起探测', async () => {
      const order: SourceOrder = await resolveSourceOrder('github')
      expect(order).toEqual(['github', 'gitcode'])
      expect(upgradeFetchMock).not.toHaveBeenCalled()
    })

    it('gitcode 偏好 → [gitcode, github]，不发起探测', async () => {
      const order = await resolveSourceOrder('gitcode')
      expect(order).toEqual(['gitcode', 'github'])
      expect(upgradeFetchMock).not.toHaveBeenCalled()
    })
  })

  describe('auto + 代理短路（跳过探测）', () => {
    it('解析出代理 URL → [github, gitcode]，未发起任何探测请求', async () => {
      vi.spyOn(proxyConfig, 'resolveProxyUrl').mockReturnValue('http://192.168.1.202:7890')

      const order = await resolveSourceOrder('auto')

      expect(order).toEqual(['github', 'gitcode'])
      expect(upgradeFetchMock).not.toHaveBeenCalled()
    })

    it('manual 模式但代理 URL 为空（解析不出代理）→ 走探测路径', async () => {
      vi.spyOn(proxyConfig, 'resolveProxyUrl').mockReturnValue(undefined)
      setProbeBehavior({ github: okProbe(), gitcode: curlHttpStatusError(403) })

      const order = await resolveSourceOrder('auto')

      expect(order).toEqual(['github', 'gitcode'])
      expect(upgradeFetchMock).toHaveBeenCalledTimes(2)
    })
  })

  describe('auto + 无代理：并行探测排序', () => {
    it('仅 github 可达 → [github, gitcode]', async () => {
      setProbeBehavior({ github: okProbe(), gitcode: new Error('timeout (aborted)') })

      const order = await resolveSourceOrder('auto')

      expect(order).toEqual(['github', 'gitcode'])
    })

    it('仅 gitcode 可达 → [gitcode, github]（目标 1：国内自动落 GitCode）', async () => {
      setProbeBehavior({ github: new Error('timeout (aborted)'), gitcode: okProbe() })

      const order = await resolveSourceOrder('auto')

      expect(order).toEqual(['gitcode', 'github'])
    })

    it('均可达 → [github, gitcode]（tie-break github）', async () => {
      setProbeBehavior({ github: okProbe(), gitcode: okProbe() })

      const order = await resolveSourceOrder('auto')

      expect(order).toEqual(['github', 'gitcode'])
    })

    it('均不可达（超时/连接错误）→ 回退 [github, gitcode]（现状行为）', async () => {
      setProbeBehavior({
        github: new Error('timeout (aborted)'),
        gitcode: new Error('connect ECONNREFUSED'),
      })

      const order = await resolveSourceOrder('auto')

      expect(order).toEqual(['github', 'gitcode'])
    })
  })

  describe('双引擎等价判定（对齐 testProxyConnection 准绳）', () => {
    it('curl 引擎非 2xx CurlFetchError（携带 httpStatusCode）判可达：github 403 + gitcode 成功 → github 排前', async () => {
      setProbeBehavior({ github: curlHttpStatusError(403), gitcode: okProbe() })

      const order = await resolveSourceOrder('auto')

      // github 域以 curl http 形态「完成 HTTP 响应」→ 可达 → 恒排前（等价于 undici resolve）
      expect(order).toEqual(['github', 'gitcode'])
    })

    it('curl 引擎非 2xx 判可达：仅 gitcode 以 403 CurlFetchError 可达 → gitcode 排前', async () => {
      setProbeBehavior({ github: new Error('timeout (aborted)'), gitcode: curlHttpStatusError(403) })

      const order = await resolveSourceOrder('auto')

      expect(order).toEqual(['gitcode', 'github'])
    })

    it('无 httpStatusCode 的 CurlFetchError（exit 7 连接错误）判不可达：github 连接失败 + gitcode 可达 → gitcode 排前', async () => {
      setProbeBehavior({ github: curlConnectError(), gitcode: okProbe() })

      const order = await resolveSourceOrder('auto')

      expect(order).toEqual(['gitcode', 'github'])
    })
  })

  describe('探测请求规格（D4/D5 锁定）', () => {
    it('探测调用带 disableFlagPersistence: true + GET + Range bytes=0-0 + 3s 超时，且只打两主域', async () => {
      setProbeBehavior({})

      await resolveSourceOrder('auto')

      expect(upgradeFetchMock).toHaveBeenCalledTimes(2)
      const urls = upgradeFetchMock.mock.calls.map((call) => call[0])
      expect(urls).toEqual([GITHUB_PROBE_URL, GITCODE_PROBE_URL])
      for (const call of upgradeFetchMock.mock.calls) {
        const opts = call[1] ?? {}
        // D5：探测失败不得翻转进程级引擎偏好（对齐 testProxy 先例）
        expect(opts.disableFlagPersistence).toBe(true)
        // D4：GET + Range（GitCode 禁 HEAD 的实测规避），不走 HEAD
        expect(opts.method).toBe('GET')
        expect(opts.headers?.Range).toBe('bytes=0-0')
        expect(opts.timeoutMs).toBe(EXPECTED_PROBE_TIMEOUT_MS)
      }
    })
  })

  describe('缺省与返回值形态', () => {
    it('无参调用按 auto 语义解析（老 settings 无 updateSource 字段 = auto）', async () => {
      setProbeBehavior({ github: new Error('timeout (aborted)'), gitcode: okProbe() })

      const order = await resolveSourceOrder()

      expect(order).toEqual(['gitcode', 'github'])
    })

    it('返回数组为独立副本（连续调用互不共享引用，防调用方突变污染缓存）', async () => {
      setProbeBehavior({})
      vi.setSystemTime(new Date('2026-09-07T10:00:00Z'))

      const first = await resolveSourceOrder('auto')
      first.push('github' as never)

      const second = await resolveSourceOrder('auto')
      expect(second).toEqual(['github', 'gitcode'])
    })
  })

  describe('getLastProbeOutcome: S2 观测范围三态（R1-U1a）', () => {
    it('初始态与显式偏好路径 → null（显式偏好不是探测决策）', async () => {
      expect(getLastProbeOutcome()).toBeNull()

      await resolveSourceOrder('github')
      expect(getLastProbeOutcome()).toBeNull()

      await resolveSourceOrder('gitcode')
      expect(getLastProbeOutcome()).toBeNull()
    })

    it('代理短路 → via=proxy-short-circuit，results 仅 github（能配代理即 github 可达的推断），decidedAt 为决策时刻', async () => {
      vi.spyOn(proxyConfig, 'resolveProxyUrl').mockReturnValue('http://192.168.1.202:7890')
      const now = Date.now()

      await resolveSourceOrder('auto')

      const outcome = getLastProbeOutcome()
      expect(outcome).not.toBeNull()
      expect(outcome?.via).toBe('proxy-short-circuit')
      expect(outcome?.results.github?.reachable).toBe(true)
      // gitcode 可达性在短路通道下无推断依据，不填不捏造
      expect(outcome?.results.gitcode).toBeUndefined()
      expect(outcome?.decidedAt).toBe(now)
      expect(upgradeFetchMock).not.toHaveBeenCalled()
    })

    it('真实探测 → via=probe，两域可达性如实记录（仅 gitcode 可达 case）', async () => {
      setProbeBehavior({ github: new Error('timeout (aborted)'), gitcode: okProbe() })

      await resolveSourceOrder('auto')

      const outcome = getLastProbeOutcome()
      expect(outcome?.via).toBe('probe')
      expect(outcome?.results.github?.reachable).toBe(false)
      expect(outcome?.results.gitcode?.reachable).toBe(true)
    })

    it('返回值为深拷贝快照（调用方突变不污染内部单值）', async () => {
      setProbeBehavior({})

      await resolveSourceOrder('auto')

      const outcome = getLastProbeOutcome()
      outcome!.results.github!.reachable = false
      outcome!.via = 'proxy-short-circuit'

      const again = getLastProbeOutcome()
      expect(again?.via).toBe('probe')
      expect(again?.results.github?.reachable).toBe(true)
    })

  })

  describe('探测 URL 与 release-sources 域常量同源（R1-U3）', () => {
    it('探测 URL 由 RELEASE_SOURCE_HOSTS 主域下载域派生（单一来源防漂移）', async () => {
      setProbeBehavior({})

      await resolveSourceOrder('auto')

      const urls = upgradeFetchMock.mock.calls.map((call) => call[0])
      expect(urls).toEqual([
        `https://${RELEASE_SOURCE_HOSTS.githubDownload}`,
        `https://${RELEASE_SOURCE_HOSTS.gitcodeDownload}`,
      ])
    })
  })
})
