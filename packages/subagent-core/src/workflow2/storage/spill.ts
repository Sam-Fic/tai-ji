/**
 * 结果溢出（spill）专用面（workflow-redesign trunk）。
 *
 * journal-store.maybeSpill 的薄封装：注入 writeAtomicFileSync（subagent-core 既有
 * tmp+rename 原子写原语）并维护 run 内 part 计数。api.md：单条结果 >131072 字节 →
 * 原子写 `ext-sessions/<rootSid>/artifacts/wf-<runId>-<part>.json`，事件留 spillRef
 * + ≤200 字预览。
 */

import { basename, join } from "node:path";

import { getSessionStoreDir } from "@taiji/shared/session-store-paths";
import { resolveSessionStoreBase } from "../../execution/assembly/store-base.ts";
import { writeAtomicFileSync } from "../../shared/atomic-write.ts";
import { maybeSpill, spillFilePath } from "./journal-store.ts";

/** run 的溢出产物目录（`<dataDir>/ext-sessions/<rootSid>/artifacts/`）。
 *
 * pi 子树禁入 '@taiji/shared/paths'（C-proc-26：其 env 缺省形态的准入检查在打包态
 * pi 进程内必抛），故以同域纯公式镜像：getSessionStoreDir(base) + <sid> + 'artifacts'
 * ——与 paths.ts getSessionArtifactsDir 同公式；字面量一致性由
 * scripts/check-artifact-dir-formula-sync.mjs 对拍机检守护，禁改本字面量。 */
export function runArtifactsDir(rootSessionId: string, dataDir?: string): string {
	return join(getSessionStoreDir(resolveSessionStoreBase(dataDir)), rootSessionId, "artifacts");
}

/** spill 文件名形态（唯一命名点：`wf-<runId>-<part>.json`）。 */
const spillFileSuffix = ".json";
const spillFilePrefix = (runId: string): string => `wf-${runId}-`;

/**
 * 单 run 溢出计数器（part 严格递增；文件名 `wf-<runId>-<part>.json`）。
 *
 * `writtenPart` = 该 run 已落盘的最高 part（续跑从 journal 既有 spillRef 推导后传入）：
 * resume 若把计数重置为 0，续跑期的结果会覆盖中断前同名文件，journal 里两个步骤指向
 * 同一 spillRef（步骤 0 的持久化结果被静默换成步骤 2 的内容）。
 */
export class SpillWriter {
	private part: number;
	private readonly artifactsDir: string;
	private readonly runId: string;

	// 显式字段赋值而非 TS 参数属性：strip-only 运行时（裸 Node 加载轻量探针）不支持
	// 参数属性变换。
	constructor(artifactsDir: string, runId: string, writtenPart = 0) {
		this.artifactsDir = artifactsDir;
		this.runId = runId;
		this.part = writtenPart;
	}

	/**
	 * 超阈值则溢出落盘并返回 { spillRef, preview, sha256 }；未超阈值返回 undefined（结果内联）。
	 * sha256 必须随同一事件落 journal（回放校验权威判据；旁文件 .sha256 降级为诊断）。
	 */
	spillIfLarge(value: unknown): { spillRef: string; preview: string; sha256: string } | undefined {
		this.part += 1;
		return maybeSpill(value, this.artifactsDir, this.runId, this.part, (path, content) =>
			writeAtomicFileSync(path, content, { encoding: "utf8" }),
		);
	}
}

/**
 * spillRef → part 序号（命名与解析同源，消费方禁止自己 split 文件名）。
 * 非本 run 命名形态 / 非正整 part → undefined（不猜）。
 */
export function spilledPartOf(spillRef: string, runId: string): number | undefined {
	const name = basename(spillRef);
	const prefix = spillFilePrefix(runId);
	if (!name.startsWith(prefix) || !name.endsWith(spillFileSuffix)) return undefined;
	const part = Number(name.slice(prefix.length, name.length - spillFileSuffix.length));
	return Number.isInteger(part) && part > 0 ? part : undefined;
}

/**
 * run 内已落盘的最高 spill part（续跑续写锚）。
 * 单一事实源 = 权威 journal 里既有的 spillRef（步骤落定 + 终局结果两处），
 * 续跑据此从 max+1 续写，绝不从 1 重开。
 */
export function maxSpilledPart(runId: string, spillRefs: Iterable<string>): number {
	let max = 0;
	for (const ref of spillRefs) {
		const part = spilledPartOf(ref, runId);
		if (part !== undefined && part > max) max = part;
	}
	return max;
}

export { spillFilePath };
