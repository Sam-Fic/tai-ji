/**
 * services-misc 合并目标 part 12（gated 真实进程层，源：test/mcp-codemode-bundle.test.ts 的
 * mcp-message-handler / mcp-servers-service 节）。
 *
 * 机械合并产物（P5 落盘，bucket B39 part 12）；源 bundle 保持原位不删（清理由收尾任务统一做）。
 * 相对路径已按目标目录深度重算（test/ → src/services/__tests__/）。
 */
import { describe, expect, it, vi } from 'vitest'
import { McpServersService } from '../mcp-servers-service.js'
import type { IMcpServers } from '../ports/mcp-servers.js'
import { McpMessageHandler, type McpHandlerContext } from '../../transport/mcp-message-handler.js'
import type { ClientMessage, McpListResult, McpMutationResult, McpServerEntry, McpServerEntryValue, McpTestHandle } from '@taiji/shared'

// ======================================================================
// ← test/mcp-message-handler.test.ts（helper）
// ======================================================================

const ENTRY = {
  name: 'filesystem',
  value: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-filesystem', '.'] },
}


const CORRUPTION = { filePath: '/data/agent/mcp.json', corruptCopyPath: null }


/** fake port（fake store/probe）：默认全部正常路径形状，按用例覆写单方法。 */
function makeFakePort(overrides: Partial<IMcpServers> = {}): IMcpServers {
  return {
    list: vi.fn(() => ({ servers: [ENTRY], corruption: null, agentDir: '/data/agent' })),
    add: vi.fn(() => ({ ok: true, entry: ENTRY }) as const),
    update: vi.fn(() => ({ ok: true, entry: ENTRY }) as const),
    setEnabled: vi.fn((_name: string, _enabled: boolean) => ({ ok: true, entry: ENTRY }) as const),
    remove: vi.fn(() => ({ ok: true, entry: ENTRY }) as const),
    test: vi.fn((_name: string) => ({ testId: 'test-1' })),
    testCancel: vi.fn((_testId: string) => true),
    ...overrides,
  }
}


function makeHandler(portOverrides: Partial<IMcpServers> = {}) {
  const replies: { id: string | undefined; type: string; payload: unknown }[] = []
  const ctx = {
    send: vi.fn(),
    reply: vi.fn((_ws: unknown, id: string | undefined, type: string, payload: unknown) =>
      replies.push({ id, type, payload })),
    sendError: vi.fn(),
    mcpServersService: new McpServersService(makeFakePort(portOverrides)),
  }
  const handler = new McpMessageHandler(ctx as unknown as McpHandlerContext)
  return { handler, replies, sendError: ctx.sendError }
}


/** 构造 mcp 域请求消息（ClientMessageMap 已登记 payload 形状，构造即类型校验）。 */
function msg<K extends ClientMessage['type']>(type: K, payload: Extract<ClientMessage, { type: K }>['payload'], id = 'm1'): ClientMessage {
  return { type, id, payload } as ClientMessage
}


const WS = {} as never

// ======================================================================
// ← test/mcp-servers-service.test.ts（helper）
// ======================================================================

const ENTRY_m2: McpServerEntry = {
  name: 'filesystem',
  value: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-filesystem', '.'] },
}


/** 损坏错误态样例（S6：filePath 定位与修复入口 + 隔离副本提示）。 */
const CORRUPTION_m2 = { filePath: '/data/agent/mcp.json', corruptCopyPath: null }


/** fake port（fake store/probe）：默认返回正常路径形状，按用例覆写单方法。 */
function makeFakePort_m2(overrides: Partial<IMcpServers> = {}) {
  return {
    list: vi.fn((): McpListResult => ({ servers: [ENTRY_m2], corruption: null, agentDir: '/data/agent' })),
    add: vi.fn((_name: string, _entry: McpServerEntryValue): McpMutationResult => ({ ok: true, entry: ENTRY_m2 })),
    update: vi.fn((_name: string, _entry: McpServerEntryValue): McpMutationResult => ({ ok: true, entry: ENTRY_m2 })),
    setEnabled: vi.fn((_name: string, _enabled: boolean): McpMutationResult => ({ ok: true, entry: ENTRY_m2 })),
    remove: vi.fn((_name: string): McpMutationResult => ({ ok: true, entry: ENTRY_m2 })),
    test: vi.fn((_name: string): McpTestHandle => ({ testId: 'test-1' })),
    testCancel: vi.fn((_testId: string): boolean => true),
    ...overrides,
  }
}

// ======================================================================
// ← test/mcp-message-handler.test.ts（mcp-message-handler 节）
// ======================================================================

describe('mcp-codemode-bundle', () => {
describe('mcp-message-handler', () => {
describe('mcp.* 七命令 handler（分发 + reply 形状）', () => {
  it('mcp.list：分发命中 + reply mcp.list:result 清单透传', async () => {
    const { handler, replies } = makeHandler()
    const handled = await handler.handle(msg('mcp.list', {}), WS)
    expect(handled).toBe(true)
    expect(replies[0]).toEqual({ id: 'm1', type: 'mcp.list:result', payload: { servers: [ENTRY], corruption: null, agentDir: '/data/agent' } })
  })

  it('mcp.list 损坏错误态：payload = { servers: [], corruption }（S6 渲染数据源）', async () => {
    const { handler, replies } = makeHandler({
      list: vi.fn(() => ({ servers: [], corruption: CORRUPTION, agentDir: '/data/agent' })),
    })
    const handled = await handler.handle(msg('mcp.list', {}, 'm2'), WS)
    expect(handled).toBe(true)
    expect(replies[0]).toEqual({
      id: 'm2',
      type: 'mcp.list:result',
      payload: { servers: [], corruption: CORRUPTION, agentDir: '/data/agent' },
    })
  })

  it('mcp.add 正常：payload 解构 { name, entry } 传递 + reply 写后落盘终态信封', async () => {
    const { handler, replies } = makeHandler()
    const handled = await handler.handle(msg('mcp.add', { name: 'filesystem', entry: ENTRY.value }), WS)
    expect(handled).toBe(true)
    expect(replies[0]).toEqual({ id: 'm1', type: 'mcp.add:result', payload: { ok: true, entry: ENTRY } })
  })

  it('mcp.add 损坏拒入：ok:false 信封经 reply 返回，不 sendError 不广播（协议信封语义）', async () => {
    const { handler, replies, sendError } = makeHandler({
      add: vi.fn(() => ({
        ok: false as const,
        error: `mcp.json 已损坏，拒绝写入。文件: ${CORRUPTION.filePath}。请修复或删除该文件后重试。`,
        corruption: CORRUPTION,
      })),
    })
    const handled = await handler.handle(msg('mcp.add', { name: 'x', entry: { command: 'npx' } }), WS)
    expect(handled).toBe(true)
    expect(replies[0]).toMatchObject({
      id: 'm1',
      type: 'mcp.add:result',
      payload: { ok: false, error: expect.stringContaining(CORRUPTION.filePath), corruption: CORRUPTION },
    })
    expect(sendError).not.toHaveBeenCalled()
  })

  it('mcp.update：分发命中 + reply mcp.update:result（D7 合并后生效值由 service 透传）', async () => {
    const { handler, replies } = makeHandler()
    const handled = await handler.handle(msg('mcp.update', { name: 'filesystem', entry: { command: 'node' } }), WS)
    expect(handled).toBe(true)
    expect(replies[0]).toEqual({ id: 'm1', type: 'mcp.update:result', payload: { ok: true, entry: ENTRY } })
  })

  it('mcp.remove：分发命中 + reply mcp.remove:result（entry = 被删条目回显）', async () => {
    const { handler, replies } = makeHandler()
    const handled = await handler.handle(msg('mcp.remove', { name: 'filesystem' }), WS)
    expect(handled).toBe(true)
    expect(replies[0]).toEqual({ id: 'm1', type: 'mcp.remove:result', payload: { ok: true, entry: ENTRY } })
  })

  it('mcp.test：fake probe 被触发（携带目标名）+ reply 异步任务句柄（D3/前提 A4）', async () => {
    const testFn = vi.fn((_name: string) => ({ testId: 'probe-run-9' }))
    const { handler, replies } = makeHandler({ test: testFn })
    const handled = await handler.handle(msg('mcp.test', { name: 'filesystem' }), WS)
    expect(handled).toBe(true)
    expect(testFn).toHaveBeenCalledOnce()
    expect(testFn).toHaveBeenCalledWith('filesystem')
    expect(replies[0]).toEqual({ id: 'm1', type: 'mcp.test:result', payload: { testId: 'probe-run-9' } })
  })

  it('mcp.setEnabled：分发命中 + reply 写后落盘终态信封（§3.1 启停最小语义，专用操作）', async () => {
    const setEnabledFn = vi.fn((_name: string, _enabled: boolean) => ({ ok: true, entry: ENTRY }) as const)
    const { handler, replies } = makeHandler({ setEnabled: setEnabledFn })
    const handled = await handler.handle(msg('mcp.setEnabled', { name: 'filesystem', enabled: false }), WS)
    expect(handled).toBe(true)
    expect(setEnabledFn).toHaveBeenCalledOnce()
    expect(setEnabledFn).toHaveBeenCalledWith('filesystem', false)
    expect(replies[0]).toEqual({ id: 'm1', type: 'mcp.setEnabled:result', payload: { ok: true, entry: ENTRY } })
  })

  it('mcp.testCancel：分发命中 + reply { cancelled }（D3「取消」按钮）', async () => {
    const cancelFn = vi.fn((_testId: string) => true)
    const { handler, replies } = makeHandler({ testCancel: cancelFn })
    const handled = await handler.handle(msg('mcp.testCancel', { testId: 'probe-run-9' }), WS)
    expect(handled).toBe(true)
    expect(cancelFn).toHaveBeenCalledOnce()
    expect(cancelFn).toHaveBeenCalledWith('probe-run-9')
    expect(replies[0]).toEqual({ id: 'm1', type: 'mcp.testCancel:result', payload: { cancelled: true } })
  })

  it('未知 type → 返回 false（unknown_type 兜底不变）', async () => {
    const { handler } = makeHandler()
    // 未知 type 本质是协议外字面量，helper 泛型无法承载（codemode 先例同款 unknown 构造）
    const handled = await handler.handle({ type: 'mcp.reload', id: 'mx', payload: {} } as unknown as ClientMessage, WS)
    expect(handled).toBe(false)
  })
})
});

// ======================================================================
// ← test/mcp-servers-service.test.ts（mcp-servers-service 节）
// ======================================================================

describe('mcp-servers-service', () => {
describe('McpServersService（IMcpServers 组合层）', () => {
  it('list 正常路径：无参调用 + 返回值原样透传', () => {
    const port = makeFakePort_m2()
    const svc = new McpServersService(port)
    const result = svc.list()
    expect(port.list).toHaveBeenCalledOnce()
    expect(result).toEqual({ servers: [ENTRY_m2], corruption: null, agentDir: '/data/agent' })
  })

  it('list 损坏错误态透传：servers 空数组 + corruption 有值（S6 形状，不 throw）', () => {
    const port = makeFakePort_m2({
      list: vi.fn((): McpListResult => ({ servers: [], corruption: CORRUPTION_m2, agentDir: '/data/agent' })),
    })
    const svc = new McpServersService(port)
    const result = svc.list()
    expect(result).toEqual({ servers: [], corruption: CORRUPTION_m2, agentDir: '/data/agent' })
    expect(result.corruption?.filePath).toBe('/data/agent/mcp.json')
  })

  it('add 正常路径：name 与 entry 原样传递给 port + 终态信封透传', () => {
    const port = makeFakePort_m2()
    const svc = new McpServersService(port)
    const entryValue: McpServerEntryValue = { url: 'https://example.com/mcp' }
    const result = svc.add('remote', entryValue)
    expect(port.add).toHaveBeenCalledOnce()
    expect(port.add).toHaveBeenCalledWith('remote', entryValue)
    expect(result).toEqual({ ok: true, entry: ENTRY_m2 })
  })

  it('add 损坏拒入信封透传：ok:false + error 含路径与修复动作 + corruption 携带（S6 fail-fast，不 throw）', () => {
    const rejected: McpMutationResult = {
      ok: false,
      error: `mcp.json 已损坏，拒绝写入。文件: ${CORRUPTION.filePath}。请修复或删除该文件后重试。`,
      corruption: CORRUPTION_m2,
    }
    const port = makeFakePort_m2({ add: vi.fn((): McpMutationResult => rejected) })
    const svc = new McpServersService(port)
    const result = svc.add('x', { command: 'npx' })
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error('unreachable')
    expect(result.error).toContain(CORRUPTION_m2.filePath)
    expect(result.corruption).toEqual(CORRUPTION_m2)
  })

  it('校验错误信封透传：ok:false 且 corruption 缺省（D4 校验类失败形状，与损坏拒入区分）', () => {
    const invalid: McpMutationResult = {
      ok: false,
      error: '服务器名只能包含字母、数字、下划线、连字符。请修改名称后重试。',
    }
    const port = makeFakePort_m2({ add: vi.fn((): McpMutationResult => invalid) })
    const svc = new McpServersService(port)
    const result = svc.add('my server', { command: 'npx' })
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error('unreachable')
    expect(result.corruption).toBeUndefined()
  })

  it('update 正常路径：参数原样传递 + reply 终态条目透传（D7 合并后生效值由 port 产出）', () => {
    const port = makeFakePort_m2()
    const svc = new McpServersService(port)
    const entryValue: McpServerEntryValue = { command: 'node', args: ['server.js'] }
    svc.update('filesystem', entryValue)
    expect(port.update).toHaveBeenCalledWith('filesystem', entryValue)
  })

  it('remove 正常路径：name 传递 + entry 为被删条目回显（port 契约）', () => {
    const port = makeFakePort_m2()
    const svc = new McpServersService(port)
    const result = svc.remove('filesystem')
    expect(port.remove).toHaveBeenCalledWith('filesystem')
    expect(result).toEqual({ ok: true, entry: ENTRY_m2 })
  })

  it('test 异步任务形态：句柄立即返回（testId 非空）+ 触发携带目标名（D3/前提 A4）', () => {
    const port = makeFakePort_m2({ test: vi.fn((_name: string): McpTestHandle => ({ testId: 'probe-run-7' })) })
    const svc = new McpServersService(port)
    const handle = svc.test('filesystem')
    expect(port.test).toHaveBeenCalledOnce()
    expect(port.test).toHaveBeenCalledWith('filesystem')
    expect(handle.testId).toBe('probe-run-7')
  })

  it('setEnabled：参数原样传递给 port + 终态信封透传（§3.1 启停专用操作）', () => {
    const port = makeFakePort_m2()
    const svc = new McpServersService(port)
    const result = svc.setEnabled('filesystem', false)
    expect(port.setEnabled).toHaveBeenCalledOnce()
    expect(port.setEnabled).toHaveBeenCalledWith('filesystem', false)
    expect(result).toEqual({ ok: true, entry: ENTRY_m2 })
  })

  it('testCancel：testId 传递 + 布尔结果原样透传（D3「取消」按钮）', () => {
    const port = makeFakePort_m2({ testCancel: vi.fn((_testId: string): boolean => false) })
    const svc = new McpServersService(port)
    expect(svc.testCancel('probe-run-7')).toBe(false)
    expect(port.testCancel).toHaveBeenCalledOnce()
    expect(port.testCancel).toHaveBeenCalledWith('probe-run-7')
  })
})
});
});
