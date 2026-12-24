/**
 * workflow 操作面错误契约（application 边界唯一对外错误形状）。
 *
 * 设计 SSOT：docs/architecture/workflow-domain-redesign.md §7（错误码）。
 * 闭集 10 码 + detail.reason 词表常量单源 = extension-protocol workflow-contract（core 经
 * `@zhushanwen/extension-protocol/workflow-contract` 子路径引用，禁在 core 另抄一份词表）。
 *
 * 两类错误刻意分离：
 * - `WorkflowOpError`：对外（扩展 / runtime / 回执）的稳定错误形状，code 必在 10 码
 *   闭集内，细分原因走 detail.reason（不为此扩码）。
 * - `IllegalTransitionError`：领域状态机内部信号（词表与类型单源 @zhushanwen/state-machine，
 *   不自建第二类）。表外转移在 application 边界统一映射成 WorkflowOpError，不泄漏裸
 *   状态机错误——因此本模块导出该类型供 core 内部（machine / application）引用，但
 *   workflow/index.ts barrel 不重导出它。
 */

import type { WorkflowOpErrorCode, WorkflowOpErrorReason } from "@zhushanwen/extension-protocol/workflow-contract";

export { WORKFLOW_OP_ERROR_CODES, WORKFLOW_OP_ERROR_REASONS } from "@zhushanwen/extension-protocol/workflow-contract";
export type { WorkflowOpErrorCode, WorkflowOpErrorReason } from "@zhushanwen/extension-protocol/workflow-contract";

/** detail 的细分原因承载位（reason 词表按需扩展，不扩 code）。 */
export interface WorkflowOpErrorDetail { // oe-exempt:20261221:framework:B1 跨层契约类型（单实现常态）
  reason?: WorkflowOpErrorReason;
}

/** 对外操作错误（结构 = { code, message, detail? }；可抛可作回执载荷）。 */
export class WorkflowOpError extends Error {
  readonly code: WorkflowOpErrorCode;
  readonly detail?: WorkflowOpErrorDetail;

  constructor(code: WorkflowOpErrorCode, message: string, detail?: WorkflowOpErrorDetail) {
    super(message);
    this.name = "WorkflowOpError";
    this.code = code;
    this.detail = detail;
  }
}

/** 状态机表外转移错误（领域内部信号；barrel 不导出，应用边界统一映射为 WorkflowOpError）。 */
export { IllegalTransitionError } from "@zhushanwen/state-machine";
