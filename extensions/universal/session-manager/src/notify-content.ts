// src/notify-content.ts — managed session 完成/死亡通知文案与 details 构造（notify-once D9/U4）。
//
// buildBackflowContent 迁入（U3 裁决：completion-backflow 废弃后 extension 是唯一消费方，
// extension 不能反向 import runtime 包）。形状保持现 backflow 文案：
//   Managed session "<label>" (<sid>) finished with status "<status>"[ (exit code: N)].[ (fulfills N request(s))]
//   Stderr: <tail 400 字截尾>        （stderr 非空时）
//   Full transcript: <sessionFilePath>（watch respond payload 已携该字段——u-protocol
//     d69583684；runtime 查得到即携、查不到不携，不携时整行省略语义不变）。
//
// 通知面钳位不变量（prune card-04-1/04-2/06-2，唯一构建点执行）：label 与 stderrTail
// 是用户可控文本（导入会话标题 / 目标进程 stderr），拼入前先压平多行——否则换行
// 可伪造出「Stderr:」「Full transcript:」结构行被父 agent 当结构读；label 再钳长度
// 预算（通知是摘要不是全文，MB 级 title 不得按原样进父 agent 上下文）。list 回包
// 与 details.label 不钳（忠实回显），只钳本函数产出的正文。
//
// label 两路径（U4）：正常路径 = 工具入参 label（create 入参 / send 经 labelCache 回填）；
// 重启收尾路径 = pending:register 三键的 name。两条路径都汇入本函数的 params.label，
// deathSeq 后 kind 不再决定文案（D3 例外2 内容确定性）。

import { MANAGED_SESSION_NOTIFY_CONTRACT } from "@zhushanwen/extension-protocol/contracts";

/** managed session 完成通知的送达 customType（契约索引单源）。 */
export const MANAGED_SESSION_NOTIFY_CUSTOM_TYPE = MANAGED_SESSION_NOTIFY_CONTRACT.customType;

/** stderr 摘要上限（截尾，迁移自 completion-backflow——诊断价值 > 完整性，防爆量撑爆文案） */
const STDERR_TAIL_LIMIT = 400;

/**
 * 通知正文预算：label 段在压平后的长度上界（超出截断加省略号）。通知正文整段
 * 进父 agent 上下文，label 无长度上界（导入会话 title 可到 MB 级），不钳则正文
 * 被撑到同量级（prune card-06-2）；200 字符足以识别会话，其余信息走 sessionId
 * 与 history。
 */
export const NOTIFY_LABEL_BUDGET = 200;

/**
 * 压平多行为单行（行分隔符族 → 单空格）。为什么在本扩展构建点做：通知正文是
 * 「一行一字段」结构，消费方（父 agent）按行读；换行随 label/stderrTail 混入即
 * 伪造结构行（prune card-04-1/04-2）。幂等——对已压平文本再压不变。
 * DR-8：行分隔符不止 \r\n——U+2028/U+2029（JS LineTerminator，JSON.stringify 不转义）
 * 与 NEL(U+0085) 同样会在消费侧成行，一并压平。
 * DR2-7 取舍登记（为什么含这些、不含其他）：词表 = 会/可能被消费侧折行的分隔符——
 * \r\n（普世行尾）、U+2028/U+2029（JS/JSON 消费侧成行）、NEL(U+0085)（CJK 终端/部分
 * 文本层折行）、VT(\v)/FF(\f)（终端与打印分层传统折行符，JSON.stringify 转义后仍被
 * 多数渲染层折行）。不含：U+001C–U+001E（ASCII 文件/记录分隔符，主流渲染层不折行，
 * 压平反丢诊断语义）、其余 C1 控制符（不可见不折行）；词表闭合于「折行风险」这一
 * 单一判据，新增分隔符先证明消费侧折行再加。
 */
export function flattenToOneLine(value: string): string {
	return value.replace(/[\r\n\u2028\u2029\u0085\v\f]+/g, " ");
}

/**
 * 通知面 label 钳位：先压平再按 NOTIFY_LABEL_BUDGET 截断（超界尾部以省略号
 * 标记）。只作用于通知正文构建点；list 回包与 details.label 保持原样
 * （忠实回显，与 GUI 侧栏一致）。
 */
export function clampNotifyLabel(label: string): string {
	const flat = flattenToOneLine(label);
	if (flat.length <= NOTIFY_LABEL_BUDGET) return flat;
	// DR-8：码点安全截断——按码元 slice 会切开代理对（astral 字符残留孤立代理项再接省略号，
	// 消费侧渲染成 U+FFFD），Array.from 按码点切再拼，预算按码点数计。
	const chars = Array.from(flat);
	return chars.length <= NOTIFY_LABEL_BUDGET ? flat : `${chars.slice(0, NOTIFY_LABEL_BUDGET).join("")}…`;
}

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
	// 通知面钳位唯一执行点（card-04-1/06-2）：label 压平 + 预算截断，见 clampNotifyLabel
	const label = clampNotifyLabel(params.label);
	let content = `Managed session "${label}" (${params.sessionId}) finished with status "${params.status}"${exitNote}.${fulfillsNote}`;
	if (params.stderrTail && params.stderrTail.trim() !== "") {
		// 截尾语义保持对原始 tail 计（与迁移源一致），压平在截尾后执行——
		// 保证 Stderr 行单行（card-04-2：runtime collectStderrTail 只截不压平）
		const tail = flattenToOneLine(
			params.stderrTail.length > STDERR_TAIL_LIMIT
				? params.stderrTail.slice(-STDERR_TAIL_LIMIT)
				: params.stderrTail,
		);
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
