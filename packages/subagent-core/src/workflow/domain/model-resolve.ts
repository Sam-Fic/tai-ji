/**
 * 步骤模型解析（I8 / 设计 §6.4）：
 * `最新 model.overridden > step 显式声明 > spec.initialModel > 宿主缺省`。
 *
 * 纯函数、零 IO：宿主缺省由 resolveModel 端口给出确定值（本模块不查模型目录 / 凭据）。
 * 语义纪律：
 * - 四层按序取首条「整条取用」，不跨层合并字段——thinkingLevel 不继承（declared 未带
 *   档位时不得回落 override / initialModel 的档位）：档位属于该层选择的一部分，跨层拼接
 *   会让「step 显式换模型」意外沿用 run 级档位。
 * - `declared` 必须是完整 ModelSelection（仅档位无模型在调用前置拒，不在此合并）。
 * - 返回新对象（不与输入共享可变引用）；缺席的可选键不写出（thinkingLevel 缺失不进键）。
 * - override 不进 inputHash（见 input-hash.ts：只取 prompt/name/agent/schema）。
 */

import type { ModelSelection, WorkflowRun } from "./types.ts";

/** resolveStepModel 入参（四层来源；hostDefault 必填，端口已给确定值）。 */
export interface StepModelInput { // oe-exempt:20261221:framework:领域解析入参契约（跨层消费类型，单实现常态）
  override?: ModelSelection;
  declared?: ModelSelection;
  initialModel?: ModelSelection;
  hostDefault: ModelSelection;
}

/** 整条复制一层选择（不跨层取字段；缺席可选键不写出）。 */
function copySelection(selection: ModelSelection): ModelSelection {
  return {
    provider: selection.provider,
    modelId: selection.modelId,
    ...(selection.thinkingLevel !== undefined ? { thinkingLevel: selection.thinkingLevel } : {}),
  };
}

/** 按四层优先级取首条命中并整条返回（不跨层合并字段，thinkingLevel 不继承）。 */
export function resolveStepModel(input: StepModelInput): ModelSelection {
  const picked = input.override ?? input.declared ?? input.initialModel ?? input.hostDefault;
  return copySelection(picked);
}

/**
 * frontier 生效模型（§6.3 第 4 步 / 引擎写 step.started 的同一公式）：
 * 从 run 聚合根取 override 与 spec.initialModel，叠上本次 step 声明与宿主缺省。
 */
export function effectiveModelForFrontier(
  run: Pick<WorkflowRun, "modelOverride" | "spec">,
  declared: ModelSelection | undefined,
  hostDefault: ModelSelection,
): ModelSelection {
  return resolveStepModel({
    override: run.modelOverride,
    declared,
    initialModel: run.spec.initialModel,
    hostDefault,
  });
}
