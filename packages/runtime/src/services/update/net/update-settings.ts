/**
 * 升级设置存储读写 SSOT（Single Source Of Truth）。
 *
 * 持久化用户对升级行为的偏好设置，当前含「预下载开关」「自动更新开关」与「更新来源偏好」：
 * - preDownload：检测到新版时自动在后台下载安装包，用户点击更新时跳过下载等待直接进入替换重启
 * - autoUpdate：启动时自动检查更新并提示下载（v6 demo 语义）
 * - updateSource：更新来源偏好（'auto' / 'github' / 'gitcode'）。语义为「优先级」而非
 *   「独占」（设计 update-multi-source §6.3 D3）：显式选某源 = 该源优先，任一环节失败
 *   仍自动降级另一源；缺省/非法值回退默认 'auto'（老 settings 文件无此字段 = auto，向后兼容）
 *
 * 仿 proxy-config.ts 的 SSOT 模式：本模块只依赖 @taiji/shared + node:fs/node:path，
 * 不静态依赖 electron。
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { UpdateSettings, UpdateSourcePref } from '@taiji/shared'
import { resolveUpdateDir } from '../download/update-paths.js'
import { probeRegularFile } from '../pi/read-regular-file.js'
import { atomicWriteJsonFile } from '../download/atomic-write-json.js'

function getUpdateSettingsFile(updateDir?: string): string {
  return join(updateDir ?? resolveUpdateDir(), 'update-settings.json')
}

/**
 * updateSource 的合法值集合（多源 D3 三值枚举 SSOT）。
 *
 * 读取侧逐字段校验（本文件 getUpdateSettings 经 normalizeUpdateSourcePref）与写入入参
 * 校验共用同一来源，防两处枚举漂移。
 * 命名/形态对齐 shared 的 LAUNCH_RESULT_STATUSES as const 先例。
 */
export const UPDATE_SOURCE_PREFS = ['auto', 'github', 'gitcode'] as const satisfies readonly UpdateSourcePref[]

/**
 * updateSource 归一 + 合法性判定：unknown → UpdateSourcePref | undefined。
 *
 * 旧值兼容（'atomgit' → 'gitcode'）：v0.10.0 落盘的 update-settings.json 与旧版
 * renderer 可能携带 'atomgit'——该源即 GitCode（平台更名前旧称），语义完全等价，
 * 一次性映射为 'gitcode'，存量用户显式偏好不因改名丢失。本字面量是全仓唯一
 * 允许的 'atomgit' 残留（兼容入口，勿在他处复用）。
 *
 * 返回 undefined = 非法值（含其他任意 unknown），调用方回退默认 'auto'。
 * 读取侧（getUpdateSettings）与 gateway 入参校验（update-handlers update:setSettings）
 * 共用本函数——两处「什么算合法来源 + 旧值如何归一」判定恒一致。
 */
export function normalizeUpdateSourcePref(value: unknown): UpdateSourcePref | undefined {
  if (value === 'atomgit') return 'gitcode'
  return (UPDATE_SOURCE_PREFS as readonly string[]).includes(value as string)
    ? (value as UpdateSourcePref)
    : undefined
}

/**
 * 升级设置默认值。
 *
 * preDownload 默认 false：新用户不自动消耗流量/磁盘，需主动到设置页开启。
 * autoUpdate 默认 true（2026-08-28 用户拍板，设计 §3.6 RM1）：存量用户现状即
 * 无条件自动检查（Sidebar.vue 无条件 initAutoCheck），若默认 false 则升级到本批次
 * 后存量用户的自动检查/升级提醒会静默消失，属行为倒退；默认 true 后须在 release
 * note 说明「自动检查现为可在设置中关闭」。
 * updateSource 默认 'auto'（多源 D3）：现状行为 = 按源顺序自动决定，显式偏好由
 * 设置页写入；缺省/非法值回退本默认值。
 */
export const DEFAULT_UPDATE_SETTINGS: UpdateSettings = {
  preDownload: false,
  autoUpdate: true,
  updateSource: 'auto',
}

/**
 * 损坏读的保守缺省（fail-closed）：autoUpdate 默认 true 是「无文件 = 无用户关闭意图」
 * 的开缺省；但文件在场而读不出（非法 JSON / 截断半写 / BOM / 非常规 inode）时，用户的
 * 关闭意图无法从损坏内容确认——按开处理会把用户显式写入的 autoUpdate:false 静默翻回开
 * （fail-open 违背关闭意图）。损坏态降级为关 + warn：宁可少一次自动检查，不复活用户
 * 关掉的开关；用户下一次改设置即覆写修复。
 */
export const CORRUPT_UPDATE_SETTINGS_FALLBACK: UpdateSettings = {
  preDownload: false,
  autoUpdate: false,
  updateSource: 'auto',
}

/**
 * 读取升级设置。
 *
 * 容错策略：文件不存在 → 默认值（无用户意图在场）；文件在场但读不出（非常规 inode /
 * 读取失败 / JSON 解析失败）→ 保守缺省（autoUpdate=false，fail-closed 不翻回用户关闭
 * 的开关，见 CORRUPT_UPDATE_SETTINGS_FALLBACK）。逐字段校验类型，确保未知/损坏的字段
 * 不污染返回值。
 */
export function getUpdateSettings(updateDir?: string): UpdateSettings {
  const settingsFile = getUpdateSettingsFile(updateDir)
  const probe = probeRegularFile(settingsFile, 'update-settings')
  if (probe === 'missing') {
    return { ...DEFAULT_UPDATE_SETTINGS }
  }
  if (probe !== 'regular') {
    console.warn('[update-settings] not a regular file, using fail-closed defaults')
    return { ...CORRUPT_UPDATE_SETTINGS_FALLBACK }
  }

  let raw: string
  try {
    raw = readFileSync(settingsFile, 'utf-8')
  } catch (err) {
    console.warn('[update-settings] read failed, using fail-closed defaults:', err)
    return { ...CORRUPT_UPDATE_SETTINGS_FALLBACK }
  }

  let data: unknown
  try {
    data = JSON.parse(raw)
  } catch (err) {
    console.warn('[update-settings] parse failed, using fail-closed defaults:', err)
    return { ...CORRUPT_UPDATE_SETTINGS_FALLBACK }
  }

  // 逐字段校验，缺失/类型错误的字段回退默认值
  const settings: UpdateSettings = { ...DEFAULT_UPDATE_SETTINGS }
  if (data && typeof data === 'object') {
    const obj = data as Record<string, unknown>
    if (typeof obj.preDownload === 'boolean') {
      settings.preDownload = obj.preDownload
    }
    if (typeof obj.autoUpdate === 'boolean') {
      settings.autoUpdate = obj.autoUpdate
    }
    // updateSource 归一 + 枚举校验（多源 D3）：三值合法原样；旧落盘值归一映射
    // （v0.10.0 旧值兼容，见 normalizeUpdateSourcePref 注释）；非法/缺失保持默认 'auto'，
    // 对齐上方 boolean 字段的「回退默认值」模式
    const normalizedSource = normalizeUpdateSourcePref(obj.updateSource)
    if (normalizedSource !== undefined) {
      settings.updateSource = normalizedSource
    }
  }
  return settings
}

/**
 * 写入升级设置（局部更新语义）。
 *
 * 走 atomic-write-json 原子写（自动建父目录）。best-effort：写入失败
 * 抛错由调用方决定容错。
 *
 * 合并语义：以现有设置（含默认值）为基底合并传入字段后整体写盘，
 * 调用方只传要修改的字段（如仅 { preDownload } 或仅 { updateSource }），不会覆盖其他开关的持久化值。
 * updateSource 的合法性校验在调用方（update:setSettings handler 入参校验 + 读取侧逐字段
 * 枚举校验兜底），本函数不做校验（与 preDownload/autoUpdate 同策略）。
 */
export function setUpdateSettings(settings: Partial<UpdateSettings>, updateDir?: string): void {
  // 合并写入：读现有设置做基底，局部更新不丢其他字段
  const merged: UpdateSettings = { ...getUpdateSettings(updateDir), ...settings }
  // 原子写（main/utils/atomic-write-json 缺省档）：update-settings.json 承载用户
  // 偏好，裸写的崩溃窗口半写会把偏好静默重置（读取侧逐字段回退默认值）
  atomicWriteJsonFile(getUpdateSettingsFile(updateDir), merged)
}
