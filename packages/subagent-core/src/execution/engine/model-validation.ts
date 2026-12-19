// src/execution/engine/model-validation.ts
//
// [u-h2] 引擎感知的派发期 model 校验入口 + 错误文案构造。设计定案（D2 族）：
// D2-1 路由先行 / D2-2 validateModel
// 可选能力部分 / D2-3「引擎与模型不配套」文案 / D2-4 pi 未命中跨引擎候选。
//
// 背景（§2.2 双重错配）：model 校验曾固定用 pi registry 且时机在引擎路由之前——
// zcode 合法模型被误导性拒绝（F2-A）、pi 模型过校验后到 zcode 执行期才炸（F2-B）。
// 修复定案：校验源 = 目标引擎 registry（EnginePort.validateModel 可选能力部分），时机 =
// 路由之后的派发同步期（record 创建前，不产生孤儿 record）。
//
// [W3 契约变更②放宽（协议化）] 「record 创建前拒绝」不再绝对：manifest `modelCatalog`
// 声明 `dynamic:true` 时，未命中 ref 放行（运行期以引擎为权威，失败 = engine_model_mismatch
// + record 标 failed）；仅 `dynamic:false` 的静态目录保持同步拒（engine_model_unknown）。
// 成员形态映射（cli 形态）：manifest 省略 modelCatalog → validateModel 成员不实现
// （本入口 :63 `typeof !== "function"` 分支 → 跳过校验恒放行）。
//
// 两个调用点共享本入口与错误文案（D2-2 调用点双路径覆盖）：
//   ① chat 路径 subagent-service.executeViaEngine（非 pi 分支）；
//   ② workflow 路径 subprocess-agent-runner.run（route.engine.run 之前，非 pi 分支）。

import { parseModelSelector } from "../../shared/model-ref.ts";
import { syncEngineModelList, type EngineModelSelectorInput, type EnginePort } from "./port.ts";
import { DEFAULT_ENGINE_ID } from "./registry.ts";
import { toErrorMessage } from "../../core/error-message.ts";

/** 错误消息中列出的目标引擎可用清单上限（防超长错误信息；与 shared/model-ref 同量级口径）。 */
const ENGINE_MODEL_LIST_LIMIT = 20;

// ============================================================
// canonical ref 拆分（契约变更④：无斜杠 ref 的 core 侧处理）
// ============================================================

/** canonical ref 拆分结果（ModelInfo 构造子集；name = 整串原样）。 */
export interface SplitModelRef {
  /** provider 段：有斜杠 = 斜杠前段；无斜杠 = ""（契约④——不落 "<ref>/" 畸形）。 */
  provider: string;
  /** id 段：有斜杠 = 斜杠后段；无斜杠 = 整串。 */
  id: string;
  /** 整串原样（留痕/显示名）。 */
  name: string;
}

/**
 * canonical ref → {provider, id, name} 拆分（单一权威源）。
 *
 * 契约变更④（协议化后）：引擎 validateModel 的 canonicalRef 允许**无斜杠**形态
 * （引擎原样返回的 ref）——拆分时按 `provider=""`、`id=ref`、整串进 `name` 处理。
 * 旧实现把无斜杠 ref 整串塞进 provider（id=""），经 record.model "provider/id" 拼接
 * 落成 `"<ref>/"` 畸形、续聊回读还原出错误 provider——本函数消解该畸形。
 *
 * 消费方：resolveIdentityForEngine（chat 域留痕）与续聊回读（record.model → ModelInfo
 * 重建），两处必须同源拆分，否则写入/回读两侧对同一 ref 给出不同 provider/id。
 *
 * 斜杠位置判定用 `> 0`（与既有口径一致）：开头斜杠（"/x"）视为无有效 provider 段，
 * 走无斜杠分支（防御异常形态，不 crash）。
 */
export function splitEngineModelRef(modelStr: string): SplitModelRef {
  const slashIdx = modelStr.indexOf("/");
  if (slashIdx > 0) {
    return { provider: modelStr.slice(0, slashIdx), id: modelStr.slice(slashIdx + 1), name: modelStr };
  }
  return { provider: "", id: modelStr, name: modelStr };
}

/**
 * record.model 留痕词形（SplitModelRef 的写入侧配对函数）：provider 为空串时只写 id
 * （不拼斜杠——"/ref" 头斜杠与 "ref/" 尾斜杠同属畸形留痕）。续聊回读侧
 * splitEngineModelRef 对无斜杠串给出 provider=""/id=ref，往返自洽。
 */
export function joinEngineModelRef(ref: SplitModelRef): string {
  return ref.provider === "" ? ref.id : `${ref.provider}/${ref.id}`;
}

// ============================================================
// 场景 2：engine+model 不配套的结构化错误（D2-3）
// ============================================================

/**
 * 「引擎与模型不配套」错误（设计 §3.2.1 场景 2）。code 沿用 §3.3.3 错误规格表的
 * model_not_available（与 ZcodePrepareError 同码——同一失败域的早抛形态）。
 */
class EngineModelMismatchError extends Error {
  readonly code = "model_not_available";
  /** 恢复指引（错误 → 权威源 → 重试闭环；EngineError.recovery 同构字段）。 */
  readonly recovery: string;

  constructor(message: string, recovery: string) {
    super(message);
    this.name = "EngineModelMismatchError";
    this.recovery = recovery;
  }
}

/**
 * 非 pi 引擎的派发同步期 model 校验（两路径统一入口）。
 *
 * [⑦ 模型引用三元组化] 本入口是 modelRef 裸字符串在 core 内部的**最后一个穿层点**：
 * 输入侧收边界词形（用户原始串，见 EngineModelSelectorInput），输出侧即解析为
 * SplitModelRef 三元组——下游（record.model 留痕 / ctxModel 组装）只消费结构体，
 * 不再各自 normalize + splitEngineModelRef 二次裁词形。
 *
 * - 引擎实现 validateModel：同步裁决（含 undefined = 查引擎缺省模型），裁决产物
 *   （canonical ref）解析为三元组返回；失败包装为 EngineModelMismatchError（场景 2
 *   文案：点破 registry 独立 + 目标引擎可用清单 + 按引擎区分的省略语义修正动作）。
 *   裁决产物允许**无斜杠**形态（引擎原样返回的 ref，契约变更④）——拆分归
 *   splitEngineModelRef 单一权威（provider=""/id=ref/整串进 name），不在调用方裁词形。
 * - 引擎未实现 validateModel：显式输入原样透传（拆分归一后返回——透传给其 prepare
 *   期校验兜底的现状语义，未来引擎零强制接入）。
 * - 裁决产物空白 = 引擎裁决「缺席/CLI 缺省解析」（zcode 空串语义）——回落显式输入
 *   的归一拆分；双缺席（undefined/空白）返回 undefined = record.model 条件留空
 *   （R4/D6-② 禁空串哨兵，原 subagent-access 侧的防御回落语义内聚到本单点）。
 *
 * @param engine   路由解析出的目标引擎
 * @param modelRef 显式 model（调用参数或 agent .md frontmatter；undefined = 引擎缺省语义）
 * @returns 裁决产物的三元组（SplitModelRef）；输入与裁决值双缺席时 = undefined
 */
export function validateModelForEngine(
  engine: EnginePort,
  modelRef: EngineModelSelectorInput,
): SplitModelRef | undefined {
  if (engine.id === DEFAULT_ENGINE_ID) return normalizedSplitModelRef(modelRef); // 防御：pi 不经此入口（走既有三层解析链）
  if (typeof engine.validateModel !== "function") return normalizedSplitModelRef(modelRef);
  try {
    return (
      normalizedSplitModelRef(engine.validateModel(modelRef).canonicalRef) ??
      normalizedSplitModelRef(modelRef)
    );
  } catch (err) {
    throw buildMismatchError(engine, modelRef, err);
  }
}

/**
 * 边界词形 → 三元组的归一入口（trim 空白归一缺席 + splitEngineModelRef 单源拆分）。
 * 空白串归一缺席与引擎侧缺席判定同口径（resolveZcodeModelRef 的 `trim() || undefined`）。
 */
function normalizedSplitModelRef(ref: EngineModelSelectorInput): SplitModelRef | undefined {
  const trimmed = ref?.trim();
  return trimmed !== undefined && trimmed !== "" ? splitEngineModelRef(trimmed) : undefined;
}

/**
 * 场景 2 文案构造（D2-3）：① 点破 registry 独立；② 列目标引擎可用清单（数据源
 * listModels；引擎未实现时省略清单行，保留引擎原始错误作诊断行）；③ 👉 修正动作
 * （清单重试 / 省略 model 用引擎缺省——pi 的「继承主 agent」语义对非 pi 引擎是错误
 * 指引，此处按引擎缺省表述）。
 */
function buildMismatchError(engine: EnginePort, modelRef: EngineModelSelectorInput, cause: unknown): EngineModelMismatchError {
  const ref = modelRef === undefined || modelRef.trim() === "" ? "(engine default)" : modelRef;
  const lines = [
    `model '${ref}' is not available on engine '${engine.id}'.`,
    `Engine registries are independent — ids in <available_provider_models> (pi registry) do NOT apply to '${engine.id}' dispatches.`,
  ];
  const available = safeListModels(engine);
  if (available.length > 0) {
    lines.push(`${engine.id} models with configured credentials:`);
    lines.push(`  ${available.slice(0, ENGINE_MODEL_LIST_LIMIT).join(", ")}${available.length > ENGINE_MODEL_LIST_LIMIT ? ", ..." : ""}`);
  }
  // 引擎缺省模型名（validateModel(undefined) 成功才给——失败时省略句不带具体名，
  // 缺省本身也不可用属于凭据级故障，引擎原始错误行已覆盖诊断）。
  const engineDefault = safeEngineDefault(engine);
  lines.push(
    `👉 Retry with one of the above (exact string), or omit \`model\` to use the '${engine.id}' engine default` +
      (engineDefault !== undefined ? ` (${engineDefault})` : "") +
      `.`,
  );
  // 引擎侧原始裁决失败原因（provider 未配凭据 / 模型未启用等）——诊断行，避免包装层吞掉细节。
  lines.push(`Engine said: ${toErrorMessage(cause)}`);
  const recovery =
    `Retry with an exact model id from the '${engine.id}' list above, or omit the \`model\` param to use the '${engine.id}' engine default` +
    (engineDefault !== undefined ? ` (${engineDefault})` : "") +
    `.`;
  return new EngineModelMismatchError(lines.join("\n"), recovery);
}

// ============================================================
// 场景 3：pi registry 未命中的跨引擎纠错候选（D2-4）
// ============================================================

/** notFoundError 的结构化标记（shared/model-ref.ts 挂载；跨引擎反查的识别面）。 */
interface RefNotFoundMarker {
  refNotFound?: boolean;
  refInput?: string;
}

/**
 * pi registry 未命中时反查其他已注册引擎的 listModels（D2-4）：**唯一**引擎全等命中
 * （strip thinking 后缀后与清单 id 全等——对齐零宽容原则，模糊匹配不参与建议）才追加
 * 「该 id 属于引擎 X」候选段；多引擎命中/零命中原样返回（既有文案零回归——V2-4③）。
 *
 * @param err        resolveModel 抛出的错误（须带 refNotFound 标记才处理）
 * @param engineIds  已注册引擎清单（registry.listEngines 快照）
 * @param getEngineFn 引擎获取（registry.getEngine；测试注入）
 * @returns 原错误（无可附候选）或追加候选段的新错误（不 mutate 原错误）
 */
export function withCrossEngineHint(
  err: unknown,
  engineIds: readonly string[],
  getEngineFn: (id: string) => EnginePort | undefined,
): unknown {
  if (!(err instanceof Error)) return err;
  const marker = err as Error & RefNotFoundMarker;
  if (marker.refNotFound !== true || marker.refInput === undefined) return err;
  const { ref: clean } = parseModelSelector(marker.refInput);

  let matchedEngineId: string | undefined;
  let matchCount = 0;
  for (const id of engineIds) {
    if (id === DEFAULT_ENGINE_ID) continue; // pi 是裁决源本身，不参与反查
    const engine = getEngineFn(id);
    if (engine === undefined) continue;
    // 单引擎清单读取失败/无清单（safeListModels → []）不阻塞反查（可发现性降级语义）
    if (safeListModels(engine).includes(clean)) {
      matchCount++;
      matchedEngineId ??= id;
    }
  }
  if (matchCount !== 1 || matchedEngineId === undefined) return err;
  return new Error(
    `${err.message}\n` +
      `This id matches the registry of engine '${matchedEngineId}'.\n` +
      `👉 Retry with engine: '${matchedEngineId}', or use a pi model from <available_provider_models>, ` +
      `or omit \`model\` to inherit the main agent model.`,
  );
}

// ============================================================
// 内部：引擎侧的失败安全读取
// ============================================================

/**
 * 引擎可用清单（listModels 失败安全——校验错误路径不再叠加清单读取故障；null 契约按零清单）。
 * [listModels 异步面] union 窄化：Promise 侧（dynamic 引擎协议 RPC 活清单）在同步
 * 错误文案上下文不可达，按 null 降级（零清单，与快照 null 同形态）。
 */
function safeListModels(engine: EnginePort): string[] {
  if (typeof engine.listModels !== "function") return [];
  try {
    return syncEngineModelList(engine.listModels())?.map((m) => m.id) ?? [];
  } catch {
    return [];
  }
}

/** 引擎缺省模型（validateModel(undefined)；失败安全返回 undefined。空串 = 引擎
 *  裁决「缺席/CLI 缺省解析」（zcode 语义）——同 undefined 处理，不进诊断文案）。 */
function safeEngineDefault(engine: EnginePort): string | undefined {
  if (typeof engine.validateModel !== "function") return undefined;
  try {
    const canonical = engine.validateModel(undefined).canonicalRef;
    return canonical.trim() === "" ? undefined : canonical;
  } catch {
    return undefined;
  }
}
