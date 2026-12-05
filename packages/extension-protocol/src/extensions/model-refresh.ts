/**
 * 模型快照刷新命令（内部命令名单源）：写侧 = @zhushanwen/pi-provider-live-sync 的
 * `pi.registerCommand` 注册，读侧 = runtime SessionModelControl 的按需触发。
 *
 * 为什么需要这条命令：pi 的可用模型集合冻结在 spawn 时刻（`set_model` 从
 * `session.modelRuntime.getAvailableSnapshot()` 解析），pi 自身没有 refresh RPC、没有文件
 * watcher。运行中新增 provider/模型/凭据后直接切换会 `Model not found`，只能重开会话。
 * 刷新动作本身 pi 完全支持（`ModelRuntime.refresh()` 首行即重读磁盘配置，且 pi 自己在
 * registerProvider 等处以 `void this.refresh({allowNetwork:false})` 常态调用），缺的只是
 * 「让 runtime 按需触发一次」的入口——即本命令。
 *
 * 为什么命令名必须是单源常量（而非既有先例 `__taiji_nav__` / `__taiji_compact__` 的
 * 「字面量锤定 + 双向注释」）：本条命令的名字错配后果是**静默双向失效**——runtime 发一条
 * 没人注册的命令（pi 会把它当普通 prompt 直投 LLM），扩展注册一条没人调用的命令；两边都
 * 不报错，表现为「切模型仍然失败」，归因成本极高。常量同源 import 让漂移在编译期即失败。
 *
 * 双下划线前缀 = 内部命令（前端 internal-command-filter 过滤，不显示在 slash 浮层），
 * 与 `__taiji_nav__` / `__taiji_compact__` / `__taiji_get_system_prompt__` 同一约定。
 */
export const REFRESH_MODELS_COMMAND = '__taiji_refresh_models__' as const

/** 注册名形态（无斜杠）：pi `getCommands` 返回的扩展命令 name，`sendSystemCommand`
 * 的 `requireCommand` 在册探测按此形态匹配（同一契约的两个形态，改名必须同批）。 */
export const REFRESH_MODELS_COMMAND_NAME = REFRESH_MODELS_COMMAND
