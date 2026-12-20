// src/notify-reconcile.ts — managed session 死亡/结果通知的对账补投（message-domain L5
// 重写形态：投递日志意图 + port.recover() 差集补投）。
//
// 模型（与旧三重判据链的差异，登记一次）：
//   旧形态 = 每条对账边沿对落盘条目做多遍扫描，用「应投递而未送达 ∧ 无送达痕迹 ∧
//   无投递日志承载」三重判据 + 死亡对启发式 + collectKey 展开 + 静默注销词表反推
//   「漏发的新闻」并按骨架简报补投——判据链在 rejected/幽灵条目形态下脆弱，且五遍
//   全量扫的常驻成本挂在高频边沿上。
//   新形态 = 意图先落盘 + 差集重放：flushBatch 单栈内按「意图（port.deliver 受理即落
//   outbox 条目）→ 注销」写序（watch-coordinator 写序契约），崩溃窗只可能留下「未注销
//   的活跃登记」或「已登记意图未终局」，两者各由确定性边沿收敛——活跃登记由
//   session_start 收尾路径重开 watch 收尾；未终局意图由 port.recover() 差集重放
//   （outbox − ack − 送达凭据 → 重入队 → 边沿即投，幂等可重入）。本函数 = 三入口
//   （session_start / agent_settled / resume 切回）共用的一致性驱动器：唤起端口差集
//   重放，零扫描零判据。
//
// 兼容切线：升级前落盘的「已注销应投递但无意图条目」（rejected 未受理的旧形态）无
// 差集可重放，不再补投——判据链删除的对价，升级窗口内一次性放弃该批残留候选。
//
// 入口形态：三入口编排互调本文件唯一对账函数 runNotifyReconcileMaintenance（同步、
// 幂等——差集为空零动作）。失败吞掉记 warn（对账失败无害：意图条目仍在投递日志，
// 下一对账边沿幂等重查）——调用方不需自行 try-catch。

import { getDeliveryPort } from "@zhushanwen/pi-delivery-port";
import { getLogger } from "@zhushanwen/pi-extension-logger";

const logger = getLogger("session-manager");

/** 单次对账结果（日志 + 测试断言面）。 */
export interface NotifyReconcileResult {
	/** 差集重放条数（port.recover() 返回；0 = 无未终局意图，恒常态）。 */
	replayed: number;
	/** port 缺席（装配异常窗——base-tool-enhance session_start 未跑 / bind 失败）。 */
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
