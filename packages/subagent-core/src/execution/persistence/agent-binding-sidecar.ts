// src/execution/persistence/agent-binding-sidecar.ts
//
// [unified-delivery-semantics v13.1 波 7 前置] subagent spawn 链的角色标记写点。
//
// 设计依据（design.md「会话角色（推导视图）」+ 影响面 D5 写点缺口登记）：
// `.agent.json`（spawnSource + parentAgentSessionId）此前唯一生产写点在 runtime
// managed session 创建路径（packages/runtime session-file-utils.persistAgentBinding），
// subagent spawn 链产出的子会话零写点——「角色推导视图」对子代理会话不成立。
// 本模块补齐：pi record 在事件流 subagent-bound 记录写入点（sessionFile 已知）同步补写
// 角色标记，磁盘形态与 runtime 读侧（readAgentBinding）契约一致。
//
// 格式 SSOT = runtime session-file-utils 的 persistAgentBinding
// （`{ spawnSource, parentAgentSessionId, version: 1 }`）；core 不依赖 runtime
//（依赖方向），字段面一致性由本文件注释 + 探针 UDS-C1 的跨包读写往返对拍守护。
//
// 守则（与 runtime persistBindingSidecar 同款）：
//   - [规则 #6] session JSONL 不存在时绝不创建 sidecar（pi 延迟写入窗口内
//     existsSync=false → 静默跳过；回合结束 outcome 回填会再次触发 bound 签名变化
//     时的同点重试——写侧幂等，重复调用无害）。
//   - 幂等：sidecar 已在且内容一致 → 零写入；已在不一致 → 不覆盖（写点只服务
//     本 record 的首次绑定，异内容意味着另一写者已介入，覆盖 = 越权）。
//   - 失败不反噬主链：角色标记是推导辅助事实，不是投递/生命周期事实——写失败
//     debug 留痕，不抛错。
//
// 删除面：`.agent.json` 随子代理会话文件族归删主会话级联删除（runtime
// session-content-cascade 的 sidecar 名单含本扩展名；外部删除主文件场景接受残留，
// 2026-10-12 裁决——无孤儿 TTL 清理通道）。

import { closeSync, existsSync, lstatSync, openSync, readFileSync, readSync } from "node:fs";
import { basename } from "node:path";

import { getLogger, toErrorMessage } from "@zhushanwen/subagent-engine-sdk";

import { writeAtomicFileSync } from "../../shared/atomic-write.ts";
import type { SubagentState } from "../domain/subagent-model.ts";

const logger = getLogger("subagents");

/** session JSONL 首行 header 只读窗口（16 KiB）。 */
// eslint-disable-next-line no-magic-numbers -- 16KB = 16 * 1024 bytes 只读窗口换算常数
const SESSION_HEADER_READ_BYTES = 16 * 1024;

/**
 * 从 pi 子会话文件名解析 session id（`<时间戳>_<sessionId>.jsonl` → sessionId）。
 *
 * 权威来源 = session JSONL 头行的 `id`（pi 首条消息落盘即写 header）——宿主以
 * `--session <显式路径>` 派发后文件名不再携带 pi 生成的 session id（路径由宿主
 * 生成，如 `<subagentId>.jsonl`），必须读 header 才能拿到真实会话 id。文件尚未
 * 落盘 / 非普通文件 / header 不可解析时回退文件名解析（`<时间戳>_<sessionId>.jsonl`
 * → sessionId；兼容存量数据与单测纯路径断言）；两者皆无 → undefined（诚实未知）。
 */
export function sessionIdOfPiSessionFile(sessionFile: string): string | undefined {
  const headerId = readSessionHeaderId(sessionFile);
  if (headerId !== undefined) return headerId;
  const name = basename(sessionFile);
  if (!name.endsWith(".jsonl")) return undefined;
  const stem = name.slice(0, -".jsonl".length);
  const split = stem.lastIndexOf("_");
  if (split <= 0 || split === stem.length - 1) return undefined;
  const sessionId = stem.slice(split + 1);
  return sessionId.length > 0 ? sessionId : undefined;
}

/** 读 session JSONL 首行 header 的 id（只读头部 16KB，不整文件读；失败/缺席 → undefined）。 */
function readSessionHeaderId(sessionFile: string): string | undefined {
  try {
    if (!existsSync(sessionFile)) return undefined;
    // 非常规文件（FIFO/socket/device）前置 lstat：open 会永久挂起，不碰。
    if (!lstatSync(sessionFile).isFile()) return undefined;
    const fd = openSync(sessionFile, "r");
    try {
      const buf = Buffer.alloc(SESSION_HEADER_READ_BYTES);
      const bytes = readSync(fd, buf, 0, buf.length, 0);
      if (bytes <= 0) return undefined;
      const line = buf.subarray(0, bytes).toString("utf8").split("\n", 1)[0];
      if (line === undefined || line === "") return undefined;
      const parsed: unknown = JSON.parse(line);
      if (typeof parsed !== "object" || parsed === null) return undefined;
      const header = parsed as { type?: unknown; id?: unknown };
      if (header.type !== "session") return undefined;
      return typeof header.id === "string" && header.id.length > 0 ? header.id : undefined;
    } finally {
      closeSync(fd);
    }
  } catch {
    return undefined;
  }
}

/**
 * subagent record 的角色标记 sidecar 写点（spawn 链补齐，runtime managed 路径之外的
 * 唯一生产写点）。
 *
 * @param record 已回填 sessionFile 的 pi record（zcode record 无 sessionFile，天然跳过）
 * @param parentSessionId 父 agent session id（顶层 = mainSessionId；嵌套 = 父 record 的
 *        session id——解析由调用方完成，undefined = 不可解析，跳过不写）
 * @returns true = 已落盘或已确认在场（调用方可停试）；false = 本次跳过（JSONL 延迟
 *          写入窗口 / 父 session id 未回填——调用方在后续 transition 重试）
 */
export function writeSubagentRoleBinding(record: SubagentState, parentSessionId: string | undefined): boolean {
  const sessionFile = record.sessionFile;
  // zcode record 无 sessionFile（隔离库锚）；pi spawn 窗口 sessionFile 未回填同样跳过。
  if (sessionFile === undefined || parentSessionId === undefined || parentSessionId === "") return false;
  const sidecarPath = `${sessionFile}.agent.json`;
  try {
    // [规则 #6] pi 延迟写入窗口：JSONL 未落盘不建 sidecar（后续 transition 重试）。
    if (!existsSync(sessionFile)) return false;
    const payload = JSON.stringify({
      spawnSource: "agent",
      parentAgentSessionId: parentSessionId,
      version: 1 as const,
    });
    if (existsSync(sidecarPath)) {
      // [C05-3 2b] 非常规文件（FIFO/socket/device）前置 lstat：不打开不挂起（readFileSync
      // 打开 FIFO 会永久阻塞且 record transition 同步链上无墙钟可依，ADR-0190）——按
      // 「本跳过、后续 transition 重试」同态 fail-visible 降级（debug 含形态与恢复动作；
      // 本文件日志口径 = debug，与既有 sidecar 读写点一致），不读取、不覆盖、不反噬主链。
      // [DR-9] 形态名词与 isFile 判别的全仓单源 = @zhushanwen/extension-protocol fs-guard
      // （[DR2-6] 迁出投递内核包后的落点；本镜像为 D9 闭包红线下的登记豁免，不 import）
      //（specialFileKindOf/isRegularFileSync）；本处为登记豁免的独立镜像——D9 依赖闭包
      // 红线禁 subagent-core import 该包（scripts/check-subagent-core-closure.mjs
      // BANNED_EXACT），且本门只需 isFile 二值判别（无 kind 名词面）；漂移面 = 语义无
      //（lstat.isFile 判别为平台原语），单源演进只影响上报名词。
      let sidecarRegular = false
      try {
        sidecarRegular = lstatSync(sidecarPath).isFile()
      } catch {
        sidecarRegular = false
      }
      if (!sidecarRegular) {
        logger.debug("[subagents] agent binding sidecar path is not a regular file — skipped (no open, no hang)", {
          id: record.id,
          sidecarPath,
          detail: "恢复动作：移除或替换该非常规文件后由后续 transition 重试写入",
        });
        return false;
      }
      // 幂等 + 不越权：一致零写入；不一致不覆盖（另一写者已介入）。
      const existing = readFileSync(sidecarPath, "utf8").trim();
      if (existing === payload) return true;
      logger.debug(
        "[subagents] agent binding sidecar exists with different content — left untouched",
        { id: record.id, sidecarPath },
      );
      return true;
    }
    writeAtomicFileSync(sidecarPath, `${payload}\n`);
    logger.debug("[subagents] agent binding sidecar written (spawn chain role mark)", {
      id: record.id,
      sidecarPath,
      parentAgentSessionId: parentSessionId,
    });
    return true;
  } catch (err) {
    logger.debug("[subagents] agent binding sidecar write failed (non-fatal, derivation aid only)", {
      id: record.id,
      detail: toErrorMessage(err),
    });
    return false;
  }
}

/**
 * record 的父 agent session id 解析（角色标记的 parentAgentSessionId 供源）。
 *
 * 嵌套（parentSubagentId 在册且父 record 已回填 pi sessionFile）→ 父 record 的
 * session id（直属父会话）；否则 → mainSessionId（顶层子代理的父会话 = 根会话）。
 * 双缺（zcode 根树等无 pi 根会话形态）→ undefined（调用方跳过，角色标记缺席 =
 * 推导视图诚实未知）。
 */
export function parentAgentSessionIdOf(
  record: SubagentState,
  resolveRecordSessionFile: (id: string) => string | undefined,
): string | undefined {
  if (record.parentSubagentId !== undefined) {
    const parentSessionFile = resolveRecordSessionFile(record.parentSubagentId);
    if (parentSessionFile !== undefined) {
      const parentSessionId = sessionIdOfPiSessionFile(parentSessionFile);
      if (parentSessionId !== undefined) return parentSessionId;
    }
  }
  return record.mainSessionId ?? undefined;
}
