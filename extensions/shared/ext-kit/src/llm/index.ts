// @zhushanwen/pi-ext-kit/llm —— LLM 调用与模型解析 public API 出口。
// resolve: 模型解析（仅 ref 精确指定）+ selector 归一化 + thinking 级别校验
// call: LLM 调用（completeSimple + 凭证 + 文本提取）
export {
	resolveModel,
	parseModelRef,
	getCurrentModelId,
	normalizeModelSelector,
	normalizeThinkingLevel,
	type ModelSelector,
} from "./resolve.ts";
export { callLLM, joinTextBlocks, extractText, type CallLLMOptions, type CallLLMResult } from "./call.ts";
