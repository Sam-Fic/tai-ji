// src/execution/service/chat-delivery-queue.ts
//
// [subagent-message-steer / R10 改裁决] chat 域投递承诺队列——subagent_message 对
// busy（在途回合）目标的消息从「忙时拒绝」（v13.1 D1，onMessage throw）改为
// 「受理入队 + steer 送达」的持久承诺承载（用户裁决 2026-12-12：实装改成排队，
// 与 composer 对在跑会话输入后发送等价 = steer）。
//
// 语义四条（与消息投递域不变量同律，docs/domain-model.md「消息投递域」）：
//   1. **先承诺后受理**——enqueue 先 store.persist（耐久承诺落盘）再返回受理回执；
//      persist 抛错 = 承诺未落，消息按拒绝处理（不产生「受理了但丢了」）。
//   2. **送达判定只认会话记录**——steer 写入成功 ≠ 送达：消费事实（transcript 中
//      出现该消息的 user entry）由回合落定边沿按锚点偏移量裁 tail 裁决；未消费
//      （回合失败 / 子进程死于消费前）→ 承诺留守，下一回合边界或宿主重启重放补投。
//   3. **忙不打断**——队列消费不 abort 在途回合；steer 走引擎插播通道
//      （prompt + streamingBehavior:'steer'），由 pi 裁决 busy 注入 / idle 开回合。
//   4. **必达优先于去重**——verdict 误判「未消费」的最坏后果 = 重投一次
//     （at-least-once 显式接受）；反向（误判已消费吞消息）由锚点偏移量封堵
//     （只裁 steer 写入点之后的 transcript 增量，早于承诺的历史文本不参与裁决）。
//
// 承诺存储端口 = @zhushanwen/session-delivery DeliveryStore 的**结构镜像**（仅声明
// 本通道消费的成员子集）：core 受 D9 依赖闭包红线禁 import 该包
// （scripts/check-subagent-core-closure.mjs BANNED_EXACT）；磁盘实现由宿主
// （subagent-workflow 壳）经 createDiskDeliveryStore 装配，键 = record.id
// （可逆转义文件名，与主会话投递通道的 pi-sessionId 键族同目录共存不碰撞）。
// countUnsettledRecords / close 回执 pending:N 对本通道文件同样成立（id 键口径）。
//
// 无墙钟纪律（ADR-0190）：本模块零定时器零超时——verdict 只挂在回合落定边沿
// （事件驱动），补投只挂在消息到达 / 宿主启动重放两个边沿；无人在场时承诺持久
// 在盘，不轮询不自杀。

import { randomUUID } from "node:crypto";
import { openSync, readSync, closeSync, fstatSync } from "node:fs";

import {
  attemptedFacts,
  deferralFacts,
  factsFromDeliveryRecord,
  initialDeliveryFacts,
  projectDeliveryState,
  type DeliveryFacts,
  type DeliveryProjectionState,
} from "@zhushanwen/session-core";

import { getLogger } from "../../core/logger.ts";

const logger = getLogger("subagents");

// ============================================================
// 端口（结构镜像 @zhushanwen/session-delivery DeliveryStore 消费子集）
// ============================================================

/** 承诺记录载荷（DeliveryPayload 结构镜像：端口面全词表；本通道只写 text 分支）。 */
export type ChatDeliveryStorePayload = ChatDeliveryPayload | {
  kind: "custom";
  customType: string;
  content: string;
  display: boolean;
  details?: unknown;
}

/** 承诺记录载荷——text 分支（本通道唯一写入形态）。 */
export interface ChatDeliveryPayload {  // oe-exempt:20261212:framework:DeliveryStoreRecord.payload 结构镜像（跨包磁盘契约，非投机抽象）
  kind: "text";
  content: string;
}

/** 承诺记录（DeliveryStoreRecord 结构镜像；lane/intent 为字面量镜像——非 string 宽化，
 *  与真 store 的 DeliveryStoreRecord 双向可赋值，装配点结构互证才成立）。 */
export interface ChatDeliveryStoreRecord {  // oe-exempt:20261212:framework:session-delivery DeliveryStoreRecord 结构镜像（D9 闭包红线下的跨包磁盘契约）
  /** 承诺 id（`sa-msg-<uuid>`；幂等键的承载形态）。 */
  id: string;
  /** 定值 "queued"（内核 DeliveryLane 词表镜像：受理时目标 busy = 排队路径）。 */
  lane: "direct" | "steer" | "queued";
  /** 文本载荷（端口面 = DeliveryPayload 镜像全词表；写入恒 text 分支）。 */
  payload: ChatDeliveryStorePayload;
  /** 定值 "interrupt-at-turn-boundary"（内核 DeliveryIntent 词表镜像：本通道恒 steer 语义）。 */
  intent: "interrupt-at-turn-boundary" | "after-run";
  /** 受理时刻（epoch ms）。 */
  recordedAt: number;
  /** additive meta：clientUuid 幂等键（缺省无）。 */
  meta?: { clientUuid?: string; [key: string]: unknown };
}

/** loadAll 返回形态（内核 DiskStoreLoadAllResult 收敛后结构镜像：{records} 单字段
 *  ——okIds/corruptLines 已随内核 loadAll 形状收敛删除；具名化供测试替身消费）。 */
export interface ChatDeliveryStoreLoadAll {  // oe-exempt:20261212:framework:DiskStoreLoadAllResult 结构镜像（端口返回契约）
  readonly records: readonly ChatDeliveryStoreRecord[];
}

/**
 * 承诺存储端口（宿主注入；磁盘实现 = 壳侧 createDiskDeliveryStore，测试 = 内存
 * 替身）。persist 抛错 = 承诺未落（受理拒绝）；ack 抛错 = 终局未落（承诺留守，
 * at-least-once 重投——与内核 DeliveryAckPersistError 同律）。
 */
export interface ChatDeliveryStorePort {  // oe-exempt:20261212:framework:宿主注入端口（磁盘实现 = 壳侧 createDiskDeliveryStore，测试 = 内存替身）——DIP 端口非投机抽象
  /** 受理前写入承诺行（先于一切投递尝试——「先承诺后受理」）。 */
  persist(record: ChatDeliveryStoreRecord): void;
  /** 写终局行（delivered；判重依据，单调累积）。 */
  ack(id: string): void;
  /** 按承诺 id 查持久终局（幂等判重的持久兑底）。 */
  hasTerminal(id: string): boolean;
  /** 未终局承诺集（verdict / 补投 / 计数的数据源；只读投影）。 */
  loadUndelivered(): readonly ChatDeliveryStoreRecord[];
  /** 全量读（clientUuid 幂等扫描的数据源——含已终局项：终局承诺的同键重发同样判重）。 */
  loadAll(): ChatDeliveryStoreLoadAll;
}

/** 受理回执的送达形态词表（MessageResponse.delivery 值域）。 */
export type ChatMessageDeliveryForm = "dispatched" | "steer" | "queued";

/** 队列条目（verdict / 补投的内存投影）。 */
export interface ChatDeliveryEntry {  // oe-exempt:20261212:framework:队列内存投影形状（宿主/测试双消费面）
  readonly id: string;
  readonly text: string;
}

// ============================================================
// transcript 裁据读侧（锚点偏移量 tail 读 + user entry 文本提取）
// ============================================================

/** tail 读取的窄 fs 面（生产 = node:fs 实现；测试注入内存替身）。 */
export interface ChatDeliveryTailFs {  // oe-exempt:20261212:framework:fs 注入端口（生产/测试双实现，单测可见面在测试侧）
  /** 读 [fromOffset, EOF) 的 UTF-8 文本；文件不存在 / 读失败抛错由调用方吞（裁决保守向）。 */
  readTail(path: string, fromOffset: number): string;
  /** 文件当前字节长度；不存在返回 undefined。 */
  sizeOf(path: string): number | undefined;
}

/** 生产 fs 面（同步；steer 受理点与落定边沿都在同步段/事件回调内，无并发写窗）。 */
export const nodeTailFs: ChatDeliveryTailFs = {
  readTail(path, fromOffset) {
    const fd = openSync(path, "r");
    try {
      const size = fstatSync(fd).size;
      if (fromOffset >= size) return "";
      const length = size - fromOffset;
      const buf = Buffer.allocUnsafe(length);
      readSync(fd, buf, 0, length, fromOffset);
      return buf.toString("utf8");
    } finally {
      closeSync(fd);
    }
  },
  sizeOf(path) {
    let fd: number;
    try {
      fd = openSync(path, "r");
    } catch {
      return undefined;
    }
    try {
      return fstatSync(fd).size;
    } finally {
      closeSync(fd);
    }
  },
};

/**
 * pi session JSONL 条目的 user 消息文本提取（条目形态与 session-reconstructor /
 * runtime readTranscriptUserTexts 同源：`{type:'message', message:{role:'user',
 * content: string | blocks[]}}`；content 提取规则 = piContentText 同构——string
 * 直取 / blocks 拼接 type:'text' 块）。解析失败的行跳过（半行 / 损坏行不参与裁决）。
 */
function userTextsFromTail(tail: string): string[] {
  const texts: string[] = [];
  for (const line of tail.split("\n")) {
    if (line.trim() === "") continue;
    let entry: unknown;
    try {
      entry = JSON.parse(line);
    } catch {
      continue; // 半行 / 损坏行：不参与裁决（最坏 = 误判未消费留守重投，必达方向）
    }
    const e = entry as { type?: unknown; message?: { role?: unknown; content?: unknown } };
    if (e.type !== "message" || e.message?.role !== "user") continue;
    const content = e.message.content;
    if (typeof content === "string") {
      texts.push(content);
      continue;
    }
    if (Array.isArray(content)) {
      let text = "";
      for (const part of content) {
        const p = part as { type?: unknown; text?: unknown };
        if (p && p.type === "text" && typeof p.text === "string") text += p.text;
      }
      texts.push(text);
    }
  }
  return texts;
}

// ============================================================
// ChatDeliveryQueue
// ============================================================

/** verdict 失败/留守的留痕出口（缺省 logger warn）。 */
export interface ChatDeliveryQueueDeps {  // oe-exempt:20261212:framework:注入依赖面（fs/log 可注入——测试替身第二实现）
  readonly fs?: ChatDeliveryTailFs;
  readonly log?: (message: string, err?: unknown) => void;
}

/**
 * 一个 chat 子代理一个实例（生命周期 = Continuation 实例——跨重启冷查重建新
 * 子代理对象时随之重建，内存 steered 偏移表丢弃属安全方向：无偏移 = verdict
 * 无法裁决 = 承诺留守重投，不产生吞消息）。宿主未注入承诺存储端口
 * （SubagentServiceInit.createChatDeliveryStore 缺席，如 npm 裸消费方）时
 * Continuation 侧不建队列，busy 行为回落 v13.1 D1 忙时拒绝（见 conversation-continuation）。
 */
export class ChatDeliveryQueue {
  /** steer 已写入的承诺 id → transcript 锚点偏移量（verdict 裁据；内存态，见类注）。 */
  private readonly steeredOffsets = new Map<string, number>();
  /**
   * 投递事实内存态（唯一的四态投影状态机 = session-core facet 的 projectDeliveryState + facts 转移；
   * 与主会话 outbox 共用同一台机）。持久形状不变（记录仍无 attempted/lastError 落盘）：
   * 新实例无内存事实 = 回落到存储事实（终局集 hasTerminal）→ queued（at-least-once 重投）。
   * 终局兑现即驱逐（markDelivered）——终态事实由 store.hasTerminal 兜底，facts 不无界增长。
   */
  private readonly facts = new Map<string, DeliveryFacts>();
  private readonly fs: ChatDeliveryTailFs;
  private readonly log: (message: string, err?: unknown) => void;

  constructor(
    /** 承诺键 = record.id（磁盘文件名 = 可逆转义 + .jsonl）。 */
    private readonly subagentId: string,
    private readonly store: ChatDeliveryStorePort,
    deps: ChatDeliveryQueueDeps = {},
  ) {
    this.fs = deps.fs ?? nodeTailFs;
    this.log =
      deps.log ??
      ((message, err) => logger.warn(`[subagents] ${message} (record ${subagentId})`, err ?? ""));
  }

  /**
   * 受理入队：幂等判重（同 clientUuid 的历史承诺——含已终局——直接返回原 id 不再
   * 落新承诺）→ persist（先承诺）→ 返回承诺 id。persist 抛错原样上抛（受理拒绝，
   * 调用方把错误回给父 agent——「先承诺后受理」的拒绝分支）。
   *
   * @returns deduped=true = 命中同 clientUuid 历史承诺（回执带 deduped 标记，父
   *          agent 据此知重复发送未产生第二次投递）。
   */
  enqueue(text: string, clientUuid?: string): { id: string; deduped: boolean } {
    if (clientUuid !== undefined && clientUuid !== "") {
      const existing = this.store
        .loadAll()
        .records.find((r) => r.meta?.clientUuid === clientUuid);
      if (existing !== undefined) return { id: existing.id, deduped: true };
    }
    const id = `sa-msg-${randomUUID()}`;
    // 先承诺后受理：persist 先于回执；抛错 = 无承诺产生（调用方收到异常）。
    this.store.persist({
      id,
      lane: "queued",
      payload: { kind: "text", content: text },
      intent: "interrupt-at-turn-boundary",
      recordedAt: Date.now(),
      ...(clientUuid !== undefined && clientUuid !== "" ? { meta: { clientUuid } } : {}),
    });
    // 起点 facts（persist 成功后 present；无 attempted / 无终局 → queued）
    this.facts.set(id, { ...initialDeliveryFacts(), present: true });
    return { id, deduped: false };
  }

  /**
   * 承诺的投递投影态（唯一状态机 projectDeliveryState 输出）：
   * 内存事实优先；无内存事实（宿主重启后新实例）= 存储事实（终局集 hasTerminal）→ 非终局 queued。
   */
  stateOf(id: string): DeliveryProjectionState {
    return projectDeliveryState(this.factsOf(id));
  }

  private factsOf(id: string): DeliveryFacts {
    const mem = this.facts.get(id);
    if (mem !== undefined) return mem;
    const record = this.store.loadAll().records.find((r) => r.id === id);
    if (record === undefined) return initialDeliveryFacts();
    return factsFromDeliveryRecord(record, { terminal: this.store.hasTerminal(id) });
  }

  /** 未终局承诺（FIFO——loadUndelivered 按文件行序 = 受理序；custom 分支非本通道
   *  写入形态，防御性过滤——端口面全词表镜像的收敛点）。 */
  pendingEntries(): ChatDeliveryEntry[] {
    return this.store
      .loadUndelivered()
      .filter((r): r is ChatDeliveryStoreRecord & { payload: ChatDeliveryPayload } => r.payload.kind === "text")
      .map((r) => ({ id: r.id, text: r.payload.content }));
  }

  /** 未终局承诺数（close 回执 pending:N 的本通道分量）。 */
  pendingCount(): number {
    return this.store.loadUndelivered().length;
  }

  /** steer 写入点登记（偏移量 = transcript 当前字节数；消费增量只在其后）；attempted 置真。 */
  markSteered(id: string, steerOffset: number): void {
    this.steeredOffsets.set(id, steerOffset);
    this.facts.set(id, attemptedFacts(this.factsOf(id)));
  }

  /**
   * steer 偏移量基座（transcript 当前字节数）；undefined = 锚文件不存在（首回合
   * spawn 窗 / transcript 未落盘）→ 调用方按「无法裁决」不 steer（保守排队）。
   */
  steerOffsetBaseline(sessionFile: string): number | undefined {
    return this.fs.sizeOf(sessionFile);
  }

  /**
   * steer 落空降级（协议应答 delivered:false / 引擎错误 / 无锚不尝试后的补偿路径
   * 之外——本方法只清内存裁据标记 + 登记 deferral 事实（恒等：已登记的 attempted
   * 不回退，投影不回 queued）；承诺本身留守，下一回合边界或启动重放补投）。
   */
  demoteSteered(id: string): void {
    this.steeredOffsets.delete(id);
    this.facts.set(id, deferralFacts(this.factsOf(id)));
  }

  /** 承诺兑现（dispatch / verdict 命中后的终局）。ack 抛错留痕不抛——承诺留守，at-least-once；
   *  ack 失败不登记 delivered（保留原 facts，不伪 delivered）。 */
  markDelivered(id: string): void {
    try {
      this.store.ack(id);
      // 终态驱逐：兑现后内存 facts 释放（终局事实由存储终局集 store.hasTerminal 兜底，
      // factsOf 回退读存储仍是 delivered）——facts 只持未终局承诺的尝试/失败事实，
      // 不驱逐会随承诺总数无界增长。
      this.facts.delete(id);
    } catch (err) {
      this.log(`delivery ack persist failed — promise stays queued (at-least-once redelivery)`, err);
    }
  }

  /**
   * 回合落定边沿的 steer 消费裁决（onRunSettled / onTurnRejected 共用；宿主重启
   * 后的全新实例无 steered 表 = 本方法零操作，承诺走重放通道）。裁决只对「已
   * steer 且有锚」的承诺执行：tail（锚偏移量之后）含该文本 → 兑现；否则降级留守
   * （下一回合边界 / 启动重放补投）。无锚（record.sessionFile 缺席）→ 全部降级
   * （保守方向：宁可重投不可吞）。读失败同降级 + 留痕。
   *
   * @param sessionFile transcript 锚（pi = record.sessionFile；undefined = 无法裁决）。
   */
  settleVerdict(sessionFile: string | undefined): void {
    if (this.steeredOffsets.size === 0) return;
    for (const [id, offset] of [...this.steeredOffsets]) {
      const entry = this.pendingEntries().find((e) => e.id === id);
      if (entry === undefined) {
        // 已终局（dispatch 路径兑现 / 宿主并发 ack）——清裁据标记即可。
        this.steeredOffsets.delete(id);
        continue;
      }
      if (sessionFile === undefined) {
        this.demoteSteered(id);
        this.log(`steer verdict skipped (no transcript anchor) — promise stays queued: ${id}`);
        continue;
      }
      try {
        const consumed = userTextsFromTail(this.fs.readTail(sessionFile, offset)).some((t) =>
          t.includes(entry.text),
        );
        if (consumed) {
          this.markDelivered(id);
        } else {
          // 未消费（回合失败 / 子进程死于消费前 / pi 未注入）：承诺留守，下一回合
          // 边界或启动重放补投（at-least-once）。
          this.demoteSteered(id);
          this.log(`steer verdict: not consumed before round settle — promise stays queued: ${id}`);
        }
      } catch (err) {
        this.demoteSteered(id);
        this.log(`steer verdict read failed — promise stays queued: ${id}`, err);
      }
    }
  }
}
