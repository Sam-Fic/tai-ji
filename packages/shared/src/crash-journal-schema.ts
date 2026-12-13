/**
 * 崩溃条目清单事件 Schema SSOT（docs/architecture/crash-forensics-and-watchdog.md §3.3 D1）。
 *
 * 双文件 append-only JSONL（`<dataDir>/logs/crashes/main.jsonl` + `runtime.jsonl`）
 * 的事件形态在此唯一定义：main writer（写 main 自身 + renderer 事件）与 runtime
 * writer（写 runtime + pi + plugin-worker 事件）共用本类型，禁止各自复制定义
 * （实施计划 crash-forensics-and-watchdog.impl-plan.md u1b/u1c）。
 *
 * 枚举口径（设计 D1 schema JSON 块对齐 + 实装扩展）：
 * - event：25 值封闭枚举。设计文档行 23 值逐字对齐，外加实装扩展值（见事件名注释）；
 *   frame-unserializable（message-bus publish 序列化失败丢帧——与 registry-miss 同为
 *   核心链整帧丢弃，丢弃必须写入条目清单）。孤儿值删除先例：unclean-exit（v8，是 reason 值不是 event
 *   值——main 自身 crash 经 clean-exit marker 下次启动补记为 layer=main, event=crash,
 *   reason=unclean-exit，见 D1 写入点矩阵「main 自身 crash」行）；oom（2026-09-12
 *   裁决，偏差 #32②——零生产者：renderer OOM 实际形态 = reload 事件 + Electron
 *   RenderProcessGoneDetails reason='oom' 透传（open reason 集承载），runtime/watchdog
 *   保守记 crash / 只广播，见设计 D1 矩阵 oom 行裁决注记）。
 * - reason：开放式枚举（schema reason 行末「…」）——已知值登记在
 *   CRASH_JOURNAL_KNOWN_REASONS，未知值可携带（类型保持 string 不收窄联合，
 *   条目清单消费方按「值即文档」自解释），新增已知值时同步登记元组。
 * 字段全可空（设计 D1「不知道 ≠ 没打点」原则）：崩溃瞬间常拿不全上下文，任何字段
 * 缺省或显式 null 都是合法事件——打点永不因字段不全而放弃。
 *
 * 纯类型/常量模块（无 node 依赖、无 process 访问），renderer barrel 安全。
 */
import type { RendererHeapSample } from './ipc-payloads.js'

/** 事件产生层（schema layer 行，5 值）。 */
export type CrashJournalLayer = 'pi' | 'runtime' | 'renderer' | 'main' | 'plugin-worker'

/**
 * minidump 启动回填 crash 行的 layer 词表（5 值，与 CrashJournalLayer 并行的进程类型维度）：
 * layer 由 Crashpad ptype 注解派生——browser→main / renderer→renderer / gpu-process→gpu /
 * utility→utility / 其他（ppapi / crasher 等）→unknown。不并入 CrashJournalLayer：那是
 * D1 设计 layer 行的封闭五值（有逐字一致性测试钉死），minidump 行的 layer 语义是「崩溃
 * 进程类型」而非「事件产生层」，扩值会篡改设计行契约。
 */
export type MinidumpLayer = 'main' | 'renderer' | 'gpu' | 'utility' | 'unknown'

/**
 * 事件名（封闭枚举：设计 D1 schema event 行 23 值 + 实装扩展 frame-unserializable
 * / signal-forensics，共 25 值；设计行内顺序保持逐字一致，扩展值随 frame-truncated
 * 同族紧随其位）。
 */
export type CrashJournalEventName =
  | 'crash'
  | 'unresponsive'
  | 'auto-respawn'
  | 'auto-respawn-failed'
  | 'reload'
  | 'rolling-restart'
  | 'rolling-restart-deferred'
  | 'rolling-restart-forced'
  | 'shutdown'
  | 'deleted'
  | 'reclaimed'
  | 'memory-relief'
  | 'reattach-skipped'
  | 'checkpoint-corrupt'
  | 'reaped'
  | 'reap-failed'
  | 'inbound-frame-dropped'
  | 'frame-truncated'
  | 'frame-unserializable'
  | 'signal-forensics'
  | 'registry-miss'
  | 'watermark-daily'
  | 'trigger-review'
  // renderer 崩溃恢复链（window-factory showStaticErrorPage / 重试导航成功，fix-renderer-crash-recovery）
  | 'error-page-entered'
  | 'recovered'

/**
 * 归因原因。开放式枚举（schema reason 行 `…` 语义）：已知值见
 * CRASH_JOURNAL_KNOWN_REASONS；类型保持 string——写入侧可携带 schema 未列的
 * 新原因（设计 D2 评估器只数已知形态，未知值落盘留待归因，不因收窄丢行）。
 */
export type CrashJournalReason = string

/**
 * reason 已知值集合（开放枚举的登记清单，非校验闸）。
 *
 * 前段 6 值 = 设计 D1 schema reason 行逐字转录；其余 = 实装 append 调用点静态可枚举
 * 的已知值全集（impl-plan 偏差 #18 残留风险回写，按写入域分组，来源文件见行注释）。
 * 两类动态形态刻意不登记（非封闭字面量，落 open 集语义覆盖）：Electron
 * render-process-gone reason 透传（window-factory reload 行，值域由 Electron 决定）
 * 与 trigger-review 的 `condition-<id>` 参数化模板（评估器按登记清单条件 id 生成）。
 */
export const CRASH_JOURNAL_KNOWN_REASONS = [
  // 设计 D1 schema reason 行（6 值，逐字）
  'extension-stale-ctx',
  'sigterm',
  'planned',
  'unclean-exit',
  'warn-tier',
  'trunc-tier',
  // pi-respawn auto-respawn 四态 + 失败走向二值（pi-respawn.ts）
  'scheduled',
  'attempt',
  'succeeded',
  'retry-scheduled',
  'breaker-tripped',
  // runtime supervisor / window factory（main 侧监督与 renderer 守护）
  'process_exit',
  'liveness-unhealthy',
  'liveness-zombie',
  'renderer-unresponsive',
  'circuit-breaker',
  // requested-restart（runtime-supervisor.ts：runtime.restart 受理后的受控重启，
  // desktop-remote-connect M1 —— 退出码 REMOTE_RESTART_EXIT_CODE 载体）
  'requested-restart',
  // renderer 入站超界帧丢弃（renderer-log-handler.ts）
  'over-size-limit',
  // reattach-skipped 全集（startup-reattach.ts REATTACH_SKIP_REASONS + main.ts 隔离）
  'file-missing',
  'restore-failed',
  'reap-wait-timeout',
  'stale-checkpoint-after-clean-exit',
  // checkpoint-corrupt（runtime-checkpoint.ts）
  'parse-failed',
  // registry-miss（message-bus 出站检查 dropReason 封闭二值）
  'registry_miss',
  'still_oversize_after_truncate',
  // frame-unserializable（message-bus publish 序列化失败丢帧）
  'serialize-failed',
  // rolling-restart-forced / deferred（rolling-restart.ts）
  'hard-threshold',
  'defer-limit',
  'inflight',
  'absent-report',
  // renderer 错误页手动重试成功（window-factory recovered 行，fix-renderer-crash-recovery）
  'manual-retry',
  // runtime destroy 收敛链单步失败（session-entry-removal.ts，code-harden RT-4#1）
  'destroy-chain-step-failed',
  // checkpoint 持续写失败达连续阈值（runtime-checkpoint.ts，code-harden RT-4#6）
  'checkpoint-write-failed',
  // minidump 启动回填（diagnostics/minidump-backfill.ts）：二进制 dump 无 V8 OOM 崩点注解
  // 时的归因值——「这是一次 minidump 形态的崩溃，具体崩点在 dump 本体」。进程类型（ptype）
  // 不是 reason 维度：它进 minidumpSummary.ptype，layer 由其派生。
  'minidump',
] as const satisfies readonly CrashJournalReason[]

/**
 * 系统级内存压力子对象（schema memPressure 行，值单位 MB）。 */
export interface CrashJournalMemPressure {
  /** 已用 swap（MB）。 */
  swapUsedMB?: number | null
  /** 物理空闲内存（MB）。 */
  freeMB?: number | null
}

/**
 * [renderer crash] macOS 崩溃报告（.ips）指针：崩溃时刻单次查找
 * `~/Library/Logs/DiagnosticReports`（含 `Retired/`）得到的最新命中；非 darwin /
 * 未找到 / 查找失败均为 null（单次读不重试，ADR-0190 白名单外的等待类机制禁建）。
 */
export interface CrashJournalSystemReport {
  /** .ips 文件绝对路径（运行时动态推导，本字段只存运行时事实）。 */
  path: string
  /** .ips 文件头（首行 JSON）解析出的 incident 标识；解析失败 null。 */
  incident?: string | null
}

/**
 * minidump 自动归因摘要（frontend-incremental F11/Stage 3 启动回填）：main 启动时扫描
 * crash-dumps/pending 下新增 .dmp 的 Crashpad 注解（ptype / pid / v8-oom-location /
 * v8-oom-stack），回填到 crashes/main.jsonl 的 crash 行。解析失败只 warn 不阻断启动。
 *
 * 字段全可空（「不知道 ≠ 没打点」）：注解缺席 / 解析失败各自省略，仅有 file 的摘要
 * 也是合法事件——回填行存在的意义是把「这个 dump 是谁、为何崩」从人工开二进制提为
 * 条目清单可读行。
 *
 * type 别名（非 interface）：单实现纯数据形态，避免 oe-assert 单实现接口筛查。
 */
export type MinidumpSummary = {
  /** .dmp 文件名（pending 目录内文件名，不含路径——目录由 crashDumps 配置动态推导）。 */
  file: string
  /** Crashpad ptype 注解（进程类型：renderer / browser / gpu-process…，≤64 字符）；注解缺席省略。 */
  ptype?: string
  /** 崩溃进程 OS pid（Crashpad pid 注解）；缺席 / 非正整数省略。 */
  pid?: number
  /** Blink V8 OOM handler 写入的崩点描述（v8-oom-location crash key，≤512 字符）；缺席省略。 */
  v8OomLocation?: string
  /** v8-oom-stack 注解头部截断（≤240 字符，栈摘要取证，完整栈在 dump 本体）；缺席省略。 */
  v8OomStackHead?: string
  /**
   * layer 归属词表登记位（当前值域只有 'unknown'）：ptype 注解与主模块名（含 Minidump
   * 头部事实整体）都不可读、layer 归属无法判定的 dump 不入账（skippedUnresolved，不产
   * crash 行——保守归 renderer 的降级已删除，伪造归属比漏记更有害），'unknown' 只出现在
   * 回执与 warn 日志，不落 journal 行。消费方规则：journal 行 minidumpSummary.layerBasis
   * 非空（含历史行的 'fallback'）→ 该行 layer 一律不当作权威归因。ptype 在场或本应用
   * 主模块可读的入账行不携带本字段。
   */
  layerBasis?: 'unknown'
  /**
   * dump 文件指纹（size+mtimeMs，`"<size>:<mtimeMs>"` 形态，只做等值比较不解析）：仅
   * file-only 摘要行携带。file-only 行允许重试（P-02-1 半成品 dump 语义），但重试以
   * dump 文件实际变化为前提——指纹不变说明文件内容未变，解析是纯函数、重试必然产出
   * 同形行，跳过（防「注解永远缺席的合法 dump」每次启动 +1 行无上界）。
   */
  dumpFingerprint?: string
}

/**
 * 条目清单事件（schema JSON 块字段集，14 个顶层字段全部可缺省可 null）+ 登记的扩展字段。
 * JSONL 每行一个本对象；字段语义见设计 D1 schema JSON 块与写入点矩阵。
 *
 * **扩展字段开放语义（偏差 #32③ 登记清单）**：14 个 schema 字段之外，具体事件可携带
 * 下方「按事件登记的扩展字段」（全可空，与主字段同原则）——新增扩展字段必须先在
 * 本接口登记（字段 + 产生事件 + 产生文件注释），禁止写入侧绕过本接口私自扩字段；
 * 设计文档 D1 schema JSON 块只权威化 14 主字段，扩展字段以本接口为登记 SSOT。
 */
export interface CrashJournalEvent {
  /** 事件时刻（ISO 8601 UTC，如 2026-09-12T02:57:03Z）。 */
  ts?: string | null
  /**
   * 事件产生层（D1 设计 layer 行五值 = CrashJournalLayer）。唯一例外：minidump 启动
   * 回填的 crash 行 layer 由 Crashpad ptype 派生，词表 = MinidumpLayer（main / renderer
   * / gpu / utility / unknown，见 MinidumpSummary 注）——gpu/utility/unknown 三值只在
   * minidump 回填行出现，其余事件恒属 CrashJournalLayer。
   */
  layer?: CrashJournalLayer | MinidumpLayer | null
  event?: CrashJournalEventName | null
  sessionId?: string | null
  reason?: CrashJournalReason | null
  exitCode?: number | null
  /** 进程 RSS（bytes）。 */
  rss?: number | null
  /** V8 heap used（bytes）。 */
  heapUsed?: number | null
  /** 进程存活秒数。 */
  uptimeSec?: number | null
  /**
   * 滚动重启 deferred/forced 事件的当时镜像在途计数（D5 ⑤ stale-high 观测范围）：
   * 数字 = 在场且已上报的镜像合计；null = 计数未知（errs/absent-report 形态，
   * u7b 配方——0 是「在场且无在途」的已证事实，null 才是未知）。其余事件缺省。
   */
  inflight?: number | null
  /** taiji 应用版本（如 0.9.16）。 */
  appVersion?: string | null
  /** pi 版本（如 1.0.0）。 */
  piVersion?: string | null
  memPressure?: CrashJournalMemPressure | null
  /** 详情摘要内嵌（如末 10 行 stderr 摘要，≤2KB——归因不依赖会被清理的 detailPath）。 */
  detailDigest?: string | null
  /** 详情文件相对路径（如 logs/pi-crash-….log）。 */
  detailPath?: string | null

  // ── 扩展字段登记清单（开放语义：新增须在此登记，见接口头注）─────────────

  /** [reaped/reap-failed] 被收殓（成功/失败）的孤儿 pi 进程 pid（reap-orphan-pi.ts 杀链命中行）。 */
  pid?: number | null
  /** [reaped/reap-failed] 收殓时刻的 ppid（恒 1 = reparent 证据，归因复核判据；reap-orphan-pi.ts）。 */
  ppid?: number | null
  /** [reclaimed] 回收判定时的空闲时长 now - lastActivityAt（历史写入方 idle-pi-reaper 已退役；字段保留供旧 journal 解析）。 */
  idleMs?: number | null
  /** [reclaimed] 最近被查看时刻（epoch ms）；null = 从未被查看（历史写入方 idle-pi-reaper 已退役；字段保留供旧 journal 解析）。 */
  lastViewedAt?: number | null
  /** [plugin-worker-crash] 宿主池内进程标识 trusted-N / sandbox-<pluginId>（plugin-host-process.ts）。 */
  processId?: string | null
  /** [plugin-worker-crash] 致死信号名；exit code 路径为 null（plugin-host-process.ts）。 */
  signal?: string | null
  /** [plugin-worker-crash] 崩溃时挂在该进程上的插件 id 集（trusted 进程最多 10 个受影响；plugin-host-process.ts）。 */
  pluginIds?: string[] | null
  /**
   * [pi crash] 崩溃时刻机器面 taiji 家族 pi 幸存者紧凑摘要（crash-correlation.ts
   * captureMachinePiDigest，`alive=N; [pid/ppid] cmd…` 形态，≤1KB）：跨实例连坐归因的
   * 机器面视图——死亡者自身不可见（证据在 exitCode/detailDigest），幸存者的 ppid 归属
   * 可判「本实例孤儿化」与「他实例仍持有同族进程」。空串 = 未采到（ps 失败等，
   * 「不知道 ≠ 没打点」）。
   */
  machinePiDigest?: string | null
  /** [renderer crash] 崩溃 webContents 的渲染进程 OS pid（webContents.getOSProcessId()；崩溃后返 0 拒收记 null）。 */
  webContentsProcessId?: number | null
  /** [renderer crash] 渲染进程存活毫秒（main 侧 processId→firstSeenAt 表推算；未知 null）。 */
  rendererProcUptimeMs?: number | null
  /** [renderer crash] 退出码语义提示（常量表映射，提示非诊断；无匹配 null）。 */
  exitCodeHint?: string | null
  /** [renderer crash] macOS 崩溃报告（.ips）指针（单次查找；未找到 null）。 */
  systemReport?: CrashJournalSystemReport | null
  /** [renderer crash] 崩溃前最近一拍 renderer 堆采样（diagnostics:heap-sample 事件边界采样）；从未上报 null。 */
  lastHeapSample?: RendererHeapSample | null
  /**
   * [crash] minidump 自动归因摘要（启动回填 minidump-backfill.ts：扫描
   * crash-dumps/pending 新增 .dmp 的 Crashpad 注解，幂等跳过已回填文件）。字段缺席 =
   * 对应注解未采到；仅 file 的摘要（注解全部缺席）也是合法行——dump 本体仍是归因
   * 权威，摘要行把「这是谁」提为条目清单可读。
   */
  minidumpSummary?: MinidumpSummary | null
}

/** 条目清单文件角色：main writer 写 main.jsonl，runtime writer 写 runtime.jsonl（D1 双文件）。 */
export type CrashJournalFileRole = 'main' | 'runtime'

/** writer 构造选项。 */
export interface CrashJournalWriterOptions {
  /** 决定写入 crashes/main.jsonl 或 crashes/runtime.jsonl。 */
  role: CrashJournalFileRole
}

/**
 * 崩溃条目清单 writer 接口（u1b runtime / u1c main 两实现共用此签名）。
 *
 * append 为 fire-and-forget：追加一条事件（单行 JSONL）不向调用方抛错——条目清单是
 * 崩溃路径上的旁路，写失败（磁盘满等）不得放大为调用链故障（D1 防漏设计前提）。
 */
export interface CrashJournalWriter {
  append(event: CrashJournalEvent): void
}

// ─────────────────────────────────────────────────────────────────────────────
// 枚举值元组（消费方测试的全集覆盖矩阵数据源，范式同 subagent.ts SUBAGENT_STATUS_ALL）
// ─────────────────────────────────────────────────────────────────────────────

export const CRASH_JOURNAL_LAYERS = [
  'pi',
  'runtime',
  'renderer',
  'main',
  'plugin-worker',
] as const satisfies readonly CrashJournalLayer[]

export const CRASH_JOURNAL_EVENTS = [
  'crash',
  'unresponsive',
  'auto-respawn',
  'auto-respawn-failed',
  'reload',
  'rolling-restart',
  'rolling-restart-deferred',
  'rolling-restart-forced',
  'shutdown',
  'deleted',
  'reclaimed',
  'memory-relief',
  'reattach-skipped',
  'checkpoint-corrupt',
  'reaped',
  'reap-failed',
  'inbound-frame-dropped',
  'frame-truncated',
  'frame-unserializable',
  'signal-forensics',
  'registry-miss',
  'watermark-daily',
  'trigger-review',
  'error-page-entered',
  'recovered',
] as const satisfies readonly CrashJournalEventName[]

/**
 * 反向完备编译锁（范式同 subagent.ts）：联合扩值漏改元组时退化为错误信息元组，
 * 下方赋值 tsc 红（正向「元组含非联合值」由上方 satisfies 拦截）。
 */
type _LayerCoversAll = [CrashJournalLayer] extends [(typeof CRASH_JOURNAL_LAYERS)[number]]
  ? true
  : ['CrashJournalLayer 扩值须同步 CRASH_JOURNAL_LAYERS 元组']
type _EventCoversAll = [CrashJournalEventName] extends [(typeof CRASH_JOURNAL_EVENTS)[number]]
  ? true
  : ['CrashJournalEventName 扩值须同步 CRASH_JOURNAL_EVENTS 元组']

/** 编译锁消费点（导出以通过 noUnusedLocals；值恒 true 无运行期语义，类型承重）。 */
export const CRASH_JOURNAL_ENUM_COVERAGE_LOCK: [_LayerCoversAll, _EventCoversAll] = [true, true]

export const MINIDUMP_LAYERS = [
  'main',
  'renderer',
  'gpu',
  'utility',
  'unknown',
] as const satisfies readonly MinidumpLayer[]

type _MinidumpLayerCoversAll = [MinidumpLayer] extends [(typeof MINIDUMP_LAYERS)[number]]
  ? true
  : ['MinidumpLayer 扩值须同步 MINIDUMP_LAYERS 元组']

/** MinidumpLayer 编译锁消费点（独立于设计行锁：值域不同源，不并入 CRASH_JOURNAL_ENUM_COVERAGE_LOCK）。 */
export const MINIDUMP_LAYER_ENUM_COVERAGE_LOCK: _MinidumpLayerCoversAll = true
