// remote-link-lan-merged.test.ts —— electron-main-test 簇合并产物（test-growth gate 并簇：
// 默认档收集 45 → 44，回到 files +1 阈值内）。共同被测业务模块：`remote-link/lan-discovery.ts`
// （desktop-remote-connect M2 B 期局域网扫描面）与 `remote-link/loopback-control.ts`
// （M2 E11 回环控制连接）。
// mock 相容：两来源均无 vi.mock 模块替换——lan-discovery 用例内的 fetch 替身经
// stubGlobal 装卸（finally 还原），loopback-control 真 ws server 起在 port 0（零模块
// mock、零 fs），合并不产生跨套件 mock 污染。顶层正文按来源模块 describe 纯前缀分节，
// it 层名零改动。
//
// 来源：
//   - test/lan-discovery.test.ts（23 用例，skip 0）
//   - test/loopback-control.test.ts（6 用例，skip 0）
//
// lan-discovery 覆盖：探测范围计算（/24 全段 254 主机 × 端口、/16 大网段收敛本机 /24、
// /22 整段、回环排除、多网卡去重）、/health 响应判定（taiji 门 / 畸形 JSON / 字段形状
// 降级 / 版本未知归 -1 安全侧）、载荷预算（64KB 上界：声明头快拒 / 实际字节复核 /
// 边界不误杀）与码点截断（自报字段 128 码点上限，emoji 不劈代理对）、扫描执行器
// （注入 targets + probe：命中回调与结果序、失败目标过滤、abort 中断 fail-visible、
// 并发上限、耗时字段）。网络面全部注入替身（probe 不出真网；judgeTaijiHealth 直接喂
// 字符串样本）。默认探针接线用例临时替换 globalThis.fetch（仍不出真网：stub 永不应答，
// 靠 deadline abort 收束）。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AddressInfo, Server } from 'node:http'
import { createServer } from 'node:http'
import type { NetworkInterfaceInfo } from 'node:os'
import { WebSocketServer, WebSocket, type RawData } from 'ws'
import { REMOTE_PROTOCOL_VERSION, REMOTE_REMOTE_ACCESS_ACK_FRAME_TYPE, REMOTE_REMOTE_ACCESS_FRAME_TYPE } from '@taiji/shared'
import type { DiscoveredHost } from '@taiji/shared'
import {
  lanScanTargets,
  lanSelfAddresses,
  judgeTaijiHealth,
  scanLanHosts,
  type HealthProbe,
  type ProbeTarget,
} from '../remote-link/lan-discovery.js'
import { sendRuntimeRemoteAccessFrame } from '../remote-link/loopback-control.js'

// ── 来源 1：test/lan-discovery.test.ts ──────────────────────────────────

/** 构造一张假 IPv4 网卡条目（os.networkInterfaces 条目形状的同构替身）。 */
function nic(address: string, netmask: string, internal = false): NetworkInterfaceInfo {
  return { address, netmask, family: 'IPv4', mac: '00:00:00:00:00:00', internal, cidr: null }
}

/** 本机地址 192.168.1.20/24 的一张网卡。 */
const HOME_NIC = { eth0: [nic('192.168.1.20', '255.255.255.0')] }

describe('lanScanTargets（探测范围计算）', () => {
  it('/24 网段：254 可用主机 × 端口窗口，不含网络/广播地址', () => {
    const targets = lanScanTargets(HOME_NIC, 3210, 3219)
    expect(targets).toHaveLength(254 * 10)
    const ips = new Set(targets.map((t) => t.ip))
    expect(ips.has('192.168.1.0')).toBe(false)
    expect(ips.has('192.168.1.255')).toBe(false)
    expect(ips.has('192.168.1.1')).toBe(true)
    expect(ips.has('192.168.1.254')).toBe(true)
    // 每主机 10 个端口
    expect(targets.filter((t) => t.ip === '192.168.1.1')).toHaveLength(10)
    expect(targets.every((t) => t.port >= 3210 && t.port <= 3219)).toBe(true)
  })

  it('/16 大网段：收敛到本机所在 /24（不整扫 65k 段）', () => {
    const big = { eth0: [nic('10.1.2.3', '255.255.0.0')] }
    const targets = lanScanTargets(big, 3210, 3210)
    const ips = new Set(targets.map((t) => t.ip))
    expect(ips.size).toBe(254)
    expect(ips.has('10.1.2.1')).toBe(true)
    expect(ips.has('10.1.2.254')).toBe(true)
    expect(ips.has('10.1.3.1')).toBe(false)
    expect(ips.has('10.1.1.254')).toBe(false)
  })

  it('/22 网段：整网段扫描（1022 主机，前缀阈值含 /22）', () => {
    const seg = { eth0: [nic('192.168.4.77', '255.255.252.0')] }
    const targets = lanScanTargets(seg, 3210, 3210)
    expect(new Set(targets.map((t) => t.ip)).size).toBe(1022)
    // 网段 192.168.4.0/22：范围 4.1-7.254
    const ips = new Set(targets.map((t) => t.ip))
    expect(ips.has('192.168.4.1')).toBe(true)
    expect(ips.has('192.168.7.254')).toBe(true)
    expect(ips.has('192.168.8.1')).toBe(false)
    expect(ips.has('192.168.3.254')).toBe(false)
  })

  it('回环 / 内部接口排除；畸形地址按原样单点处理', () => {
    const nics = {
      lo0: [nic('127.0.0.1', '255.0.0.0', true)],
      utun: [nic('100.64.0.5', '255.255.255.255')],
    }
    const targets = lanScanTargets(nics, 3210, 3210)
    // /32（单地址掩码）：网络=本机、广播=本机，无主机位 → 0 目标
    expect(targets).toHaveLength(0)
  })

  it('多网卡同网段：目标去重不重复探测', () => {
    const two = {
      en0: [nic('192.168.1.20', '255.255.255.0')],
      en1: [nic('192.168.1.21', '255.255.255.0')],
    }
    const targets = lanScanTargets(two, 3210, 3219)
    expect(new Set(targets.map((t) => `${t.ip}:${t.port}`)).size).toBe(targets.length)
    expect(targets).toHaveLength(254 * 10)
  })
})

describe('lanSelfAddresses（本机地址集）', () => {
  it('只收非回环 IPv4；回环与 IPv6 排除', () => {
    const self = lanSelfAddresses({
      en0: [nic('192.168.1.20', '255.255.255.0'), nic('127.0.0.1', '255.0.0.0', true)],
      utun: [{ address: '::1', netmask: 'ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff', family: 'IPv6', mac: '', internal: true, cidr: null }],
    })
    expect(self.has('192.168.1.20')).toBe(true)
    expect(self.has('127.0.0.1')).toBe(false)
    expect(self.size).toBe(1)
  })
})

describe('judgeTaijiHealth（响应判定，不可信输入）', () => {
  it('app=taiji + 字段齐全：按自报字段返回', () => {
    const body = JSON.stringify({ status: 'ok', uptime: 1, app: 'taiji', hostname: 'mac-mini', appVersion: '0.13.12', protocolVersion: 1 })
    expect(judgeTaijiHealth(body, false)).toEqual({ hostname: 'mac-mini', appVersion: '0.13.12', protocolVersion: 1, isSelf: false })
  })

  it('非 taiji / 非 JSON / 非对象响应：null（不列结果）', () => {
    expect(judgeTaijiHealth(JSON.stringify({ status: 'ok' }), false)).toBeNull()
    expect(judgeTaijiHealth('not json', false)).toBeNull()
    expect(judgeTaijiHealth('42', false)).toBeNull()
    expect(judgeTaijiHealth('null', false)).toBeNull()
    expect(judgeTaijiHealth('<html>router</html>', false)).toBeNull()
  })

  it('字段形状降级：hostname/appVersion 非 string 归空串，protocolVersion 非有限数归 -1（安全侧需升级）', () => {
    const body = JSON.stringify({ app: 'taiji', hostname: 42, appVersion: null, protocolVersion: 'x' })
    expect(judgeTaijiHealth(body, true)).toEqual({ hostname: '', appVersion: '', protocolVersion: -1, isSelf: true })
  })

  it('系统列（B-④）：自报 platform/osVersion 时逐字透传', () => {
    const body = JSON.stringify({ app: 'taiji', hostname: 'mac-mini', appVersion: '0.14.0', protocolVersion: 1, platform: 'darwin', osVersion: '23.4.0' })
    expect(judgeTaijiHealth(body, false)).toEqual({
      hostname: 'mac-mini', appVersion: '0.14.0', protocolVersion: 1, isSelf: false, platform: 'darwin', osVersion: '23.4.0',
    })
  })

  it('系统列（B-④）：缺 platform/osVersion 的老版本主机不拒判，字段缺省（渲染侧跳过该列）', () => {
    const body = JSON.stringify({ app: 'taiji', hostname: 'old-box', appVersion: '0.11.16', protocolVersion: 0 })
    const judged = judgeTaijiHealth(body, false)
    expect(judged).not.toBeNull()
    expect(judged!.hostname).toBe('old-box')
    expect(judged!.platform).toBeUndefined()
    expect(judged!.osVersion).toBeUndefined()
  })

  it('系统列（B-④）：platform/osVersion 非 string 按缺失处理，不补造也不拒判', () => {
    const body = JSON.stringify({ app: 'taiji', protocolVersion: 1, platform: 42, osVersion: null })
    const judged = judgeTaijiHealth(body, false)
    expect(judged).not.toBeNull()
    expect(judged!.platform).toBeUndefined()
    expect(judged!.osVersion).toBeUndefined()
  })

  it('载荷预算（C6-3）：超长 hostname 判定后截断 128 字符，不进结果行全串', () => {
    const huge = 'h'.repeat(16 * 1024 * 1024)
    const body = JSON.stringify({ app: 'taiji', hostname: huge, appVersion: '0.13.12', protocolVersion: 1 })
    const judged = judgeTaijiHealth(body, false)
    expect(judged).not.toBeNull()
    expect(judged!.hostname.length).toBe(128)
    expect(judged!.appVersion).toBe('0.13.12')
  })

  it('载荷预算（DR-6）：emoji 长串按码点截断——不劈代理对，产出有效串', () => {
    // 128 码点 emoji（每码点 = 2 个 UTF-16 码元）+ 尾部半对填充：slice 码元截断会把
    // 最后一个 emoji 劈成孤立低代理（无效串），码点截断产出完整 emoji 序列
    const emojiName = '🖥️'.repeat(200)
    const body = JSON.stringify({ app: 'taiji', hostname: emojiName, appVersion: '0.13.12', protocolVersion: 1 })
    const judged = judgeTaijiHealth(body, false)
    expect(judged).not.toBeNull()
    expect(Array.from(judged!.hostname).length).toBe(128)
    // 截断点不落在代理对中间：无孤立代理（高代理后必跟低代理）
    const chars = Array.from(judged!.hostname)
    expect(chars.every((c) => !/[\uD800-\uDBFF]$/.test(c) || /[\uDC00-\uDFFF]/.test(c.slice(1)))).toBe(true)
    // 有效性冒烟：无 lone surrogate（encodeURI 对无效串会抛 URIError）
    expect(() => encodeURI(judged!.hostname)).not.toThrow()
  })
})

describe('scanLanHosts（执行器：注入 targets + probe）', () => {
  const SELF = new Set(['192.168.1.20'])

  function okBody(hostname = 'host-a', protocolVersion = 1): string {
    return JSON.stringify({ status: 'ok', app: 'taiji', hostname, appVersion: '0.13.12', protocolVersion })
  }

  function probeMap(responses: Map<string, { status?: number; body?: string }>): { probe: HealthProbe; seen: Set<string> } {
    const seen = new Set<string>()
    return {
      seen,
      probe: async (url) => {
        seen.add(url)
        const r = responses.get(url)
        if (r === undefined) throw new Error('ECONNREFUSED')
        return new Response(r.body ?? '', { status: r.status ?? 200 })
      },
    }
  }

  function targetsOf(...pairs: Array<[string, number]>): ProbeTarget[] {
    return pairs.map(([ip, port]) => ({ ip, port }))
  }

  it('命中：onHost 回调 + 结果序一致；本机地址标 isSelf', async () => {
    const { probe } = probeMap(new Map([
      ['http://192.168.1.1:3210/health', { body: okBody('router-taiji') }],
      ['http://192.168.1.20:3210/health', { body: okBody('self') }],
    ]))
    const pushed: DiscoveredHost[] = []
    const result = await scanLanHosts({
      portStart: 3210,
      portEnd: 3210,
      targets: targetsOf(['192.168.1.1', 3210], ['192.168.1.20', 3210], ['192.168.1.99', 3210]),
      selfAddresses: SELF,
      probe,
      onHost: (h) => pushed.push(h),
    })
    expect(result.hosts).toEqual([
      { host: '192.168.1.1', port: 3210, hostname: 'router-taiji', appVersion: '0.13.12', protocolVersion: 1, isSelf: false },
      { host: '192.168.1.20', port: 3210, hostname: 'self', appVersion: '0.13.12', protocolVersion: 1, isSelf: true },
    ])
    expect(pushed).toEqual(result.hosts)
    expect(result.durationMs).toBeGreaterThanOrEqual(0)
  })

  it('失败与阴性目标过滤：连接拒绝 / 非 200 / 非 taiji 响应都不列结果', async () => {
    const { probe } = probeMap(new Map([
      ['http://10.0.0.2:3210/health', { status: 404, body: 'nope' }],
      ['http://10.0.0.3:3210/health', { body: JSON.stringify({ app: 'nginx' }) }],
    ]))
    const result = await scanLanHosts({
      portStart: 3210,
      portEnd: 3210,
      targets: targetsOf(['10.0.0.1', 3210], ['10.0.0.2', 3210], ['10.0.0.3', 3210]),
      selfAddresses: new Set(),
      probe,
    })
    expect(result.hosts).toEqual([])
  })

  it('并发上限：同时不超过 concurrency 个在途探针', async () => {
    let inFlight = 0
    let maxInFlight = 0
    const probe: HealthProbe = async (url) => {
      inFlight++
      maxInFlight = Math.max(maxInFlight, inFlight)
      await new Promise((r) => setTimeout(r, 5))
      inFlight--
      return new Response(okBody(), { status: 200 })
    }
    const targets = Array.from({ length: 50 }, (_, i) => ({ ip: `10.0.0.${i + 1}`, port: 3210 }))
    const result = await scanLanHosts({ portStart: 3210, portEnd: 3210, targets, selfAddresses: new Set(), probe, concurrency: 8 })
    expect(maxInFlight).toBeLessThanOrEqual(8)
    expect(result.hosts).toHaveLength(50)
  })

  it('外部 abort：在途探针被中断、未完成目标不领取、promise reject（fail-visible）', async () => {
    const controller = new AbortController()
    let probes = 0
    const probe: HealthProbe = async (url) => {
      probes++
      controller.abort()
      await new Promise((r) => setTimeout(r, 20))
      return new Response(okBody(), { status: 200 })
    }
    const targets = targetsOf(['10.0.0.1', 3210], ['10.0.0.2', 3210], ['10.0.0.3', 3210])
    await expect(scanLanHosts({
      portStart: 3210,
      portEnd: 3210,
      targets,
      selfAddresses: new Set(),
      probe,
      signal: controller.signal,
      concurrency: 1,
    })).rejects.toThrow('lan scan aborted')
    // 并发 1：首个探针 abort 后不再领取后续目标（无并发第二扫描 pile-up）
    expect(probes).toBe(1)
  })

  it('目标为空：直接完成零结果（空表单点扫描不报错）', async () => {
    const probe = vi.fn()
    const result = await scanLanHosts({ portStart: 3210, portEnd: 3210, targets: [], selfAddresses: new Set(), probe })
    expect(result.hosts).toEqual([])
    expect(probe).not.toHaveBeenCalled()
  })

  it('载荷预算（C2-F1）：响应体超 64KB 上界拒判不列结果（实际字节数复核路径）', async () => {
    const bigJson = JSON.stringify({ app: 'taiji', hostname: 'bloated', appVersion: '0', protocolVersion: 1, pad: 'x'.repeat(64 * 1024) })
    expect(bigJson.length).toBeGreaterThan(64 * 1024)
    const { probe, seen } = probeMap(new Map([
      ['http://192.168.1.1:3210/health', { body: bigJson }],
    ]))
    const result = await scanLanHosts({ portStart: 3210, portEnd: 3210, targets: targetsOf(['192.168.1.1', 3210]), probe, selfAddresses: SELF })
    // 探针发生了（网络可达事实），但判定被上界拦截：不列结果、不触发 onHost
    expect(seen.has('http://192.168.1.1:3210/health')).toBe(true)
    expect(result.hosts).toEqual([])
  })

  it('载荷预算（C2-F1）：声明头超界快路径拒判（content-length > 64KB，不读 body 即拒）', async () => {
    const seen = new Set<string>()
    const probe: HealthProbe = async (url) => {
      seen.add(url)
      return new Response(okBody('tiny'), { status: 200, headers: { 'content-length': String(16 * 1024 * 1024) } })
    }
    const result = await scanLanHosts({ portStart: 3210, portEnd: 3210, targets: targetsOf(['192.168.1.1', 3210]), probe, selfAddresses: SELF })
    expect(seen.size).toBe(1)
    expect(result.hosts).toEqual([])
  })

  it('载荷预算边界：恰在上界内（< 64KB）的正常 taiji 响应照常列出（上界不误杀）', async () => {
    const nearLimit = JSON.stringify({ app: 'taiji', hostname: 'host-a', appVersion: '0.13.12', protocolVersion: 1, pad: 'x'.repeat(60 * 1024) })
    expect(nearLimit.length).toBeLessThan(64 * 1024)
    const { probe } = probeMap(new Map([
      ['http://192.168.1.1:3210/health', { body: nearLimit }],
    ]))
    const result = await scanLanHosts({ portStart: 3210, portEnd: 3210, targets: targetsOf(['192.168.1.1', 3210]), probe, selfAddresses: SELF })
    expect(result.hosts).toHaveLength(1)
    expect(result.hosts[0]?.hostname).toBe('host-a')
  })

  it('默认探针接线（A-01 回归锚）：deadline 经 RequestInit.signal 传入 fetch，到期真 abort', async () => {
    // 捕获型 fetch 替身：记录 (url, init)，永不主动应答，仅在 init.signal abort 时 reject
    // （fetch 真实语义）。若 signal 被传进参数位被静默丢弃（旧 bug：fetch(url, AbortSignal)），
    // init.signal 为 undefined、stub 永不 reject，扫描由下方 2s 守卫判红。
    const captured: Array<{ url: string; init: unknown }> = []
    const stubFetch = ((url: string, init?: RequestInit) => {
      captured.push({ url: String(url), init })
      return new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal!.reason))
      })
    }) as typeof fetch
    vi.stubGlobal('fetch', stubFetch)
    let guard: ReturnType<typeof setTimeout> | undefined
    try {
      const result = await Promise.race([
        scanLanHosts({
          portStart: 3210,
          portEnd: 3210,
          targets: targetsOf(['10.9.8.7', 3210]),
          selfAddresses: new Set(),
          probeTimeoutMs: 50,
        }),
        new Promise<never>((_, reject) => {
          guard = setTimeout(() => reject(new Error('扫描未在 deadline 后收束：signal 未被传入 fetch 的 RequestInit（A-01 回归）')), 2000)
        }),
      ])
      // deadline 到期 → stub 因 abort reject → probeOne 按阴性目标收束，不列结果
      expect(result.hosts).toEqual([])
      expect(captured).toHaveLength(1)
      expect(captured[0]!.url).toBe('http://10.9.8.7:3210/health')
      // signal 必须在 init.signal 上（RequestInit 形态），不是位置参数
      const init = captured[0]!.init
      expect(init).toBeTypeOf('object')
      expect(init).not.toBeInstanceOf(AbortSignal)
      const signal = (init as RequestInit).signal
      expect(signal).toBeInstanceOf(AbortSignal)
      // AbortSignal.timeout 已挂且到期兑现：扫描收束后该信号必然已 aborted
      expect(signal?.aborted).toBe(true)
    } finally {
      if (guard !== undefined) clearTimeout(guard)
      vi.unstubAllGlobals()
    }
  })
})

// ── 来源 2：test/loopback-control.test.ts ───────────────────────────────

const TOKEN = 'f'.repeat(64)

/** server 侧 hostInfo（handshakeOnce 校验的完整形态）。 */
function fakeHostInfo(): Record<string, unknown> {
  return {
    hostname: 'test-host',
    platform: 'darwin',
    osVersion: '24.0.0',
    appVersion: '9.9.9-test',
    protocolVersion: REMOTE_PROTOCOL_VERSION,
    runtimeId: 'test-runtime-id',
    startedAt: Date.now() - 1000,
    uptime: 1,
  }
}

interface ServerBehavior { // oe-exempt:20261210:test:mock server 行为注入桩（逐用例变化的测试夹具，非抽象接口）
  /** auth 成功后、收 rebind 帧前推送的杂帧（广播先行形态）。 */
  broadcastBeforeAck?: unknown
  /** rebind 帧的应答（ack 载荷或 null = 不回执直接断开）。 */
  ackPayload: Record<string, unknown> | null
}

const openedServers: Server[] = []

async function startMockServer(behavior: ServerBehavior): Promise<number> {
  const httpServer = createServer()
  const wss = new WebSocketServer({ server: httpServer })
  wss.on('connection', (ws: WebSocket) => {
    ws.on('message', (data: RawData) => {
      const frame = JSON.parse(String(data)) as { type: string; id?: string }
      if (frame.type === 'auth') {
        ws.send(JSON.stringify({ type: 'auth.result', payload: { ok: true, runtimeId: 'test-runtime-id', hostInfo: fakeHostInfo() } }))
        return
      }
      if (frame.type === REMOTE_REMOTE_ACCESS_FRAME_TYPE) {
        if (behavior.broadcastBeforeAck !== undefined) {
          ws.send(JSON.stringify(behavior.broadcastBeforeAck))
        }
        if (behavior.ackPayload !== null) {
          ws.send(JSON.stringify({ type: REMOTE_REMOTE_ACCESS_ACK_FRAME_TYPE, id: frame.id, payload: behavior.ackPayload }))
        } else {
          ws.close()
        }
      }
    })
  })
  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve))
  openedServers.push(httpServer)
  return (httpServer.address() as AddressInfo).port
}

describe('loopback-control（M2 E11 回环控制连接）', () => {
  beforeEach(() => {
    openedServers.length = 0
  })

  afterEach(async () => {
    for (const server of openedServers.reverse()) {
      await new Promise<void>((resolve) => server.close(() => resolve()))
      wssCleanup()
    }
    openedServers.length = 0
  })

  /** server 侧 wss 引用登记（close httpServer 即随 wss 释放；此处仅显式占位防 lint 未用告警）。 */
  function wssCleanup(): void { /* httpServer.close 已覆盖 */ }

  it('happy path：ack ok:true bound=lan 原样返回', async () => {
    const port = await startMockServer({ ackPayload: { ok: true, bound: 'lan' } })
    const ack = await sendRuntimeRemoteAccessFrame(port, TOKEN, true)
    expect(ack).toEqual({ ok: true, bound: 'lan' })
  })

  it('ack ok:false：detail 原样透传（不吞 server 侧失败原因）', async () => {
    const port = await startMockServer({ ackPayload: { ok: false, bound: 'lan', detail: 'listen failed: EACCES' } })
    const ack = await sendRuntimeRemoteAccessFrame(port, TOKEN, true)
    expect(ack).toEqual({ ok: false, bound: 'lan', detail: 'listen failed: EACCES' })
  })

  it('auth 后广播先行：非目标帧被跳过，ack 仍按 id 命中', async () => {
    const port = await startMockServer({
      broadcastBeforeAck: { type: 'session.snapshot', payload: { sessionId: 's1' } },
      ackPayload: { ok: true, bound: 'loopback' },
    })
    const ack = await sendRuntimeRemoteAccessFrame(port, TOKEN, false)
    expect(ack).toEqual({ ok: true, bound: 'loopback' })
  })

  it('server 无回执先断开：closed 分类抛出', async () => {
    const port = await startMockServer({ ackPayload: null })
    await expect(sendRuntimeRemoteAccessFrame(port, TOKEN, true)).rejects.toThrow(/关闭了控制连接/)
  })

  it('ack 载荷畸形（缺 bound）：protocol-error 抛出', async () => {
    const port = await startMockServer({ ackPayload: { ok: true } })
    await expect(sendRuntimeRemoteAccessFrame(port, TOKEN, true)).rejects.toThrow(/载荷形态异常/)
  })

  it('端口不可达（runtime 未运行）：连接层失败抛出（R3 帧不可达形态）', async () => {
    // port 0 没有监听者：连接即拒（ECONNREFUSED 族）
    await expect(sendRuntimeRemoteAccessFrame(0, TOKEN, true)).rejects.toThrow()
  })
})
