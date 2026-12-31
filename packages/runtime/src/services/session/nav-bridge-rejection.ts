/**
 * bridge `session.navigate_tree` 拒绝形态判定（撤回 / 编辑重发两编排共用）。
 *
 * 为什么单列：pi 侧 host-bridge 的 navigate_tree handler 依赖 bootstrap 命令捕获的
 * command ctx，session 替换（switch_session / new_session / fork / reload）后该 ctx
 * 被 pi 作废——handler 在调用 navigateTree **之前**就抛 `method_unavailable`（消息含
 * `stale after session replacement`）。这种 answered 拒绝零副作用，等价于「未发帧」，
 * 调用方可以安全回退旧 `/__taiji_nav__` 命令链（每次现场生成 command ctx，天然不 stale）；
 * 其余 answered 失败（已产生副作用或结果未知）不得回退——否则已生效的导航会被双发。
 *
 * 判定面是错误结构（code + message 标记串），不依赖错误类：桥接层错误经
 * ChannelRpcError 传递，测试替身也可用同形状普通对象。
 */

/** pi 侧 navigate_tree 对失效 command ctx 的拒绝消息标记（host-bridge staleCommandCtxError）。 */
const STALE_COMMAND_CTX_MARKER = 'stale after session replacement'

/** 是否为 navigate_tree 的 stale command ctx 拒绝（副作用前拒绝，可安全回退旧命令链）。 */
export function isStaleNavigateRejection(error: unknown): boolean {
  if (error === null || typeof error !== 'object') return false
  const e = error as { code?: unknown; message?: unknown }
  return (
    e.code === 'method_unavailable' &&
    typeof e.message === 'string' &&
    e.message.includes(STALE_COMMAND_CTX_MARKER)
  )
}
