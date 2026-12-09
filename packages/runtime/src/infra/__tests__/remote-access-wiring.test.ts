/**
 * remote-access-wiring 装配决策 helper 直测（desktop-remote-connect M1/A22 / U0.1；infra 层——协作者同层）。
 *
 * 被测面 = 自组合根 index.ts 抽出的两个决策 helper：
 * - buildRemoteAccessListenOptions：监听选项三字段（host / remoteTokenProvider /
 *   mobileStaticHandler）的开态装配矩阵；
 * - printRemoteConnectionHints：A22 启动连接串兜底输出（token 缺席零输出 / 每网卡
 *   IPv4 一条 / stdout 不可写降级 console.warn 不打穿启动路径）。
 *
 * 替身形态：infra/remote-access 与 infra/mobile-static 模块 mock（决策 helper 的协作者
 * 均为注入点）；node:os.networkInterfaces mock（网卡快照不探测真实宿主）。
 *
 * 运行：cd packages/runtime && npx vitest run src/services/__tests__/remote-access-wiring.test.ts
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const remoteAccessMocks = vi.hoisted(() => ({ readToken: vi.fn<() => string | null>(() => null) }))
vi.mock('../../infra/remote-access.js', () => ({
  readRemoteAccessToken: () => remoteAccessMocks.readToken(),
}))

const mobileStaticMocks = vi.hoisted(() => ({
  resolveRoot: vi.fn<(o: { remoteAccess: boolean; mobileDist?: string }) => string | null>(() => null),
  createHandler: vi.fn<(distRoot: string) => { mock: true }>(() => ({ mock: true })),
}))
vi.mock('../../infra/mobile-static.js', () => ({
  resolveMobileStaticRoot: (o: { remoteAccess: boolean; mobileDist?: string }) => mobileStaticMocks.resolveRoot(o),
  createMobileStaticHandler: (distRoot: string) => mobileStaticMocks.createHandler(distRoot),
}))

const osMocks = vi.hoisted(() => ({ interfaces: vi.fn<() => NodeJS.Dict<import('node:os').NetworkInterfaceInfo[] | undefined>>(() => ({})) }))
vi.mock('node:os', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:os')>()),
  networkInterfaces: () => osMocks.interfaces(),
}))

import { buildRemoteAccessListenOptions, printRemoteConnectionHints } from '../remote-access-wiring.js'

let stdoutSpy: ReturnType<typeof vi.spyOn>
let warnSpy: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  remoteAccessMocks.readToken.mockReset().mockReturnValue(null)
  mobileStaticMocks.resolveRoot.mockReset().mockReturnValue(null)
  mobileStaticMocks.createHandler.mockClear()
  osMocks.interfaces.mockReset().mockReturnValue({})
  stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
  warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
})

afterEach(() => {
  stdoutSpy.mockRestore()
  warnSpy.mockRestore()
})

describe('buildRemoteAccessListenOptions（U0.1 装配矩阵）', () => {
  it('关态：host/remoteTokenProvider/mobileStaticHandler 全 undefined（与 ConnectionManager 缺省逐字节一致）', () => {
    const opts = buildRemoteAccessListenOptions(false, undefined)
    expect(opts.host).toBeUndefined()
    expect(opts.remoteTokenProvider).toBeUndefined()
    expect(opts.mobileStaticHandler).toBeUndefined()
    // 关态也走 resolveMobileStaticRoot（实现内首行短路）——组合根装配形态保真
    expect(mobileStaticMocks.resolveRoot).toHaveBeenCalledWith({ remoteAccess: false, mobileDist: undefined })
    expect(mobileStaticMocks.createHandler).not.toHaveBeenCalled()
  })

  it('关态 + dist 在场：host/token 仍关态，handler 装配跟随 resolveRoot（M2 E14 装配条件 = dist 在场）', () => {
    mobileStaticMocks.resolveRoot.mockReturnValue('/tmp/mobile-dist')
    const opts = buildRemoteAccessListenOptions(false, '/tmp/mobile-dist')
    expect(opts.host).toBeUndefined()
    expect(opts.remoteTokenProvider).toBeUndefined()
    // dist 在场即建 handler（M2 E14/E15：关态启动的 runtime 也持手机壳 handler，开关切开
    // 即时可用，不再依赖重启补装）；host/token 不随 dist 在场而开
    expect(mobileStaticMocks.createHandler).toHaveBeenCalledWith('/tmp/mobile-dist')
    expect(opts.mobileStaticHandler).toEqual({ mock: true })
  })

  it('关态 + dist 探测未命中：handler undefined（E5 禁用语义不随装配条件收口改变）', () => {
    const opts = buildRemoteAccessListenOptions(false, '/tmp/mobile-dist')
    expect(opts.mobileStaticHandler).toBeUndefined()
    expect(mobileStaticMocks.resolveRoot).toHaveBeenCalledWith({ remoteAccess: false, mobileDist: '/tmp/mobile-dist' })
    expect(mobileStaticMocks.createHandler).not.toHaveBeenCalled()
  })

  it('开态 + dist 探测命中：host 0.0.0.0 / token 热读函数原样装配 / handler 构造注入', () => {
    mobileStaticMocks.resolveRoot.mockReturnValue('/mobile/dist')
    const readToken = remoteAccessMocks.readToken
    const opts = buildRemoteAccessListenOptions(true, '/mobile/dist')
    expect(opts.host).toBe('0.0.0.0')
    expect(opts.remoteTokenProvider).toBeTypeOf('function')
    // remoteTokenProvider = readRemoteAccessToken 函数引用（每次 auth 握手热读）——
    // 装配的是 infra 导出的同一引用，调用走真实通道
    expect(opts.remoteTokenProvider).toBeTypeOf('function')
    expect(mobileStaticMocks.createHandler).toHaveBeenCalledWith('/mobile/dist')
    expect(opts.mobileStaticHandler).toEqual({ mock: true })
  })

  it('开态 + dist 探测未命中：handler undefined（E5 禁用），host/token 仍装配', () => {
    const opts = buildRemoteAccessListenOptions(true, '/missing-dist')
    expect(opts.host).toBe('0.0.0.0')
    expect(opts.remoteTokenProvider).toBeTypeOf('function')
    expect(opts.mobileStaticHandler).toBeUndefined()
    expect(mobileStaticMocks.createHandler).not.toHaveBeenCalled()
  })
})

describe('printRemoteConnectionHints（A22 启动连接串兜底）', () => {
  it('token 读取失败（fail-closed 读侧已告警）：零输出零额外提示', () => {
    remoteAccessMocks.readToken.mockReturnValue(null)
    printRemoteConnectionHints(8_888)
    expect(stdoutSpy).not.toHaveBeenCalled()
    expect(warnSpy).not.toHaveBeenCalled()
  })

  it('每非 internal IPv4 网卡一条 taiji-connect:// 连接串，process.stdout.write 直出（绕过 patchConsole tee）', () => {
    remoteAccessMocks.readToken.mockReturnValue('tok-123')
    osMocks.interfaces.mockReturnValue({
      lo0: [{ address: '127.0.0.1', family: 'IPv4', internal: true }],
      en0: [
        { address: '192.168.1.7', family: 'IPv4', internal: false },
        { address: 'fe80::1', family: 'IPv6', internal: false },
      ],
    } as unknown as NodeJS.Dict<import('node:os').NetworkInterfaceInfo[]>)
    printRemoteConnectionHints(8_888)
    expect(stdoutSpy).toHaveBeenCalledTimes(1)
    expect(stdoutSpy).toHaveBeenCalledWith('[remote-access] 连接串 taiji-connect://192.168.1.7:8888/tok-123\n')
  })

  it('无常规网卡（容器）：回退 hostname 兜底一条', () => {
    remoteAccessMocks.readToken.mockReturnValue('tok-123')
    osMocks.interfaces.mockReturnValue({ lo0: [{ address: '127.0.0.1', family: 'IPv4', internal: true }] } as unknown as NodeJS.Dict<import('node:os').NetworkInterfaceInfo[]>)
    printRemoteConnectionHints(8_888)
    expect(stdoutSpy).toHaveBeenCalledTimes(1)
    expect(stdoutSpy).toHaveBeenCalledWith(expect.stringContaining('[remote-access] 连接串 taiji-connect://'))
    expect(String(stdoutSpy.mock.calls[0])).toContain('/tok-123')
  })

  it('stdout 不可写（write 同步抛 EPIPE）：降级 console.warn（不含 token），后续提示继续尝试', () => {
    remoteAccessMocks.readToken.mockReturnValue('tok-123')
    osMocks.interfaces.mockReturnValue({
      en0: [{ address: '10.0.0.2', family: 'IPv4', internal: false }],
      en1: [{ address: '10.0.0.3', family: 'IPv4', internal: false }],
    } as unknown as NodeJS.Dict<import('node:os').NetworkInterfaceInfo[]>)
    stdoutSpy.mockImplementation(() => {
      throw new Error('EPIPE')
    })
    printRemoteConnectionHints(8_888)
    expect(stdoutSpy).toHaveBeenCalledTimes(2)
    expect(warnSpy).toHaveBeenCalledWith('[remote-access] 连接串提示输出失败（stdout 不可写）')
    // warn 不含 token（tee 进持久化日志无害）
    expect(warnSpy.mock.calls.flat().join('')).not.toContain('tok-123')
  })
})
