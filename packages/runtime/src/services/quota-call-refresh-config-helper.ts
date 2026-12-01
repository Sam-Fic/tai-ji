/**
 * 调用计数刷新阈值配置读写 helper（quota-call-refresh 设计 §G4）。
 *
 * 职责：<configDir>/quota-call-refresh.json 的读写（独立文件，不复用 config.json，
 * 逐项照 terminal-config-helper 范式）+ 写入期阈值校验。阈值只被 renderer monitor
 * 热读（每次计数事件现读，无缓存副本），runtime 侧零计数状态、零新增帧类型。
 *
 * 读侧口径（照 terminal 范式的「不隔离不覆写」，但比 terminal 更严）：文件不存在 →
 * 缺省 + corrupted:false；JSON 损坏 / 顶层非对象 / threshold 缺字段 / 类型不符 /
 * 越界 → 一律回落缺省 + corrupted:true（提示用户文件已损坏并重置，下次 set 即修复）。
 * terminal 的字段级容错（坏字段单独回落）不适用——v1 仅 threshold 单字段，坏字段即
 * 整个配置不可用，分开处理只会多一条无收益分支。
 *
 * 抽出原因：config-service.ts 超 ESLint max-lines(500)，terminal / system-prompt 均按
 * 「域模块自持读写 + ConfigService 单行委托」拆分；本模块同款，纯函数经 configDir
 * 参数注入，可独立单测。
 */
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import {
  QUOTA_CALL_REFRESH_THRESHOLD_DEFAULT,
  QUOTA_CALL_REFRESH_THRESHOLD_MAX,
  QUOTA_CALL_REFRESH_THRESHOLD_MIN,
  type QuotaCallRefreshConfig,
} from '@taiji/shared'
import { atomicWrite } from '../utils/fs-utils.js'
import { JSON_INDENT, uniqueTmpSuffix } from './app-config-store.js'

/** quota-call-refresh.json 路径（configDir 经参数注入）。 */
function quotaCallRefreshPath(configDir: string): string {
  return join(configDir, 'quota-call-refresh.json')
}

/** 缺省阈值配置（文件缺失与损坏的共同回落值）。 */
function defaultQuotaCallRefreshConfig(): QuotaCallRefreshConfig {
  return { threshold: QUOTA_CALL_REFRESH_THRESHOLD_DEFAULT }
}

/** 阈值合法性判据（正整数 1–10000）：读侧坏值判 corrupted、写侧越界拒写的同一谓词。 */
function isValidThreshold(value: unknown): value is number {
  return typeof value === 'number'
    && Number.isInteger(value)
    && value >= QUOTA_CALL_REFRESH_THRESHOLD_MIN
    && value <= QUOTA_CALL_REFRESH_THRESHOLD_MAX
}

/**
 * 读取 quota-call-refresh.json。文件不存在返回缺省配置（corrupted:false）；
 * 其余任何不合形态（坏 JSON / 非对象 / threshold 缺失或非法）返回缺省配置（corrupted:true）。
 * 纯函数：configDir 经参数注入。
 */
export function getQuotaCallRefreshConfig(configDir: string): { config: QuotaCallRefreshConfig; corrupted: boolean } {
  const cp = quotaCallRefreshPath(configDir)
  // 不存在 = 缺省（非损坏）；存在但解析后不是常规文件（FIFO / 设备节点 / 目录）= 损坏
  // 回落——readFileSync 对 FIFO 会无限阻塞（无超时读），stat 前置只放行常规文件（F05-1）。
  // stat（非 lstat）跟随 symlink：symlink→常规文件按「目标内容」读（与 F05-5 登记的读侧
  // 语义一致），symlink→FIFO 仍被拒（D4-5）。
  if (!existsSync(cp)) {
    return { config: defaultQuotaCallRefreshConfig(), corrupted: false }
  }
  let raw: unknown
  try {
    if (!statSync(cp).isFile()) {
      return { config: defaultQuotaCallRefreshConfig(), corrupted: true }
    }
    raw = JSON.parse(readFileSync(cp, 'utf-8'))
  } catch {
    return { config: defaultQuotaCallRefreshConfig(), corrupted: true }
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { config: defaultQuotaCallRefreshConfig(), corrupted: true }
  }
  const threshold = (raw as Record<string, unknown>)['threshold']
  if (!isValidThreshold(threshold)) {
    return { config: defaultQuotaCallRefreshConfig(), corrupted: true }
  }
  return { config: { threshold }, corrupted: false }
}

/**
 * 写入 quota-call-refresh.json。校验失败（threshold 非正整数或越界）返回 ok:false + error，
 * 不写盘；成功走 atomicWrite（tmp + rename，唯一 tmp 后缀避免并发 set 撞固定 .tmp 文件）。
 * 纯函数：configDir 经参数注入。
 */
export function setQuotaCallRefreshConfig(configDir: string, config: QuotaCallRefreshConfig): { ok: boolean; error?: string } {
  if (!isValidThreshold(config.threshold)) {
    return {
      ok: false,
      error: `threshold out of range (${QUOTA_CALL_REFRESH_THRESHOLD_MIN}-${QUOTA_CALL_REFRESH_THRESHOLD_MAX} positive integer), got: ${JSON.stringify(config.threshold)} — fix the value in Settings > Usage, or edit <configDir>/quota-call-refresh.json directly`,
    }
  }
  try {
    if (!existsSync(configDir)) mkdirSync(configDir, { recursive: true })
    atomicWrite(
      quotaCallRefreshPath(configDir),
      JSON.stringify({ threshold: config.threshold }, null, JSON_INDENT),
      uniqueTmpSuffix(),
    )
  } catch (e) {
    // 只读目录 / 磁盘满 / 权限不足：atomicWrite 的 writeFileSync 裸抛会沿 RPC 变成未处理
    // 异常（F05-2）——归一为 ok:false + error，与越界拒写同一回执形态。
    return { ok: false, error: `write quota-call-refresh.json failed: ${e instanceof Error ? e.message : String(e)}` }
  }
  return { ok: true }
}
