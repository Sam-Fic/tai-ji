/**
 * pi spawn 清单写入（方案 B / 设计 §6.12，U16；u17 reap 四条合取的数据源）。
 *
 * 为什么存在：B1 删除 `--session-dir` 后，reap-orphan-pi 旧判据「argv --session-dir 值
 * ≡ getSessionsDir()」失效（SIP 下拿不到他进程 env，env 判据已被在案否决）。替代方案 =
 * spawn 时把实际传入的 `--extension` / `--skill` 值中位于「staged 专属三根」之一的子集
 * 覆盖写到 `<dataDir>/run/pi-spawn-markers.json`，reap 侧要求「argv 任一
 * --extension/--skill 值 ∈ 清单精确相等」。run/ 目录先例：subagent control socket（infra/subagent-control/paths.ts）。
 *
 * 三根登记规则（值位于其一才登记；用户配置来源一律排除，设计 §6.12 + D-11 裁定）：
 *   ① 打包资源根      `*.app/Contents/Resources/extensions/`（electron-builder
 *                      extraResources 产物，打包版 builtin staged 集）
 *   ② dev 两形态（同源分流，D-11：V10① dev 正向收殓场景以清单非空为前提）
 *      ②-a dev 仓库资源根  `<repoRoot>/apps/electron/resources/extensions/`
 *                          （prepare 脚本 staged 产物）
 *      ②-b dev 仓库源码根  `<repoRoot>/extensions/<group>/<pkg>`
 *                          （resolver dev 分支 scanBundledExtensions 的实际产出——
 *                          分组层恒在，故以「extensions 段后 ≥2 段」词法判定；
 *                          用户世界 `.pi/extensions/<pkg>` 无子层天然排除）
 *   ③ `<dataDir>` 下 ExtensionResolver 管理的 `extensions/` 与 `npm/` 子树
 *                      （子目录名 SSOT = @taiji/shared/paths，pi-paths
 *                      getExtensionsDir/getNpmDir 同源派生）
 * 原理性极限（设计 §6.12 已声明接受）：任何「与 taiji spawn 同形的 argv」词法上不可
 * 区分——如用户自有仓库的 `<proj>/extensions/<group>/<pkg>` 三层形态会命中 ②-b，
 * 由 reap 四条合取的 `--no-extensions` 主判别位兜底（裸用户 pi 不带该 flag）。
 * TaiJi spawn 的 argv 实测混有用户世界路径（~/.pi/agent/extensions/…、项目
 * .pi/extensions/…、~/.agents/skills 等）——均不在三根之下，构造上被排除；登记它们
 * = 为误杀用户进程开门（v5 原案被活体证据否决，见设计 §6.12「不采用」）。
 *
 * 写语义：每次 spawn 全量重算并覆盖写（同目录 tmp + rename 原子替换），不 append——
 * 覆盖写天然清理已禁用 extension 的历史值；并发 spawn 各写各的全量集（tmp 名含
 * pid/时戳/序号不互撞），mandatory builtin 恒传保证最小集稳定（§11.11）。写入失败不阻断
 * spawn：console.error 出声后返回（宁漏不崩——reap 侧对清单缺失本就跳过收殓，
 * fail-safe 方向 = 宁漏不误杀）。
 *
 * 文件格式：JSON 数组，元素两种形态（E 程序 E10 起）——
 *   - 旧形态：字符串（裸路径，无 sessionId 归属——兼容读侧永久支持）；
 *   - 新形态：对象 `{ path: string; sessionId?: string }`（staged 路径 + 本次 spawn 的
 *     session 归属，孤儿收割 stopped 定位链用：收割命中 pid → argv 值反查 sessionId）。
 *   数组语义不变：本次 spawn 收录的全集，保序去重；空数组合法。
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative } from 'node:path'
import { getConfigDir } from './pi-paths.js'

/** 清单文件名（<dataDir>/run/pi-spawn-markers.json）。 */
export const SPAWN_MARKERS_FILE_NAME = 'pi-spawn-markers.json'

/** run/ 目录名（先例：control socket，infra/subagent-control/paths.ts 同款 <dataDir>/run 派生）。 */
const RUN_DIR_NAME = 'run'

/**
 * 读侧降级 warn 的统一前缀（u17 reap 消费读侧：null = 清单缺失/坏 → services 侧
 * fail-safe 跳过收殓，宁漏不误杀）。原因细节（io error / 格式坏）随参数拼在后面。
 */
const READ_SKIP_WARN_PREFIX = '[spawn-markers] read pi-spawn-markers.json failed, consumer must skip marker matching (fail-safe: prefer missed reap over mis-kill):'

/** ① 打包资源根段链（macOS .app bundle 布局；`*.app` 为任意 bundle 名——.app 是目录名后缀）。 */
const PACKAGED_APP_EXTENSIONS_RE = /\/[^/]+\.app\/Contents\/Resources\/extensions(?:\/|$)/
/** ②-a dev 仓库资源根段链（<repoRoot>/apps/electron/resources/extensions）。 */
const DEV_REPO_EXTENSIONS_CHAIN = '/apps/electron/resources/extensions'
/**
 * ②-b dev 仓库源码根（<repoRoot>/extensions/<group>/<pkg>，D-11）。
 * 判据 = extensions 段后 ≥2 段：resolver dev 分支产出恒带分组层（scanDirectory 只扫
 * 分组目录下的包），而用户世界 `.pi/extensions/<pkg>`（extensions 后无子层）与
 * 裸两层 `<root>/extensions/<pkg>`（taiji 不产出）天然排除，收紧误吸面。
 */
const DEV_SOURCE_EXTENSIONS_RE = /\/extensions\/[^/]+\/[^/]+/

/** 清单文件路径：<dataDir>/run/pi-spawn-markers.json。 */
export function getSpawnMarkersPath(dataDir: string): string {
  return join(dataDir, RUN_DIR_NAME, SPAWN_MARKERS_FILE_NAME)
}

/**
 * 读 spawn 清单（写侧 recordSpawnMarkers 全量覆盖写的读侧对称面，u17 reap 判据③数据源）。
 *
 * 分层：infra 唯一持有清单文件 io（services 层 IO 须经 port，D6c——reap-orphan-pi 经
 * 组合根注入本函数，不直接 import infra）。
 *
 * 返回 null = 清单缺失/读不到/坏 JSON/格式非数组——消费方（reap）跳过本轮
 * marker 匹配（fail-safe：宁漏不误杀），原因已在此记 warn 日志（console 经 logger
 * tee 落盘，同写侧 recordSpawnMarkers 惯例）。文件不存在属常态分支（首启前 / 从未
 * spawn 过），warn 保留路径信息便于排障但语义是「跳过」不是「错误」。
 */
export function readSpawnMarkerList(dataDir: string): string[] | null {
  const entries = readSpawnMarkerEntries(dataDir)
  if (entries === null) return null
  return entries.map((e) => e.path)
}

/** 清单条目（E10 新形态；旧字符串形态归一为 { path }）。 */
export interface SpawnMarkerEntry {
  path: string
  /** 本次 spawn 的 session 归属（孤儿收割 stopped 定位链用；旧形态/未知 = 缺省）。 */
  sessionId?: string
}

/**
 * 读 spawn 清单条目视图（readSpawnMarkerList 的结构化形态）：E10 收割定位链按
 * path → sessionId 反查用。兼容读新旧两形态；其余读失败语义与 readSpawnMarkerList
 * 逐字一致（null = 跳过，宁漏不误杀）。
 */
export function readSpawnMarkerEntries(dataDir: string): SpawnMarkerEntry[] | null {
  const markersPath = getSpawnMarkersPath(dataDir)
  let raw: string
  try {
    raw = readFileSync(markersPath, 'utf-8')
  } catch (e) {
    console.warn(`${READ_SKIP_WARN_PREFIX} unreadable (${markersPath}):`, e instanceof Error ? e.message : e)
    return null
  }
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) throw new Error('expected a JSON array')
    return parsed.map((v: unknown): SpawnMarkerEntry => {
      if (typeof v === 'string') return { path: v } // 旧形态（裸路径）兼容归一
      if (typeof v === 'object' && v !== null && typeof (v as { path?: unknown }).path === 'string') {
        const obj = v as { path: string; sessionId?: unknown }
        return { path: obj.path, ...(typeof obj.sessionId === 'string' && obj.sessionId !== '' ? { sessionId: obj.sessionId } : {}) }
      }
      throw new Error('entry must be a path string or { path, sessionId? } object')
    })
  } catch (e) {
    console.warn(`${READ_SKIP_WARN_PREFIX} malformed (${markersPath}):`, e instanceof Error ? e.message : e)
    return null
  }
}

/** win32 反斜杠归一为斜杠（段链判定统一按 posix 形态做，跨平台一致）。 */
function toSlashPath(value: string): string {
  return value.split('\\').join('/')
}

/** 值是否位于 root 子树内（词法判定；root 自身也算命中）。 */
function isPathUnder(value: string, root: string): boolean {
  if (!isAbsolute(value) || !isAbsolute(root)) return false
  const rel = relative(root, value)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

/**
 * 值是否为 staged 专属路径（三根之一，见模块头注释）——是则应登记进清单。
 * 纯词法判定（不触盘、不 realpath）：值由 resolver 以 join 产出，与判定基同进程词法一致。
 * 非绝对路径一律 false（无法锚定三根，pi 侧会按其 cwd 解析，登记无意义）。
 */
export function isStagedMarkerPath(value: string, dataDir: string): boolean {
  if (!value || !isAbsolute(value)) return false
  const normalized = toSlashPath(value)
  // ①：`.app` 是 bundle 目录名的后缀（TaiJi.app），段内任意名 + 精确段界；
  // ②-a：段链必须精确成界（chain + '/' 为后代、endsWith(chain) 为根目录自身），
  // 防 'fake-apps/…'（无段边界）与 '…/extensionsExtra/…'（前缀延伸）之类字符串误吸
  if (PACKAGED_APP_EXTENSIONS_RE.test(normalized)) return true
  if (normalized.includes(`${DEV_REPO_EXTENSIONS_CHAIN}/`) || normalized.endsWith(DEV_REPO_EXTENSIONS_CHAIN)) return true
  // ②-b：dev 源码根三层形态（分组层恒在），见常量注释
  if (DEV_SOURCE_EXTENSIONS_RE.test(normalized)) return true
  // ③：<dataDir> 下 ExtensionResolver 管理的两子树（extensions/ + npm/，tmp/ 不在登记规则内）
  return isPathUnder(value, join(dataDir, 'extensions')) || isPathUnder(value, join(dataDir, 'npm'))
}

/**
 * 从本次 spawn 的 --skill/--extension 值全集（调用方按 argv 顺序拼好：skillPaths 在前）
 * 挑出应登记的 staged 子集：保序 + 去重（同值跨两类 flag 只登记一次）。
 */
export function selectSpawnMarkerPaths(
  values: ReadonlyArray<string | undefined> | undefined,
  dataDir: string,
): string[] {
  const selected: string[] = []
  const seen = new Set<string>()
  for (const value of values ?? []) {
    if (!value || seen.has(value) || !isStagedMarkerPath(value, dataDir)) continue
    seen.add(value)
    selected.push(value)
  }
  return selected
}

/**
 * fs 依赖注入口（R3 纯 DI：原子调用序列 / 失败降级用例以桩注入断言，不 vi.mock 全局
 * node:fs——避免覆盖 fs-guard 的全局 mock）。窄化签名即可满足实现调用形态。
 */
export interface SpawnMarkerFsDeps {
  mkdirSync: (path: string, options: { recursive: true }) => void
  writeFileSync: (path: string, data: string, options: { encoding: 'utf-8' }) => void
  renameSync: (from: string, to: string) => void
  rmSync: (path: string, options: { force: true }) => void
}

const defaultFsDeps: SpawnMarkerFsDeps = { mkdirSync, writeFileSync, renameSync, rmSync }

/** 清单 JSON 缩进（人读友好；消费方只 JSON.parse，缩进值无契约意义）。 */
const MARKERS_JSON_INDENT = 2

let tmpSeq = 0

/**
 * 全量覆盖写清单（终态文件的唯一写法）。同目录 tmp + rename：rename 在同一文件系统内
 * 原子生效，中断/失败不产生半写终态——reap 读侧只见旧全量或新全量，无脏读窗口。
 * io 失败原样上抛，降级语义（不阻断 spawn）归 recordSpawnMarkers 裁决。
 */
export function writeSpawnMarkersFile(
  entries: readonly (string | SpawnMarkerEntry)[],
  dataDir: string,
  fsDeps: SpawnMarkerFsDeps = defaultFsDeps,
): void {
  const finalPath = getSpawnMarkersPath(dataDir)
  // run/ 不存在时自建（recursive 幂等；首启时 <dataDir>/run 尚未产生——先例 control socket 同款）
  fsDeps.mkdirSync(dirname(finalPath), { recursive: true })
  // tmp 必须与终态文件同目录（跨文件系统 rename 不原子）；名含 pid/时戳/序号防并发 spawn 互撞。
  // 写序经注入面 fsDeps（替身按调用序断言）且 tmp 名被 TMP_RESIDUE_NAME_RE 清扫族锚定，
  // 不换 utils atomicWrite。
  const tmpPath = `${finalPath}.tmp-${process.pid}-${Date.now()}-${tmpSeq++}`
  try {
    fsDeps.writeFileSync(tmpPath, `${JSON.stringify([...entries], null, MARKERS_JSON_INDENT)}\n`, { encoding: 'utf-8' })
    fsDeps.renameSync(tmpPath, finalPath)
  } catch (e) {
    try {
      fsDeps.rmSync(tmpPath, { force: true })
    // eslint-disable-next-line taste/no-silent-catch -- tmp 残片清理尽力而为；原始 io 错误才是要上抛的真因，下次覆盖写换新 tmp 名不会被残片影响
    } catch {
      // 残片清理失败不掩盖原始错误
    }
    throw e
  }
}

/** recordSpawnMarkers 的入参形状（结构化最小子集，避免与 rpc-client 循环 import）。 */
export interface SpawnMarkerOptions {
  skillPaths?: string[]
  extensionPaths?: string[]
  /**
   * 本次 spawn 的 session 归属（E10：收割 stopped 定位链——孤儿收割按 argv 值反查
   * sessionId 后写终态 sidecar；缺省 = 旧形态裸路径条目，收割定位不可得，宁漏不误写）。
   */
  sessionId?: string
}

/**
 * rpc-client start() 的清单登记入口：挑出本次 spawn 的 staged 子集并全量覆盖写。
 * 任何失败只 console.error 不抛（写入失败不阻断 spawn——清单缺失时 reap 跳过收殓，
 * 宁漏不误杀）；零 staged 值也写（空数组文件，§11.11：清单文件仍须写入）。
 */
export function recordSpawnMarkers(
  options: SpawnMarkerOptions,
  dataDir: string = getConfigDir(),
  fsDeps: SpawnMarkerFsDeps = defaultFsDeps,
): void {
  try {
    const selected = selectSpawnMarkerPaths(
      [...(options.skillPaths ?? []), ...(options.extensionPaths ?? [])],
      dataDir,
    )
    // E10：条目携 sessionId（新形态对象；sessionId 缺省 = 旧形态语义，读侧兼容）。
    // 覆盖写时序（UR-2）：spawn 成功后本调用登记（rpc-client start() 内 argv 构造后、
    // spawn 前）；收割时读清单快照按 pid 反查。已知边界：fork relabel 后清单仍指旧 id
    // ——反查命中已不存在/已终态的旧会话时写点静默跳过（sidecar 检查 + 规则 #6），
    // 宁漏不误写。
    const entries: SpawnMarkerEntry[] = selected.map((path) => ({
      path,
      ...(options.sessionId !== undefined && options.sessionId !== '' ? { sessionId: options.sessionId } : {}),
    }))
    writeSpawnMarkersFile(entries, dataDir, fsDeps)
  } catch (e) {
    // 降级策略（宁漏不崩，设计 §6.12）：清单写入失败不阻断 spawn；console.error 经
    // logger tee 进 runtime 日志出声。文案按失败后的终态文件现状分两形态——决定 reap
    // 侧行为的是「文件在不在」而非失败原因：不在 = 首次写失败，reap 跳过本轮收殓
    // （fail-safe 宁漏不误杀）；在 = 旧清单覆盖失败，reap 沿用旧清单（判据可能滞后于
    // 最近一次 spawn 的 staged 集）。
    const hadPreviousList = existsSync(getSpawnMarkersPath(dataDir))
    console.error(
      hadPreviousList
        ? '[rpc] write pi-spawn-markers.json failed (previous marker list kept — reap will use the stale list, criteria may lag the latest spawn):'
        : '[rpc] write pi-spawn-markers.json failed (no marker file yet — reap will skip this spawn, fail-safe: prefer missed reap over mis-kill):',
      e,
    )
  }
}

/** tmp 残片回收年龄阈值：超过该龄的原子写 tmp 残片视为崩溃残留（24h 内视为并发写入在途）。 */
// eslint-disable-next-line no-magic-numbers -- 保留窗口时长表达式（24h，语义见上方 JSDoc）
export const SPAWN_MARKER_TMP_MAX_AGE_MS = 24 * 60 * 60 * 1000

/** 写侧原子 tmp 残片文件名形态（writeSpawnMarkersFile 的 `${finalPath}.tmp-<pid>-<ts>-<seq>`）。 */
const TMP_RESIDUE_NAME_RE = /^pi-spawn-markers\.json\.tmp-\d+-\d+-\d+$/

/**
 * 启动期清扫写侧原子 tmp 残片（写进程在 write(tmp) 后 rename 前崩溃/断电留下的
 * `.tmp-<pid>-<ts>-<seq>` 文件——残片只占磁盘，不参与读侧，无清理则永久堆积）。
 * 按 mtime 超龄（SPAWN_MARKER_TMP_MAX_AGE_MS）回收，防误删并发 spawn 的在途 tmp。
 * 静默容错：readdir 失败（run/ 不存在的首启常态 / 权限）与单文件 stat/rm 失败均按
 * 跳过处理，不影响调用链。返回删除的残片数（诊断日志用）。
 *
 * 落点：spawn-markers 模块无自然初始化钩子（模块加载副作用不可取），挂载在
 * startup-background-init 的孤儿收殓链定时器（启动期 sweep 链）。
 */
export function sweepStaleSpawnMarkerTmpFiles(dataDir: string, nowMs: number = Date.now()): number {
  const dir = join(dataDir, RUN_DIR_NAME)
  let names: string[]
  try {
    names = readdirSync(dir)
  } catch {
    // run/ 不存在（首启前常态）或目录读失败：无残片可清是合法形态，静默返回（下轮启动重试）
    return 0
  }
  let removed = 0
  for (const name of names) {
    if (!TMP_RESIDUE_NAME_RE.test(name)) continue
    try {
      // throwIfNoEntry：stat 期间被并发删除时不抛（返回 undefined 按跳过处理）
      const st = statSync(join(dir, name), { throwIfNoEntry: false })
      if (!st?.isFile()) continue
      if (nowMs - st.mtimeMs <= SPAWN_MARKER_TMP_MAX_AGE_MS) continue
      rmSync(join(dir, name), { force: true })
      removed++
    // eslint-disable-next-line taste/no-silent-catch -- 单文件 stat/rm 失败（权限/竞态删除）只影响该残片，静默留下轮启动再试；residue 是纯磁盘垃圾，无日志价值
    } catch {
      // 跳过该残片
    }
  }
  return removed
}
