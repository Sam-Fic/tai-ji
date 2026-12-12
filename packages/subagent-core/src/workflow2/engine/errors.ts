/**
 * Workflow2 结构化错误（workflow-redesign trunk）。
 *
 * 统一错误出口：工具 / 命令 / 引擎内部全走本类型，code 词表封闭；message 恒带
 * 恢复指引（错误信息必须可操作）。消费方按 code 分诊，不解析 message 文本。
 */

export type Workflow2ErrorCode =
	| "workflow_not_found"
	| "legacy_format_unsupported"
	| "stream_corrupted"
	| "invalid_script_meta"
	| "invalid_args"
	| "static_check_failed"
	| "model_not_available"
	| "run_already_running"
	| "not_interrupted"
	| "already_terminal"
	| "lock_held"
	| "args_mismatch"
	| "invalid_params"
	| "data_dir_unhealthy"
	| "script_read_failed";

/** 结构化错误（code 词表封闭；details 附恢复指引载荷）。 */
export class Workflow2Error extends Error {
	constructor(
		readonly code: Workflow2ErrorCode,
		message: string,
		readonly details?: Record<string, unknown>,
	) {
		super(`[${code}] ${message}`);
		this.name = "Workflow2Error";
	}
}

/** 错误是否为结构化 Workflow2Error（instanceof 跨模块加载形态的兜底判据）。 */
export function isWorkflow2Error(err: unknown): err is Workflow2Error {
	return err instanceof Workflow2Error || (err instanceof Error && "code" in err && err.name === "Workflow2Error");
}
