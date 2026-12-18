/**
 * scheduler-manager 插件行为范围单测。
 *
 * 构建者白盒 + 使用者黑盒：经 plugin-sdk createMockAgentAPI mock 驱动 activate()
 * 与注册的 command handlers，覆盖：
 * ① handleWrite 回执分支矩阵（accepted/command-missing/其余（hook-blocked/error）
 *    + 无效 id + TASK_NOT_FOUND 自愈；accepted 后清 notice + 恰一次事件驱动重拉；
 *    写前重读真值先行——判定一律基于刚读到的任务库状态）
 * ⑤ 写路径会话锚定与本地确定性拒绝（overlay 重构 F13）：缺/非法 sessionId 宿主级
 *    通知、任务不在归属 mirror（notice 只落归属会话树 + 重拉自愈）、停用任务 run、
 *    toggle 目标态等同当前态——均不发命令
 * ② 快照直读数据链（sessions.get 取 cwd → 任务库分片文件读取 → 镜像任务集）
 * ③ 读失败态（sessions.get 抛错 / cwd 缺失 → 失败提示，hidden 保持上次值）
 * ④ 生命周期拆镜（onDidDestroySession → teardownMirror 后不再有任何该会话的读取）
 * ⑥ 写归属 = args.sessionId 跨会话锚定（同 id 任务分属两会话，命令落归属会话、
 *    与激活顺序无关；focusSessionId 写路径已淘汰）+ ensureMirror 为新 sid 补挂 +
 *    读失败态的激活时重新拉取自愈
 * ⑦ 展示层三态分支（已过期「即将触发」两态文案 / 上次成败标记 + 失败原因行 /
 *    成功标记且无原因行——经首次拉取推树断言）
 * ⑧ hidden 入口可见性（空清单 true / 有任务 false；读失败态保持上次值）
 * ⑨ onDidCreateSession 新会话即建镜像（didCreate 即首拉，非等 didActivate）；
 *    任务集变化经 didActivate 信号收敛（周期轮询已退役）
 * ⑩ 写路径可靠性（修剪攻击修复）：写前重读真值（镜像陈旧时的停用 run / 同态 toggle
 *    拒绝、readFailure 拒绝）、在途写门禁（同一任务 settle 前不发第二条命令，含写前重读
 *    await 窗口）、
 *    refresh 边沿不丢（在途期间触发完成后补一轮读取）、teardown 后零迟到推送、
 *    归属镜像缺失宿主级通知
 *
 * 数据源形态（2026-10-30 任务库分离改线）：任务数据在独立快照文件
 * `<piAgentDir>/scheduler/<root>/<segments>/<sessionId>.json`（真实 FS 写入 fixture，
 * 走与插件同源的 extension-protocol store 模块——路径推导构造性一致），
 * sessions.get 提供会话 cwd；不再有 readEntries 游标/折叠/失效订阅链。
 *
 * 隔离：被测模块持有模块级状态（mirrors Map），每条用例
 * vi.resetModules() 后动态 import 取 fresh 模块。刷新为事件触发的 async 链
 * （无 timer），用例经 flushRefresh 推微任务落地。
 *
 * 相对路径 import 的理由见 vitest.config.ts 头注（resources/plugins 不在 workspace，
 * 裸包名解析不到；type-only import 运行时被剥离，.js 后缀仅 typecheck 期解析）。
 */
import { rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createMockAgentAPI } from '../../../../packages/plugin-sdk/src/index.ts'
import type { SessionInfo } from '../../../../packages/plugin-sdk/src/index.ts'
import type { PluginContext } from '../../../../packages/runtime/src/services/plugin-service/plugin-types.js'
import type { GuiComponent, ScheduledTask, TreeItem } from '../../../../packages/extension-protocol/src/index.ts'
import {
  schedulerStoreFilePath,
  writeSchedulerStore,
} from '../../../../packages/extension-protocol/src/extensions/scheduler/store.ts'

/** sendMessage 回执 reason 词表（与 SDK sendMessage 签名的闭集同源 = SendPromptReason 三值；
 *  busy/compacting/bash 退役值已删，运行态不再产出，mock 不得注入） */
type SendReceipt = {
  accepted: boolean
  reason?: 'command-missing' | 'hook-blocked' | 'error'
}

type PluginModule = typeof import('../index.ts')

// ── 常量 ────────────────────────────────────────────────────────

const SESSION_CWD = '/w/proj'
/** 插件宿主 env 契约键（与 index.ts resolveAgentDir 同键；生产值由 runtime 注入） */
const PI_AGENT_DIR_ENV_KEY = 'PI_CODING_AGENT_DIR'
/** 测试固定的 agentDir（tmp 下，与 global-setup 钉的 TAIJI_AGENT_DATA_DIR 同域隔离） */
const TEST_AGENT_DIR = join(tmpdir(), 'scheduler-manager-test-agent')

// ── fixture 构造 ─────────────────────────────────────────────────

function makeSession(overrides: Partial<SessionInfo> = {}): SessionInfo {
  return {
    id: 's-1',
    label: 'test-session',
    cwd: SESSION_CWD,
    status: 'idle',
    createdAt: 1,
    lastActiveAt: 100,
    ...overrides,
  }
}

/** 构造 base 任务（快照文件 fixture 用）。 */
function makeTask(
  taskId: string,
  enabled: boolean,
  overrides: Partial<ScheduledTask> = {},
): ScheduledTask {
  return {
    id: taskId,
    name: `task-${taskId}`,
    prompt: 'do it',
    kind: 'recurring',
    schedule: { mode: 'interval', intervalMs: 60_000 },
    enabled,
    createdAt: 1,
    nextRunAt: Date.now() + 3_600_000,
    runCount: 0,
    history: [],
    ...overrides,
  }
}

/** 写任务库快照 fixture（与插件读取同源：store 模块路径推导 + 原子写）。 */
function writeStore(sessionId: string, cwd: string, tasks: ScheduledTask[]): void {
  writeSchedulerStore(schedulerStoreFilePath(TEST_AGENT_DIR, cwd, sessionId), { tasks })
}

/**
 * 刷新链落点等待：刷新为事件触发的 async 链（sessions.get → 快照读 → 推树/徽标），
 * 无 timer 可推进——数轮 fake-timer 微任务 flush 让链完整落地。每轮小幅推进 fake
 * 时钟（合计 250ms，对齐原防抖窗口量级）：formatRelativeTime 对天级差值做 floor，
 * 零推进会让 nextRunAt = now + 2d 的 fixture 显示 "in 2d" 而非 "in 1d"。
 */
async function flushRefresh(): Promise<void> {
  for (let i = 0; i < 5; i++) {
    await vi.advanceTimersByTimeAsync(50)
  }
}

/** ansi-text 节点判别（GuiComponent 是泛型接口非 union，narrow 用显式 guard） */
function isAnsiNode(node: GuiComponent): node is GuiComponent & { props: { lines: string[] } } {
  return node.type === 'ansi-text'
}

interface Harness {
  mod: PluginModule
  api: ReturnType<typeof createMockAgentAPI>
  /** activate() 注册的 command handlers（id → handler） */
  handlers: Map<string, (args?: unknown) => unknown>
  /** sessions.get 调用记录（快照直读的会话元信息查询） */
  getCalls: string[]
  /** sendMessage 调用记录 */
  sendCalls: Array<{
    sessionId: string
    role: string
    content: string
    requireCommand?: string
  }>
  /** onDidDestroySession 捕获的回调（会话销毁信号注入口） */
  destroySession: (session: SessionInfo) => void
  /** onDidActivateSession 捕获的回调（会话激活/焦点切换信号注入口） */
  activateSession: (session: SessionInfo) => void
  /** onDidCreateSession 捕获的回调（会话创建信号注入口） */
  createSession: (session: SessionInfo) => void
  /** views.update 收到的最新树（modal 内容断言入口） */
  lastTree: () => GuiComponent[]
  /** views.update 按会话分区收到的最新树（跨会话 notice 隔离断言入口） */
  lastTreeFor: (sessionId: string) => GuiComponent[]
}

/**
 * 装配被测插件：fresh 模块 + mock API + activate()。
 * 快照 fixture 由用例经 writeStore 落盘（真实 FS，走 TAIJI_AGENT_DATA_DIR 固定 tmp）。
 */
async function setup(opts: {
  session?: SessionInfo
  /** 冷启动 list() 返回值（空数组 → 无焦点会话分支） */
  sessions?: SessionInfo[]
  sendMessageReceipt?: SendReceipt
  sendMessageError?: Error
  /** sessions.get 抛错（读失败态注入） */
  getError?: Error
  /** sessions.get 返回值覆写（undefined 模拟元信息缺失） */
  getOverride?: SessionInfo | undefined
}): Promise<Harness> {
  vi.resetModules()
  const mod = await import('../index.ts')
  const api = createMockAgentAPI()

  // 会话表（sessions.get 按 sessionId 查表——cwd 是快照分片键，会话间必须互异）
  const sessionTable = new Map(
    (opts.sessions ?? [opts.session ?? makeSession()]).map((s) => [s.id, s]),
  )
  const getCalls: Harness['getCalls'] = []
  api.sessions.get = vi.fn(async (sessionId: string): Promise<SessionInfo | undefined> => {
    getCalls.push(sessionId)
    if (opts.getError) throw opts.getError
    if ('getOverride' in opts) return opts.getOverride
    return sessionTable.get(sessionId)
  })

  const sendCalls: Harness['sendCalls'] = []
  api.sessions.sendMessage = vi.fn(
    async (params: {
      sessionId: string
      role: 'user' | 'system'
      content: string
      requireCommand?: string
    }): Promise<SendReceipt> => {
      sendCalls.push(params)
      if (opts.sendMessageError) throw opts.sendMessageError
      return opts.sendMessageReceipt ?? { accepted: true }
    },
  )

  api.sessions.list = vi.fn(async () => opts.sessions ?? [opts.session ?? makeSession()])
  // getCommands 返回空 → E13 判定 disabled: true（按钮灰置不是本组用例焦点，固定即可）
  api.sessions.getCommands = vi.fn(async () => [])

  const handlers = new Map<string, (args?: unknown) => unknown>()
  api.commands.register = vi.fn(
    async (
      cmd: { id: string },
      handler: (args?: unknown) => unknown | Promise<unknown>,
    ): Promise<{ dispose: () => void }> => {
      handlers.set(cmd.id, handler)
      return { dispose: () => {} }
    },
  )

  const trees: GuiComponent[][] = []
  const treesBySession = new Map<string, GuiComponent[]>()
  api.views.update = vi.fn(
    async (_viewId: string, tree: GuiComponent[], opts: { sessionId: string }): Promise<void> => {
      trees.push(tree)
      treesBySession.set(opts.sessionId, tree)
    },
  )
  api.ui.updateHeaderAction = vi.fn(async () => ({ updated: true }))

  let destroyHandler: ((session: SessionInfo) => void) | null = null
  api.sessions.onDidDestroySession = vi.fn(
    (handler: (session: SessionInfo) => void): { dispose: () => void } => {
      destroyHandler = handler
      return { dispose: () => {} }
    },
  )

  let activateHandler: ((session: SessionInfo) => void) | null = null
  api.sessions.onDidActivateSession = vi.fn(
    (handler: (session: SessionInfo) => void): { dispose: () => void } => {
      activateHandler = handler
      return { dispose: () => {} }
    },
  )

  let createHandler: ((session: SessionInfo) => void) | null = null
  api.sessions.onDidCreateSession = vi.fn(
    (handler: (session: SessionInfo) => void): { dispose: () => void } => {
      createHandler = handler
      return { dispose: () => {} }
    },
  )

  const context = { api, subscriptions: [] } as unknown as PluginContext
  await mod.activate(context)

  return {
    mod,
    api,
    handlers,
    getCalls,
    sendCalls,
    destroySession: (session: SessionInfo) => destroyHandler?.(session),
    activateSession: (session: SessionInfo) => activateHandler?.(session),
    createSession: (session: SessionInfo) => createHandler?.(session),
    lastTree: () => trees[trees.length - 1] ?? [],
    lastTreeFor: (sessionId: string) => treesBySession.get(sessionId) ?? [],
  }
}

/** 收集一棵树里全部 ansi-text 行文案（notice/空态提示/失败态提示都在这） */
function ansiLines(tree: GuiComponent[]): string[] {
  const out: string[] = []
  for (const node of tree) {
    if (isAnsiNode(node)) out.push(...node.props.lines)
  }
  return out
}

/** list-tree 节点判别（与 isAnsiNode 同形态：泛型接口 narrow 用显式 guard） */
function isListNode(node: GuiComponent): node is GuiComponent & { props: { items: TreeItem[] } } {
  return node.type === 'list-tree'
}

/** 收集一棵树里全部 list-tree 行文案（任务行展示断言入口） */
function treeLabels(tree: GuiComponent[]): string[] {
  const out: string[] = []
  for (const node of tree) {
    if (isListNode(node)) out.push(...node.props.items.map((item) => item.label))
  }
  return out
}

/** 最后一次 updateHeaderAction 调用参数 */
function lastHeaderAction(api: ReturnType<typeof createMockAgentAPI>): {
  sessionId: string
  badge?: string
  disabled?: boolean
  hidden?: boolean
} {
  const calls = vi.mocked(api.ui.updateHeaderAction).mock.calls
  return calls[calls.length - 1]?.[1] ?? { sessionId: '' }
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'log').mockImplementation(() => {})
  // 插件经 env 契约键取 agentDir（生产值由 runtime 的 pluginHostPiAgentDirEnv 注入）；
  // 测试固定到 tmp 下的独立目录，先清残留再设键（宿主机 shell 若泄漏同键会被覆盖）
  rmSync(TEST_AGENT_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  vi.stubEnv(PI_AGENT_DIR_ENV_KEY, TEST_AGENT_DIR)
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  vi.useRealTimers()
  // 快照 fixture 清理：TEST_AGENT_DIR 固定 tmp 在同次运行内跨用例共享，
  // 不清则前序用例写入的分片会污染后续「快照不存在」类用例
  rmSync(join(TEST_AGENT_DIR, 'scheduler'), { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})

// ── 激活链 + 首次快照读取（其余用例的前置语义，独立断言）──────────────────────

describe('activate: 冷启动兜底 + 首次快照读取 + 徽标', () => {
  it('list() 兜底焦点会话，镜像挂点立即快照直读，徽标 = 启用任务数', async () => {
    writeStore('s-1', SESSION_CWD, [makeTask('aaaabbbb', true), makeTask('ccccdddd', false)])
    const h = await setup({})

    await flushRefresh()

    expect(h.getCalls).toEqual(['s-1'])
    // 徽标只数 enabled
    expect(lastHeaderAction(h.api).badge).toBe('1')
    // 树含统计行与两个任务的操作条（每任务 list-tree + action-bar 一对）
    const tree = h.lastTree()
    expect(tree.find((n) => n.type === 'stats-line')).toBeDefined()
    expect(tree.filter((n) => n.type === 'action-bar')).toHaveLength(2)
  })

  it('快照不存在（新会话零任务）→ 空态提示 + hidden=true', async () => {
    const h = await setup({})
    await flushRefresh()

    expect(lastHeaderAction(h.api).hidden).toBe(true)
    expect(ansiLines(h.lastTree())).toContain(
      '本会话还没有定时任务 —— 在对话里说，或手敲 /schedule <排期> <内容> 创建。',
    )
  })

})

// ── 读失败态（快照直读链路错误 → 失败提示，不显示假空态）─────────────────────

describe('doRefresh: 读失败态', () => {
  it('sessions.get 抛错 → 失败提示（不渲染陈旧行、不显示假空态），hidden 保持上次值', async () => {
    writeStore('s-1', SESSION_CWD, [makeTask('aaaabbbb', true)])
    const h = await setup({})
    await flushRefresh()
    expect(lastHeaderAction(h.api).hidden).toBe(false)

    // 元信息查询失败注入 + 写路径写前重读命中失败（P-05-1/2）：不发命令，即时
    // 「读取失败，操作未生效」notice + 读失败态整树替换单条提示
    vi.mocked(h.api.sessions.get).mockRejectedValue(new Error('session store scan failed'))
    await h.handlers.get('scheduler-manager.run')?.({ id: 'deadbeef', sessionId: 's-1' })
    await flushRefresh()

    const lines = ansiLines(h.lastTree())
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain('任务库读取失败')
    // hidden 保持上次值（不误判为「无任务」）
    expect(lastHeaderAction(h.api).hidden).toBe(false)

    // 恢复：查询正常后（激活信号重拉——失败态镜像的激活自愈通道）任务列表回归。
    // 写前重读失败设置的 notice 是常驻语义（停留到下一次写操作），恢复后该行保留
    vi.mocked(h.api.sessions.get).mockResolvedValue(makeSession())
    h.activateSession(makeSession())
    await flushRefresh()
    expect(lastHeaderAction(h.api).badge).toBe('1')
    expect(ansiLines(h.lastTree())).toEqual(['任务库读取失败，操作未生效'])
  })

  it('会话元信息缺失（get → undefined）→ 失败提示，不静默当空集', async () => {
    const h = await setup({ getOverride: undefined })
    await flushRefresh()
    expect(ansiLines(h.lastTree())[0]).toContain('任务库读取失败')
  })
})

// ── ① handleWrite 回执分支矩阵（guidance MF-1-7 第 1 块）────────────────────

describe('handleWrite: 回执分支矩阵', () => {
  const TASK = 'aaaabbbb'

  async function writeSetup(receipt: SendReceipt): Promise<Harness> {
    writeStore('s-1', SESSION_CWD, [makeTask(TASK, true)])
    return setup({ sendMessageReceipt: receipt })
  }

  it('reason=error → 命令已发出 + 通用重试文案', async () => {
    const h = await writeSetup({ accepted: false, reason: 'error' })
    await flushRefresh()

    await h.handlers.get('scheduler-manager.toggle')?.({ id: TASK, enabled: false, sessionId: 's-1' })

    // 白名单子命令 + requireCommand 原子校验双断言
    expect(h.sendCalls).toEqual([
      {
        sessionId: 's-1',
        role: 'user',
        content: `/schedule off ${TASK}`,
        requireCommand: 'schedule',
      },
    ])
    expect(ansiLines(h.lastTree())).toContain('操作未生效，请重试')
  })

  it('reason=command-missing → 扩展检查指引文案', async () => {
    const h = await writeSetup({ accepted: false, reason: 'command-missing' })
    await flushRefresh()

    await h.handlers.get('scheduler-manager.toggle')?.({ id: TASK, enabled: false, sessionId: 's-1' })

    expect(ansiLines(h.lastTree())).toContain(
      '命令不可用，操作未生效 —— 若持续失败，请到 设置 → 扩展检查 该会话的 scheduler 扩展',
    )
  })

  it('reason=其余（hook-blocked）→ 通用重试文案', async () => {
    const h = await writeSetup({ accepted: false, reason: 'hook-blocked' })
    await flushRefresh()

    await h.handlers.get('scheduler-manager.toggle')?.({ id: TASK, enabled: false, sessionId: 's-1' })

    expect(ansiLines(h.lastTree())).toContain('操作未生效，请重试')
  })

  it('accepted=true → 清除 notice（树无 ansi-text，无成功 notice）+ 写前重读 + 恰一次事件驱动重拉', async () => {
    const h = await writeSetup({ accepted: true })
    await flushRefresh()
    const getCallsBefore = h.getCalls.length

    await h.handlers.get('scheduler-manager.run')?.({ id: TASK, sessionId: 's-1' })

    expect(h.sendCalls).toHaveLength(1)
    // 不产成功 notice：旧 notice 清除后树内无任何 ansi-text（受理≠送达，不即时判失败）
    expect(ansiLines(h.lastTree())).toEqual([])
    // 读取恰两次：写前重读真值一次（P-05-1）+ 受理后事件驱动重拉一次
    await flushRefresh()
    expect(h.getCalls.length).toBe(getCallsBefore + 2)
  })

  it('sendMessage 抛错 → 错误提示携带手敲恢复动作', async () => {
    writeStore('s-1', SESSION_CWD, [makeTask(TASK, true)])
    const h = await setup({ sendMessageError: new Error('channel closed') })
    await flushRefresh()

    await h.handlers.get('scheduler-manager.delete')?.({ id: TASK, sessionId: 's-1' })

    expect(ansiLines(h.lastTree())).toEqual([
      `操作未生效：channel closed（可手敲 /schedule rm ${TASK} 重试）`,
    ])
  })

  it('无效 id → 不发命令 + 无效标识提示', async () => {
    const h = await writeSetup({ accepted: true })
    await flushRefresh()

    await h.handlers.get('scheduler-manager.toggle')?.({ id: 'not-hex!', sessionId: 's-1' })

    expect(h.sendCalls).toHaveLength(0)
    expect(ansiLines(h.lastTree())[0]).toContain('无效的任务标识')
  })

  it('TASK_NOT_FOUND：快照无该 id → 不发命令 + 刷新自愈', async () => {
    writeStore('s-1', SESSION_CWD, [makeTask(TASK, true)])
    const h = await setup({ sendMessageReceipt: { accepted: true } })
    await flushRefresh()

    await h.handlers.get('scheduler-manager.run')?.({ id: 'deadbeef', sessionId: 's-1' })

    expect(h.sendCalls).toHaveLength(0)
    expect(ansiLines(h.lastTree())).toContain('任务已不存在，列表已刷新')
    // 自愈：E5 重拉已触发（立即语义），get 第二次
    await flushRefresh()
    expect(h.getCalls.length).toBeGreaterThanOrEqual(2)
  })
})

// ── ④ 生命周期拆镜（拆镜后不再有任何该会话的读取）───────────────────────────

describe('onDidDestroySession: 生命周期拆镜', () => {
  const TASK = 'aaaabbbb'

  it('会话销毁 → 清镜像；其后无任何刷新触发源，读取次数冻结', async () => {
    writeStore('s-1', SESSION_CWD, [makeTask(TASK, true)])
    const h = await setup({})
    await flushRefresh()
    expect(h.getCalls).toHaveLength(1)

    h.destroySession(makeSession())
    await flushRefresh()
    // 镜像已删：本模块无周期刷新（事件触发源随镜像消失），读取次数冻结
    expect(h.getCalls).toHaveLength(1)
  })
})

// ── ⑤ 写路径会话锚定与本地确定性拒绝（overlay 重构 F13）─────────────────

describe('handleWrite: 会话锚定与本地确定性拒绝', () => {
  const TASK = 'aaaabbbb'

  /** 注入 ui.notify 捕获（缺/非法 sessionId 的宿主级通知是唯一可观测落点） */
  function captureNotify(h: Harness): Array<{ level: string; message: string }> {
    const calls: Array<{ level: string; message: string }> = []
    h.api.ui.notify = vi.fn(async (level: 'info' | 'warn' | 'error', message: string) => {
      calls.push({ level, message })
    })
    return calls
  }

  it('缺 sessionId → 不发命令 + 宿主级 warn 通知（树 notice 无 mirror 落点）', async () => {
    writeStore('s-1', SESSION_CWD, [makeTask(TASK, true)])
    const h = await setup({})
    await flushRefresh()
    const notifyCalls = captureNotify(h)

    await h.handlers.get('scheduler-manager.toggle')?.({ id: TASK, enabled: false })

    expect(h.sendCalls).toHaveLength(0)
    expect(notifyCalls).toEqual([
      { level: 'warn', message: expect.stringContaining('缺少会话归属') },
    ])
  })

  it('非法 sessionId（非字符串 / 空串）→ 不发命令 + 宿主级通知', async () => {
    writeStore('s-1', SESSION_CWD, [makeTask(TASK, true)])
    const h = await setup({})
    await flushRefresh()
    const notifyCalls = captureNotify(h)

    await h.handlers.get('scheduler-manager.run')?.({ id: TASK, sessionId: 42 })
    await h.handlers.get('scheduler-manager.delete')?.({ id: TASK, sessionId: '' })

    expect(h.sendCalls).toHaveLength(0)
    expect(notifyCalls).toHaveLength(2)
    expect(notifyCalls.every((c) => c.level === 'warn')).toBe(true)
  })

  it('任务不在归属 mirror → 不发命令 + notice 只落归属会话树 + 重拉自愈', async () => {
    writeStore('s-1', SESSION_CWD, [makeTask('aaaa1111', true)])
    const other = makeSession({ id: 's-2', label: 'other-session', cwd: '/w/other' })
    const h = await setup({ sessions: [makeSession(), other] })
    await flushRefresh()
    // 归属会话 s-2 建镜（ViewHost 承载另一会话面板的形态）
    h.activateSession(other)
    await flushRefresh()
    const getCallsBefore = h.getCalls.length

    await h.handlers.get('scheduler-manager.delete')?.({ id: 'aaaa1111', sessionId: 's-2' })

    expect(h.sendCalls).toHaveLength(0)
    // notice 只落归属会话 s-2 的树，不污染 s-1
    expect(ansiLines(h.lastTreeFor('s-2'))).toContain('任务已不存在，列表已刷新')
    expect(ansiLines(h.lastTreeFor('s-1'))).not.toContain('任务已不存在')
    // E5 自愈：写前重读一次 + 归属会话重拉自愈一次
    await flushRefresh()
    expect(h.getCalls.length).toBe(getCallsBefore + 2)
  })

  it('停用任务 run → 不发命令 + 即时 notice', async () => {
    writeStore('s-1', SESSION_CWD, [makeTask(TASK, false)])
    const h = await setup({})
    await flushRefresh()

    await h.handlers.get('scheduler-manager.run')?.({ id: TASK, sessionId: 's-1' })

    expect(h.sendCalls).toHaveLength(0)
    expect(ansiLines(h.lastTree())).toContain('任务已停用，立即执行未生效 —— 先恢复任务再执行')
  })

  it('toggle 目标态等同当前态 → 不发命令 + 即时 notice（启用侧 / 停用侧）', async () => {
    writeStore('s-1', SESSION_CWD, [makeTask('aaaa1111', true), makeTask('cccc2222', false)])
    const h = await setup({})
    await flushRefresh()

    await h.handlers.get('scheduler-manager.toggle')?.({ id: 'aaaa1111', enabled: true, sessionId: 's-1' })
    expect(h.sendCalls).toHaveLength(0)
    expect(ansiLines(h.lastTree())).toContain('操作未生效：任务已是启用状态')

    await h.handlers.get('scheduler-manager.toggle')?.({ id: 'cccc2222', enabled: false, sessionId: 's-1' })
    expect(h.sendCalls).toHaveLength(0)
    expect(ansiLines(h.lastTree())).toContain('操作未生效：任务已是停用状态')
  })
})

// ── ⑩ 写路径可靠性（修剪攻击修复：写前重读 / 在途门禁 / 边沿不丢 / 拆镜早退 / 缺镜通知）─

describe('handleWrite: 写路径可靠性（修剪攻击修复）', () => {
  const TASK = 'aaaabbbb'

  it('写前重读：镜像陈旧 enabled（会话内已停用）→ run 拒绝且不发命令（P-05-1）', async () => {
    writeStore('s-1', SESSION_CWD, [makeTask(TASK, true)])
    const h = await setup({})
    await flushRefresh()

    // 会话内 /schedule off 已生效：快照文件已改，镜像未刷新（陈旧 enabled）
    writeStore('s-1', SESSION_CWD, [makeTask(TASK, false)])

    await h.handlers.get('scheduler-manager.run')?.({ id: TASK, sessionId: 's-1' })

    expect(h.sendCalls).toHaveLength(0)
    expect(ansiLines(h.lastTree())).toContain('任务已停用，立即执行未生效 —— 先恢复任务再执行')
    // 重读结果同步进镜像：树渲染跟随真值（停用态行）
    expect(treeLabels(h.lastTree())).toContain('every 1m · 已停用')
  })

  it('写前重读：toggle 同态以重写真值为准（off 生效后不重发第二条 off，P-05-1）', async () => {
    writeStore('s-1', SESSION_CWD, [makeTask(TASK, true)])
    const h = await setup({ sendMessageReceipt: { accepted: true } })
    await flushRefresh()

    await h.handlers.get('scheduler-manager.toggle')?.({ id: TASK, enabled: false, sessionId: 's-1' })
    expect(h.sendCalls).toHaveLength(1)

    // pi 侧 off 已生效（快照文件改写）；镜像可能仍是陈旧 enabled
    writeStore('s-1', SESSION_CWD, [makeTask(TASK, false)])

    await h.handlers.get('scheduler-manager.toggle')?.({ id: TASK, enabled: false, sessionId: 's-1' })

    // 在途门禁已随首条 settle 解除（finally），此处拦截靠写前重读的同态判定——不重发
    expect(h.sendCalls).toHaveLength(1)
    expect(ansiLines(h.lastTree())).toContain('操作未生效：任务已是停用状态')
  })

  it('写前重读失败（readFailure）→ 不发命令；恢复后「操作未生效」notice 行可见（P-05-2）', async () => {
    writeStore('s-1', SESSION_CWD, [makeTask(TASK, true)])
    const h = await setup({})
    await flushRefresh()

    vi.mocked(h.api.sessions.get).mockRejectedValue(new Error('session metadata unavailable'))
    await h.handlers.get('scheduler-manager.run')?.({ id: TASK, sessionId: 's-1' })

    expect(h.sendCalls).toHaveLength(0)
    // 读失败态整树替换单条提示（不把失败当空集/旧值放行写命令）
    const lines = ansiLines(h.lastTree())
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain('任务库读取失败')

    // 恢复（激活自愈通道）后：任务列表回归，写路径设置的 notice 常驻可见
    vi.mocked(h.api.sessions.get).mockResolvedValue(makeSession())
    h.activateSession(makeSession())
    await flushRefresh()
    expect(ansiLines(h.lastTree())).toEqual(['任务库读取失败，操作未生效'])
    expect(lastHeaderAction(h.api).badge).toBe('1')
  })

  it('在途写门禁：同一任务 settle 前重复写不发第二条命令，settle 后解除（P-A4）', async () => {
    writeStore('s-1', SESSION_CWD, [makeTask(TASK, true)])
    const h = await setup({})
    await flushRefresh()

    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const sendParams: Array<{ sessionId: string; content: string }> = []
    h.api.sessions.sendMessage = vi.fn(
      async (params: {
        sessionId: string
        role: 'user' | 'system'
        content: string
        requireCommand?: string
      }): Promise<SendReceipt> => {
        sendParams.push(params)
        await gate
        return { accepted: true }
      },
    )

    const firstWrite = h.handlers.get('scheduler-manager.toggle')?.({ id: TASK, enabled: false, sessionId: 's-1' })
    await flushRefresh()
    expect(sendParams).toHaveLength(1)

    // 重复点「暂停」：在途门禁 → 即时 notice，不发第二条
    await h.handlers.get('scheduler-manager.toggle')?.({ id: TASK, enabled: false, sessionId: 's-1' })
    expect(sendParams).toHaveLength(1)
    expect(ansiLines(h.lastTree())).toContain('操作进行中，请稍候')

    // 「立即执行」同一任务同样被拦（taskId 维度门禁，不接受陈旧 enabled 快照放行）
    await h.handlers.get('scheduler-manager.run')?.({ id: TASK, sessionId: 's-1' })
    expect(sendParams).toHaveLength(1)

    // settle（accepted）→ finally 解除门禁 → 后续写恢复正常发送
    release()
    await firstWrite
    await flushRefresh()
    await h.handlers.get('scheduler-manager.run')?.({ id: TASK, sessionId: 's-1' })
    expect(sendParams).toHaveLength(2)
    expect(sendParams[1]?.content).toBe(`/schedule run ${TASK}`)
  })

  it('在途写门禁覆盖写前重读窗口：首写停在 readTasksIntoMirror await 内，第二次写被拦截（P-A4）', async () => {
    writeStore('s-1', SESSION_CWD, [makeTask(TASK, true)])
    const h = await setup({})
    await flushRefresh()

    // 首写的写前重读（sessions.get RPC）挂在 gate 上——模拟真实 IPC 在途窗口
    let releaseRead!: () => void
    const gate = new Promise<void>((resolve) => {
      releaseRead = resolve
    })
    let readEntered = false
    let gated = false
    vi.mocked(h.api.sessions.get).mockImplementation(async (id: string) => {
      if (!gated) {
        gated = true
        readEntered = true
        await gate
      }
      return id === 's-1' ? makeSession() : undefined
    })

    const firstWrite = h.handlers.get('scheduler-manager.toggle')?.({
      id: TASK,
      enabled: false,
      sessionId: 's-1',
    })
    await flushRefresh()
    expect(readEntered).toBe(true)

    // 窗口内重复操作（重复 toggle / run）：检查 + 置位同一同步段 → 门禁已置位，
    // 拦截且不发命令（无修复时两次都能过门禁，两条命令都会发出）
    await h.handlers.get('scheduler-manager.toggle')?.({ id: TASK, enabled: false, sessionId: 's-1' })
    await h.handlers.get('scheduler-manager.run')?.({ id: TASK, sessionId: 's-1' })
    expect(h.sendCalls).toHaveLength(0)
    expect(ansiLines(h.lastTree())).toContain('操作进行中，请稍候')

    // 释放重读 → 首写走完恰发一条命令；settle 后门禁解除（下一写可正常发出）
    releaseRead()
    await firstWrite
    await flushRefresh()
    expect(h.sendCalls).toHaveLength(1)
    expect(h.sendCalls[0]?.content).toBe(`/schedule off ${TASK}`)

    await h.handlers.get('scheduler-manager.run')?.({ id: TASK, sessionId: 's-1' })
    expect(h.sendCalls).toHaveLength(2)
    expect(h.sendCalls[1]?.content).toBe(`/schedule run ${TASK}`)
  })

  it('refresh 边沿不丢：在途刷新期间的 scheduleRefresh 在当前轮完成后补一轮新读取（P-B1）', async () => {
    const fresh = makeSession({ id: 's-2', label: 'fresh-session', cwd: '/w/fresh' })
    const h = await setup({ sessions: [makeSession(), fresh] })
    await flushRefresh()

    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let s2Gets = 0
    vi.mocked(h.api.sessions.get).mockImplementation(async (id: string) => {
      if (id === 's-2') {
        s2Gets += 1
        if (s2Gets === 1) await gate // 仅 s-2 首拉挂起（在途窗口）
      }
      return id === 's-2' ? fresh : makeSession()
    })

    // R1：s-2 建镜首拉，停在读取途中（尚未推送）
    h.createSession(fresh)
    await flushRefresh()

    // 在途期间写路径触发 scheduleRefresh（TASK_NOT_FOUND 分支）：写前重读取放行 →
    // 未找到 → 边沿标记
    await h.handlers.get('scheduler-manager.run')?.({ id: 'deadbeef', sessionId: 's-2' })
    expect(h.sendCalls).toHaveLength(0)

    release()
    await flushRefresh()

    // 每个边沿恰一次新读取：首拉(1) + 写前重读(2) + 边沿补拉(3)；
    // 无修复时补拉被 in-flight 复用吞掉（= 2）
    expect(s2Gets).toBe(3)
  })

  it('teardown 后在途刷新不推送（views/headerAction 迟到写早退，P-A2）', async () => {
    const fresh = makeSession({ id: 's-2', label: 'fresh-session', cwd: '/w/fresh' })
    const h = await setup({ sessions: [makeSession(), fresh] })
    await flushRefresh()

    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    vi.mocked(h.api.sessions.get).mockImplementation(async () => {
      await gate
      return makeSession()
    })

    // s-2 建镜首拉 → 停在读取途中（尚未推送任何树）
    h.createSession(fresh)
    await flushRefresh()
    const updatesBefore = vi.mocked(h.api.views.update).mock.calls.length
    const headersBefore = vi.mocked(h.api.ui.updateHeaderAction).mock.calls.length

    // 拆镜后释放读取：在途刷新按存活判定早退，零迟到推送
    h.destroySession(fresh)
    release()
    await flushRefresh()

    expect(vi.mocked(h.api.views.update).mock.calls.length).toBe(updatesBefore)
    expect(vi.mocked(h.api.ui.updateHeaderAction).mock.calls.length).toBe(headersBefore)
    expect(h.lastTreeFor('s-2')).toEqual([])
  })

  it('归属镜像缺失 → 宿主级 warn 通知（不再静默吞掉，P-05-3）', async () => {
    const h = await setup({ sessions: [] })
    const notifyCalls: Array<{ level: string; message: string }> = []
    h.api.ui.notify = vi.fn(async (level: 'info' | 'warn' | 'error', message: string) => {
      notifyCalls.push({ level, message })
    })
    await flushRefresh()

    await h.handlers.get('scheduler-manager.run')?.({ id: TASK, sessionId: 's-ghost' })

    expect(h.sendCalls).toHaveLength(0)
    expect(notifyCalls).toEqual([{ level: 'warn', message: expect.stringContaining('任务列表未就绪') }])
  })
})

// ── ⑥ 写归属 = args.sessionId 跨会话锚定 + ensureMirror 补挂（MF-3-5）──────────

describe('onDidActivateSession: 写归属锚定 + ensureMirror 补挂', () => {
  it('同 id 任务分属两会话：命令落 args.sessionId 会话，与激活顺序无关', async () => {
    writeStore('s-1', SESSION_CWD, [makeTask('aaaa1111', true)])
    writeStore('s-2', '/w/other', [makeTask('aaaa1111', true)])
    const other = makeSession({ id: 's-2', label: 'other-session', cwd: '/w/other' })
    const h = await setup({ sessions: [makeSession(), other] })
    await flushRefresh()

    // 归属 s-1 的写命令 → /schedule 落 s-1（白名单子命令 + requireCommand 原子校验）
    await h.handlers.get('scheduler-manager.toggle')?.({ id: 'aaaa1111', enabled: false, sessionId: 's-1' })
    expect(h.sendCalls).toEqual([
      { sessionId: 's-1', role: 'user', content: '/schedule off aaaa1111', requireCommand: 'schedule' },
    ])

    // 激活 s-2（镜像挂点补建 + 读失败自愈通道保持）；写归属仍跟随 args.sessionId，
    // 不随「最后激活会话」漂移（focusSessionId 写路径已淘汰）
    h.activateSession(other)
    await flushRefresh()

    // 补挂证明：s-2 的快照读取发生（新会话镜像首拉），树 + 徽标推到 s-2
    expect(h.getCalls).toContain('s-2')
    expect(lastHeaderAction(h.api)).toMatchObject({ sessionId: 's-2', badge: '1' })
    expect(h.lastTreeFor('s-2').filter((n) => n.type === 'action-bar')).toHaveLength(1)

    await h.handlers.get('scheduler-manager.toggle')?.({ id: 'aaaa1111', enabled: false, sessionId: 's-2' })
    expect(h.sendCalls.at(-1)?.sessionId).toBe('s-2')
    // 焦点刚落在 s-2，归属 s-1 的命令仍落 s-1（fixture 快照未被 mock 写路径改变，
    // 两边任务均仍 enabled → 不触发同态拒绝）
    await h.handlers.get('scheduler-manager.toggle')?.({ id: 'aaaa1111', enabled: false, sessionId: 's-1' })
    expect(h.sendCalls.at(-1)?.sessionId).toBe('s-1')
  })

  it('读失败态后 didActivate：激活信号立即重拉成功，任务列表回归', async () => {
    writeStore('s-1', SESSION_CWD, [makeTask('aaaabbbb', true)])
    const h = await setup({ getError: new Error('scan unavailable') })
    // 冷启动兜底建镜：首拉失败（前置自证）
    await flushRefresh()
    expect(ansiLines(h.lastTree())[0]).toContain('任务库读取失败')

    // 用户切走再切回 → didActivate（会话激活完成后投递）+ 查询已恢复
    vi.mocked(h.api.sessions.get).mockResolvedValue(makeSession())
    h.activateSession(makeSession())
    await flushRefresh()

    // 失败态镜像重拉成功：失败文案清除，任务列表/徽标回归
    expect(ansiLines(h.lastTree())).toEqual([])
    expect(lastHeaderAction(h.api).badge).toBe('1')
  })
})

// ── ⑦ 展示层三态分支（经首次拉取推树断言）──────────────────────────────

describe('buildTaskRows: 展示层三态', () => {
  it('已过期 → 即将触发；失败 → 成败标记 + 独立原因行；成功 → 标记且无原因行', async () => {
    writeStore('s-1', SESSION_CWD, [
      // ① 已过期 enabled 任务：nextRunAt 在过去 → 「即将触发」两态文案
      makeTask('aaaa1111', true, { nextRunAt: Date.now() - 60_000 }),
      // ② 失败任务：lastRunAt + lastStatus='failed' + lastError → 「· 失败」标记 + 独立原因行。
      //    nextRunAt 加分钟级缓冲：刷新即时化后格式化时机提前，floor(差值/天) 对
      //    「恰好 2d 减去推进量」的边界敏感，缓冲使 "in 2d" 判定稳定
      makeTask('bbbb2222', true, {
        nextRunAt: Date.now() + 2 * 86_400_000 + 60_000,
        runCount: 3,
        lastRunAt: Date.now() - 120_000,
        lastStatus: 'failed',
        lastError: 'boom',
      }),
      // ③ 成功任务：lastStatus='success' → 「· 成功」标记、无原因行（缓冲理由同上）
      makeTask('cccc3333', true, {
        nextRunAt: Date.now() + 2 * 86_400_000 + 60_000,
        runCount: 2,
        lastRunAt: Date.now() - 86_400_000,
        lastStatus: 'success',
      }),
    ])
    const h = await setup({})
    await flushRefresh()

    // 启用按 nextRunAt 升序：过期任务最前；b/c nextRunAt 相等 → 稳定排序保持插入序。
    // 相对时间值均留单位边界裕度（推进 200ms 不翻转：2m/1d/in 1d）。
    // toEqual 全量补全断言同时证明③「成功无原因行」（boom 仅出现一次且只属失败任务）。
    expect(treeLabels(h.lastTree())).toEqual([
      'task-aaaa1111',
      'every 1m · 即将触发',
      '已执行 0 次',
      'task-bbbb2222',
      'every 1m · 下次 in 2d',
      '已执行 3 次 · 上次 2m ago · 失败',
      'boom',
      'task-cccc3333',
      'every 1m · 下次 in 2d',
      '已执行 2 次 · 上次 1d ago · 成功',
    ])
  })
})

// ── ⑨ onDidCreateSession 补挂点（ADR-0097 拉为主配套：新建会话即建镜像）──────

describe('onDidCreateSession: 新会话即建镜像（didCreate 即首拉，非等 didActivate）', () => {
  it('新建会话 didCreate → 首拉推 hidden=true（新会话零任务）', async () => {
    const h = await setup({ sessions: [makeSession(), makeSession({ id: 's-2', label: 'fresh-session', cwd: '/w/fresh' })] })
    await flushRefresh()

    // 新建会话 s-2（session.create 不触发 didActivate——runtime handleSessionCreate 只
    // reply + 广播会话列表）：didCreate 即建镜像，首拉推 hidden=true（零任务不显示）。
    // 后续任务集变化的收敛 = didActivate 信号（⑥ 组已覆盖）。
    h.createSession(makeSession({ id: 's-2', label: 'fresh-session', cwd: '/w/fresh' }))
    await flushRefresh()

    expect(h.getCalls).toContain('s-2')
    expect(lastHeaderAction(h.api)).toMatchObject({ sessionId: 's-2', hidden: true })
  })
})
