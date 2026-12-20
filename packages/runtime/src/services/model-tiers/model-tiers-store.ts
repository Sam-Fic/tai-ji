// src/services/model-tiers/model-tiers-store.ts
//
// 派发模型档位写服务（E9，design model-tiers）：runtime 是两份档位文件的唯一写方
// （B20 静态扫描锚——扩展侧与 subagent-core 只读不写）。读回经 subagent-core 主入口
// barrel 导出的读侧单源 readEffectiveModelTiers（E8），三态语义与 pi 侧注入/派发解析
// 不漂移；写路径 = validateModelTiers（extension-protocol 契约，B7 语义单源）→
// withFileLockSync + mkdirSync + atomicWrite（tmp+rename，2 空格缩进 + 尾换行——ext-config
// 落盘链同款序列化格式；remote-retry-rules 落盘链不 mkdir，勿照抄，fact-check C3）。
//
// 两份文件：全局默认 `<agentDir>/config/model-tiers.json`（getPiAgentDir() 基座，C2——
// 与 providers.json 同目录的 taiji 扩展域配置惯例）；会话覆盖
// `<dataDir>/ext-sessions/<sessionId>/model-tiers.json`（shared paths env 包装，删会话
// 随 ext-sessions 整树回收自动覆盖，C23）。
//
// thinkingLevel 枚举由调用方传入（D2 裁决 1：extension-protocol 零依赖不持枚举）——
// runtime 侧传 shared PI_THINKING_LEVELS（C7 实装词表，值域与 subagent-core THINKING_ORDER
// 同源同值）。

import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { dirname } from 'node:path'

import {
  getModelTiersConfigPath,
  validateModelTiers,
  type ModelTierTableRead,
} from '@zhushanwen/extension-protocol/model-tiers'
import { readEffectiveModelTiers } from '@zhushanwen/subagent-core'
import { getPiAgentDir, getSessionModelTiersPath } from '@taiji/shared/paths'
import { PI_THINKING_LEVELS, type ModelTiersView } from '@taiji/shared'

import { atomicWrite } from '../../utils/fs-utils.js'
import { withFileLockSync } from '../../utils/file-lock.js'

/** JSON 序列化缩进（ext-config 落盘链同款：2 空格 + 尾换行，跨进程对端可读）。 */
const MODEL_TIERS_JSON_INDENT = 2

/** 日志脱敏上界（C-P11：损坏原因结构摘要 = 前 80 字符 + 总长，不回吐全文）。 */
const LOG_REASON_SUMMARY_MAX_CHARS = 80

/**
 * 损坏原因的日志摘要形态（前 80 字符 + 总长；reason 原文嵌字段原值，全文进日志
 * 等于把被拒内容原样回吐——UI 错误态仍带全文，日志出口单独脱敏）。
 */
function summarizeReasonForLog(reason: string): string {
  const total = reason.length
  if (total <= LOG_REASON_SUMMARY_MAX_CHARS) return `${reason} (len=${total})`
  return `${reason.slice(0, LOG_REASON_SUMMARY_MAX_CHARS)}… (total=${total} chars)`
}

/** 档位写操作结果：ok 携带写后读回终态 view；errors 逐条可读，直接进错误信封（零写入）。 */
export type ModelTiersMutation =
  | { ok: true; view: ModelTiersView }
  | { ok: false; errors: string[] }

/** 会话覆盖档位文件路径（运行时推导，不落常量——dataDir 可被 env 显式注入）。 */
function sessionTiersPath(sessionId: string): string {
  return getSessionModelTiersPath(sessionId)
}

/** 全局默认档位文件路径（agentDir 由 getPiAgentDir() 推导，托管形态与 pi 侧同值）。 */
function globalTiersPath(): string {
  return getModelTiersConfigPath(getPiAgentDir())
}

/**
 * 写入口 IO 失败统一三段信封（现象 + 定位 + 恢复动作，B-P5——与 file-lock 锁冲突
 * 回执同一形态；锁冲突信封由 file-lock 单源组装，本信封只包其余 IO 失败）。cause
 * 挂原始错误（消费方按 code 判定不受影响）。
 */
function writeIoEnvelope(targetPath: string, op: string, err: unknown): Error {
  const code = (err as NodeJS.ErrnoException | undefined)?.code
  const detail = err instanceof Error ? err.message : String(err)
  const hint =
    code === 'EACCES' || code === 'EPERM'
      ? '检查目录写权限（只读目录/只读挂载）后重试'
      : code === 'EISDIR' || code === 'ENOTDIR' || code === 'EEXIST'
        ? '目标路径被同名目录或非目录条目占位：移走或删除占位条目后重试'
        : '确认目标路径所在目录存在且可写后重试'
  return Object.assign(new Error(`[model-tiers] 档位表${op}失败：${detail}（目标 ${targetPath}）。恢复指引：${hint}。`), {
    cause: err,
  })
}

/** 非 ELOCKED 判定（ELOCKED 信封归 file-lock 单源，不重复包裹）。 */
function isLockConflict(err: unknown): boolean {
  return (err as NodeJS.ErrnoException | undefined)?.code === 'ELOCKED'
}

/**
 * 三态读 → 协议 view 映射：tiers 仅 ok 态携带表内容（invalid/empty 恒空数组——消费侧
 * 按 status 分支渲染，不猜）；empty 态 path = 期望路径（两份都不存在时唯一可操作落点）；
 * invalid 态 path = 损坏文件路径 + error = 原因（B18 显式错误态，不回落不抛错）。
 */
function toView(read: ModelTierTableRead, emptyPath: string, okPath: string): ModelTiersView {
  switch (read.status) {
    case 'ok':
      return { status: 'ok', source: read.source, tiers: read.table.tiers, path: okPath }
    case 'empty':
      return { status: 'empty', source: 'none', tiers: [], path: emptyPath }
    case 'invalid':
      return {
        status: 'invalid',
        source: read.source,
        tiers: [],
        path: read.path,
        error: read.reason,
      }
  }
}

/**
 * 读会话生效档位表 view（三态）。损坏（invalid）时 console.warn 一条（path + reason
 * 显形——读侧不抛错不回落，B18 验收断言「warn 一条」的单一发出点）。
 */
export function readSessionModelTiersView(sessionId: string): ModelTiersView {
  const sessionPath = sessionTiersPath(sessionId)
  const read = readEffectiveModelTiers(sessionId, getPiAgentDir())
  if (read.status === 'invalid') {
    console.warn(
      `[model-tiers] tier table invalid, not falling back (source=${read.source} path=${read.path} reason=${summarizeReasonForLog(read.reason)})`,
    )
  }
  const okPath = read.status === 'ok' && read.source === 'global' ? globalTiersPath() : sessionPath
  return toView(read, sessionPath, okPath)
}

/**
 * 读全局默认档位表 view（三态）。sessionId 传 undefined = 读侧只看全局表（B9 三态语义
 * 不变——全局损坏即 invalid，不静默当空表）。invalid warn 同上（单一发出点）。
 */
export function readGlobalModelTiersView(): ModelTiersView {
  const path = globalTiersPath()
  const read = readEffectiveModelTiers(undefined, getPiAgentDir())
  if (read.status === 'invalid') {
    console.warn(
      `[model-tiers] tier table invalid, not falling back (source=${read.source} path=${read.path} reason=${summarizeReasonForLog(read.reason)})`,
    )
  }
  return toView(read, path, path)
}

/**
 * 整表覆盖写一份档位文件（两份同构文件共用写链）：校验（失败零写入）→ 锁内 mkdir +
 * tmp+rename 原子写 → 读回终态。input 接受 unknown——协议层 tiers 形态由
 * validateModelTiers 统一判（前端 bug / 手工 WS 帧的畸形载荷在这里显式拒绝而非污染盘）。
 *
 * @throws 锁冲突 / IO 错误原样上抛（handler 转 sendError——校验失败信封与传输层失败
 *   信封分开，错误消息含文件路径可操作）。
 */
function writeTiersFile(targetPath: string, input: unknown, readBack: () => ModelTiersView): ModelTiersMutation {
  const result = validateModelTiers(input, { allowedThinkingLevels: PI_THINKING_LEVELS })
  if (!result.ok) return { ok: false, errors: result.errors }
  try {
    withFileLockSync(targetPath, () => {
      // 目录可能不存在（首次写全局表 / 新会话首写覆盖表）——落盘链含 mkdir（C3 样板）。
      mkdirSync(dirname(targetPath), { recursive: true })
      atomicWrite(targetPath, `${JSON.stringify(result.table, null, MODEL_TIERS_JSON_INDENT)}\n`)
    })
  } catch (err) {
    // 锁冲突（ELOCKED）已有 file-lock 单源三段信封（现象+定位+恢复指引），原样上抛
    // 不重复包裹；其余 IO 失败（mkdir/rename 权限、路径占位）统一三段信封（B-P5）。
    if (!isLockConflict(err)) throw writeIoEnvelope(targetPath, '写入', err)
    throw err
  }
  return { ok: true, view: readBack() }
}

/**
 * 写会话覆盖档位表（整表覆盖；继承态首次写入 = UI 提交的完整表落会话文件，快照脱钩——
 * 与全局默认表无逐条合并，design G3）。校验失败零写入，返回逐条可读错误。
 */
export function setSessionModelTiers(sessionId: string, tiers: unknown): ModelTiersMutation {
  return writeTiersFile(sessionTiersPath(sessionId), tiers, () => readSessionModelTiersView(sessionId))
}

/**
 * 写全局默认档位表（整表覆盖）。已覆盖会话不受影响（会话文件存在即整表取代全局默认）。
 */
export function setGlobalModelTiers(tiers: unknown): ModelTiersMutation {
  return writeTiersFile(globalTiersPath(), tiers, readGlobalModelTiersView)
}

/**
 * 删会话覆盖档位文件（恢复继承全局默认，F11）。无覆盖文件时幂等（B12：clear 无覆盖 =
 * 直接返回当前 view）；读回 view 即回落后的生效表（global 或 empty）。与写路径同锁
 * 线性化（C-P9）：mkdir 锁互斥「rm 与 set 的 tmp+rename」交错，杜绝 clear 删掉 set
 * 刚落地的覆盖文件而 reply/广播仍报 ok/session 的 UI 跟随事实破口（ADR-0122 ⑨）。
 */
export function clearSessionModelTiers(sessionId: string): ModelTiersView {
  const path = sessionTiersPath(sessionId)
  try {
    withFileLockSync(path, () => {
      if (existsSync(path)) rmSync(path)
    })
  } catch (err) {
    // 锁冲突原样上抛（file-lock 单源信封）；其余 IO 失败（rm 权限等）统一三段信封（B-P5）。
    if (!isLockConflict(err)) throw writeIoEnvelope(path, '恢复继承（删除覆盖文件）', err)
    throw err
  }
  return readSessionModelTiersView(sessionId)
}
