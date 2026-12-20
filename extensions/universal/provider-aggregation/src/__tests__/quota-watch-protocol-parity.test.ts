/**
 * quota-watch 跨进程词表 / 镜像字面量 parity 单测（dmg-r1-6：protocol.ts 头注曾声明
 * 「词表漂移由字面量一致性对拍兜住」而仓内并无任何对拍——本文件把该声明落为真）。
 *
 * 覆盖五轴（漂移即红）：
 *  ① WatchAuthKind ↔ shared QuotaAuthKind（三元词表，SSOT = shared quota-types.ts）
 *  ② WatchFetchFailureReason ↔ shared QuotaFetchFailureReason（九值词表）+ 派生表
 *    FETCH_FAILURE_REASONS 经 isFailureFetchReason 对联合词表全覆盖
 *  ③ command.ts GUI_DELIVERY_MARKER_TOKEN（投递标记 token 剥离镜像，SSOT = shared
 *    message-identity.ts MESSAGE_ID_UUID_SEGMENT）：骨架同构 + uuid 段逐字同源；新
 *    单形态（裸 uuid）整串命中，legacy u-/m- 与大写 hex 不再剥（消息域重构收窄语义：
 *    新写只写单形态，旧标记只在旧会话文本）——漏配新形态 = GUI 传参多出一个 token（T1）
 *  ④ QUOTA_WATCH_CLI_FILENAME 产物文件名三处字面量（dmg-r2-6：TS 常量、
 *    bundle-extensions.mjs QUOTA_WATCH_CLI_OUTFILE、verify-staged-extensions.mjs
 *    EXTENSION_CLI_PRODUCTS 曾各自登记无对拍——TS 侧改值时既有 mjs 成对校验不红，
 *    cli-path.ts 运行时按常量找不到产物，守望通道静默降级为回执不可用）：三值相等
 *  ⑤ shared QuotaWatchFinishReasonValue ↔ 契约 QuotaWatchFinishReason（七值词表，
 *    SSOT = extension-protocol contracts/quota-watch__finished.ts；dmg-r3-6：shared
 *    message.ts 侧为手抄镜像，镜像表 Record 键集 tsc 锁只锁镜像自身，锁不住镜像 ↔
 *    契约间漂移——词表外 reason 落 neutral，outcome 判定静默失真）
 *
 * 词表在两侧均为纯类型联合（运行时无值可比），parity 走源文本提取——与
 * scripts/check-artifact-dir-formula-sync.mjs 对拍机检同型：读双侧源文本提取字面量，
 * 提取失败一律 fail（宁可误报不可漏报）。测试运行面 import '@taiji/shared' 合法
 * （C-ext-31 只限 pi 子树生产码；route-matrix.test 同款先例）。
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import { isFailureFetchReason } from '../quota-watch/protocol.ts'

const TEST_DIR = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = join(TEST_DIR, '..', '..', '..', '..', '..')
const PROTOCOL_SRC = join(REPO_ROOT, 'extensions', 'universal', 'provider-aggregation', 'src', 'quota-watch', 'protocol.ts')
const COMMAND_SRC = join(REPO_ROOT, 'extensions', 'universal', 'provider-aggregation', 'src', 'quota-watch', 'command.ts')
const SHARED_QUOTA_TYPES_SRC = join(REPO_ROOT, 'packages', 'shared', 'src', 'quota-types.ts')
const QUOTA_WATCH_CONSTANTS_SRC = join(REPO_ROOT, 'extensions', 'universal', 'provider-aggregation', 'src', 'quota-watch', 'quota-watch-constants.ts')
const BUNDLE_SCRIPT_SRC = join(REPO_ROOT, 'scripts', 'bundle-extensions.mjs')
const VERIFY_STAGED_SCRIPT_SRC = join(REPO_ROOT, 'scripts', 'verify-staged-extensions.mjs')
const SHARED_MESSAGE_SRC = join(REPO_ROOT, 'packages', 'shared', 'src', 'message.ts')
const SHARED_IDENTITY_SRC = join(REPO_ROOT, 'packages', 'shared', 'src', 'message-identity.ts')
const QUOTA_WATCH_CONTRACT_SRC = join(REPO_ROOT, 'packages', 'extension-protocol', 'src', 'contracts', 'quota-watch__finished.ts')

/**
 * 从源文本提取 `export type <typeName> = 'a' | 'b' | …`（或非导出 `type <typeName> =`，
 * 轴⑤ shared 镜像词表未导出）联合的字面量组（声明块取到下一空行为止，块内逐个单引号
 * 字面量；缺失 / 形态变化一律 throw——parity 轴失守必须显性红，不允许静默绿）。
 */
function extractUnionLiterals(src: string, label: string, typeName: string): string[] {
  // `type X =` 同时命中 `export type X =` 的尾段，两种形态一个标记即可
  const startMarker = `type ${typeName} =`
  const start = src.indexOf(startMarker)
  if (start < 0) throw new Error(`${label}: 未找到 ${startMarker} 声明（改名 / 形态变化？）`)
  const end = src.indexOf('\n\n', start)
  if (end < 0) throw new Error(`${label}: ${typeName} 声明块无终止空行（形态变化？）`)
  const literals = [...src.slice(start, end).matchAll(/'([^']+)'/g)].map((m) => m[1])
  if (literals.length === 0) throw new Error(`${label}: ${typeName} 联合内未提取到字面量（形态变化？）`)
  return literals
}

/** 从 command.ts 源文本提取 GUI_DELIVERY_MARKER_TOKEN 正则字面量（无旗标单行形态）。 */
function extractMarkerTokenRegex(src: string): RegExp {
  const m = src.match(/const GUI_DELIVERY_MARKER_TOKEN = (\/.*\/)\s*$/m)
  if (!m) throw new Error('command.ts: 未找到 const GUI_DELIVERY_MARKER_TOKEN = /…/ 声明（改名 / 形态变化？）')
  return new RegExp(m[1].slice(1, -1))
}

/** 从 message-identity.ts 提取 MESSAGE_ID_UUID_SEGMENT 段字面量（新单形态 uuid 段 SSOT）。 */
function extractUuidSegmentFromIdentity(src: string): string {
  const m = src.match(/export const MESSAGE_ID_UUID_SEGMENT = '([^']+)'/)
  if (!m) throw new Error('message-identity.ts: 未找到 MESSAGE_ID_UUID_SEGMENT 字面量声明（改名 / 形态变化？）')
  return m[1]
}

/** 从 quota-watch-constants.ts 提取 QUOTA_WATCH_CLI_FILENAME 单引号字面量（轴④）。 */
function extractCliFilenameFromConstants(src: string): string {
  const m = src.match(/export const QUOTA_WATCH_CLI_FILENAME = '([^']+)'/)
  if (!m) throw new Error('quota-watch-constants.ts: 未找到 QUOTA_WATCH_CLI_FILENAME 字面量声明（改名 / 形态变化？）')
  return m[1]
}

/** 从 bundle-extensions.mjs 提取 QUOTA_WATCH_CLI_OUTFILE join 段的产物文件名（末段双引号字面量；前段是 staged 包目录名，不属本轴）。 */
function extractCliFilenameFromBundleScript(src: string): string {
  const m = src.match(/const QUOTA_WATCH_CLI_OUTFILE = join\(([^)]*)\)/)
  if (!m) throw new Error('bundle-extensions.mjs: 未找到 const QUOTA_WATCH_CLI_OUTFILE = join(…) 声明（改名 / 形态变化？）')
  const literals = [...m[1].matchAll(/"([^"]+)"/g)].map((x) => x[1])
  const filename = literals[literals.length - 1]
  if (filename === undefined) throw new Error('bundle-extensions.mjs: QUOTA_WATCH_CLI_OUTFILE 未提取到产物文件名字面量（形态变化？）')
  return filename
}

/** 从 verify-staged-extensions.mjs 提取 EXTENSION_CLI_PRODUCTS 表内的产物文件名值（轴④）。 */
function extractCliFilenameFromVerifyScript(src: string): string {
  const m = src.match(/const EXTENSION_CLI_PRODUCTS = \{\s*"([^"]+)":\s*"([^"]+)"/)
  if (!m) throw new Error('verify-staged-extensions.mjs: 未找到 EXTENSION_CLI_PRODUCTS 字面量表（改名 / 形态变化？）')
  return m[2]
}

/** 从契约源文本提取 QuotaWatchFinishReason 的 Type.Literal 集（轴⑤；typebox 联合运行时无值可比，走源文本提取）。 */
function extractFinishReasonLiteralsFromContract(src: string): string[] {
  const m = src.match(/const QuotaWatchFinishReason = Type\.Union\(\[([\s\S]*?)\]\)/)
  if (!m) throw new Error('quota-watch__finished.ts: 未找到 const QuotaWatchFinishReason = Type.Union([…]) 声明（改名 / 形态变化？）')
  const literals = [...m[1].matchAll(/Type\.Literal\('([^']+)'\)/g)].map((x) => x[1])
  if (literals.length === 0) throw new Error('quota-watch__finished.ts: QuotaWatchFinishReason 联合内未提取到 Type.Literal 字面量（形态变化？）')
  return literals
}

describe('quota-watch 跨进程词表 parity（dmg-r1-6）', () => {
  const protocolSrc = readFileSync(PROTOCOL_SRC, 'utf8')
  const commandSrc = readFileSync(COMMAND_SRC, 'utf8')
  const sharedQuotaTypesSrc = readFileSync(SHARED_QUOTA_TYPES_SRC, 'utf8')

  it('① WatchAuthKind 与 shared QuotaAuthKind 字面量相等（SSOT = shared quota-types.ts）', () => {
    const watch = extractUnionLiterals(protocolSrc, 'protocol.ts', 'WatchAuthKind')
    const shared = extractUnionLiterals(sharedQuotaTypesSrc, 'quota-types.ts', 'QuotaAuthKind')
    expect([...watch].sort()).toEqual([...shared].sort())
  })

  it('② WatchFetchFailureReason 与 shared QuotaFetchFailureReason 九值字面量相等', () => {
    const watch = extractUnionLiterals(protocolSrc, 'protocol.ts', 'WatchFetchFailureReason')
    const shared = extractUnionLiterals(sharedQuotaTypesSrc, 'quota-types.ts', 'QuotaFetchFailureReason')
    expect(watch).toHaveLength(9)
    expect([...watch].sort()).toEqual([...shared].sort())
  })

  it('②b 派生表经 isFailureFetchReason 对联合词表全覆盖（防两处漂移）', () => {
    const watch = extractUnionLiterals(protocolSrc, 'protocol.ts', 'WatchFetchFailureReason')
    for (const reason of watch) {
      expect(isFailureFetchReason(reason)).toBe(true)
    }
    expect(isFailureFetchReason('no-such-reason')).toBe(false)
  })

  it('③ command.ts 投递标记 token 窄镜像：uuid 段与 shared message-identity 单形态同源 + legacy 形态不再剥', () => {
    const mirror = extractMarkerTokenRegex(commandSrc)
    const segment = extractUuidSegmentFromIdentity(readFileSync(SHARED_IDENTITY_SRC, 'utf8'))
    // 骨架同构：镜像锚定全串（tokenize 逐 token 判定），uuid 段逐字 = shared 单形态段
    expect(mirror.source).toBe(`^<!--taiji:msg:${segment}-->$`)
    // 新单形态（裸 uuid，GUI 唯一产生形态）整串命中（漏配 = 标记未被剥离，GUI 传参
    // 多出一个 token，T1 真机实证的回归面）
    const uuid = '0f1e2d3c-4b5a-4978-8796-aabbccddeeff'
    expect(mirror.test(`<!--taiji:msg:${uuid}-->`)).toBe(true)
    // 收窄语义（消息域重构）：legacy u-/m- 前缀与大写 hex 不再剥——新写只写单形态，
    // 旧标记只存在于旧会话文本，GUI 新提交不产生
    for (const legacy of [
      `<!--taiji:msg:u-${uuid}-->`,
      `<!--taiji:msg:m-ab12cd-34ef-->`,
      `<!--taiji:msg:${uuid.toUpperCase()}-->`,
    ]) {
      expect(mirror.test(legacy)).toBe(false)
    }
  })
})

describe('守望 CLI 产物文件名三处字面量 parity（dmg-r2-6）', () => {
  it('④ quota-watch-constants.ts ↔ bundle-extensions.mjs OUTFILE ↔ verify-staged EXTENSION_CLI_PRODUCTS 三值相等', () => {
    const tsValue = extractCliFilenameFromConstants(readFileSync(QUOTA_WATCH_CONSTANTS_SRC, 'utf8'))
    const bundleValue = extractCliFilenameFromBundleScript(readFileSync(BUNDLE_SCRIPT_SRC, 'utf8'))
    const verifyValue = extractCliFilenameFromVerifyScript(readFileSync(VERIFY_STAGED_SCRIPT_SRC, 'utf8'))
    expect(bundleValue).toBe(tsValue)
    expect(verifyValue).toBe(tsValue)
  })
})

describe('shared reason 七值词表 ↔ 契约 Literal parity（dmg-r3-6）', () => {
  it('⑤ shared QuotaWatchFinishReasonValue 镜像与契约 QuotaWatchFinishReason Literal 集相等（SSOT = contracts/quota-watch__finished.ts）', () => {
    const sharedMessageSrc = readFileSync(SHARED_MESSAGE_SRC, 'utf8')
    const contractSrc = readFileSync(QUOTA_WATCH_CONTRACT_SRC, 'utf8')
    const mirror = extractUnionLiterals(sharedMessageSrc, 'message.ts', 'QuotaWatchFinishReasonValue')
    const contract = extractFinishReasonLiteralsFromContract(contractSrc)
    expect(mirror).toHaveLength(7)
    expect([...mirror].sort()).toEqual([...contract].sort())
  })
})
