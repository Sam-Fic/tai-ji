/**
 * 容器导航执行器注入 key —— rendering-protocol 交互原语（action-bar / list-tree）与
 * 宿主壳层的注入契约（容器扩展点统一 §6.4 导航原语）。
 *
 * hostAction 的执行端（校验 + 容器状态写入）在 core ContainerNavigationExecutor，由壳层
 * （useExtensionHostBridge）装配并经本 key provide；原语组件只认 key 不认实现（对齐
 * ACTION_EXECUTOR_KEY 既有范式；key symbol 必须跨包同一实例，故经 barrel 导出给消费方）。
 * 本文件不 import core 类型，避免 ui→core 反向依赖（同 action-executor-key.ts 裁决）。
 *
 * VIEW_SCOPE_SESSION_KEY 是会话注入的第一档来源：视图宿主（ViewHost）按自身 scope provide
 * 组件树所属会话的**响应式源**（跨会话复用同一挂载位时 scope prop 会变），dispatch 时
 * unref 取当前值后随请求透传；无视图上下文的挂载位（对话流内嵌树、托盘 widget）不
 * provide，inject 缺省 undefined → 执行器回退焦点会话（§6.4 优先级第二档）。
 */
import { unref } from 'vue'
import type { InjectionKey, Ref } from 'vue'
import type { HostContainerAction } from '@zhushanwen/extension-protocol'
import type { ActionExecutor, ActionArgs } from './action-executor-key'

/** 一次容器导航的视图会话选项（宿主注入优先级第一档；与 core NavigateOptions 结构同构）。 */
export interface NavigateOptions { // oe-exempt:20261025:framework:导航选项数据契约（与 core 结构同构，非抽象接口单实现）
  viewSessionId?: string
}

/**
 * 最小结构接口：壳层容器导航执行器的兼容范围（core ContainerNavigationExecutor 两参签名
 * 结构同构——壳层可直接 provide core 实例，零适配层）。
 */
export interface ContainerNavigationExecutor { // oe-exempt:20261025:framework:注入 key 的最小结构契约（壳层装配 core 单实现）
  navigate(action: HostContainerAction, options?: NavigateOptions): void
}

export const CONTAINER_NAVIGATION_KEY: InjectionKey<ContainerNavigationExecutor> = Symbol('container-navigation')

/**
 * 视图 scope sessionId 源（ViewHost 按 scope provide 响应式源；global scope 或无宿主时缺省
 * undefined）。宿主必须 provide 响应式源（computed/ref）——provide 只在 setup 执行一次，
 * 静态字符串（旧形态）在 scope 换会话时滞留旧 id，写命令归属锚定失效；注入侧不自动解包，
 * dispatch 时 unref 归一（静态字符串亦兼容）。
 */
export type ViewSessionSource = string | Ref<string | undefined> | undefined

export const VIEW_SCOPE_SESSION_KEY: InjectionKey<ViewSessionSource> = Symbol('view-scope-session')

/**
 * 树内交互分派单点：commandId 与 hostAction 并存时 commandId 优先走既有命令链
 * （extension-protocol action-bar 契约注释的同款裁决，action-bar 与 list-tree 两原语
 * 必须一致——分派优先级漂移会让同名声明在按钮与列表行行为不同）。commandId 缺省时
 * hostAction 走容器导航执行器。执行器缺位静默返回（禁用态由各组件的渲染侧 guard 承担，
 * 本函数只做分派不做降级出声）。
 *
 * 返回值：commandId 分支透传命令执行器的回报（boolean | void | Promise<boolean | void>
 * ——命令缺失 false 供 action-bar 本地置灰，tray-panel-interact §4.2 RL2；Promise 回执的
 * reject = RPC 失败，供 confirm 两段式在途态 settle，§3.3 D5）；hostAction 分支导航执行器
 * 无回报，恒 undefined。
 *
 * 未处理拒绝防线：commandId 分支对 Promise 回执预挂 no-op 拒绝处理——不消费回执的调用方
 * （ListTree 行点击丢弃返回值）不会让 reject 逸出成未处理拒绝；需要回执的调用方
 * （Actionbar）自行 then 仍能收到 reject（同一 promise 可挂多个处理器）。
 */
export function dispatchTreeInteraction(input: {
  commandId?: string
  args?: ActionArgs
  hostAction?: HostContainerAction
  commandExecutor?: ActionExecutor
  navigationExecutor?: ContainerNavigationExecutor
  viewSessionId?: ViewSessionSource
}): boolean | void | Promise<boolean | void> {
  // 每次派发取当前值（视图会话源随 scope 变化；unref 兼容静态字符串源）——快照化会让
  // 跨会话复用的树内动作锚到旧会话
  const viewSessionId = unref(input.viewSessionId)
  const commandId = input.commandId
  if (typeof commandId === 'string' && commandId !== '') {
    // ctx.viewSessionId 随命令分支透传：壳层 executor 按命令声明（viewSessionArg）把视图
    // 会话合入 args（写归属会话锚定）——缺 ctx 时声明需注入的插件 handler 按「缺少会话
    // 归属」拒绝，写路径全断
    const receipt = input.commandExecutor?.execute(commandId, input.args, { viewSessionId })
    if (receipt instanceof Promise) void receipt.catch(() => {})
    return receipt
  }
  if (input.hostAction !== undefined) {
    input.navigationExecutor?.navigate(input.hostAction, { viewSessionId })
  }
}
