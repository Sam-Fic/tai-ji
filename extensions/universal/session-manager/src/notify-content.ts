// src/notify-content.ts — managed session 完成/死亡通知文案与 details 构造（notify-once D9/U4）。
//
// buildBackflowContent 迁入（U3 裁决：completion-backflow 废弃后 extension 是唯一消费方，
// extension 不能反向 import runtime 包）。形状保持现 backflow 文案：
//   Managed session "<label>" (<sid>) finished with status "<status>"[ (exit code: N)].[ (fulfills N request(s))]
//   Stderr: <tail 400 字截尾>        （stderr 非空时）
//   Full transcript: <sessionFilePath>（watch respond payload 已携该字段——u-protocol
//     d69583684；runtime 查得到即携、查不到不携，不携时整行省略语义不变）。
//
// label 两路径（U4）：正常路径 = 工具入参 label（create 入参 / send 经 labelCache 回填）；
// 重启收尾路径 = pending:register 三键的 name。两条路径都汇入本函数的 params.label，
// deathSeq 后 kind 不再决定文案（D3 例外2 内容确定性）。

import { MANAGED_SESSION_NOTIFY_CONTRACT } from "@zhushanwen/extension-protocol/contracts";

/** managed session 完成通知的送达 customType（契约索引单源）。 */
export const MANAGED_SESSION_NOTIFY_CUSTOM_TYPE = MANAGED_SESSION_NOTIFY_CONTRACT.customType;

/** stderr 摘要上限（截尾，迁移自 completion-backflow——诊断价值 > 完整性，防爆量撑爆文案） */
const STDERR_TAIL_LIMIT = 400;

export interface ManagedNotifyContentParams {
	/** 会话标签（两路径汇入点，见文件头） */
	label: string;
	/** 子会话 id（watch respond payload 回带） */
	sessionId: string;
	/** 通知状态（settle: completed/failed/stopped；death: exited/deleted） */
	status: string;
	/** 本批处理完毕的债权笔数（D3 合批 fulfills N；0/undefined → 不出行；纯死亡通知无债权） */
	fulfills?: number;
	/** transcript 指针行数据源（watch respond payload.sessionFilePath——u-protocol d69583684；
	 *  runtime 查不到不携 → 缺席时整行省略） */
	sessionFilePath?: string;
	/** death 应答携带（D6 meta，exit 路径诊断通路复刻） */
	exitCode?: number | null;
	stderrTail?: string;
}

/**
 * 构造通知正文（对齐 notifier buildLlmContent 模式：label/status + 指针行）。
 * 纯函数，零 I/O——U6_UNIT 同族测试随迁（原 completion-backflow.test.ts 的纯函数组）。
 */
export function buildManagedNotifyContent(params: ManagedNotifyContentParams): string {
	const exitNote =
		params.exitCode !== undefined ? ` (exit code: ${params.exitCode ?? "null"})` : "";
	const fulfillsNote =
		params.fulfills !== undefined && params.fulfills > 0
			? ` (fulfills ${params.fulfills} request${params.fulfills === 1 ? "" : "s"})`
			: "";
	let content = `Managed session "${params.label}" (${params.sessionId}) finished with status "${params.status}"${exitNote}.${fulfillsNote}`;
	if (params.stderrTail && params.stderrTail.trim() !== "") {
		const tail =
			params.stderrTail.length > STDERR_TAIL_LIMIT
				? params.stderrTail.slice(-STDERR_TAIL_LIMIT)
				: params.stderrTail;
		content += `\nStderr: ${tail.trim()}`;
	}
	if (params.sessionFilePath) {
		content += `\nFull transcript: ${params.sessionFilePath}`;
	}
	return content;
}

/**
 * 投递的 details（port.deliver payload.details）——core `extractNotifyRecords`
 * 的 `managed-session-notify` 分支读 `notifyId`（去重键）与 `reason`（outcome 映射
 * completed→success / failed→failed / 其余 neutral，D9）。其余字段为诊断冗余。
 */
export interface ManagedNotifyDetails {
	/** 本批 record 的幂等键 = 批内首个响应的 notifyId（≤1 record/批由合批边界保证） */
	notifyId: string;
	/**
	 * managed 子会话 id（主路径 = watch 应答 payload 回带）。completion-signal-delivery
	 * D8⑤：对账补投的骨架简报 details 缺席该字段——判据源（pending 表）落盘的
	 * sessionId 是 listener 侧父会话 id，非本字段所指的子会话 id，取用即谎报
	 * （R-1 条款）；core extractNotifyRecords 读侧只消费 notifyId 与 reason，
	 * sessionId 为诊断冗余，缺席不影响消费。
	 */
	sessionId?: string;
	reason: import("@zhushanwen/extension-protocol/contracts").ManagedSessionNotifyProducer["reason"];
	/** 批内处理完毕笔数（runtime fulfillsN 直供，缺省回退批长——见 watch-coordinator） */
	fulfills: number;
	label: string;
}
