// src/execution/assembly/tier-resolution.ts
//
// 档位决议 → 展开产物合成单点（model-tiers E11/E13/E14 共用）：
// - error 决议 throw `<code>: <message>`（expandTierRef 统一文案含恢复动作——错误码
//   前缀是 B5/B9 分类化回执的取证字样，文案单源在 extension-protocol expandTierRef）；
// - model 决议（含 "/" 具体串）→ ref 原样透传，thinkingLevel 保留显式值；
// - tier 决议 → provider/modelId + thinkingLevel 合成（调用方显式值优先于档位自带值
//   ——「显式请求压过档位缺省」，与壳 override 词形、workflow 脚本逐调用两个入口
//   同序；run 级继承等更低优先级来源由调用方先行合成进 explicit 再进来）。
//
// 产物是结构体（model / thinkingLevel 分立），不拼 `:level` 内联后缀：结构体位是
// 本仓档位合成的既定形态（壳 expandTierOrFail 同形），内联串合成会与 workflow2
// 引擎的 run 级档位注入（候选链最高位）竞争且不可区分脚本显式值（B1 实测记录）。
// 落串消费面（spawn 词形 `provider/id:level`）由下游既有通道承担（record 盖章 +
// spawn-args thinkingLevel 通道）。
//
// 三个消费入口：
// - ModelConfigService.expandTierOrFail（壳，override / userOverride 两词形）
// - WorkflowDispatch.resolveWorkflowIdentity（脚本 agent 逐调用）
// - session-manager / workflow tools 的结构体形入口走 extension-protocol
//   expandTierParam（消费进程级槽，不经本模块——两包语境不同源）。

import type { ModelTierResolution } from "@zhushanwen/extension-protocol/model-tiers";

/** 档位展开产物（结构体形）：model = provider/modelId；thinkingLevel = 合成缺省。 */
export interface ExpandedTierRef { // oe-exempt:20261220:framework:档位展开结果契约类型先立（单实现是契约常态）
  model: string;
  thinkingLevel?: string;
}

/**
 * 非 pi 路由档位未命中的引擎回退判据（model-tiers N1 短名回归修复）：这两个码 =
 * 「该串不是本会话档位」的否决性事实，而非「档位设施坏了」——非 pi 引擎（zcode 等）
 * 原生支持无斜杠短名（引擎翻译层无斜杠原样透传 / 短名取默认 provider），原串应交
 * 引擎 validateModel 裁决而非被 taiji 侧错误信封拒绝（档位名正则不含 `.`，
 * `glm-4.6` 这类引擎短名也无法用档位定义绕开）。不在回退列：pi 路由（目录全等
 * 匹配无短名语义，既有信封保持）；tier_table_invalid（表坏 = 生效表语义未知，
 * 透传 = 掩盖真故障）。
 */
export function isEngineAdjudicableTierMiss(resolution: ModelTierResolution): boolean {
  return (
    resolution.kind === "error" &&
    (resolution.code === "no_tiers" || resolution.code === "tier_not_found")
  );
}

/**
 * 档位决议合成（单源；error 即 throw——调用方语境是派发编排，异常由工具错误回执 /
 * 成员级失败分项承担零派发语义）。
 */
export function expandTierResolution(
  resolution: ModelTierResolution,
  explicitThinkingLevel: string | undefined,
): ExpandedTierRef {
  if (resolution.kind === "error") {
    throw new Error(`${resolution.code}: ${resolution.message}`);
  }
  if (resolution.kind === "model") {
    return { model: resolution.ref, thinkingLevel: explicitThinkingLevel };
  }
  return {
    model: resolution.model,
    thinkingLevel: explicitThinkingLevel ?? resolution.thinkingLevel,
  };
}
