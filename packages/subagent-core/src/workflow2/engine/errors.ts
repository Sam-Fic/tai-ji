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
	| "member_still_running"
	| "already_terminal"
	| "lock_held"
	| "args_mismatch"
	| "invalid_params"
	| "event_not_serializable"
	| "data_dir_unhealthy"
	| "script_read_failed";

/** 结构化错误（code 词表封闭；details 附恢复指引载荷）。 */
export class Workflow2Error extends Error {
  readonly code: Workflow2ErrorCode;
  readonly details?: Record<string, unknown>;

  // 显式字段赋值而非 TS 参数属性：strip-only 运行时（裸 Node 加载轻量探针）不支持
  // 参数属性变换。
  constructor(code: Workflow2ErrorCode, message: string, details?: Record<string, unknown>) {
    super(`[${code}] ${message}`);
    this.code = code;
    this.name = "Workflow2Error";
    this.details = details;
  }
}

/** 错误是否为结构化 Workflow2Error（instanceof 跨模块加载形态的兜底判据）。 */
export function isWorkflow2Error(err: unknown): err is Workflow2Error {
  return err instanceof Workflow2Error || (err instanceof Error && "code" in err && err.name === "Workflow2Error");
}
