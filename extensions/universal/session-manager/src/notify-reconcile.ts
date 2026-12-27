//
//
//

import { getDeliveryPort } from "@zhushanwen/pi-notify/delivery-port";
import { getLogger } from "@zhushanwen/pi-ext-kit/logger";

const logger = getLogger("session-manager");

/** 单次对账结果（日志 + 测试断言面）。 */
export interface NotifyReconcileResult {
	replayed: number;
	portAbsent: boolean;
}

export function runNotifyReconcileMaintenance(deps: {
	/** 入口来源（session_start / agent_settled / resume 切回）——入口来源日志可辨。 */
	reason: string;
}): NotifyReconcileResult {
	try {
		const port = getDeliveryPort();
		if (!port) {
			logger.warn("notify reconcile skipped: delivery port not bound (assembly missing)", {
				detail: { reason: deps.reason },
			});
			return { replayed: 0, portAbsent: true };
		}
		const replayed = port.recover();
		if (replayed > 0) {
			logger.debug("notify reconcile replayed undelivered delivery-log intents", {
				detail: { reason: deps.reason, replayed },
			});
		}
		return { replayed, portAbsent: false };
	} catch (err) {
		logger.warn("managed notify reconcile failed; intents retried at next reconcile edge", {
			detail: { reason: deps.reason, err: err instanceof Error ? err.message : String(err) },
		});
		return { replayed: 0, portAbsent: false };
	}
}
