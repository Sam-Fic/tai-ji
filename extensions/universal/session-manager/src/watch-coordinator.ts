// src/watch-coordinator.ts — watch 桥的 extension 侧编排（notify-once D2/D3/D6/D7③/U4）。
//
// 职责：
//   1. arm：send/create 工具结果成功且 willNotify → pending:register（三键 {id,type:'session',name}，
//      P4 既有 emit 写侧零改动）+ 开表（watch fire-and-forget，不传 timeout——D2/P1）
//   2. watch 应答处理：unregister（reason 原词 emit——pending-notifications 写侧经
//      mapReasonToStatus 族映射落 status，4 个新 reason 的 default 误标防线就在那一跳，
//      本侧不再预映射）+ 默认子代理 + 两例外（D3）：
//        例外1 cancelled/orphaned → 静默（逐笔即时 unregister，不子代理、不动死亡槽）；
//        例外2 死亡新闻槽 (sessionId, deathSeq) 持久键去重（message-domain L5：槽声明 =
//             带 deathSeq 字段的 pending:register 条目 + 同栈注销——落盘对重启可恢复，
//             原进程内存 Set 退役）；同键首条子代理死亡新闻 + fulfills N，
//             同键后续仅 unregister；
//   3. 逐笔即时 flush（攒批窗已删）：单次 flush 内多笔仍按分拣键 (sessionId, reason)
//      归类、批身份 settleSeq/deathSeq 定子代理边界——跨 session 不合批由分组键自然
//      排除；cancelled/orphaned 逐笔即时（不子代理）；
//   4. session_start 重启收尾路径（D7③）：活跃 type 'session' register 重开 watch
//      （入参 = entry id 即 notifyId，P4 三键零改动），每 entry 独立 handler 禁串行 await。
//
// 写序契约（message-domain L5「意图先落盘」）：flushBatch 单栈内 意图（recordManagedNotify
// → port.deliver 受理即落 outbox 条目）→ 死亡槽声明 → 逐笔注销。意图与注销同栈相邻，
// 崩溃窗只可能留下「未注销的活跃登记」或「已登记意图未终局」，两者都由确定性边沿收敛
//（活跃登记 → session_start 收尾重开 watch；未终局意图 → port.recover() 差集重放）。
// 投递受理失败（rejected/port 缺席）仍注销（collect 第四态收取语义保留），残余 = 无意图
// 条目的不可恢复丢失，已在 notify-delivery 文件头登记。
//
// 合批的子代理幂等键 = 批内首个响应的 notifyId（A6 口径：每 notifyId 至多一条、
// fulfills 总数守恒；death 槽同语义——同槽只出一条）。fulfillsN = runtime 直供本批
// 兑现总笔数（同批应答同值，设计 D3 合批段；缺席回退批内应答笔数）。

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	PENDING_REGISTER_ENTRY_TYPE,
	PENDING_UNREGISTER_ENTRY_TYPE,
	applyPendingDiff,
	isSessionManagerWatchRespondPayload,
	mapReasonToStatus,
	scanPendingEntries,
	type MarkerRpcResult,
	type SessionManagerWatchRespondPayload,
	type SessionManagerWatchReason,
} from "@zhushanwen/extension-protocol";
import { getLogger } from "@zhushanwen/pi-extension-logger";
import { toErrorMessage } from "@zhushanwen/pi-ext-guards";

import type { ManagedSessionNotifyProducer } from "@zhushanwen/extension-protocol/contracts";
import { buildManagedNotifyContent, type ManagedNotifyDetails } from "./notify-content.ts";
import { recordManagedNotify } from "./notify-delivery.ts";

const logger = getLogger("session-manager");

/**
 * 死亡新闻槽的持久条目键（例外2，message-domain L5）：pending:register 条目 id——
 * 槽声明 = 带 deathSeq 字段的 register 条目 + 同栈注销（活跃差集即时归零，落盘痕迹
 * 永存可查）。id 形态带 sm-death- 前缀，与 managed 债权键（sm-<uuid>）及四域 pending id
 * 词表不相交。
 */
function deathSlotEntryId(sessionId: string, deathSeq: number): string {
	return `sm-death-${sessionId}-${deathSeq}`;
}

/** 畸形/词表外应答的漂移形态摘要里键清单的截断上限（防大 payload 刷屏留痕） */
const DRIFT_KEY_PREVIEW_LIMIT = 8;

/** 畸形/词表外应答的漂移形态摘要（warn 留痕用，同 non-json 分支的 responseHead
 *  形态——只描述形状不做归因）：对象 → reason 原词 + 键清单（截断防大 payload 刷屏），
 *  非对象 → typeof。 */
function describeRespondDrift(parsed: unknown): string {
	if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
		const rec = parsed as Record<string, unknown>;
		const reason = rec["reason"];
		const reasonPart = typeof reason === "string" ? reason : typeof reason;
		const keys = Object.keys(rec).slice(0, DRIFT_KEY_PREVIEW_LIMIT).join(",");
		return `reason=${reasonPart} keys=[${keys}]`;
	}
	return `typeof=${Array.isArray(parsed) ? "array" : typeof parsed}`;
}

/** 入窗待攒批的应答（cancelled/orphaned 例外1 不入窗） */
interface QueuedRespond {
	notifyId: string;
	label: string;
	reason: SessionManagerWatchReason;
	payload: SessionManagerWatchRespondPayload;
}

export interface WatchCoordinatorDeps {
	pi: ExtensionAPI;
	/** 开表通道（index.ts 注入 callSessionManager('watch')——不传 timeout、fire-and-forget） */
	callWatch(ctx: ExtensionContext, notifyId: string): Promise<MarkerRpcResult>;
}

export interface WatchCoordinator {
	/** 工具结果成功后的 arm：register + 开表（顺序固定——C-5 微窗方向 = 查询结果先少计不产幽灵）。
	 *  kind:"lifetime" = lifetime 死亡债权注册（result-collect 设计 §3.4，emit 申报
	 *  kind 标记）；缺省 = send 债权。 */
	armSessionNotify(ctx: ExtensionContext, notifyId: string, name: string, kind?: "lifetime"): void;
	/** sessionId → label 缓存回填（create 入参 / list 结果；send 的 name 与文案 label 源） */
	noteLabel(sessionId: string, label: string): void;
	/** 读 label 缓存（缺席回退 sessionId——label 降级路径，见交付偏差登记） */
	labelFor(sessionId: string): string;
	/** session_start 重启收尾路径（D7③）：活跃 type 'session' register 逐条重开 watch */
	recoverStaleRegisters(ctx: ExtensionContext): void;
}

export function createWatchCoordinator(deps: WatchCoordinatorDeps): WatchCoordinator {
	const { pi } = deps;
	/** label 缓存（sessionId → label）：正常路径文案 label 的数据源（D9 label 两路径之一）。
	 *  @data-owner #1（data-source-registry.md）：label 数据在扩展进程的只读消费副本，
	 *  权威源仍是 pi sessionName（登记表主表 #1），本缓存无回写；写方 = noteLabel 单点
	 *  回填（create 入参 / list 结果），生命周期随 coordinator 实例（pi 进程级）。 */
	const labels = new Map<string, string>();
	let queue: QueuedRespond[] = [];

	function noteLabel(sessionId: string, label: string): void {
		labels.set(sessionId, label);
	}

	function labelFor(sessionId: string): string {
		return labels.get(sessionId) ?? sessionId;
	}

	function registerPending(id: string, name: string, kind?: "lifetime"): void {
		try {
			// kind 债权类别标记（result-collect 设计 §3.4）：lifetime 死亡债权申报
			// kind:"lifetime"（collect 缺省等待集据此排除），send 债权不带（无 kind
			// 缺省 = send）——两类注册 emit 此前同形态 {id, type:'session', name}
			// （type 不可辨），标记经 pending:register 落盘 entry 透传给工具侧。
			pi.events.emit("pending:register", { id, type: "session", name, ...(kind ? { kind } : {}) });
		} catch (err) {
			// emit 失败（stale bus）不阻断 arm——watch 照开，应答侧 unregister 幂等兜底；
			// warn 留痕（STANDARDS §11.2 静默丢弃必须登记）
			logger.warn("[session-manager] pending:register emit failed (stale bus?)", {
				id,
				error: toErrorMessage(err),
			});
		}
	}

	/** unregister：reason 传 watch 应答原词——写侧（pending-notifications listener）经
	 *  protocol mapReasonToStatus 族映射落 status，新 reason 不落 default 误标。 */
	function unregisterPending(id: string, reason: string): void {
		try {
			pi.events.emit("pending:unregister", { id, reason });
		} catch (err) {
			logger.warn("[session-manager] pending:unregister emit failed (stale bus?)", {
				id,
				error: toErrorMessage(err),
			});
		}
	}

	function armSessionNotify(
		ctx: ExtensionContext,
		notifyId: string,
		name: string,
		kind?: "lifetime",
	): void {
		registerPending(notifyId, name, kind);
		openWatch(ctx, notifyId, name);
	}

	/** 开表：fire-and-forget（D2/P1：不传 timeout 长挂不死；被覆盖的悬 promise 已知无害）。
	 *  每次调用独立 handler——收尾路径禁串行 await 链的实现基础（D7③ 编排纪律）。 */
	function openWatch(ctx: ExtensionContext, notifyId: string, label: string): void {
		void deps.callWatch(ctx, notifyId).then(
			(result) => {
				try {
					handleRespond(ctx, notifyId, label, result);
				} catch (err) {
					logger.error("[session-manager] watch respond handling failed", {
						notifyId,
						error: toErrorMessage(err),
					});
				}
			},
			(err: unknown) => {
				logger.warn("[session-manager] watch select rejected", {
					notifyId,
					error: toErrorMessage(err),
				});
			},
		);
	}

	function handleRespond(ctx: ExtensionContext, notifyId: string, label: string, result: MarkerRpcResult): void {
		if (!result.ok) {
			// cancelled/timeout = 应答未达（session 销毁等 select 侧折叠）——不动 pending，
			// 残留由下次 session_start 收尾路径清（D7③ / 附录 C-9 的清理通道）。
			// non-json/channel-error = 应答已到但不可解析 → 折叠 cancelled 清 stale register。
			if (result.reason === "non-json" || result.reason === "channel-error") {
				logger.warn("[session-manager] watch respond unusable — folding cancelled", {
					notifyId,
					reason: result.reason,
				});
				unregisterPending(notifyId, "cancelled");
			}
			return;
		}
		// 读侧不信任外部格式（AGENTS 关键规则 5），null 与畸形/词表外拆开处置：
		//   ① null（旧 runtime 象限，respond null → JSON "null"）是 D6 兼容矩阵的显式
	//      静默豁免——折叠 cancelled 收尾、不 warn（非漂移信号，不伪造死亡通知）；
	//   ② 畸形对象 / 词表外 reason / error envelope {error,...}（runtime params 检查
		//      拒绝态）= 协议漂移信号 → 必须 warn 留痕（同上方 non-json/channel-error
		//      分支形态：notifyId + 漂移形态摘要），再折叠 cancelled 清 stale register。
		// callMarkerRpc 返回 ok:true 前已对同一字符串做过无 reviver 的 JSON.parse
		// 合法性校验（select-rpc.ts），确定性重放恒成功；若真抛错属协议漂移，由外层
		// openWatch 的 error catch 留痕，残留 pending 交下次 session_start 收尾。
		const parsed: unknown = JSON.parse(result.value);
		if (parsed === null) {
			unregisterPending(notifyId, "cancelled");
			return;
		}
		if (!isSessionManagerWatchRespondPayload(parsed)) {
			logger.warn(
				"[session-manager] watch respond malformed/out-of-vocab — folding cancelled (protocol drift)",
				{ notifyId, drift: describeRespondDrift(parsed) },
			);
			unregisterPending(notifyId, "cancelled");
			return;
		}
		const reason = parsed.reason;
		if (reason === "cancelled" || reason === "orphaned") {
			// 例外1：静默（主 abort 处理完毕 / 归属失效 / fail-closed / orphan 吸收态）——
			// 逐笔即时 unregister，不入攒批窗、不子代理、不动死亡槽。
			unregisterPending(notifyId, reason);
			return;
		}
		// completed/failed/stopped（结果新闻）与 exited/deleted（死亡新闻）入队后即时 flush
		//（攒批时间窗已删——时间阈值决策退役；同批合并仅在单次 flush 已收多笔时发生）
		queue.push({ notifyId, label, reason, payload: parsed });
		flush(ctx);
	}

	function flush(ctx: ExtensionContext): void {
		const items = queue;
		queue = [];
		if (items.length === 0) return;
		// 两层模型（D3）：① 分拣键 (sessionId, reason) 定处理类别；② 批身份 settleSeq/
		// deathSeq 定子代理边界（同批身份才合一条子代理——跨轮同 status 合流由 seq
		// 边界排除，防违背 A7）。Map 保序：先到的分拣组先占死亡槽（例外2 的「首条」语义）。
		const sortGroups = new Map<string, QueuedRespond[]>();
		for (const item of items) {
			const sortKey = `${item.payload.sessionId ?? ""} ${item.reason}`;
			const group = sortGroups.get(sortKey);
			if (group) group.push(item);
			else sortGroups.set(sortKey, [item]);
		}
		for (const group of sortGroups.values()) {
			const reason = group[0].reason;
			const isDeath = reason === "exited" || reason === "deleted";
			const batchGroups = new Map<number, QueuedRespond[]>();
			for (const item of group) {
				const seq = (isDeath ? item.payload.deathSeq : item.payload.settleSeq) ?? -1;
				const batch = batchGroups.get(seq);
				if (batch) batch.push(item);
				else batchGroups.set(seq, [item]);
			}
			for (const batch of batchGroups.values()) {
				flushBatch(ctx, batch, isDeath);
			}
		}
	}

	/** 死亡槽声明在册判定（持久条目键）：scanPendingEntries 原始登记表含已注销条目——
	 *  register+unregister 对落盘即查得，重启后仍可判定。entries 读失败按空（判首条
	 *  未声明 → 走发声路径；重复发声方向与漏发声方向相比取漏，同死亡对判据同款取向）。 */
	function deathSlotClaimed(ctx: ExtensionContext, sessionId: string, deathSeq: number): boolean {
		const slotId = deathSlotEntryId(sessionId, deathSeq);
		let entries: readonly unknown[];
		try {
			entries = ctx.sessionManager.getEntries();
		} catch {
			return false;
		}
		return scanPendingEntries([...entries]).registerEntries.some(({ data }) => data["id"] === slotId);
	}

	/** 死亡槽声明落盘（直落写方——权威路径 appendEntry，与 bte 对账写侧同族；槽声明
	 *  是本域簿记条目非真实异步操作，不经 pending-notifications listener）。同栈
	 *  register + unregister 对：register 携 deathSeq（契约 PendingRegisterProducerSchema
	 *  扩展字段），注销使活跃差集即时归零（goal/subagent 消费方不幻活跃债权）；
	 *  appendEntry 同步入账（PS-29/PS-17）——落盘痕迹立即可查、重启后仍可判定。
	 *  appendEntry 抛错（stale ctx）warn 留痕不阻断（残余 = 槽声明丢失，同键后续批
	 *  可能重复发声，与注销 emit 失败同族）。 */
	function claimDeathSlot(sessionId: string, deathSeq: number, label: string, reason: string): void {
		const slotId = deathSlotEntryId(sessionId, deathSeq);
		try {
			pi.appendEntry(PENDING_REGISTER_ENTRY_TYPE, {
				id: slotId,
				type: "session",
				name: label,
				deathSeq,
			});
			pi.appendEntry(PENDING_UNREGISTER_ENTRY_TYPE, {
				id: slotId,
				reason,
				status: mapReasonToStatus(reason),
			});
		} catch (err) {
			logger.warn("[session-manager] death slot entry append failed (stale ctx?)", {
				slotId,
				error: toErrorMessage(err),
			});
		}
	}

	function flushBatch(ctx: ExtensionContext, batch: QueuedRespond[], isDeath: boolean): void {
		const first = batch[0];
		const reason = first.reason;
		const sessionId = first.payload.sessionId;
		if (sessionId === undefined) {
			// 协议不变量（D-4：非 cancelled 应答恒带 sessionId）的防御分支——违反即降级
			// unregister-only + warn，不产出 (undefined) 文案；死亡槽声明在目标判定之后，
			// 无目标的批不占槽。
			logger.warn("[session-manager] watch respond missing sessionId — record skipped", {
				notifyId: first.notifyId,
				reason,
			});
			for (const item of batch) unregisterPending(item.notifyId, reason);
			return;
		}
		const deathSeq = first.payload.deathSeq ?? -1;
		if (isDeath && deathSlotClaimed(ctx, sessionId, deathSeq)) {
			// 例外2：死亡新闻槽 (sessionId, deathSeq) 持久键去重——同键首条子代理死亡新闻，
			// 后续仅 unregister（content 确定性：kind 不再决定文案，消除到达序 nondeterminism；
			// arm→watch 微窗竞态下迟到 watch 不二次发声；槽声明落盘，重启后判定不变）。
			for (const item of batch) unregisterPending(item.notifyId, reason);
			return;
		}
		const fulfills = first.payload.fulfillsN ?? batch.length;
		const content = buildManagedNotifyContent({
			label: first.label,
			sessionId,
			status: reason,
			fulfills,
			sessionFilePath: first.payload.sessionFilePath,
			exitCode: first.payload.exitCode,
			stderrTail: first.payload.stderrTail,
		});
		const details: ManagedNotifyDetails = {
			notifyId: first.notifyId,
			sessionId,
			reason,
			fulfills,
			label: first.label,
		} satisfies ManagedNotifyDetails & ManagedSessionNotifyProducer;
		// 意图先落盘（message-domain L5 写序契约）：recordManagedNotify 受理即落 outbox
		// 条目（投递日志意图），先行于逐笔注销——同栈写序见文件头。false（port 缺席 /
		// rejected）不改注销语义：注销使 collect 第四态收取语义保留；残余 = 无意图条目的
		// 不可恢复丢失（notify-delivery 文件头登记），warn 已在投递侧留痕。
		const delivered = recordManagedNotify(
			first.notifyId,
			content,
			details,
			batch.map((item) => item.notifyId),
		);
		// 死亡槽声明跟随投递受理（意图落盘后）：未受理的批不占槽（后续同键批重投新闻）。
		if (isDeath && delivered) claimDeathSlot(sessionId, deathSeq, first.label, reason);
		for (const item of batch) unregisterPending(item.notifyId, reason);
	}

	function recoverStaleRegisters(ctx: ExtensionContext): void {
		let entries: readonly unknown[];
		try {
			entries = ctx.sessionManager.getEntries();
		} catch (err) {
			logger.warn("[session-manager] session_start recovery failed to read entries", {
				error: toErrorMessage(err),
			});
			return;
		}
		// 活跃判定与 pending-notifications/goal 消费同一 protocol 差集单点（防两份实现漂移）
		const active = applyPendingDiff(scanPendingEntries([...entries]));
		for (const { data } of active) {
			if (data["type"] !== "session") continue;
			const id = data["id"];
			if (typeof id !== "string") continue;
			const rawName = data["name"];
			const name = typeof rawName === "string" && rawName !== "" ? rawName : id;
			// 每 entry 独立 fire-and-forget handler（openWatch 内部各自 .then），无任何
			// await 链——W1 悬置（被 W2 覆盖 / 永不应答）不阻塞后续 entry 的开表（D7③）。
			openWatch(ctx, id, name);
		}
	}

	return { armSessionNotify, noteLabel, labelFor, recoverStaleRegisters };
}
