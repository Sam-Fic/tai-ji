// src/execution/assembly/session-artifacts-dir.ts
//
// session 存储树 artifacts 域目录公式（execution 域单一实现点）。
//
// 为什么在 execution 内重声明而不是 import workflow2/storage/spill.ts 的 runArtifactsDir：
// execution/** 对 workflow2/** 零 import（依赖方向红线——反向已有，execution 是下层）。
// 公式与 shared paths.ts 的 getSessionArtifactsDir 同字面（`getSessionStoreDir(base) +
// <sid> + "artifacts"`）；pi 子树禁入 '@taiji/shared/paths'（C-proc-26：其 getDataDir
// env 缺省形态的准入检查在打包态 pi 进程内必抛——spill.ts 头注同款论证），故以
// session-store-paths 纯公式模块 + resolveSessionStoreBase 组装，dataDir 必经 base 解析。
//
// 字面量一致性由 scripts/check-artifact-dir-formula-sync.mjs 对拍机检守护（本模块与
// spill.ts 同段名，漂移即红）；禁改本文件 join 段字面量。

import { join } from "node:path";

import { getSessionStoreDir } from "@taiji/shared/session-store-paths";

import { resolveSessionStoreBase } from "./store-base.ts";

/**
 * 会话产物目录：`<dataDir>/ext-sessions/<mainSessionId>/artifacts/`。
 *
 * 消费方：组交付文件（persistence/group-result-file.ts，M2）；workflow spill 的
 * runArtifactsDir 经 spill.ts re-export 同一实现（runtime 侧 workflow-retention 零改动）。
 * 目录随会话树整树回收（ADR-0141），无独立清理。
 */
export function sessionArtifactsDir(mainSessionId: string, dataDir?: string): string {
  return join(getSessionStoreDir(resolveSessionStoreBase(dataDir)), mainSessionId, "artifacts");
}
