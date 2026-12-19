// src/execution/assembly/model-tiers.ts
//
// 派发模型档位读侧 IO 单源（E8）：读两份档位文件 → extension-protocol 三态解析。
// runtime 读回与 pi 侧注入/解析共用本函数（barrel 导出），三态语义不漂移。
//
// 边界：本模块只读不写（runtime 是唯一写方，B20 静态扫描锚）；路径公式分别来自
// '@taiji/shared/session-store-paths'（会话表，纯模块 + resolveSessionStoreBase
// 取 base——C-ext-31，pi 子树禁走 env 缺省形态）与 '@zhushanwen/extension-protocol/model-tiers'
// （全局表）。读失败（文件存在但 IO 错）判 invalid 不判 missing（显式，不静默当缺省）。

import { existsSync, readFileSync } from "node:fs";
import {
  getModelTiersConfigPath,
  resolveEffectiveTable,
  type ModelTiersFileRead,
  type ModelTierTableRead,
} from "@zhushanwen/extension-protocol/model-tiers";
import { getSessionModelTiersPath } from "@taiji/shared/session-store-paths";
import { resolveSessionStoreBase } from "./store-base.ts";

/** 单份文件 IO 结果：missing = 不存在；io-error = 存在但读不出（显式 invalid，不当缺省）。 */
type TierFileIoRead =
  | { kind: "missing" }
  | { kind: "content"; raw: string; path: string }
  | { kind: "io-error"; path: string; reason: string };

function readFileIo(path: string): TierFileIoRead {
  if (!existsSync(path)) return { kind: "missing" };
  let raw: string;
  try {
    raw = readFileSync(path, "utf-8");
  } catch (err) {
    return {
      kind: "io-error",
      path,
      reason: err instanceof Error ? err.message : String(err),
    };
  }
  return { kind: "content", raw, path };
}

function toFileRead(io: TierFileIoRead): ModelTiersFileRead {
  return io.kind === "content" ? { kind: "content", raw: io.raw, path: io.path } : { kind: "missing" };
}

/**
 * 读当前会话生效档位表（三态）：
 * - 会话覆盖文件 `<dataDir>/ext-sessions/<sessionId>/model-tiers.json` 存在 → 整表取代；
 * - 否则全局默认表 `<agentDir>/config/model-tiers.json`；
 * - 生效文件损坏 → invalid（带 path + reason），不回落另一张表（B9）；
 * - 两份都不存在 → empty。
 *
 * @param sessionId 当前会话 id（undefined = 装配早期无会话上下文，只看全局表；
 *                 非法形态由路径公式 assertPiSessionId fail-fast）
 * @param agentDir  pi agent 目录（全局表基址；pi 侧传官方 getAgentDir()，
 *                  runtime 读回传 getPiAgentDir()，托管形态同值）
 * @param dataDir   taiji 数据根（测试/宿主显式注入；缺省经 resolveSessionStoreBase
 *                  解析——TAIJI_AGENT_DATA_DIR 优先，与 engine journal 同通道）
 */
export function readEffectiveModelTiers(
  sessionId: string | undefined,
  agentDir: string,
  dataDir?: string,
): ModelTierTableRead {
  const globalIo = readFileIo(getModelTiersConfigPath(agentDir));
  if (globalIo.kind === "io-error") {
    return { status: "invalid", source: "global", path: globalIo.path, reason: globalIo.reason };
  }
  if (sessionId === undefined || sessionId === "") {
    return resolveEffectiveTable({ kind: "missing" }, toFileRead(globalIo));
  }
  const sessionIo = readFileIo(getSessionModelTiersPath(sessionId, resolveSessionStoreBase(dataDir)));
  if (sessionIo.kind === "io-error") {
    return { status: "invalid", source: "session", path: sessionIo.path, reason: sessionIo.reason };
  }
  return resolveEffectiveTable(toFileRead(sessionIo), toFileRead(globalIo));
}
