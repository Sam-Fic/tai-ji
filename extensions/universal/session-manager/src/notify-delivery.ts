// src/notify-delivery.ts — managed session 死亡通知的投递接入（unified-delivery 波 2：
// 投递路径切 pi 半区投递端口，getDeliveryPort 进程级槽消费，C-ext-06）。
//
// 投递形态（老能力映射 #6）：watch 上游不变，recordManagedNotify 投递路径切
// port.deliver（managed-session-notify 外部通道逐条不合批——port 批组隔离原生
// 承载，合批已在 watch-coordinator 微窗内重建批身份，D3 裁决4）。port 恒装配于
// base-tool-enhance session_start（P6 infrastructure 档必载），本域零装配义务
//（通知账本装配随波 2 账本退役删除——两套装配并存违背装配单一归属，§3.7）。
//
// 槽空降级（port 缺席：base-tool-enhance session_start 未跑 / bind 失败——装配异常
// 窗口，生产不可达常态）：warn 留痕 + false（STANDARDS §11.1 通知类接入点降级，
// 非静默吞）。缺席回退不建第二投递路径（unified-delivery §3.7：两套装配并存违背
// 装配单一归属——notifier 直发兜底属 notifier 自身形态，本域降级 = 放弃该条 +
// warn 修复信号）。
//
// 失败处置（message-domain L5 缩减形态）：rejected（幂等键未登记、意图条目未落）
// 与写异常均首败即停（单次重提链随 bind 幂等改造退役——stale handle 形态消失，
// 重提失去成因）。恢复通道 = 确定性边沿差集收敛：受理成功的条目（意图已在投递
// 日志）由 port.recover() 在 session_start / 对账边沿差集重放；受理失败的条目无
// 意图可重放，残余 = 该条新闻丢失（warn 留痕修复信号；collect 侧第四态收取语义
// 不受影响——注销 entry 已落，unregistered-no-entry 结清收取）。

import { CompatContractViolation, MANAGED_SESSION_NOTIFY_CONTRACT, assertDetails } from "@zhushanwen/extension-protocol/contracts";
import { getDeliveryPort } from "@zhushanwen/pi-delivery-port";
import { getLogger } from "@zhushanwen/pi-extension-logger";
import { toErrorMessage } from "@zhushanwen/pi-ext-guards";

import {
	MANAGED_SESSION_NOTIFY_CUSTOM_TYPE,
	type ManagedNotifyDetails,
} from "./notify-content.ts";

const logger = getLogger("session-manager");

/**
 * 投递一条死亡通知（unified-delivery 波 2：port.deliver 主投——managed-session-notify
 * 外部通道逐条不合批）。
 *
 * collectKeys（result-collect 设计 §3.4 managed 行）：批内全部债权键集申报——合批
 * 条目载荷幂等键 = 批首债权键，其余成员仅注销 pending 无独立日志条目，单值申报下
 * collect 无法按非首键定位载荷；键集申报经端口逐键展开（命中 = 等待集 ∩ 条目键集
 * ≠ ∅）。必传：批恒至少一条应答，无键集的 deliver 在本域 = collect 永远等不到，
 * 属调用方缺陷，构造性防漏（编译期拦截）。
 *
 * port 缺席 → warn + false（降级登记，见文件头）。deliver swallowed = 幂等命中
 * （同 notifyId 已受理或已终局——重放/重复应答的重复提交），按已投递返回 true；
 * deliver rejected（disposed / persist-failed 等）→ 首败即停 + warn（见文件头失败
 * 处置段）。
 */
export function recordManagedNotify(
	notifyId: string,
	content: string,
	details: ManagedNotifyDetails,
	collectKeys: string[],
): boolean {
	assertDetails(MANAGED_SESSION_NOTIFY_CONTRACT.producerSchema, MANAGED_SESSION_NOTIFY_CUSTOM_TYPE, details);
	const port = getDeliveryPort();
	if (!port) {
		logger.warn(
			"[session-manager] delivery port not bound — notification dropped (base-tool-enhance session_start 装配缺失；下次 session_start 重试装配)",
			{ notifyId },
		);
		return false;
	}
	try {
		const result = port.deliver(
			{
				payload: {
					kind: "custom",
					customType: MANAGED_SESSION_NOTIFY_CUSTOM_TYPE,
					content,
					display: true,
					details,
				},
				id: notifyId,
			},
			{ collectKey: collectKeys },
		);
		if (result.kind === "rejected") {
			// 首败即停（RL11——持久成因不静默重试）：意图条目未落、无差集可重放，
			// warn 留痕交环境修复；同键后续投递（幂等键未登记）合法。
			logger.warn(
				"[session-manager] delivery port rejected notification — first-failure stop; no intent entry recorded, recovery channels unavailable (idempotency key not registered)",
				{ notifyId, reason: result.reason },
			);
			return false;
		}
		return true;
	} catch (err) {
		if (err instanceof CompatContractViolation) throw err;
		// 写入异常（stale ctx / appendEntry 失败）按接入点降级：不拖垮 watch 应答编排
		//（unregister 照常），warn 留痕可归因
		logger.warn("[session-manager] notify delivery failed", {
			notifyId,
			error: toErrorMessage(err),
		});
		return false;
	}
}
