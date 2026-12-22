// src/execution/assembly/model-tiers.ts
//
// 派发模型档位读侧 IO 单源（E8）：读两份档位文件 → extension-protocol 三态解析。
// runtime 读回与 pi 侧注入/解析共用本函数（barrel 导出），三态语义不漂移。
//
// 边界：本模块只读不写（runtime 是唯一写方，B20 静态扫描锚）；路径公式分别来自
// '@taiji/shared/session-store-paths'（会话表，纯模块 + resolveSessionStoreBase
// 取 base——C-ext-31，pi 子树禁走 env 缺省形态）与 '@zhushanwen/extension-protocol/model-tiers'
// （全局表）。读失败（文件存在但 IO 错）判 invalid 不判 missing（显式，不静默当缺省）。
// 读前门 = fs-guard regularFileGate 三态单源（ADR-0190：readFileSync 打开 FIFO/socket
// 永久挂起且无墙钟可依——非常规文件一律不打开；lstat→open 之间消失归 missing 不是
// 损坏，消灭 existsSync→readFileSync 二段窗口的误报面）。

import { readFileSync } from "node:fs";
import { regularFileGate } from "@zhushanwen/extension-protocol/fs-guard";
import {
  getModelTiersConfigPath,
  resolveEffectiveTable,
  type ModelTiersFileRead,
  type ModelTierTableRead,
} from "@zhushanwen/extension-protocol/model-tiers";
import { getSessionModelTiersPath } from "@taiji/shared/session-store-paths";
import { THINKING_ORDER } from "./model-resolver.ts";
import { resolveSessionStoreBase } from "./store-base.ts";

/** 单份文件 IO 结果：missing = 不存在；io-error = 存在但读不出（显式 invalid，不当缺省）。 */
type TierFileIoRead =
  | { kind: "missing" }
  | { kind: "content"; raw: string; path: string }
  | { kind: "io-error"; path: string; reason: string };

function readFileIo(path: string): TierFileIoRead {
  // 单次 lstat 前置门先于 open（fs-guard 单源，B-P2）：stat 本身不打开文件，FIFO/socket
  // 挂起面在 open 之前被拦截；missing 与 stat 失败（权限等）分立——存在性未知不得静默
  // 当 missing，也不得与「存在但损坏」混淆（A-P2：ENOENT 归 invalid 会让本 run 误报
  // tier_table_invalid）。
  const gate = regularFileGate(path);
  if (gate.kind === "missing") return { kind: "missing" };
  if (gate.kind === "error") return { kind: "io-error", path, reason: gate.reason };
  if (gate.kind === "special") {
    return {
      kind: "io-error",
      path,
      reason: `not a regular file (${gate.noun}); replace it with a regular model-tiers.json (open refused to avoid blocking on FIFO/socket)`,
    };
  }
  let raw: string;
  try {
    raw = readFileSync(path, "utf-8");
  } catch (err) {
    // lstat 与 open 之间消失（如并发恢复继承删文件）= missing：读侧三态里「文件不存在」
    // 不是损坏，回落语义由 resolveEffectiveTable 接管（A-P2）。
    if ((err as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
      return { kind: "missing" };
    }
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
  // 读序（design 表二取代关系，A-P3/B-P3）：会话覆盖文件在场即整表取代，不附全局
  // 文件条件——先读会话；全局文件形态（不可读 / 损坏 / FIFO）不影响合法会话覆盖生效，
  // 与「全局内容损坏时会话覆盖照常生效」同一防线同构。会话 missing 才读全局（顺序
  // 互换 = 全局 io-error 短路压过会话覆盖的旧行为已退役）。
  if (sessionId !== undefined && sessionId !== "") {
    const sessionIo = readFileIo(getSessionModelTiersPath(sessionId, resolveSessionStoreBase(dataDir)));
    if (sessionIo.kind === "io-error") {
      return { status: "invalid", source: "session", path: sessionIo.path, reason: sessionIo.reason };
    }
    if (sessionIo.kind === "content") {
      // 会话覆盖在场：整表取代（E3「不看全局」）——全局文件不读（其形态对本会话无
      // 意义，同时消灭「全局被 FIFO 置换」对本会话的挂起面）；纯函数以 missing 表达
      // 「未参与裁决」。
      return resolveEffectiveTable(toFileRead(sessionIo), { kind: "missing" }, { allowedThinkingLevels: THINKING_ORDER });
    }
  }
  const globalIo = readFileIo(getModelTiersConfigPath(agentDir));
  if (globalIo.kind === "io-error") {
    return { status: "invalid", source: "global", path: globalIo.path, reason: globalIo.reason };
  }
  return resolveEffectiveTable({ kind: "missing" }, toFileRead(globalIo), { allowedThinkingLevels: THINKING_ORDER });
}
