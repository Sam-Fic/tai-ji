// [H3/R6] SubagentService 壳的支撑文件：聚合范围接口类型声明（SubagentQueries /
// SubagentChatActions / SubagentServiceInit）+ 进程单例访问器族（SERVICE_SLOT_KEY /
// getServiceSlot / getSubagentService / setSubagentService）。
// R6 前同居壳文件（impl-plan §2 R6 行），外移达成 G1 壳终态（类体 ≤500 折算 +
// 单类成员 ≤40）。符号体自壳逐字节搬运，仅 import 通道新设。
// [2026-09-13 barrel 收窄] createSubagentService 工厂已删（全仓零消费且定义文件
// 内部零使用的死代码——`new SubagentService(init)` 直构逐字等价；恢复通道 =
// git 历史原样加回）。
//
// 方向纪律（scripts/check-subagent-service-boundary.mjs R6 扩向检查）：
//   - 壳→本文件：仅 type-only（接口类型标注——编译后擦除，不成值环）
//   - 本文件→壳：仅 SubagentService 类值 import（构造依赖，设计 v4 明文
//     「bootstrap 必须 new SubagentService」；壳对本文件零 re-export，
//     防壳↔bootstrap 值环——壳侧 re-export 即成环）
//   - 聚合→本文件：仅 type-only（聚合不消费装配工厂）
//   - 本文件→聚合：无（现状零依赖）

import type { UiRequestHandler } from "../ui/dialog-queue.ts";
import type { PiRunnerPort } from "../pi/port.ts";
import type { ModelConfigService } from "../assembly/model-config-service.ts";
import type { StatusFilter } from "../persistence/subagent-store.ts";
import { SubagentService } from "../subagent-service.ts";
import type { SubagentState } from "../domain/subagent-model.ts";
import type { CloseSubagentResult, RecordSnapshot, SubagentView } from "../assembly/types.ts";
import { GLOBAL_SLOT_KEYS } from "../../shared/global-slots.ts";

/** [D4 查询范围聚合] 读模型轴（record 快照读取 + store 订阅）——Service 上的
 *  `service.queries` 消费方。变化原因：改查询派生视图 / 过滤 / 订阅语义，只动 queries 组；
 *  Service 本体保留编排核（execute/executeAndAwait/cancel）与生命周期侧。 */
export interface SubagentQueries {
  /** 按 id 查内存 running 子代理的只读快照（G3-002 修复）。不存在返回 undefined。 */
  findRecord(id: string): RecordSnapshot | undefined;
  /** [v8.5 A1/B] 全态查找：任意状态 × 任意归属的 record 快照（message 拒绝文案分流
   *  与 fork-from 源解析共用）。id 在内存与磁盘均不存在返回 undefined。 */
  lookupRecordAnyState(id: string): SubagentView | undefined;
  /** 合并内存 + 磁盘子代理（/subagents list + tool list 消费，按 mainSessionId 过滤）。
   *  [H2 W1] includeWorkflow 缺省 false = 过滤 origin==="workflow"（D1 派生视图过滤①③④）；
   *  true = 排查通道全量。 */
  collectRecords(limit: number, statusFilter?: StatusFilter, includeWorkflow?: boolean): SubagentView[];
  /** [H2 W1] 按 workflow run id 列子代理（内存 ∪ 磁盘重建 ∪ manifest 口径，不过滤
   *  origin——W2 run 视图进度 / W3 下钻消费）。 */
  collectRecordsByParentRunId(parentRunId: string, limit: number): SubagentView[];
  /** [perf] 单子代理详情懒加载（全量：eventLog/displayItems/result/turns/tokens）。 */
  getFullRecord(id: string): SubagentView | undefined;
  /** 订阅 store 变更（widget/list requestRender）。返回取消订阅。 */
  onChange(listener: () => void): () => void;
}

/** [D4 对话 action 面聚合] chat 域 message/close action 轴（M2-B3，原 Service 同节三方法）
 *  ——Service 上的 `service.chatActions` 消费方。变化原因：改对话域归属校验 / close 分流 /
   投递编排，只动 chatActions 组。 */
export interface SubagentChatActions {
  /** 按 id 查子代理并做归属校验（message/close action 的统一入口）。 */
  getRecordForAction(id: string, opts?: { allowReconnect?: boolean }): SubagentState;
  /** close action 的统一行为分流（v13.1 D1：忙时拒绝 / force abort+归档 / 立即归档）。 */
  closeSubagent(record: SubagentState, force: boolean): Promise<CloseSubagentResult>;
  /** message 统一投递入口（modeless：全子代理 → ConversationContinuation.onMessage，
   *  [H1 U6] interrupt 参数随 D2 打断统一语义退役；[subagent-message-steer] busy
   *  受理入队 + steer 送达，返回受理回执形态）。 */
  deliverChatMessage(
    record: SubagentState,
    text: string,
    clientUuid?: string,
  ): Promise<{ delivery: import("./chat-delivery-queue.ts").ChatMessageDeliveryForm; deduped: boolean }>;
}

/**
 * Service 构造参数（进程级）。
 *
 * @experimental execution 运行时侧（设计 docs/design/subagent-core-sink-design.md（已删，git 可追溯） §3.3 D6）：
 * 一个 minor 周期内允许签名微调，稳定后转常规 semver 承诺。
 */
export interface SubagentServiceInit {
  cwd: string;
  /** 配置/模型域 Service（execute 内部调其 resolveModel）。 */
  modelService: ModelConfigService;
  /** 缓存的主 session file 获取函数（fork source 解析用）。 */
  getMainSessionFile?: () => string | undefined;
  /**
   * [v13.1 D1a][AB-01] 目标未结清投递承诺计数（close 回执 `pending:N` 数据源）。宿主按
   * 自己的承诺集实现；键 = 目标会话 id（投递记录文件键空间，非 record.id）；缺席 =
   * close 回执省略 pending（未知不虚构 0）。
   */
  countUnsettledDeliveries?: (sessionId: string) => number | undefined;
  /**
   * [subagent-message-steer] chat 域投递承诺存储端口工厂（busy 目标的 subagent_message
   * 受理入队承载；键 = record.id）。实现 = 宿主以 @zhushanwen/session-delivery
   * createDiskDeliveryStore 装配（dir = <dataDir>/delivery-records，file =
   * deliveryRecordsFileName(subagentId)）。缺席 = busy 回落 v13.1 D1 忙时拒绝（npm
   * 裸消费方语义不变；taiji 宿主恒注入）。
   */
  createChatDeliveryStore?: (
    subagentId: string,
  ) => import("./chat-delivery-queue.ts").ChatDeliveryStorePort | undefined;
  /** W2: UI 请求处理回调（ask_user 扩展）。
   *  签名见 dialog-queue.ts UiRequestHandler：接收 UiRequest，返回 UiResponse。
   *  三态（与 initSession.uiRequestHandler 同语义，构造期无「不动」语境）：
   *  值 = 注入；null = 显式清空（headless 宿主设计内不注入 → 缺失态记 headless）；
   *  undefined = 宿主未接线（缺失态记 unregistered，reverse-router warn + 恢复指引）。 */
  uiRequestHandler?: UiRequestHandler | null;
  
  runnerPort?: PiRunnerPort;
}

// ── 进程单例访问器 ────────────────────────────────────
// globalThis[Symbol.for] 防 jiti 路径不同致单例分裂。详见 docs/STANDARDS.md §7.5。
const SERVICE_SLOT_KEY = Symbol.for(GLOBAL_SLOT_KEYS.service);

type ServiceSlot = { current: SubagentService | null };

function getServiceSlot(): ServiceSlot {
  let slot = Reflect.get(globalThis, SERVICE_SLOT_KEY) as ServiceSlot | undefined;
  if (!slot) {
    slot = { current: null };
    Reflect.set(globalThis, SERVICE_SLOT_KEY, slot);
  }
  return slot;
}

/** 获取进程单例。session_start 前为 null。 */
export function getSubagentService(): SubagentService | null {
  return getServiceSlot().current;
}

/** 设置进程单例（session_start 首次创建时）。 */
export function setSubagentService(service: SubagentService): void {
  getServiceSlot().current = service;
}
