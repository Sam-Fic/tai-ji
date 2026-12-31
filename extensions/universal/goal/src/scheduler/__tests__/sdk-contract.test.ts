// src/__tests__/sdk-contract.test.ts
//
// SDK 契约测试：验证 pi-scheduler 扩展对 Pi SDK 的消费符合契约。
// 保护本次 PR 修复的 4 个 tool 注册 bug 不回归：
//   1. tool 注册名为 schedule / schedule_control
//   2. tool 有 execute 函数字段（不是 handler/fn）
//   3. execute 是 async function（SDK 期望返回 Promise）
//   4. 错误路径 throw（W4：execute throw → pi-agent-core agent-loop catch 置 isError:true
//      ——pi-agent-core dist/agent-loop.js executePreparedToolCall，1.0.0 实读 catch :581-588；
//      1.0.0 起正常 return 的 isError 也被尊重——:579 isError: result.isError === true，
//      0.84.4 才硬编码 false、return 的错误轮曾被标成功——本包失败恒走 throw，行为不变）
//
// 不导入 SchedulerRuntime 的内部：只通过 index.ts 的 default export 测，
// 保证 tool 注册逻辑的入口契约。
//
// 关键回归点：service 在 session_start 前为 null。execute 通过 getService() 延迟
// 读取——若在 factory 顶层捕获 service! 非空断言，注册时 service 为 null，
// execute 调用会 NPE。此套件验证 session_start 前 execute 优雅 throw 而非 crash。
//
// no-ask-intercept.test.ts 已并入本文件（test-growth files 并簇，main-line added
// test file folded into theme host，2026-12-16）：schedule 拦截 / schedule_control
// 不拦 / 非激活回落三个 describe 原样保留（store mock 与 helper 与宿主同形复用）。

import type { ExtensionAPI, ExtensionContext, Theme } from '@earendil-works/pi-coding-agent'
import {
  isNoAskActive,
  NO_ASK_INTERCEPT_GUIDANCE,
  NO_ASK_INTERCEPT_TEXT,
  NO_ASK_SLOT_KEY,
} from '@zhushanwen/extension-protocol'
import { writeSchedulerStore } from '@zhushanwen/extension-protocol/scheduler-store'
import { afterEach, describe, expect, it, vi } from 'vitest'

// 任务库 FS 哑化：session_start 会推导 store 路径（默认指向真实用户 agentDir）并读盘，
// mock 协议 store 模块使装配零 FS 副作用（missing = 空任务集，等价新 session）。
vi.mock('@zhushanwen/extension-protocol/scheduler-store', () => ({
  schedulerStoreFilePath: () => '/sched-test-store/sess.json',
  readSchedulerStore: () => ({ kind: 'missing' }),
  writeSchedulerStore: vi.fn(),
}))

import schedulerExtension from '../index.js'

/**
 * 构造 mock pi：捕获 registerTool 收到的 tool definition + registerCommand + 事件 handler。
 * sendMessage 为空 vi.fn()，dispatch 路径会调用它但不影响契约断言。
 */
/** 捕获到的 tool definition：只关心我们要断言的字段。 */
interface CapturedTool {
  name: string
  execute: (...args: unknown[]) => Promise<{
    content: { type: string; text: string }[]
    details: unknown
    isError?: boolean
  }>
  handler?: unknown
  fn?: unknown
  [key: string]: unknown
}

function createMockPi(): {
  pi: ExtensionAPI
  tools: CapturedTool[]
  commands: { name: string; opts: Record<string, unknown> }[]
  events: Map<string, (...args: unknown[]) => void>
} {
  const tools: CapturedTool[] = []
  const commands: { name: string; opts: Record<string, unknown> }[] = []
  const events = new Map<string, (...args: unknown[]) => void>()
  const pi = {
    registerTool: (tool: CapturedTool) => tools.push(tool),
    registerCommand: (name: string, opts: Record<string, unknown>) => commands.push({ name, opts }),
    on: (event: string, handler: (...args: unknown[]) => void) => events.set(event, handler),
    sendMessage: vi.fn(),
    appendEntry: vi.fn(),
  } as unknown as ExtensionAPI
  return { pi, tools, commands, events }
}

/**
 * 构造最小 fakeCtx：覆盖 index.ts 在 session_start/refreshWidget 中读到的字段。
 * setWidget 在 session_start 立即调用一次（refreshWidget），故必须存在。
 */
function createFakeCtx(): ExtensionContext {
  return {
    cwd: '/test',
    isIdle: () => true,
    hasPendingMessages: () => false,
    ui: { setWidget: vi.fn() },
    // 快照模式：session_start 时 PiSchedulerBackend 读任务库分片文件恢复任务。
    // fakeCtx 提供固定 sessionId（store mock 返回 missing = 空任务集，等价新 session）。
    sessionManager: {
      getSessionId: () => 'sess-sdk-contract',
      getSessionFile: () => '/test/session.json',
    },
  } as unknown as ExtensionContext
}

// ── no-ask 拦截 helpers（no-ask-intercept.test.ts 并入，2026-12-16 fold）──────
/** 注入 no-ask 谓词 slot（goal 扩展在生产挂闭包，测试直接置函数）。 */
function setNoAsk(active: boolean): void {
  Reflect.set(globalThis, NO_ASK_SLOT_KEY, () => active)
}

/** 装配 + 触发 session_start（service 就绪，等价正常会话），返回 schedule / schedule_control 两工具 */
async function setupStarted() {
  const { pi, tools, events } = createMockPi()
  schedulerExtension(pi)
  const fakeCtx = createFakeCtx()
  await events.get('session_start')!({ type: 'session_start', reason: 'startup' }, fakeCtx)
  const schedule = tools.find((t) => t.name === 'schedule')!
  const control = tools.find((t) => t.name === 'schedule_control')!
  return { schedule, control, fakeCtx }
}

const INTERCEPT_TEXT =
  `${NO_ASK_INTERCEPT_TEXT}\n${NO_ASK_INTERCEPT_GUIDANCE}\n` +
  '全托管下不创建定时任务（无人监督的自唤醒链）；确需定时任务，请说明需求引导用户以 /schedule 命令显式创建。'

afterEach(() => {
  Reflect.deleteProperty(globalThis, NO_ASK_SLOT_KEY)
})

describe('pi-scheduler SDK contract', () => {
  it('registerTool 被调 2 次，name 为 schedule / schedule_control', () => {
    const { pi, tools } = createMockPi()
    schedulerExtension(pi)
    expect(tools).toHaveLength(2)
    expect(tools.map(t => t.name).sort()).toEqual(['schedule', 'schedule_control'])
  })

  it('每个 tool 有 execute 函数字段（不是 handler/fn）—— 本 PR 修的核心 bug', () => {
    const { pi, tools } = createMockPi()
    schedulerExtension(pi)
    for (const tool of tools) {
      expect(typeof tool.execute).toBe('function')
      // 反回归：旧的错误字段名不应存在
      expect(tool.handler).toBeUndefined()
      expect(tool.fn).toBeUndefined()
    }
  })

  // exposure 重划终态锚（C-ext-05，2026-10-23 ADR-0136）：两工具保持 direct 常驻 =
  // 注册时不写 exposure 字段（SDK 缺省 direct，pi-semantics PS-91）——误写 "deferred" 会把
  // 触发入口从模型默认可见集收走（tool_search 才可激活），此处红。
  it('exposure 注册终态：schedule / schedule_control 均 direct 常驻（不写 exposure 字段，SDK 缺省）', () => {
    const { pi, tools } = createMockPi()
    schedulerExtension(pi)
    expect(tools.map(t => t.name).sort()).toEqual(['schedule', 'schedule_control'])
    for (const tool of tools) {
      expect(tool.exposure).toBeUndefined()
    }
  })

  it('每个 tool 有 renderResult 函数成员（C-ext-05）+ 折叠态输出 details.summary 一行', () => {
    const { pi, tools } = createMockPi()
    schedulerExtension(pi)
    for (const tool of tools) {
      expect(typeof tool.renderResult).toBe('function')
      const renderResult = tool.renderResult as (
        result: unknown,
        options: { expanded: boolean },
        theme: Theme,
      ) => { render: (width: number) => string[] }
      const renderTheme = { fg: (_token: string, text: string) => text } as unknown as Theme
      const result = {
        content: [{ type: 'text', text: 'schedule output…' }],
        details: { summary: 'Scheduled reminder in 5m' },
      }
      // Text.render 按宽度 pad，trim 后断言（折叠态 = details.summary 一行）
      const lines = renderResult(result, { expanded: false }, renderTheme).render(400)
      expect(lines.length).toBe(1)
      expect(lines[0].trim()).toBe('Scheduled reminder in 5m')
    }
  })

  it('execute 是 async function', () => {
    const { pi, tools } = createMockPi()
    schedulerExtension(pi)
    for (const tool of tools) {
      // async function 的 constructor 是 AsyncFunction
      expect(tool.execute.constructor.name).toBe('AsyncFunction')
    }
  })

  it('session_start 前 execute throw（runtime 未初始化；W4：pi 只采信 throw）', async () => {
    const { pi, tools, events } = createMockPi()
    schedulerExtension(pi)
    const fakeCtx = createFakeCtx()

    // 不触发 session_start，runtime 仍为 null
    expect(events.get('session_start')).toBeDefined()

    // W4：错误 throw 传播——pi catch 后置 isError:true，文案（含 Error: 前缀格式，R3）进 toolResult
    await expect(
      tools[0]!.execute('call-1', { prompt: 'x', schedule: '5m' }, undefined, undefined, fakeCtx),
    ).rejects.toThrow('Error: Scheduler not initialized: session not started')
  })

  it('session_start 后 execute 正常返回结果', async () => {
    const { pi, tools, events } = createMockPi()
    schedulerExtension(pi)
    const fakeCtx = createFakeCtx()

    // 触发 session_start：runtime 被创建、loadTasks、startScheduler、refreshWidget
    const sessionStart = events.get('session_start')!
    await sessionStart({ type: 'session_start', reason: 'startup' }, fakeCtx)

    const result = await tools[0]!.execute('call-2', { prompt: 'check build', schedule: '5m' }, undefined, undefined, fakeCtx)
    // 正常路径：返回 content（非 isError）
    expect(result.isError).toBeFalsy()
    expect(result.content[0].text).toContain('Task "check build"')
  })

  it('execute 签名兼容 SDK 全签名（5 参数：toolCallId, params, signal, onUpdate, ctx）', async () => {
    const { pi, tools, events } = createMockPi()
    schedulerExtension(pi)
    const fakeCtx = createFakeCtx()
    await events.get('session_start')!({ type: 'session_start', reason: 'startup' }, fakeCtx)

    // 传全 5 参，signal/onUpdate 为 undefined，不应抛
    const result = await tools[0]!.execute('call-full', { prompt: 'x', schedule: '1h' }, undefined, undefined, fakeCtx)
    expect(result.isError).toBeUndefined()
    expect(result.content[0].text).toContain('Task "x"')
  })

  it('handler 业务失败 throw（W4：返回值 isError 被 pi 丢弃，throw 才被采信）', async () => {
    const { pi, tools, events } = createMockPi()
    schedulerExtension(pi)
    const fakeCtx = createFakeCtx()
    await events.get('session_start')!({ type: 'session_start', reason: 'startup' }, fakeCtx)

    // 非法 cron 表达式：U2 六步流预校验（§3.5 第三行）先于 service.create 拦截，
    // throw 可自修复文案（经 index.ts execute catch 包装 'Error: ' 前缀进 toolResult）
    await expect(
      tools[0]!.execute('call-err', { prompt: 'x', schedule: 'invalid-cron-expr-xxx' }, undefined, undefined, fakeCtx),
    ).rejects.toThrow('unrecognized schedule')
  })

  it('schedule_control tool 业务失败同样 throw（W4）', async () => {
    const { pi, tools, events } = createMockPi()
    schedulerExtension(pi)
    const fakeCtx = createFakeCtx()
    await events.get('session_start')!({ type: 'session_start', reason: 'startup' }, fakeCtx)

    // toggle 不存在的 task id：service 返回 TASK_NOT_FOUND → throw message 本体
    const controlTool = tools.find(t => t.name === 'schedule_control')!
    await expect(
      controlTool.execute('call-ctrl', { action: 'toggle', id: 'deadbeef', enabled: false }, undefined, undefined, fakeCtx),
    ).rejects.toThrow('Task deadbeef not found.')
  })

  it('registerCommand 只注册 /schedule 单命令（scheduler 已废弃）', () => {
    const { pi, commands } = createMockPi()
    schedulerExtension(pi)
    const names = commands.map(c => c.name)
    expect(names).toContain('schedule')
    expect(names).not.toContain('scheduler')
  })

  // 事件面收缩（任务库分离）：factory 只注册 session_start / agent_settled /
  // session_shutdown 三个事件——turn_end（IMPORT-FLUSH-GUARD cleanup + ack 安全网）
  // 与 message_start（ack 触发器判别）已随机制退役。
  it('事件注册面：session_start / agent_settled / session_shutdown 三事件，无 turn_end / message_start / session_tree', () => {
    const { pi, events } = createMockPi()
    schedulerExtension(pi)
    const names = [...events.keys()]
    expect(names).toContain('session_start')
    expect(names).toContain('agent_settled')
    expect(names).toContain('session_shutdown')
    expect(names).not.toContain('turn_end')
    expect(names).not.toContain('message_start')
    expect(names).not.toContain('session_tree')
  })
})

// ── execute 组装 details.summary（withScheduleSummary 包装线回归防线）──
// 纯函数（buildScheduleSummary / buildScheduleControlSummary）已被 summary.test.ts 直测；
// 本组护的是 index.ts execute 内的两处组装线（schedule → withScheduleSummary(result,
// buildScheduleSummary(...))；schedule_control → buildScheduleControlSummary 同款）——
// 组装行丢失时 details.summary 缺失，GUI 收起态与 TUI 折叠态双双退化为原始 JSON，此处红。

/** execute 返回的 details 形状（组装线断言面：summary 恒为 string）。 */
interface SummaryDetails {
  summary: unknown
}

describe('execute 组装 details.summary（withScheduleSummary 包装线）', () => {
  /** 装配 → 触发 session_start，返回捕获的两 tool 与事件表。调用方 finally 里 fire session_shutdown 停 tick timer。 */
  async function setupWithSession(): Promise<{
    tools: CapturedTool[]
    events: Map<string, (...args: unknown[]) => void>
    fakeCtx: ExtensionContext
  }> {
    const { pi, tools, events } = createMockPi()
    schedulerExtension(pi)
    const fakeCtx = createFakeCtx()
    await events.get('session_start')!({ type: 'session_start', reason: 'startup' }, fakeCtx)
    return { tools, events, fakeCtx }
  }

  it('schedule 创建 → details.summary = Scheduled "<name>" · every 5m（index.ts schedule 包装线）', async () => {
    const { tools, events, fakeCtx } = await setupWithSession()
    try {
      const tool = tools.find(t => t.name === 'schedule')!
      const result = await tool.execute('call-sum-1', { prompt: 'check build', schedule: '5m' }, undefined, undefined, fakeCtx)
      // 期望文案锚点：summary.test.ts 直测口径（interval 规格化 every 5m + en-US）
      expect((result.details as SummaryDetails).summary).toBe('Scheduled "check build" · every 5m')
    } finally {
      await events.get('session_shutdown')?.()
    }
  })

  it('schedule_control list → details.summary = Listed N tasks（index.ts schedule_control 包装线）', async () => {
    const { tools, events, fakeCtx } = await setupWithSession()
    try {
      // 先建 1 个任务，list 计数才有非零区分度
      const scheduleTool = tools.find(t => t.name === 'schedule')!
      await scheduleTool.execute('call-sum-2', { prompt: 'standup', schedule: '5m' }, undefined, undefined, fakeCtx)

      const controlTool = tools.find(t => t.name === 'schedule_control')!
      const result = await controlTool.execute('call-sum-3', { action: 'list' }, undefined, undefined, fakeCtx)
      expect((result.details as SummaryDetails).summary).toBe('Listed 1 tasks')
    } finally {
      await events.get('session_shutdown')?.()
    }
  })
})

// ══════════════════ no-ask-intercept.test.ts 并入区（E24/F21，2026-12-16 fold）══════════════════
//
// no-ask 全托管拦截 SDK 契约单测：schedule 工具 execute 顶部单点拦截——agent 自建
// 定时任务形成无人监督的自唤醒链（ADR-0190 白名单④限定用户显式创建），激活时不建
// 任务、固定中文文案正常返回（软拦截：非 throw / 非 error）；schedule_control 不拦
// （查询/停用非自建链）；非激活回落原直建路径。

// ── ① 激活：schedule 软拦截 ────────────────────────────

describe('no-ask 激活：schedule 拦截（E24/F21）', () => {
  it('激活 → 固定文案正常返回（details.summary 置位），不建任务、不触 service', async () => {
    // fold 语义适配（2026-12-16）：与宿主 describe 同文件共享 store mock 的调用历史
    // （宿主用例的 session_start 装配会写快照）——断言前清历史，保持「本用例装配 + execute
    // 流程零写入」的原语义。
    vi.mocked(writeSchedulerStore).mockClear()
    setNoAsk(true)
    expect(isNoAskActive()).toBe(true)
    const { schedule } = await setupStarted()

    const res = await schedule.execute('call-1', { prompt: 'check build', schedule: '5m' }, undefined, undefined, createFakeCtx())

    // 软拦截：正常返回（非 throw / 非 error——不进工具报错审计），文案 = 单源原文 + 本点行动指引
    expect(res.isError).toBeFalsy()
    expect(res.content[0].text).toBe(INTERCEPT_TEXT)
    expect(res.details).toEqual({ summary: NO_ASK_INTERCEPT_TEXT })
    // 不建任务：拦截在 getService/handleSchedule 之前，任务库零写入
    expect(writeSchedulerStore).not.toHaveBeenCalled()
  })
})

// ── ② 计划内不拦点：schedule_control 不拦 ──────────────

describe('no-ask 激活：schedule_control 不拦（查询/停用非自建链）', () => {
  it('激活 + schedule_control list → 正常查询路径返回，无拦截文案', async () => {
    setNoAsk(true)
    const { control } = await setupStarted()

    const res = await control.execute('call-1', { action: 'list' }, undefined, undefined, createFakeCtx())

    expect(res.isError).toBeFalsy()
    expect(res.content[0].text).toBe('No scheduled tasks.')
    expect(res.content[0].text).not.toContain(NO_ASK_INTERCEPT_TEXT)
  })
})

// ── ③ 非激活：回落原直建路径 ──────────────────────────

describe('no-ask 非激活：schedule 回落原直建路径（fail-open）', () => {
  it('slot 显式 false → 照常建任务，details.summary 为任务摘要（非拦截形状）', async () => {
    setNoAsk(false)
    const { schedule } = await setupStarted()

    const res = await schedule.execute('call-1', { prompt: 'check build', schedule: '5m' }, undefined, undefined, createFakeCtx())

    expect(res.isError).toBeFalsy()
    expect(res.content[0].text).toContain('Task "check build"')
    const details = res.details as { summary?: string }
    expect(details.summary).toBeTruthy()
    expect(details.summary).not.toBe(NO_ASK_INTERCEPT_TEXT)
    // 建任务落盘：store 写入被触达（原路径副作用未变）
    expect(writeSchedulerStore).toHaveBeenCalled()
  })

  it('slot 缺席（goal 扩展被禁用）→ 同样 fail-open 建任务', async () => {
    // 不注入 slot：isNoAskActive 读缺席 slot 且无 SUBAGENT env → false
    expect(isNoAskActive()).toBe(false)
    const { schedule } = await setupStarted()

    const res = await schedule.execute('call-2', { prompt: 'ping', schedule: '1h' }, undefined, undefined, createFakeCtx())

    expect(res.content[0].text).toContain('Task "ping"')
  })
})
