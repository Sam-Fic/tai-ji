// src/orchestration/record-restart-sweep.ts
//
// [subagent-observability §3.3.4 失联清点] record 侧宿主重启清点——合并进 run 级
// startup-sweep 扫描入口（同一启动扫描、同一数据根遍历；本模块承接 record 半边，
// 编排合流在 startup-sweep.ts）。不做持续监控、不加定时器：宿主重启事实 + 快照
// 判定就是事实源方案（时间平抑红线 / ADR-0122 判定层）。
//
// 判定谓词（全部事实，两步）：
//   ① 候选枚举 = manifest 快照在途形态（executionStatus=running——manifest 快照通道，
//      禁全量事件流重放 fold 判定在途态，P0-25 红线）。回合开始写点（markRoundStarted
//      的 manifest 派生视图刷新，u3 同批落地）保证 running 快照与在途回合一一对应。
//   ② 命中确认 = 事件流停在「回合在途」形态（回合落定未写）——逐候选读该 record 的
//      事件文件判末帧（有回合结束/终局落定即让位：markRoundIdle 事件先落、manifest 后刷
//      的崩溃半更新窗内孤儿已自收尾，不重复补写、不覆写真实回合落定）。逐候选一次
//      有界读与 run 侧判定核逐 run 读 journal 同款比例（候选 = 崩溃残留，常态近零）。
//
// 活体判定 = 宿主代际归属：本清点只在启动扫描时点运行（先于任何 pi spawn + 单实例
// 锁，同 run 侧创建顺序契约）——此刻判读在途的 record 其执行者只可能是上一生命周期的
// 孤儿；孤儿引擎进程即使仍存活（.alive 探针核入 evidence 留证），宿主重启后已失去
// 回合结束记录的归属代际，判失联。进程清理归既有 sweep，清点不承担杀进程职责。
//
// 命中处置（§3.3.4）：回合落定补写「失联」（停因复用 interrupted-by-restart + 清点
// 附注 swept——清点事实落回合落定附注，不进停因枚举，§3.3.3）+ manifest 快照刷新
// （executionStatus=idle + 收编停因上派生视图，镜像 buildAdoptedManifestProjection
// 字段形——占用判据与计数自此摘除，manifest 直读主路径同步收敛）+ 统计快照取上一
// 落定值（缺帧诚实 0，同 run 侧收编）。record 会话本体保留——续聊即重建（resume
// 锚点），归档照常走 gc。
//
// pending 债结清（结清值 = lost，§3.3.6 结清枚举）：本清点运行在 runtime 进程启动
// 段——主 session 文件属 pi 进程序列（appendEntry 通道不存在，pi-owned 文件禁触碰），
// 结清发射归 session reattach 侧的对账 sweep（registry-reconcile：lookupRecordState
// 读失联落定事实 → lost，同批接线）。本模块只落事实，不做跨进程代写。
//
// 失败语义：单 record 处置失败 = warn 留痕 + 继续其余；目录级枚举失败逐目录折进
// errors 摘要。结构性不 reject——清点是旁路维护，绝不放大为启动失败（同 startup-sweep
// 纪律）。幂等：命中处置后 manifest executionStatus=idle（二次扫描不再命中）；
// 落定未写确认对半更新窗同样让位，重复启动不重复追加。

import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Dirent } from "node:fs";

import {
  getSessionStoreDir,
  getSessionSubagentRecordsDir,
  isPiSessionId,
} from "@taiji/shared/session-store-paths";

import { resolveSessionStoreBase } from "../execution/assembly/store-base.ts";
import { manifestSnapshotInFlight } from "../execution/persistence/record-store-rebuild.ts";
import { createRecordEventStream } from "../execution/persistence/record-events.ts";
import type { ManifestRecord } from "../execution/persistence/manifest-store.ts";
import { MANIFEST_INDENT_SPACES, withEventsWatermark } from "../execution/persistence/manifest-store.ts";
import { isProcessAlive, readAliveMarker } from "../execution/persistence/alive-store.ts";
import { writeAtomicFileSync } from "../shared/atomic-write.ts";
import type { RecordEvent } from "../execution/persistence/record-events.ts";
import type { SweepLogChannel } from "./startup-sweep.ts";

/** 结果行前缀（startup-sweep 同通道同前缀，结果行随主扫描行之后落位）。 */
const LOG_PREFIX = "[subagents] startup sweep (records):";

/** 失联清点回合落定附注的停因值（§3.3.3：复用宿主中断族事实词，不新增停因枚举成员）。 */
export const SWEPT_STOP_REASON = "interrupted-by-restart" as const;

/** record-restart-sweep 的结果（计数 + 错误摘要，供 startup-sweep 合流与单测断言）。 */
export interface RecordRestartSweepResult { // oe-exempt:20261024:framework:startupSweep 合流结果契约——主扫描行与单测断言消费的跨包结构类型
  /** 补写失联回合落定 + 摘除占用的 record 数。 */
  swept: number;
  /** 候选中未清点的数（落定已在——半更新窗让位；manifest 损坏跳过）。 */
  skipped: number;
  /** 错误摘要（目录级/单 record 处置失败逐条；空数组 = 全程无失败）。 */
  errors: string[];
}

/**
 * session 存储树内全部 subagent records 目录（失联清点的候选枚举根）。
 *
 * 枚举对象 = `<root>/<sid>/subagents/records/`（一级 sid 目录逐个派生；非合法
 * sessionId 形态的一级目录一律跳过——isPiSessionId 树内遍历规约，与 run 侧
 * listWorkflowRunsDirs 同纪律同源原语）。
 */
async function listSubagentRecordsDirs(dataDir: string): Promise<string[]> {
  const base = resolveSessionStoreBase(dataDir);
  const storeRoot = getSessionStoreDir(base);
  let entries: Dirent[];
  try {
    entries = await readdir(storeRoot, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    return [];
  }
  return entries
    .filter((ent) => ent.isDirectory() && isPiSessionId(String(ent.name)))
    .map((ent) => getSessionSubagentRecordsDir(String(ent.name), base));
}

/** 落定统计与回合计数的 carry-forward 载体（上一落定值——缺帧诚实 0；round 维在
 *  回合开始帧处翻转为回合开始回合数，见 {@link judgeEventTail} 头注）。 */
interface LastReceiptStats { // oe-exempt:20261024:framework:清点落定内部汇总结构，仅 record-restart-sweep 单消费点（Rule of Three 未满，非 ports/SDK 契约）
  round: number;
  turns: number;
  totalTokens: number;
}

/**
 * 事件流末帧判读（命中确认 + 统计 carry-forward 单点）：
 *   - "in-flight"  = 回合落定未写（末帧 ∈ 回合开始前族 created/bound/round-started/reopened/
 *                    model-override）——在途形态成立；
 *   - "settled"    = 末帧是回合结束/终局落定（round-idle / settled）——孤儿已自收尾，
 *                    manifest 快照只是半更新窗滞后，让位不补写。
 * 附带上一落定统计（swept 落定的 turns/totalTokens carry-forward——落定缺帧时
 * 诚实 0，与 run 侧收编统计口径一致）。round 维在回合结束/终局落定处取落定值，在
 * 回合开始帧处翻转为回合开始回合数（markRoundStarted 写「已收尾回合数」）——补写回合结束语义值 =
 * 回合开始回合数 + 1（对齐 markRoundIdle 递增后落帧），reopen（round 归零帧）后的首个
 * 在途回合因此不再携带旧世代回合数。回合开始帧是唯一的 round 翻转点：reopen 后尚未回合开始的
 * record 不刷 running 快照（markReopened 不写 manifest 派生视图），不进清点候选，
 * 本判读不会被消费。
 */
function judgeEventTail(events: readonly RecordEvent[]): {
  verdict: "in-flight" | "settled";
  lastReceipt: LastReceiptStats;
} {
  let lastReceipt: LastReceiptStats = { round: 0, turns: 0, totalTokens: 0 };
  let verdict: "in-flight" | "settled" = "in-flight";
  for (const event of events) {
    if (event.type === "record-execution-idle") {
      verdict = "settled";
      lastReceipt = {
        round: event.round,
        turns: event.turns,
        totalTokens: event.totalTokens,
      };
    } else if (event.type === "record-settled") {
      verdict = "settled";
      lastReceipt = {
        round: lastReceipt.round,
        turns: event.turns,
        totalTokens: event.totalTokens,
      };
    } else if (event.type === "record-execution-started") {
      // 回合开始帧 = 回到在途（续回合形态——回合落定让位语义被回合开始翻转覆盖）+ 在途回合
      // 计数翻转为回合开始回合数（补写回合结束语义值的基准，见方法头注）。
      verdict = "in-flight";
      lastReceipt.round = event.round;
    }
  }
  return { verdict, lastReceipt };
}

/** 失联附注 evidence 组装（manifest 快照形态 + .alive 探针事实——pid 探活核入留证）。 */
function sweptEvidence(manifest: ManifestRecord): string {
  const parts = [`manifest=executionStatus:${manifest.executionStatus ?? manifest.status}`];
  const sessionFile = manifest.sessionFile;
  if (sessionFile !== undefined) {
    const marker = readAliveMarker(sessionFile);
    if (marker !== undefined) {
      // 孤儿引擎进程即使仍存活也判失联（宿主重启后代际已更替）——探活结果只进
      // evidence 留证，不改变判定（§3.3.4 活体判定语义）。
      parts.push(`aliveWriter=pid:${marker.pid}:${isProcessAlive(marker.pid) ? "alive" : "dead"}`);
    }
  }
  return parts.join("; ");
}

/**
 * manifest 快照原子刷新（统一原语 writeAtomicFileSync——tmp+rename 半写不可见，
 * tmp 名走 core 统一约定 `<目标>.tmp.<pid>.<seq>-<rand>`，崩溃残留可被
 * listStaleTmpFiles 反查）+ 事件文件水位嵌入（withEventsWatermark——manifest
 * 全部 record 侧写点统一嵌事件文件（`<id>.events`）stat 戳的纪律在本写点不缺席；
 * 清点写序是 manifest 先刷、落定后落，嵌的是落定追加前的事件文件戳——落定
 * append 失败的崩溃窗内读侧校验恰好通过，正常路径落定落盘后水位过期由读侧
 * 按设计回落事件流重建）。
 */
function writeManifestAtomic(recordsDir: string, id: string, manifest: ManifestRecord): void {
  const target = join(recordsDir, `${id}.json`);
  // encoding 缺省 utf8（原语缺省与原 writeFileSync "utf-8" 显式形态等价）。
  writeAtomicFileSync(
    target,
    JSON.stringify(withEventsWatermark(recordsDir, manifest), null, MANIFEST_INDENT_SPACES),
  );
}

/**
 * 失联清点单 record 处置（判定两步 + 命中三写：manifest 快照刷新 → 失联回合落定）。
 * manifest 先刷（幂等门——二次启动不再命中）；落定后落（崩溃窗 = 快照已 idle 而
 * 落定缺，读侧 buildRecord 无落定回落 interrupted-by-restart，显示一致）。
 */
async function sweepSingleRecord(
  stream: ReturnType<typeof createRecordEventStream>,
  recordsDir: string,
  id: string,
  manifest: ManifestRecord,
  now: number,
): Promise<"swept" | "skipped"> {
  // ② 命中确认：回合落定未写（半更新窗让位）。
  const events = await stream.scan(id);
  const { verdict, lastReceipt } = judgeEventTail(events);
  if (verdict === "settled") return "skipped";

  // 命中处置一：manifest 快照刷新（executionStatus=idle + 收编停因上派生视图——
  // 字段形镜像 buildAdoptedManifestProjection：legacy status 保持 running 词形，
  // executionStatus 承载两态权威词，completedAt 落清点时点）。
  const evidence = sweptEvidence(manifest);
  writeManifestAtomic(recordsDir, id, {
    ...manifest,
    executionStatus: "idle",
    stopReason: SWEPT_STOP_REASON,
    completedAt: manifest.completedAt ?? now,
  });

  // 命中处置二：失联回合落定补写（停因复用 interrupted-by-restart + swept 附注；
  // 回合计数 = 在途回合的回合结束语义值（回合开始帧回合数 + 1，对齐 markRoundIdle 递增后落帧）；
  // 统计快照 = 上一落定 carry-forward，缺帧诚实 0）。
  await stream.append(id, {
    type: "record-execution-idle",
    ts: now,
    round: lastReceipt.round + 1,
    stopReason: SWEPT_STOP_REASON,
    swept: { at: now, evidence },
    turns: lastReceipt.turns,
    totalTokens: lastReceipt.totalTokens,
  });
  return "swept";
}

/**
 * record 侧失联清点（startup-sweep 的 record 半边）：全树 records 目录枚举 →
 * manifest 快照在途候选 → 落定未写确认 → 命中三写。结构性不 reject——任何失败都
 * 折进返回对象的 errors 摘要，调用方（startup-sweep 合流）await 后照常继续。
 */
export async function sweepInterruptedRecords(
  getDataDir: () => string,
  log: SweepLogChannel,
): Promise<RecordRestartSweepResult> {
  const result: RecordRestartSweepResult = { swept: 0, skipped: 0, errors: [] };
  let recordsDirs: string[];
  try {
    recordsDirs = await listSubagentRecordsDirs(getDataDir());
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    log.error(`${LOG_PREFIX} enumeration failed (runtime continues): ${message}`);
    result.errors.push(message);
    return result;
  }
  const now = Date.now();
  for (const recordsDir of recordsDirs) {
    const stream = createRecordEventStream(() => recordsDir);
    const names = await listManifestNames(recordsDir, log, result.errors);
    if (names === null) continue;
    for (const name of names) {
      await sweepManifestCandidate(stream, recordsDir, name, now, log, result);
    }
  }
  // 结果行只在有命中时落位（无失联的主路径不加日志行——startup-sweep 主结果行
  // 的既有断言与观测习惯不受扰动）。
  if (result.swept > 0) {
    log.info(`${LOG_PREFIX} swept ${result.swept} interrupted record(s), skipped ${result.skipped}`);
  }
  return result;
}

/** 单目录 manifest 候选枚举：文件名列表；null = 跳过该目录（ENOENT 正常空态 / 真 IO 故障已折进 errors 继续——同 run 侧读错分通道纪律，静默折叠会让持续 IO 故障伪装成「0 个 record 待清点」）。 */
async function listManifestNames(
  recordsDir: string,
  log: SweepLogChannel,
  errors: string[],
): Promise<string[] | null> {
  try {
    return await readdir(recordsDir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      const message = `${recordsDir}: ${err instanceof Error ? err.message : String(err)}`;
      log.warn(`${LOG_PREFIX} records dir read failed, continuing: ${message}`);
      errors.push(message);
    }
    return null; // ENOENT = 该 session 从未落 record，正常空态
  }
}

/** 单个 manifest 快照读取 + 形状断言（读失败/坏形状 throw——调用方按损坏快照处置）。 */
async function loadManifestSnapshot(filePath: string): Promise<ManifestRecord> {
  const content = await readFile(filePath, "utf-8");
  const parsed: unknown = JSON.parse(content);
  if (typeof parsed !== "object" || parsed === null || typeof (parsed as ManifestRecord).id !== "string") {
    throw new Error("corrupt manifest snapshot (not a ManifestRecord shape)");
  }
  return parsed as ManifestRecord;
}

/** 单候选处置：非 manifest 文件跳过 → 损坏快照 warn 留痕跳过（不虚构在途判定——读侧重建通道自会按损坏处置）→ 在途候选 sweepSingleRecord（结果折进 result）。 */
async function sweepManifestCandidate(
  stream: ReturnType<typeof createRecordEventStream>,
  recordsDir: string,
  name: string,
  now: number,
  log: SweepLogChannel,
  result: RecordRestartSweepResult,
): Promise<void> {
  if (!name.endsWith(".json")) return; // 候选 = manifest 快照（<sa-id>.json）
  const id = name.slice(0, -".json".length);
  let manifest: ManifestRecord;
  try {
    manifest = await loadManifestSnapshot(join(recordsDir, name));
  } catch (err) {
    const message = `${recordsDir}/${name}: ${err instanceof Error ? err.message : String(err)}`;
    log.warn(`${LOG_PREFIX} manifest read failed, skipping: ${message}`);
    result.errors.push(message);
    result.skipped += 1;
    return;
  }
  // ① 候选枚举：manifest 快照在途形态（快照通道，禁全量 fold）。
  if (!manifestSnapshotInFlight(manifest)) return;
  try {
    const outcome = await sweepSingleRecord(stream, recordsDir, id, manifest, now);
    if (outcome === "swept") result.swept += 1;
    else result.skipped += 1;
  } catch (err) {
    const message = `record ${id}: ${err instanceof Error ? err.message : String(err)}`;
    log.warn(`${LOG_PREFIX} sweep failed, continuing: ${message}`);
    result.errors.push(message);
    result.skipped += 1;
  }
}
