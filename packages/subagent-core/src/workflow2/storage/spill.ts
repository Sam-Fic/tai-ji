/**
 * 结果溢出（spill）专用面（workflow-redesign trunk）。
 *
 * journal-store.maybeSpill 的薄封装：注入 writeAtomicFileSync（subagent-core 既有
 * tmp+rename 原子写原语）并维护 run 内 part 计数。api.md：单条结果 >131072 字节 →
 * 原子写 `ext-sessions/<rootSid>/artifacts/wf-<runId>-<part>.json`，事件留 spillRef
 * + ≤200 字预览。
 */

import { join } from "node:path";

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

/** 单 run 溢出计数器（part 从 1 递增；文件名 `wf-<runId>-<part>.json`）。 */
export class SpillWriter {
	private part = 0;
	private readonly artifactsDir: string;
	private readonly runId: string;

	// 显式字段赋值而非 TS 参数属性：strip-only 运行时（裸 Node 加载轻量探针）不支持
	// 参数属性变换。
	constructor(artifactsDir: string, runId: string) {
		this.artifactsDir = artifactsDir;
		this.runId = runId;
	}

	/**
	 * 超阈值则溢出落盘并返回 { spillRef, preview }；未超阈值返回 undefined（结果内联）。
	 */
	spillIfLarge(value: unknown): { spillRef: string; preview: string } | undefined {
		this.part += 1;
		return maybeSpill(value, this.artifactsDir, this.runId, this.part, (path, content) =>
			writeAtomicFileSync(path, content, { encoding: "utf8" }),
		);
	}

	/** 溢出文件路径预览（对账/展示用，不落盘）。 */
	pathForNextPart(): string {
		return spillFilePath(this.artifactsDir, this.runId, this.part + 1);
	}
}

export { spillFilePath };
