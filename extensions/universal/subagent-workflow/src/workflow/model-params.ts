/**
 * workflow-next 工具 model 参数解析（字符串档位 / 模型名 → ModelSelection）。
 *
 * 供 G5-2 工具/命令层消费的单一入口。只做「塑形」，不做目录/凭据终审——引擎 start
 * 预检与 setModel 统一经 resolveModel 端口做 canonical + 目录 + 凭据裁决（失败码
 * model_unavailable），本 helper 的职责止于把 LLM 参数串变成引擎可判定的选择对象：
 *
 * 1. 档位展开：model 为档位名（不含 "/"）时经进程级槽（extension-protocol
 *    expandTierParam，与 workflow_run 旧入口同一展开单点）展开为 provider/modelId +
 *    档位自带 thinkingLevel（调用方显式 thinkingLevel 优先）。
 * 2. 具体串拆分：`provider/modelId[:level]` 经 parseModelSelector 拆为 provider /
 *    modelId（档位后缀剥出）；显式 thinkingLevel 参数优先于串内后缀。
 * 3. 档位 miss 不终审：裸 id 未命中本会话档位表 → 本 helper 抛 WorkflowOpError
 *    （model_unavailable），message 前置 tierMissHintLine 语境行（含可用档位清单）——
 *    与旧域「原串交引擎目录断言终审」不同：next 引擎的 resolveModel 端口收的是
 *    结构化 selection，provider 为空的结构无法表达裸 id，塑形层就地给出可操作失败
 *    （终审错误词表同源：目录断言同样落 model_unavailable，语义一致）。
 * 4. 槽未注册 / 档位表损坏（tier_table_invalid 等设施级故障）：expandTierParam 抛
 *    `<code>: <message>`，原样透传（掩盖真故障 = 掩盖装配缺失）。
 */

import { expandTierParam, tierMissHintLine, type ExpandTierParamOutcome } from "@zhushanwen/extension-protocol/model-tiers";
import { WorkflowOpError, type ModelSelection } from "@zhushanwen/subagent-core/workflow";
import { parseModelSelector } from "@zhushanwen/subagent-core";

/** 解析结果（model 未传 = undefined；tierTrail 供调用方在下游失败时前置溯源/语境行）。 */
export interface WorkflowModelParams { // oe-exempt:20261221:framework:工具参数解析出口契约（G5-2 消费面，单实现常态）
  /** 塑形产物；工具未传 model = undefined（引擎回落宿主缺省模型）。 */
  model: ModelSelection | undefined;
  /**
   * 溯源/语境行（C-P1）：档位命中 = `tier "<id>" → "<configured model>"`；none = undefined。
   * 调用方在引擎预检失败时把它前置到错误首行（tier 命中后的失败要能归因到档位名）。
   */
  tierTrail: string | undefined;
}

/**
 * 工具 model 参数解析入口（workflow_run / workflow_control setModel 等消费）。
 *
 * @param params 工具参数原样（model?: 档位名或 `provider/modelId[:level]`；thinkingLevel?: 显式档位）
 * @throws WorkflowOpError("invalid_params") 仅传 thinkingLevel 未传 model（四象限「仅档位→报错」）
 * @throws WorkflowOpError("model_unavailable") 裸 id 未命中档位表（message 前置语境行）
 * @throws Error 档位槽未注册 / 档位表损坏（expandTierParam 设施级故障原样透传）
 */
export function resolveWorkflowModelParams(params: {
  model?: string;
  thinkingLevel?: string;
}): WorkflowModelParams {
  if (params.model === undefined) {
    if (params.thinkingLevel !== undefined) {
      // 四象限规则「仅档位→报错」：档位没有归属模型，推断不出任何 selection；静默丢弃
      // 会让调用方拿到成功回执而档位根本没生效。
      throw new WorkflowOpError(
        "invalid_params",
        'thinkingLevel requires the model parameter: pass model (provider/modelId or tier id) together with thinkingLevel, ' +
          'or omit thinkingLevel to inherit the host default model and thinking level; nothing was started.',
      );
    }
    return { model: undefined, tierTrail: undefined };
  }
  // 档位展开（in-place 回写 params.model / params.thinkingLevel 缺省位；具体串原样透传；
  // 调用方显式 thinkingLevel 已在 params 内，expandTierParam 仅在缺省时注入档位自带档）。
  const outcome: ExpandTierParamOutcome = expandTierParam(params);
  if (outcome.kind === "miss") {
    throw new WorkflowOpError(
      "model_unavailable",
      `${tierMissHintLine(outcome.miss.raw, outcome.miss.availableTierIds)}\n` +
        `Model "${outcome.miss.raw}" is neither a tier of this session nor a "provider/modelId" reference; nothing was started.`,
      { reason: "model_unavailable" },
    );
  }
  const raw = params.model;
  const parsed = parseModelSelector(raw);
  if (parsed.provider.length === 0 || parsed.id.length === 0) {
    // 塑形失败（无斜杠且档位已 miss，或斜杠在首位/末位）：给可操作失败，不产半截 selection。
    throw new WorkflowOpError(
      "model_unavailable",
      `Model "${raw}" is not a usable "provider/modelId" reference; nothing was started.`,
      { reason: "model_unavailable" },
    );
  }
  const thinkingLevel = params.thinkingLevel ?? parsed.thinkingLevel;
  return {
    model: {
      provider: parsed.provider,
      modelId: parsed.id,
      ...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
    },
    tierTrail: outcome.kind === "expanded" ? outcome.trail : undefined,
  };
}
