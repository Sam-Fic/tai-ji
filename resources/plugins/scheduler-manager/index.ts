/**
 * scheduler-manager —— taiji builtin plugin（任务管理面板；数据范围零 scheduler 专属会话 API）。
 *
 * 点位使用：
 * - headerAction：本会话启用任务数徽标（空任务无数字）+ 入口可见性（hidden）——
 *   任务清单为空推 hidden=true（宿主渲染端整体不渲染该入口，与 disabled 灰置正交；
 *   声明侧静态形状由 core builtinContributions 承担），有任务推 false 恢复显示。
 *   刷新触发 = 写命令成功后的主动重拉 + onDidActivateSession 补充拉取
 *   （「任务集合可能变化」的时点统一汇聚在 pushTreeAndBadge → pushHeaderAction
 *   出口，非写入驱动）；读失败态不重算 hidden（保持上次值，「读取中」语义）。
 *   入口点击由宿主渲染端直开 workflow-viz overlay 定时任务 tab（activation 声明驱动
 *   分派，不经插件命令链）；本插件只经 views.update 持续推树，overlay 的 ViewHost
 *   消费（SCHEDULER_MODAL_VIEW_ID 分区）。内容树严格按 §3.1.1 字段操作对账表组装，表外零元素（G6）。
 * - action-bar：每任务三动作（暂停/恢复 toggle、立即执行 run、删除 rm）。
 * - 数据范围（任务库直读，2026-10-30 任务库分离改线）：scheduler 扩展把任务定义与
 *   记账写独立 JSON 快照（`<piAgentDir>/scheduler/<root>/<segments>/<sessionId>.json`，
 *   原子替换写），不再写会话 JSONL custom entry——本插件数据源从「readEntries 游标
 *   增量拉取 + replayFoldEntries 折叠 + 游标失效重拉 + 撤回镜像重建」整条链改为
 *   直读该快照文件：sessions.get(sessionId) 取 cwd → schedulerStoreFilePath 推导
 *   路径 → readSchedulerStore 一次 JSON.parse。读写两侧共用 extension-protocol
 *   store 模块（路径推导与文件形状构造性一致）。快照读取不依赖 pi 进程存活——
 *   dead/恢复中会话的任务列表照常可读。
 * - 刷新触发：任务库写入不产生会话 entry（无失效信号可订阅），事件触发两通道——
 *   ① 写路径真值自检 + 写后主动重拉：写前先重读任务库当前真值（镜像可能落后于
 *      快照文件），判定与拒绝一律以重读结果为准；任务无该 id 时 scheduleRefresh
 *      重拉（E5），写命令受理成功后主动重拉一次，面板收敛到新快照。刷新在途期间
 *      到达的触发记 pending 边沿，当前轮完成后补跑一轮新读取（每个边沿恰一次
 *      新读取，in-flight 复用不吞写后重拉边沿）；
 *   ② onDidActivateSession 补充拉取（切换会话即时刷新）。
 *   对话内 schedule tool 创建/删除与到点 dispatch 的记账变化不由本面板感知
 *   （周期轮询已退役）——切换会话或下次写操作后收敛。
 *
 * 写路径（设计 §3.3 D6）：三个动作（toggle/run/delete，overlay 树内 action-bar 按钮）
 * 只拼白名单子命令字面量 on|off|rm|run + 快照中存在的 8 位 hex id（快照无该 id →
 * TASK_NOT_FOUND 行内提示、不发命令，E5——防 /schedule 参数路由落空进创建分支，
 * §2.4 坑 3），经 sendMessage({requireCommand: 'schedule'}) 原子校验后发 /schedule 命令；
 * 回执 {accepted, reason?} 驱动行内 notice（E7/E14；运行态分支只看 accepted，reason 仅
 * 文案）。不乐观更新——快照由写后重拉与激活信号收敛（不撒谎）。
 *
 * 写路径可靠性（修剪攻击修复）：同一任务的写命令在途（发出未 settle）期间，镜像
 * 快照处于「写前旧值 / 写后新值」均不可信窗口——在途写门禁拦截重复操作（即时
 * 「操作进行中」notice，不发第二条命令），settle（accepted/回执失败/异常）后
 * finally 解除；镜像被拆（会话销毁）后在途刷新与推送按存活判定早退，已关会话
 * 零迟到写。
 *
 * 按钮灰置（E13，插件侧判定）：getCommands(sessionId) 查 'schedule' 命令名（纯查询）
 * → 未注册 = disabled + tooltip（宿主渲染端按 availability 三态合成 i18n tooltip，
 * SDK 无 i18n 能力、插件不推文案）；SESSION_NOT_ACTIVE = 无法判定 → 保持上次值
 * （首次缺省可点，失败由 E14 写路径兜底）；会话激活后重判。
 *
 * 写命令的 sessionId 来源（写路径会话锚定）：壳层 useExtensionHostBridge 仅对
 * scheduler-manager 命令注入 ViewHost scope 归属会话（execute ctx.viewSessionId →
 * args.sessionId，不合入树内按钮 args，其它插件命令 args 不变）——浮层/快捷面板可
 * 承载非焦点会话的面板，写归属必须跟随面板所属会话而非「最后激活会话」；模块级
 * focusSessionId 写路径已淘汰（onDidActivateSession 只保留镜像挂点与读失败自愈）。
 * 缺 / 非法 sessionId：树 notice 按 mirror 分区、无落点 → 宿主级通知拒绝；任务不在
 * 归属 mirror 同样拒绝——写命令绝不「就近」落到其它会话（P0 误操作防线）。
 *
 * 生命周期：镜像挂点 = 会话首次需要徽标/列表时（ensureMirror 唯一入口；didCreate /
 * didActivate / 冷启动 list() 三来源汇聚于此）；会话销毁由 onDidDestroySession 拆订阅
 * 清镜像；订阅句柄入 Disposable 由 runtime 清理族兜底。
 */
import type { PluginContext } from '../../../packages/runtime/src/services/plugin-service/plugin-types.js'
// 共享模块导入形态：**相对路径直指包源码**，不用裸包名（含 store 子出口）。
// 根因（P4 真机实测）：dev 形态 runtime 以 tsx 运行，Worker 的 import 对产物
// index.js 走 tsx 的 .js→.ts 映射、实际加载 .ts 源码——resources/plugins 不在
// pnpm workspace、目录链上无 node_modules，裸包名 '@zhushanwen/extension-protocol'
// 在源码形态下解析不到（ERR_MODULE_NOT_FOUND，打包版走产物不受影响）。相对路径在
// 两种形态下都成立：esbuild --bundle 把包源码内联进产物（自包含），tsx 直接编译 .ts。
// prepare-builtin-plugins.sh 的 --alias 保留作裸包名兜底，不再被本插件消费。
import {
  SCHEDULER_MODAL_VIEW_ID,
  formatSchedule,
  formatRelativeTime,
} from '../../../packages/extension-protocol/src/index.ts'
import {
  readSchedulerStore,
  schedulerStoreFilePath,
} from '../../../packages/extension-protocol/src/extensions/scheduler/store.ts'
import type {
  ScheduledTask,
  GuiComponent,
  StatItem,
  TreeItem,
} from '../../../packages/extension-protocol/src/index.ts'
// taiji 内嵌 pi agent 目录（PI_CODING_AGENT_DIR 对应值 `<dataDir>/agent`）经 env 契约键
// 读取：值由 runtime 在插件宿主 env 注入时经 shared getPiAgentDir() 现算（单一组装点 =
// packages/runtime/src/services/plugin-service/plugin-host.ts 的 pluginHostPiAgentDirEnv，
// fork 与 Worker 两宿主同源同值），与 runtime spawn pi 时注入给 pi 进程的同一键同值——
// scheduler 扩展（pi 进程内经官方 getAgentDir() 读注入 env）与本插件写读两侧落同一目录。
//
// 为什么不 import shared paths.ts（dmg-r1-12）：shared 的 paths.ts 是 env 缺省形态
// （getPiAgentDir() 无参 → getDataDir() → C-proc-26 准入检查 + node:os/node:path），按
// session-store-paths.ts 头注与 C-ext-31 同族纪律只归 runtime / main 合法消费；而
// resources/plugins 不在 shared 准入检查（check-shared-module-admission.mjs /
// check_shared_node_builtin.py 均只扫 packages/shared/src）与 eslint 扫描根，直引即让
// 该消费侧边界没有任何机器拦截。改为只读登记键：插件不持 `<dataDir>/agent` 布局字面量、
// 不依赖 node 内置，shared 侧改推导公式时插件零改动。
//
// 仅 trusted 插件可读（manifest trustLevel: 'trusted'）：sandbox 插件的 process.env 在
// plugin-bootstrap.ts initSandbox 被替换为空 Proxy，读任何键都得 undefined——本插件是
// trusted，走 Worker 线程不经 initSandbox。若将来改 sandbox，需改走 RPC 取值通道。
const PI_AGENT_DIR_ENV_KEY = 'PI_CODING_AGENT_DIR'

/**
 * 取 pi agent 目录（`<dataDir>/agent`，scheduler 任务库分片路径的第一段基座）。
 *
 * 通道 = 宿主注入的 env 契约键（见上方 PI_AGENT_DIR_ENV_KEY 注释块）。缺键即抛：
 * 静默回落任何值都会让任务库读写落到错目录（"任务莫名消失"或写到别处），错误消息
 * 带恢复动作（权威注入点 + 自建 harness 时的显式设置方法）。
 */
function resolveAgentDir(): string {
  const agentDir = process.env[PI_AGENT_DIR_ENV_KEY]
  if (!agentDir) {
    throw new Error(
      `[scheduler-manager] ${PI_AGENT_DIR_ENV_KEY} is not set in the plugin host env — ` +
        'the runtime must inject the authoritative pi agent dir (single assembly point: ' +
        'packages/runtime/src/services/plugin-service/plugin-host.ts pluginHostPiAgentDirEnv; ' +
        'contract registry: packages/shared/src/spawn-env-contract.ts). ' +
        'Fix: run the plugin under the tai-ji runtime, or set ' +
        `${PI_AGENT_DIR_ENV_KEY} explicitly in a standalone harness.`,
    )
  }
  return agentDir
}

/** 插件可用 API 面（Phase2AgentAPI 的本地别名，签名可读性） */
type Api = PluginContext['api']
/** SDK Disposable 结构别名（dispose(): void） */
interface DisposableLike {
  dispose(): void
}

// ── 常量 ─────────────────────────────────────────────────────────

const HEADER_ACTION_ID = 'scheduler-manager.open'
// 面板树视图 id（overlay 定时任务 tab 的 ViewHost 消费分区）：单源 =
// extension-protocol SCHEDULER_MODAL_VIEW_ID（scheduler 契约单点导出），renderer
// ViewHost 侧同源 import——双端各持字面量漂移即分区静默 miss，已收敛。
/** per-session 任务上限（scheduler runtime MAX_TASKS 同值；统计行分母，E8） */
const MAX_TASKS = 50
/** pi 侧 /schedule 扩展命令名（requireCommand 与 E13 判定同源） */
const SCHEDULE_COMMAND_NAME = 'schedule'

const EMPTY_HINT =
  '本会话还没有定时任务 —— 在对话里说，或手敲 /schedule <排期> <内容> 创建。'

// ── 纯函数（无状态、可独立冒烟：id 校验 / 命令串白名单 / 排序 / 树组装）─────────

/** 写路径允许的四个子命令字面量（/schedule 参数路由落空会进创建分支，§2.4 坑 3） */
export type ScheduleWriteSubcommand = 'on' | 'off' | 'rm' | 'run'

const WRITE_SUBCOMMANDS: readonly ScheduleWriteSubcommand[] = ['on', 'off', 'rm', 'run']

/** 任务 id 形态守卫：8 位 hex（pi 侧 taskId 生成形态，u-probe P2 实测核对） */
export function isValidTaskId(id: unknown): id is string {
  return typeof id === 'string' && /^[0-9a-f]{8}$/.test(id)
}

/**
 * 构造 /schedule 写命令串。白名单子命令 + 8 位 hex id 双重校验，任一不过返回 null
 * （调用方必须不发命令——脏输入拼进 /schedule 会漏进模型或误建任务）。
 */
export function buildScheduleCommand(sub: ScheduleWriteSubcommand, taskId: string): string | null {
  if (!WRITE_SUBCOMMANDS.includes(sub)) return null
  if (!isValidTaskId(taskId)) return null
  return `/schedule ${sub} ${taskId}`
}

/**
 * 展示排序（设计 §3.1.1）：启用的按 nextRunAt 升序在前，停用的按创建序垫后
 * （与扩展文本视图 ●启用/○停用 语义对齐；service.list() 不排序，插件自己排）。
 */
export function sortTasksForDisplay(tasks: ScheduledTask[]): ScheduledTask[] {
  const enabled = tasks.filter((t) => t.enabled).sort((a, b) => a.nextRunAt - b.nextRunAt)
  const disabled = tasks.filter((t) => !t.enabled).sort((a, b) => a.createdAt - b.createdAt)
  return [...enabled, ...disabled]
}

/**
 * nextRunAt 两态文案（仅 enabled 时显示）：已过期 → 「即将触发」（插件侧文案——
 * formatRelativeTime 对过去时间返回 "4m ago"，拼成"下次 4m ago"是反话）；未来 →
 * 「下次 」+ 共享格式化器（±5s 窗口内返回 "now"，即设计的两态「下次 now / 即将触发」）。
 */
export function formatNextRunLabel(task: ScheduledTask, now: number = Date.now()): string {
  if (task.nextRunAt <= now) return '即将触发'
  return `下次 ${formatRelativeTime(task.nextRunAt, now)}`
}

/** 每任务 list-tree 行：name 标题 + 排期/下次（或已停用）+ 执行次数/上次成败 +（失败时）原因 */
export function buildTaskRows(task: ScheduledTask, now: number = Date.now()): TreeItem[] {
  const rows: TreeItem[] = [{ label: task.name, depth: 0 }]
  rows.push({
    label: task.enabled
      ? `${formatSchedule(task.schedule, task.kind)} · ${formatNextRunLabel(task, now)}`
      : `${formatSchedule(task.schedule, task.kind)} · 已停用`,
    depth: 1,
  })
  const runParts = [`已执行 ${task.runCount} 次`]
  if (task.lastRunAt !== undefined) {
    const mark =
      task.lastStatus === 'failed' ? ' · 失败' : task.lastStatus === 'success' ? ' · 成功' : ''
    runParts.push(`上次 ${formatRelativeTime(task.lastRunAt, now)}${mark}`)
  }
  rows.push({ label: runParts.join(' · '), depth: 1 })
  // lastError 仅失败时追加一行原因（任务级单值"最近一次"，不是逐条历史）
  if (task.lastStatus === 'failed' && task.lastError) {
    rows.push({ label: task.lastError, depth: 1 })
  }
  return rows
}

/** 每任务 action-bar：暂停/恢复 + 立即执行 + 删除（danger）。args 只含标量（AP-3 校验）。 */
export function buildTaskActions(task: ScheduledTask): GuiComponent {
  return {
    type: 'action-bar',
    props: {
      items: [
        {
          id: `t:${task.id}:toggle`,
          label: task.enabled ? '暂停' : '恢复',
          commandId: 'scheduler-manager.toggle',
          args: { id: task.id, enabled: !task.enabled },
        },
        { id: `t:${task.id}:run`, label: '立即执行', commandId: 'scheduler-manager.run', args: { id: task.id } },
        {
          id: `t:${task.id}:del`,
          label: '删除',
          kind: 'danger',
          commandId: 'scheduler-manager.delete',
          args: { id: task.id },
        },
      ],
    },
  }
}

/**
 * 面板内容树（§3.1.1 对账表逐项：stats-line 统计行 + 每任务「list-tree 行 +
 * action-bar 操作」一对 + 至多 1 行 ansi-text（空态提示或操作 notice），零表外元素）。
 */
export function buildModalTree(tasks: ScheduledTask[], opts?: { notice?: string }): GuiComponent[] {
  const enabledCount = tasks.filter((t) => t.enabled).length
  const stats: GuiComponent = {
    type: 'stats-line',
    props: {
      items: [
        { label: '启用', value: String(enabledCount) },
        { label: '停用', value: String(tasks.length - enabledCount) },
        { label: '共', value: `${tasks.length} / 上限 ${MAX_TASKS}` },
      ] satisfies StatItem[],
    },
  }
  if (tasks.length === 0) {
    return [stats, { type: 'ansi-text', props: { lines: [opts?.notice ?? EMPTY_HINT] } }]
  }
  const children: GuiComponent[] = [stats]
  for (const task of sortTasksForDisplay(tasks)) {
    children.push({ type: 'list-tree', props: { items: buildTaskRows(task) } })
    children.push(buildTaskActions(task))
  }
  if (opts?.notice) children.push({ type: 'ansi-text', props: { lines: [opts.notice] } })
  return children
}

// ── 错误判定（对齐 runtime 形态：错误码优先，message 兜底）────────────────────

function toMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

/** SESSION_NOT_ACTIVE（getCommands 的 live-only 拒绝，错误码 + message 双匹配） */
function isSessionNotActive(e: unknown): boolean {
  const code = (e as { code?: unknown } | null)?.code
  if (code === 'SESSION_NOT_ACTIVE') return true
  return /SESSION_NOT_ACTIVE/.test(toMessage(e))
}

// ── per-session 镜像（快照任务集 / 防抖 / E13 判定值）────────────────────────

interface ReadFailure {
  reason: string
}

interface SessionMirror {
  sessionId: string
  /** 最近一次快照读取结果（数据唯一入口 = 任务库快照文件直读） */
  tasks: ScheduledTask[]
  refreshInFlight: Promise<void> | null
  /**
   * 刷新边沿标记（P-B1）：刷新在途期间 scheduleRefresh 到达即置位；当前轮读取完成
   * 后若仍置位则补跑一轮新读取。每个到达边沿恰产生一次新读取——写后重拉不会被
   * 在途轮的 in-flight 复用吞掉（旧轮读的是触发前的快照，复用即丢边沿）。
   */
  refreshPending: boolean
  /**
   * 在途写门禁（P-A4）：taskId → 写操作在途。登记 = writeGuardPass 检查通过的同一
   * 同步段（覆盖写前重读窗口 + 命令发送窗口）；释放 = handleWrite 全路径 finally
   * （早退分支 / accepted / 回执失败 / 抛异常都算 settle，纯 await 事件语义，无计时器）。
   * 门禁期内该任务的后续写操作即时「操作进行中」notice 不发命令（此刻镜像快照不可信，
   * 基于它的停用/toggle 判定会把重复操作照发出去）。
   */
  writesInFlight: Set<string>
  readFailure: ReadFailure | null
  /** E13 上次判定值：null = 未判定（首次缺省可点）；true/false = 上次 disabled 值（unknown 态保持） */
  commandDisabled: boolean | null
  /** 徽标当前值（空任务 undefined；读失败态保持上次值——全量覆盖语义下插件每次重推完整状态） */
  badge?: string
  /**
   * 入口可见性当前值（true = 任务清单为空，宿主整体不渲染该入口；undefined = 尚未
   * 判定不推，渲染端按缺省 false 显示）。与 badge 同源同刷新节奏：读失败态不重算
   * （undefined 期间或上次值原样重推 = 保持上次值），数据恢复后随下一轮刷新收敛。
   */
  hidden?: boolean
  /**
   * 最近一次操作结果（行内 notice，至多 1 行）。清零点 = 写命令成功路径（setNoticeAndPush
   * null）；overlay 常驻形态下 notice 停留到下一次写操作（成功清零或新提示覆盖）。
   */
  notice: string | null
  disposables: DisposableLike[]
}

// @data-owner #88 —— per-session 任务集镜像（数据唯一入口 = 任务库快照文件直读；权威源 =
// 分片快照，刷新 = 首拉 / onDidActivateSession 读失败自愈 / 写路径无该 id 或受理后重拉，
// 清理 = teardownMirror〔onDidDestroySession〕。resources/plugins 不在 @data-owner 全仓扫描根内，
// 登记见 docs/architecture/data-source-registry.md #88）。
const mirrors = new Map<string, SessionMirror>()

/**
 * 镜像存活判定（P-A2）：teardownMirror 从 map 删除后，任何在途链持有的旧 mirror
 * 引用立即失活。在途刷新 / 推送 / 写链在每个 await 恢复点据此早退——已关会话不再
 * 收到任何迟到 views.update / updateHeaderAction / 写命令，无需额外标记字段。
 */
function isMirrorAlive(mirror: SessionMirror): boolean {
  return mirrors.get(mirror.sessionId) === mirror
}

function teardownMirror(sessionId: string): void {
  const mirror = mirrors.get(sessionId)
  if (!mirror) return
  for (const d of mirror.disposables) {
    try {
      d.dispose()
    } catch (e) {
      // 释放失败不阻断其余清理（订阅表由 runtime clearForSession 兜底）；出声留诊断
      console.warn('[scheduler-manager] dispose failed during teardown:', toMessage(e))
    }
  }
  mirrors.delete(sessionId)
}

/**
 * 镜像挂点 = 会话首次需要徽标/列表时（didActivate / 冷启动兜底两入口汇聚于此）。
 * badge 更新与面板树推送依赖同一刷新链（树持续推送，不随入口显隐挂解）。
 */
function ensureMirror(api: Api, sessionId: string, sink: DisposableLike[]): SessionMirror {
  const existing = mirrors.get(sessionId)
  if (existing) return existing
  const mirror: SessionMirror = {
    sessionId,
    tasks: [],
    refreshInFlight: null,
    refreshPending: false,
    writesInFlight: new Set<string>(),
    readFailure: null,
    commandDisabled: null,
    notice: null,
    disposables: [],
  }
  mirrors.set(sessionId, mirror)
  scheduleRefresh(api, sessionId)
  void reevaluateCommandAvailability(api, mirror)
  return mirror
}

/**
 * 刷新触发（写路径 / 激活信号 / 镜像挂点共用出口）：立即读取。刷新在途时不复用旧轮
 * （旧轮读的是触发前的快照，复用会吞掉「写后重拉」这类新边沿）——改记 pending 边沿，
 * 由当前轮完成后补跑一轮新读取（P-B1）。
 */
function scheduleRefresh(api: Api, sessionId: string): void {
  const mirror = mirrors.get(sessionId)
  if (!mirror) return
  if (mirror.refreshInFlight) {
    mirror.refreshPending = true
    return
  }
  void refresh(api, sessionId)
}

/** 刷新在途时返回在途 promise（并发调用方共享同一轮），否则开启新循环 */
function refresh(api: Api, sessionId: string): Promise<void> {
  const mirror = mirrors.get(sessionId)
  if (!mirror) return Promise.resolve()
  if (mirror.refreshInFlight) return mirror.refreshInFlight
  mirror.refreshInFlight = runRefreshLoop(api, mirror).finally(() => {
    mirror.refreshInFlight = null
  })
  return mirror.refreshInFlight
}

/**
 * 刷新循环（边沿语义）：每轮先清 pending 再读取——读取期间到达的 scheduleRefresh
 * 重新置位，循环据此补跑下一轮；镜像被拆（存活判定失败）即停。每个边沿恰产生
 * 一次新读取。
 */
async function runRefreshLoop(api: Api, mirror: SessionMirror): Promise<void> {
  do {
    mirror.refreshPending = false
    await doRefresh(api, mirror)
  } while (mirror.refreshPending && isMirrorAlive(mirror))
}

/**
 * 快照直读：sessions.get 取 cwd（workspace 分片键）→ schedulerStoreFilePath 推导
 * 路径 → readSchedulerStore 一次 JSON.parse，结果同步进 mirror（tasks / readFailure）。
 * missing / corrupt 按 store 模块语义折叠为空任务集（corrupt 已由 store 模块 warn 留证）；
 * 会话元信息缺失 / fs 错误 → 读失败态（不渲染陈旧行、不显示假空态），返回是否读取
 * 成功。快照读取不依赖 pi 进程存活——dead / 恢复中会话照常可读（任务库分离红利）。
 * 刷新链与写路径共用（写前重读即同一读取，判定真值单一来源）。
 */
async function readTasksIntoMirror(api: Api, mirror: SessionMirror): Promise<boolean> {
  try {
    const info = await api.sessions.get(mirror.sessionId)
    let tasks: ScheduledTask[] = []
    if (info?.cwd) {
      const filePath = schedulerStoreFilePath(resolveAgentDir(), info.cwd, mirror.sessionId)
      const read = readSchedulerStore(filePath)
      if (read.kind === 'ok') tasks = read.tasks
    } else {
      // 会话元信息不可得（已删除的 session 目录等）：按读失败态提示，不静默当空集
      throw new Error(`session metadata unavailable (cwd missing for ${mirror.sessionId})`)
    }
    mirror.readFailure = null
    mirror.tasks = tasks
    return true
  } catch (e) {
    mirror.readFailure = { reason: toMessage(e) }
    return false
  }
}

/** 一轮刷新 = 真值读取 + 树/徽标推送；各 await 恢复点按存活判定早退（P-A2） */
async function doRefresh(api: Api, mirror: SessionMirror): Promise<void> {
  if (!isMirrorAlive(mirror)) return
  await readTasksIntoMirror(api, mirror)
  // 读取 await 期间会话可能已销毁（onDidDestroySession → teardownMirror）：迟到推送早退
  if (!isMirrorAlive(mirror)) return
  await pushTreeAndBadge(api, mirror)
}

/**
 * 推面板树（overlay 定时任务 tab ViewHost 消费）+ headerAction 徽标（每轮数据刷新统一出口）。
 * 读失败态 = 列表区提示（不渲染陈旧行、不显示假空态）；徽标保持上次值。
 */
async function pushTreeAndBadge(api: Api, mirror: SessionMirror): Promise<void> {
  if (!isMirrorAlive(mirror)) return
  const failure = mirror.readFailure
  let tree: GuiComponent[]
  if (failure) {
    tree = [
      { type: 'ansi-text', props: { lines: [`任务库读取失败：${failure.reason} —— 切换会话或下次操作后重试；若持续失败请检查数据目录权限`] } },
    ]
  } else {
    const tasks = mirror.tasks
    tree = buildModalTree(tasks, { notice: mirror.notice ?? undefined })
    const enabledCount = tasks.filter((t) => t.enabled).length
    mirror.badge = enabledCount > 0 ? String(enabledCount) : undefined
    // 「无任务不显示」：任务清单为空 → 入口整体不渲染（hidden=true）；有任务恢复显示。
    // 读失败分支不重算（保持上次值，与徽标「读取中」语义一致）。
    mirror.hidden = tasks.length === 0
  }
  try {
    await api.views.update(SCHEDULER_MODAL_VIEW_ID, tree, { sessionId: mirror.sessionId })
  } catch (e) {
    // best-effort：ViewHost 分区可能尚未挂载（overlay tab 未打开），不重抛——下一轮刷新推送重试收敛
    console.warn('[scheduler-manager] views.update failed:', toMessage(e))
  }
  // views.update await 期间拆镜 → 徽标推送同早退（P-A2 迟到写）
  if (!isMirrorAlive(mirror)) return
  await pushHeaderAction(api, mirror)
}

/** headerAction 推送（字段级当前值全量重推——store set 为全量覆盖，保持语义由插件侧维护） */
async function pushHeaderAction(api: Api, mirror: SessionMirror): Promise<void> {
  if (!isMirrorAlive(mirror)) return
  try {
    await api.ui.updateHeaderAction(HEADER_ACTION_ID, {
      sessionId: mirror.sessionId,
      ...(mirror.badge !== undefined ? { badge: mirror.badge } : {}),
      ...(mirror.commandDisabled !== null ? { disabled: mirror.commandDisabled } : {}),
      ...(mirror.hidden !== undefined ? { hidden: mirror.hidden } : {}),
    })
  } catch (e) {
    // best-effort：徽标推送失败不重抛——下一轮刷新推送重试收敛
    console.warn('[scheduler-manager] updateHeaderAction failed:', toMessage(e))
  }
}

/**
 * E13 按钮灰置（插件侧判定，残留风险 #6 主修）：getCommands('schedule') 纯查询。
 * 未注册 → disabled；SESSION_NOT_ACTIVE → 无法判定（保持上次值，首次缺省可点）；
 * tooltip 文案由宿主渲染端按 availability 三态合成 i18n（SDK 无 i18n，插件不推）。
 */
async function reevaluateCommandAvailability(api: Api, mirror: SessionMirror): Promise<void> {
  try {
    const commands = await api.sessions.getCommands(mirror.sessionId)
    // 查询 await 期间拆镜 → 判定与推送全部早退（P-A2 迟到写）
    if (!isMirrorAlive(mirror)) return
    mirror.commandDisabled = !commands.some((c) => c.name === SCHEDULE_COMMAND_NAME)
  } catch (e) {
    if (!isSessionNotActive(e)) {
      // 其他查询错误：不动判定（保持上次值），但出声留诊断——静默 return 是排查黑洞
      // （按钮灰置异常时无任何宿主侧痕迹可循）
      console.warn(
        `[scheduler-manager] getCommands failed (session=${mirror.sessionId}); keeping last availability:`,
        toMessage(e),
      )
      return
    }
    // SESSION_NOT_ACTIVE：commandDisabled 不变（null = 首次缺省可点；有值 = 保持）
  }
  await pushHeaderAction(api, mirror)
}

// ── 写路径（E5 白名单 + E7/E14 回执文案）────────────────────────

interface WriteArgs {
  id: string
  enabled?: boolean
}

/**
 * action-bar args 收窄（runtime E6 已保证标量；这里只取域值，不信任多余字段）。
 * 只收树内按钮自带的 id/enabled——sessionId 不由按钮携带，归属经 writeSessionIdOf
 * 单独提取（壳层注入通道，见其注释）。
 */
function parseWriteArgs(args: unknown): WriteArgs | null {
  if (!args || typeof args !== 'object') return null
  const record = args as Record<string, unknown>
  if (!isValidTaskId(record.id)) return null
  return {
    id: record.id,
    ...(typeof record.enabled === 'boolean' ? { enabled: record.enabled } : {}),
  }
}

/**
 * 写归属会话提取（唯一来源 = args.sessionId）：壳层 useExtensionHostBridge 仅对
 * scheduler-manager 命令注入 ViewHost scope 归属会话（execute ctx.viewSessionId →
 * 构造 { ...args, sessionId }，其它插件命令 args 逐字节不变）。缺失 / 非字符串 /
 * 空串 → null（拒绝路径：宿主级通知，不发命令，见 handleWrite）。
 */
function writeSessionIdOf(args: unknown): string | null {
  if (!args || typeof args !== 'object') return null
  const sessionId = (args as Record<string, unknown>).sessionId
  return typeof sessionId === 'string' && sessionId.length > 0 ? sessionId : null
}

function subcommandFor(action: 'toggle' | 'run' | 'delete', enabled: boolean): ScheduleWriteSubcommand {
  if (action === 'toggle') return enabled ? 'on' : 'off'
  if (action === 'run') return 'run'
  return 'rm'
}

/** 设置行内 notice（null = 清除陈旧提示）并推一次树（写路径回执统一出口） */
async function setNoticeAndPush(api: Api, sessionId: string, notice: string | null): Promise<void> {
  const mirror = mirrors.get(sessionId)
  if (!mirror) return
  mirror.notice = notice
  await pushTreeAndBadge(api, mirror)
}

/** 宿主级拒绝出口（缺会话归属 / 缺镜像共用）：出声留诊断 + warn 通知，无树落点 */
async function rejectAtHost(
  action: 'toggle' | 'run' | 'delete',
  api: Api,
  warnDetail: string,
  notifyText: string,
): Promise<void> {
  console.warn(`[scheduler-manager] ${action} rejected: ${warnDetail}`)
  try {
    await api.ui.notify('warn', notifyText)
  } catch (e) {
    console.warn('[scheduler-manager] ui.notify failed:', toMessage(e))
  }
}

/**
 * 前置守卫链裁决：任一守卫失败已完成通知/notice 并携带失败返回，主干直接早退。
 * ok 分支携带已登记的在途写槽位（检查 + 置位同段完成，调用方须全路径 finally 释放）。
 */
type WriteGuard =
  | { ok: false }
  | { ok: true; sessionId: string; mirror: SessionMirror; parsed: WriteArgs }

async function writeGuardPass(
  api: Api,
  action: 'toggle' | 'run' | 'delete',
  args: unknown,
): Promise<WriteGuard> {
  // 归属会话唯一来源 = args.sessionId（壳层注入的 ViewHost scope 会话）。缺/非法
  // sessionId：树 notice 按 mirror 分区、无落点 → 宿主级通知（会话无关）+ 出声留
  // 诊断；绝不就近落到其它会话或「最后激活会话」。不发命令。
  const sessionId = writeSessionIdOf(args)
  if (!sessionId) {
    await rejectAtHost(
      action,
      api,
      'args.sessionId missing or invalid',
      '定时任务操作未生效：缺少会话归属 —— 请从任务面板重试',
    )
    return { ok: false }
  }
  // 归属镜像缺失（P-05-3）：树 notice 按 mirror 分区、无落点（setNoticeAndPush 直接
  // return），scheduleRefresh 同样静默——「点了没反应」不能是无痕黑洞。与缺 sessionId
  // 分支同一形态：宿主级 warn 通知 + 出声留诊断，不发命令。
  const mirror = mirrors.get(sessionId)
  if (!mirror) {
    await rejectAtHost(
      action,
      api,
      `mirror missing for session ${sessionId}`,
      '定时任务操作未生效：任务列表未就绪 —— 请从任务面板重试',
    )
    return { ok: false }
  }
  const parsed = parseWriteArgs(args)
  const fallbackSub = subcommandFor(action, parsed?.enabled === true)
  if (!parsed) {
    await setNoticeAndPush(api, sessionId, `操作未生效：无效的任务标识（/schedule ${fallbackSub} <8位id>）`)
    return { ok: false }
  }
  // 在途写门禁（P-A4）：同一任务写操作未 settle 期间，镜像快照处于「写前旧值 /
  // 写后新值」均不可信窗口——此刻做停用/toggle 判定会把重复操作照发出去（重复 off、
  // 停用受理中 run）。即时本地 notice，不发命令。
  // 「检查 + 置位」必须同一同步段：两者之间若有 await（写前重读即一处），首写停在
  // 该窗口时第二次写仍能通过检查，两条命令都会发出（Set.add 幂等只挡重复登记，
  // 挡不住已发出的命令）。登记由 handleWrite 全路径 finally 释放（早退分支与命令
  // settle 同一出口，纯 await 事件语义，无计时器）。
  if (mirror.writesInFlight.has(parsed.id)) {
    await setNoticeAndPush(api, sessionId, '操作进行中，请稍候')
    return { ok: false }
  }
  mirror.writesInFlight.add(parsed.id)
  return { ok: true, sessionId, mirror, parsed }
}

/** 写命令发出与回执处理（受理 / 回执失败 / 抛异常三支；finally 解除在途门禁） */
async function dispatchWrite(
  api: Api,
  sessionId: string,
  mirror: SessionMirror,
  parsed: WriteArgs,
  content: string,
): Promise<void> {
  // 在途登记已由 writeGuardPass 同步置位（见其门禁注释）；这里只负责 settle 后解除
  // （accepted / 回执失败 / 抛异常都算 settle，事件语义无计时器）。
  try {
    const receipt = await api.sessions.sendMessage({
      sessionId,
      role: 'user',
      content,
      requireCommand: SCHEDULE_COMMAND_NAME,
    })
    if (receipt.accepted) {
      // 受理成功（accepted=受理≠送达，不即时判失败）：清旧 notice + 一次事件驱动
      // 重拉收敛快照；不产成功 notice，写后快照仅由重拉与后续事件更新。旧失败
      // notice 必须清掉再推——不清则下一次刷新会把陈旧「操作未生效」与已变更行
      // 一起重推（操作已受理却仍挂失败提示）。主动 push 让清除立即可见（重复推送幂等）。
      await setNoticeAndPush(api, sessionId, null)
      scheduleRefresh(api, sessionId)
      return
    }
    // 回执失败：reason 是诊断/文案，行为分支只看 accepted（E7 词表纪律）。
    // 除 command-missing 外的失败统一走通用重试文案。
    const line =
      receipt.reason === 'command-missing'
        ? '命令不可用，操作未生效 —— 若持续失败，请到 设置 → 扩展检查 该会话的 scheduler 扩展'
        : '操作未生效，请重试'
    await setNoticeAndPush(api, sessionId, line)
  } catch (e) {
    const msg = toMessage(e)
    await setNoticeAndPush(
      api,
      sessionId,
      `操作未生效：${msg}（可手敲 ${content} 重试）`,
    )
  } finally {
    mirror.writesInFlight.delete(parsed.id)
  }
}

async function handleWrite(
  api: Api,
  action: 'toggle' | 'run' | 'delete',
  args: unknown,
): Promise<void> {
  // 前置守卫链（缺会话归属 / 缺镜像 / 无效 id / 在途写）：失败已完成通知并早退
  const guard = await writeGuardPass(api, action, args)
  if (!guard.ok) return
  const { sessionId, mirror, parsed } = guard
  // 在途登记已由 writeGuardPass 同步置位：本函数每个出口（下方全部早退分支与
  // dispatchWrite 的 settle 路径）都经这一个 finally 释放——早退不泄漏门禁。
  try {
    // 写前重读当前真值（P-05-1 / P-05-2）：镜像快照可能落后于任务库（会话内 /schedule
    // 已改状态）或残留上一轮读取失败旧值——确定性拒绝与放行判定一律以刚读到的结果为
    // 准，并同步进镜像（展示与后续刷新跟随同一真值；读失败不当空集/旧值放行）。
    const readOk = await readTasksIntoMirror(api, mirror)
    // 重读 await 期间会话可能已销毁（镜像拆净）：迟到写全部早退（P-A2 同族）
    if (!isMirrorAlive(mirror)) return
    if (!readOk) {
      await setNoticeAndPush(api, sessionId, '任务库读取失败，操作未生效')
      return
    }
    // 归属校验（E5）：任务必须在归属会话刚重读到的任务集——不属于归属会话或已不存在
    // 的任务一律拒绝（不就近匹配其它 mirror），不发命令；重拉自愈与 notice 文案一致。
    const task = mirror.tasks.find((t) => t.id === parsed.id)
    if (!task) {
      await setNoticeAndPush(api, sessionId, '任务已不存在，列表已刷新')
      scheduleRefresh(api, sessionId)
      return
    }
    // 本地确定性事实拒绝①：停用任务立即执行必无效果——即时 notice，不发命令。
    if (action === 'run' && !task.enabled) {
      await setNoticeAndPush(api, sessionId, '任务已停用，立即执行未生效 —— 先恢复任务再执行')
      return
    }
    // 本地确定性事实拒绝②：toggle 目标态等同当前态（面板与快照间的陈旧竞态）——
    // 即时 notice，不发命令；快照收敛交给既有事件驱动重拉，不在此处补拉。
    if (action === 'toggle' && (parsed.enabled === true) === task.enabled) {
      await setNoticeAndPush(
        api,
        sessionId,
        parsed.enabled === true ? '操作未生效：任务已是启用状态' : '操作未生效：任务已是停用状态',
      )
      return
    }
    const sub = subcommandFor(action, parsed.enabled === true)
    const content = buildScheduleCommand(sub, parsed.id)
    if (!content) {
      // 理论不可达（args 与快照已双校验）——白名单防线兜底，绝不发脏命令
      await setNoticeAndPush(api, sessionId, `操作未生效：无效的任务标识（/schedule ${sub} ${parsed.id}）`)
      return
    }
    await dispatchWrite(api, sessionId, mirror, parsed, content)
  } finally {
    mirror.writesInFlight.delete(parsed.id)
  }
}

// ── 激活入口 ─────────────────────────────────────────────────────

export async function activate(context: PluginContext): Promise<void> {
  const { api } = context
  const sink = context.subscriptions

  // 激活镜像挂点（切换会话即时建镜/读失败自愈重拉；写归属不经焦点会话——见头注
  // 「写命令的 sessionId 来源」）
  sink.push(
    api.sessions.onDidActivateSession((session) => {
      const mirror = ensureMirror(api, session.id, sink)
      // 已存在镜像若停在读失败态，激活信号 = 新证据（会话刚被宿主触达），立即重拉自愈；
      // 新建镜像的首次拉取已由 ensureMirror 武装，此处不重复
      if (mirror.readFailure !== null) scheduleRefresh(api, session.id)
    }),
  )
  // 新建会话补挂点（ADR-0097 拉为主改造配套）：session.create 不触发 didActivate
  //（runtime handleSessionCreate 只 reply + 广播会话列表），无镜像则收不到刷新触发
  // ——新会话首轮 /schedule 创建任务后按钮与面板将不出现（漏显示），直到用户切走
  // 再切回。didCreate 即建镜像，首拉推 hidden=true（新会话零任务）。
  sink.push(
    api.sessions.onDidCreateSession((session) => {
      ensureMirror(api, session.id, sink)
    }),
  )
  sink.push(api.sessions.onDidDestroySession((session) => teardownMirror(session.id)))

  // 命令注册（id 与 builtinContributions 声明逐字一致；'.' 合法、':' 被
  // INVALID_COMMAND_ID 拒——复合键 = pluginId:commandId，声明/注册两端同串对上）。
  // toggle/run/delete 服务 overlay 定时任务 tab 树内 action-bar 写操作按钮；
  // open 命令已随插件 modal 链退役（入口点击改道 overlay 直开，不经命令链）。
  await api.commands.register(
    { id: 'scheduler-manager.toggle', title: '暂停/恢复定时任务' },
    (args) => handleWrite(api, 'toggle', args),
  )
  await api.commands.register(
    { id: 'scheduler-manager.run', title: '立即执行定时任务' },
    (args) => handleWrite(api, 'run', args),
  )
  await api.commands.register(
    { id: 'scheduler-manager.delete', title: '删除定时任务' },
    (args) => handleWrite(api, 'delete', args),
  )

  // 冷启动兜底：插件激活晚于首屏时补最近活跃会话的镜像挂点与徽标（写归属不依赖
  // 此处——args.sessionId 注入，见头注；显式 list API——设计 AP-4「主动 pull 用
  // list()/get(sessionId) 的显式会话」）
  try {
    const sessions = await api.sessions.list()
    if (sessions.length > 0) {
      const latest = sessions.reduce((a, b) => (b.lastActiveAt > a.lastActiveAt ? b : a))
      ensureMirror(api, latest.id, sink)
    }
  } catch (e) {
    // best-effort 兜底失败：镜像由 onDidActivateSession / onDidCreateSession 主通路补上，不中断插件激活
    console.warn('[scheduler-manager] cold-start list() failed:', toMessage(e))
  }

  console.log('[scheduler-manager] activated: headerAction + overlay tree consumer ready (event-driven refresh)')
}
