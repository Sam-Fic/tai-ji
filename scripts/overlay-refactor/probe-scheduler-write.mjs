/**
 * overlay 重构·scheduler-manager 写路径探针（验收 B11）。
 *
 * 运行（仓根执行）：node --import tsx scripts/overlay-refactor/probe-scheduler-write.mjs
 * 通过 = stdout 含 scheduler-write-ok 且 exit 0；失败 = 逐条列出期望/实际并 exit 1。
 *
 * 覆盖边界（插件侧，真实驱动 resources/plugins/scheduler-manager 的 activate() +
 * 注册命令 handler）：
 * - 写归属 = args.sessionId：A 会话操作只落 A 的 mirror，激活顺序/焦点会话不影响
 *   归属（模块级 focusSessionId 写路径已淘汰）；
 * - 缺/非法 sessionId：不发命令，走宿主级 ui.notify（树 notice 按 mirror 分区、无落点）；
 * - 任务不在归属 mirror：不发命令，notice 只落归属会话树（跨会话不串）+ 重拉自愈；
 * - toggle 目标态等同当前态 / 停用任务 run：本地确定性事实即时 notice，不发命令；
 * - args 校验：无效任务 id 拒发；三命令命令串白名单（on|off|rm|run + 8位 hex id）
 *   + requireCommand='schedule' 原子校验；
 * - accepted=true：清旧 notice + 写前重读与恰一次事件驱动重拉；不产成功 notice，
 *   不即时判失败；
 * - 写前重读真值（P-05-1）：写路径先读任务库当前状态再判定（读取计数含此次重读）；
 * - 读失败整树替换单条提示（保持不变项回归锚）。
 *
 * 边界外（壳层职责，本探针跳过）：「未声明视图会话注入参数名的命令 args 逐字节不变」
 * 属 useExtensionHostBridge 按命令声明（viewSessionArg）注入（ctx.viewSessionId 只合入
 * 声明了 viewSessionArg 的命令 args），由壳层任务与 renderer 侧单测覆盖，不在插件侧探针范围。
 *
 * 隔离：任务库快照 fixture 写入 mkdtemp(os.tmpdir()) 自建目录（经 env 契约键
 * PI_CODING_AGENT_DIR 注入插件，与生产 runtime 注入同键），结束 rmSync 自删；
 * api 为手工 mock（零网络、零外部进程、零真实 ~/.taiji 触达）。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const agentDir = mkdtempSync(join(tmpdir(), 'scheduler-write-probe-'))
process.env.PI_CODING_AGENT_DIR = agentDir

const { activate } = await import('../../resources/plugins/scheduler-manager/index.ts')
const { schedulerStoreFilePath, writeSchedulerStore } = await import(
  '../../packages/extension-protocol/src/extensions/scheduler/store.ts'
)

const failures = []

/** 断言：deepEqual（JSON 序列化比对，期望/实际均进失败清单） */
function check(name, actual, expected) {
  const a = JSON.stringify(actual)
  const b = JSON.stringify(expected)
  if (a !== b) failures.push(`${name}\n    期望 ${b}\n    实际 ${a}`)
}

/** 断言：谓词形态（期望描述 + 实际值进失败清单） */
function checkThat(name, actual, predicate, expectedDesc) {
  if (!predicate(actual)) {
    failures.push(`${name}\n    期望 ${expectedDesc}\n    实际 ${JSON.stringify(actual)}`)
  }
}

// ── fixture ─────────────────────────────────────────────────────

const SESSION_A = 'sid-aaaa-probe'
const SESSION_B = 'sid-bbbb-probe'
const CWD_A = '/probe/proj-a'
const CWD_B = '/probe/proj-b'

function makeTask(id, enabled, overrides = {}) {
  return {
    id,
    name: `task-${id}`,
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

function makeSession(id, cwd, lastActiveAt) {
  return { id, label: `probe-${id}`, cwd, status: 'idle', createdAt: 1, lastActiveAt }
}

function writeStore(sessionId, cwd, tasks) {
  writeSchedulerStore(schedulerStoreFilePath(agentDir, cwd, sessionId), { tasks })
}

// ── mock api（只覆盖插件实际触达面）────────────────────────────────

function makeMockApi(sessionTable) {
  const handlers = new Map()
  const treesBySession = new Map()
  const sendCalls = []
  const notifyCalls = []
  const getCalls = []
  let activateHandler = null

  const api = {
    ui: {
      notify: async (level, message) => notifyCalls.push({ level, message }),
      updateHeaderAction: async () => ({ updated: true }),
    },
    sessions: {
      list: async () => [...sessionTable.values()],
      get: async (id) => {
        getCalls.push(id)
        return sessionTable.get(id)
      },
      getCommands: async () => [{ name: 'schedule', description: '', source: 'probe' }],
      sendMessage: async (params) => {
        sendCalls.push(params)
        return { accepted: true }
      },
      onDidActivateSession: (h) => {
        activateHandler = h
        return { dispose: () => {} }
      },
      onDidCreateSession: () => ({ dispose: () => {} }),
      onDidDestroySession: () => ({ dispose: () => {} }),
    },
    commands: {
      register: async (cmd, handler) => {
        handlers.set(cmd.id, handler)
        return { dispose: () => {} }
      },
    },
    views: {
      update: async (_viewId, tree, opts) => treesBySession.set(opts.sessionId, tree),
    },
  }
  return {
    api,
    handlers,
    activateSession: (session) => activateHandler?.(session),
    treeOf: (sessionId) => treesBySession.get(sessionId) ?? [],
    sendCalls,
    notifyCalls,
    getCalls,
  }
}

/** 收集一棵树里全部 ansi-text 行文案（notice/空态/读失败提示都在这） */
function ansiLines(tree) {
  const out = []
  for (const node of tree) {
    if (node.type === 'ansi-text') out.push(...node.props.lines)
  }
  return out
}

/** action-bar 数（任务行操作条对账：两会话各自任务数不串） */
function actionBarCount(tree) {
  return tree.filter((n) => n.type === 'action-bar').length
}

/** 刷新链落地：刷新为事件触发的 async 链（无 timer），数轮宏任务让链完整收敛 */
async function flush() {
  for (let i = 0; i < 6; i++) await new Promise((resolve) => setTimeout(resolve, 0))
}

// ── 装配：两会话各自 mirror（A 两个任务一启一停；B 一个启用任务）────────────

const TASK_ENABLED = 'aaaa1111'
const TASK_DISABLED = 'bbbb2222'
const TASK_ONLY_B = 'cccc3333'

writeStore(SESSION_A, CWD_A, [makeTask(TASK_ENABLED, true), makeTask(TASK_DISABLED, false)])
writeStore(SESSION_B, CWD_B, [makeTask(TASK_ONLY_B, true)])

const sessionTable = new Map([
  [SESSION_A, makeSession(SESSION_A, CWD_A, 100)],
  [SESSION_B, makeSession(SESSION_B, CWD_B, 50)],
])

const h = makeMockApi(sessionTable)
await activate({ api: h.api, subscriptions: [] })
await flush()

// 冷启动兜底：最近活跃会话 A 建镜并推送（任务行 + 操作条）
check('冷启动建镜：A 树含两条操作条', actionBarCount(h.treeOf(SESSION_A)), 2)
// 激活 B（ViewHost 承载另一会话面板的形态）→ B 镜像建镜推送
h.activateSession(sessionTable.get(SESSION_B))
await flush()
check('激活补挂：B 树含一条操作条', actionBarCount(h.treeOf(SESSION_B)), 1)

// ① 写归属 = args.sessionId：归属 A 的命令落 A（同 id 场景下也绝不落 B）
await h.handlers.get('scheduler-manager.toggle')?.({
  id: TASK_ENABLED,
  enabled: false,
  sessionId: SESSION_A,
})
check(
  'toggle 归属 A：命令串落 A（白名单子命令 + requireCommand）',
  h.sendCalls,
  [{ sessionId: SESSION_A, role: 'user', content: `/schedule off ${TASK_ENABLED}`, requireCommand: 'schedule' }],
)

// ② 激活顺序不影响归属：先让 A 成为「最后激活会话」，归属 B 的命令仍落 B
h.activateSession(sessionTable.get(SESSION_A))
await flush()
await h.handlers.get('scheduler-manager.toggle')?.({
  id: TASK_ONLY_B,
  enabled: false,
  sessionId: SESSION_B,
})
check(
  '焦点在 A 也不串：归属 B 的 toggle 落 B',
  [h.sendCalls.at(-1)],
  [{ sessionId: SESSION_B, role: 'user', content: `/schedule off ${TASK_ONLY_B}`, requireCommand: 'schedule' }],
)
checkThat(
  'B 归属命令确实落 B（未串到 A 的 mirror）',
  h.sendCalls,
  (calls) => calls.every((c) => c.sessionId !== SESSION_A || c.content === `/schedule off ${TASK_ENABLED}`),
  '除归属 A 的首条 toggle 外无任何命令落 A',
)

// ③ 任务不在归属 mirror：t 仅在 B，归属 A 的 delete 拒绝且 notice 只落 A 树
const getCallsBefore = h.getCalls.length
await h.handlers.get('scheduler-manager.delete')?.({ id: TASK_ONLY_B, sessionId: SESSION_A })
check('归属拒绝：不发命令', h.sendCalls.length, 2)
checkThat(
  '归属拒绝：notice 落归属会话 A 树',
  ansiLines(h.treeOf(SESSION_A)),
  (lines) => lines.includes('任务已不存在，列表已刷新'),
  "含 '任务已不存在，列表已刷新'",
)
checkThat(
  '归属拒绝：B 树不被污染',
  ansiLines(h.treeOf(SESSION_B)),
  (lines) => !lines.some((l) => l.includes('任务已不存在')),
  '不含归属拒绝 notice',
)
await flush()
// 写前重读（P-05-1）一次 + TASK_NOT_FOUND 重拉自愈一次 = 两次读取
check('归属拒绝：A 侧写前重读 + 重拉自愈各一次', h.getCalls.length - getCallsBefore, 2)

// ④ 缺/非法 sessionId：不发命令 + 宿主级 warn 通知（树 notice 无 mirror 落点）
const notifyBefore = h.notifyCalls.length
await h.handlers.get('scheduler-manager.toggle')?.({ id: TASK_ENABLED, enabled: false })
await h.handlers.get('scheduler-manager.run')?.({ id: TASK_ENABLED, sessionId: 42 })
await h.handlers.get('scheduler-manager.delete')?.({ id: TASK_ENABLED, sessionId: '' })
check('缺/非法 sessionId：不发命令', h.sendCalls.length, 2)
check('缺/非法 sessionId：三条命令各一次宿主级通知', h.notifyCalls.length - notifyBefore, 3)
checkThat(
  '缺 sessionId：通知级别 warn 且指向恢复动作',
  h.notifyCalls.slice(notifyBefore),
  (calls) => calls.every((c) => c.level === 'warn' && c.message.includes('缺少会话归属')),
  "level='warn' 且文案含 '缺少会话归属'",
)

// ⑤ 本地确定性事实拒绝：停用任务 run / toggle 目标态等同当前态
const runNotifyBefore = h.notifyCalls.length
await h.handlers.get('scheduler-manager.run')?.({ id: TASK_DISABLED, sessionId: SESSION_A })
check('停用任务 run：不发命令', h.sendCalls.length, 2)
checkThat(
  '停用任务 run：即时 notice 落 A 树',
  ansiLines(h.treeOf(SESSION_A)),
  (lines) => lines.some((l) => l.includes('任务已停用') && l.includes('立即执行未生效')),
  "含 '任务已停用…立即执行未生效'",
)
check('停用任务 run：无宿主级通知（notice 落树）', h.notifyCalls.length - runNotifyBefore, 0)

await h.handlers.get('scheduler-manager.toggle')?.({ id: TASK_ENABLED, enabled: true, sessionId: SESSION_A })
check('同态 toggle（启用侧）：不发命令', h.sendCalls.length, 2)
checkThat(
  '同态 toggle（启用侧）：即时 notice',
  ansiLines(h.treeOf(SESSION_A)),
  (lines) => lines.includes('操作未生效：任务已是启用状态'),
  "含 '操作未生效：任务已是启用状态'",
)

await h.handlers.get('scheduler-manager.toggle')?.({ id: TASK_DISABLED, enabled: false, sessionId: SESSION_A })
check('同态 toggle（停用侧）：不发命令', h.sendCalls.length, 2)
checkThat(
  '同态 toggle（停用侧）：即时 notice',
  ansiLines(h.treeOf(SESSION_A)),
  (lines) => lines.includes('操作未生效：任务已是停用状态'),
  "含 '操作未生效：任务已是停用状态'",
)

// ⑥ args 校验：无效任务 id 拒发
await h.handlers.get('scheduler-manager.toggle')?.({ id: 'not-hex!', enabled: false, sessionId: SESSION_A })
check('无效任务 id：不发命令', h.sendCalls.length, 2)
checkThat(
  '无效任务 id：notice 落树',
  ansiLines(h.treeOf(SESSION_A)),
  (lines) => lines.some((l) => l.includes('无效的任务标识')),
  "含 '无效的任务标识'",
)

// ⑦ accepted=true：清旧 notice + 恰一次事件驱动重拉；无成功 notice、不即时判失败
const acceptedCallsBefore = h.getCalls.length
await h.handlers.get('scheduler-manager.run')?.({ id: TASK_ENABLED, sessionId: SESSION_A })
check(
  'run 归属 A：命令串（run 子命令）',
  [h.sendCalls.at(-1)],
  [{ sessionId: SESSION_A, role: 'user', content: `/schedule run ${TASK_ENABLED}`, requireCommand: 'schedule' }],
)
await flush()
// 写前重读（P-05-1）一次 + 受理后事件驱动重拉一次 = 两次读取
check('accepted：写前重读 + 恰一次事件驱动重拉', h.getCalls.length - acceptedCallsBefore, 2)
check('accepted：树无任何 ansi-text（旧 notice 清除，无成功 notice）', ansiLines(h.treeOf(SESSION_A)), [])

// ⑧ 读失败整树替换单条提示（保持不变项回归锚）：refresh 命中元信息查询失败
// 注入失败：直接改写 sessions.get（探针 mock 可热置换）
const originalGet = h.api.sessions.get
h.api.sessions.get = async (id) => {
  if (id === SESSION_A) throw new Error('probe injected metadata failure')
  return originalGet(id)
}
await h.handlers.get('scheduler-manager.delete')?.({ id: 'deadbeef', sessionId: SESSION_A })
await flush()
const failLines = ansiLines(h.treeOf(SESSION_A))
check('读失败：整树替换单条 ansi-text', failLines.length, 1)
checkThat(
  '读失败：提示含恢复动作',
  failLines[0] ?? '',
  (line) => typeof line === 'string' && line.includes('任务库读取失败'),
  "含 '任务库读取失败'",
)
// 自愈：激活信号重拉成功，任务列表回归（读失败态激活自愈通道）
h.api.sessions.get = originalGet
h.activateSession(sessionTable.get(SESSION_A))
await flush()
check('读失败自愈：任务列表回归（两条操作条）', actionBarCount(h.treeOf(SESSION_A)), 2)

// ── 终态 ────────────────────────────────────────────────────────

rmSync(agentDir, { recursive: true, force: true })

if (failures.length > 0) {
  console.error(`scheduler-write-probe FAILED (${failures.length} 项)：`)
  for (const f of failures) console.error(`  - ${f}`)
  process.exit(1)
}
console.log('scheduler-write-ok')
