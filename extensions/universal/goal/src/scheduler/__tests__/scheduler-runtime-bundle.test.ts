// scheduler-runtime-bundle.test.ts —— scheduler 集成池合并产物（integration-merge batch-small-a）。
// 共同被测业务模块：SchedulerRuntime 装配链（backend.js / commands.js / service.js / i18n.js，
// 三源共享 MockSchedulerBackend + SchedulerRuntime 同一模块图）。mock 相容：全簇零 vi.mock。
// 顶层正文按来源文件 describe 纯前缀分节，it 层名零改动。
//
// 来源：
//   - src/__tests__/backend.test.ts（7 用例，skip 0）
//   - src/__tests__/commands.test.ts（23 用例，skip 0）
//   - src/__tests__/service.test.ts（34 用例，skip 0）
//
// 未并入（任务书 4→1 剔除，mock 硬冲突）：widget-push.test.ts 维持独立——其文件级
// vi.mock('@zhushanwen/extension-protocol/scheduler-store') 全量替换（writeSchedulerStore
// 变 no-op、readSchedulerStore 返回 stub），而本文件 PiSchedulerBackend describe 的
// persistTasks → loadTasks 真 FS 往返断言经 backend.ts:5-6 真实 import 该模块，并入即碎
// （batch-small-a §4.2「三件不用该模块」与实际 import 图不符，按任务预案剔除）。

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import type { ExtensionCommandContext } from '@earendil-works/pi-coding-agent'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { MockSchedulerBackend } from './mock-backend.js'
import { PiSchedulerBackend } from '../backend.js'
import { registerScheduleCommand } from '../commands.js'
import { dictionaryKeys, readUiLocale, renderResult, renderTaskLine, SERVICE_MESSAGE_KEYS, t } from '../i18n.js'
import { SchedulerRuntime } from '../runtime.js'
import { SchedulerService } from '../service.js'
import type { ScheduledTask } from '../types.js'

// ────────────────────────────────────────────────────
// 来源：backend.test.ts
// ────────────────────────────────────────────────────

/** 构造 base task。 */
function makeTask(overrides: Partial<ScheduledTask> = {}): ScheduledTask {
  return {
    id: 'aaa',
    name: 'test',
    prompt: 'p',
    kind: 'recurring',
    schedule: { mode: 'interval', intervalMs: 60000 },
    enabled: true,
    createdAt: 0,
    nextRunAt: 100,
    runCount: 0,
    history: [],
    ...overrides,
  }
}

describe('MockSchedulerBackend', () => {
  it('records deliverDispatch calls', async () => {
    const backend = new MockSchedulerBackend()
    await backend.deliverDispatch(
      { content: 'hi', customType: 'pi-scheduler:dispatched', display: true },
      { deliverAs: 'steer', triggerTurn: true },
      'aaa:1000',
    )
    expect(backend.sentMessages).toHaveLength(1)
    expect(backend.sentMessages[0]!.msg).toEqual({
      content: 'hi',
      customType: 'pi-scheduler:dispatched',
      display: true,
    })
    expect(backend.sentMessages[0]!.opts).toEqual({ deliverAs: 'steer', triggerTurn: true })
    expect(backend.sentMessages[0]!.idempotencyKey).toBe('aaa:1000')
  })

  it('records persistTasks calls and throws injected persistError', () => {
    const backend = new MockSchedulerBackend()
    const tasks = [makeTask()]

    backend.persistTasks(tasks)
    expect(backend.persistedSnapshots).toHaveLength(1)
    expect(backend.persistedSnapshots[0]).toBe(tasks)

    // persistError 注入：persistTasks 抛该错（落盘失败语义——错误必须能传到调用栈供 runtime 捕获）
    backend.persistError = new Error('disk full')
    expect(() => backend.persistTasks(tasks)).toThrow('disk full')
  })

  it('now() returns injected nowValue or Date.now()', () => {
    const backend = new MockSchedulerBackend()
    expect(Math.abs(backend.now() - Date.now())).toBeLessThan(1000)
    backend.nowValue = 123456
    expect(backend.now()).toBe(123456)
  })

  // ── TC2：new SchedulerRuntime(mockBackend) 可注入单测，零 FS ──

  it('TC2: SchedulerRuntime with MockSchedulerBackend constructs and dispatches via mock', async () => {
    const backend = new MockSchedulerBackend()
    // 构造不抛错（无需 cwd/pi/store mock）
    const runtime = new SchedulerRuntime(backend)
    const task = await runtime.addTask('probe', { mode: 'interval', intervalMs: 60000 })
    expect(task).toBeDefined()
    // addTask 后全量快照落盘一次（mock 记录，零 FS）
    expect(backend.persistedSnapshots).toHaveLength(1)
    expect(backend.persistedSnapshots[0]!.map(t => t.id)).toEqual([task.id])

    await runtime.dispatchTask(task)

    // dispatch 消息走 mock backend，含 task.prompt
    expect(backend.sentMessages).toHaveLength(1)
    expect(backend.sentMessages[0]!.msg.content).toBe('probe')
    expect(backend.sentMessages[0]!.msg.customType).toBe('pi-scheduler:dispatched')
  })
})

// ── PiSchedulerBackend 真实 FS 行为（任务库快照读写；store 纯函数行为在
//    extension-protocol store.test.ts 全量覆盖，此处只测 backend 装配委托）──

describe('PiSchedulerBackend', () => {
  let dir: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sched-backend-'))
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  function makeBackend(sessionFile?: string): PiSchedulerBackend {
    const storePath = join(dir, 'w', 'sess-1.json')
    const ctx = {
      sessionManager: {
        getSessionFile: () => sessionFile,
      },
    }
    // pi 只在 port 缺席兜底路径用到 sendMessage；本组用例不触发 dispatch
    return new PiSchedulerBackend(ctx, { sendMessage: async () => {} }, storePath)
  }

  it('loadTasks：文件不存在 → 空任务集（新 session 正常路径）', () => {
    const backend = makeBackend()
    expect(backend.loadTasks()).toEqual([])
  })

  it('persistTasks → loadTasks 往返：任务集等值（sessionFile 冗余入快照）', () => {
    const backend = makeBackend('/sessions/s1.jsonl')
    const tasks = [makeTask(), makeTask({ id: 'bbb', pending: true })]
    backend.persistTasks(tasks)

    const loaded = backend.loadTasks()
    expect(loaded.map(t => t.id)).toEqual(['aaa', 'bbb'])
    expect(loaded[0]).toEqual(makeTask())
    // pending 运行时标记被写入口剥离
    expect(loaded[1]!.pending).toBeUndefined()

    const raw = JSON.parse(
      readFileSync(join(dir, 'w', 'sess-1.json'), 'utf-8'),
    ) as { sessionFile?: string }
    expect(raw.sessionFile).toBe('/sessions/s1.jsonl')
  })

  it('persistTasks：--no-session（sessionFile undefined）快照省略该字段', () => {
    const backend = makeBackend(undefined)
    backend.persistTasks([])
    const raw = JSON.parse(
      readFileSync(join(dir, 'w', 'sess-1.json'), 'utf-8'),
    ) as Record<string, unknown>
    expect('sessionFile' in raw).toBe(false)
  })
})

// ────────────────────────────────────────────────────
// 来源：commands.test.ts
// ────────────────────────────────────────────────────

// MockSchedulerBackend 零 FS 副作用，无需 mock store.js。

interface CommandOpts { // oe-exempt:20261205:framework:测试夹具契约（类型契约先行，单实现常态）
  description: string
  handler: (args: string, ctx: ExtensionCommandContext) => Promise<void>
  getArgumentCompletions: (prefix: string) => unknown
}

interface MockCtx { // oe-exempt:20261205:framework:测试夹具契约（类型契约先行，单实现常态）
  ctx: ExtensionCommandContext
  notify: ReturnType<typeof vi.fn>
}

function createMockPi(): { pi: unknown; commands: Map<string, CommandOpts> } {
  const commands = new Map<string, CommandOpts>()
  const pi = {
    registerCommand: (name: string, opts: CommandOpts) => {
      commands.set(name, opts)
    },
  }
  return { pi, commands }
}

function createMockCtx(mode = 'rpc'): MockCtx {
  const notify = vi.fn()
  const ctx = { mode, hasUI: true, ui: { notify } } as unknown as ExtensionCommandContext
  return { ctx, notify }
}

describe('/schedule command（子命令路由 + 补全 + 错误通道）', () => {
  let service: SchedulerService
  let commands: Map<string, CommandOpts>
  let commandOpts: CommandOpts

  function register(getService: () => SchedulerService | null = () => service): void {
    const mockPi = createMockPi()
    commands = mockPi.commands
    registerScheduleCommand(mockPi.pi as never, getService)
    commandOpts = commands.get('schedule')!
  }

  beforeEach(() => {
    vi.clearAllMocks()
    const backend = new MockSchedulerBackend()
    service = new SchedulerService(new SchedulerRuntime(backend), () => backend.now())
    register()
  })

  // ── 注册：/schedule 单命令（scheduler 旧名已废弃，不注册） ──

  it('注册 /schedule 单命令（无 scheduler 旧名）', () => {
    expect(commands.has('schedule')).toBe(true)
    expect(commands.has('scheduler')).toBe(false)
    const opts = commands.get('schedule')!
    expect(opts.handler).toBe(commandOpts.handler)
    expect(opts.getArgumentCompletions).toBe(commandOpts.getArgumentCompletions)
    // description 走 L2 词典（注册期静态；u-p2b 接线，不再持英文常量）
    expect(commandOpts.description).toBe(renderResult('command.description', {}, readUiLocale()))
    expect(commandOpts.description).not.toBe('')
  })

  // ── 子命令路由：list ──

  it('list：空列表 → notify info（词典渲染，非英文 message 回退）', async () => {
    const { ctx, notify } = createMockCtx()
    await commandOpts.handler('list', ctx)
    expect(notify).toHaveBeenCalledWith('No scheduled tasks', 'info')
    // 证伪英文回退串（service.message 带句点）→ 证明经 messageKey 词典通道
    expect(notify.mock.calls[0]![0]).not.toBe('No scheduled tasks.')
  })

  it('list：格式化任务行（含 schedule 与名称）', async () => {
    await service.create('check build', '5m')
    const { ctx, notify } = createMockCtx()
    await commandOpts.handler('list', ctx)
    expect(notify.mock.calls[0]![0]).toContain('check build')
    expect(notify.mock.calls[0]![0]).toContain('every 5m')
    expect(notify.mock.calls[0]![1]).toBe('info')
  })

  it('list：disabled 任务标记 ○', async () => {
    const created = await service.create('paused task', '5m')
    await service.toggle(created.data!.task.id, false)
    const { ctx, notify } = createMockCtx()
    await commandOpts.handler('list', ctx)
    expect(notify.mock.calls[0]![0]).toContain('○')
  })

  // ── 子命令路由：on / off ──

  it('off：停用任务（notify info）', async () => {
    const created = await service.create('test', '5m')
    const { ctx, notify } = createMockCtx()
    await commandOpts.handler(`off ${created.data!.task.id}`, ctx)
    expect(service.runtime.getTask(created.data!.task.id)?.enabled).toBe(false)
    expect(notify).toHaveBeenCalledWith(expect.stringContaining('disabled'), 'info')
  })

  it('on：启用任务', async () => {
    const created = await service.create('test', '5m')
    await service.toggle(created.data!.task.id, false)
    const { ctx, notify } = createMockCtx()
    await commandOpts.handler(`on ${created.data!.task.id}`, ctx)
    expect(service.runtime.getTask(created.data!.task.id)?.enabled).toBe(true)
    expect(notify).toHaveBeenCalledWith(expect.stringContaining('enabled'), 'info')
  })

  it('off/on 缺 id → usage + notify error', async () => {
    for (const keyword of ['off', 'on']) {
      const { ctx, notify } = createMockCtx()
      await commandOpts.handler(keyword, ctx)
      expect(notify).toHaveBeenCalledWith(`Usage: /schedule ${keyword} <id>`, 'error')
    }
  })

  it('off 未知 id → not found（service message 同源）', async () => {
    const { ctx, notify } = createMockCtx()
    await commandOpts.handler('off deadbeef', ctx)
    expect(notify).toHaveBeenCalledWith('Task deadbeef not found', 'error')
  })

  // ── 子命令路由：rm ──

  it('rm：删除任务', async () => {
    const created = await service.create('test', '5m')
    const { ctx, notify } = createMockCtx()
    await commandOpts.handler(`rm ${created.data!.task.id}`, ctx)
    expect(service.runtime.getTask(created.data!.task.id)).toBeUndefined()
    expect(notify).toHaveBeenCalledWith(expect.stringContaining('deleted'), 'info')
  })

  it('rm 缺 id → usage + error；未知 id → not found + error', async () => {
    const { ctx, notify } = createMockCtx()
    await commandOpts.handler('rm', ctx)
    expect(notify).toHaveBeenCalledWith('Usage: /schedule rm <id>', 'error')
    await commandOpts.handler('rm deadbeef', ctx)
    expect(notify).toHaveBeenCalledWith('Task deadbeef not found', 'error')
  })

  // ── 子命令路由：run ──

  it('run：立即执行任务', async () => {
    const created = await service.create('test', '5m')
    const { ctx, notify } = createMockCtx()
    await commandOpts.handler(`run ${created.data!.task.id}`, ctx)
    expect(service.runtime.getTask(created.data!.task.id)?.runCount).toBe(1)
    expect(notify).toHaveBeenCalledWith(expect.stringContaining('executed'), 'info')
  })

  it('run 缺 id → usage + error；未知 id → not found + error', async () => {
    const { ctx, notify } = createMockCtx()
    await commandOpts.handler('run', ctx)
    expect(notify).toHaveBeenCalledWith('Usage: /schedule run <id>', 'error')
    await commandOpts.handler('run deadbeef', ctx)
    expect(notify).toHaveBeenCalledWith('Task deadbeef not found', 'error')
  })

  // ── notify severity 分级 ──

  it('notify severity：成功 info / 失败 error（list 成功 vs 未知 id 失败）', async () => {
    const ok = createMockCtx()
    await commandOpts.handler('list', ok.ctx)
    expect(ok.notify).toHaveBeenCalledWith(expect.any(String), 'info')

    const bad = createMockCtx()
    await commandOpts.handler('off deadbeef', bad.ctx)
    expect(bad.notify).toHaveBeenCalledWith(expect.any(String), 'error')
  })

  // ── 错误通道：service 未初始化 ──

  it('service null：rpc → notify error（throw 在 rpc 被静默丢弃，不能依赖）', async () => {
    const mockPi = createMockPi()
    registerScheduleCommand(mockPi.pi as never, () => null)
    const { ctx, notify } = createMockCtx('rpc')
    await mockPi.commands.get('schedule')!.handler('list', ctx)
    expect(notify).toHaveBeenCalledWith('Scheduler not initialized: session not started.', 'error')
  })

  it('service null：json → 原样 throw（stderr 是唯一可见通道）', async () => {
    const mockPi = createMockPi()
    registerScheduleCommand(mockPi.pi as never, () => null)
    const { ctx } = createMockCtx('json')
    await expect(mockPi.commands.get('schedule')!.handler('list', ctx))
      .rejects.toThrow('Scheduler not initialized: session not started.')
  })

  // ── 原型链键不误路由 ──

  it('constructor/toString/__proto__ 不被当子命令（Map 只查自身键）：json 模式落入创建分支 throw', async () => {
    for (const key of ['constructor', 'toString', '__proto__']) {
      const { ctx } = createMockCtx('json')
      await expect(commandOpts.handler(key, ctx)).rejects.toThrow('No interactive form')
    }
  })

  // ── getArgumentCompletions ──

  it('补全：空前缀列子命令（list/on/off/rm/run），once/cron 直建补全已退役', () => {
    const completions = commandOpts.getArgumentCompletions('') as Array<{ label: string }>
    const labels = completions.map(c => c.label)
    expect(labels).toEqual(['list', 'on', 'off', 'rm', 'run'])
    expect(labels).not.toContain('once')
    expect(labels).not.toContain('cron')
  })

  it('补全：按前缀过滤子命令', () => {
    const completions = commandOpts.getArgumentCompletions('r') as Array<{ label: string }>
    const labels = completions.map(c => c.label)
    expect(labels).toContain('rm')
    expect(labels).toContain('run')
    expect(labels).not.toContain('list')
  })

  it('补全：on/off/rm/run 之后补全任务 id（description = name · schedule）', async () => {
    const created = await service.create('mytask', '5m')
    const task = created.data!.task
    const completions = commandOpts.getArgumentCompletions(`on ${task.id.slice(0, 2)}`) as Array<{ label: string; description: string }>
    const hit = completions.find(c => c.label === task.id)
    expect(hit).toBeDefined()
    expect(hit!.description).toContain('mytask')
    expect(hit!.description).toContain('every 5m')
  })

  it('补全：service 缺失且前缀 2 token → null', () => {
    const mockPi = createMockPi()
    registerScheduleCommand(mockPi.pi as never, () => null)
    expect(mockPi.commands.get('schedule')!.getArgumentCompletions('on abcdef12')).toBeNull()
  })
})

// ── L2 词典渲染端到端（locale 通道 → notify / getArgumentCompletions）──
// 写 `<dataDir>/ui-preferences.json` = zh-CN，验证「renderResult(messageKey, params, locale)」
// 两处消费者（子命令 toast / 任务 id 补全 description）都跟随当前 locale（u-p2b 接线验收：
// notify 走词典渲染 + getArgumentCompletions 传 locale）。
describe('/schedule L2 词典渲染（zh-CN locale 通道）', () => {
  const original = process.env.TAIJI_AGENT_DATA_DIR
  const dirs: string[] = []
  let service: SchedulerService
  let commandOpts: CommandOpts

  afterEach(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    dirs.length = 0
    if (original === undefined) delete process.env.TAIJI_AGENT_DATA_DIR
    else process.env.TAIJI_AGENT_DATA_DIR = original
  })

  beforeEach(async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sched-cmd-i18n-'))
    dirs.push(dir)
    writeFileSync(
      join(dir, 'ui-preferences.json'),
      JSON.stringify({ v: 1, locale: 'zh-CN', updatedAt: 0 }),
    )
    process.env.TAIJI_AGENT_DATA_DIR = dir

    const backend = new MockSchedulerBackend()
    service = new SchedulerService(new SchedulerRuntime(backend), () => backend.now())
    const mockPi = createMockPi()
    registerScheduleCommand(mockPi.pi as never, () => service)
    commandOpts = mockPi.commands.get('schedule')!
  })

  it('list 空列表：notify 走中文词典（非英文 message）', async () => {
    const { ctx, notify } = createMockCtx()
    await commandOpts.handler('list', ctx)
    expect(notify).toHaveBeenCalledWith('没有定时任务', 'info')
    expect(notify.mock.calls[0]![0]).not.toBe('No scheduled tasks.')
  })

  it('off 缺 id：usage 走中文词典', async () => {
    const { ctx, notify } = createMockCtx()
    await commandOpts.handler('off', ctx)
    expect(notify).toHaveBeenCalledWith('用法：/schedule off <id>', 'error')
  })

  it('getArgumentCompletions 任务 id 补全：description 的 formatSchedule 传当前 locale', async () => {
    const created = await service.create('mytask', '5m')
    const task = created.data!.task
    const completions = commandOpts.getArgumentCompletions(`on ${task.id.slice(0, 2)}`) as Array<{
      label: string
      description: string
    }>
    const hit = completions.find(c => c.label === task.id)
    expect(hit).toBeDefined()
    expect(hit!.description).toContain('每 5 分钟')
    expect(hit!.description).not.toContain('every 5m')
  })
})

// ────────────────────────────────────────────────────
// 来源：service.test.ts
// ────────────────────────────────────────────────────

describe('SchedulerService', () => {
  let service: SchedulerService
  let backend: MockSchedulerBackend

  beforeEach(() => {
    backend = new MockSchedulerBackend()
    // 固定时间避免 clock-boundary flake：formatRelativeTime 内部读 Date.now()，
    // 两次读之间的延迟可能导致 "in 1h" 变成 "in 59m"。
    backend.nowValue = Date.now()
    service = new SchedulerService(new SchedulerRuntime(backend), () => backend.now())
  })

  describe('create', () => {
    it('creates task with duration and returns full summary', async () => {
      const result = await service.create('check build', '5m')
      expect(result.success).toBe(true)
      expect(result.message).toContain('Task "check build"')
      expect(result.message).toContain('every 5m')
      expect(result.message).toContain('Next 5 runs:')
      expect(result.data!.task.schedule).toEqual({ mode: 'interval', intervalMs: 300000 })
      expect(result.data!.nextRuns).toHaveLength(5)
      // TC-RECURRING-NO-REGRESS：recurring 回显仍为 5 行编号 run 行（编号列表不变）
      const runLines = result.message.split('\n').filter(l => /^\s+\d+\./.test(l))
      expect(runLines).toHaveLength(5)
    })

    // TC-ONCE-ECHO：once 任务回显仅 1 条 run 行（单行内联，无编号列表）
    it('TC-ONCE-ECHO: once task echoes single run line without numbered list', async () => {
      const result = await service.create('git pull', '1h', { kind: 'once' })
      expect(result.success).toBe(true)
      expect(result.message).toContain('once in 1h')
      expect(result.message).not.toContain('Next 5 runs:')
      expect(result.message).toContain('Next run: in 1h')
      // 无编号 run 行（once 单行内联）
      expect(result.message).not.toMatch(/^\s+\d+\./m)
      // nextRuns 数据同步裁剪
      expect(result.data!.nextRuns).toHaveLength(1)
    })

    // TC-NOW-INJECT：create 用注入的 now 源（backend.now()）而非 Date.now()
    it('TC-NOW-INJECT: create uses injected now source', async () => {
      const fixedNow = Date.now()
      const injectBackend = new MockSchedulerBackend()
      injectBackend.nowValue = fixedNow
      const nowService = new SchedulerService(new SchedulerRuntime(injectBackend), () => injectBackend.now())
      const result = await nowService.create('one shot', '1h', { kind: 'once' })
      expect(result.data!.nextRuns[0]).toBe(fixedNow + 3_600_000)
      expect(result.message).toContain('in 1h')
    })

    it('creates cron task', async () => {
      const result = await service.create('standup', '0 9 * * 1-5')
      expect(result.success).toBe(true)
      expect(result.data!.task.schedule).toEqual({ mode: 'cron', cronExpression: '0 0 9 * * 1-5' })
    })

    it('returns invalid-schedule message for invalid schedule', async () => {
      const result = await service.create('test', 'invalid')
      expect(result).toEqual({
        success: false,
        messageKey: 'schedule.invalid',
        params: { input: 'invalid' },
        message: 'Invalid schedule: "invalid". Use duration (5m/2h/1d) or cron expression (*/10 * * * *).',
      })
    })

    it('returns task-limit message when 50 tasks exist', async () => {
      for (let i = 0; i < 50; i++) {
        await service.create(`task ${i}`, '5m')
      }
      const result = await service.create('one more', '5m')
      expect(result.success).toBe(false)
      expect(result.message).toContain('Task limit reached (50)')
      expect(result.messageKey).toBe('task.limit')
      expect(result.params).toEqual({ max: 50 })
    })
  })

  describe('list', () => {
    it('returns empty message when no tasks', () => {
      expect(service.list()).toEqual({
        success: true,
        messageKey: 'task.list.empty',
        params: {},
        message: 'No scheduled tasks.',
        data: { tasks: [] },
      })
    })

    it('returns formatted lines when tasks exist', async () => {
      await service.create('check build', '5m')
      const result = service.list()
      expect(result.success).toBe(true)
      expect(result.message).toContain('check build')
      expect(result.message).toContain('every 5m')
      expect(result.data!.tasks).toHaveLength(1)
    })

    it('marks disabled tasks with ○', async () => {
      const created = await service.create('paused', '5m')
      await service.toggle(created.data!.task.id, false)
      const result = service.list()
      expect(result.message).toContain('○')
    })
  })

  describe('toggle', () => {
    it('toggles task', async () => {
      const created = await service.create('test', '5m')
      const id = created.data!.task.id
      const result = await service.toggle(id, false)
      expect(result).toEqual({
        success: true,
        messageKey: 'task.disabled',
        params: { id },
        message: `Task ${id} disabled.`,
      })
      expect(service.runtime.getTask(id)?.enabled).toBe(false)
    })

    it('TC4: returns not-found message for unknown id', async () => {
      const result = await service.toggle('deadbeef', true)
      expect(result).toEqual({
        success: false,
        messageKey: 'task.notFound',
        params: { id: 'deadbeef' },
        message: 'Task deadbeef not found.',
      })
    })

    it('returns invalid-params message when id missing', async () => {
      const result = await service.toggle(undefined, true)
      expect(result).toEqual({
        success: false,
        message: 'id is required for toggle.',
      })
    })

    it('returns invalid-params message when enabled missing', async () => {
      const result = await service.toggle('abc12345', undefined)
      expect(result).toEqual({
        success: false,
        message: 'enabled is required for toggle.',
      })
    })
  })

  describe('delete', () => {
    it('deletes task', async () => {
      const created = await service.create('test', '5m')
      const id = created.data!.task.id
      const result = service.delete(id)
      expect(result).toEqual({
        success: true,
        messageKey: 'task.deleted',
        params: { id },
        message: `Task ${id} deleted.`,
      })
      expect(service.runtime.getTask(id)).toBeUndefined()
    })

    it('TC4: returns not-found message for unknown id', () => {
      const result = service.delete('deadbeef')
      expect(result).toEqual({
        success: false,
        messageKey: 'task.notFound',
        params: { id: 'deadbeef' },
        message: 'Task deadbeef not found.',
      })
    })
  })

  describe('run', () => {
    it('runs task now', async () => {
      const created = await service.create('test', '5m')
      const id = created.data!.task.id
      const result = await service.run(id)
      expect(result).toEqual({
        success: true,
        messageKey: 'task.executed',
        params: { id },
        message: `Task ${id} executed.`,
      })
      expect(service.runtime.getTask(id)?.runCount).toBe(1)
    })

    it('TC4: returns not-found message for unknown id', async () => {
      const result = await service.run('deadbeef')
      expect(result).toEqual({
        success: false,
        messageKey: 'task.notFound',
        params: { id: 'deadbeef' },
        message: 'Task deadbeef not found.',
      })
    })

    it('returns dispatch-skipped message for disabled task (not not-found)', async () => {
      const created = await service.create('test', '5m')
      const id = created.data!.task.id
      await service.toggle(id, false)
      const result = await service.run(id)
      expect(result).toEqual({
        success: false,
        messageKey: 'task.notDispatched',
        params: { id },
        message: `Task ${id} not dispatched (disabled, rate-limited, or dispatch in flight).`,
      })
    })

    it('run 直投成功', async () => {
      const backend2 = new MockSchedulerBackend()
      const service2 = new SchedulerService(new SchedulerRuntime(backend2), () => backend2.now())

      const created = await service2.create('test', '5m')
      const id = created.data!.task.id
      const result = await service2.run(id)

      // steer 直投成功（runtime 层无 idle/busy 判定）
      expect(result.success).toBe(true)
      expect(backend2.sentMessages).toHaveLength(1)
    })
  })

  // ── 结构化结果码 + 词典契约（r4 M2 / r5 追补）──

  describe('messageKey / params 契约', () => {
    it('create 返回单任务 shape（含 enabled，原始值非英文串）+ message 英文回退不变', async () => {
      const result = await service.create('check build', '5m')
      expect(result.messageKey).toBe('task.created')
      expect(result.params).toMatchObject({
        name: 'check build',
        kind: 'recurring',
        mode: 'interval',
        intervalMs: 300_000,
        enabled: true,
      })
      expect(result.params).not.toHaveProperty('cron')
      // message 保留英文回退（L4 tool result），未被本地化污染
      expect(result.message).toContain('Task "check build"')
      expect(result.message).toContain('every 5m')
      expect(result.message).toContain('Next 5 runs:')
    })

    it('create cron shape 用 mode:cron 显式判别（禁 nullable 推断）', async () => {
      const result = await service.create('standup', '0 9 * * 1-5')
      expect(result.messageKey).toBe('task.created')
      expect(result.params).toMatchObject({ mode: 'cron', cron: '0 0 9 * * 1-5', enabled: true })
      expect(result.params).not.toHaveProperty('intervalMs')
    })

    it('create toast 含任务 id（rm <id> 的可见性依赖）', async () => {
      const result = await service.create('check build', '5m')
      if (result.params === undefined || !('name' in result.params)) throw new Error('expected task params')
      const toast = renderResult('task.created', result.params, 'zh-CN')
      expect(toast).toContain(result.params.id)
      expect(toast).toContain('已创建')
    })

    it('list shape {n,tasks[],now}；tasks[] 元素含 enabled；停用行首 ○ / 启用 ●', async () => {
      await service.create('active', '5m')
      const paused = await service.create('paused', '5m')
      await service.toggle(paused.data!.task.id, false)

      const result = service.list()
      expect(result.messageKey).toBe('task.list')
      if (result.params === undefined || !('tasks' in result.params)) {
        throw new Error('expected list params')
      }
      const params = result.params
      expect(params.n).toBe(2)
      expect(params.tasks).toHaveLength(2)
      expect(params.tasks[0]).toMatchObject({ name: 'active', enabled: true, mode: 'interval' })
      expect(params.tasks[1]).toMatchObject({ name: 'paused', enabled: false })

      // renderTaskLine 单点：停用 ○ / 启用 ●
      expect(renderTaskLine(params.tasks[0]!, 'zh-CN').startsWith('●')).toBe(true)
      expect(renderTaskLine(params.tasks[1]!, 'zh-CN').startsWith('○')).toBe(true)

      // list 行复用 renderTaskLine：行首状态位与任务启用态对齐
      const lines = renderResult('task.list', params, 'zh-CN').split('\n')
      expect(lines[0]).toBe('### 定时任务 2 条')
      expect(lines[1]).toContain('active')
      expect(lines[1]!.startsWith('●')).toBe(true)
      expect(lines[2]!.startsWith('○')).toBe(true)
      expect(renderResult('task.list', params, 'en-US')).toContain('### Scheduled (2)')
    })

    // ── 执行状态摘要（task.list 行尾失败可见性补偿）──

    it('task.list 行尾摘要：近期失败 → 「上次: 失败×n」（用户可见失败信号）', async () => {
      const created = await service.create('flaky', '5m')
      const task = service.runtime.getTask(created.data!.task.id)
      task!.history.push({ at: Date.now() - 2000, status: 'failed' }, { at: Date.now() - 1000, status: 'failed' })
      task!.lastStatus = 'failed'

      const result = service.list()
      if (result.params === undefined || !('tasks' in result.params)) throw new Error('expected list params')
      const line = renderResult('task.list', result.params, 'zh-CN').split('\n')[1]!
      expect(line).toContain('上次: 失败×2')
      // 命令变体保留相对时间（命令层按需呈现侧不变）
      expect(line).toMatch(/分钟后|分钟前|\d+m ago|in \d+m/)
      // params 携带 locale-neutral 原始值（摘要不预渲染）
      expect(result.params.tasks[0]!.lastExec).toEqual({ lastStatus: 'failed', recentFailures: 2 })
    })

    it('task.list 行尾摘要：有成功记录无失败 → 「上次: 成功」；无记录 → 无摘要段', async () => {
      const done = await service.create('done-task', '5m')
      service.runtime.getTask(done.data!.task.id)!.lastStatus = 'success'
      await service.create('fresh-task', '5m')

      const result = service.list()
      if (result.params === undefined || !('tasks' in result.params)) throw new Error('expected list params')
      const lines = renderResult('task.list', result.params, 'zh-CN').split('\n')
      expect(lines[1]).toContain('上次: 成功')
      expect(lines[2]).not.toContain('上次:')
    })

    it('task.created toast 不带执行摘要（e2e S18 断言锚定其全行文本）', async () => {
      const created = await service.create('s18-guard', '45m', { kind: 'once' })
      if (created.params === undefined || !('name' in created.params)) throw new Error('expected task params')
      const toast = renderResult('task.created', created.params, 'en-US')
      expect(toast).not.toContain('last:')
      expect(toast).not.toContain('上次:')
      // S18 同款形态锚点：全行结构不被摘要破坏
      expect(toast).toMatch(/^Created [0-9a-f]+: s18-guard · once in 45m · next run in \d+m$/)
    })

    it('renderTaskLine 命令变体保留相对时间（widget 静态化的命令层对照）', async () => {
      const now = Date.now()
      const line = renderTaskLine(
        {
          mode: 'interval',
          intervalMs: 300_000,
          id: 'abc12345',
          name: 'cmd variant',
          kind: 'recurring',
          nextRunAt: now + 3_600_000,
          now,
          enabled: true,
        },
        'en-US',
      )
      expect(line).toContain('in 1h')
    })

    it('词典 key 集合 ⊇ messageKey 词表 + tray.title（zh/en 双侧且 key 集合对齐）', () => {
      for (const locale of ['zh-CN', 'en-US'] as const) {
        const keys = new Set(dictionaryKeys(locale))
        for (const key of SERVICE_MESSAGE_KEYS) expect(keys.has(key)).toBe(true)
        expect(keys.has('tray.title')).toBe(true)
      }
      expect(new Set(dictionaryKeys('zh-CN'))).toEqual(new Set(dictionaryKeys('en-US')))
    })

    it("词典 key 集合覆盖源码中全部 t('…') 字面量键（含 tray.title / widget.*）", () => {
      const used = new Set<string>()
      for (const file of ['i18n.ts', 'widget.ts']) {
        const sourcePath = fileURLToPath(new URL(`../${file}`, import.meta.url))
        const text = readFileSync(sourcePath, 'utf-8')
        for (const match of text.matchAll(/\bt\(\s*'([^']+)'/g)) used.add(match[1]!)
      }
      // 防正则失配空转：锚点键（tray.title 无参单行 / widget.task 跨行带参）必被采集
      expect(used.has('tray.title')).toBe(true)
      expect(used.has('widget.task')).toBe(true)
      for (const locale of ['zh-CN', 'en-US'] as const) {
        const keys = new Set(dictionaryKeys(locale))
        for (const key of used) {
          expect(keys.has(key), `${locale} 缺 t('${key}') 词条`).toBe(true)
        }
      }
    })

    it('t() 缺键禁返回空串（回落 en 值 → 键名）', () => {
      expect(t('definitely.missing.key', undefined, 'zh-CN')).toBe('definitely.missing.key')
      expect(t('definitely.missing.key', undefined, 'zh-CN')).not.toBe('')
      expect(t('task.list.empty', undefined, 'zh-CN')).toBe('没有定时任务')
    })
  })

  describe('readUiLocale（缺失 / 损坏回落 en-US）', () => {
    const original = process.env.TAIJI_AGENT_DATA_DIR
    const dirs: string[] = []

    afterEach(() => {
      for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
      dirs.length = 0
      if (original === undefined) delete process.env.TAIJI_AGENT_DATA_DIR
      else process.env.TAIJI_AGENT_DATA_DIR = original
    })

    function freshDir(): string {
      const dir = mkdtempSync(join(tmpdir(), 'sched-i18n-'))
      dirs.push(dir)
      return dir
    }

    it('缺失文件回落 en-US', () => {
      process.env.TAIJI_AGENT_DATA_DIR = freshDir()
      expect(readUiLocale()).toBe('en-US')
    })

    it('损坏 JSON 回落 en-US', () => {
      const dir = freshDir()
      writeFileSync(join(dir, 'ui-preferences.json'), '{ not valid json')
      process.env.TAIJI_AGENT_DATA_DIR = dir
      expect(readUiLocale()).toBe('en-US')
    })

    it('合法 zh-CN 生效；非法值回落 en-US', () => {
      const zhDir = freshDir()
      writeFileSync(
        join(zhDir, 'ui-preferences.json'),
        JSON.stringify({ v: 1, locale: 'zh-CN', updatedAt: 0 }),
      )
      process.env.TAIJI_AGENT_DATA_DIR = zhDir
      expect(readUiLocale()).toBe('zh-CN')

      const badDir = freshDir()
      writeFileSync(join(badDir, 'ui-preferences.json'), JSON.stringify({ v: 1, locale: 'fr-FR' }))
      process.env.TAIJI_AGENT_DATA_DIR = badDir
      expect(readUiLocale()).toBe('en-US')
    })

    it('env 缺失回落 en-US', () => {
      delete process.env.TAIJI_AGENT_DATA_DIR
      expect(readUiLocale()).toBe('en-US')
    })
  })
})
