/**
 * host-thin-commands —— 宿主薄命令表与执行体（tray-panel-interact §3.3 D4 / U3 段 2）。
 *
 * 独立叶子模块（对齐 notify-toast.ts / ui-response-feedback.ts 先例）：useExtensionHostBridge
 * 的 commandExecutor 分叉单点消费本模块；壳层 toast + i18n + session api 依赖不进 core
 * （core headless 不持 UI）。
 *
 * 四条 id 前缀 taiji. 的宿主域命令：action-bar commandId 命中后直转 session 域 RPC
 * （session.subagentAction / session.workflowAction——已实装且被 SubagentTab 续聊/中止
 * 消费，设计 AS5），不经 plugin.executeCommand（后者是 provider 型插件 worker 链，pi 扩展
 * 侧命令不在其命令表，设计 AS4 分叉）。全程不开 agent turn：subagentAction 直连不经 LLM；
 * workflowAction 是 runtime 拼 /workflows 命令注入、命令轮无模型调用。
 *
 * workflow-next 域新增两条（B5 G5-4 冻结契约，供 G5-2 托盘引用）：taiji.workflowDiscard /
 * taiji.workflowSetModel——执行体与 renderer 新 overlay 操作条共用 stores/workflow-next
 * 的 sendWorkflowNextAction 单源 seam（同一 wire 契约 session.workflowAction
 * stop/discard/resume/setModel 动词，随 G5-3 落盘）；载荷 {sessionId?, runId, model?}：
 * args.sessionId 缺席时回退 drawer 绑定焦点会话（托盘形态），overlay 形态显式传
 * args.sessionId 对齐浮层归属会话。setModel 的 model 形状 = ModelSelection
 * {provider, modelId, thinkingLevel?}（选档缺省由派发侧四象限「仅模型 → 最高档」承接）。
 *
 * 回执契约（AX4 / tray-panel-interact §3.1 终态交互样例与 V3/V4 通过标准：成功路径也要求
 * 「toast 回执出现」，与行状态翻转并存）：RPC 成功 → info toast 回执（useToast 词表
 * error/info/warning 无 success 档，info = 命令回显语义）；RPC reject → 错误 toast（失败
 * 原因 + 恢复指引），不写行状态、不乐观翻转——行状态事实源是扩展进程 SubagentStore 全量重推
 * （SC5/SC7），宿主只读；SubagentTab store 的 cancelSubagent 乐观翻边归 drawer 详情页自己
 * 回滚，托盘行不复制该形态。
 */
import { HOST_PLUGIN_ID, toErrorMessage, type CommandRegistry } from '@taiji/core'
import { getBoundSessionId } from '@taiji/core/domain/drawer'
import type { ModelSelection } from '@taiji/shared/workflow-next'
import i18n from '@/i18n'
import { useToast } from '@/composables/useToast'
import { sendWorkflowNextAction } from '@/stores/workflow-next'
import { session as sessionApi } from '@/api'

/** 非 setup 上下文可用的翻译窄口（subagent-composer-lane 同款：vue-i18n 复杂重载 cast 成单签名）。 */
const tFn = i18n.global.t as (key: string, params?: Record<string, unknown>) => string

/** 宿主命令 id 前缀（与 BUILTIN_NAMESPACE 的 ui. 同思路：id 前缀区分宿主域，防与插件命令表撞名）。 */
const HOST_COMMAND_PREFIX = 'taiji.'

/** 宿主薄命令记录：标题 + 成功/失败回执键 + 执行体。 */
type HostThinCommand = {
  title: string
  /** RPC 失败 toast 的 i18n key（失败原因 + 恢复指引）。 */
  failureKey: string
  /** RPC 成功回执 toast 的 i18n key（终态交互样例「已取消 reviewer」形态，V3/V4）。 */
  successKey: string
  /** 成功回执的目标参数键（args 内承载用户可辨识 id 的键；宿主拿不到显示名——扩展
   *  按钮声明只承载标量 id，回执回显该 id 供用户对回记录）。 */
  targetArg: string
  /** 执行体；sessionId 由调用方传入（drawer 域绑定的焦点会话）。 */
  run: (sessionId: string, args: Record<string, unknown>) => Promise<void>
}

/** 协议 args 归一（action-bar args 只许标量）：非对象 → 空对象（参数缺失由 hostStringArg fail-fast 出声）。 */
function toScalarArgs(args: unknown): Record<string, unknown> {
  if (typeof args !== 'object' || args === null) return {}
  return args as Record<string, unknown>
}

/** 薄命令标量参数读取：缺失 / 空串 / 非字符串 → throw（按钮声明缺失不静默降级成空 RPC）。 */
function hostStringArg(args: Record<string, unknown>, key: string): string {
  const value = args[key]
  if (typeof value !== 'string' || value === '') {
    throw new Error(tFn('shell.hostCommand.missingArg', { param: key }))
  }
  return value
}

/** 可选标量参数读取（args.sessionId 对齐通道）：非非空字符串 → undefined（回落绑定会话）。 */
function hostOptionalStringArg(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key]
  return typeof value === 'string' && value !== '' ? value : undefined
}

/**
 * model 参数读取（taiji.workflowSetModel）：{provider, modelId(, thinkingLevel)} 形状运行时
 * 护栏——形状不符 → throw（坏载荷不出空 RPC），相符 → ModelSelection（thinkingLevel 仅在
 * 非空字符串时携带，undefined 经 JSON 序列化自然丢弃）。
 */
function hostModelArg(args: Record<string, unknown>): ModelSelection | undefined {
  const value = args['model']
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'object') {
    throw new Error(tFn('shell.hostCommand.missingArg', { param: 'model' }))
  }
  const shape = value as Record<string, unknown>
  if (typeof shape['provider'] !== 'string' || shape['provider'] === '') {
    throw new Error(tFn('shell.hostCommand.missingArg', { param: 'model.provider' }))
  }
  if (typeof shape['modelId'] !== 'string' || shape['modelId'] === '') {
    throw new Error(tFn('shell.hostCommand.missingArg', { param: 'model.modelId' }))
  }
  const thinkingLevel = shape['thinkingLevel']
  return {
    provider: shape['provider'],
    modelId: shape['modelId'],
    ...(typeof thinkingLevel === 'string' && thinkingLevel !== '' ? { thinkingLevel } : {}),
  }
}

/**
 * 宿主薄命令表（D4）：id → 记录。参数映射（按钮 args → transport 词表）：
 * - subagentCancel：args.subagentId → subagentAction('cancel', { subagentId })——record.id
 *   即 subagentId，值同一仅键名映射（设计 D4 实读依据）；
 * - subagentRetry：args.slug + args.task → subagentAction('start', ...)（同任务重派发新记录）；
 * - workflowAbort / workflowResume：args.runId → workflowAction('stop' | 'resume', runId)
 *   （B6 G6-2b：abort 旧动词已收敛为 stop；命令 id 保留避免协议声明改动）。
 * - workflowDiscard / workflowSetModel：args.{sessionId?, runId, model?} →
 *   sendWorkflowNextAction（stores/workflow-next 单源 seam；args.sessionId 缺席回落绑定会话）。
 */
const HOST_THIN_COMMANDS = new Map<string, HostThinCommand>([
  [
    'taiji.subagentCancel',
    {
      title: '取消子代理',
      failureKey: 'shell.hostCommand.cancelFailed',
      successKey: 'shell.hostCommand.cancelDone',
      targetArg: 'subagentId',
      run: (sessionId, args) =>
        sessionApi.subagentAction(sessionId, 'cancel', { subagentId: hostStringArg(args, 'subagentId') }),
    },
  ],
  [
    'taiji.subagentRetry',
    {
      title: '重试子代理',
      failureKey: 'shell.hostCommand.retryFailed',
      successKey: 'shell.hostCommand.retryDone',
      targetArg: 'slug',
      run: (sessionId, args) =>
        sessionApi.subagentAction(sessionId, 'start', {
          slug: hostStringArg(args, 'slug'),
          task: hostStringArg(args, 'task'),
        }),
    },
  ],
  [
    'taiji.workflowAbort',
    {
      title: '中止工作流',
      failureKey: 'shell.hostCommand.abortFailed',
      successKey: 'shell.hostCommand.abortDone',
      targetArg: 'runId',
      run: (sessionId, args) => sessionApi.workflowAction(sessionId, 'stop', hostStringArg(args, 'runId')),
    },
  ],
  [
    'taiji.workflowResume',
    {
      title: '续跑工作流',
      failureKey: 'shell.hostCommand.resumeFailed',
      successKey: 'shell.hostCommand.resumeDone',
      targetArg: 'runId',
      run: (sessionId, args) => sessionApi.workflowAction(sessionId, 'resume', hostStringArg(args, 'runId')),
    },
  ],
  [
    // workflow-next 域冻结契约（B5 G5-4）：G5-2 托盘 / renderer 新 overlay 操作条共用
    // sendWorkflowNextAction seam（stop/discard/setModel 动词随 G5-3 落盘，未知动词由
    // runtime 拒绝 fail-visible）。
    'taiji.workflowDiscard',
    {
      title: '废弃工作流',
      failureKey: 'shell.hostCommand.wfDiscardFailed',
      successKey: 'shell.hostCommand.wfDiscardDone',
      targetArg: 'runId',
      run: (sessionId, args) =>
        sendWorkflowNextAction(
          hostOptionalStringArg(args, 'sessionId') ?? sessionId,
          'discard',
          hostStringArg(args, 'runId'),
        ),
    },
  ],
  [
    'taiji.workflowSetModel',
    {
      title: '改工作流模型',
      failureKey: 'shell.hostCommand.wfSetModelFailed',
      successKey: 'shell.hostCommand.wfSetModelDone',
      targetArg: 'runId',
      run: (sessionId, args) =>
        sendWorkflowNextAction(
          hostOptionalStringArg(args, 'sessionId') ?? sessionId,
          'setModel',
          hostStringArg(args, 'runId'),
          hostModelArg(args),
        ),
    },
  ],
])

/**
 * commandExecutor 分叉入口（壳层 commandExecutor.execute 单点调用）：id 命中薄命令表
 * （taiji. 前缀 + 表内）→ 执行并返回 true；未命中 → 返回 false，调用方回落既有 provider 链
 * （scheduler-manager 三按钮实证零变化）。taiji. 前缀的 id 永不泄漏进 provider 链。
 *
 * sessionId 取 drawer 域绑定的焦点会话（托盘面板分区恒等于焦点会话）；回执走 toast 双档
 * （AX4 可见反馈）：RPC 成功 → info 回执（目标 id 回显，V3/V4「toast 回执出现」）；RPC
 * reject → 错误 toast（失败原因 + 恢复指引，RL6）。两条路径都不写行状态、不乐观翻转。
 *
 * 失败信号双通道（tray-panel-interact §3.3 D5 in-flight settle）：toast 是用户可见的失败
 * 反馈；出 toast 后原错重抛，让 commandRegistry.execute 的 Promise 以 reject 落地——壳层
 * ACTION_EXECUTOR_KEY 执行器把该 Promise 透传给 Actionbar confirm 两段式的在途态复位
 * （reject → 相位回 idle + RL2 置灰）。只吞不抛时回执恒 resolve，WS 断连下点击取消/中止/
 * 续跑/重试后无重推、按钮永久滞留转圈+禁用（D5 修复前实测形态）。
 */
export async function executeHostThinCommand(id: string, args: unknown): Promise<boolean> {
  if (!id.startsWith(HOST_COMMAND_PREFIX)) return false
  const cmd = HOST_THIN_COMMANDS.get(id)
  if (cmd === undefined) return false
  const sessionId = getBoundSessionId()
  if (sessionId === null) {
    // 结构态失败（托盘面板未挂载到会话）：文案自带恢复指引，不套命令专属失败键
    useToast().error(tFn('shell.hostCommand.noTargetSession'))
    return true
  }
  const scalarArgs = toScalarArgs(args)
  try {
    await cmd.run(sessionId, scalarArgs)
    // 成功回执（终态交互样例 / V3/V4「toast 回执出现」）：目标 id 回显供用户对回记录；
    // targetArg 在成功路径必为非空串（缺失已被 hostStringArg fail-fast 走 catch），无
    // undefined 字面风险。行状态翻转仍由扩展 SubagentStore 重推承担（宿主只读）。
    useToast().info(tFn(cmd.successKey, { target: String(scalarArgs[cmd.targetArg]) }), { sessionId })
  } catch (e) {
    useToast().error(tFn(cmd.failureKey, { error: toErrorMessage(e) }), { sessionId })
    // 失败信号上浮（见函数头「失败信号双通道」）：toast 已给用户可见反馈，重抛让 dispatch
    // 链回执以 reject 落地，Actionbar 在途态据此复位（不重抛则恒 resolve，按钮永久滞留）
    throw e
  }
  return true
}

/**
 * 宿主薄命令登记（init 装配点、CommandRegistry 创建后调用）：四条 taiji.* 命令进表——
 * action-bar commandId 的解析前提（RL2：未注册时 CommandRegistry.execute 发 ERR6 error
 * 事件出声，不静默失效）与 commandExecutor 分叉查表的命中源。幂等（registerCommand 同 id
 * 覆盖），重复 init 无害。
 *
 * 可见性结论（设计待验证检查点）：type 缺省 'command'，CommandPopover 合并源
 * resolveSlashCommands 只收 slashCommand 型 → 薄命令不进 slash 命令面板可见集；
 * CommandRecord.title 当前零渲染消费方，取宿主自持中文标题（对齐 scheduler-manager
 * 插件命令注册的 title 字面量先例）。
 */
export function registerHostThinCommands(commandRegistry: CommandRegistry): void {
  for (const [id, thin] of HOST_THIN_COMMANDS) {
    commandRegistry.registerCommand({ id, title: thin.title, pluginId: HOST_PLUGIN_ID })
  }
}
