// src/chat-delivery-store.ts
//
// [subagent-message-steer / R10 改裁决] chat 域投递承诺存储的宿主装配（写侧）——
// SubagentServiceInit.createChatDeliveryStore 端口的扩展宿主实现。busy 目标的
// subagent_message 受理承诺落盘（delivery-records/<subagentId>.jsonl，键 = record.id，
// 与主会话通道的 pi-sessionId 键族同目录共存——可逆转义文件名不碰撞），崩溃/断连后
// 由 core 的启动重放（SubagentService.replayQueuedChatDeliveries）补投。
//
// 装配口径与 runtime 写侧装配方（createDiskDeliveryStoreForSession）同构：
//   - 目录 = <dataDir>/delivery-records（DELIVERY_RECORDS_DIRNAME 单源）；
//   - legacy delivery-outbox/ 目录改名兼容（runtime 侧负责 rename；本侧只读前置层）；
//   - lstat 前置门（[DR-2] 非常规文件不建 store 不打开——FIFO 置换即同步写挂死，
//     无墙钟可依；判别 = extension-protocol fs-guard 单源）。
//
// 与 delivery-records-count.ts（读侧计数）的差异：本模块是**写侧**（persist/ack 走
// appendFileSync），失败 fail-visible 上抛（core 先承诺后受理契约：persist 抛错 =
// 受理拒绝，消息不丢——父 agent 收到明确错误可重试）；不跑损坏行隔离包装（隔离
// 写归 runtime 装配点，本侧损坏行为落盘时逐行追加的自然产物，读侧容错已覆盖）。

import { existsSync, mkdirSync, readFileSync, appendFileSync } from "node:fs";
import { join, resolve } from "node:path";

import {
	createDiskDeliveryStore,
	DELIVERY_RECORDS_DIRNAME,
	deliveryRecordsFileName,
} from "@zhushanwen/session-delivery";
import { isRegularFileSync, specialFileKindOf } from "@zhushanwen/extension-protocol/fs-guard";

import { getLogger } from "@zhushanwen/pi-extension-logger";

const logger = getLogger("subagents");

/** cacheMiss 现读 env（每受理现读不缓存）：TAIJI_AGENT_DATA_DIR 优先（runtime 注入
 *  权威值），缺失时 PI_CODING_AGENT_DIR 剥一层；皆缺 = 裸 pi 宿主无承诺存储（受理
 *  队列不可用 → core busy 回落忙时拒绝，不静默丢消息）。 */
function resolveTaijiDataDir(): string | undefined {
	if (process.env.TAIJI_AGENT_DATA_DIR) {
		return process.env.TAIJI_AGENT_DATA_DIR;
	}
	if (process.env.PI_CODING_AGENT_DIR) {
		return resolve(process.env.PI_CODING_AGENT_DIR, "..");
	}
	return undefined;
}

/**
 * record.id → 承诺存储端口（SubagentServiceInit.createChatDeliveryStore 宿主实现）。
 * undefined = dataDir 缺席（裸 pi）/ 非常规文件门拦下（fail-visible 已留痕）——core
 * 侧按「端口缺席」回落忙时拒绝，不会把 undefined 误当可用端口。
 */
export function createChatDeliveryStoreFor(subagentId: string):
	| ReturnType<typeof createDiskDeliveryStore>
	| undefined {
	const dataDir = resolveTaijiDataDir();
	if (dataDir === undefined) return undefined;
	const dir = join(dataDir, DELIVERY_RECORDS_DIRNAME);
	const fileName = deliveryRecordsFileName(subagentId);
	const mainFile = join(dir, fileName);
	// [DR-2] lstat 前置门：非常规文件不建 store 不打开（写侧同防——删则 FIFO 置换
	// 即 persist 同步挂死，先承诺后受理契约无从谈起）。
	if (existsSync(mainFile) && !isRegularFileSync(mainFile)) {
		logger.warn(
			`[subagent-workflow] chat delivery records path is not a regular file (${specialFileKindOf(mainFile)}): ${mainFile} — busy-message queue unavailable（恢复动作：移除或替换该非常规文件后重启会话进程）`,
		);
		return undefined;
	}
	const legacyDir = join(dataDir, "delivery-outbox");
	const legacyFile = existsSync(legacyDir) ? join(legacyDir, fileName) : undefined;
	if (legacyFile !== undefined && !isRegularFileSync(legacyFile)) {
		logger.warn(
			`[subagent-workflow] legacy chat delivery records path is not a regular file (${specialFileKindOf(legacyFile)}): ${legacyFile} — legacy layer skipped（恢复动作：移除该非常规文件）`,
		);
		return createDiskDeliveryStore({
			fs: { existsSync, mkdirSync, readFileSync, appendFileSync },
			dir,
			file: mainFile,
		});
	}
	return createDiskDeliveryStore({
		fs: { existsSync, mkdirSync, readFileSync, appendFileSync },
		dir,
		file: mainFile,
		...(legacyFile === undefined ? {} : { legacyFile }),
	});
}
