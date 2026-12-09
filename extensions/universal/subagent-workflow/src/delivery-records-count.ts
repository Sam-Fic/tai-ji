// src/delivery-records-count.ts
//
// 宿主侧未结清投递承诺计数（v13.1 D1a：subagent_manage close 回执 `pending:N` 的
// 扩展宿主数据源——SubagentServiceInit.countUnsettledDeliveries 注入端口的宿主实现，
// 波 3 报告 §3.2 登记的接线项）。
//
// 数据源 = 磁盘投递记录 `<dataDir>/delivery-records/<escaped target>.jsonl`（与
// runtime 装配方共享的跨进程磁盘契约；目录段/文件名转义/计数口径三者的单一实现
// 都在 @zhushanwen/session-delivery，本模块只做 dataDir 镜像推导 + fs 适配 + 只读
// 组装，不复制行型折叠逻辑）。本通道（父 agent 进程内 subagent_message）的持久
// 承诺集写侧已登记为 R10 后续波——写侧落地前本计数对空目录恒返回 0（真实空态，
// 非虚构：磁盘无记录 = 无未结清承诺），写侧接线后同一读口自动生效。
//
// 读失败口径（与 runtime countUnsettledOf 同族 fail-visible）：投递记录读失败返回
// undefined（close 回执省略 pending 字段——未知与「确认为 0」语义不同，assembly/types
// CloseResponse 契约），不谎报 0。D9 闭包红线不涉本模块：红线禁的是 subagent-core
// import 投递内核（scripts/check-subagent-core-closure.mjs BANNED_EXACT），宿主扩展
// （subagent-workflow）经 pi-delivery-port 同款路径消费内核是既有装配形态。
//
// [DR-2] 非常规文件前置门（C05-3 同构第四读点收口）：主文件与 legacyFile 打开前 lstat——
// readFileSync 打开 FIFO 会永久挂起且 pi extension 进程同步链上无墙钟可依（ADR-0190）；
// 非常规 → undefined（省略 pending，与读失败同口径「未知不虚构」，不进入 store 读）。

import { existsSync, mkdirSync, readFileSync, appendFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { getLogger } from "@zhushanwen/pi-extension-logger";
import {
	countUnsettledRecords,
	createDiskDeliveryStore,
	DELIVERY_RECORDS_DIRNAME,
	deliveryRecordsFileName,
} from "@zhushanwen/session-delivery";
import { isRegularFileSync, specialFileKindOf } from "@zhushanwen/extension-protocol/fs-guard";

/**
 * taiji dataDir 镜像推导（base-tool-enhance background/registry resolveTaijiDataDir
 * 同式）：TAIJI_AGENT_DATA_DIR 优先（runtime 注入的权威值，与 runtime getDataDir()
 * 同源），缺失时 PI_CODING_AGENT_DIR（=<dataDir>/agent）剥一层。两侧 env 均缺席
 * （非 taiji 宿主的裸 pi）返回 undefined——计数不可知（close 回执省略 pending），
 * 不猜 cwd 相对路径。
 *
 * 每 close 调用点现读 env（不缓存），env 变更即时生效（system-prompt 同款语义）。
 */
function resolveTaijiDataDir(): string | undefined {
	if (process.env.TAIJI_AGENT_DATA_DIR) {
		return process.env.TAIJI_AGENT_DATA_DIR;
	}
	if (process.env.PI_CODING_AGENT_DIR) {
		return resolve(process.env.PI_CODING_AGENT_DIR, "..");
	}
	return undefined;
}

const logger = getLogger("subagents");

/**
 * 目标未结清投递承诺数（SubagentServiceInit.countUnsettledDeliveries 宿主实现）。
 * 口径 = session-delivery countUnsettledRecords（records −（耐久终局 ∪ ok），C07-4
 * 修正口径单源）。返回 undefined = 本宿主不可知（dataDir 缺席 / 记录读失败），
 * close 回执省略 pending 字段，不虚构 0。
 */
export function countUnsettledDeliveriesFor(recordId: string): number | undefined {
	const dataDir = resolveTaijiDataDir();
	if (dataDir === undefined) return undefined;
	const dir = join(dataDir, DELIVERY_RECORDS_DIRNAME);
	const fileName = deliveryRecordsFileName(recordId);
	// 旧布局只读兼容层（B 档目录改名）：runtime 侧 rename 失败（跨设备）时旧目录仍在，
	// 读侧以 legacyFile 前置层参与折叠（与 runtime createDiskDeliveryStoreForSession
	// 同款读形；本模块纯只读，不做 rename 迁移——迁移义务在写侧装配方）。
	const legacyDir = join(dataDir, "delivery-outbox");
	const legacyFile = existsSync(legacyDir) ? join(legacyDir, fileName) : undefined;
	// [DR-2] lstat 前置门（主文件与 legacyFile 同防）：非常规文件不建 store 不打开
	//（删则 FIFO 置换即 pi extension 进程同步读永久挂起，无墙钟可依）；判别与形态名词 =
	// extension-protocol fs-guard 单源（[DR-9] 同构 helper 收敛；[DR2-6] ① 本读点弃内联
	// lstatSync().isFile() 改用 isRegularFileSync——内联形态在 lstat 抛错（ENOENT 竞态 /
	// EACCES）时异常穿出到 close 调用点，与 runtime 侧「失败归 false → 判非常规 → 未知省略」
	// 相反，同一磁盘状态两进程两种结果正是单源要消除的形态）。
	const mainFile = join(dir, fileName);
	if (existsSync(mainFile) && !isRegularFileSync(mainFile)) {
		logger.warn(
			`[subagent-workflow] delivery records path is not a regular file (${specialFileKindOf(mainFile)}): ${mainFile} — close pending count unknown（恢复动作：移除或替换该非常规文件后重启会话进程）`,
		);
		return undefined;
	}
	if (legacyFile !== undefined && !isRegularFileSync(legacyFile)) {
		logger.warn(
			`[subagent-workflow] legacy delivery records path is not a regular file (${specialFileKindOf(legacyFile)}): ${legacyFile} — legacy layer skipped（恢复动作：移除该非常规文件后重启会话进程）`,
		);
		return readUnsettled(mainFile, dir, undefined);
	}
	return readUnsettled(mainFile, dir, legacyFile);
}

function readUnsettled(
	file: string,
	dir: string,
	legacyFile: string | undefined,
): number | undefined {
	const store = createDiskDeliveryStore({
		fs: { existsSync, mkdirSync, readFileSync, appendFileSync },
		dir,
		file,
		...(legacyFile === undefined ? {} : { legacyFile }),
	});
	try {
		return countUnsettledRecords(store.loadAll(), store.loadTerminalIds());
	} catch {
		// 读失败 = 计数不可知（DiskStoreReadError / 其它 fs 故障；不谎报 0）
		return undefined;
	}
}
