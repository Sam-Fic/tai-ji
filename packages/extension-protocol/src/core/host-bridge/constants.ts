/**
 * Host Bridge 共享契约常量（闭集词表单源）。
 *
 * 位置理由：协议类型/帧 guard/错误码/method contract map 放 extension-protocol
 * （纯数据与纯函数，inline 进各扩展 bundle 无副作用）；有状态 PiBridgeClient 放
 * pi-host-bridge（globalThis[Symbol.for] + version 校验保证进程内唯一实例）。
 * 不新增第 11 个包（锁定终案 10 包）。
 */

/** 协议版本（hello/hello_ok 协商；不兼容即 hello 拒绝，不降级重试）。 */
export const HOST_BRIDGE_PROTOCOL_VERSION = 1

/** 主 pi bootstrap 内部命令名（stdin 内部命令，唯一长期保留的 bootstrap 信令）。 */
export const HOST_BRIDGE_BOOTSTRAP_COMMAND = '__taiji_host_bridge_bootstrap__'

/** 孙 pi bootstrap 走同一条 stdin 内部命令（payload 带独立票据与主体身份）。 */
export const HOST_BRIDGE_BOOTSTRAP_COMMAND_LINE = `/${HOST_BRIDGE_BOOTSTRAP_COMMAND}`

/** 进程级单例槽（Symbol.for 跨 bundle 共享；存 version 字段校验防跨版本错配）。 */
export const HOST_BRIDGE_CLIENT_SLOT_KEY = 'taiji.pi-bridge.client'
export const HOST_BRIDGE_CLIENT_SLOT_VERSION = 1

/** runtime IPC 端点 family（getIpcEndpoint().addressFor(dataDir, family)）。 */
export const HOST_BRIDGE_ENDPOINT_FAMILY = 'pi-host-bridge'

/**
 * 能力协商特性闭集（hello_ok.features）。调用前 fallback 只认「对端明确声明不支持」
 * （feature 缺席）或未配置通道，禁止已发后回退（双发）；runtime 侧 MethodRouter 对
 * 声明了 feature 的方法强制校验协商集（不在集内 method_unavailable）。
 */
export const HOST_BRIDGE_FEATURES = [
  'artifact',
  'canvas',
  'session-manager',
  'workflow-control',
  'ui-dialog',
  'commands',
  'child-bootstrap',
] as const

export type HostBridgeFeature = (typeof HOST_BRIDGE_FEATURES)[number]

/** 帧类型闭集。 */
export const BRIDGE_FRAME_TYPES = ['hello', 'hello_ok', 'call', 'result', 'cancel', 'event'] as const

/** 方法名闭集（pi → runtime 入站）。表外方法 method_not_found（不自动 fallback）。
 * 收窄裁决（阶段 8 检查 MF-8）：只收有实现且有生产调用方的方法——runtime-to-pi
 * 反向方法由 MethodPolicy.direction 标注（见 methods.ts），不在本表方向语义内；
 * subagent.cancel/message/start、subagent_log.report、ui.notify、gui.widget_set
 * 曾登记却零实现零调用，已剔除（后续按需重进词表，须同批带实现与调用方）。
 */
export const HOST_BRIDGE_METHODS = [
  // 机器 RPC：artifact
  'artifact.register',
  'artifact.present',
  'artifact.comments_list',
  'artifact.comment_respond',
  // 机器 RPC：canvas
  'canvas.call',
  // 机器 RPC：workflow
  'workflow.control',
  // 机器 RPC：session-manager actions + message.manage
  'session.create',
  'session.send',
  'session.history',
  'session.status',
  'session.list',
  'session.abort',
  'session.delete',
  'session.archive',
  'session.watch',
  'session.set_model',
  'message.manage',
  'subagent.raw_stdout',
  // 命令式控制（runtime → pi 反向方法；pi 侧 registerMethod 面，runtime MethodRouter
  // 拒绝注册这些方法——direction 校验见 method-router）
  'system_prompt.get_current',
  'session.navigate_tree',
  'session.inject_custom_message',
  'background.reconcile',
  'context.compact',
  'models.refresh',
  'plan.abort',
  'subagent.model_set',
  // 对话框
  'ui.select',
  'ui.confirm',
  'ui.input',
  'ui.editor',
  'ui.form',
  'plan.review',
  'permission.approval',
  'scheduler.create',
  // 主体签发（父进程为下一代签发独立票据；pi → runtime 方向，runtime 注册消费）
  'host.issue_child_bootstrap',
] as const

export type HostBridgeMethod = (typeof HOST_BRIDGE_METHODS)[number]

/** 错误码闭集（ChannelRpcError.code）。业务域原始错误码（ownership_mismatch 等）原样透传。 */
export const BRIDGE_ERROR_CODES = [
  'not_connected',
  'transport_closed',
  'method_not_found',
  'method_unavailable',
  'invalid_params',
  'not_authorized',
  'handlers_not_ready',
  'cancelled',
  'delivery_persist_failed',
  'unsupported_capability',
] as const

export type BridgeErrorCode = (typeof BRIDGE_ERROR_CODES)[number]

/** 通道层 outcome（只描述本次 RPC 帧到达情况，绝不写入领域状态）。 */
export const CHANNEL_OUTCOMES = ['not_sent', 'unknown', 'answered'] as const

export type ChannelOutcome = (typeof CHANNEL_OUTCOMES)[number]

/**
 * sensitive 字段（bootstrap payload / openHostBridge 参数与结果）——禁止进入日志、
 * 错误正文、测试快照。redaction 在序列化前按 key 名闭集剥除。
 */
export const BRIDGE_SENSITIVE_FIELDS = ['ticket'] as const
