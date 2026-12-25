/**
 * useBackgroundWork —— background 异步任务（subagent/workflow）谓词。
 *
 * 聚合 subagent + workflow 的 running 判定（workflow 一次性生命周期 D-2：paused 态已删），
 * 供 deriveStatus（working 态）与
 * handleCompletion（完成提示检查）共用。单一真相源：未来新增 background 任务类型
 * （非 subagent/workflow）只需在 hasBackgroundWork 实现里注册判定。
 *
 * 为什么独立 composable 而非内联：
 *   hasBackgroundWork 原本内联在 useSessionDerivations.derivedStatus（L83），但
 *   handleCompletion（useCompletionNotify.ts）需复用同一判定。独立 composable 消除
 *   重复，避免两处判定漂移。
 */
import { useSubagentStore } from '@/stores/subagent'
import { useWorkflowNextStore } from '@/stores/workflow-next'

export function useBackgroundWork() {
  const subagentStore = useSubagentStore()
  const workflowStore = useWorkflowNextStore()

  /**
   * 指定 session 是否有 background 任务仍在跑（subagent running 或 workflow running）。
   * subagent 只有 running/done/failed/cancelled/crashed；workflow 新域状态五值
   * （running/interrupted/completed/failed/cancelled）——interrupted（已中断待裁决）
   * 不计入后台工作（无后台工作量），判据 = `status === 'running'`。
   * running 算 background work：running 期间不发 triggerTurn 续跑，主 agent 不会推进，
   * 仍是未完成状态。
   *
   * 消费层状态筛选（非派生重算）：runsOf 为 runtime 投影原样整表，本函数只按视图字段
   * `status === 'running'` 过滤（零字段重算——ops/resumable/elapsed 等派生字段不经本层）。
   *
   * H2 W1（record-unification D1③）：workflow 脚本派发的 subagent（origin==='workflow'）
   * 不算本 session 的后台工作——其生命周期由 workflow run 承载（终态化收尾见 D7），
   * 混入会让主 session 在 workflow 运行期间被误判 working。origin 缺省（undefined =
   * tool 语义，存量子代理）恒参与判定。判据单源 = store.hasRunning（S1：origin 排除
   * 经 opts 传入，不再内联复刻判据）。
   */
  function hasBackgroundWork(sessionId: string): boolean {
    const subagentWorking = subagentStore.hasRunning(sessionId, { excludeOrigin: 'workflow' })
    const workflowRunning = workflowStore.runsOf(sessionId).value.some((r) => r.status === 'running')
    return subagentWorking || workflowRunning
  }

  return { hasBackgroundWork }
}
