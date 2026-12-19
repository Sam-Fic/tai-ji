// src/raw-mirror.ts
//
// [M3 relay-spawn-transport §3.4.4 D6] 引擎侧 fd3 raw stdout 镜像写入器。
//
// runtime 在 spawn 引擎进程时多开一根 pipe（stdio[3]）并以 env
// `TAIJI_ENGINE_RAW_MIRROR=1` 宣告（runtime 侧注入点 =
// infra/subagent-control/engine-launch-env.ts；deny 矩阵只剥 task pi，引擎自身合法
// 读取）。本模块把本次 run 的 pi 子进程 stdout **原始字节**按行转成
// `{v:1, subagentId, seq, b64}` NDJSON 帧写入 fd3——runtime 侧镜像读取器
// （infra/subagent-control/mirror.ts）据此重建实时 subagent 流（tee）与磁盘镜像。
//
// 关键契约（设计 D6 / §3.4.4）：
//   - 写入点必须与既有 stdout 解析同一数据源：tap 在 `child.stdout.on('data')` 的
//     **原始 Buffer** 处（spawn-run-pump 在挂 `pumpNdjsonLines` 的 setEncoding 之前
//     接线），顺序与主解析链一致（tap 先注册，先收同一 chunk）；
//   - 行切分在字节层完成（跨 chunk 的 UTF-8 多字节字符留在缓冲里等到完整行再
//     b64——`chunk.toString('utf8')` 逐 chunk 解码会把多字节字符劈坏）；
//   - `seq` **per subagentId** 单调递增（跨 run 不重置），**丢弃也递增**（丢弃由 runtime
//     侧 seq 空洞检测 + degraded 显式标注）。引擎进程可服务多个 run；workflow 成员复用
//     会让同一 subagentId 在后续 run 再次派发——计数归进程级 per-record 注册表持有，
//     writer（per run）只取初始值并递增，因此「同一 record 的 seq 只增不回落」在跨 run
//     面同样成立（读取侧 RecordMirror 生命周期 = 通道/引擎进程，两侧口径一致）；
//   - 写策略 = 非阻塞 best-effort：fd3 不存在/写失败/队列 >1MB → 丢弃并计数，warn
//     一次；不阻塞 pi stdout 消费、不影响 run（live 流是派生视图，权威数据仍是 pi
//     session 文件 + journal）。

import * as fs from "node:fs";
import type { Writable } from "node:stream";

import { getLogger } from "@zhushanwen/subagent-engine-sdk";

const logger = getLogger("raw-mirror");

/**
 * fd3 镜像宣告 env 键：runtime 在 `buildEngineLaunchEnv` 以 L0 显式注入 `'1'`。
 * 与 runtime 侧 engine-launch-env.ts 的同名字面量是跨进程契约（改名须两处同批）；
 * 本包不 import runtime，故在引擎侧保留本常量（引擎是唯一合法读取方）。
 */
export const RAW_MIRROR_ENV_VAR = "TAIJI_ENGINE_RAW_MIRROR";

/** fd3 镜像通道的文件描述符号（stdio[3]，设计 D6）。 */
export const RAW_MIRROR_FD = 3;

/** 字节/KiB 换算常量（no-magic-numbers 口径：单字面量 const 声明不入表达式）。 */
const BYTES_PER_KIB = 1024;

/** 换行字节（行切分判据）。 */
const NEWLINE_BYTE = 0x0a;

/** 写队列上限（设计 §3.4.4：队列 >1MB 丢弃并计数）。 */
export const RAW_MIRROR_MAX_QUEUE_BYTES = BYTES_PER_KIB * BYTES_PER_KIB;

/** 单帧 wire 形状（设计 §3.4.4；与 runtime 侧 RawMirrorWireFrame 对偶）。 */
export type RawMirrorFrame = {
  v: 1;
  subagentId: string;
  seq: number;
  /** 一个完整 stdout 行的原始字节（不含行尾 \n；runtime 侧按行重建时补回）。 */
  b64: string;
  /**
   * [quota-call-refresh §G2/G3] 组帧时该 record 的生效模型 canonical 词形
   * "provider/id"（additive 可选）：孙进程自报生效模型，runtime 侧透传给 renderer
   * 做引擎路径调用计数归因（禁归因到主 agent 当前模型——裁决③）。
   *
   * stamp 缺席（未播种 / 非 pi 引擎路径）→ 帧不带本字段（旧形态帧，消费方按「无自归因
   * 数据」跳过计数）。值恒来自进程内 per-record stamp 注册表（见
   * {@link setRecordModel}），不在本模块做形状校验（runtime 解析侧容错）。
   */
  m?: string;
};

/**
 * per-record seq 计数器（引擎进程级共享；writer 取初始值后原地递增）。
 * 不作 run 结束重置：同 subagentId 的第二轮 run 必须接续上一轮的序号，否则读取侧
 * 会把 seq 回落判为空洞并永久停发 live 流。
 */
export type RawMirrorSeqCounter = { value: number };

/** per-subagentId 计数器注册表（进程级共享；同一 subagentId 恒返回同一计数器实例）。 */
export type RawMirrorSeqRegistry = {
  counterFor(subagentId: string): RawMirrorSeqCounter;
};

/**
 * 创建 per-record 计数器注册表。条目随引擎进程生命周期保留（每个被镜像过的
 * subagentId 一条，值是小整数）——不按 run 清理，正是跨 run 单调契约的载体。
 */
export function createRawMirrorSeqRegistry(): RawMirrorSeqRegistry {
  const counters = new Map<string, RawMirrorSeqCounter>();
  return {
    counterFor(subagentId: string): RawMirrorSeqCounter {
      let counter = counters.get(subagentId);
      if (counter === undefined) {
        counter = { value: 0 };
        counters.set(subagentId, counter);
      }
      return counter;
    },
  };
}

// ── per-record 生效模型 stamp（quota-call-refresh §G2/G3）────────────────────

/**
 * per-record 生效模型 stamp（引擎进程级共享；writer 组帧时读当前值写入帧 `m`）。
 *
 * 值 = canonical "provider/id" 词形（pi 路由 spawn 恒带 `--model`，故播种值恒存在）；
 * undefined = 未播种（孙进程生效模型未知）→ 帧不带 `m`，renderer 跳过该帧计数
 * （少计方向安全）。
 */
export type RawMirrorModelStamp = { ref: string | undefined };

/** per-subagentId stamp 注册表（进程级共享；同一 subagentId 恒返回同一 stamp 实例）。 */
export type RawMirrorModelRegistry = {
  stampFor(subagentId: string): RawMirrorModelStamp;
};

/**
 * 创建 per-record stamp 注册表。与 {@link createRawMirrorSeqRegistry} 同款进程级
 * per-record 模式：条目不随 run 清理（run 结束不重置——record 复用时接续上一轮的
 * 生效模型，热切后的值不得因 run 边界回退），writer 只读当前值。
 */
export function createRawMirrorModelRegistry(): RawMirrorModelRegistry {
  const stamps = new Map<string, RawMirrorModelStamp>();
  return {
    stampFor(subagentId: string): RawMirrorModelStamp {
      let stamp = stamps.get(subagentId);
      if (stamp === undefined) {
        stamp = { ref: undefined };
        stamps.set(subagentId, stamp);
      }
      return stamp;
    },
  };
}

/**
 * 写 per-record 生效模型 stamp（生产入口：spawn 播种 / get_state 握手 / setModel 回读
 * 三处调用）。进程级注册表单例——subagentId 跨 run 复用同一 stamp。
 */
export function setRecordModel(subagentId: string, ref: string): void {
  fd3ModelRegistry.stampFor(subagentId).ref = ref;
}

/** 读 per-record 生效模型 stamp（undefined = 未播种）。 */
export function getRecordModel(subagentId: string): string | undefined {
  return fd3ModelRegistry.stampFor(subagentId).ref;
}

/** 写入统计（dispose 后只读快照）。 */
export type RawMirrorStats = {
  /** 已写入 sink 的帧数（seq 不在此计数——丢弃帧不落 sink 但同样消耗 seq）。 */
  written: number;
  /** 丢弃帧数（fd 不可用/写失败/队列超限）。 */
  dropped: number;
};

/**
 * 写入通道端口（生产 = fd3 WriteStream；测试注入可控背压/失败桩）。
 * `write` 返回 false = 背压（帧已进写缓冲，计入队列直到 drain）。
 */
export type RawMirrorSink = {
  write(frame: string): boolean;
  /** 背压排空回调注册（缺省不注册 = 队列只增不减，达上限即丢弃）。 */
  onDrain?: (handler: () => void) => void;
  /** onDrain 反注册（writer.dispose 必达——共享 sink 的 per-run 回调不得跨 run 滞留）。 */
  offDrain?: (handler: () => void) => void;
  /** 写错误回调注册（一次性；失败后全部帧走丢弃计数）。 */
  onError?: (handler: (err: unknown) => void) => void;
  /** onError 反注册（writer.dispose 必达，理由同 {@link offDrain}）。 */
  offError?: (handler: (err: unknown) => void) => void;
};

/** fd3 raw mirror 写入器（per run；seq 归属 subagentId，跨 run 接续）。 */
export type RawMirrorWriter = {
  /** 喂入 stdout 原始字节 chunk（与主解析链同一数据源；内部行切分）。 */
  tap(chunk: Buffer): void;
  /**
   * run 结束释放（幂等；不 close fd——fd3 属引擎进程，跨 run 复用）。
   * 有丢弃帧时记一条有界 warn（written/dropped/lastSeq）——这是 stats 唯一的生产观测面。
   */
  dispose(): void;
  /** 统计快照（dispose 后只读）。 */
  readonly stats: RawMirrorStats;
};

export function isRawMirrorActive(env: NodeJS.ProcessEnv): boolean {
  return env[RAW_MIRROR_ENV_VAR] === "1";
}

function defaultWarn(message: string): void {
  logger.warn(message);
}

function describeError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export type RawMirrorWriterOptions = {
  subagentId: string;
  sink: RawMirrorSink;
  /** 队列字节上限（测试注入小值；缺省 {@link RAW_MIRROR_MAX_QUEUE_BYTES}）。 */
  maxQueueBytes?: number;
  /** 告警出口（缺省 SDK logger.warn；测试注入捕获）。 */
  warn?: (message: string) => void;
  /**
   * per-record seq 计数器（引擎进程级共享；缺省新建从 0 起的独立计数器——单测/一次性
   * 写入器形态）。生产工厂按 subagentId 从 {@link RawMirrorSeqRegistry} 取同一实例。
   */
  seqCounter?: RawMirrorSeqCounter;
  /**
   * [quota-call-refresh §G2/G3] 生效模型 stamp 读取 thunk（每帧组帧时调用一次）：
   * 返回值写入帧 `m`（undefined = 帧不带该字段）。生产工厂注入
   * `() => getRecordModel(subagentId)`；单测注入可控桩。
   */
  getModel?: () => string | undefined;
};

/**
 * 创建 per-run 写入器（`seq` 来自 per-record 计数器，不随 run 重置）。行切分缓冲用
 * Buffer 列表（防超长行跨 chunk 累积的 O(n²) 拷贝）；仅完整行（\n 界）才产出帧——
 * 残留尾部随 run 结束丢弃（NDJSON 语义，与 pumpNdjsonLines 一致）。
 */
export function createRawMirrorWriter(opts: RawMirrorWriterOptions): RawMirrorWriter {
  const maxQueueBytes = opts.maxQueueBytes ?? RAW_MIRROR_MAX_QUEUE_BYTES;
  const warn = opts.warn ?? defaultWarn;
  const pending: Buffer[] = [];
  // seq 归属 subagentId 而非 run：共享计数器跨 run 接续（见 {@link RawMirrorSeqCounter}）。
  const seqCounter = opts.seqCounter ?? { value: 0 };
  let queuedBytes = 0;
  let failed = false;
  let disposed = false;
  let warnedFailure = false;
  let warnedQueue = false;
  /** 最后一个被 emit 的帧 seq（含丢弃帧）——dispose 丢弃摘要的可观测字段。 */
  let lastSeq: number | undefined;
  const stats: RawMirrorStats = { written: 0, dropped: 0 };

  const fail = (reason: string, detail?: unknown): void => {
    failed = true;
    if (warnedFailure) return;
    warnedFailure = true;
    warn(
      `[raw-mirror] mirror disabled (${reason}) subagentId=${opts.subagentId}; ` +
        `frames from this point are dropped (if a later frame arrives, the live subagent stream ` +
        `will be marked degraded there; a tail drop is silent), reload is unaffected` +
        (detail !== undefined ? `: ${describeError(detail)}` : ""),
    );
  };

  // [C-U4] 回调句柄持名，dispose 时按名反注册：共享 sink 是进程级单例，per-run 回调
  // 若只注册不注销，长驻引擎的 drain 监听器与 errorHandlers 会随 run 数无界增长
  // （第 11 个 run 起触发 Node MaxListenersExceededWarning）。
  const onDrain = (): void => {
    queuedBytes = 0;
  };
  const onError = (err: unknown): void => {
    fail("fd3 write error", err);
  };
  opts.sink.onDrain?.(onDrain);
  opts.sink.onError?.(onError);

  // 待拼缓冲中找到第一个 \n 的绝对偏移（-1 = 尚无完整行）。
  const findNewline = (): number => {
    let offset = 0;
    for (const chunk of pending) {
      const nl = chunk.indexOf(NEWLINE_BYTE);
      if (nl !== -1) return offset + nl;
      offset += chunk.length;
    }
    return -1;
  };

  // 从待拼缓冲头部取出 count 字节（调用方保证 count <= 待拼长度）。
  const take = (count: number): Buffer => {
    const head = pending[0];
    if (head === undefined) return Buffer.alloc(0);
    if (head.length >= count) {
      const line = head.subarray(0, count);
      if (head.length === count) pending.shift();
      else pending[0] = head.subarray(count);
      return line;
    }
    const out = Buffer.allocUnsafe(count);
    let filled = 0;
    while (filled < count) {
      const next = pending[0];
      if (next === undefined) break;
      const takeLen = Math.min(next.length, count - filled);
      next.copy(out, filled, 0, takeLen);
      if (takeLen === next.length) pending.shift();
      else pending[0] = next.subarray(takeLen);
      filled += takeLen;
    }
    return out;
  };

  const emitLine = (line: Buffer): void => {
    // seq 先递增——丢弃也递增（设计 D6；runtime 侧靠 seq 空洞检测丢弃）。
    // 计数器 per subagentId 进程级共享：跨 run 接续，不在此处重置。
    // [quota-call-refresh] 生效模型 stamp 每帧现读（热切后下一帧即带新值；缺席则帧不带 m）。
    const model = opts.getModel?.();
    const frame: RawMirrorFrame = {
      v: 1,
      subagentId: opts.subagentId,
      seq: seqCounter.value++,
      b64: line.toString("base64"),
      ...(model !== undefined ? { m: model } : {}),
    };
    lastSeq = frame.seq;
    const wire = `${JSON.stringify(frame)}\n`;
    if (disposed || failed) {
      stats.dropped += 1;
      return;
    }
    const frameBytes = Buffer.byteLength(wire, "utf8");
    if (queuedBytes + frameBytes > maxQueueBytes) {
      stats.dropped += 1;
      if (!warnedQueue) {
        warnedQueue = true;
        warn(
          `[raw-mirror] write queue exceeded ${maxQueueBytes} bytes, dropping frames subagentId=${opts.subagentId}; ` +
            `if a later frame arrives, the runtime will mark this record's live stream degraded ` +
            `(a tail drop with no later frame stays silent until dispose)`,
        );
      }
      return;
    }
    try {
      const ok = opts.sink.write(wire);
      stats.written += 1;
      if (!ok) queuedBytes += frameBytes;
    } catch (err) {
      stats.dropped += 1;
      fail("fd3 write threw", err);
    }
  };

  return {
    tap(chunk: Buffer): void {
      if (disposed || chunk.length === 0) return;
      pending.push(chunk);
      for (;;) {
        const nl = findNewline();
        if (nl === -1) break;
        const line = take(nl);
        take(1); // 丢弃行界 \n（take(nl) 只取行内容，不推进分隔符）
        emitLine(line);
      }
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      pending.length = 0;
      // 本 run 的计数归零 + 从共享 sink 摘除回调（幂等；fd3 属引擎进程不 close）。
      queuedBytes = 0;
      opts.sink.offDrain?.(onDrain);
      opts.sink.offError?.(onError);
      // [m-pi-3] 丢弃计数此前只活在 writer.stats（finally 直接 dispose 即丢），
      // 生产路径零观测面：§3.7 的「丢弃率 > 1%」重审触发无从判读，且尾丢（丢弃后
      // 再无完整帧）不会让 reader 看到 seq 空洞 → live 流静默停止。dispose 时记一条
      // 有界 warn（每 run 至多一条，幂等门已在上方）：subagentId/written/dropped/lastSeq。
      if (stats.dropped > 0) {
        warn(
          `[raw-mirror] run ended with dropped frames subagentId=${opts.subagentId} ` +
            `written=${stats.written} dropped=${stats.dropped} lastSeq=${lastSeq ?? "-"}; ` +
            `live stream is incomplete (reader only marks degraded when a later frame exposes the seq gap)`,
        );
      }
    },
    get stats(): RawMirrorStats {
      return { ...stats };
    },
  };
}

/**
 * 共享 sink 的测试可观测面：per-run 回调注册表大小（dispose 后必须归零）。
 * 流级监听器恒为 2（drain/error 各一，进程级单例），不随 run 数增长。
 */
export type SharedFd3Sink = RawMirrorSink & {
  readonly handlerCounts: { drain: number; error: number };
};

/**
 * 构造进程级共享 fd3 sink（单 WriteStream = 跨 run 写序串行化；导出供测试注入
 * Writable 桩——生产路径的 fd3 句柄不可在测试进程里真实创建）。
 *
 * 一个引擎进程可并发服务多个 run（server 的 activeRuns 为 Map），各 run 各自 tap
 * 自己的 pi 子进程 stdout。若每个 per-run 写入器各持一个 fd3 WriteStream，大帧
 * （>PIPE_BUF）在管道上的 `write(2)` 会跨流字节交错、劈坏帧界；共享单流后所有帧经
 * 同一 Writable 队列按序整体写入，交错只发生在帧边界（帧自带 subagentId/seq，读取侧按
 * record 归属）。fd3 属引擎进程、跨 run 复用——autoClose:false、从不由本流 close，
 * 进程退出统一回收。
 *
 * [C-U4] per-run 回调收进注册表，流上只挂**一个** drain 与一个 error 监听器：
 * 长驻引擎服务任意数量 run（含并发）都不会触发 MaxListeners 警告；writer.dispose
 * 经 offDrain/offError 摘除自身条目，注册表大小 = 活跃 run 数。
 */
export function createSharedFd3Sink(
  stream: Writable,
  opts: { onPersistentError?: (err: unknown) => void } = {},
): SharedFd3Sink {
  const drainHandlers = new Set<() => void>();
  const errorHandlers = new Set<(err: unknown) => void>();
  stream.on("drain", () => {
    // 快照迭代：handler 内部不会改注册表（只清自己的队列），防未来实现边迭代边删。
    for (const handler of [...drainHandlers]) handler();
  });
  stream.on("error", (err: unknown) => {
    // persistent 错误（EBADF 等）：后续 run 直接跳过镜像（单次告警由各 writer 的
    // fail 防重逻辑承担）。
    opts.onPersistentError?.(err);
    for (const handler of [...errorHandlers]) handler(err);
  });
  return {
    write: (frame) => stream.write(frame),
    onDrain: (handler) => {
      drainHandlers.add(handler);
    },
    offDrain: (handler) => {
      drainHandlers.delete(handler);
    },
    onError: (handler) => {
      errorHandlers.add(handler);
    },
    offError: (handler) => {
      errorHandlers.delete(handler);
    },
    get handlerCounts() {
      return { drain: drainHandlers.size, error: errorHandlers.size };
    },
  };
}

/** 进程级 per-record seq 注册表（长驻引擎跨 run 服务同一 record 时序号连续）。 */
const fd3SeqRegistry = createRawMirrorSeqRegistry();

/**
 * 进程级 per-record 生效模型 stamp 注册表（quota-call-refresh §G2/G3）。
 *
 * 播种三处（均写 {@link setRecordModel}，取先生效者）：① spawn 启动 = `params.model`
 * （pi 路由恒有值，canonical provider/id）；② get_state 握手结果 `.then`；③ identity
 * 同步监听路径（任一 get_state 应答都先过 extractGetStateFields，不依赖 sessionFile
 * 在手）。热切更新 = setModel 的 switched 结局回写（control-responses）。
 *
 * 与 seq 注册表同款：条目不随 run 清理（record 复用时接续；run 结束不重置）。
 */
const fd3ModelRegistry = createRawMirrorModelRegistry();

let sharedFd3Sink: SharedFd3Sink | null = null;
/** persistent error 后新 run 不再重建 sink（fd3 已坏，避免每个 run 重复尝试与告警）。 */
let fd3Unavailable = false;
/** fd3 不可用的进程级一次性告警（首 run 响亮 warn，后续 run 仅 debug 留痕）。 */
let fd3UnavailableWarned = false;

/** 不可用告警一次化：后续 run 只 debug（设计 §3.4.4「warn 一次」）。 */
function warnFd3UnavailableOnce(warn: (message: string) => void, message: string): void {
  if (fd3UnavailableWarned) {
    logger.debug(message);
    return;
  }
  fd3UnavailableWarned = true;
  warn(message);
}

function getSharedFd3Sink(warn: (message: string) => void): RawMirrorSink | null {
  if (sharedFd3Sink !== null) return sharedFd3Sink;
  let stream: fs.WriteStream;
  try {
    // path 被忽略（fd 已给）。
    stream = fs.createWriteStream("", { fd: RAW_MIRROR_FD, autoClose: false });
  } catch (err) {
    fd3Unavailable = true;
    warnFd3UnavailableOnce(
      warn,
      `[raw-mirror] fd${RAW_MIRROR_FD} unavailable, mirror channel disabled: ${describeError(err)}`,
    );
    return null;
  }
  sharedFd3Sink = createSharedFd3Sink(stream, {
    onPersistentError: () => {
      fd3Unavailable = true;
    },
  });
  return sharedFd3Sink;
}

/**
 * 生产工厂：env 宣告时创建 fd3 写入器，否则返回 undefined（不引入任何 fd3 触点）。
 * fd 3 不存在（EBADF）/写失败都是异步错误事件，经 sink.onError 转入「丢弃 + warn
 * 一次」；创建期同步抛错（防御）同判。
 */
export function createFd3RawMirrorWriter(opts: {
  subagentId: string;
  env: NodeJS.ProcessEnv;
  warn?: (message: string) => void;
}): RawMirrorWriter | undefined {
  if (!isRawMirrorActive(opts.env)) return undefined;
  const warn = opts.warn ?? defaultWarn;
  if (fd3Unavailable) {
    // [C-U4] 每 run 重复响亮告警与设计「warn 一次」相悖：只首个 run warn，其余 debug。
    warnFd3UnavailableOnce(
      warn,
      `[raw-mirror] fd${RAW_MIRROR_FD} is unavailable, mirror channel disabled for subagentId=${opts.subagentId}`,
    );
    return undefined;
  }
  const sink = getSharedFd3Sink(warn);
  if (sink === null) return undefined;
  return createRawMirrorWriter({
    subagentId: opts.subagentId,
    warn,
    sink,
    seqCounter: fd3SeqRegistry.counterFor(opts.subagentId),
    // [quota-call-refresh] 帧 `m` 读进程级 per-record stamp（每帧现读，热切即时生效）。
    getModel: () => getRecordModel(opts.subagentId),
  });
}
