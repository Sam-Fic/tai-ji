/**
 * Subagent 域 —— chat 域子代理执行模型切换（subagent-model-switch §7.1）。
 *
 * 命令 `subagent.setModel` 照 `model.switch` 现役形态（command 类型化 RPC + 回执消费）；
 * wire 契约 SSOT = @taiji/shared protocol.ts。workflow run 级模型切换走 `session.workflowAction`。
 *
 * 应答为 chat 域两型判别联合（kind: "effective" | "recorded"）。
 *
 * 依赖方向：request（command 动作）+ shared 类型。
 */
import type {
  ProviderId,
  SubagentSetModelReply,
} from '@taiji/shared'
import { command } from '../request'

/**
 * 切换 chat 域子代理的执行模型（动作）。
 *
 * 回执消费范式照 switchModel（U6 回执修型先例）：以应答值写显示态，禁用请求值
 * 乐观写——已生效型的生效模型可能 ≠ 请求目标（pi 模型族静默替换成同族模型）；
 * 已记账型不携带档位值（无回读源，档位由下次解析按现役候选链推导）。
 */
export async function setModel(params: {
  /** chat 域目标：subagent 会话子代理 id。 */
  subagentId: string
  provider: ProviderId
  modelId: string
  /** 可选 thinking 档位（用户显式选择时携带；缺省 = 引擎按新模型缺省裁决）。 */
  thinkingLevel?: string
}): Promise<SubagentSetModelReply> {
  return command('subagent.setModel', { ...params })
}
