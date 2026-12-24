import * as fs from "node:fs";
import * as fsPromises from "node:fs/promises";
import * as path from "node:path";

import { getLogger } from "../../core/logger.ts";

import { bestEffort } from "../assembly/best-effort.ts";
import { writeAtomicFile, writeAtomicFileSync } from "../../shared/atomic-write.ts";
import { isMissingFsError } from "./fs-error.ts";
import { subagentEventsPath } from "./subagent-events.ts";
import type { SubagentClosedReason, SubagentStatus } from "../domain/subagent-types.ts";
// 类型范围依赖（D5 终局派生视图词表单源）——纯 type import，无运行时循环
//（run-events 只依赖 core/logger 与 orchestration/models，不回指 execution 层）。
import { RunErrorCode, WorkflowSettlementOutcome } from "../../shared/run-vocabulary.ts";
import { ALL_RUN_OUTCOMES } from "../../shared/run-vocabulary.ts";

const logger = getLogger("subagents");

export interface SubagentManifest {
  id: string;
  mainSessionId: string;
  /** 直接父 subagent record ID（层级树构建用）。顶层子代理缺失（undefined）。M3a 补字段。 */
  parentSubagentId?: string;
  /**
   * agent 名。[Batch C-7 改名] 磁盘键 agentName → agent：写侧只写新键，旧 manifest
   * 文件的 `agentName` 键由 parseManifest 归一兼容读（B0-10 冻结键承载位随改名更新
   * ——session-reader 读侧同批切新键 + 保旧键回落）。
   */
  agent: string;
  /**
   * 终态枚举：finalizeRecord 写 running/closed/cancelled 三态。
   * SP-1 重构：旧 completed/failed 合并为 closed（L1 统一终态）。
   * cancelled 保持独立（用户取消语义）。crashed 不进 manifest——
   * crashed 曾是重启重建时的派生态，随永久会话模型 §3.2.4 重建单规则退役
   *（磁盘重建恒 idle，无派生终态）。
   * 历史 "completed"/"failed" 由读侧 mapManifestStatus 映射 idle；历史 "error" 不兼容——
   * isValidManifest 守卫即拒收（VALID_MANIFEST_STATUSES 不含 error），即使到达读侧
   * mapManifestStatus 亦返回 null 跳过（按数据损坏处理，见 subagent-store-rebuild.ts）。
   */
  status: "running" | "closed" | "cancelled";
  /**
   * [U4c / D5 词汇双写过渡] 内部权威状态词汇（SubagentStatus 二态）。
   * 与上方旧 status 三态派生视图**永久双写**：双写的原因是外部 session-reader
   * （独立 npm 包、独立进程）直读旧 status 做 identity 富字段派生与孤儿判定，
   * 删字段 = 外部消费方富字段降级；无版本磁盘 schema 不做破坏性变更。
   * **停写需其先切**——session-reader 切到新词汇并发布后，宿主写侧才能停写旧
   * status；在此之前旧 status 只降权威地位不删字段。
   * 宿主内消费方不读本字段（终态判定走事件流折叠权威，D1）；本字段是词汇收敛
   * （全景① SubagentStatus+SubagentClosedReason）在 manifest 写侧的过渡锚。
   */
  executionStatus?: SubagentStatus;
  /**
   * [U8 / B-restart manifest 契约范围] 实际执行引擎 id（引擎域下行）。zcode record
   * 无子 session 文件（磁盘扫描缺员），manifest 是其重启可见性的兜底承载——
   * 缺 engine 域则 manifest 源派生视图丢引擎身份，U8b 与重启恢复无法路由读链。
   * 缺省 = pi。旧版 session-reader 未知字段跳过，无破坏。
   */
  engine?: string;
  /**
   * [U8 / B-restart] 引擎自描述定位符（与 SubagentView.engineHandle 同形）：
   * sessionRef 整体透传不枚举内部键（zcode = { sessionId, dbPath }）。
   * zcode 子代理重启续聊的锚恢复数据源之一
   * （entry engineHandle.sessionRef 为主，本字段为 manifest 孤儿兜底）。
   * [引擎运行日志退役] eventsPath 字段删除。
   */
  engineHandle?: { sessionRef: Record<string, string> };
  /**
   * [H2 W1 / D3 缺陷五] 来源身份三字段（与 SubagentView 同名同形——origin/parentRunId/
   * stepIndex）。manifest 源派生视图（manifestToSubagent）缺 parentRunId 时，workflow 成员
   * 对 run 级查询（collectRecordsByParentRunId）不可见——zcode 成员无子 session 文件
   * （磁盘扫描缺员），bound 落盘的 manifest 是其 spawn 后唯一的磁盘兜底载体，派生视图缺
   * 字段 = run 级全切成员清单漏成员（聚合 members=[] 静默漏切面）。旧 manifest 无此
   * 字段（undefined = tool 语义），读侧检查归一，零迁移。
   */
  origin?: "workflow";
  parentRunId?: string;
  stepIndex?: number;
  /**
   * [subagent-domain-redesign M1] 组身份派生索引（subagent-created 事件的落盘；可丢可重建
   * ——重建 = rebuildIndexes 经 derivedManifestRecord/recordToSubagent 投影链自动带上，
   * `eventsStamp` 水位机制不动）。undefined = 不成组（旧 manifest 零迁移，读侧检查归一）。
   */
  groupId?: string;
  /**
   * [subagent-model-switch §6.2 / 顺带发现 4] 用户覆盖记录快照（与
   * SubagentView.modelOverride 同形）。markModelOverride 写点同步刷新派生 manifest
   * ——磁盘快照在该写点不再停留在陈旧值（快照语义 = 各意图写点的落盘派生视图，权威 =
   * subagent-model-override 事件）。读侧检查同 engineHandle（未知 JSON 不裸收）。
   */
  modelOverride?: { ref: { provider: string; modelId: string }; thinkingLevel?: string; setAt: number };
  /**
   * [M2 Gate B] closed 终态的 L2 关闭原因（status="closed" 时有意义）。旧 manifest 无
   * 此字段（undefined = 死因不可考，读侧检查归一 undefined）。缺失时 manifest 源重建
   * 的快照丢 closedReason，endedMessageGuard 把 user-close/cancelled 误分流进
   * 「reconnectable/fork-from」分支——本字段是 manifest 源快照三分流的唯一依据
   * （磁盘重建源的 closedReason 由折叠与 v2 条目承载，不经本字段）。
   */
  closedReason?: SubagentClosedReason;
  /**
   * [W4 收敛] v2 收编子代理的被动终局停因（subagent-settled 事件 stopReason 同名同值
   * ——interrupted-by-restart 族）。唯一写入方 = 收编动作链（adoptInterruptedRecord →
   * buildAdoptedManifestProjection；历史「子代理侧失联清点」写点已随清点链退役，
   * 停因写入并入收编单点）；回合结束/终态原语派生视图不写——本字段是 sweep 判据
   * 第三级（findAdoptedStopReasonSync）区分「收编终局」与「回合结束 idle」的唯一依据：
   * v2 收编产物不在 findLightById 读侧，判据缺席时收编子代理落 missing 分支被误
   * 注销为 expired（注销词统一手术的修复点）。不并入 closedReason：那是 close/cancel
   * 意愿动作词族，被动收编停因不进该词表。
   */
  stopReason?: string;
  createdAt: number;
  completedAt?: number;
  sessionFile?: string;
  /** FR-7 补字段：manifest 写入时从 SubagentState 抓取，供 manifestToSubagent 映射真实值。 */
  task?: string;
  slug?: string;
  model?: string;
  /**
   * [④ 纯索引水位] 派生自的事件文件（`<id>.events`）stat 戳——manifest 三性质的
   * 「带水位」维度：读时对不上即派生视图过期（写点与事件追加之间崩溃的半更新窗），
   * 回落事件流重建（core 读侧 mergeManifestRecords 校验；跨包 session-reader 的
   * 水位校验随 manifest 整体退场批次处理，登记剩余）。缺省 = 无水位（存量 manifest
   * / 纯内存测试形态），读侧按现状接受（宽容存量，行为零变化）。
   */
  eventsStamp?: { mtimeMs: number; size: number };
}

/** manifest JSON.stringify 缩进空格数（no-magic-numbers 合规）。
 *  **唯一权威源**：manifest 字节形态由本模块定义，全部生产侧（本文件、
 *  subagent-store-terminal.ts 的 binding 快照族、subagent-store.ts 的同步落盘点）
 *  经 import 消费——读写两侧格式互认靠单一定义，不靠两处巧合同值。 */
export const MANIFEST_INDENT_SPACES = 2;

/**
 * [④ 纯索引水位] manifest 写点统一嵌事件文件水位（`<id>.events` 的 stat 戳）。
 *
 * manifest 三性质收敛的「带水位」维度的写入半边：全部子代理侧 manifest 写点
 * （writeManifestPersisted / materializeBoundRecordManifest / rebuildManifestIfMissing）
 * 落盘前经本函数嵌入当前事件文件戳——写序保证（各原语先追加事件后写 manifest）
 * 使水位在写点处构造性新鲜；读侧（mergeManifestRecords）对不上即跳过该条回落
 * 重建。事件文件不在场（纯内存/未写入）→ 原样返回（无水位 = 存量宽容形态）。
 */
export function withEventsWatermark(manifestDir: string, manifest: SubagentManifest): SubagentManifest {
  const stamp = statStamp(subagentEventsPath(manifestDir, manifest.id));
  return stamp === null ? manifest : { ...manifest, eventsStamp: stamp };
}

/** [perf] 缓存校验戳（与 subagent-store.ts Stamp 同构；manifest 是小文件，mtime+size 足够）。 */
interface Stamp {
  mtimeMs: number;
  size: number;
}

function statStamp(p: string): Stamp | null {
  try {
    const s = fs.statSync(p);
    return { mtimeMs: s.mtimeMs, size: s.size };
  } catch {
    return null;
  }
}

/** 合法 manifest status 集合（3 态；运行时检查用，磁盘文件可能陈旧/损坏）。
 * SP-1：completed/failed 合并为 closed。读侧 mapManifestStatus 向后兼容旧值。
 * crashed 不在其中。 */
const VALID_MANIFEST_STATUSES: ReadonlySet<string> = new Set([
  "running",
  "closed",
  "cancelled",
  "completed", // 向后兼容旧 manifest 数据
  "failed",     // 向后兼容旧 manifest 数据
]);

/** 字符串字段读取（[Batch A 兼容读]）：新键优先，缺席回退旧 manifest 键名（磁盘旧文件
 * 零改写，写侧只写新键）。两键均非 string → undefined（调用方按必填/可选分派）。 */
function stringFieldOf(v: Record<string, unknown>, key: string, legacyKey: string): string | undefined {
  const direct = v[key];
  if (typeof direct === "string") return direct;
  const legacy = v[legacyKey];
  return typeof legacy === "string" ? legacy : undefined;
}

/**
 * 校验并归一 JSON.parse 产物为 SubagentManifest。
 * 关键字段类型检查——不合法返回 null，调用方据此过滤（防损坏/陈旧文件污染派生视图）。
 * [Batch A 兼容读] 旧 manifest 键名 rootSessionId / parentRecordId / agentName 归一为
 * mainSessionId / parentSubagentId / agent（写侧只写新键，磁盘旧文件零改写）。
 */
function parseManifest(value: unknown): SubagentManifest | null {
  if (typeof value !== "object" || value === null) return null;
  const v = value as Record<string, unknown>;
  const mainSessionId = stringFieldOf(v, "mainSessionId", "rootSessionId");
  const agent = stringFieldOf(v, "agent", "agentName");
  const parentSubagentId = stringFieldOf(v, "parentSubagentId", "parentRecordId");
  if (
    typeof v.id !== "string" ||
    mainSessionId === undefined ||
    agent === undefined ||
    typeof v.createdAt !== "number" ||
    typeof v.status !== "string" ||
    !VALID_MANIFEST_STATUSES.has(v.status)
  ) {
    return null;
  }
  const { rootSessionId: _root, parentRecordId: _parent, agent: _agent, agentName: _agentName, ...rest } = v;
  void _root;
  void _parent;
  void _agent;
  void _agentName;
  return {
    ...rest,
    mainSessionId,
    agent,
    ...(parentSubagentId !== undefined ? { parentSubagentId } : {}),
  } as unknown as SubagentManifest;
}

export class ManifestStore {
  /**
   * manifest 目录晚绑定取值（mainSessionId 树内分区——目录绑定 session 生命周期，
   * 宿主进程 initSession 后才定位；/new /resume 换 session 后 getter 现取新目录）。
   */
  private readonly getDir: () => string;

  /** [perf] per-file 缓存：file → { stamp, record }。record=null 表示「已解析但非法」（缓存
   *  负结果避免反复 parse 损坏文件）。stat 戳变化（writeManifest tmp→rename 后 mtime/size 变）
   *  自动失效；删除的文件在下次扫描时修剪。 */
  private readonly cache = new Map<string, { stamp: Stamp; record: SubagentManifest | null }>();

  /** 已确保创建过的目录集（首写惰性 mkdir 的记忆化——目录绑定 session 树，构造期
   *  不可知；同目录二次写不再 mkdir，外部删除后的写照常上抛，fail-fast 语义保持）。 */
  private readonly ensuredDirs = new Set<string>();

  constructor(getDir: () => string) {
    this.getDir = getDir;
  }

  /** 当前目录（首次访问即解析——getter 求值前置到具体读写点，构造期零求值）。 */
  private get dir(): string {
    return this.getDir();
  }

  /** 首写前确保目录在（同目录只建一次；后续缺目录 = 外部删除异常态，writeAtomicFile
   *  ensureDir:false 上抛——与旧构造期 mkdir 的 fail-fast 语义对齐）。 */
  private ensureDirOnce(): void {
    if (!this.ensuredDirs.has(this.dir)) {
      fs.mkdirSync(this.dir, { recursive: true });
      this.ensuredDirs.add(this.dir);
    }
  }

  /**
   * 原子写：tmp → fsync → rename → fsync dir（shared/atomic-write 统一原语，
   * U6b 迁移——原逐行实现与 writeAtomicFile 逐环等值）。真异步（fs.promises，
   * 不阻塞 event loop）。
   *
   * 失败时原语尽力清理残留 tmp（debug 记录，不掩盖原错误）并原样上抛——
   * 调用方（SubagentStore 写侧：writeManifestPersisted 缺省异步分支 / rebuildIndexes
   * 重建降级（debug 留痕））决定降级策略——各面降级策略分化见各调用点。
   */
  async writeManifest(record: SubagentManifest): Promise<void> {
    this.ensureDirOnce();
    const filePath = path.join(this.dir, `${record.id}.json`);
    const content = JSON.stringify(record, null, MANIFEST_INDENT_SPACES);
    // ensureDir:false：目录由 ensureDirOnce 负责（缺目录 = 首写后被外部删除的异常态，
    // 维持旧实现的 fail-fast 上抛语义，不静默重建）
    await writeAtomicFile(filePath, content, { ensureDir: false });
  }

  /**
   * 按 id 读 manifest。文件不存在/JSON 损坏/schema 不合法均返回 null。
   * 调用方需处理 null。
   *
   * 可诊断性分档：ENOENT = 合法缺省（静默）；JSON 损坏 = warn（路径 + 原因，派生视图
   * 等待重建）；非 ENOENT 读错误 = error 留证。
   */
  async readManifest(id: string): Promise<SubagentManifest | null> {
    const filePath = path.join(this.dir, `${id}.json`);
    let content: string;
    try {
      content = await fsPromises.readFile(filePath, "utf-8");
    } catch (err) {
      // 分通道（对齐 listAllSync 的 isMissingFsError 纪律）：ENOENT = 文件缺失
      //（合法缺省，静默降级 null）；其余读错误 warn 留证后同样降级 null——IO
      // 故障不得伪装成 not-found。
      if (!isMissingFsError(err)) {
        bestEffort(err, `read manifest ${filePath} (readManifest)`, "error");
      }
      return null;
    }
    try {
      const parsed: unknown = JSON.parse(content);
      return parseManifest(parsed);
    } catch (err) {
      // JSON 损坏（SyntaxError）：该派生视图按「不存在」消费（下个落盘点重建），但损坏
      // 必须留 warn（含路径与原因）——静默返回 null 与「本来就没有 manifest」不可区分。
      logger.warn(
        `[subagents] readManifest: corrupted JSON, treated as absent (projection awaits rebuild): ${filePath}`,
        { detail: err instanceof Error ? err.message : String(err) },
      );
      return null;
    }
  }

  /**
   * 同步读取所有 manifest 记录（best-effort，损坏/非法文件跳过）。
   * 供 SubagentStore.collectRecords 映射 orphan 记录使用——替代对私有 dir 的反射访问。
   * 仅返回通过 isValidManifest 校验的记录。
   *
   * [perf] per-file 缓存 + stat 戳校验：collectRecords 每次渲染都调本方法，旧实现每次
   * 全量 readFileSync + JSON.parse 千级 manifest（实测 ~300ms/次）。命中缓存的文件零读取。
   */
  listAllSync(): readonly SubagentManifest[] {
    let files: string[];
    try {
      files = fs.readdirSync(this.dir);
    } catch (err) {
      // 目录不存在（ENOENT）= 无 manifest 可列（外部删除/首启窗口的合法缺省，静默
      // 空表）；其余读失败（EACCES/EIO 等）best-effort 留痕——静默空表会把 IO 故障
      // 伪装成 not-found，冷查链（collectRecords orphan 派生视图）消费方无从分辨。
      if (!isMissingFsError(err)) {
        bestEffort(err, `list manifests (readdir ${this.dir})`, "error");
      }
      return [];
    }
    const names = files.filter((f) => f.endsWith(".json") && !f.includes(".tmp."));
    const disk = new Set(names);

    // 修剪已删除文件
    for (const f of this.cache.keys()) {
      if (!disk.has(f)) this.cache.delete(f);
    }

    const results: SubagentManifest[] = [];
    for (const file of names) {
      const filePath = path.join(this.dir, file);
      const stamp = statStamp(filePath);
      if (!stamp) {
        this.cache.delete(file);
        continue;
      }
      const cached = this.cache.get(file);
      if (cached && cached.stamp.mtimeMs === stamp.mtimeMs && cached.stamp.size === stamp.size) {
        if (cached.record) results.push(cached.record);
        continue;
      }
      try {
        const content = fs.readFileSync(filePath, "utf-8");
        const parsed: unknown = JSON.parse(content);
        const record = parseManifest(parsed);
        this.cache.set(file, { stamp, record });
        if (record) results.push(record);
      } catch (fileErr) {
        // best-effort：损坏/非法文件跳过（debug 记录便于排查）。缓存负结果防反复 parse。
        this.cache.set(file, { stamp, record: null });
        bestEffort(fileErr, `read manifest ${file} (listAllSync)`);
      }
    }
    return results;
  }

  /**
   * 启动时清扫 tmp 残留（[U4c / D6] tmp 恢复退役后的语义——[H4/U5 收尾] 更名
   * recoverTmpFiles → sweepTmpFiles，名实对齐「静默删除」）。
   *
   * 旧语义（ADR-035 三分支：manifest 已存在删 tmp / tmp 合法且 manifest 缺失
   * promote / tmp 非法删）已随缓存降级退役——manifest 现为可丢可重建的带水位
   * 纯索引（权威 = 子代理事件流折叠，重建 = SubagentStore.rebuildIndexes，
   * [④ 裁决 A]），promote 半写 tmp 只会把陈旧快照恢复成「看似权威」的索引，
   * 语义失效；统一**静默删除**全部 tmp（含 0 字节/半写形态——D8 停机窗残留由
   * 本清扫顺带清理）。
   *
   * [T5④ / PS-13] per-file 容错保留：单个 tmp 删除失败（ENOENT——并发回收/外部
   * 清理抢先、EACCES 等）只 warn + 跳过该文件，不再中断整回合。promote 退役后
   * 无恢复形态，返回值简化为删除计数。
   *
   * @returns 删除的 tmp 文件数。
   */
  async sweepTmpFiles(): Promise<number> {
    let deleted = 0;
    let failed = 0;

    const files = fs.readdirSync(this.dir);
    const tmpFiles = files.filter((f) => f.includes(".json.tmp."));

    for (const tmpFile of tmpFiles) {
      const tmpPath = path.join(this.dir, tmpFile);
      try {
        fs.unlinkSync(tmpPath);
        deleted++;
      } catch (fileErr) {
        // [T5④/PS-13] 单文件失败不中断整回合：warn 留痕（含文件名与原因）后继续处理
        // 剩余 tmp。常见于 tmp 已被并发回收/外部清理删除（ENOENT）——自愈场景不再放大。
        failed++;
        logger.warn(`[subagents] sweepTmpFiles: failed to remove ${tmpFile}, skipping (leftovers retry on next startup)`, {
          detail: fileErr instanceof Error ? fileErr.message : String(fileErr),
        });
      }
    }

    if (failed > 0) {
      logger.warn(
        `[subagents] sweepTmpFiles: ${failed} of ${tmpFiles.length} tmp file(s) could not be removed`,
      );
    }

    return deleted;
  }
}

// ============================================================
// [W1 / D2 决策 9] 锚定 manifest 落盘写侧（子代理域）
// ============================================================

/**
 * 锚定就绪时落盘一次 running manifest（锚回填点，引擎身份已知）。
 *
 * 为什么需要：运行中 zcode 子代理的 sa-id 读取锚定（session-reader 第一层
 * zcode manifest 定点直读需要 engine + sessionRef 双键）在 v1 时代完全依赖过程
 * entry 快照（回合结束 reportSessionTransition 携带 engineHandle）——W1 停写过程
 * entry 后该窗口无锚。修复 = 锚回填（reportSessionTransition）落盘一次 status=running
 * 的 manifest，zcode 运行窗口锚定经既有第一层直读命中（零新增介质、「两条条目」
 * 口径保持——manifest 是落盘派生视图不是条目）。[bound 事件退役 2026-12-20]
 * 事件面的锚字段改由 created / turn-ended / settled 携带；本落盘面不变。
 *
 * 锚定就绪检查（session-reader 孤儿判定的前提不变量「manifest 写点时
 * sessionFile 必已在盘」，discovery/subagents.ts 头注）：无检查的 bound 落盘会把
 * spawn 窗口（bound 早于子 session 首笔写入）内的 running 子代理被家族扫描误标
 * 已清理。检查下的空窗 = spawn → 锚定就绪之间（秒级），该空窗内 v1 路径同样无
 * 可靠锚（行为对齐非回归）。两分支：
 *   - pi 分支（sessionFile 有值）：fs 探查文件存在性（零新依赖）——未就绪本回合
 *     跳过，由下一落盘点（回合结束/终态）自愈；
 *   - zcode 分支（无 sessionFile、engineHandle 在场）：**零探查**——bound 的产生
 *     点就是 spawn 回填，晚于引擎会话建立（sessionRef 双键来自引擎握手，
 *     getSessionRow 会话行级判读，非 dbPath 文件存在级——core 不新增 zcode 会话
 *     库依赖边）。
 *
 * 写失败降级（D2）：manifest 是派生视图不是事实源——写失败记日志跳过（不重试阻塞），
 * 锚定空窗延长但不消失（回合结束/终态落盘点与终态条目兜底）。区别于终态写侧
 * writeManifestPersisted 的响亮语义：被接管的 v1 路径逐事件自愈，此处落盘点稀疏，
 * 降级语义显式声明。
 *
 * @returns true = 已落盘；false = 检查跳过（锚定未就绪/无锚）或写失败降级。
 */
export function materializeBoundRecordManifest(
  dir: string,
  manifest: SubagentManifest,
): boolean {
  if (manifest.sessionFile !== undefined) {
    // pi 分支检查：子 session 文件已在盘才落盘（家族扫描孤儿判定的前提不变量）。
    if (!fs.existsSync(manifest.sessionFile)) return false;
  } else if (manifest.engineHandle === undefined) {
    // 双缺（spawn 窗口期未确立任何锚）：无锚可落盘——静默跳过（非降级，正常空窗）。
    return false;
  }
  try {
    // [④ 纯索引水位] bound 落盘与事件追加的写序（先 append 后落盘）保证水位新鲜。
    const stamped = withEventsWatermark(dir, manifest);
    writeAtomicFileSync(path.join(dir, `${manifest.id}.json`), JSON.stringify(stamped, null, MANIFEST_INDENT_SPACES));
    return true;
  } catch (err) {
    logger.warn(
      "[subagents] bound manifest materialization failed (projection only — skipped, next materialization point self-heals)",
      {
        detail: { id: manifest.id, dir, error: err instanceof Error ? err.message : String(err) },
      },
    );
    return false;
  }
}

// ============================================================
// run 级终局派生视图（[P1b-2 / D5-④] manifest-write 输出动作的落点）
// ============================================================
//
// SubagentManifest 是子代理（ask）域持久化侧——一个 workflow run 对应多条子代理
//（每 ask 一条，origin="workflow" + parentRunId），run 自身无子代理。run 级
// outcome 硬套 SubagentManifest 全形会把子代理必填身份字段（mainSessionId 等）
// 填成假数据，故 run 终局派生视图用同族轻量载体 RunTerminalManifest，落点与 run
// store / 运行日志同目录（<workflow-state>/<runId>.json）：
// - 文件名 = <runId>.json（不命中 run state 保留清理的 wf-*.jsonl glob——终局
//   持久权威永不随缓存裁剪）；
// - 「已终局」单源锚定 = 本文件的 outcome 非空（D5 清理规则①）：保留清理的
//   资格判定读它，缺失/无 outcome = 活跃或 interrupted（D9-1：interrupted 非
//   终局，Q2 放弃窗终局化时写本形态 manifest 后才获清理资格）。

/** run 级终局派生视图 manifest（`<workflow-state>/<runId>.json`）。 */
export interface RunTerminalManifest {
  /** runId（文件名同 stem；generateRunId 的 wf-<ts>-<rand> 产物）。 */
  id: string;
  /** 脚本身份名（WorkflowRunSpec.scriptName，终局诊断的最低身份数据）。 */
  workflowName: string;
  /** 终局形态——非空即「已终局」（D5 清理规则①单源锚定）。 */
  outcome: WorkflowSettlementOutcome;
  /** 失败终局的结构化编码（completed/cancelled 缺省；abandon 路径的
   *  interrupted_abandoned 由 Q2 注册表单元附着，词表边界见 run-events.ts）。 */
  errorCode?: RunErrorCode;
  /**
   * [D5 诊断引用登记] 失败终局的子进程 stderr tee 文件绝对路径（成功/cancelled
   * 缺省）。取值 = 事件运行日志中最后一事件带 stderrTeePath 的 agent-settled（事件流
   * 派生视图，D6「权威在事件流」同款推导纪律——写侧在 persistTerminalProjection，
   * 本类型只定磁盘形状）。旧 manifest 无此字段（undefined = 无取证指针，读侧
   * 检查归一，不炸）；仅诊断引用——文件受引擎侧轮转/过期清理管辖，读侧不得假设
   * 其永存。
   */
  stderrTeePath?: string;
  /** 终局墙钟时间（epoch ms）。 */
  settledAt: number;
}

/**
 * runId 白名单：与 run-events.ts 运行日志写读的 RUN_ID_PATTERN 同源同值（该侧
 * 未导出——manifest 文件名同样由 runId 直接拼出，路径穿越防线必须两处各自在位；
 * 漂移信号 = 任一侧收紧/放宽未同步，两处测试各自锁定）。
 */
const RUN_TERMINAL_MANIFEST_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

function assertValidRunTerminalManifestId(runId: string): void {
  if (!RUN_TERMINAL_MANIFEST_ID_PATTERN.test(runId)) {
    throw new Error(
      `非法 runId ${JSON.stringify(runId)}：run 终局派生视图 manifest 文件名只接受字母数字开头、字符集 [A-Za-z0-9_-]、长度 ≤128 的 runId（防路径穿越）。runId 应来自 lifecycle.ts 的 generateRunId；收到非法值时检查调用方的 runId 传递链。`,
    );
  }
}

/** 终局形态词表集合（运行时检查；词表 SSOT = run-events ALL_RUN_OUTCOMES）。 */
const RUN_TERMINAL_MANIFEST_OUTCOMES: ReadonlySet<string> = new Set(ALL_RUN_OUTCOMES);

/** 读侧最小形状校验：id/workflowName/outcome/settledAt 必填且类型合法。 */
function isRunTerminalManifest(value: unknown): value is RunTerminalManifest {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.id === "string" &&
    typeof v.workflowName === "string" &&
    typeof v.outcome === "string" &&
    RUN_TERMINAL_MANIFEST_OUTCOMES.has(v.outcome) &&
    typeof v.settledAt === "number" &&
    (v.errorCode === undefined || typeof v.errorCode === "string") &&
    (v.stderrTeePath === undefined || typeof v.stderrTeePath === "string")
  );
}

/**
 * 写 run 级终局派生视图（原子写：tmp → fsync → rename，shared/atomic-write 统一原语；
 * 父目录缺失递归创建——manifest-write 执行点可能先于 run state 文件落盘）。
 * 写失败原样上抛，降级策略归调用方（pump 执行点 = error 留痕不阻断终局 coda）。
 */
export async function writeRunTerminalManifest(
  dir: string,
  manifest: RunTerminalManifest,
): Promise<void> {
  assertValidRunTerminalManifestId(manifest.id);
  const filePath = path.join(dir, `${manifest.id}.json`);
  await writeAtomicFile(filePath, JSON.stringify(manifest, null, MANIFEST_INDENT_SPACES));
}

/**
 * 读 run 级终局派生视图。文件不存在 / JSON 损坏 / 形状不合法（含旧 manifest——无
 * outcome 字段的存量形态）一律返回 null（未终局语义，消费方按「无派生视图」处理，
 * 不炸）；errorCode / stderrTeePath 非法值由 isRunTerminalManifest 整体拒绝
 * （同 null 降级）；两字段缺省（旧 manifest）= undefined 合法通过（读侧兼容）。
 *
 * 可诊断性分档：ENOENT（未终局/已清理）静默；JSON 损坏 warn（路径 + 原因）；
 * 非 ENOENT 读错误 warn。
 */
export async function readRunTerminalManifest(
  dir: string,
  runId: string,
): Promise<RunTerminalManifest | null> {
  assertValidRunTerminalManifestId(runId);
  const filePath = path.join(dir, `${runId}.json`);
  let content: string;
  try {
    content = await fsPromises.readFile(filePath, "utf-8");
  } catch (err) {
    // 分通道（对齐 listAllSync 的 isMissingFsError 纪律）：ENOENT（未终局/已清理）
    // = 合法缺省，静默降级 null；其余读错误 warn 留证后同样降级 null。
    if (!isMissingFsError(err)) {
      logger.warn(`[subagents] readRunTerminalManifest: read failed, degraded to null: ${filePath}`, {
        detail: err instanceof Error ? err.message : String(err),
      });
    }
    return null; // ENOENT（未终局/已清理）按「无派生视图」降级。
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch (err) {
    // JSON 损坏：按「无派生视图」降级（未终局语义），warn 留证（路径 + 原因）——
    // 损坏与「未终局」在返回值上不可区分，只有日志能分辨。
    logger.warn(
      `[subagents] readRunTerminalManifest: corrupted JSON, treated as absent (projection awaits rebuild): ${filePath}`,
      { detail: err instanceof Error ? err.message : String(err) },
    );
    return null;
  }
  return isRunTerminalManifest(parsed) ? parsed : null;
}
