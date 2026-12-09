/**
 * 守望运行参数缺省值单源（api.md「配置」节缺省表；建议新增的常量模块——每次启动
 * 守望时取值写进入参帧，无热更新。真机探针经入参帧或环境变量注入运行参数；轮询
 * 间隔有 1000 毫秒地板（card-06-2 / rr-3），单条 case 经帧的显式截止与 resetBuffer
 * 控制时长，间隔亚秒注入已不生效）。
 */

/**
 * 探针/测试注入位（B16 工厂 options 同性质）：env 覆盖入参帧参数，生产未设置 = 缺省值。
 * 只收正数；非正数/非数值静默回缺省（注入值不可信，不产 0 间隔轮询）。
 */
function envPositiveNumber(name: string): number | undefined {
  const raw = process.env[name]
  if (raw === undefined || raw === '') return undefined
  const n = Number(raw)
  return Number.isFinite(n) && n > 0 ? n : undefined
}

/**
 * 轮询间隔地板 ms（1000 毫秒的单源，rr-17 三份常量并一：protocol.FRAME_POLL_INTERVAL_MIN_MS
 * 与 env 注入钳制都引本值）。env 注入值低于地板时抬到地板：1 / 0.0001 间隔的忙轮询
 * 风暴（实证 1586 次/2.2s）不再经 env 通道复现。
 */
export const POLL_INTERVAL_FLOOR_MS = 1000

/** poll interval 专用 env 解析：envPositiveNumber 之上加地板钳制——「不产 0 间隔轮询」
 * 的语义由地板兑现（亚秒值有效但执行间隔不低于 1s，与 CLI 帧值钳制同口径）。 */
function envPollIntervalMs(name: string): number | undefined {
  const n = envPositiveNumber(name)
  return n !== undefined ? Math.max(POLL_INTERVAL_FLOOR_MS, n) : undefined
}

/** 两次额度查询的最小间隔缺省（15 分钟）。 */
const DEFAULT_POLL_INTERVAL_MS = 900_000
/** 预计重置时刻之后的等待缓冲缺省（60 秒）。 */
const DEFAULT_RESET_BUFFER_MS = 60_000
/** 连续查询失败放弃阈值缺省（约一个间隔周期的 4 倍，zcode 技能同值）。 */
const DEFAULT_MAX_CONSECUTIVE_FAILURES = 4
/** 单次额度请求的网络超时缺省。 */
const DEFAULT_REQUEST_TIMEOUT_MS = 8_000
/** 显式截止时刻相对当前的最小提前量缺省（20 秒）。 */
const DEFAULT_MIN_LEAD_MS = 20_000

/** 两次额度查询的最小间隔（缺省见 DEFAULT_POLL_INTERVAL_MS；env 注入经 ≥1000ms 地板
 * 钳制——card-06-2）。 */
export const QUOTA_WATCH_POLL_INTERVAL_MS = envPollIntervalMs('TAIJI_QUOTA_WATCH_POLL_INTERVAL_MS') ?? DEFAULT_POLL_INTERVAL_MS
/** 预计重置时刻之后再等多久（缺省截止 = 首查重置时刻 + 缓冲，G2；探针同注入）。 */
export const QUOTA_WATCH_RESET_BUFFER_MS = envPositiveNumber('TAIJI_QUOTA_WATCH_RESET_BUFFER_MS') ?? DEFAULT_RESET_BUFFER_MS
/** 连续查询失败达到该次数即放弃（zcode 技能同值）。 */
export const QUOTA_WATCH_MAX_CONSECUTIVE_FAILURES = envPositiveNumber('TAIJI_QUOTA_WATCH_MAX_CONSECUTIVE_FAILURES') ?? DEFAULT_MAX_CONSECUTIVE_FAILURES
/** 单次额度请求的网络超时（ADR-0190 白名单第一项：远程网络调用超时）。 */
export const QUOTA_WATCH_REQUEST_TIMEOUT_MS = envPositiveNumber('TAIJI_QUOTA_WATCH_REQUEST_TIMEOUT_MS') ?? DEFAULT_REQUEST_TIMEOUT_MS
/** 显式截止时刻相对当前的最小提前量（探针经 TAIJI_QUOTA_WATCH_MIN_LEAD_MS 放宽到
 * 秒级——acceptance 公共约定「真机探针经入参帧或环境变量注入运行参数，轮询间隔有
 * 1000 毫秒地板，间隔亚秒注入已不生效；单条 case 经显式截止与 resetBuffer 控制
 * 时长」，+5s 截止须能过闸）。 */
export const QUOTA_WATCH_MIN_LEAD_MS = envPositiveNumber('TAIJI_QUOTA_WATCH_MIN_LEAD_MS') ?? DEFAULT_MIN_LEAD_MS

/** 幂等键前缀（`quota-watch:<sessionId>:<startedAtMs>`；startedAtMs 防 pid 复用把
 * 下一次守望的消息判成重复吞掉——scheduler backend 同族教训）。 */
export const QUOTA_WATCH_KEY_PREFIX = 'quota-watch'

/** 守望 CLI 产物文件名（staged 包根；bundle-extensions.mjs 预构建产物）。 */
export const QUOTA_WATCH_CLI_FILENAME = 'quota-watch-cli.js'

/**
 * watch.log 追加打开前的尺寸上限（字节；超限轮转 `.old`，单文件保留最近一份历史）。
 * 磁盘纪律非帧运行参数——无 env 注入位（开放给探针调只会制造与生产不同的日志形态）。
 * 上限登记值见 docs/extensions/extension-conventions.md「运行环境」守望 CLI spawn 条目；
 * 实施点 = watch-store.openWatchLog（branch-review dmg-r1-7：追加打开零上限，跨多次
 * arm 持续增长无界——until 最长 366 天、轮询地板 1s）。
 */
const WATCH_LOG_MAX_MIB = 2
const BYTES_PER_KB = 1024
const BYTES_PER_MIB = BYTES_PER_KB * BYTES_PER_KB
export const WATCH_LOG_MAX_BYTES = WATCH_LOG_MAX_MIB * BYTES_PER_MIB
