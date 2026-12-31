/**
 * Host Bridge 方法契约：主体身份、调用上下文、方法策略与方法登记表。
 *
 * 身份口径（议题 1）：
 * - ownerSessionId：归属主会话 id（artifact / 评论 / GUI 广播用）；
 * - callerSessionId：调用进程自身当前 Session.id（主 pi = 当前会话，孙 pi =
 *   Subagent.sessionId 指向的孙 Session）；
 * - 两者均由认证 principal 在 runtime 推导，不信 payload（payload 里的 sessionId
 *   只能是业务参数，不能覆盖身份）。
 *
 * 方法策略（设计 §6.3）：`allow: 'main' | 'any'` 是 runtime 的结构约束——
 * 孙进程未加载某扩展不是唯一防线，MethodPolicy 在 runtime 二次拦截。
 */
import { HOST_BRIDGE_METHODS, type HostBridgeFeature, type HostBridgeMethod } from './constants'

export type BridgeActor = {
  kind: 'main' | 'subagent'
  subagentId?: string
  runId?: string
}

export type BridgePrincipal =
  | {
      kind: 'main'
      processInstanceId: string
      runtimeEpoch: string
    }
  | {
      kind: 'subagent'
      processInstanceId: string
      runtimeEpoch: string
      rootProcessInstanceId: string
      parentProcessInstanceId: string
      rootSessionId: string
      subagentId: string
      runId: string
      depth: number
      childPid?: number
    }

export type BridgeCallContext = {
  principal: BridgePrincipal
  processInstanceId: string
  /** 归属主会话 id（artifact / 评论 / GUI 广播用） */
  ownerSessionId: string
  /** 调用进程自身当前 Session.id（主 = 当前会话，孙 = 孙 Session.id） */
  callerSessionId: string
  actor: BridgeActor
  /** 请求级取消信号（cancel 帧映射到此） */
  signal: AbortSignal
  /** 幂等键（方法声明 required/optional 时由调用方提供） */
  idempotencyKey?: string
  /**
   * 该连接协商的能力特性集（hello_ok.features；MF-9 feature 策略的校验输入——
   * 声明了 feature 的方法不在协商集内 = method_unavailable）。由 runtime 受理点
   * 从连接握手事实注入，调用方不可伪造。
   */
  features: readonly HostBridgeFeature[]
}

export interface SubagentRawStdoutPayload {
  /** 子代理 record id（合法字符集 [A-Za-z0-9_-]+，防日志文件名清洗碰撞与路径注入）。 */
  subagentId: string
  /**
   * 发送侧已知的根会话 id：逐帧携带（含 degraded/end 标记帧），runtime wiring 校验其
   * 与 principal 根会话一致后按它路由，不采信 ctx.ownerSessionId 动态现值跨会话路由。
   */
  mainSessionId?: string
  lines: string[]

  /**
   * 子代理当前已验证生效模型（canonical "provider/id"）：发送侧进程内 stamp 逐帧读取，
   * 只来自 get_state 回执回读（get_state 先于 prompt 下发、先于 assistant entry 定稿）与 set_model switched 回读
   * （绝不写未回执的 model 覆盖意图），tee 填进 entries 帧 model 供额度归因。
   */
  model?: string

  /**
   * 上游降级标记帧：true = 发送链已丢批（积压超限 / 桥断连期间送达失败），本帧 lines
   * 恒为空。读侧（runtime tee）据此复位帧态并发
   * session.subagentStreamResync 触发重同步（tee 连续翻译失败放弃时才置 degraded）——
   * 丢批不静默缺内容。正常数据帧不带该字段；标记帧与数据帧同通道同序（标记先于后续
   * 数据帧送达），sticky 补发由发送侧 sender 负责。
   */
  degraded?: boolean

  /**
   * 显式流结束标记：sender 在队列 drain 完成后于同一 FIFO 链尾发出（lines 恒空），
   * 驱动 runtime 精确 disposeRecord(mainSessionId, subagentId) 并 log.end()——
   * 释放镜像日志句柄与 tee 状态，不靠桥断连猜测子代理归属。
   */
  end?: boolean
}

export type MethodPolicy = {
  /**
   * 通信方向（MF-9）：`pi-to-runtime` = 入站方法（runtime MethodRouter 注册消费）；
   * `runtime-to-pi` = 反向方法（pi 侧 registerMethod 注册，runtime 只发起调用、
   * MethodRouter 拒绝注册）。每条策略必须显式标注，杜绝「一张表混装两方向、
   * 策略被错误解释成入站规则」的错位。
   */
  direction: 'pi-to-runtime' | 'runtime-to-pi'
  /** 允许的主体范围；'main' = 仅主 pi（孙进程调用返回 not_authorized） */
  allow: 'main' | 'any'
  /** 是否真 dialog（进 HostDialogQueue）；缺省 false */
  interactive?: boolean
  /** 幂等要求 */
  idempotency?: 'none' | 'optional' | 'required'
  /** 需要的能力特性（hello_ok.features 协商；缺席则 method_unavailable） */
  feature?: HostBridgeFeature
}

/**
 * 方法名 → 策略（method contract map 闭集）。表外方法 method_not_found。
 * 每条策略显式标 direction（两方向闭集不混表）；表内缺省字段由 runtime
 * defaultPolicy 兜底（direction 'pi-to-runtime' / allow 'any' / 非交互 / 无幂等）。
 */
export const HOST_BRIDGE_METHOD_POLICIES: Readonly<Record<HostBridgeMethod, MethodPolicy>> = {
  // ── 机器 RPC（无真人对话框）──
  'artifact.register': { direction: 'pi-to-runtime', allow: 'any', feature: 'artifact' },
  'artifact.present': { direction: 'pi-to-runtime', allow: 'any', feature: 'artifact' },
  'artifact.comments_list': { direction: 'pi-to-runtime', allow: 'any', feature: 'artifact' },
  'artifact.comment_respond': { direction: 'pi-to-runtime', allow: 'any', feature: 'artifact' },
  'canvas.call': { direction: 'pi-to-runtime', allow: 'any', feature: 'canvas' },
  // 实际方向核查（MF-9）：workflow.control 由 runtime 反向调用（callPiBridge → pi 侧
  // registerDeferredMethod("workflow-next", ...) 注册的 provider，与工具面共用
  // runWorkflowControlAction），是 runtime-to-pi 方法，非入站机器 RPC。
  'workflow.control': { direction: 'runtime-to-pi', allow: 'main', feature: 'workflow-control' },
  'session.create': { direction: 'pi-to-runtime', allow: 'main', feature: 'session-manager', idempotency: 'required' },
  'session.send': { direction: 'pi-to-runtime', allow: 'any', feature: 'session-manager', idempotency: 'optional' },
  'session.history': { direction: 'pi-to-runtime', allow: 'any', feature: 'session-manager' },
  'session.status': { direction: 'pi-to-runtime', allow: 'any', feature: 'session-manager' },
  'session.list': { direction: 'pi-to-runtime', allow: 'main', feature: 'session-manager' },
  'session.abort': { direction: 'pi-to-runtime', allow: 'main', feature: 'session-manager' },
  'session.delete': { direction: 'pi-to-runtime', allow: 'main', feature: 'session-manager', idempotency: 'required' },
  'session.archive': { direction: 'pi-to-runtime', allow: 'main', feature: 'session-manager', idempotency: 'required' },
  'session.watch': { direction: 'pi-to-runtime', allow: 'main', feature: 'session-manager' },
  'session.set_model': { direction: 'pi-to-runtime', allow: 'main', feature: 'session-manager' },
  'message.manage': { direction: 'pi-to-runtime', allow: 'any', feature: 'session-manager' },
  // allow 保持 'any'：除主 pi 内嵌 runner 外，嵌套子代理进程内 runner 也会经其自身子桥
  // 上报其子 task pi 的 stdout（一刀切 allow:'main' 会误杀嵌套子代理实时流）。越权防线在
  // runtime wiring handler：mainSessionId 与 principal 根会话核对 + 子桥目标 subagentId
  // 限定自身/桥后代子树（拒绝伪造兄弟）+ record id 字符集白名单。
  'subagent.raw_stdout': { direction: 'pi-to-runtime', allow: 'any', feature: 'commands' },
  // ── 命令式控制（runtime → pi 反向方法；pi 侧注册面 = host-bridge registerMethod +
  // 各扩展 deferred providers；runtime MethodRouter 对这些方法拒绝注册）──
  'system_prompt.get_current': { direction: 'runtime-to-pi', allow: 'main', feature: 'commands' },
  'session.navigate_tree': { direction: 'runtime-to-pi', allow: 'main', feature: 'commands' },
  'session.inject_custom_message': { direction: 'runtime-to-pi', allow: 'main', feature: 'commands' },
  'background.reconcile': { direction: 'runtime-to-pi', allow: 'main', feature: 'commands' },
  'context.compact': { direction: 'runtime-to-pi', allow: 'main', feature: 'commands' },
  'models.refresh': { direction: 'runtime-to-pi', allow: 'main', feature: 'commands' },
  'plan.abort': { direction: 'runtime-to-pi', allow: 'main', feature: 'commands' },
  'subagent.model_set': { direction: 'runtime-to-pi', allow: 'main', feature: 'commands' },
  // ── 对话框（真 dialog 进 HostDialogQueue）──
  'ui.select': { direction: 'pi-to-runtime', allow: 'any', interactive: true, feature: 'ui-dialog' },
  'ui.confirm': { direction: 'pi-to-runtime', allow: 'any', interactive: true, feature: 'ui-dialog' },
  'ui.input': { direction: 'pi-to-runtime', allow: 'any', interactive: true, feature: 'ui-dialog' },
  'ui.editor': { direction: 'pi-to-runtime', allow: 'any', interactive: true, feature: 'ui-dialog' },
  'ui.form': { direction: 'pi-to-runtime', allow: 'any', interactive: true, feature: 'ui-dialog' },
  'plan.review': { direction: 'pi-to-runtime', allow: 'any', interactive: true, feature: 'ui-dialog' },
  'permission.approval': { direction: 'pi-to-runtime', allow: 'any', interactive: true, feature: 'ui-dialog' },
  'scheduler.create': { direction: 'pi-to-runtime', allow: 'any', interactive: true, feature: 'ui-dialog' },
  // ── 主体签发（父进程为下一代签发独立票据；pi 调 runtime，runtime wiring 注册消费）──
  'host.issue_child_bootstrap': { direction: 'pi-to-runtime', allow: 'any', feature: 'child-bootstrap' },
}

/** pi → runtime 入站方法闭集（MethodRouter 可注册面；反向方法被 register 拒绝）。 */
export const PI_TO_RUNTIME_METHODS = HOST_BRIDGE_METHODS.filter(
  (method): method is HostBridgeMethod => HOST_BRIDGE_METHOD_POLICIES[method]?.direction === 'pi-to-runtime',
)

export type PiToRuntimeMethod = (typeof PI_TO_RUNTIME_METHODS)[number]

/**
 * 真 dialog 方法闭集（HostDialogQueue 只收这些；ui.notify / gui.widget_set 不进队列，
 * canvas.* 是纯机器 RPC 移出队列）。
 */
export const HOST_DIALOG_METHODS = [
  'ui.select',
  'ui.confirm',
  'ui.input',
  'ui.editor',
  'ui.form',
  'plan.review',
  'permission.approval',
  'scheduler.create',
] as const

export function isHostDialogMethod(method: string): boolean {
  return (HOST_DIALOG_METHODS as readonly string[]).includes(method)
}

/**
 * bridge dialog 方法 → dialogKind + 变体键（extension.dialog 帧 payload 的判别字段，
 * 前端按键分流渲染；词表 SSOT = shared protocol 'extension.dialog' payload 注释）。
 *
 * params 形状契约（MF-10 收口：消「options[0] 同形状」两套说法，逐方法写准）：
 * - ui.form：{ questions, allowCancel?, expectTurn? }（pi 调用点形状；帧构造单源
 *   buildRichInteractionFrame 按 legacy 同款规则过滤/归一/条件落键）
 * - plan.review：{ docs, selfReview? }（request 同形状；docs 永不入帧，派生视图链承载）
 * - permission.approval：{ title, options }
 * - scheduler.create：{ scheduleDraft }（draft 源变体，非 uiFormInteract options[0]——
 *   已裁决例外；旧链 questions 源表单的 expectTurn:false 语义由帧恒带 expectTurn:false 承接）
 * 帧形状规则单源 = runtime transport rich-interaction-frame.ts（bridge 与 legacy
 * event-adapter 共用；测试对拍两通道帧关键键全等）。
 */
export const HOST_DIALOG_METHOD_FRAME: Readonly<Record<string, {
  dialogKind: 'confirm' | 'select' | 'input' | 'editor'
  variantKeys?: Readonly<Record<string, unknown>>
}>> = {
  'ui.select': { dialogKind: 'select' },
  'ui.confirm': { dialogKind: 'confirm' },
  'ui.input': { dialogKind: 'input' },
  'ui.editor': { dialogKind: 'editor' },
  // 统一提问表单（FormOverlay 渲染 questions；formQuestions 由 params.questions 过滤后落帧）
  'ui.form': { dialogKind: 'select', variantKeys: { form: true } },
  // plan 审批条三键（前端 C4 分流 PlanReviewBar）
  'plan.review': { dialogKind: 'select', variantKeys: { planReview: true } },
  // permission 审批等待（侧栏 waiting 态计入）
  'permission.approval': { dialogKind: 'select', variantKeys: { permission: true } },
  // scheduler 创建确认（FormOverlay draft 源：扁平 FormResult 应答）。form:true 必带——
  // renderer 富交互消费门（isRichInteractionFrame）只放行 form ∨ planReview，缺它则
  // bridge 帧 renderer 两头不可达（旧链 event-adapter scheduler 分支同样落 form:true）。
  // expectTurn:false 恒落帧（MF-10：command handler 内 select 提交后无 turn 跟随，缺它
  // renderer pendingSend 假忙残留——useExtensionUI 只在 expectTurn===false 才清 pendingSend）。
  'scheduler.create': { dialogKind: 'select', variantKeys: { form: true, scheduleCreate: true, expectTurn: false } },
}

export function policyForMethod(method: string): MethodPolicy | undefined {
  return (HOST_BRIDGE_METHOD_POLICIES as Record<string, MethodPolicy | undefined>)[method]
}
