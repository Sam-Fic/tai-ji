/**
 * session-manager 请求的 title marker。runtime event-adapter 和 handler
 * 检测此 marker 区分 session-manager 请求与普通 select。
 *
 * NUL 前缀确保不会与 extension 正常的 select title 冲突。
 * 与 ASK_USER_MARKER / GUI_WIDGET_MARKER 同理。
 */
export const SESSION_MANAGER_MARKER = '\x00TAIJI_SESSION_MANAGER'

/**
 * 11 个 action 的运行时集合（与 SessionManagerAction 类型同源——types.ts 从此派生）。
 * event-adapter 用它把 JSON 解析出的 action 字符串收窄为联合类型，
 * 非法值折叠为 '__malformed__' 哨兵（与 handler default 分支同走 cancelled）。
 *
 * 'delete' / 'archive'（session-manager-archive-delete U2）：终局操作双 action——
 * delete 整树废纸篓不可恢复（USER-INITIATED ONLY，约束承载在 extension 工具文案层）、
 * archive 归档退场可由用户恢复；扩展归属校验在 runtime handler 侧（协议层只定契约）。
 *
 * 'watch'（notify-once D6）：通知债权的纯应答通道——单键 params={notifyId} 寻址、
 * 不传 timeout、fire-and-forget 长挂 select；必须在本集合内，否则 event-adapter
 * 把它折叠成 '__malformed__'（旧 runtime 兼容象限的静默降级形态），watch 永远到不了
 * handler 路由。
 *
 * 'manage'（unified-delivery-semantics v13.1 E 档）：message_manage 工具面的转发
 * action——agent 工具唯一对外入口（design §6），params 携 {target, action, 定位键}，
 * runtime handler 路由到 MessageManageService（pending/landed 两层语义）。工具注册
 * 落点 = subagent-workflow 扩展（d5 §2.1 波 6 终裁：session-manager 扩展被孙进程
 * 剔除，message_manage「任意目标」要求子代理进程可达）。旧 runtime 兼容象限：
 * 集合外值折叠 '__malformed__' 同款防线保护本 action。
 *
 * 'setModel'（2026-12）：set_session_model 工具的转发 action。模型切换的事实源
 * 在 runtime（pi 进程的 set_model RPC + 读回 + 状态广播），扩展侧不能自写——
 * 必须经本通道复用 sessionService.switchModel/setThinkingLevel 的既有编排。
 */
export const SESSION_MANAGER_ACTIONS = [
  'create',
  'send',
  'history',
  'status',
  'list',
  'abort',
  'delete',
  'archive',
  'watch',
  'manage',
  'setModel',
] as const
