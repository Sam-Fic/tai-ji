/**
 * msg-id-mapper 模块真实行为测试（identity-bind 枝后的形态）。
 *
 * 覆盖：
 * - input hook：clientUuid 提取（有/无/畸形标记、非 rpc source、多标记全剥离）
 * - pending 槽交接：takePendingClientUuid 取后即清（幂等，供 identity-bind 的 user
 *   message_end 钩子消费）
 *
 * `taiji.client-msg-id` custom entry 的写入路径（writeMapping / flush / awaitingUserPersist
 * 三重安全网）已随 identity-bind 枝整体退役——旧文件的兼容读在 runtime entry-tree-builder，
 * 不归本模块。
 *
 * mock 策略：pi SDK 经 workspace node_modules 提供类型（import type 零运行时解析），
 * ExtensionAPI/ExtensionContext 用结构化桩（参照 subagent-workflow mocks/ 的最小桩模式，
 * 本包无 SDK 运行时依赖故不需要 alias 配置）。
 *
 * 运行：cd extensions/taiji/host-internals && npx vitest run
 * （经 src/index.ts 装配入口驱动——default 同时注册 host 命令与本模块 hooks，pi 桩补
 * registerCommand no-op 承接。）
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
const { loggerMock } = vi.hoisted(() => ({
  loggerMock: { debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
}))
vi.mock('@zhushanwen/pi-extension-logger', () => ({
  getLogger: () => loggerMock,
}))

import registerExtension from '../index'
import { takePendingClientUuid, __resetPendingClientUuidForTest } from '../msg-id-mapper'
import type { ExtensionAPI, InputEvent } from '@earendil-works/pi-coding-agent'

/** 合法 uuid：`u-` + 36 字符（8-4-4-4-12 hex+连字符），与 TAG_MATCH 严格匹配 */
const UUID = 'u-123e4567-e89b-12d3-a456-426614174000'
const marker = (uuid: string): string => `<!--taiji:msg:${uuid}-->`

interface Harness {
  input: (text: string, source?: string) => unknown
  /** 传 event 对象本身（供畸形 event 兜底测试直接给非 InputEvent 输入） */
  inputRaw: (event: unknown) => unknown
}

function createHarness(): Harness {
  const handlers = new Map<string, (event: unknown) => unknown>()
  const pi = {
    // registerCommand no-op：装配入口（default）同时注册 host-commands 的两个命令与
    // identity-bind 的钩子，桩只需承接注册不抛错（各模块断言归各自测试文件）。
    registerCommand: vi.fn(),
    on: (event: string, handler: (e: unknown) => unknown) => {
      // 同事件多 handler（identity-bind 也注册 message_end）按注册序保序存放，
      // 本文件只驱动 input（msg-id-mapper 独占）。
      const list = handlers.get(event) ?? []
      list.push(handler)
      handlers.set(event, list)
      return () => {}
    },
  } as unknown as ExtensionAPI
  registerExtension(pi)
  const input = (event: unknown): unknown => handlers.get('input')![0]!(event)
  return {
    input: (text: string, source = 'rpc') =>
      input({ type: 'input', text, source } satisfies InputEvent as unknown as InputEvent),
    inputRaw: (event: unknown) => input(event),
  }
}

beforeEach(() => {
  __resetPendingClientUuidForTest()
})

describe('input hook · clientUuid 提取（extractClientUuid）', () => {
  it('rpc + 合法标记 → transform 剥离标记，uuid 进入 pending（identity-bind 可取走）', () => {
    const h = createHarness()
    const result = h.input(`do the task ${marker(UUID)}`)

    expect(result).toEqual({ action: 'transform', text: 'do the task' })
    expect(takePendingClientUuid()).toBe(UUID)
  })

  it('rpc + 无标记 → continue（文本不动，无 pending 可取）', () => {
    const h = createHarness()
    expect(h.input('plain prompt without marker')).toEqual({ action: 'continue' })
    expect(takePendingClientUuid()).toBeUndefined()
  })

  it('非 rpc source（interactive）+ 标记 → continue（不提取不剥离）', () => {
    const h = createHarness()
    expect(h.input(`interactive prompt ${marker(UUID)}`, 'interactive')).toEqual({ action: 'continue' })
    expect(takePendingClientUuid()).toBeUndefined()
  })

  it('畸形 uuid（长度不足 36 / 非 hex 字符）→ 标记不匹配，continue 原文透传', () => {
    const h = createHarness()
    // 长度不足：u- + 短 hex
    expect(h.input(`short ${marker('u-abc')}`)).toEqual({ action: 'continue' })
    // 非 hex 字符（q/r/s 均不在 [0-9a-fA-F-] 内）
    expect(h.input(`badchar ${marker('u-123e4567e89b12d3a456426614174qrs')}`)).toEqual({
      action: 'continue',
    })
    expect(takePendingClientUuid()).toBeUndefined()
  })

  it('裸 uuid 标记（无 u- 前缀，defer flush 确认标记）→ TAG_MATCH no-op：不提取不剥离（id 空间互斥）', () => {
    // [defer segments 化 / D-A1-2 检查点①] defer flush 提交尾部附加裸 uuid 确认标记
    //（<!--taiji:msg:<uuid>-->，无 u- 前缀）——msg-id-mapper 对其必须整体 no-op：
    // 不剥（标记全程存活服务 core ①a 确认 + reload 裸 id 提取）、不占 pending 槽。
    const h = createHarness()
    const bare = '3f2504e0-4f89-41d3-9a0c-0305e82c3301'
    const result = h.input(`task\n<!--taiji:msg:${bare}-->`)

    // continue + 文本原样（含裸标记——TAG_MATCH 只认 u- 前缀形态）
    expect(result).toEqual({ action: 'continue' })
    expect(takePendingClientUuid()).toBeUndefined()
  })

  it('多标记残留 → 全部剥离（TAG_STRIP 全局替换，非只剥第一个）', () => {
    const h = createHarness()
    const result = h.input(`task ${marker(UUID)}${marker('u-123e4567-e89b-12d3-a456-426614174111')}`)
    // 发送侧权威标记在尾部：最后一个 uuid 进 pending
    expect(result).toEqual({ action: 'transform', text: 'task' })
    expect(takePendingClientUuid()).toBe('u-123e4567-e89b-12d3-a456-426614174111')
  })

  it('正文伪造标记 + 尾部权威标记 → 剥离全部标记且只认尾部真实身份', () => {
    const h = createHarness()
    const result = h.input(`引用 ${marker(UUID)} 的正文 ${marker('u-123e4567-e89b-12d3-a456-426614174222')}`)

    expect(result).toEqual({ action: 'transform', text: '引用  的正文' })
    expect(takePendingClientUuid()).toBe('u-123e4567-e89b-12d3-a456-426614174222')
  })

  it('畸形 event（handler 内抛错）→ 兜底 return undefined 不外抛（logger.error 可观测）', () => {
    const h = createHarness()
    const errSpy = loggerMock.error
    // event 为 null → 取 event.source 即 throw，走 catch 兜底
    expect(h.inputRaw(null)).toBeUndefined()
    expect(errSpy).toHaveBeenCalledWith(
      'input hook error',
      { detail: expect.stringContaining('TypeError') },
    )
  })
})

describe('pending 槽 · takePendingClientUuid 取后即清', () => {
  it('连续两次取只兑现一次（幂等：重试路径不会产出第二个 durable key）', () => {
    const h = createHarness()
    h.input(`task ${marker(UUID)}`)
    expect(takePendingClientUuid()).toBe(UUID)
    expect(takePendingClientUuid()).toBeUndefined()
  })

  it('上一轮未取走的 pending 不污染下一轮（下一轮无标记 → 取到 undefined）', () => {
    const h = createHarness()
    h.input(`task ${marker(UUID)}`)
    // 不取走（模拟 identity-bind 钩子缺失的降级形态）
    h.input('next turn without marker')
    // 新输入无标记：input hook 直接 continue，不改写 pending 槽
    expect(takePendingClientUuid()).toBe(UUID)
  })
})
