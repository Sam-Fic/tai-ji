/**
 * workflow-next 控制面薄转发（B5/G5-3）：session.workflowAction 在 flag（next 引擎）下的
 * stop / discard / setModel 三动词——经 client.prompt("/workflows <verb> ...") 薄转发到该
 * 会话 pi 的扩展 slash command（命令轮无模型调用；abort / resume 旧动词走旧路径不动，
 * 本模块不接）。准入与校验权威在扩展侧 WorkflowService（非 owner 事务内拒绝），runtime
 * 零领域语义（redesign §11「runtime 行」：控制面 = 薄转发，不新增 owner 路由协议）。
 *
 * 错误面（照现 workflowAction handler 先例，两通道）：
 * - runtime 侧（throw → transport 中央 catch → WS error envelope）：会话不活跃（同款
 *   fail-fast 文案）、runId 非法形态（提前拒发命令轮）、setModel 缺 model。
 * - 扩展侧（命令 handler 失败）：经 ctx.ui.notify 既有通知通道显式上报（G5-2 commands
 *   实装——WorkflowOpError 拒绝码 / 失败文本 notify('error')），runtime 不吞不改。
 *
 * flag 读取单点：isWorkflowNextEngine（env TAIJI_WORKFLOW_ENGINE==='next'；TAIJI_ 前缀经
 * ENV 白名单自动流转，G5-2 扩展侧同值判定）。分支选择在调用方（装配/transport），本模块
 * 动词映射不读 flag——同一实现两种 flag 形态下行为一致（flag 关 = 不被调用）。
 *
 * /workflows 命令语法对齐 G5-2 实装（extensions .../src/workflow/commands.ts）：
 * stop <runId> / discard <runId> / model <runId> <ref>。setModel 的 ModelSelection 由本模块
 * 序列化为 canonical ref 'provider/modelId[:thinkingLevel]' 单 token（:thinkingLevel 后缀
 * 的解析归扩展侧 resolveModel，不可解析 notify 显式上报——residual 风险登记见回报）。
 */
import { isWorkflowRunId } from '@zhushanwen/subagent-core/workflow'
import type { ModelSelection } from '@taiji/shared/workflow-next'

/** next 引擎 flag 的 env 键（读点单点本模块；G5-2 扩展侧同键判定）。 */
export const WORKFLOW_NEXT_ENGINE_ENV_KEY = 'TAIJI_WORKFLOW_ENGINE'

/** next 引擎 flag（读 env 单点；true = workflow 域走重做实现，旧 workflow2 装配停用）。 */
export function isWorkflowNextEngine(): boolean {
  return process.env[WORKFLOW_NEXT_ENGINE_ENV_KEY] === 'next'
}

/** 会话 pi 客户端窄口（prompt 命令通道；IProcessManager.getClient 返回形态的结构化窄面——
 *  prompt 返回值不消费，unknown 宽回与 RpcClient.prompt 结构相容）。 */
export interface WorkflowNextPromptClient { // oe-exempt:20261222:framework:客户端 prompt 窄口契约（DI 缝，单实现常态）
  prompt(text: string): Promise<unknown>
}

/** 控制面装配依赖（getClient 照 workflowAction 先例 deps.pm.getClient 形态的窄口）。 */
export interface WorkflowNextControlDeps { // oe-exempt:20261222:framework:控制面装配依赖端口（组合根注入面，单实现常态）
  getClient(sessionId: string): WorkflowNextPromptClient | undefined
}

/** ModelSelection → /workflows model 命令的 canonical ref 单 token（无空白；单行命令约束）。 */
export function modelSelectionToRef(model: ModelSelection): string {
  const base = `${model.provider}/${model.modelId}`
  return model.thinkingLevel === undefined ? base : `${base}:${model.thinkingLevel}`
}

/** next 域三动词词表（abort / resume 旧动词不进本表——旧路径不动）。 */
export const WORKFLOW_NEXT_CONTROL_ACTIONS = ['stop', 'discard', 'setModel'] as const
export type WorkflowNextControlAction = (typeof WORKFLOW_NEXT_CONTROL_ACTIONS)[number]

export class WorkflowNextControl {
  constructor(private readonly deps: WorkflowNextControlDeps) {}

  /**
   * next 动词薄转发。命令串对齐 G5-2 /workflows 语法（见模块头）；命令 handler 的执行
   * 结果/拒绝经扩展 notify 通道回呈，本方法 resolve 只代表命令已注入 pi（client.prompt
   * 对命令 handler 异常不拒绝——session-records 先例注释）。
   *
   * @throws 会话不活跃 / runId 非法 / setModel 缺 model（WS error envelope 通道，先例文案）
   */
  async action(sessionId: string, action: WorkflowNextControlAction, runId: string, model?: ModelSelection): Promise<void> {
    if (!isWorkflowRunId(runId)) {
      // 提前拒发：非法 runId（含 wf2- 旧格式）拼进命令串只会换来扩展侧 usage 提示——
      // 结构化拒绝在 runtime 侧给全（error envelope code 语义归 handler 中央 catch）。
      throw new Error(
        `invalid workflow runId ${JSON.stringify(runId)}: expected wf-<uuid v4> (legacy wf2- ids are not part of the workflow-next domain)`,
      )
    }
    const client = this.deps.getClient(sessionId)
    if (!client) throw new Error(`Session ${sessionId} not active`)
    let commandText: string
    if (action === 'stop') {
      commandText = `/workflows stop ${runId}`
    } else if (action === 'discard') {
      commandText = `/workflows discard ${runId}`
    } else {
      if (model === undefined) {
        // 错误指向恢复动作：缺 model 是调用方协议错误，fail-fast 让 WS error envelope 暴露。
        throw new Error(`[workflow-next-control] setModel: model is required (ModelSelection { provider, modelId, thinkingLevel? })`)
      }
      commandText = `/workflows model ${runId} ${modelSelectionToRef(model)}`
    }
    await client.prompt(commandText)
  }
}
